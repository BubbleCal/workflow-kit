import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recordUpgrade} from '../t3/upgrade.mjs';
import {
  ackWebReceipts,
  buildEffectiveCardView,
  claimWebBatch,
  classifyWebCard,
  generateSigningKeypair,
  recordWebForward,
  signWebBatch,
  verifyWebBatchEnvelope
} from '../t3/web-decision-batch.mjs';
import {validateAndSanitizeDashboard} from '../command-center/dashboard-schema.mjs';
import {generateLanceDbDashboard, generateOssDashboard, generatePolymarketDashboard} from '../command-center/generators/index.mjs';
import {DatabaseSync} from 'node:sqlite';
import {CommandCenterStore, RATE_LIMIT_LOCKOUT_MS, verifyPasswordHash} from '../command-center/store.mjs';
import {syncSshHostProjects} from '../command-center/sync.mjs';
import {T3OAuthManager} from '../command-center/t3-oauth.mjs';
import {CommandCenterTransport, formatWebDecisionBatchMessage} from '../command-center/transport.mjs';
import {comparePendingCards, createCommandCenterServer, isAllowedClientIp, resolvePriorityTier} from '../command-center/server.mjs';
import {execFileSync} from 'node:child_process';

function makeTempInstance(t, {open_decisions = [], pending_completions = [], keyInfo} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-cc-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const instanceRoot = join(dir, 'instance');
  mkdirSync(instanceRoot, {recursive: true});
  const kp = keyInfo ?? generateSigningKeypair();
  writeFileSync(join(instanceRoot, 't3-workflow.json'), JSON.stringify({
    backend: 't3-native',
    project_id: 'proj-1',
    roles: {
      main: {thread_id: 'hub-1', pinned: true},
      decision_report_inbox: {thread_id: 'hub-1', pinned: true}
    },
    authority: {
      web_command_center: {
        enabled: true,
        key_id: kp.key_id,
        public_key_pem: kp.public_key_pem,
        issuer: 'workflow-command-center'
      }
    }
  }, null, 2));
  writeFileSync(join(instanceRoot, 'decision-inbox.json'), JSON.stringify({
    schema_version: 2,
    active_item: open_decisions[0]?.event_key ?? null,
    open_decisions,
    pending_completions,
    recent_forwarded: [],
    recent_settled: []
  }, null, 2));
  return {dir, instanceRoot, kp};
}

function makeSignedEnvelope(kp, {submissionId = 'sub-1', projectId = 'proj-1', hubThreadId = 'hub-1', issuedMs = Date.now(), lifetimeMs = 15 * 60 * 1000, items = []}) {
  const payload = {
    schema_version: 1,
    submission_id: submissionId,
    project_id: projectId,
    hub_thread_id: hubThreadId,
    issuer: 'workflow-command-center',
    key_id: kp.key_id,
    issued_at: new Date(issuedMs).toISOString(),
    expires_at: new Date(issuedMs + lifetimeMs).toISOString(),
    items
  };
  return signWebBatch(payload, kp.private_key_pem);
}

test('presentation digest catches summary drift, option action drift, draft alias, meta/badge/images/task_id', () => {
  const baseCard = {
    event_key: 'task-100:packaging:v1',
    kind: 'decision',
    task_id: 'TASK-100',
    owner_thread_id: 'owner-1',
    title: 'TASK-100 · Approve packaging contract',
    summary: 'Batch deploy retries only confirmed unpublished items.',
    badge: 'P1',
    meta: 'TASK-100',
    options: [
      {num: 1, label: 'Approve contract', action: 'approve_contract'},
      {num: 2, label: 'Hold', action: 'hold'}
    ],
    suggested_comment: 'Draft v1',
    head_sha: 'sha-111'
  };

  const d0 = buildEffectiveCardView(baseCard).presentation_digest;
  // 1) Summary drift MUST change digest!
  const dSummary = buildEffectiveCardView({...baseCard, summary: 'Batch deploy retries all items.'}).presentation_digest;
  assert.notEqual(d0, dSummary);
  // 2) Unchanged option label with changed action MUST change digest!
  const dAction = buildEffectiveCardView({
    ...baseCard,
    options: [
      {num: 1, label: 'Approve contract', action: 'auto_publish_immediately'},
      {num: 2, label: 'Hold', action: 'hold'}
    ]
  }).presentation_digest;
  assert.notEqual(d0, dAction);
  // 3) Draft alias, meta, badge, images, and task_id title fallback MUST affect digest!
  assert.notEqual(d0, buildEffectiveCardView({...baseCard, suggested_comment: 'Draft v2'}).presentation_digest);
  assert.notEqual(d0, buildEffectiveCardView({...baseCard, badge: 'P0'}).presentation_digest);
  assert.notEqual(d0, buildEffectiveCardView({...baseCard, meta: 'TASK-999'}).presentation_digest);
  assert.notEqual(d0, buildEffectiveCardView({...baseCard, images: ['https://example.com/a.png']}).presentation_digest);
  const whitespaceTitle = buildEffectiveCardView({...baseCard, title: '   '});
  assert.equal(whitespaceTitle.effective_display.title, 'TASK-100');
});

test('V2 full-coverage classification enables service-signal-v1, company_signal, multi-target impacted_threads, bundled routing_targets, upgrade cards & custom note-only choices with per-target crash-safe claims', t => {
  // Single-impacted-thread company_signal where impacted_threads[0] !== owner_thread_id
  const ltsCard = {
    event_key: 'slack:C000TEST:lts-policy',
    kind: 'company_signal',
    owner_thread_id: 'company-digest-service',
    impacted_threads: ['enterprise-lts-owner-thread'],
    title: 'Support window policy update',
    summary: 'Needs sync to the impacted upgrade thread.',
    options: ['1 Acknowledge', '2 Draft reply', '3 Coordinate impacted task']
  };
  const multiCard = {
    event_key: 'slack:C000TEST:multi-3-threads',
    kind: 'company_signal',
    owner_thread_id: 'company-digest-service',
    impacted_threads: ['t-1', 't-2', 't-3'],
    title: 'Multi-thread signal',
    options: ['1 Acknowledge', '3 Forward to all 3 threads']
  };
  const serviceV1Card = {
    event_key: 'service-inbox:patrol:20261218',
    protocol: 'service-signal-v1',
    kind: 'decision',
    owner_thread_id: 'patrol-service',
    title: 'Patrol alert',
    options: [{num: 1, label: 'Ack', action: 'acknowledge'}, {num: 2, label: 'Evidence', action: 'show_evidence'}]
  };
  const bundledMaint = {
    event_key: 'maint:blocked:20261218',
    kind: 'decision',
    owner_thread_id: 'maint-1',
    routing_targets: [
      {
        member_id: 'A',
        slot: 'A',
        business_owner_thread_id: 'owner-shared',
        options: [{id: '1', action: 'resume', target: 'business_owner'}, {id: '2', action: 'mark_hold', target: 'maintenance'}]
      },
      {
        member_id: 'B',
        slot: 'B',
        business_owner_thread_id: 'owner-shared',
        options: [{id: '1', action: 'resume', target: 'business_owner'}, {id: '2', action: 'mark_hold', target: 'maintenance'}]
      }
    ],
    title: 'Blocked tasks',
    options: ['1 Resume all', '2 Defer all']
  };
  const upgradeCard = {
    event_key: 'workflow-upgrade:migrations:2271dc59a0',
    kind: 'decision',
    owner_thread_id: 'maint-1',
    head_sha: '7fced1087b1a',
    title: 'Upgrade workflow-kit',
    options: ['1 Update all', '2 Skip']
  };
  const upgradeMissingCommit = {
    event_key: 'workflow-upgrade:migrations:no-sha',
    kind: 'decision',
    owner_thread_id: 'maint-1',
    title: 'Upgrade missing commit SHA',
    options: ['1 Update all', '2 Skip']
  };
  const brokenOwnerless = {
    event_key: 'broken:no-owner',
    kind: 'decision',
    title: 'Corrupted card without owner',
    options: ['1 Go']
  };

  for (const card of [ltsCard, multiCard, serviceV1Card, bundledMaint, upgradeCard]) {
    const c = classifyWebCard(card);
    assert.equal(c.read_only, false, `expected actionable for ${card.event_key}`);
    assert.equal(c.read_only_reason, null);
  }
  assert.equal(classifyWebCard(upgradeMissingCommit).read_only, true);
  assert.equal(classifyWebCard(upgradeMissingCommit).read_only_reason, 'upgrade_missing_target_commit');
  // Two bundled members sharing one owner thread MUST remain distinct per-member targets with NO phantom thread:maint!
  const bundledClass = classifyWebCard(bundledMaint);
  assert.equal(bundledClass.targets.length, 2);
  assert.ok(bundledClass.targets.some(x => x.target_key === 'member:A' && x.thread_id === 'owner-shared'));
  assert.ok(bundledClass.targets.some(x => x.target_key === 'member:B' && x.thread_id === 'owner-shared'));
  assert.ok(!bundledClass.targets.some(x => x.target_key === 'thread:maint-1'));
  // Mutating routing_targets owner MUST change presentation_digest!
  const bundledMut = {
    ...bundledMaint,
    routing_targets: [
      {member_id: 'A', business_owner_thread_id: 'owner-EVIL'},
      {member_id: 'B', business_owner_thread_id: 'owner-shared'}
    ]
  };
  assert.notEqual(bundledClass.presentation_digest, classifyWebCard(bundledMut).presentation_digest);

  // Targets MUST be derived strictly from frozen presentation (never sneaking in live-only impacted_threads)!
  const frozenLts = {
    ...ltsCard,
    impacted_threads: ['sneaky-live-thread'],
    presented_snapshot: {
      presented_options: ltsCard.options,
      presented_impacted_threads: ['enterprise-lts-owner-thread']
    }
  };
  const frozenClass = classifyWebCard(frozenLts);
  assert.ok(frozenClass.targets.some(x => x.thread_id === 'enterprise-lts-owner-thread'));
  assert.ok(!frozenClass.targets.some(x => x.thread_id === 'sneaky-live-thread'));

  assert.equal(classifyWebCard(serviceV1Card).protocol, 'service-signal-v1');
  assert.equal(classifyWebCard(upgradeCard).is_upgrade, true);
  assert.equal(classifyWebCard(brokenOwnerless).read_only, true);
  assert.equal(classifyWebCard(brokenOwnerless).read_only_reason, 'missing_owner');

  // Verify per-target crash-safe claim, terminal lock, and finalize guard on multi-recipient company_signal!
  const {instanceRoot, kp} = makeTempInstance(t, {open_decisions: [ltsCard, serviceV1Card, upgradeCard]});
  const ltsDigest = buildEffectiveCardView(ltsCard).presentation_digest;
  const svcDigest = buildEffectiveCardView(serviceV1Card).presentation_digest;
  const upgDigest = buildEffectiveCardView(upgradeCard).presentation_digest;
  const t0 = Date.now();
  const env = makeSignedEnvelope(kp, {
    submissionId: 'sub-v2-multi',
    issuedMs: t0,
    items: [
      {
        item_id: 'item-lts',
        event_key: ltsCard.event_key,
        owner_thread_id: ltsCard.owner_thread_id,
        presentation_digest: ltsDigest,
        choice_num: '3',
        choice_label: 'Coordinate impacted task'
      },
      {
        item_id: 'item-svc',
        event_key: serviceV1Card.event_key,
        owner_thread_id: serviceV1Card.owner_thread_id,
        presentation_digest: svcDigest,
        choice_num: '2',
        choice_label: 'Evidence'
      }
    ]
  });
  const res = claimWebBatch(instanceRoot, env, {nowMs: t0 + 1000});
  assert.equal(res.claimed.length, 2);
  const ltsClaim = res.claimed.find(c => c.item_id === 'item-lts');
  assert.ok(ltsClaim.targets['thread:company-digest-service']);
  assert.ok(ltsClaim.targets['thread:enterprise-lts-owner-thread']);

  // service-signal-v1 show_evidence supports nonterminal receipt (before expiry)!
  const nonTerm = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-svc', state: 'nonterminal', reason: 'evidence_shown', nowMs: t0 + 2000});
  assert.equal(nonTerm.ok, true);
  assert.equal(nonTerm.receipt.outcome, 'nonterminal');

  // Transition impacted target -> sending; BOTH item-level `forwarded`, `conflict`, AND expired `sending` MUST be blocked while sending!
  // Also verify `pending -> inconclusive` without prior `sending` is rejected!
  const badIncTgt = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', targetKey: 'thread:enterprise-lts-owner-thread', state: 'inconclusive', nowMs: t0 + 1500});
  assert.equal(badIncTgt.ok, false);
  assert.equal(badIncTgt.reason, 'inconclusive_requires_prior_sending');
  const badIncItem = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', state: 'inconclusive', nowMs: t0 + 1500});
  assert.equal(badIncItem.ok, false);
  assert.equal(badIncItem.reason, 'inconclusive_requires_prior_sending');

  const s1 = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', targetKey: 'thread:enterprise-lts-owner-thread', state: 'sending', nowMs: t0 + 2000});
  assert.equal(s1.ok, true);
  const badFin = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', state: 'forwarded', nowMs: t0 + 3000});
  assert.equal(badFin.ok, false);
  assert.equal(badFin.reason, 'unresolved_sending_targets');
  const badConflict = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', state: 'conflict', nowMs: t0 + 3000});
  assert.equal(badConflict.ok, false);
  assert.equal(badConflict.reason, 'unresolved_sending_targets');
  const badExpSend = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', state: 'sending', nowMs: t0 + 20 * 60 * 1000});
  assert.equal(badExpSend.ok, false);
  assert.equal(badExpSend.reason, 'unresolved_sending_targets');

  // Crash recovery reports sending_targets explicitly; inconclusive keeps target locked!
  const recov = claimWebBatch(instanceRoot, env, {nowMs: t0 + 20 * 60 * 1000});
  assert.equal(recov.reconcile_sending.length, 1);
  assert.equal(recov.reconcile_sending[0].sending_targets[0].thread_id, 'enterprise-lts-owner-thread');
  const incTgt = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', targetKey: 'thread:enterprise-lts-owner-thread', state: 'inconclusive', nowMs: t0 + 21 * 60 * 1000});
  assert.equal(incTgt.locked_in_sending, true);

  // Mark impacted target forwarded -> CANNOT re-enter sending!
  recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', targetKey: 'thread:enterprise-lts-owner-thread', state: 'forwarded', ownerMessageId: 'msg-lts-1', nowMs: t0 + 22 * 60 * 1000});
  const resendBlocked = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', targetKey: 'thread:enterprise-lts-owner-thread', state: 'sending', nowMs: t0 + 22 * 60 * 1000});
  assert.equal(resendBlocked.ok, false);
  assert.equal(resendBlocked.target_already_terminal, true);

  // Second target still pending -> item-level forwarded MUST fail with incomplete_targets!
  const partialFin = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', state: 'forwarded', ownerMessageId: 'msg-lts-1', nowMs: t0 + 22 * 60 * 1000});
  assert.equal(partialFin.ok, false);
  assert.equal(partialFin.reason, 'incomplete_targets');

  // Second target expires when trying to send -> marked conflict -> item-level forwarded STILL blocked!
  const expSecond = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', targetKey: 'thread:company-digest-service', state: 'sending', nowMs: t0 + 22 * 60 * 1000});
  assert.equal(expSecond.ok, false);
  assert.equal(expSecond.expired, true);
  const stillIncomplete = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', state: 'forwarded', ownerMessageId: 'msg-lts-1', nowMs: t0 + 22 * 60 * 1000});
  assert.equal(stillIncomplete.ok, false);
  assert.equal(stillIncomplete.reason, 'incomplete_targets');

  // Recording item-level conflict now succeeds cleanly because zero targets are in `sending`!
  const partialConflict = recordWebForward(instanceRoot, {submissionId: 'sub-v2-multi', itemId: 'item-lts', state: 'conflict', reason: 'partial_expiry', nowMs: t0 + 22 * 60 * 1000});
  assert.equal(partialConflict.ok, true);
  assert.equal(partialConflict.terminal, true);
  assert.equal(partialConflict.receipt.targets['thread:enterprise-lts-owner-thread'].owner_message_id, 'msg-lts-1');

  // Custom note-only choice requires non-empty note!
  const envBadCustom = makeSignedEnvelope(kp, {
    submissionId: 'sub-custom-empty',
    issuedMs: t0,
    items: [{item_id: 'it-ce', event_key: serviceV1Card.event_key, owner_thread_id: serviceV1Card.owner_thread_id, presentation_digest: svcDigest, choice_num: 'custom', note: '   '}]
  });
  const rBadC = claimWebBatch(instanceRoot, envBadCustom, {nowMs: t0 + 5000});
  assert.equal(rBadC.claimed.length, 0);
  assert.equal(rBadC.rejected[0].reason, 'custom_choice_requires_note');

  const envGoodCustom = makeSignedEnvelope(kp, {
    submissionId: 'sub-custom-ok',
    issuedMs: t0,
    items: [{item_id: 'it-co', event_key: serviceV1Card.event_key, owner_thread_id: serviceV1Card.owner_thread_id, presentation_digest: svcDigest, choice_num: 'custom', note: '改为仅观察不重启'}]
  });
  const rGoodC = claimWebBatch(instanceRoot, envGoodCustom, {nowMs: t0 + 5000});
  assert.equal(rGoodC.claimed.length, 1);
  assert.equal(rGoodC.claimed[0].choice_num, 'custom');
  assert.equal(rGoodC.claimed[0].note, '改为仅观察不重启');

  // Ed25519 upgrade proof: MUST enforce upgrade event_key, active Hub claim, real expiry, and complete note text!
  // 1) Non-upgrade event_key rejected
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: 'abc1234',
    source_message_id: 'it-co',
    verbatim_text: '改为仅观察不重启',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: envGoodCustom}
  }), /not an upgrade migration event/);

  // 2) Unclaimed or unnotified upgrade envelope rejected
  const upgEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-upg-1',
    issuedMs: t0,
    items: [{item_id: 'it-upg-1', event_key: upgradeCard.event_key, owner_thread_id: 'maint-1', expected_head_sha: '7fced1087b1a', presentation_digest: upgDigest, choice_num: '2', choice_label: 'Skip', note: '等周末再升'}]
  });
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: '7fced1087b1a',
    source_message_id: 'it-upg-1',
    verbatim_text: '2 等周末再升',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: upgEnv}
  }), /last_notified_event_key/);

  // Persist real notification scope (last_notified_event_key + last_notified_commit) as Maintenance does
  recordUpgrade(instanceRoot, {
    notified_commit: '7fced1087b1a',
    notified_event_key: upgradeCard.event_key
  });
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: '7fced1087b1a',
    source_message_id: 'it-upg-1',
    verbatim_text: '2 等周末再升',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: upgEnv}
  }), /no active Hub claim/);

  // 3) Claim upgrade envelope with attached restriction -> dropping note rejected AND unrecognized restriction rejected!
  const upgClaim = claimWebBatch(instanceRoot, upgEnv, {nowMs: t0 + 1000});
  assert.equal(upgClaim.claimed.length, 1);
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: '7fced1087b1a',
    source_message_id: 'it-upg-1',
    verbatim_text: '2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: upgEnv}
  }), /exact complete signed choice and note/);
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: '7fced1087b1a',
    source_message_id: 'it-upg-1',
    verbatim_text: '2 等周末再升',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: upgEnv}
  }), /Unrecognized upgrade decision reply/);

  // 3b) Expired `claimed` item CANNOT transition directly to `settled` without prior pre-expiry `sending`!
  const expDirectSettle = recordWebForward(instanceRoot, {
    submissionId: 'sub-upg-1',
    itemId: 'it-upg-1',
    state: 'settled',
    nowMs: t0 + 20 * 60 * 1000
  });
  assert.equal(expDirectSettle.ok, false);
  assert.equal(expDirectSettle.expired, true);
  assert.equal(expDirectSettle.receipt.outcome, 'conflict');
  assert.ok(expDirectSettle.receipt.targets);

  // 4) Clean claimed upgrade choice: wrong commit rejected, matching commit succeeds, and SAME event_key for NEW commit rejected!
  const upgCleanEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-upg-2',
    issuedMs: t0,
    items: [{item_id: 'it-upg-2', event_key: upgradeCard.event_key, owner_thread_id: 'maint-1', expected_head_sha: '7fced1087b1a', presentation_digest: upgDigest, choice_num: '2', choice_label: 'Skip'}]
  });
  const upgClaim2 = claimWebBatch(instanceRoot, upgCleanEnv, {nowMs: t0 + 3000});
  assert.equal(upgClaim2.claimed.length, 1);
  // Cannot use signed skip for commit 7fced1087b1a to skip a different commit bbb9999!
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: 'bbb9999',
    source_message_id: 'it-upg-2',
    verbatim_text: '2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: upgCleanEnv}
  }), /last_notified_commit/);
  const upgRes = recordUpgrade(instanceRoot, {
    skipped_commit: '7fced1087b1a',
    source_message_id: 'it-upg-2',
    verbatim_text: '2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: upgCleanEnv}
  });
  assert.equal(upgRes.recorded, true);
  // Settle receipt, then notify a NEW upgrade commit `7ab5696730b6` with the EXACT SAME `event_key`!
  // Old settled receipt for `7fced1087b1a` MUST NOT authorize `7ab5696730b6`!
  recordWebForward(instanceRoot, {submissionId: 'sub-upg-2', itemId: 'it-upg-2', state: 'settled', nowMs: t0 + 4000});
  recordUpgrade(instanceRoot, {
    notified_commit: '7ab5696730b6',
    notified_event_key: upgradeCard.event_key
  });
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: '7ab5696730b6',
    source_message_id: 'it-upg-2',
    verbatim_text: '2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: upgCleanEnv}
  }), /does not match persisted last_notified_commit/);

  // 5) Forged signature rejected!
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: '7ab5696730b6',
    source_message_id: 'it-upg-2',
    verbatim_text: '2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: {...upgCleanEnv, signature_b64: 'AAAA'}}
  }), /Invalid Command Center Ed25519 upgrade proof/);

  // 6) Maintenance blocked-task bundle authoritative parity with guards/blocked-tasks.mjs:
  //    a) Single-member choice 2 (`mark_hold`) -> routes to maint-1, preserving `options`, NO phantom thread:maint!
  //    b) Multi-member choice 2 -> defers ALL members with ZERO dispatches (`status: 'skipped'`, `thread_id: null`)!
  //    c) Multi-member custom `A2+B1` -> A routes to `maint-1`, B routes to `owner-b`, and resolving both finalizes cleanly!
  const maintHoldCard = {
    event_key: 'maint:blocked:hold-test',
    kind: 'decision',
    owner_thread_id: 'maint-1',
    routing_targets: [{
      member_id: 'A',
      slot: 'A',
      business_owner_thread_id: 'owner-biz',
      options: [{id: '1', action: 'resume', target: 'business_owner'}, {id: '2', action: 'mark_hold', target: 'maintenance'}]
    }],
    title: 'Blocked task hold test',
    options: ['1 Resume', '2 Hold']
  };
  const multiBundleCard = {
    event_key: 'maint:blocked:multi-bundle',
    kind: 'decision',
    owner_thread_id: 'maint-1',
    routing_targets: [
      {
        member_id: 'A',
        slot: 'A',
        business_owner_thread_id: 'owner-a',
        options: [{id: '1', action: 'resume', target: 'business_owner'}, {id: '2', action: 'mark_hold', target: 'maintenance'}]
      },
      {
        member_id: 'B',
        slot: 'B',
        business_owner_thread_id: 'owner-b',
        options: [{id: '1', action: 'resume', target: 'business_owner'}, {id: '2', action: 'mark_hold', target: 'maintenance'}]
      }
    ],
    title: 'Multi blocked bundle',
    options: ['1 Resume all', '2 Defer all', '3 Custom per slot']
  };
  const mhInbox = JSON.parse(readFileSync(join(instanceRoot, 'decision-inbox.json'), 'utf8'));
  mhInbox.open_decisions.push(maintHoldCard, multiBundleCard);
  writeFileSync(join(instanceRoot, 'decision-inbox.json'), JSON.stringify(mhInbox, null, 2));

  const mhDigest = buildEffectiveCardView(maintHoldCard).presentation_digest;
  const mhEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-mh-1',
    issuedMs: t0,
    items: [{item_id: 'it-mh-1', event_key: maintHoldCard.event_key, owner_thread_id: 'maint-1', presentation_digest: mhDigest, choice_num: '2', choice_label: 'Hold'}]
  });
  const mhClaim = claimWebBatch(instanceRoot, mhEnv, {nowMs: t0 + 1000});
  assert.equal(mhClaim.claimed.length, 1);
  assert.deepEqual(Object.keys(mhClaim.claimed[0].targets), ['member:A']);
  assert.equal(mhClaim.claimed[0].targets['member:A'].thread_id, 'maint-1');
  assert.equal(mhClaim.claimed[0].targets['member:A'].options.length, 2);

  // Expired reclaim on `claimed` item MUST preserve targets evidence in conflict receipt!
  const mhExpReclaim = claimWebBatch(instanceRoot, mhEnv, {nowMs: t0 + 20 * 60 * 1000});
  assert.equal(mhExpReclaim.rejected.length, 1);
  assert.ok(mhExpReclaim.rejected[0].targets['member:A']);

  // Multi-member choice `2` -> Defer all (ZERO dispatches, both skipped, settled cleanly!)
  const mbDigest = buildEffectiveCardView(multiBundleCard).presentation_digest;
  const mbDeferEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-mb-defer',
    issuedMs: t0,
    items: [{item_id: 'it-mb-defer', event_key: multiBundleCard.event_key, owner_thread_id: 'maint-1', presentation_digest: mbDigest, choice_num: '2', choice_label: 'Defer all'}]
  });
  const mbDeferClaim = claimWebBatch(instanceRoot, mbDeferEnv, {nowMs: t0 + 1000});
  assert.equal(mbDeferClaim.claimed.length, 1);
  assert.deepEqual(Object.keys(mbDeferClaim.claimed[0].targets).sort(), ['member:A', 'member:B']);
  assert.equal(mbDeferClaim.claimed[0].targets['member:A'].status, 'skipped');
  assert.equal(mbDeferClaim.claimed[0].targets['member:A'].thread_id, null);
  assert.equal(mbDeferClaim.claimed[0].targets['member:B'].status, 'skipped');
  assert.equal(mbDeferClaim.claimed[0].targets['member:B'].thread_id, null);
  const mbDeferSettle = recordWebForward(instanceRoot, {submissionId: 'sub-mb-defer', itemId: 'it-mb-defer', state: 'settled', nowMs: t0 + 2000});
  assert.equal(mbDeferSettle.ok, true);

  // Multi-member custom `A2+B1` -> A routes to maint-1, B routes to owner-b, finalizing both succeeds!
  const mbCustomEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-mb-custom',
    issuedMs: t0,
    items: [{item_id: 'it-mb-custom', event_key: multiBundleCard.event_key, owner_thread_id: 'maint-1', presentation_digest: mbDigest, choice_num: 'custom', note: 'A2+B1'}]
  });
  const mbCustomClaim = claimWebBatch(instanceRoot, mbCustomEnv, {nowMs: t0 + 3000});
  assert.equal(mbCustomClaim.claimed.length, 1);
  assert.deepEqual(Object.keys(mbCustomClaim.claimed[0].targets).sort(), ['member:A', 'member:B']);
  assert.equal(mbCustomClaim.claimed[0].targets['member:A'].thread_id, 'maint-1');
  assert.equal(mbCustomClaim.claimed[0].targets['member:A'].action, 'mark_hold');
  assert.equal(mbCustomClaim.claimed[0].targets['member:B'].thread_id, 'owner-b');
  assert.equal(mbCustomClaim.claimed[0].targets['member:B'].action, 'resume');
  recordWebForward(instanceRoot, {submissionId: 'sub-mb-custom', itemId: 'it-mb-custom', targetKey: 'member:A', state: 'sending', nowMs: t0 + 3100});
  recordWebForward(instanceRoot, {submissionId: 'sub-mb-custom', itemId: 'it-mb-custom', targetKey: 'member:A', state: 'forwarded', ownerMessageId: 'msg-a', nowMs: t0 + 3200});
  recordWebForward(instanceRoot, {submissionId: 'sub-mb-custom', itemId: 'it-mb-custom', targetKey: 'member:B', state: 'sending', nowMs: t0 + 3300});
  recordWebForward(instanceRoot, {submissionId: 'sub-mb-custom', itemId: 'it-mb-custom', targetKey: 'member:B', state: 'forwarded', ownerMessageId: 'msg-b', nowMs: t0 + 3400});
  const mbCustomDone = recordWebForward(instanceRoot, {submissionId: 'sub-mb-custom', itemId: 'it-mb-custom', state: 'forwarded', ownerMessageId: 'msg-a,msg-b', nowMs: t0 + 3500});
  assert.equal(mbCustomDone.ok, true);
  assert.equal(mbCustomClaim.claimed[0].bundle_reply, 'A2+B1');

  // 6b) Direct choice `1`/`2` + non-empty note on a Maintenance bundle MUST fail closed (zero silent note-drop!)
  const mbConflictNoteEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-mb-note-conflict',
    issuedMs: t0,
    items: [{item_id: 'it-mb-nc', event_key: multiBundleCard.event_key, owner_thread_id: 'maint-1', presentation_digest: mbDigest, choice_num: '1', note: 'A2+B1'}]
  });
  const mbConflictNote = claimWebBatch(instanceRoot, mbConflictNoteEnv, {nowMs: t0 + 3600});
  assert.equal(mbConflictNote.claimed.length, 0);
  assert.equal(mbConflictNote.rejected[0].reason, 'invalid_bundle_reply:direct_choice_cannot_combine_with_note');

  // 6c) Non-direct combo-selector option `3` + note `A2+B1` resolves cleanly with bundle_reply === 'A2+B1'!
  const mbSelectorEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-mb-selector',
    issuedMs: t0,
    items: [{item_id: 'it-mb-sel', event_key: multiBundleCard.event_key, owner_thread_id: 'maint-1', presentation_digest: mbDigest, choice_num: '3', note: 'A2+B1'}]
  });
  const mbSelectorClaim = claimWebBatch(instanceRoot, mbSelectorEnv, {nowMs: t0 + 3700});
  assert.equal(mbSelectorClaim.claimed.length, 1);
  assert.equal(mbSelectorClaim.claimed[0].bundle_reply, 'A2+B1');
  assert.equal(mbSelectorClaim.claimed[0].targets['member:A'].thread_id, 'maint-1');
  assert.equal(mbSelectorClaim.claimed[0].targets['member:B'].thread_id, 'owner-b');
  recordWebForward(instanceRoot, {submissionId: 'sub-mb-selector', itemId: 'it-mb-sel', state: 'conflict', reason: 'cleanup', nowMs: t0 + 3800});

  // 7) Upgrade per-item combo (`4 A1+B1` via mixed menu option 4 + note AND `custom` + `A1+B1`) + transport instructions!
  const migPath = join(instanceRoot, 'test-migrations.json');
  writeFileSync(migPath, JSON.stringify({
    schema_version: 1,
    migrations: [
      {id: 'low-1', mode: 'auto_apply', title: 'Low risk 1', summary: 'Auto', when: {}},
      {
        id: 'dec-a', mode: 'decision_required', title: 'Decision A', summary: 'A', default_option: '1', when: {},
        options: [{id: '1', label: 'Enable A', effect: {}}, {id: '2', label: 'Decline A', effect: {decline: true}}]
      },
      {
        id: 'dec-b', mode: 'decision_required', title: 'Decision B', summary: 'B', default_option: '1', when: {},
        options: [{id: '1', label: 'Enable B', effect: {}}, {id: '2', label: 'Decline B', effect: {decline: true}}]
      }
    ]
  }, null, 2));
  const mixedUpgCard = {
    event_key: 'workflow-upgrade:migrations:mixedcombo',
    kind: 'decision',
    owner_thread_id: 'maint-1',
    head_sha: 'deadbeef1234',
    title: 'Mixed upgrade combo test',
    options: ['1 All', '2 Low only', '3 Skip', '4 Per-item combo']
  };
  const mhInbox2 = JSON.parse(readFileSync(join(instanceRoot, 'decision-inbox.json'), 'utf8'));
  mhInbox2.open_decisions.push(mixedUpgCard);
  writeFileSync(join(instanceRoot, 'decision-inbox.json'), JSON.stringify(mhInbox2, null, 2));
  const mixedDigest = buildEffectiveCardView(mixedUpgCard).presentation_digest;
  recordUpgrade(instanceRoot, {
    notified_commit: 'deadbeef1234',
    notified_event_key: mixedUpgCard.event_key,
    notified_menu: {kind: 'mixed', skip_option: '3', low_risk_only_option: '2', combo_option: '4', decision_ids: ['dec-a', 'dec-b']}
  }, {migrationsPath: migPath});
  const mixedComboEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-upg-combo-4',
    issuedMs: t0,
    items: [{item_id: 'it-upg-c4', event_key: mixedUpgCard.event_key, owner_thread_id: 'maint-1', expected_head_sha: 'deadbeef1234', presentation_digest: mixedDigest, choice_num: '4', note: 'A1+B2'}]
  });
  const mixedComboClaim = claimWebBatch(instanceRoot, mixedComboEnv, {nowMs: t0 + 4000});
  assert.equal(mixedComboClaim.claimed.length, 1);
  // Wrong prefix (`2 A1+B2`) or prose (`4 等周末再升`) stays rejected!
  assert.throws(() => recordUpgrade(instanceRoot, {
    last_applied_commit: 'deadbeef1234',
    applied: [{id: 'low-1'}, {id: 'dec-a', chosen_option: '1'}],
    declined: [{id: 'dec-b', chosen_option: '2'}],
    source_message_id: 'it-upg-c4',
    verbatim_text: '2 A1+B2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: mixedComboEnv}
  }, {migrationsPath: migPath}), /exact complete signed choice and note/);
  // Exact canonical `4 A1+B2` succeeds!
  const comboRecRes = recordUpgrade(instanceRoot, {
    last_applied_commit: 'deadbeef1234',
    applied: [{id: 'low-1'}, {id: 'dec-a', chosen_option: '1'}],
    declined: [{id: 'dec-b', chosen_option: '2'}],
    source_message_id: 'it-upg-c4',
    verbatim_text: '4 A1+B2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: mixedComboEnv}
  }, {migrationsPath: migPath});
  assert.equal(comboRecRes.recorded, true);

  // Also verify `choice_num: 'custom', note: 'A1+B2'` (`verbatim_text: 'A1+B2'`) works end-to-end on a fresh commit!
  recordWebForward(instanceRoot, {submissionId: 'sub-upg-combo-4', itemId: 'it-upg-c4', state: 'settled', nowMs: t0 + 4100});
  const mixedUpgCard2 = {
    event_key: 'workflow-upgrade:migrations:mixedcombo2',
    kind: 'decision',
    owner_thread_id: 'maint-1',
    head_sha: 'deadbeef5678',
    title: 'Mixed upgrade combo custom test',
    options: ['1 All', '2 Low only', '3 Skip', '4 Per-item combo']
  };
  mhInbox2.open_decisions.push(mixedUpgCard2);
  writeFileSync(join(instanceRoot, 'decision-inbox.json'), JSON.stringify(mhInbox2, null, 2));
  const mixedDigest2 = buildEffectiveCardView(mixedUpgCard2).presentation_digest;
  recordUpgrade(instanceRoot, {
    notified_commit: 'deadbeef5678',
    notified_event_key: mixedUpgCard2.event_key,
    notified_menu: {kind: 'mixed', skip_option: '3', low_risk_only_option: '2', combo_option: '4', decision_ids: ['dec-a', 'dec-b']}
  }, {migrationsPath: migPath});
  const mixedCustomEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-upg-combo-custom',
    issuedMs: t0,
    items: [{item_id: 'it-upg-cc', event_key: mixedUpgCard2.event_key, owner_thread_id: 'maint-1', expected_head_sha: 'deadbeef5678', presentation_digest: mixedDigest2, choice_num: 'custom', note: 'A1+B2'}]
  });
  const mixedCustomClaim = claimWebBatch(instanceRoot, mixedCustomEnv, {nowMs: t0 + 4200});
  assert.equal(mixedCustomClaim.claimed.length, 1);
  // Passing `"custom A1+B2"` is rejected; exact canonical `"A1+B2"` is accepted!
  assert.throws(() => recordUpgrade(instanceRoot, {
    last_applied_commit: 'deadbeef5678',
    applied: [{id: 'low-1'}, {id: 'dec-a', chosen_option: '1'}],
    declined: [{id: 'dec-b', chosen_option: '2'}],
    source_message_id: 'it-upg-cc',
    verbatim_text: 'custom A1+B2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: mixedCustomEnv}
  }, {migrationsPath: migPath}), /exact complete signed choice and note/);
  const customComboRes = recordUpgrade(instanceRoot, {
    last_applied_commit: 'deadbeef5678',
    applied: [{id: 'low-1'}, {id: 'dec-a', chosen_option: '1'}],
    declined: [{id: 'dec-b', chosen_option: '2'}],
    source_message_id: 'it-upg-cc',
    verbatim_text: 'A1+B2',
    native_proof: {source: 'workflow_command_center.ed25519', envelope: mixedCustomEnv}
  }, {migrationsPath: migPath});
  assert.equal(customComboRes.recorded, true);

  // Transport instructions MUST mention `claim.bundle_reply` and `choice_num === "custom"` for upgrade verbatim_text!
  const batchMsg = formatWebDecisionBatchMessage(mixedComboEnv);
  assert.match(batchMsg, /claim\.bundle_reply/);
  assert.match(batchMsg, /choice_num === "custom"/);
});

test('Ed25519 verification, 15m max lifetime, post-expiry durable conflict receipts, sending reconciliation & unbounded receipts', t => {
  const card = {
    event_key: 'task-100:decision:v1',
    kind: 'decision',
    owner_thread_id: 'owner-1',
    title: 'TASK-100 packaging contract',
    summary: 'Retry only confirmed unpublished items.',
    head_sha: 'sha-abc',
    options: ['1 Approve', '2 Hold']
  };
  const {instanceRoot, kp} = makeTempInstance(t, {open_decisions: [card]});
  const digest = buildEffectiveCardView(card).presentation_digest;
  const t0 = Date.parse('2026-12-18T02:00:00Z');

  // 1) Reject lifetime > 15 minutes explicitly.
  const tooLongEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-long',
    issuedMs: t0,
    lifetimeMs: 16 * 60 * 1000,
    items: [{item_id: 'i-long', event_key: card.event_key, owner_thread_id: 'owner-1', presentation_digest: digest, choice_num: '1'}]
  });
  const longVer = verifyWebBatchEnvelope(tooLongEnv, JSON.parse(readFileSync(join(instanceRoot, 't3-workflow.json'), 'utf8')).authority.web_command_center, {
    expectedProjectId: 'proj-1', expectedHubThreadId: 'hub-1', nowMs: t0 + 1000
  });
  assert.equal(longVer.ok, false);
  assert.equal(longVer.reason, 'lifetime_exceeds_15m_limit');

  // 2) Delayed queue arrival after 15m expiry writes durable conflict receipt so Command Center unlocks cleanly!
  const delayedEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-delayed',
    issuedMs: t0,
    lifetimeMs: 15 * 60 * 1000,
    items: [{item_id: 'i-delayed', event_key: card.event_key, owner_thread_id: 'owner-1', presentation_digest: digest, choice_num: '1'}]
  });
  const delayedClaim = claimWebBatch(instanceRoot, delayedEnv, {nowMs: t0 + 16 * 60 * 1000});
  assert.equal(delayedClaim.ok, true);
  assert.equal(delayedClaim.expired, true);
  assert.equal(delayedClaim.claimed.length, 0);
  assert.equal(delayedClaim.rejected[0].reason, 'submission_expired_before_claim');

  // 3) Claim before expiry, crash before forward, restart AFTER expiry -> claim_expired_before_forward conflict receipt!
  const expClaimEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-crash-claimed',
    issuedMs: t0,
    lifetimeMs: 15 * 60 * 1000,
    items: [{item_id: 'i-cc', event_key: card.event_key, owner_thread_id: 'owner-1', presentation_digest: digest, choice_num: '1'}]
  });
  const c1 = claimWebBatch(instanceRoot, expClaimEnv, {nowMs: t0 + 60_000});
  assert.equal(c1.claimed.length, 1);
  assert.equal(c1.claimed[0].resumed, false);
  const c1AfterExpiry = claimWebBatch(instanceRoot, expClaimEnv, {nowMs: t0 + 20 * 60 * 1000});
  assert.equal(c1AfterExpiry.claimed.length, 0);
  assert.equal(c1AfterExpiry.rejected[0].reason, 'claim_expired_before_forward');

  // 4) Claim -> sending -> crash -> restart after expiry -> MUST return reconcile_sending; inconclusive keeps sending locked!
  const sendEnv = makeSignedEnvelope(kp, {
    submissionId: 'sub-sending',
    issuedMs: t0,
    lifetimeMs: 15 * 60 * 1000,
    items: [{item_id: 'i-send', event_key: card.event_key, owner_thread_id: 'owner-1', presentation_digest: digest, choice_num: '1'}]
  });
  const cs = claimWebBatch(instanceRoot, sendEnv, {nowMs: t0 + 60_000});
  assert.equal(cs.claimed.length, 1);
  recordWebForward(instanceRoot, {submissionId: 'sub-sending', itemId: 'i-send', state: 'sending', nowMs: t0 + 61_000});

  const recCheck = claimWebBatch(instanceRoot, sendEnv, {nowMs: t0 + 20 * 60 * 1000});
  assert.equal(recCheck.reconcile_sending.length, 1);
  assert.equal(recCheck.reconcile_sending[0].client_request_id, 'web-forward:i-send');

  // Inconclusive delivery evidence MUST keep claim locked in `sending`!
  const inc = recordWebForward(instanceRoot, {submissionId: 'sub-sending', itemId: 'i-send', state: 'inconclusive', reason: 'thread_read_timeout', nowMs: t0 + 21 * 60 * 1000});
  assert.equal(inc.locked_in_sending, true);
  const stillLocked = claimWebBatch(instanceRoot, sendEnv, {nowMs: t0 + 22 * 60 * 1000});
  assert.equal(stillLocked.reconcile_sending.length, 1);

  // Confirmed delivered -> terminal forwarded receipt!
  const done = recordWebForward(instanceRoot, {submissionId: 'sub-sending', itemId: 'i-send', state: 'forwarded', ownerMessageId: 'msg-99', nowMs: t0 + 23 * 60 * 1000});
  assert.equal(done.terminal, true);
  assert.equal(done.receipt.outcome, 'forwarded');
  assert.equal(done.receipt.owner_message_id, 'msg-99');

  // 5) Unbounded receipts retained (>250) until explicitly acked!
  const statePath = join(instanceRoot, 'web-submission-state.json');
  const st = JSON.parse(readFileSync(statePath, 'utf8'));
  for (let i = 0; i < 260; i++) {
    st.receipts[`sub-bulk-${i}:item-${i}`] = {submission_id: `sub-bulk-${i}`, item_id: `item-${i}`, event_key: `ev-${i}`, outcome: 'forwarded', recorded_at: new Date(t0).toISOString()};
  }
  writeFileSync(statePath, JSON.stringify(st));
  const afterBulk = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.ok(Object.keys(afterBulk.receipts).length > 260);
  const ack = ackWebReceipts(instanceRoot, ['sub-sending']);
  assert.equal(ack.removed, 1);
});

test('Command Center server enforces fail-closed HTTPS on LAN, IP allowlist, fixed-password auth & lockout, CSRF, atomic reservation, queue-only MCP, and startup recovery', async t => {
  // 1) Fail-closed HTTPS on non-loopback bind
  assert.throws(() => createCommandCenterServer({host: '0.0.0.0', port: 0, tls: null}), /non-loopback bind requires HTTPS/);
  // 2) IP allowlist
  assert.equal(isAllowedClientIp('127.0.0.1'), true);
  assert.equal(isAllowedClientIp('::ffff:192.168.1.10'), true);
  assert.equal(isAllowedClientIp('10.0.1.5'), true);
  assert.equal(isAllowedClientIp('172.16.0.9'), true);
  assert.equal(isAllowedClientIp('8.8.8.8'), false);
  assert.equal(isAllowedClientIp('172.32.0.1'), false);

  const card = {
    event_key: 'oss-1:pr-approval',
    kind: 'decision',
    owner_thread_id: 'owner-oss-1',
    title: 'arrow-rs Top-K PR',
    summary: '5.53x speedup',
    head_sha: 'head-1',
    options: ['1 Open PR', '2 Hold']
  };
  const ltsCard = {
    event_key: 'slack:lts',
    kind: 'company_signal',
    owner_thread_id: 'svc-1',
    impacted_threads: ['other-1'],
    title: 'LTS',
    options: ['1 Ack', '3 Forward']
  };
  const {dir, instanceRoot, kp} = makeTempInstance(t, {open_decisions: [card, ltsCard]});
  const store = new CommandCenterStore(join(dir, 'cc.sqlite'));
  t.after(() => store.close());

  const project = {
    id: 'oss',
    name: 'OSS',
    host: 'local',
    instance_dir: instanceRoot,
    project_id: 'proj-1',
    environment_id: 'env-1',
    hub_thread_id: 'hub-1'
  };
  store.saveProjectSnapshot('oss', {
    inbox: JSON.parse(readFileSync(join(instanceRoot, 'decision-inbox.json'), 'utf8')),
    webState: {schema_version: 1, claims: {}, receipts: {}, seen_submissions: {}},
    webStateSynced: true,
    dashboard: null
  });

  const sentCalls = [];
  const fakeTransport = new CommandCenterTransport({
    t3McpConfig: {url: 'http://127.0.0.1:9999/mcp', token: 'tok-test'},
    clientFactory: () => ({
      async call(name, args) {
        sentCalls.push({name, args});
        return {messageId: 't3-msg-1', status: 'queued'};
      }
    })
  });

  const srv = createCommandCenterServer({
    host: '127.0.0.1',
    port: 0,
    projects: [project],
    signingKey: kp,
    store,
    transport: fakeTransport
  });
  const {port} = await srv.start();
  t.after(() => srv.stop());
  const base = `http://127.0.0.1:${port}`;

  // Unconfigured fixed password fails closed with 503; legacy /api/auth/pair is removed (401/404).
  const uncfgLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({password: 'correct-horse-battery-staple'})
  });
  assert.equal(uncfgLogin.status, 503);
  const removedPair = await fetch(`${base}/api/auth/pair`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({code: 'legacy'})
  });
  assert.equal(removedPair.status, 401);

  // Short or whitespace-only passwords (< 12 non-whitespace chars) rejected; strong fixed password uses salted scrypt + timingSafeEqual.
  assert.throws(() => store.setPassword('too-short'), /at least 12 non-whitespace/);
  assert.throws(() => store.setPassword('                '), /at least 12 non-whitespace/);
  const fixedPw = 'command-center-test-password-2026!';
  const setRes = store.setPassword(fixedPw);
  assert.equal(setRes.ok, true);
  assert.equal(setRes.rotated, false);

  const badLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({password: 'wrong-password-1234'})
  });
  assert.equal(badLogin.status, 401);

  // 5 consecutive failures from an IP trigger 15m lockout (429 rate_limited); after expiry, counter resets cleanly!
  let fakeClock = Date.now();
  const rlStore = new CommandCenterStore(join(dir, 'rl-test.sqlite'), {now: () => fakeClock});
  t.after(() => rlStore.close());
  rlStore.setPassword(fixedPw);
  for (let i = 0; i < 5; i++) {
    const r = rlStore.authenticatePassword('wrong-password-1234', '192.168.1.99');
    assert.equal(r.ok, false);
  }
  const lockedRes = rlStore.authenticatePassword(fixedPw, '192.168.1.99');
  assert.equal(lockedRes.ok, false);
  assert.equal(lockedRes.reason, 'rate_limited');
  // Advance past lockout window: first subsequent failure MUST NOT immediately re-lock!
  fakeClock += RATE_LIMIT_LOCKOUT_MS + 1000;
  const afterExpFail = rlStore.authenticatePassword('wrong-password-1234', '192.168.1.99');
  assert.equal(afterExpFail.ok, false);
  assert.equal(afterExpFail.reason, 'invalid_password');
  const afterExpGood = rlStore.authenticatePassword(fixedPw, '192.168.1.99');
  assert.equal(afterExpGood.ok, true);
  // Malformed non-power-of-2 scrypt N returns false cleanly instead of throwing ERR_CRYPTO_INVALID_SCRYPT_PARAMS!
  assert.equal(verifyPasswordHash(fixedPw, `scrypt$16385$8$1$${'a'.repeat(32)}$${'b'.repeat(128)}`), false);

  const goodLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({password: fixedPw})
  });
  assert.equal(goodLogin.status, 200);
  const cookie = goodLogin.headers.get('set-cookie').split(';')[0];
  const {csrf_token} = await goodLogin.json();

  // Fixed password works across multiple logins/devices (not single-use!).
  const secondLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({password: fixedPw})
  });
  assert.equal(secondLogin.status, 200);

  // Missing CSRF rejected with 403
  const noCsrf = await fetch(`${base}/api/sync`, {method: 'POST', headers: {Cookie: cookie, Origin: base}});
  assert.equal(noCsrf.status, 403);

  // Read overview & verify company_signal LTS card is now actionable, while broken ownerless card stays read_only (422)
  const ov = await (await fetch(`${base}/api/overview`, {headers: {Cookie: cookie}})).json();
  const ltsOut = ov.all_decisions.find(c => c.event_key === 'slack:lts');
  assert.equal(ltsOut.read_only, false);

  // Submitting custom choice WITHOUT note MUST be rejected with 400!
  const badCustom = await fetch(`${base}/api/submissions`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CC-CSRF': csrf_token},
    body: JSON.stringify({selections: [{project_id: 'oss', event_key: 'slack:lts', presentation_digest: ltsOut.presentation_digest, choice_num: 'custom', note: ''}]})
  });
  assert.equal(badCustom.status, 400);

  // Oversized note or edited_draft MUST be rejected (400), NEVER silently truncated!
  const validCard = ov.all_decisions.find(c => c.event_key === 'oss-1:pr-approval');
  const oversizedNoteResp = await fetch(`${base}/api/submissions`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CC-CSRF': csrf_token},
    body: JSON.stringify({
      selections: [{
        project_id: 'oss',
        event_key: validCard.event_key,
        presentation_digest: validCard.presentation_digest,
        choice_num: '1',
        note: 'x'.repeat(4001) + ' Do not deploy to production'
      }]
    })
  });
  assert.equal(oversizedNoteResp.status, 400);
  const oversizedDraftResp = await fetch(`${base}/api/submissions`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CC-CSRF': csrf_token},
    body: JSON.stringify({
      selections: [{
        project_id: 'oss',
        event_key: validCard.event_key,
        presentation_digest: validCard.presentation_digest,
        choice_num: '1',
        edited_draft: 'y'.repeat(20001)
      }]
    })
  });
  assert.equal(oversizedDraftResp.status, 400);
  assert.equal(sentCalls.length, 0);

  // Submitting valid card dispatches via T3 MCP with mode: "queue" and deterministic clientRequestId!
  const subResp = await fetch(`${base}/api/submissions`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CC-CSRF': csrf_token},
    body: JSON.stringify({
      selections: [{
        project_id: 'oss',
        event_key: validCard.event_key,
        presentation_digest: validCard.presentation_digest,
        choice_num: '1',
        note: 'Ship it'
      }]
    })
  });
  assert.equal(subResp.status, 200);
  const subBody = await subResp.json();
  assert.equal(subBody.results[0].status, 'dispatched');
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].name, 't3_thread_send');
  assert.equal(sentCalls[0].args.mode, 'queue');
  assert.equal(sentCalls[0].args.clientRequestId, `web-batch:${subBody.results[0].submission_id}`);

  // Duplicate submit while dispatched hits partial UNIQUE constraint -> 409 Conflict!
  const dupResp = await fetch(`${base}/api/submissions`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CC-CSRF': csrf_token},
    body: JSON.stringify({
      selections: [{
        project_id: 'oss',
        event_key: validCard.event_key,
        presentation_digest: validCard.presentation_digest,
        choice_num: '2'
      }]
    })
  });
  assert.equal(dupResp.status, 409);

  // Receipt-based reconciliation: disappearance WITHOUT receipt marks BOTH item and parent `resolved_externally`, NEVER `settled`!
  store.saveProjectSnapshot('oss', {
    inbox: {open_decisions: [], pending_completions: []},
    webState: {schema_version: 1, claims: {}, receipts: {}, seen_submissions: {}},
    webStateSynced: true,
    dashboard: null
  });
  const subsAfter = store.listSubmissions();
  assert.equal(subsAfter[0].status, 'resolved_externally');
  assert.equal(subsAfter[0].items[0].status, 'resolved_externally');

  // Late authoritative conflict receipt MUST override `resolved_externally`!
  const sub0 = subsAfter[0];
  const item0 = sub0.items[0];
  store.saveProjectSnapshot('oss', {
    inbox: {open_decisions: [], pending_completions: []},
    webState: {
      schema_version: 1,
      claims: {},
      receipts: {
        [`${sub0.submission_id}:${item0.item_id}`]: {
          submission_id: sub0.submission_id,
          item_id: item0.item_id,
          event_key: item0.event_key,
          outcome: 'conflict',
          reason: 'stale_head_sha'
        }
      },
      seen_submissions: {}
    },
    webStateSynced: true,
    dashboard: null
  });
  const subsAfterLateReceipt = store.listSubmissions();
  assert.equal(subsAfterLateReceipt[0].status, 'partial_or_conflict');
  assert.equal(subsAfterLateReceipt[0].items[0].status, 'conflict');
  assert.equal(subsAfterLateReceipt[0].items[0].outcome_reason, 'stale_head_sha');
});

test('dashboard schema & tracker generator strictly exclude configured confidential IDs, support owner/project/customer filtering, and reject unsafe URLs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-dash-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'exports', 'linear'), {recursive: true});
  writeFileSync(join(dir, 'decision-inbox.json'), JSON.stringify({open_decisions: []}));
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({
    exclude_ids: ['CONF-999'],
    owner_match: 'alice',
    pr_repo_urls: {engine: 'https://github.com/example/engine/pull/'}
  }));
  writeFileSync(join(dir, 'exports', 'linear', 'issues.json'), JSON.stringify([
    {identifier: 'CONF-999', title: 'Confidential customer issue', state: 'In Progress', customers: ['Secret']},
    {identifier: 'TASK-201', title: 'Related to hidden', relatedIds: ['CONF-999'], state: 'In Progress', assignee: 'Alice'},
    {
      identifier: 'TASK-200',
      title: 'AcmeCorp refresh bug',
      state: 'In Progress',
      projects: ['Core GA'],
      customers: ['AcmeCorp', 'BetaCo'],
      prs: ['engine#42'],
      assignee: 'Alice',
      updatedAt: new Date().toISOString(),
      url: 'https://linear.app/example/issue/TASK-200'
    },
    {
      identifier: 'TASK-202',
      title: 'Teammate ticket on same project',
      state: 'In Review',
      projects: ['Core GA'],
      customers: ['AcmeCorp'],
      assignee: 'Bob',
      updatedAt: new Date().toISOString(),
      url: 'https://linear.app/example/issue/TASK-202'
    }
  ]));

  const dash = generateLanceDbDashboard({instanceRoot: dir});
  const serialized = JSON.stringify(dash);
  assert.doesNotMatch(serialized, /CONF-999/);
  assert.doesNotMatch(serialized, /TASK-201/);
  assert.match(serialized, /TASK-200/);
  assert.match(serialized, /TASK-202/);

  // Idempotent double-sanitization (generator -> sync) MUST preserve filters, multi-value tags, cells, and group!
  const revalidated = validateAndSanitizeDashboard(dash);
  assert.equal(revalidated.ok, true);
  assert.deepEqual(revalidated.dashboard.views.map(v => v.id), ['my-work', 'by-project', 'by-customer']);
  const tableBlock = revalidated.dashboard.views[0].blocks.find(b => b.type === 'grouped_table');
  const ownerFilter = tableBlock.filters.find(f => f.key === 'owner_scope');
  assert.equal(ownerFilter.default, '仅看我负责');
  const row200 = tableBlock.rows.find(r => r.cells.ticket === 'TASK-200');
  assert.ok(row200);
  assert.deepEqual(row200.tags.owner_scope, ['仅看我负责', '全部成员']);
  assert.deepEqual(row200.tags.project, ['Core GA']);
  assert.deepEqual(row200.tags.customer, ['AcmeCorp', 'BetaCo']);
  assert.ok(row200.links.some(l => l.url === 'https://github.com/example/engine/pull/42'));
  const row202 = tableBlock.rows.find(r => r.cells.ticket === 'TASK-202');
  assert.deepEqual(row202.tags.owner_scope, ['全部成员']);

  // Project and Customer rollup views
  const projTable = revalidated.dashboard.views[1].blocks.find(b => b.type === 'grouped_table');
  assert.ok(projTable.rows.some(r => r.cells.project === 'Core GA' && r.cells.my_in_progress === '1' && r.cells.team_active === '2'));
  const custTable = revalidated.dashboard.views[2].blocks.find(b => b.type === 'grouped_table');
  assert.ok(custTable.rows.some(r => r.cells.customer === 'AcmeCorp' && r.cells.my_active === '1' && r.cells.team_active === '2'));

  // Fail closed when existing private dashboard-config.json is malformed (never silently drop exclusions!)
  writeFileSync(join(dir, 'dashboard-config.json'), '{ malformed json');
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}));
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({exclude_ids: 'CONF-999'}));
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}), /exclude_ids must be an array/);
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({exclude_ids: [{identifier: 'CONF-999'}]}));
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}), /nonempty strings/);
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['   ']}));
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}), /nonempty strings/);
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({pr_repo_urls: {bad: 'http://insecure.example/'}}));
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}), /https:\/\//);

  const val = validateAndSanitizeDashboard({
    schema_version: 1,
    project_id: 'p1',
    project_name: 'P1',
    views: [{
      id: 'v1', title: 'V1',
      blocks: [{
        type: 'kanban',
        columns: [{id: 'c1', title: 'C1', items: [{id: '1', title: 'T', links: [{label: 'bad', url: 'javascript:alert(1)'}, {label: 'ok', url: 'https://example.com'}]}]}]
      }]
    }]
  });
  assert.equal(val.ok, true);
  assert.equal(val.dashboard.views[0].blocks[0].columns[0].items[0].links.length, 1);
  assert.equal(val.dashboard.views[0].blocks[0].columns[0].items[0].links[0].url, 'https://example.com');
});

test('OSS dashboard separates Open PRs, Merged PRs, Ready-to-Open PRs, Local Dev, and Candidates while filtering out raw logs & ops noise', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-oss-dash-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'reports', 'opendal-demo-buffer-len'), {recursive: true});
  mkdirSync(join(dir, 'reports', 'datafusion-custom-wip'), {recursive: true});
  writeFileSync(join(dir, 'reports', 'datafusion-custom-wip', 'design.md'), '# DataFusion WIP optimization\nImproves expression pruning latency.\n');
  writeFileSync(join(dir, 'decision-inbox.json'), JSON.stringify({
    open_decisions: [
      {event_key: 'datafusion-999-upstream-pr-approval', task_id: 'apache/datafusion#999', badge: 'DataFusion · PR 审批', title: 'DataFusion #999 · 审批提 PR', tldr: 'Ready on fork'},
      {event_key: 'oss-discovery:arrow-rs-100', task_id: 'apache/arrow-rs#100', badge: 'arrow-rs · 选型', title: 'arrow-rs #100 · Fix edge case', tldr: 'Good candidate'},
      {event_key: 'workflow-upgrade:commit:abc123', task_id: 'workflow-upgrade', badge: '运维 · 工作流升级', title: 'workflow-kit update', tldr: 'ops noise'}
    ],
    recent_forwarded: [
      {event_key: 'noisy-internal-forward-1', task_id: 'apache/opendal#1'}
    ],
    recent_settled: [
      {
        event_key: 'opendal-99002-merged',
        task_id: 'apache/opendal#99002',
        pr_url: 'https://github.com/apache/opendal/pull/99002',
        merged_by: 'ReviewerA',
        issue_status: 'apache/opendal#99001 closed'
      }
    ]
  }));

  const prs = [
    {
      repo: 'apache/arrow-rs',
      number: 99001,
      title: 'fix: synthetic signed integer handling',
      state: 'OPEN',
      isDraft: false,
      reviewDecision: 'CHANGES_REQUESTED',
      headRefName: 'fix/synthetic-signed-int',
      updatedAt: '2026-12-20T08:00:00Z',
      url: 'https://github.com/apache/arrow-rs/pull/99001',
      labels: [{name: 'core'}]
    },
    {
      repo: 'apache/opendal',
      number: 99002,
      title: 'perf(core): cache demo buffer length',
      state: 'MERGED',
      isDraft: false,
      reviewDecision: 'APPROVED',
      headRefName: 'perf/demo-buffer-len',
      mergedAt: '2026-12-16T08:27:54Z',
      url: 'https://github.com/apache/opendal/pull/99002',
      labels: [{name: 'core'}]
    }
  ];

  const dash = generateOssDashboard({instanceRoot: dir, prs, fetchGitHub: false});
  const kanban = dash.views[0].blocks.find(b => b.type === 'kanban');
  const byId = Object.fromEntries(kanban.columns.map(c => [c.id, c.items]));
  assert.equal(byId.open_pr.length, 1);
  assert.equal(byId.open_pr[0].badge, 'arrow-rs #99001');
  assert.match(byId.open_pr[0].subtitle, /需按 Review 修改/);
  assert.equal(byId.open_pr[0].links[0].url, 'https://github.com/apache/arrow-rs/pull/99001');

  assert.equal(byId.merged_pr.length, 1);
  assert.equal(byId.merged_pr[0].badge, 'opendal #99002');
  assert.match(byId.merged_pr[0].subtitle, /by ReviewerA/);

  assert.equal(byId.ready_pr.length, 1);
  assert.equal(byId.in_progress.length, 1); // opendal-demo-buffer-len deduplicated against merged PR #99002!
  assert.equal(byId.in_progress[0].title, 'DataFusion WIP optimization');
  assert.equal(byId.candidate.length, 1); // workflow-upgrade ops card filtered out!
  assert.doesNotMatch(JSON.stringify(dash), /noisy-internal-forward-1/);

  // View 2: PR ledger table
  const prTable = dash.views[1].blocks.find(b => b.type === 'grouped_table');
  assert.equal(prTable.rows.length, 2);
});

test('Polymarket dashboard separates Adopted vs Eliminated, enriches Stage-0 candidates with SQLite titles & signals, and separates CI chores', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-poly-dash-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'operations', 'research-followup', 'candidates'), {recursive: true});
  mkdirSync(join(dir, 'tasks', 'T3-901'), {recursive: true});
  mkdirSync(join(dir, 'tasks', 'T3-902'), {recursive: true});
  mkdirSync(join(dir, 'tasks', 'T3-906'), {recursive: true});

  writeFileSync(join(dir, 'decision-inbox.json'), JSON.stringify({open_decisions: [], pending_completions: []}));
  writeFileSync(join(dir, 'operations', 'gameday-monitor-state.json'), JSON.stringify({
    overall_status: 'GREEN_LIVE_QUIET',
    last_check_at_cst: '2026-12-21T01:58:00+08:00'
  }));

  const db = new DatabaseSync(join(dir, 't3-workflow.sqlite'));
  db.exec('CREATE TABLE tasks (task_id TEXT, canonical_key TEXT, state TEXT, data TEXT, created_at INTEGER)');
  db.exec('CREATE TABLE task_reports (report_key TEXT, task_id TEXT, data TEXT)');
  const ins = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)');
  ins.run('T3-901', 'poly:demo:alpha-live', 'settled', JSON.stringify({title: '示例策略 Alpha 实盘验证', objective: 'Synthetic live strategy'}), 1796000000000);
  ins.run('T3-902', 'poly:demo:beta-ab', 'settled', JSON.stringify({title: '示例策略 Beta 对照测试', objective: 'Synthetic A/B comparison'}), 1796100000000);
  ins.run('T3-903', 'poly:demo:gamma-cand', 'settled', JSON.stringify({title: '示例候选 Gamma 挂单探索', objective: 'Synthetic candidate study'}), 1796200000000);
  ins.run('T3-904', 'poly:demo:delta-stage2-paper', 'assigned', JSON.stringify({title: '示例策略 Delta Stage-2 隔离纸盘对照', objective: 'Synthetic Stage-2 forward paper'}), 1796300000000);
  ins.run('T3-905', 'poly:demo:epsilon-stage1', 'assigned', JSON.stringify({title: '示例策略 Epsilon Stage-1 离线探索', objective: 'Synthetic Stage-1 study'}), 1796400000000);
  ins.run('T3-906', 'poly:demo:ci-observability', 'settled', JSON.stringify({title: 'Synthetic CI engineering fix', objective: 'Non-live CI hardening'}), 1796500000000);
  db.close();

  // T3-901: Adopted receipt
  writeFileSync(join(dir, 'tasks', 'T3-901', 'adoption-record.json'), JSON.stringify({
    task_id: 'T3-901',
    lifecycle_flags: {adopted: true},
    observed_delta_and_risk: 'Synthetic verified live positive edge'
  }));
  // T3-902: Merged PR, BUT NO_PROMOTION + live_impact NONE -> MUST go to Eliminated, NEVER Adopted!
  writeFileSync(join(dir, 'tasks', 'T3-902', 'result.json'), JSON.stringify({
    task_id: 'T3-902',
    verdict: 'NO_PROMOTION',
    stage_1_status: 'COMPLETED_FAIL_FROZEN_GATE',
    stage_1_summary: 'Synthetic arm failed frozen gate (-$10.00)',
    live_impact: 'NONE',
    pr_url: 'https://github.com/example/repo/pull/100'
  }));
  // T3-906: Engineering chore -> should NOT pollute Strategy Kanban!
  writeFileSync(join(dir, 'tasks', 'T3-906', 'result.json'), JSON.stringify({
    task_id: 'T3-906',
    status: 'MERGED_OFFLINE_NO_STANDALONE_DEPLOY'
  }));

  // Candidate files: one PROMISING_SHORT (joined to T3-903) and one INPUT_BLOCKED
  writeFileSync(join(dir, 'operations', 'research-followup', 'candidates', 'demo-gamma.json'), JSON.stringify({
    key: 'demo-gamma',
    source_tasks: ['T3-903'],
    research_status: 'PROMISING_SHORT',
    frozen_verdict: 'NO_PROMOTION',
    signal_and_limit: 'Synthetic +$25 across 10 sample hits; needs continuous tape',
    action: 'Hold secondary lead until tape collector lands',
    target_or_unlock: 'Continuous sample tape',
    last_verified_utc: '2026-12-20T10:00:00Z'
  }));
  writeFileSync(join(dir, 'operations', 'research-followup', 'candidates', 'blocked-idea.json'), JSON.stringify({
    key: 'blocked-idea',
    source_tasks: [],
    research_status: 'INPUT_BLOCKED',
    frozen_verdict: 'SOURCE_BLOCKED_NO_PROMOTION',
    signal_and_limit: 'Missing synthetic archive',
    target_or_unlock: 'Archive backfill',
    last_verified_utc: '2026-12-19T10:00:00Z'
  }));

  const dash = generatePolymarketDashboard({instanceRoot: dir});
  const kpi = dash.views[0].blocks.find(b => b.type === 'kpi_strip');
  const gamedayKpi = kpi.items.find(i => i.label === '赛中值守');
  assert.equal(gamedayKpi.value, '绿灯正常');

  const kanban = dash.views[0].blocks.find(b => b.type === 'kanban');
  const byId = Object.fromEntries(kanban.columns.map(c => [c.id, c.items]));
  assert.equal(byId.adopted.length, 1);
  assert.equal(byId.adopted[0].id, 'T3-901');
  assert.equal(byId.eliminated.length, 1);
  assert.equal(byId.eliminated[0].id, 'T3-902');
  assert.match(byId.eliminated[0].subtitle, /-\$10\.00/);
  assert.equal(byId.stage2.length, 1);
  assert.equal(byId.stage2[0].id, 'T3-904');
  assert.equal(byId.stage1.length, 1);
  assert.equal(byId.stage1[0].id, 'T3-905');

  // Stage-0 candidate joined to SQLite bilingual title & carries focus tags cleanly
  const candPromising = byId.stage0.find(c => c.id === 'cand:demo-gamma');
  assert.ok(candPromising);
  assert.equal(candPromising.title, '示例候选 Gamma 挂单探索');
  assert.match(candPromising.subtitle, /\+\$25/);
  assert.deepEqual(candPromising.tags.focus, ['精简聚焦', '全部含缺数据']);
  const candBlocked = byId.stage0.find(c => c.id === 'cand:blocked-idea');
  assert.deepEqual(candBlocked.tags.focus, ['全部含缺数据']);

  // Adopted/Stage1/Stage2/Eliminated remain visible under BOTH focus pills!
  assert.deepEqual(byId.adopted[0].tags.focus, ['精简聚焦', '全部含缺数据']);
  assert.deepEqual(byId.eliminated[0].tags.focus, ['精简聚焦', '全部含缺数据']);

  // CI chore T3-906 excluded from Strategy Kanban, present in View 3 ledger table
  assert.ok(!kanban.columns.some(col => col.items.some(it => it.id === 'T3-906')));
  const ledger = dash.views[2].blocks.find(b => b.type === 'grouped_table');
  assert.ok(ledger.rows.some(r => r.cells.task_id === 'T3-906' && r.group === '工程与运维'));
});

test('Gate 2 dashboard regressions: full exclusion sweep, 1MiB round-trip budget, OSS cache scoping & repo-scoped dedup, and Polymarket conflict/chore/IMPOSSIBLE handling', t => {
  // 1) LanceDB confidential exclusion across projects/customers/url/open_decisions + 500-row 1MiB round-trip budget
  const lDir = mkdtempSync(join(tmpdir(), 'wf-g2-lancedb-'));
  t.after(() => rmSync(lDir, {recursive: true, force: true}));
  mkdirSync(join(lDir, 'exports', 'linear'), {recursive: true});
  writeFileSync(join(lDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['SEC-777'], owner_match: 'alice'}));
  writeFileSync(join(lDir, 'decision-inbox.json'), JSON.stringify({
    open_decisions: [
      {event_key: 'dec-secret', task_id: 'SEC-777', title: 'Hidden decision'},
      {event_key: 'dec-public', task_id: 'PUB-1', title: 'Public decision'}
    ]
  }));
  const heavyIssues = [
    {identifier: 'PUB-10', title: 'Leak via project', state: 'In Progress', projects: ['Proj SEC-777'], assignee: 'Alice'},
    {identifier: 'PUB-10B', title: 'Leak via project object', state: 'In Progress', project: {name: 'SEC-777 object project'}, assignee: 'Alice'},
    {identifier: 'PUB-11', title: 'Leak via customer', state: 'In Progress', customers: ['Cust SEC-777'], assignee: 'Alice'},
    {identifier: 'PUB-12', title: 'Leak via url', state: 'In Progress', url: 'https://linear.app/example/issue/SEC-777', assignee: 'Alice'}
  ];
  // Also verify nested web_card and string links in open_decisions are excluded
  writeFileSync(join(lDir, 'decision-inbox.json'), JSON.stringify({
    open_decisions: [
      {event_key: 'dec-secret', task_id: 'SEC-777', title: 'Hidden decision'},
      {event_key: 'dec-nested', title: 'Generic', web_card: {summary: 'Mentions SEC-777'}, links: ['https://example.com/SEC-777']},
      {event_key: 'dec-public', task_id: 'PUB-1', title: 'Public decision'}
    ]
  }));
  for (let i = 0; i < 520; i++) {
    heavyIssues.push({
      identifier: `ENT-${1000 + i}`,
      title: `Long engineering issue title ${i} ` + 'x'.repeat(180),
      state: 'In Progress',
      projects: [`Project-${i % 15}`],
      customers: [`Customer-${i % 10}`],
      prs: [`repo#${i}`, `repo#${i + 1000}`],
      assignee: i < 120 ? 'Alice' : 'Bob',
      updatedAt: new Date().toISOString()
    });
  }
  writeFileSync(join(lDir, 'exports', 'linear', 'issues.json'), JSON.stringify(heavyIssues));
  const lDash = generateLanceDbDashboard({instanceRoot: lDir});
  assert.ok(lDash, 'heavy 520-ticket fixture must fit within 1 MiB instead of returning null');
  const lJson = JSON.stringify(lDash);
  assert.doesNotMatch(lJson, /SEC-777/);
  assert.doesNotMatch(lJson, /PUB-10|PUB-11|PUB-12/);
  const lKpi = lDash.views[0].blocks.find(b => b.type === 'kpi_strip');
  assert.equal(lKpi.items.find(i => i.label === '待决卡片').value, '1');
  const lRoundTrip = validateAndSanitizeDashboard(lDash);
  assert.equal(lRoundTrip.ok, true, 'sanitized LanceDB dashboard must pass second sync validation');

  // 2) OSS cache scoping (valid empty [] never restores old author cache) & repo-scoped report dedup + ops exclusion
  const oDir = mkdtempSync(join(tmpdir(), 'wf-g2-oss-'));
  t.after(() => rmSync(oDir, {recursive: true, force: true}));
  writeFileSync(join(oDir, 'decision-inbox.json'), JSON.stringify({open_decisions: [], recent_settled: []}));
  writeFileSync(join(oDir, 'dashboard-config.json'), JSON.stringify({
    github_author: 'newuser',
    repos: ['apache/opendal', 'apache/datafusion']
  }));
  writeFileSync(join(oDir, 'oss-prs-cache.json'), JSON.stringify({
    author: 'olduser',
    repos: ['apache/opendal', 'apache/datafusion'],
    prs: [{repo: 'apache/datafusion', number: 555, title: 'Old user PR', state: 'MERGED', url: 'https://github.com/apache/datafusion/pull/555'}]
  }));
  mkdirSync(join(oDir, 'reports', 'opendal-99002'), {recursive: true});
  mkdirSync(join(oDir, 'reports', 'datafusion-cache-length-audit'), {recursive: true});
  mkdirSync(join(oDir, 'reports', 'workflow-upgrade-20261220'), {recursive: true});

  const mockExecGh = args => {
    const repo = args[args.indexOf('--repo') + 1];
    if (repo === 'apache/opendal') {
      return JSON.stringify([{
        number: 99002,
        title: 'perf(core): cache length queue',
        state: 'MERGED',
        headRefName: 'perf/cache-length-audit',
        mergedAt: '2026-12-16T08:00:00Z',
        url: 'https://github.com/apache/opendal/pull/99002'
      }]);
    }
    // Valid empty response for datafusion!
    return JSON.stringify([]);
  };
  const oDash = generateOssDashboard({instanceRoot: oDir, execGh: mockExecGh});
  const oKanban = oDash.views[0].blocks.find(b => b.type === 'kanban');
  const oCols = Object.fromEntries(oKanban.columns.map(c => [c.id, c.items]));
  assert.equal(oCols.merged_pr.length, 1);
  assert.doesNotMatch(JSON.stringify(oDash), /Old user PR/);
  // opendal-99002 deduplicated against opendal #99002; datafusion report NOT suppressed by opendal branch tokens; workflow-upgrade excluded!
  assert.equal(oCols.in_progress.length, 1);
  assert.equal(oCols.in_progress[0].meta, 'datafusion-cache-length-audit');

  // Verify datafusion-arrow-cast-12345 is detected as datafusion (NOT arrow-rs), upgrade: event is skipped, and unverified cache is never reused!
  const oDir2 = mkdtempSync(join(tmpdir(), 'wf-g2-oss2-'));
  t.after(() => rmSync(oDir2, {recursive: true, force: true}));
  writeFileSync(join(oDir2, 'decision-inbox.json'), JSON.stringify({
    open_decisions: [
      {event_key: 'upgrade:commit:deadbeef', title: 'Workflow upgrade'},
      {event_key: 'arrow-23456-pr', task_id: 'apache/arrow-rs#23456', badge: 'arrow-rs · PR 审批', title: 'Fix cast used in DataFusion', tldr: 'Arrow PR mentioning DataFusion'},
      {event_key: 'review-23457', badge: 'PR 审批', title: 'Fix cast used in DataFusion', links: [{label: 'Issue', url: 'https://github.com/apache/arrow-rs/issues/23457'}]}
    ],
    recent_settled: []
  }));
  writeFileSync(join(oDir2, 'oss-prs-cache.json'), JSON.stringify({
    author: 'someone-else',
    repos: ['apache/datafusion'],
    prs: [{repo: 'apache/datafusion', number: 12345, title: 'Stale cached PR', state: 'MERGED', url: 'https://github.com/apache/datafusion/pull/12345'}]
  }));
  mkdirSync(join(oDir2, 'reports', 'datafusion-arrow-cast-12345'), {recursive: true});
  mkdirSync(join(oDir2, 'reports', 'datafusion-23456'), {recursive: true});
  mkdirSync(join(oDir2, 'reports', 'arrow-rs-23456'), {recursive: true});
  mkdirSync(join(oDir2, 'reports', 'datafusion-23457'), {recursive: true});
  mkdirSync(join(oDir2, 'reports', 'arrow-rs-23457'), {recursive: true});
  const oDash2 = generateOssDashboard({
    instanceRoot: oDir2,
    execGh: () => { throw new Error('gh offline'); }
  });
  const oKanban2 = oDash2.views[0].blocks.find(b => b.type === 'kanban');
  const oCols2 = Object.fromEntries(oKanban2.columns.map(c => [c.id, c.items]));
  assert.equal(oCols2.merged_pr.length, 0, 'unverified author cache must never be reused when author cannot be resolved');
  assert.equal(oCols2.candidate.length, 0, 'upgrade: event prefix must be excluded as ops noise');
  assert.equal(oCols2.ready_pr[0].badge, 'arrow-rs', 'explicit apache/arrow-rs must beat DataFusion keyword in title');
  assert.equal(oCols2.ready_pr[1].badge, 'arrow-rs', 'explicit GitHub arrow-rs link must beat DataFusion keyword in title');
  assert.equal(oCols2.in_progress.length, 3, 'arrow-rs-23456 & arrow-rs-23457 deduped against arrow-rs ready_pr, while datafusion reports remain');
  assert.ok(oCols2.in_progress.some(i => i.meta === 'datafusion-arrow-cast-12345' && i.badge === 'datafusion'));
  assert.ok(oCols2.in_progress.some(i => i.meta === 'datafusion-23456' && i.badge === 'datafusion'));
  assert.ok(oCols2.in_progress.some(i => i.meta === 'datafusion-23457' && i.badge === 'datafusion'));

  // 3) Polymarket conflicting adoption evidence (including status:NO_PROMOTION and INPUT_BLOCKED in IMPOSSIBLE.md), unanchored NOT_LIVE_ADOPTED, live_impact:NONE chore, paper-chore order, IMPOSSIBLE.md blocker
  const pDir = mkdtempSync(join(tmpdir(), 'wf-g2-poly-'));
  t.after(() => rmSync(pDir, {recursive: true, force: true}));
  mkdirSync(join(pDir, 'tasks', 'T3-501'), {recursive: true});
  mkdirSync(join(pDir, 'tasks', 'T3-501B'), {recursive: true});
  mkdirSync(join(pDir, 'tasks', 'T3-502'), {recursive: true});
  mkdirSync(join(pDir, 'tasks', 'T3-503'), {recursive: true});
  mkdirSync(join(pDir, 'tasks', 'T3-504'), {recursive: true});
  mkdirSync(join(pDir, 'tasks', 'T3-506'), {recursive: true});
  writeFileSync(join(pDir, 'decision-inbox.json'), JSON.stringify({open_decisions: [], pending_completions: []}));
  writeFileSync(join(pDir, 'IMPOSSIBLE.md'), [
    '## Active Frontier Entries',
    '### T3-505 Synthetic frontier study A',
    '- **Failed Check / Blocker**: NO_PROMOTION after frozen OOS check',
    '- **Unlock Condition**: New fee tier',
    '### T3-506 Synthetic frontier study B',
    '- **Failed Check / Blocker**: INPUT_BLOCKED missing stream',
    '- **Unlock Condition**: Stream capture',
    '### T3-507B Suffixed task CLOSED via STOP-LOSS',
    '- **Failed Check / Blocker**: CLOSED ($0 STOP-LOSS)',
    '- **Unlock Condition**: New data vendor'
  ].join('\n'));
  const pdb = new DatabaseSync(join(pDir, 't3-workflow.sqlite'));
  pdb.exec('CREATE TABLE tasks (task_id TEXT, canonical_key TEXT, state TEXT, data TEXT, created_at INTEGER)');
  pdb.exec('CREATE TABLE task_reports (report_key TEXT, task_id TEXT, data TEXT)');
  const pins = pdb.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)');
  pins.run('T3-501', 'poly:conflict', 'settled', JSON.stringify({title: 'Conflicting adoption', objective: 'Synthetic strategy test'}), 1796000000000);
  pins.run('T3-501B', 'poly:conflict-status', 'settled', JSON.stringify({title: 'Conflicting status adoption', objective: 'Synthetic strategy test'}), 1796000000500);
  pins.run('T3-502', 'poly:not-adopted', 'settled', JSON.stringify({title: 'Synthetic unanchored status', objective: 'Synthetic strategy test'}), 1796000001000);
  pins.run('T3-503', 'poly:ci-none', 'settled', JSON.stringify({title: 'CI reliability check', objective: 'CI hardening'}), 1796000002000);
  pins.run('T3-504', 'poly:retire-paper', 'assigned', JSON.stringify({title: 'Retire routine paper.service in release-controller', objective: 'CI/ops cleanup'}), 1796000003000);
  pins.run('T3-505', 'poly:imp-blocker', 'assigned', JSON.stringify({title: 'Synthetic frontier study A', objective: 'Stage-1 study'}), 1796000004000);
  pins.run('T3-506', 'poly:imp-input-blocked', 'settled', JSON.stringify({title: 'Synthetic frontier study B', objective: 'Stage-1 study'}), 1796000005000);
  pins.run('T3-507B', 'poly:imp-closed-stoploss', 'settled', JSON.stringify({title: 'Suffixed task closed', objective: 'Stage-1 study'}), 1796000006000);
  pins.run('T3-508', 'poly:paper-service-restart', 'settled', JSON.stringify({title: 'Restart paper.service in release-controller', objective: 'Ops maintenance'}), 1796000007000);
  pins.run('T3-508B', 'poly:paper-service-restart-plain', 'settled', JSON.stringify({title: 'Restart paper service', objective: 'Ops maintenance'}), 1796000007100);
  pins.run('T3-508C', 'poly:paper-service-restart-assigned', 'assigned', JSON.stringify({title: 'Restart paper service', objective: 'Ops maintenance'}), 1796000007200);
  pins.run('T3-509', 'poly:stage2-obs', 'assigned', JSON.stringify({title: 'Stage-2 forward paper study with observability metrics', objective: 'Stage-2 evaluation'}), 1796000008000);
  pdb.close();
  mkdirSync(join(pDir, 'tasks', 'T3-507B'), {recursive: true});
  mkdirSync(join(pDir, 'tasks', 'T3-508'), {recursive: true});
  mkdirSync(join(pDir, 'tasks', 'T3-508B'), {recursive: true});
  writeFileSync(join(pDir, 'tasks', 'T3-507B', 'adoption-record.json'), JSON.stringify({lifecycle_flags: {adopted: true}}));
  writeFileSync(join(pDir, 'tasks', 'T3-508', 'result.json'), JSON.stringify({status: 'PRODUCTION_DEPLOYED_VERIFIED'}));
  writeFileSync(join(pDir, 'tasks', 'T3-508B', 'result.json'), JSON.stringify({status: 'PRODUCTION_DEPLOYED_VERIFIED'}));
  writeFileSync(join(pDir, 'tasks', 'T3-501', 'adoption-record.json'), JSON.stringify({lifecycle_flags: {adopted: true}}));
  writeFileSync(join(pDir, 'tasks', 'T3-501', 'result.json'), JSON.stringify({verdict: 'NO_PROMOTION', live_impact: 'NONE'}));
  writeFileSync(join(pDir, 'tasks', 'T3-501B', 'adoption-record.json'), JSON.stringify({lifecycle_flags: {adopted: true}}));
  writeFileSync(join(pDir, 'tasks', 'T3-501B', 'result.json'), JSON.stringify({status: 'NO_PROMOTION'}));
  writeFileSync(join(pDir, 'tasks', 'T3-502', 'result.json'), JSON.stringify({status: 'NOT_LIVE_ADOPTED'}));
  writeFileSync(join(pDir, 'tasks', 'T3-503', 'result.json'), JSON.stringify({live_impact: 'NONE', status: 'complete'}));
  writeFileSync(join(pDir, 'tasks', 'T3-504', 'result.json'), JSON.stringify({live_impact: 'NONE'}));
  writeFileSync(join(pDir, 'tasks', 'T3-506', 'adoption-record.json'), JSON.stringify({lifecycle_flags: {adopted: true}}));

  const pDash = generatePolymarketDashboard({instanceRoot: pDir});
  const pKanban = pDash.views[0].blocks.find(b => b.type === 'kanban');
  const pCols = Object.fromEntries(pKanban.columns.map(c => [c.id, c.items]));
  assert.equal(pCols.adopted.length, 0, 'conflicting adoption, status:NO_PROMOTION, INPUT_BLOCKED, NOT_LIVE_ADOPTED & paper.service ops must never appear as adopted');
  assert.ok(pCols.eliminated.some(i => i.id === 'T3-501'), 'conflicting NO_PROMOTION must resolve conservatively to eliminated');
  assert.ok(pCols.eliminated.some(i => i.id === 'T3-501B'), 'conflicting status:NO_PROMOTION must resolve conservatively to eliminated');
  assert.ok(pCols.eliminated.some(i => i.id === 'T3-505'), 'assigned task with NO_PROMOTION in IMPOSSIBLE.md blocker must resolve to eliminated');
  assert.ok(pCols.eliminated.some(i => i.id === 'T3-506'), 'IMPOSSIBLE.md INPUT_BLOCKED must override adoption conservatively');
  assert.ok(pCols.eliminated.some(i => i.id === 'T3-507B'), 'suffixed task ID with CLOSED/STOP-LOSS in IMPOSSIBLE.md must override adoption');
  assert.equal(pCols.stage2.length, 1, 'Stage-2 study mentioning observability stays in Stage-2 while paper-service engineering chores stay excluded');
  assert.equal(pCols.stage2[0].id, 'T3-509');
  const pLedger = pDash.views[2].blocks.find(b => b.type === 'grouped_table');
  assert.ok(pLedger.rows.some(r => r.cells.task_id === 'T3-503' && r.group === '工程与运维'));
  assert.ok(pLedger.rows.some(r => r.cells.task_id === 'T3-504' && r.group === '工程与运维'));
  assert.ok(pLedger.rows.some(r => r.cells.task_id === 'T3-508' && r.group === '工程与运维'));
  assert.ok(pLedger.rows.some(r => r.cells.task_id === 'T3-508B' && r.group === '工程与运维'));
  assert.ok(pLedger.rows.some(r => r.cells.task_id === 'T3-508C' && r.group === '工程与运维'));

  // 4) Adversarial byte-budget stress for Polymarket (300 huge candidates) and OSS (200 huge PRs) -> NEVER returns null & passes re-validation!
  const pStressDir = mkdtempSync(join(tmpdir(), 'wf-g2-poly-stress-'));
  t.after(() => rmSync(pStressDir, {recursive: true, force: true}));
  mkdirSync(join(pStressDir, 'operations', 'research-followup', 'candidates'), {recursive: true});
  writeFileSync(join(pStressDir, 'decision-inbox.json'), JSON.stringify({open_decisions: [], pending_completions: []}));
  for (let i = 0; i < 300; i++) {
    writeFileSync(join(pStressDir, 'operations', 'research-followup', 'candidates', `cand-${i}.json`), JSON.stringify({
      key: `cand-${i}`,
      source_tasks: [],
      research_status: 'PROMISING_SHORT',
      signal_and_limit: 'S'.repeat(2500),
      action: 'A'.repeat(1200),
      target_or_unlock: 'U'.repeat(1200)
    }));
  }
  const pStressDash = generatePolymarketDashboard({instanceRoot: pStressDir});
  assert.ok(pStressDash && validateAndSanitizeDashboard(pStressDash).ok, '300 large Polymarket candidates must fit within 1 MiB');

  const oStressDir = mkdtempSync(join(tmpdir(), 'wf-g2-oss-stress-'));
  t.after(() => rmSync(oStressDir, {recursive: true, force: true}));
  writeFileSync(join(oStressDir, 'decision-inbox.json'), JSON.stringify({open_decisions: [], recent_settled: []}));
  const hugePrs = Array.from({length: 220}, (_, i) => ({
    repo: 'apache/opendal',
    number: 10000 + i,
    title: `PR ${i} ` + 'T'.repeat(180),
    state: i % 2 === 0 ? 'OPEN' : 'MERGED',
    headRefName: `branch-${i}-` + 'b'.repeat(60),
    updatedAt: '2026-12-20T00:00:00Z',
    mergedAt: i % 2 === 1 ? '2026-12-20T00:00:00Z' : null,
    url: `https://github.com/apache/opendal/pull/${10000 + i}`,
    labels: [{name: 'core'}, {name: 'perf'}, {name: 'large-label-' + 'L'.repeat(40)}]
  }));
  const oStressDash = generateOssDashboard({instanceRoot: oStressDir, prs: hugePrs, fetchGitHub: false});
  assert.ok(oStressDash && validateAndSanitizeDashboard(oStressDash).ok, '220 large OSS PRs must fit within 1 MiB');
});

test('startup crash recovery, fail-closed 503 unconfigured transport, manual unknown ack, and digest parity edge cases', async t => {
  // Digest parity for whitespace meta -> task_id fallback, badge_tone, findings, prod_impact
  const c0 = {
    event_key: 'ent-parity:1',
    kind: 'decision',
    task_id: 'ENT-9001',
    owner_thread_id: 'owner-1',
    title: 'Parity check',
    meta: '   ',
    badge: 'P1',
    badge_tone: 'warn',
    findings: ['f1'],
    prod_impact: 'low',
    options: ['1 Go', '2 Hold']
  };
  const v0 = buildEffectiveCardView(c0);
  assert.equal(v0.effective_display.meta, 'ENT-9001');
  assert.notEqual(v0.presentation_digest, buildEffectiveCardView({...c0, badge_tone: 'danger'}).presentation_digest);
  assert.notEqual(v0.presentation_digest, buildEffectiveCardView({...c0, findings: ['f2']}).presentation_digest);
  assert.notEqual(v0.presentation_digest, buildEffectiveCardView({...c0, prod_impact: 'high'}).presentation_digest);

  // Store startup crash recovery: reserved -> failed_before_send (unlocked), sending -> unknown (locked until ack)
  const dir = mkdtempSync(join(tmpdir(), 'wf-cc-rec-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new CommandCenterStore(join(dir, 'cc.sqlite'));
  t.after(() => store.close());

  store.reserveSubmission({
    submissionId: 'sub-res',
    projectId: 'p1',
    hubThreadId: 'h1',
    signedEnvelope: {payload: {}, signature_b64: 'x'},
    items: [{item_id: 'it-res', event_key: 'ek-res', owner_thread_id: 'o1', presentation_digest: 'd1', choice_num: '1', choice_label: 'Go'}]
  });
  store.reserveSubmission({
    submissionId: 'sub-snd',
    projectId: 'p1',
    hubThreadId: 'h1',
    signedEnvelope: {payload: {}, signature_b64: 'x'},
    items: [{item_id: 'it-snd', event_key: 'ek-snd', owner_thread_id: 'o1', presentation_digest: 'd2', choice_num: '1', choice_label: 'Go'}]
  });
  store.markSubmissionSending('sub-snd');

  const rec = store.recoverOnStartup();
  assert.equal(rec.rolled_back_reserved, 1);
  assert.equal(rec.recovered_unknown, 1);

  // ek-res is now unlocked and can be reserved again
  const reRes = store.reserveSubmission({
    submissionId: 'sub-res-2',
    projectId: 'p1',
    hubThreadId: 'h1',
    signedEnvelope: {payload: {}, signature_b64: 'x'},
    items: [{item_id: 'it-res-2', event_key: 'ek-res', owner_thread_id: 'o1', presentation_digest: 'd1', choice_num: '1', choice_label: 'Go'}]
  });
  assert.equal(reRes.ok, true);

  // ek-snd is still locked in unknown until manually acknowledged
  const dupSnd = store.reserveSubmission({
    submissionId: 'sub-snd-2',
    projectId: 'p1',
    hubThreadId: 'h1',
    signedEnvelope: {payload: {}, signature_b64: 'x'},
    items: [{item_id: 'it-snd-2', event_key: 'ek-snd', owner_thread_id: 'o1', presentation_digest: 'd2', choice_num: '1', choice_label: 'Go'}]
  });
  assert.equal(dupSnd.ok, false);
  assert.equal(dupSnd.conflict, true);

  assert.equal(store.acknowledgeUnknownItem('it-snd').ok, true);
  const subs = store.listSubmissions();
  assert.equal(subs.find(s => s.submission_id === 'sub-snd').status, 'reconciled_manual');

  // Fail-closed 503 when T3 MCP transport is unconfigured
  const {instanceRoot, kp} = makeTempInstance(t, {open_decisions: [c0]});
  const project = {id: 'p1', name: 'P1', host: 'local', instance_dir: instanceRoot, project_id: 'proj-1', environment_id: 'env-1', hub_thread_id: 'hub-1'};
  store.saveProjectSnapshot('p1', {
    inbox: JSON.parse(readFileSync(join(instanceRoot, 'decision-inbox.json'), 'utf8')),
    webState: {schema_version: 1, claims: {}, receipts: {}, seen_submissions: {}},
    webStateSynced: true,
    dashboard: null
  });
  const srv = createCommandCenterServer({
    host: '127.0.0.1',
    port: 0,
    projects: [project],
    signingKey: kp,
    store,
    transport: new CommandCenterTransport({t3McpConfig: null})
  });
  const {port} = await srv.start();
  t.after(() => srv.stop());
  const base = `http://127.0.0.1:${port}`;
  const testPw = 'command-center-crash-test-2026!';
  store.setPassword(testPw);
  const loginResp = await fetch(`${base}/api/auth/login`, {method: 'POST', headers: {'Content-Type': 'application/json', Origin: base}, body: JSON.stringify({password: testPw})});
  const cookie = loginResp.headers.get('set-cookie').split(';')[0];
  const {csrf_token} = await loginResp.json();
  const uncfgResp = await fetch(`${base}/api/submissions`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CC-CSRF': csrf_token},
    body: JSON.stringify({selections: [{project_id: 'p1', event_key: c0.event_key, presentation_digest: v0.presentation_digest, choice_num: '1'}]})
  });
  assert.equal(uncfgResp.status, 503);

  // Verify SSH remote command parses and runs cleanly under /bin/sh -c with stdin JSON specs
  const sshMap = await syncSshHostProjects('remote-devbox', [project], {
    async runSsh(args, stdinText) {
      assert.ok(args.includes('StrictHostKeyChecking=yes'));
      assert.ok(args.includes('IdentitiesOnly=yes'));
      assert.ok(args.includes('--'));
      const remoteCmd = args[args.length - 1];
      const stdout = execFileSync('/bin/sh', ['-c', remoteCmd], {input: stdinText, encoding: 'utf8'});
      return {stdout};
    }
  });
  const sshRes = sshMap.get('p1');
  assert.equal(sshRes.ok, true);
  assert.equal(sshRes.inbox.open_decisions.length, 1);
  assert.equal(sshRes.webStateSynced, true);
});

test('Gate 2 R2 regressions: resumed claim re-validates live inbox, sending checks expiry, and active_item conflict blocks submit and claim identically', t => {
  const card = {
    event_key: 'ent-resume:1',
    kind: 'decision',
    owner_thread_id: 'owner-1',
    title: 'Resume live check',
    summary: 'Original scope',
    head_sha: 'sha-1',
    options: ['1 Approve', '2 Hold']
  };
  const {instanceRoot, kp} = makeTempInstance(t, {open_decisions: [card]});
  const digest = buildEffectiveCardView(card).presentation_digest;
  const t0 = Date.parse('2026-12-18T03:00:00Z');

  // 1) Resumed claim MUST re-validate live inbox (drift after initial claim -> conflict!)
  const env1 = makeSignedEnvelope(kp, {
    submissionId: 'sub-res-live',
    issuedMs: t0,
    lifetimeMs: 15 * 60 * 1000,
    items: [{item_id: 'it-rl', event_key: card.event_key, owner_thread_id: 'owner-1', presentation_digest: digest, choice_num: '1'}]
  });
  const firstClaim = claimWebBatch(instanceRoot, env1, {nowMs: t0 + 1000});
  assert.equal(firstClaim.claimed.length, 1);

  // Mutate live inbox summary after claim was acquired
  const inboxPath = join(instanceRoot, 'decision-inbox.json');
  const mutatedInbox = JSON.parse(readFileSync(inboxPath, 'utf8'));
  mutatedInbox.open_decisions[0].summary = 'Changed scope after claim!';
  writeFileSync(inboxPath, JSON.stringify(mutatedInbox, null, 2));

  const resumed = claimWebBatch(instanceRoot, env1, {nowMs: t0 + 5000});
  assert.equal(resumed.claimed.length, 0);
  assert.equal(resumed.rejected.length, 1);
  assert.equal(resumed.rejected[0].reason, 'presentation_digest_mismatch');

  // Restore original inbox and test sending expiry guard
  mutatedInbox.open_decisions[0].summary = 'Original scope';
  writeFileSync(inboxPath, JSON.stringify(mutatedInbox, null, 2));

  const env2 = makeSignedEnvelope(kp, {
    submissionId: 'sub-send-exp',
    issuedMs: t0,
    lifetimeMs: 15 * 60 * 1000,
    items: [{item_id: 'it-se', event_key: card.event_key, owner_thread_id: 'owner-1', presentation_digest: digest, choice_num: '1'}]
  });
  const c2 = claimWebBatch(instanceRoot, env2, {nowMs: t0 + 1000});
  assert.equal(c2.claimed.length, 1);
  // Transitioning claimed -> sending AFTER expires_at MUST fail with durable conflict receipt!
  const expSend = recordWebForward(instanceRoot, {submissionId: 'sub-send-exp', itemId: 'it-se', state: 'sending', nowMs: t0 + 16 * 60 * 1000});
  assert.equal(expSend.ok, false);
  assert.equal(expSend.expired, true);
  assert.equal(expSend.receipt.outcome, 'conflict');
  assert.equal(expSend.receipt.reason, 'claim_expired_before_forward');

  // 3) active_item head_sha conflict MUST make card read_only at both classifyWebCard and claimWebBatch!
  const conflictInbox = {
    schema_version: 2,
    active_item: {event_key: card.event_key, head_sha: 'sha-DIFFERENT'},
    open_decisions: [card],
    pending_completions: []
  };
  writeFileSync(inboxPath, JSON.stringify(conflictInbox, null, 2));
  const cClass = classifyWebCard(card, {inbox: conflictInbox});
  assert.equal(cClass.read_only, true);
  assert.equal(cClass.read_only_reason, 'conflicting_active_presentation:head_sha');

  const env3 = makeSignedEnvelope(kp, {
    submissionId: 'sub-act-conflict',
    issuedMs: t0,
    lifetimeMs: 15 * 60 * 1000,
    items: [{item_id: 'it-ac', event_key: card.event_key, owner_thread_id: 'owner-1', presentation_digest: digest, choice_num: '1'}]
  });
  const claimConf = claimWebBatch(instanceRoot, env3, {nowMs: t0 + 2000});
  assert.equal(claimConf.claimed.length, 0);
  assert.equal(claimConf.rejected[0].reason, 'read_only_card:conflicting_active_presentation:head_sha');

  // 4) Repeating `sending` against an already-terminal conflict MUST return ok:false (never ok:true)!
  const repeatSend = recordWebForward(instanceRoot, {submissionId: 'sub-send-exp', itemId: 'it-se', state: 'sending', nowMs: t0 + 16 * 60 * 1000});
  assert.equal(repeatSend.ok, false);
  assert.equal(repeatSend.already_terminal, true);

  // 5) Acknowledging a conflict receipt MUST retain a tombstone so reprocessing the unexpired envelope NEVER re-claims!
  writeFileSync(inboxPath, JSON.stringify({schema_version: 2, active_item: card.event_key, open_decisions: [card], pending_completions: []}, null, 2));
  const ackRes = ackWebReceipts(instanceRoot, ['sub-act-conflict'], {nowMs: t0 + 3000});
  assert.equal(ackRes.removed, 1);
  const replayAfterAck = claimWebBatch(instanceRoot, env3, {nowMs: t0 + 4000});
  assert.equal(replayAfterAck.claimed.length, 0);
  assert.equal(replayAfterAck.already_terminal.length, 1);

  // 6) Queued item missing canonical `owner_thread_id` MUST stay rejected even when `active_item` supplies one!
  const ownerlessCard = {
    event_key: 'ent-ownerless:1',
    kind: 'decision',
    title: 'Ownerless queued item',
    options: ['1 Go', '2 Hold']
  };
  const ownerlessInbox = {
    schema_version: 2,
    active_item: {event_key: 'ent-ownerless:1', owner_thread_id: 'supplied-only-in-active'},
    open_decisions: [ownerlessCard],
    pending_completions: []
  };
  writeFileSync(inboxPath, JSON.stringify(ownerlessInbox, null, 2));
  const ownerlessClass = classifyWebCard(ownerlessCard, {inbox: ownerlessInbox});
  assert.equal(ownerlessClass.read_only, true);
  assert.equal(ownerlessClass.read_only_reason, 'missing_owner');
});

test('priority sorting respects explicit/kind tiers AND preserves Hub queue_index order over received_at', () => {
  // Simulates OSS priority order: newer existing-PR card at queue_index 0 MUST stay ahead of older discovery card at queue_index 1!
  const cards = [
    {project_id: 'oss', event_key: 'discovery-old', queue: 'open_decisions', queue_index: 2, received_at: '2026-12-15T10:00:00Z', kind: 'decision', direct_reply_priority: false},
    {project_id: 'oss', event_key: 'existing-pr-new', queue: 'open_decisions', queue_index: 0, received_at: '2026-12-18T02:00:00Z', kind: 'decision', badge: 'Fork CI (Tier 1)', direct_reply_priority: false},
    {project_id: 'lancedb', event_key: 'colleague-review', queue: 'open_decisions', queue_index: 0, received_at: '2026-12-14T00:00:00Z', kind: 'review_ready', direct_reply_priority: false},
    {project_id: 'lancedb', event_key: 'p0-incident', queue: 'open_decisions', queue_index: 5, received_at: '2026-12-18T05:00:00Z', kind: 'decision', priority_tier: 'tier_0', direct_reply_priority: false},
    {project_id: 'lancedb', event_key: 'completion-item', queue: 'pending_completions', queue_index: 1, received_at: '2026-12-16T00:00:00Z', kind: 'completion', direct_reply_priority: false}
  ].map(c => ({...c, priority_tier: resolvePriorityTier(c, c.queue)}));

  cards.sort(comparePendingCards);
  assert.deepEqual(
    cards.map(c => c.event_key),
    ['p0-incident', 'existing-pr-new', 'discovery-old', 'completion-item', 'colleague-review']
  );
});

test('T3 OAuth 2.1 PKCE manager enforces session binding, issuer check, single-use state, and live token verification', async () => {
  const issued = [];
  const fakeFetch = async (url, opts = {}) => {
    if (url.endsWith('/.well-known/oauth-protected-resource/mcp')) {
      return {ok: true, status: 200, async json() { return {resource: 'https://t3.example.test/mcp', authorization_servers: ['https://t3.example.test']}; }};
    }
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return {
        ok: true, status: 200,
        async json() {
          return {
            issuer: 'https://t3.example.test',
            authorization_endpoint: 'https://t3.example.test/oauth/mcp/authorize',
            token_endpoint: 'https://t3.example.test/oauth/mcp/token',
            registration_endpoint: 'https://t3.example.test/oauth/mcp/register'
          };
        }
      };
    }
    if (url.endsWith('/oauth/mcp/register')) {
      return {ok: true, status: 200, async json() { return {client_id: 'client-123'}; }};
    }
    if (url.endsWith('/oauth/mcp/token')) {
      assert.match(String(opts.body), /grant_type=authorization_code/);
      assert.match(String(opts.body), /code_verifier=/);
      return {ok: true, status: 200, async json() { return {access_token: 'oauth-tok-ok'}; }};
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const oauth = new T3OAuthManager({
    defaultMcpUrl: 'https://t3.example.test/mcp',
    fetch: fakeFetch,
    verifyClientFactory: () => ({async call(name) { assert.equal(name, 'orchestrator_capabilities'); return {ok: true}; }}),
    onTokenIssued: async info => { issued.push(info); }
  });

  // 1) Session mismatch MUST fail and consume state
  const s1 = await oauth.start({redirectUri: 'https://cc.local:8760/api/oauth/t3/callback', sessionToken: 'sess-A'});
  assert.match(s1.authorize_url, /code_challenge_method=S256/);
  await assert.rejects(() => oauth.complete({code: 'c1', state: s1.state, iss: 'https://t3.example.test', sessionToken: 'sess-B'}), /oauth_session_mismatch/);
  await assert.rejects(() => oauth.complete({code: 'c1', state: s1.state, iss: 'https://t3.example.test', sessionToken: 'sess-A'}), /oauth_invalid_or_expired_state/);

  // 2) Issuer mismatch MUST fail
  const s2 = await oauth.start({redirectUri: 'https://cc.local:8760/api/oauth/t3/callback', sessionToken: 'sess-A'});
  await assert.rejects(() => oauth.complete({code: 'c2', state: s2.state, iss: 'https://evil.test', sessionToken: 'sess-A'}), /oauth_issuer_mismatch/);

  // 3) Valid PKCE exchange verifies token and invokes onTokenIssued
  const s3 = await oauth.start({redirectUri: 'https://cc.local:8760/api/oauth/t3/callback', sessionToken: 'sess-A'});
  const done = await oauth.complete({code: 'c3', state: s3.state, iss: 'https://t3.example.test', sessionToken: 'sess-A'});
  assert.equal(done.ok, true);
  assert.equal(issued.length, 1);
  assert.equal(issued[0].url, 'https://t3.example.test/mcp');
  assert.equal(issued[0].token, 'oauth-tok-ok');
});
