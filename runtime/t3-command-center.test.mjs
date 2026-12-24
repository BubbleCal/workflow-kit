import {parseBatchReply, planBatchTopUp, renderBatchCardsHtml} from '../t3/inbox-batch-cards.mjs';
import {replayInbox, buildReplayBatchSpec} from '../t3/inbox-replay.mjs';
import {fileURLToPath} from 'node:url';
import {checkWebCards} from '../t3/web-card-intake.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, statSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recordUpgrade} from '../t3/upgrade.mjs';
import {claimHubBatch, readHubBatch} from '../t3/web-batch-source.mjs';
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
import {
  generateLanceDbDashboard,
  generateOssDashboard,
  generatePersonalAppsDashboard,
  generatePolymarketDashboard
} from '../command-center/generators/index.mjs';
import {
  collectHubReviews,
  buildWaitingOverviewPayload,
  classifyWaitingThread,
  collectOpenInboxProtectedThreads,
  executeWaitingAction,
  indexActiveSchedulesByThread,
  isBusinessThreadEligible,
  syncProjectWaitingThreads
} from '../command-center/waiting-monitor.mjs';
import {DatabaseSync} from 'node:sqlite';
import {CommandCenterStore, RATE_LIMIT_LOCKOUT_MS, verifyPasswordHash} from '../command-center/store.mjs';
import {syncSshHostProjects} from '../command-center/sync.mjs';
import {T3OAuthManager} from '../command-center/t3-oauth.mjs';
import {CommandCenterTransport, formatWebDecisionBatchMessage} from '../command-center/transport.mjs';
import {buildPendingCardsForProject, comparePendingCards, createCommandCenterServer, isAllowedClientIp, resolvePriorityTier} from '../command-center/server.mjs';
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
  const askUpgrade = makeSignedEnvelope(kp, {submissionId: 'ask-upgrade', issuedMs: t0, items: [{
    item_id: 'ask-before-upgrade', event_key: mixedUpgCard2.event_key, owner_thread_id: 'maint-1',
    expected_head_sha: 'deadbeef5678', presentation_digest: mixedDigest2, choice_num: 'question', note: 'What changes?'
  }]});
  const askClaim = claimWebBatch(instanceRoot, askUpgrade, {nowMs: t0 + 4150}).claimed[0];
  assert.equal(askClaim.is_upgrade, false);
  assert.throws(() => recordUpgrade(instanceRoot, {
    last_applied_commit: 'deadbeef5678', applied: [{id: 'low-1'}], source_message_id: askClaim.item_id,
    verbatim_text: 'question What changes?', native_proof: {source: 'workflow_command_center.ed25519', envelope: askUpgrade}
  }, {migrationsPath: migPath}), /not upgrade authorization/);
  assert.equal(recordWebForward(instanceRoot, {submissionId: 'ask-upgrade', itemId: askClaim.item_id,
    state: 'nonterminal', answer: {tldr: 'No change has been made.'}, nowMs: t0 + 4180}).ok, true);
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
  const snapshot = store.getProjectSnapshot('oss');
  const queued = {...card, event_key: 'updated', web_card: {
    title: 'Approve publication?', tldr: 'The audience is limited.',
    sections: [{label: 'Audience', text: 'Reviewers only.'}]
  }};
  const next = structuredClone(snapshot.inbox);
  next.open_decisions.push(queued);
  const prepared = checkWebCards(snapshot.inbox, next).candidate;
  const shown = prepared.open_decisions.at(-1);
  const previousDigest = classifyWebCard(shown).presentation_digest;
  shown.summary = 'The audience has changed.';
  store.saveProjectSnapshot('oss', {inbox: prepared});
  const staleResponse = await fetch(`${base}/api/submissions`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CC-CSRF': csrf_token},
    body: JSON.stringify({selections: [{project_id: 'oss', event_key: shown.event_key,
      presentation_digest: previousDigest, choice_num: '1'}]})
  });
  assert.equal(staleResponse.status, 422);
  assert.equal((await staleResponse.json()).details[0].reason, 'read_only_card:stale_web_card');
  assert.equal(sentCalls.length, 0);
  store.saveProjectSnapshot('oss', {inbox: snapshot.inbox});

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
  assert.equal(subResp.status, 202);
  await srv.drainSubmissions();
  const subBody = await subResp.json();
  assert.equal(subBody.results[0].status, 'queued');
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

test('Personal Apps dashboard parses Markdown tables, categorized bullets, inline formatting, and skips fenced code blocks cleanly', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-papps-dash-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const appsMd = join(dir, 'APPS.md');
  writeFileSync(appsMd, [
    '# Managed Personal Apps',
    '',
    '## 1. Custom & Private Fork Software',
    '| App | Purpose | Installed path | Source / remote | Maintenance and backup |',
    '| --- | --- | --- | --- | --- |',
    '| `DemoTool` | Local sync helper | `/Applications/DemoTool.app` | [repo](https://example.com/demo-tool) | Monthly rebuild |',
    '| **NoteBox** | Scratchpad notes | `/Applications/NoteBox.app` | `github.com/example/notebox` | Git tracked |',
    '',
    '## 2. Productivity Utilities',
    '| App | Purpose | Installation / source | Notes |',
    '| --- | --- | --- | --- |',
    '| `WindowSnap` | Window tiling | Homebrew Cask | Auto-start on login |',
    '',
    '## 3. Dev, AI & Media',
    '- **Dev & Collab**: `EditorX`, `TerminalY`, `BrowserZ`',
    '- **Media**: `PlayerA`, `RecorderB`',
    '',
    '## 4. One-Click Reinstall Reference (Homebrew Cask)',
    '```bash',
    'brew install --cask editorx terminaly',
    '```',
    ''
  ].join('\n'));

  const dash = generatePersonalAppsDashboard({projectRoot: dir, instanceRoot: dir, projectId: 'personal-apps'});
  const val = validateAndSanitizeDashboard(dash);
  assert.equal(val.ok, true, JSON.stringify(val.errors));

  const tbl = val.dashboard.views[0].blocks.find(b => b.type === 'grouped_table');
  assert.ok(tbl);
  // 2 rows in section 1 + 1 row in section 2 + 2 bullet categories in section 3 = 5 clean rows; section 4 code block skipped!
  assert.equal(tbl.rows.length, 5);
  const serialized = JSON.stringify(tbl);
  assert.doesNotMatch(serialized, /\|\s*App\s*\|\s*Purpose\s*\|/);
  assert.doesNotMatch(serialized, /```bash/);
  assert.doesNotMatch(serialized, /`DemoTool`/);

  const demoRow = tbl.rows.find(r => r.cells.app === 'DemoTool');
  assert.ok(demoRow);
  assert.equal(demoRow.cells.purpose, 'Local sync helper');
  assert.equal(demoRow.cells.source, '/Applications/DemoTool.app · repo');
  assert.equal(demoRow.links[0].url, 'https://example.com/demo-tool');

  const devRow = tbl.rows.find(r => r.cells.app === 'Dev & Collab');
  assert.ok(devRow);
  assert.match(devRow.cells.purpose, /EditorX/);
  assert.doesNotMatch(devRow.cells.purpose, /`/);
  assert.ok(Array.isArray(tbl.filters[0]?.values) && tbl.filters[0].values.length >= 2, 'category filter pills must expose values');
});

test('Waiting Monitor classification: 6 categories, simultaneous wake sources, complete-evidence gate, snooze vs pause, business fork & standing services', () => {
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const project = {id: 'proj-a', name: 'Project A', project_id: 'p-uuid-a', environment_id: 'env-1', hub_thread_id: 'hub-a', side_chat_thread_id: 'chat-a'};

  // Standing services from all 6 config surfaces + subagents excluded; business forks preserved!
  const policy = {
    exclude_ids: ['CONF-99'],
    standing_thread_ids: ['stand-auth-1', 'stand-svc-2', 'stand-model-3']
  };
  assert.equal(isBusinessThreadEligible({threadId: 'stand-auth-1', relationshipToParent: null}, policy, project).eligible, false);
  assert.equal(isBusinessThreadEligible({threadId: 'sub-1', relationshipToParent: 'subagent'}, policy, project).eligible, false);
  assert.equal(isBusinessThreadEligible({threadId: 'del-1', relationshipToParent: 'delegate'}, policy, project).eligible, false);
  assert.equal(isBusinessThreadEligible({threadId: 'fork-1', relationshipToParent: 'fork', group: 'Engineering'}, policy, project).eligible, true);
  assert.equal(isBusinessThreadEligible({threadId: 'chat-1', relationshipToParent: null, group: 'Project A Chats'}, policy, project).eligible, false);

  // Schedule filtering: disabled, expired, paused, blockedByPolicy boolean/string MUST be excluded!
  const schedIdx = indexActiveSchedulesByThread({
    tasks: [
      {id: 'ok-1', boundThreadId: 't-sched', enabled: true, status: 'active', nextRunAt: '2026-12-21T13:00:00Z', title: 'Check VM'},
      {id: 'dis-1', boundThreadId: 't-dead', enabled: false, status: 'active', nextRunAt: '2026-12-21T13:00:00Z'},
      {id: 'exp-1', boundThreadId: 't-dead', enabled: true, status: 'active', nextRunAt: '2026-12-20T00:00:00Z'},
      {id: 'pol-bool', boundThreadId: 't-dead', enabled: true, status: 'active', nextRunAt: '2026-12-21T13:00:00Z', blockedByPolicy: true},
      {id: 'pol-str', boundThreadId: 't-dead', enabled: true, status: 'active', nextRunAt: '2026-12-21T13:00:00Z', blockedByPolicy: 'quota_paused'}
    ]
  }, nowMs);
  assert.equal(schedIdx.available, true);
  assert.equal(schedIdx.byThread.get('t-sched')?.length, 1);
  assert.equal(schedIdx.byThread.get('t-dead'), undefined);

  // 1) Closed PR watch + live non-monitor background subagent => healthy_async (NOT false stuck_dead_wait!)
  const cLiveBg = classifyWaitingThread({
    threadId: 't-bg',
    title: 'Benchmark run',
    status: 'waiting',
    updatedAt: '2026-12-21T10:00:00Z',
    pullRequests: [{repository: 'example/repo', number: 10, state: 'closed', url: 'https://github.com/example/repo/pull/10'}],
    pendingBackgroundTasks: [
      {id: 'pull-request-watch:example/repo#10', kind: 'monitor', state: 'active'},
      {id: 'bg-sub-1', kind: 'subagent', state: 'running', summary: 'Running benchmark worker'}
    ]
  }, {project, excerpt: {last_message_full: 'Waiting for subagent'}, readVerified: true, schedulesAvailable: true, activeTimers: [], inboxDecisions: [], nowMs});
  assert.equal(cLiveBg.category, 'healthy_async');

  // 2) Closed PR watch + NO live bg/timer + complete evidence => stuck_dead_wait!
  const cDeadPr = classifyWaitingThread({
    threadId: 't-dead-pr',
    title: 'Merged PR still waiting',
    status: 'waiting',
    updatedAt: '2026-12-20T00:00:00Z',
    pullRequests: [{repository: 'example/repo', number: 11, state: 'merged', url: 'https://github.com/example/repo/pull/11'}],
    pendingBackgroundTasks: [{id: 'pull-request-watch:example/repo#11', kind: 'monitor', state: 'active'}]
  }, {project, excerpt: {last_message_full: 'Watching PR #11'}, readVerified: true, schedulesAvailable: true, activeTimers: [], inboxDecisions: [], nowMs});
  assert.equal(cDeadPr.category, 'stuck_dead_wait');

  // 3) Missing schedules OR unread thread => evidence_incomplete: true (NEVER false stuck_dead_wait!)
  const cIncomplete = classifyWaitingThread({
    threadId: 't-incomp',
    title: 'Waiting task without schedule read',
    status: 'waiting',
    updatedAt: '2026-12-20T00:00:00Z',
    pullRequests: [],
    pendingBackgroundTasks: []
  }, {project, excerpt: null, readVerified: false, schedulesAvailable: false, activeTimers: [], inboxDecisions: [], nowMs});
  assert.notEqual(cIncomplete.category, 'stuck_dead_wait');
  assert.equal(cIncomplete.evidence_incomplete, true);

  // 4) Waiting on user via Hub decision card => waiting_user + direct_send_blocked: true
  const cUser = classifyWaitingThread({
    threadId: 't-user',
    title: 'Need approval',
    status: 'waiting',
    updatedAt: '2026-12-21T11:00:00Z',
    pullRequests: [],
    pendingBackgroundTasks: []
  }, {project, excerpt: {last_message_full: 'Sent handoff'}, readVerified: true, schedulesAvailable: true, activeTimers: [], inboxDecisions: [{event_key: 'ek-1', title: 'Approve API'}], nowMs});
  assert.equal(cUser.category, 'waiting_user');
  assert.equal(cUser.direct_send_blocked, true);

  // 5) Explicit prerequisite wait
  const cPrereq = classifyWaitingThread({
    threadId: 't-prereq',
    title: 'Follow-up after #100',
    status: 'idle',
    updatedAt: '2026-12-21T06:00:00Z',
    pullRequests: [],
    pendingBackgroundTasks: []
  }, {project, excerpt: {last_message_full: 'Blocked on upstream PR #100 merge before continuing.'}, readVerified: true, schedulesAvailable: true, activeTimers: [], inboxDecisions: [], nowMs});
  assert.equal(cPrereq.category, 'waiting_prerequisite');

  // 6) Explicit execution pause vs native snoozed (snoozed alone NEVER becomes paused_hold!)
  const cPaused = classifyWaitingThread({
    threadId: 't-paused',
    title: 'Paused refactor',
    status: 'idle',
    updatedAt: '2026-12-20T06:00:00Z',
    pullRequests: [],
    pendingBackgroundTasks: []
  }, {project, excerpt: {last_message_full: '已按决定暂停推进，等待后续通知。'}, readVerified: true, schedulesAvailable: true, activeTimers: [], inboxDecisions: [], nowMs});
  assert.equal(cPaused.category, 'paused_hold');

  const cSnoozedOpenPr = classifyWaitingThread({
    threadId: 't-snoozed',
    title: 'PR under review',
    status: 'waiting',
    snoozed: true,
    snoozedUntil: '2026-12-22T12:00:00Z',
    updatedAt: '2026-12-20T06:00:00Z',
    pullRequests: [{repository: 'example/repo', number: 55, state: 'open', source: 'created', url: 'https://github.com/example/repo/pull/55'}],
    pendingBackgroundTasks: [{id: 'pull-request-watch:example/repo#55', kind: 'monitor', state: 'active'}]
  }, {project, excerpt: {last_message_full: 'Waiting for reviewer'}, readVerified: true, schedulesAvailable: true, activeTimers: [], inboxDecisions: [], nowMs});
  assert.equal(cSnoozedOpenPr.category, 'waiting_external');
  assert.equal(cSnoozedOpenPr.snoozed, true);
  assert.equal(cSnoozedOpenPr.stalled_warning, true); // authored open PR > 18h!

  // Read-only review PR watch tagged is_readonly_review and no false authored stall warning
  const cReadonlyReview = classifyWaitingThread({
    threadId: 't-rev',
    title: 'Review upstream PR #77',
    group: 'PR Reviews',
    status: 'waiting',
    updatedAt: '2026-12-19T00:00:00Z',
    pullRequests: [{repository: 'example/repo', number: 77, state: 'open', source: 'mentioned', url: 'https://github.com/example/repo/pull/77'}],
    pendingBackgroundTasks: [{id: 'pull-request-watch:example/repo#77', kind: 'monitor', state: 'active'}]
  }, {project, excerpt: {last_message_full: 'Monitoring review comments'}, readVerified: true, schedulesAvailable: true, activeTimers: [], inboxDecisions: [], nowMs});
  assert.equal(cReadonlyReview.category, 'waiting_external');
  assert.equal(cReadonlyReview.is_readonly_review, true);
  assert.equal(cReadonlyReview.stalled_warning, false);
});

test('Waiting Monitor conservative Hub guard blocks blocked_members, routing+impacted union, invalid_presentation, duplicate event_key, stale active_batch, and malformed inbox with ZERO sends', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-wait-guard-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const instanceDir = join(dir, 'instance');
  mkdirSync(instanceDir, {recursive: true});
  const dbPath = join(dir, 'state.sqlite');
  const store = new CommandCenterStore(dbPath);
  t.after(() => store.close());

  const project = {id: 'proj-g', name: 'GuardProj', host: 'local', project_id: 'p-g', hub_thread_id: 'hub-g', instance_dir: instanceDir};
  let sendCalls = 0;
  const mockTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) {
      return {thread: {threadId: tid, projectId: 'p-g', status: 'waiting', settled: false, archived: false, relationship: 'root'}, items: []};
    },
    async sendThreadMessage() { sendCalls++; return {ok: true}; }
  };

  // Case A: blocked_members-only card + bundled routing_targets with extra impacted_threads
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({
    schema_version: 2,
    open_decisions: [
      {
        event_key: 'ek-blocked-only',
        owner_thread_id: 'maint-1',
        title: 'Blocked tasks bundle',
        options: [{num: '1', label: 'Resume'}, {num: '2', label: 'Cancel'}],
        blocked_members: [{business_owner_thread_id: 'owner-blocked-1'}]
      },
      {
        event_key: 'ek-bundled-plus-impacted',
        owner_thread_id: 'maint-1',
        title: 'Bundled routing with impacted',
        options: [{num: '1', label: 'Proceed'}],
        routing_targets: [{slot: 'A', business_owner_thread_id: 'owner-route-1'}],
        impacted_threads: [{thread_id: 'owner-impacted-2'}]
      }
    ],
    pending_completions: []
  }));

  for (const tid of ['owner-blocked-1', 'owner-route-1', 'owner-impacted-2']) {
    const res = await executeWaitingAction(project, store, mockTransport, {threadId: tid, action: 'nudge'});
    assert.equal(res.status, 409, `expected 409 for ${tid}, got ${res.status}`);
    assert.equal(res.body.error, 'pending_hub_decision_use_inbox');
  }
  assert.equal(sendCalls, 0);

  // Case B: updated-after-presentation (invalid_presentation:*) -> unresolved 409 for unrelated thread too (fail closed!)
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({
    schema_version: 2,
    open_decisions: [{
      event_key: 'ek-updated-after',
      owner_thread_id: 'owner-x',
      title: 'Card updated after presentation',
      updated_at: '2026-12-21T12:00:00Z',
      presented_at: '2026-12-21T11:00:00Z',
      presented_options: [{num: '1', label: 'Go'}],
      options: [{num: '1', label: 'Go'}]
    }],
    pending_completions: []
  }));
  const resInvPres = await executeWaitingAction(project, store, mockTransport, {threadId: 'owner-other', action: 'message', note: 'hello'});
  assert.equal(resInvPres.status, 409);
  assert.equal(resInvPres.body.error, 'pending_hub_decision_unresolved');
  assert.equal(sendCalls, 0);

  // Case C: duplicate event_key in queues -> unresolved 409
  const dupGuard = collectOpenInboxProtectedThreads({
    open_decisions: [
      {event_key: 'ek-dup', owner_thread_id: 'owner-a', options: [{num: '1', label: 'Yes'}]},
      {event_key: 'ek-dup', owner_thread_id: 'owner-b', options: [{num: '1', label: 'No'}]}
    ],
    pending_completions: []
  });
  assert.equal(dupGuard.hasUnscopedUnresolved, true);
  assert.equal(dupGuard.protectedByThread.has('owner-a'), true);
  assert.equal(dupGuard.protectedByThread.has('owner-b'), true);

  // Case D: stale active_batch snapshot referencing a thread absent from queued item -> unresolved 409
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({
    schema_version: 2,
    active_batch: [{slot: 'A', event_key: 'ek-drift', owner_thread_id: 'owner-stale-batch'}],
    open_decisions: [{event_key: 'ek-drift', owner_thread_id: 'owner-live', title: 'Drift card', options: [{num: '1', label: 'Go'}]}],
    pending_completions: []
  }));
  const resDrift = await executeWaitingAction(project, store, mockTransport, {threadId: 'owner-stale-batch', action: 'nudge'});
  assert.equal(resDrift.status, 409);
  const resDriftOther = await executeWaitingAction(project, store, mockTransport, {threadId: 'owner-unrelated', action: 'nudge'});
  assert.equal(resDriftOther.status, 409);
  assert.equal(sendCalls, 0);

  // Case E: malformed raw inbox (non-array open_decisions) -> 503 invalid_inbox_structure + 0 sends!
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: {bad: true}}));
  const resMalformed = await executeWaitingAction(project, store, mockTransport, {threadId: 'owner-live', action: 'nudge'});
  assert.equal(resMalformed.status, 503);
  assert.equal(resMalformed.body.error, 'invalid_inbox_structure');
  assert.equal(sendCalls, 0);
});

test('Waiting Monitor live pre-mutation auth, client_action_id idempotency, snooze readback, startup recovery, and action-vs-refresh generation race', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-wait-act-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const instanceDir = join(dir, 'instance');
  mkdirSync(instanceDir, {recursive: true});
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));
  writeFileSync(join(instanceDir, 't3-workflow.json'), JSON.stringify({
    project_id:'p-act', roles: {main: {thread_id: 'hub-1'}, decision_report_inbox:'hub-1'},
    service_authorizations: {digest: {thread_id: 'standing-digest-1'}}
  }));

  const dbPath = join(dir, 'state.sqlite');
  const store = new CommandCenterStore(dbPath);
  t.after(() => store.close());

  const project = {id: 'proj-act', name: 'ActionProj', host: 'local', project_id: 'p-act', hub_thread_id: 'hub-1', instance_dir: instanceDir};
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const threads = new Map([
    ['t-running', {threadId: 't-running', projectId: 'p-act', status: 'running', settled: false, archived: false, relationship: 'root'}],
    ['t-wrong-proj', {threadId: 't-wrong-proj', projectId: 'other-proj', status: 'waiting', settled: false, archived: false, relationship: 'root'}],
    ['standing-digest-1', {threadId: 'standing-digest-1', projectId: 'p-act', status: 'waiting', settled: false, archived: false, relationship: 'root'}],
    ['t-ok', {threadId: 't-ok', projectId: 'p-act', status: 'waiting', settled: false, archived: false, relationship: 'root', updatedAt: '2026-12-21T08:00:00Z', title: 'Task OK'}],
    ['t-snooze-bad', {threadId: 't-snooze-bad', projectId: 'p-act', status: 'waiting', settled: false, archived: false, relationship: 'root', updatedAt: '2026-12-21T08:00:00Z', title: 'Task Snooze Bad'}],
    ['t-fail-send', {threadId: 't-fail-send', projectId: 'p-act', status: 'waiting', settled: false, archived: false, relationship: 'root', updatedAt: '2026-12-21T08:00:00Z', title: 'Task Fail'}]
  ]);

  let sendCount = 0;
  let organizeCount = 0;
  const mockTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() {
      return {threads: [...threads.values()].filter(x => x.projectId === 'p-act' && !x.settled), nextCursor: null};
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      const th = threads.get(tid);
      return {thread: th ? {...th} : null, items: [{role: 'assistant', text: 'Waiting on check'}]};
    },
    async sendThreadMessage(_p, {threadId,message}) {
      sendCount++;
      assert.equal(threadId,'hub-1');
      assert.match(message,/^\[CC_HUB_CHECK:/);
      if (message.includes('t-fail-send')) throw new Error('network_timeout');
      assert.match(message,/"thread_id":"t-ok"/);
      return {ok: true};
    },
    async organizeThread(_p, {threadId, action, snoozedUntil}) {
      organizeCount++;
      const th = threads.get(threadId);
      if (action === 'settle') th.settled = true;
      if (action === 'snooze') {
        th.snoozed = true;
        // Return wrong snoozedUntil on t-snooze-bad to test readback verification!
        th.snoozedUntil = threadId === 't-snooze-bad' ? '2026-12-25T00:00:00Z' : snoozedUntil;
      }
      return {ok: true};
    }
  };

  // 1) Stale targets (running, wrong project, standing owner outside roles) rejected with 409 + 0 writes!
  assert.equal((await executeWaitingAction(project, store, mockTransport, {threadId: 't-running', action: 'nudge', now: () => nowMs})).status, 409);
  assert.equal((await executeWaitingAction(project, store, mockTransport, {threadId: 't-wrong-proj', action: 'nudge', now: () => nowMs})).status, 409);
  assert.equal((await executeWaitingAction(project, store, mockTransport, {threadId: 'standing-digest-1', action: 'settle', now: () => nowMs})).status, 409);
  assert.equal(sendCount, 0);
  assert.equal(organizeCount, 0);

  // 2) client_action_id retry replay sends ONCE and replays cached result
  const r1 = await executeWaitingAction(project, store, mockTransport, {threadId: 't-ok', action: 'nudge', clientActionId: 'cid-1', now: () => nowMs});
  const r2 = await executeWaitingAction(project, store, mockTransport, {threadId: 't-ok', action: 'nudge', clientActionId: 'cid-1', now: () => nowMs});
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.replayed, true);
  assert.equal(sendCount, 1);

  // 3) snooze readback mismatch -> 502 unknown!
  const rSnoozeBad = await executeWaitingAction(project, store, mockTransport, {threadId: 't-snooze-bad', action: 'snooze', snoozeHours: 24, now: () => nowMs});
  assert.equal(rSnoozeBad.status, 502);
  assert.equal(rSnoozeBad.body.status, 'unknown');
  assert.equal(rSnoozeBad.body.error, 'organize_readback_unverified');

  // 4) Uncertain send -> 502 unknown -> blocks next action with 409 until ack-unknown!
  const rFail = await executeWaitingAction(project, store, mockTransport, {threadId: 't-fail-send', action: 'nudge', now: () => nowMs});
  assert.equal(rFail.status, 502);
  assert.equal(rFail.body.status, 'unknown');
  const rBlocked = await executeWaitingAction(project, store, mockTransport, {threadId: 't-fail-send', action: 'nudge', now: () => nowMs});
  assert.equal(rBlocked.status, 409);
  assert.equal(rBlocked.body.error, 'action_outcome_unknown_ack_required');
  assert.equal(store.acknowledgeUnknownWaitingAction(rFail.body.action_id).ok, true);

  // 5) Startup crash recovery on reserved & sending waiting_actions
  store.reserveWaitingAction({actionId: 'wa-res', clientActionId: 'c-res', projectId: 'proj-act', threadId: 't-r1', action: 'nudge'});
  store.reserveWaitingAction({actionId: 'wa-snd', clientActionId: 'c-snd', projectId: 'proj-act', threadId: 't-r2', action: 'nudge'});
  store.markWaitingActionSending('wa-snd');
  const recov = store.recoverOnStartup();
  assert.equal(recov.waiting_rolled_back, 1);
  assert.equal(recov.waiting_recovered_unknown, 1);

  // 6) Action-vs-refresh generation race: an older in-flight scan started BEFORE settle CANNOT resurrect settled thread!
  await syncProjectWaitingThreads(project, store, mockTransport, {now: () => nowMs});
  let releaseSlowScan;
  const slowTransport = {
    ...mockTransport,
    async listThreads() {
      const snap = {threads: [{...threads.get('t-ok')}], nextCursor: null};
      await new Promise(r => { releaseSlowScan = r; });
      return snap;
    }
  };
  const scanPromise = syncProjectWaitingThreads(project, store, slowTransport, {now: () => nowMs});
  // Wait one tick so slow scan captured pre-settle generation
  await new Promise(r => setTimeout(r, 20));
  const settleRes = await executeWaitingAction(project, store, mockTransport, {threadId: 't-ok', action: 'settle', now: () => nowMs});
  assert.equal(settleRes.status, 200);
  releaseSlowScan();
  const slowResult = await scanPromise;
  assert.equal(slowResult.stale_skipped, true);
  const afterPayload = buildWaitingOverviewPayload([project], store);
  assert.equal(afterPayload.items.some(it => it.thread_id === 't-ok'), false);
});

test('Waiting Monitor confidential exclude_ids (local + SSH fail-closed), cold-cache withholding, atomic policy invalidation, pagination continuation & fairness quota', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-wait-conf-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const instanceDir = join(dir, 'instance');
  mkdirSync(instanceDir, {recursive: true});
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['SECRET-777']}));

  const store = new CommandCenterStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());

  const project = {id: 'proj-c', name: 'ConfProj', host: 'local', project_id: 'p-c', hub_thread_id: 'hub-c', instance_dir: instanceDir};
  // Initial sync stores policy with SECRET-777
  const {syncAllProjects} = await import('../command-center/sync.mjs');
  await syncAllProjects([project], store);

  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  // 4 threads across 2 pages (maxPagesPerScan=1, pageLimit=2 -> tests continuation pagination!)
  // t-secret has a clean title in listThreads, confidential token ONLY in branch returned by readThread!
  const allThreads = [
    {threadId: 't-1', projectId: 'p-c', title: 'Normal task 1', status: 'waiting', updatedAt: '2026-12-21T11:00:00Z', relationship: 'root'},
    {threadId: 't-secret', projectId: 'p-c', title: 'Generic refactor', status: 'waiting', updatedAt: '2026-12-21T10:00:00Z', relationship: 'root'},
    {threadId: 't-3', projectId: 'p-c', title: 'Normal task 3', status: 'waiting', updatedAt: '2026-12-21T09:00:00Z', relationship: 'root'},
    {threadId: 't-old-fair', projectId: 'p-c', title: 'Older task needing fairness', status: 'idle', updatedAt: '2026-12-20T01:00:00Z', relationship: 'root'}
  ];
  const readLog = [];
  const mockTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads(_p, {cursor}) {
      if (!cursor) return {threads: allThreads.slice(0, 2), nextCursor: 'page-2'};
      return {threads: allThreads.slice(2), nextCursor: null};
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      readLog.push(tid);
      if (tid === 't-secret') {
        return {thread: {...allThreads[1], branch: 'feat/SECRET-777-work'}, items: [{role: 'assistant', text: 'Working on it'}]};
      }
      const th = allThreads.find(x => x.threadId === tid);
      return {thread: th, items: [{role: 'assistant', text: 'Waiting on review'}]};
    }
  };

  // Scan 1: maxPagesPerScan=1, readBudgetPerProject=1 => only 1 thread read, the unread one MUST be withheld cold-cache (NEVER leaked!)
  const s1 = await syncProjectWaitingThreads(project, store, mockTransport, {maxPagesPerScan: 1, pageLimit: 2, readBudgetPerProject: 1, now: () => nowMs});
  assert.equal(s1.ok, true);
  assert.equal(s1.partial_coverage, true);
  assert.equal(s1.unverified_withheld_count, 1);
  assert.doesNotMatch(JSON.stringify(buildWaitingOverviewPayload([project], store)), /t-secret|SECRET-777/);

  // Scan 2: continues from 'page-2' -> covers page 2 AND merges page 1!
  const s2 = await syncProjectWaitingThreads(project, store, mockTransport, {maxPagesPerScan: 1, pageLimit: 2, readBudgetPerProject: 4, now: () => nowMs + 60_000});
  assert.equal(s2.ok, true);
  const p2 = buildWaitingOverviewPayload([project], store);
  assert.equal(p2.items.some(it => it.thread_id === 't-3'), true);
  assert.equal(p2.items.some(it => it.thread_id === 't-old-fair'), true);
  assert.equal(p2.items.some(it => it.thread_id === 't-secret'), false);
  assert.doesNotMatch(JSON.stringify(p2), /SECRET-777/);

  // Policy change atomically purges BOTH thread_read_cache AND waiting_snapshots!
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['SECRET-777', 'Normal task 3']}));
  await syncAllProjects([project], store);
  const afterPolicyChange = buildWaitingOverviewPayload([project], store);
  assert.equal(afterPolicyChange.items.length, 0);
  const oldCache = store.getThreadReadCacheMap('proj-c', store.getProjectPolicy('proj-c').policy_hash);
  assert.equal(oldCache.size, 0);

  // SSH remote policy oversized/parse_error fails closed (never degrades to empty exclude_ids!)
  const sshProject = {id: 'ssh-p', name: 'SshProj', host: 'ssh', ssh_host: 'devbox', project_id: 'p-ssh', instance_dir: '/remote/inst'};
  const sshMap = await syncSshHostProjects('devbox', [sshProject], {
    runSsh: async () => ({
      stdout: JSON.stringify({
        'ssh-p': {
          ok: true,
          inbox: {schema_version: 2, open_decisions: [], pending_completions: []},
          inbox_present: true,
          dashboard_config: null,
          dashboard_config_present: true,
          dashboard_config_err: 'oversized',
          workflow_config: null,
          workflow_config_present: false
        }
      })
    })
  });
  assert.equal(sshMap.get('ssh-p').policy.policy_error, 'invalid_dashboard_config');
});

test('Command Center HTTP API serves /api/overview waiting_summary, /api/waiting, /api/waiting/refresh, /api/waiting/action, and ack-unknown behind auth + CSRF', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-wait-http-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const instanceDir = join(dir, 'instance');
  mkdirSync(instanceDir, {recursive: true});
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));

  const store = new CommandCenterStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  store.setPassword('TestWaitPassword#2026!');
  writeFileSync(join(instanceDir,'t3-workflow.json'), JSON.stringify({project_id:'uuid-http',
    roles:{main:'hub-http',decision_report_inbox:{thread_id:'hub-http'}}}));

  const kp = generateSigningKeypair();
  const project = {id: 'p-http', name: 'HttpProj', host: 'local', project_id: 'uuid-http', hub_thread_id: 'hub-http', environment_id: 'env-http', instance_dir: instanceDir};
  const mockTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() {
      return {
        threads: [{
          threadId: 'th-http-1',
          projectId: 'uuid-http',
          title: 'Stuck thread over HTTP',
          status: 'waiting',
          updatedAt: '2026-12-20T00:00:00Z',
          relationship: 'root',
          pullRequests: [{repository: 'example/repo', number: 88, state: 'merged', url: 'https://github.com/example/repo/pull/88'}],
          pendingBackgroundTasks: [{id: 'pull-request-watch:example/repo#88', kind: 'monitor', state: 'active'}]
        }],
        nextCursor: null
      };
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      return {
        thread: {threadId: tid, projectId: 'uuid-http', title: 'Stuck thread over HTTP', status: 'waiting', settled: false, archived: false, relationship: 'root'},
        items: [{role: 'assistant', text: 'Watching PR #88'}]
      };
    },
    async sendThreadMessage() { return {ok: true}; }
  };

  const srv = createCommandCenterServer({
    host: '127.0.0.1',
    port: 0,
    projects: [project],
    signingKey: kp,
    store,
    transport: mockTransport,
    now: () => Date.parse('2026-12-21T12:00:00Z')
  });
  const addr = await srv.start();
  t.after(() => srv.stop());
  const base = `http://127.0.0.1:${addr.port}`;

  // Unauthenticated /api/waiting MUST return 401
  assert.equal((await fetch(`${base}/api/waiting`)).status, 401);

  // Login
  const loginResp = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({password: 'TestWaitPassword#2026!'})
  });
  assert.equal(loginResp.status, 200);
  const cookie = loginResp.headers.get('set-cookie').split(';')[0];
  const {csrf_token: csrf} = await loginResp.json();

  // POST /api/waiting/refresh without CSRF MUST return 403
  const noCsrf = await fetch(`${base}/api/waiting/refresh`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base, Cookie: cookie},
    body: JSON.stringify({})
  });
  assert.equal(noCsrf.status, 403);

  // Refresh & read waiting view
  const refResp = await fetch(`${base}/api/waiting/refresh`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CC-CSRF': csrf},
    body: JSON.stringify({project_id: 'p-http'})
  });
  assert.equal(refResp.status, 200);
  const refData = await refResp.json();
  assert.equal(refData.items.length, 1);
  assert.equal(refData.items[0].category, 'stuck_dead_wait');

  // Overview exposes lightweight waiting_summary with stuck_count === 1
  const ovResp = await fetch(`${base}/api/overview`, {headers: {Cookie: cookie}});
  const ovData = await ovResp.json();
  assert.equal(ovData.waiting_summary.stuck_count, 1);
  assert.equal(ovData.waiting_summary.by_project['p-http'].stuck_count, 1);
  // A bulk click must only wake the exact stuck version seen by the user.
  const wake = (updatedAt = refData.items[0].updated_at, token = csrf) =>
    fetch(`${base}/api/waiting/nudge-stuck`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CC-CSRF': token},
      body: JSON.stringify({project_id: project.id, thread_id: 'th-http-1', expected_stuck_at: updatedAt})
    });
  let writes = 0;
  const investigations=[];
  mockTransport.sendThreadMessage = async (p, request) => {
    investigations.push(request); writes++;
    return {messageId:'msg-'+writes};
  };
  const read = mockTransport.readThread;
  const list = mockTransport.listThreads;
  const schedules = mockTransport.listScheduledTasks;
  const version = refData.items[0].updated_at;
  const live = async () => (await list()).threads[0];
  mockTransport.readThread = async () => ({thread: await live(), items: []});
  assert.equal((await wake(version, 'invalid')).status, 403);
  assert.equal((await wake(null)).status, 400);
  assert.equal((await wake('2026-12-19T00:00:00Z')).status, 409);
  mockTransport.listScheduledTasks = async () => ({tasks: [
    {boundThreadId: 'th-http-1', nextRunAt: '2026-12-21T13:00:00Z'}
  ]});
  assert.equal((await wake()).status, 409);
  mockTransport.listScheduledTasks = async () => ({});
  assert.equal((await wake()).status, 409);
  mockTransport.listScheduledTasks = schedules;
  for (const change of [
    {snoozed: true}, {waitingForInput: true}, {pendingRequestCount: 1}, {status: 'running'},
    {updatedAt: '2026-12-21T10:01:00Z'},
    {pendingBackgroundTasks: [{kind: 'command', status: 'running'}]},
    {pullRequests: [{repository: 'example/repo', number: 88, state: 'open', watching: true}]}
  ]) {
    mockTransport.readThread = async () => ({thread: {...await live(), ...change}, items: []});
    assert.equal((await wake()).status, 409, JSON.stringify(change));
  }
  mockTransport.readThread = async () => ({thread: await live(), items: [{role: 'user', text: '暂缓推进'}]});
  assert.equal((await wake()).status, 409);
  mockTransport.readThread = async () => ({thread: await live(), items: []});
  const inboxPath = join(instanceDir, 'decision-inbox.json');
  const originalInbox = readFileSync(inboxPath);
  writeFileSync(inboxPath, JSON.stringify({schema_version: 2, open_decisions: [
    {owner_thread_id: 'th-http-1', event_key: 'needs-input', options: [{num: 1, label: 'go'}]}
  ], pending_completions: []}));
  assert.equal((await wake()).status, 409);
  writeFileSync(inboxPath, originalInbox);
  assert.equal(writes, 0);
  // An older direct-to-owner nudge is not a Hub investigation.
  store.reserveWaitingAction({actionId:'old-owner',clientActionId:'stuck:'+Date.parse(version),
    projectId:project.id,threadId:'th-http-1',action:'nudge'});
  store.markWaitingActionSending('old-owner');
  store.markWaitingActionCompleted('old-owner',{ok:true});
  assert.equal((await wake()).status, 200);
  assert.equal((await (await wake()).json()).replayed, true);
  assert.equal(writes, 1);
  mockTransport.readThread = read;


  // Nudge action over HTTP succeeds with 200
  const actResp = await fetch(`${base}/api/waiting/action`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CC-CSRF': csrf},
    body: JSON.stringify({project_id: 'p-http', thread_id: 'th-http-1', action: 'nudge', client_action_id: 'http-cid-1'})
  });
  assert.equal(actResp.status, 200);
  const result=await actResp.json();
  assert.equal(result.ok, true);
  assert.equal(writes,2);
  assert.ok(investigations.every(r=>r.threadId==='hub-http' && r.message.includes('"thread_id":"th-http-1"')));
  const view=()=>buildWaitingOverviewPayload([project],store).items[0].latest_action;
  assert.equal(view().hub_review,'pending');
  const policy=store.getProjectPolicy(project.id);
  const run='hub-run';
  const common={sourceThreadId:'hub-http',runId:run,visibility:'local',status:'completed',textTruncated:false};
  const request={...common,position:1,type:'user_message',messageId:'msg-2',text:investigations[1].message};
  const reply={...common,position:2,type:'assistant_message',text:'private detail\n[CC_HUB_RESULT:'+result.action_id+':watching]'};
  const collect=async (...responses)=>collectHubReviews(project,store,policy,{readThread:async(p,tid)=>{
    assert.equal(tid,'hub-http');
    return {thread:{projectId:project.project_id,threadId:tid},items:[request,...responses],recentRuns:[{runId:run,status:'completed'}]};
  }},{},Date.now());
  await collect({...reply,runId:'other'});
  await collect({...reply,sourceThreadId:'th-http-1'});
  await collect({...reply,textTruncated:true});
  await collect(reply,{...reply,position:3,text:'Correction',textTruncated:true});
  assert.equal(view().hub_review,'pending');
  await collect(reply,{...reply,position:3,status:'failed'});
  assert.equal(view().hub_review,'pending');
  assert.equal(view().hub_review,'pending');
  await collect(reply);
  assert.equal(view().hub_review,'watching');
  assert.doesNotMatch(JSON.stringify(view()),/private detail/);
  assert.equal(buildWaitingOverviewPayload([project],store).items[0].category,'stuck_dead_wait');
  const direct=await executeWaitingAction(project,store,mockTransport,{action:'message',threadId:'th-http-1',note:'Check the issue'});
  assert.equal(direct.status,200);
  assert.equal(investigations.at(-1).threadId,'th-http-1');
  assert.equal(investigations.at(-1).message,'Check the issue');
  for(const cfg of [{}, {project_id:'different',roles:{main:'hub-http',decision_report_inbox:'hub-http'}},
    {project_id:project.project_id,roles:{main:'hub-http',decision_report_inbox:'another'}}]){
    writeFileSync(join(instanceDir,'t3-workflow.json'),JSON.stringify(cfg));
    const blocked=await executeWaitingAction(project,store,mockTransport,{threadId:'th-http-1',action:'nudge'});
    assert.equal(blocked.body.error,'nudge_hub_unavailable');
  }
  assert.equal(writes,3);
});

test('Gate 2 Step 2A regressions: fail-closed unavailable policy, full-read confidential tombstones, mid-flight TOCTOU, active_item/null-queue guards, numeric cursor, continuation settle & live-read reconciliation, reconciled_manual 409, non-PR monitor, and APPS.md edge cases', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-wait-g2r1-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const instanceDir = join(dir, 'instance');
  mkdirSync(instanceDir, {recursive: true});
  const store = new CommandCenterStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const nowMs = Date.parse('2026-12-21T12:00:00Z');

  // --- P1 #1: Unavailable SSH policy + empty DB MUST fail closed on BOTH scan and settle (0 writes!) ---
  let sshMutations = 0;
  const sshProj = {id: 'ssh-fail', name: 'SshFail', host: 'ssh', ssh_host: 'dead-host', project_id: 'p-ssh-fail', hub_thread_id: 'hub-sf', instance_dir: '/remote/inst'};
  const sshTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() { return {threads: [{threadId: 'conf-1', projectId: 'p-ssh-fail', title: 'CONF-999 secret', status: 'waiting', updatedAt: '2026-12-21T08:00:00Z'}], nextCursor: null}; },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) { return {thread: {threadId: tid, projectId: 'p-ssh-fail', status: 'waiting', settled: false, archived: false}, items: []}; },
    async organizeThread() { sshMutations++; return {ok: true}; }
  };
  const scanFail = await syncProjectWaitingThreads(sshProj, store, sshTransport, {now: () => nowMs});
  assert.equal(scanFail.ok, false);
  assert.equal(buildWaitingOverviewPayload([sshProj], store).items.length, 0);
  const settleFail = await executeWaitingAction(sshProj, store, sshTransport, {
    threadId: 'conf-1',
    action: 'settle',
    runSsh: async () => { throw new Error('ssh_exit_255'); },
    now: () => nowMs
  });
  assert.equal(settleFail.status, 503);
  assert.equal(sshMutations, 0);

  // --- P1 #2 & #5: Full-read confidential check (older message), zero raw_threads leak, numeric cursor preserved, 40 confidential threads do NOT starve 41st eligible thread ---
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['TOPSECRET-88']}));
  const localProj = {id: 'p-starve', name: 'StarveProj', host: 'local', project_id: 'uuid-starve', hub_thread_id: 'hub-st', instance_dir: instanceDir};
  const {syncAllProjects} = await import('../command-center/sync.mjs');
  await syncAllProjects([localProj], store);

  const seenCursors = [];
  const fortyOneThreads = [
    ...Array.from({length: 40}, (_, i) => ({
      threadId: `conf-t-${i}`,
      projectId: 'uuid-starve',
      title: `Benign title ${i}`,
      status: 'waiting',
      updatedAt: '2026-12-21T10:00:00Z'
    })),
    {threadId: 'eligible-41', projectId: 'uuid-starve', title: 'Eligible task 41', status: 'waiting', updatedAt: '2026-12-21T09:00:00Z'}
  ];
  const starveTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads(_p, {cursor}) {
      seenCursors.push(cursor);
      if (cursor === undefined) return {threads: fortyOneThreads.slice(0, 21), nextCursor: 21};
      assert.equal(typeof cursor, 'number', 'numeric cursor must stay number');
      return {threads: fortyOneThreads.slice(21), nextCursor: null};
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      const th = fortyOneThreads.find(x => x.threadId === tid);
      if (tid.startsWith('conf-t-')) {
        // Confidential keyword appears in an EARLIER message (not the latest assistant message!)
        return {
          thread: th,
          items: [
            {type: 'user_message', text: 'Earlier context mentions TOPSECRET-88 details'},
            {type: 'assistant_message', text: 'Latest summary looks totally clean'}
          ]
        };
      }
      return {thread: th, items: [{type: 'assistant_message', text: 'Clean waiting task'}]};
    }
  };

  // Scan 1: page 1 (21 confidential threads) -> continuation cursor = 21 (numeric), ZERO confidential metadata in snapshot!
  const st1 = await syncProjectWaitingThreads(localProj, store, starveTransport, {maxPagesPerScan: 1, pageLimit: 21, readBudgetPerProject: 40, now: () => nowMs});
  assert.equal(st1.ok, true);
  const rawSnap1 = store.getWaitingSnapshot('p-starve');
  assert.doesNotMatch(JSON.stringify(rawSnap1), /TOPSECRET-88|Benign title/);

  // Scan 2: passes numeric cursor 21, reads remaining 19 confidential + eligible-41 (not starved!)
  const st2 = await syncProjectWaitingThreads(localProj, store, starveTransport, {maxPagesPerScan: 1, pageLimit: 21, readBudgetPerProject: 40, now: () => nowMs + 60_000});
  assert.equal(st2.ok, true);
  assert.equal(seenCursors[1], 21);
  const payloadAfter2 = buildWaitingOverviewPayload([localProj], store);
  assert.deepEqual(payloadAfter2.items.map(it => it.thread_id), ['eligible-41']);

  // --- P1 #3: Mid-flight TOCTOU (Hub decision introduced DURING awaited readThread) MUST block with 409 + 0 sends! ---
  let toctouSends = 0;
  const toctouTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) {
      // Simulate Hub writing a pending decision while readThread is in-flight!
      writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({
        schema_version: 2,
        open_decisions: [{event_key: 'ek-race', owner_thread_id: tid, title: 'Race decision', options: [{num: '1', label: 'Approve'}]}],
        pending_completions: []
      }));
      return {thread: {threadId: tid, projectId: 'uuid-starve', status: 'waiting', settled: false, archived: false}, items: []};
    },
    async sendThreadMessage() { toctouSends++; return {ok: true}; }
  };
  const rToctou = await executeWaitingAction(localProj, store, toctouTransport, {threadId: 'eligible-41', action: 'nudge', now: () => nowMs});
  assert.equal(rToctou.status, 409);
  assert.equal(rToctou.body.error, 'pending_hub_decision_use_inbox');
  assert.equal(toctouSends, 0);

  // --- P1 #4: Missing string active_item, presented_blocked_members in active_batch, null queue MUST block ---
  for (const [label, inboxObj, expectedStatus] of [
    ['missing string active_item', {schema_version: 2, active_item: 'ek-vanished', open_decisions: [], pending_completions: []}, 409],
    ['active presented_blocked_members', {schema_version: 2, active_batch: [{event_key: 'ek-1', presented_blocked_members: [{business_owner_thread_id: 'target-x'}]}], open_decisions: [{event_key: 'ek-1', owner_thread_id: 'maint-1', options: [{num: '1', label: 'Go'}]}], pending_completions: []}, 409],
    ['null open_decisions queue', {schema_version: 2, open_decisions: null, pending_completions: []}, 503]
  ]) {
    writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify(inboxObj));
    const r = await executeWaitingAction(localProj, store, {
      ...toctouTransport,
      async readThread(_p, tid) { return {thread: {threadId: tid, projectId: 'uuid-starve', status: 'waiting', settled: false, archived: false}, items: []}; }
    }, {threadId: 'target-x', action: 'nudge', now: () => nowMs});
    assert.equal(r.status, expectedStatus, `failed case: ${label}`);
  }
  assert.equal(toctouSends, 0);

  // --- P1 #6: Continuation settle NOT resurrected + live read now-running dropped (not false stuck_dead_wait) ---
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: []}));
  await syncAllProjects([localProj], store);
  const contState = {settledSet: new Set()};
  const contTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads(_p, {cursor}) {
      if (cursor === undefined) {
        return {
          threads: [
            {threadId: 'cont-1', projectId: 'uuid-starve', title: 'Settle me mid-cont', status: 'waiting', updatedAt: '2026-12-21T08:00:00Z'},
            {threadId: 'now-running', projectId: 'uuid-starve', title: 'Stale waiting list, live running', status: 'waiting', updatedAt: '2026-12-21T08:00:00Z'}
          ],
          nextCursor: 2
        };
      }
      return {threads: [{threadId: 'cont-2', projectId: 'uuid-starve', title: 'Page 2 thread', status: 'waiting', updatedAt: '2026-12-21T08:00:00Z'}], nextCursor: null};
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      if (tid === 'now-running') {
        return {
          thread: {threadId: tid, projectId: 'uuid-starve', status: 'running', settled: false, archived: false, pendingBackgroundTasks: [{taskId: 'cmd-1', kind: 'command', status: 'running', description: 'cargo test'}]},
          items: []
        };
      }
      return {thread: {threadId: tid, projectId: 'uuid-starve', status: 'waiting', settled: contState.settledSet.has(tid), archived: false}, items: []};
    },
    async organizeThread(_p, {threadId, action}) {
      if (action === 'settle') contState.settledSet.add(threadId);
      return {ok: true};
    }
  };
  await syncProjectWaitingThreads(localProj, store, contTransport, {maxPagesPerScan: 1, pageLimit: 2, readBudgetPerProject: 10, now: () => nowMs});
  // Live-read now-running thread MUST NOT appear as stuck_dead_wait!
  assert.equal(buildWaitingOverviewPayload([localProj], store).items.some(it => it.thread_id === 'now-running'), false);
  // Settle cont-1 mid-continuation, then finish continuation page 2 -> cont-1 MUST stay gone!
  const setRes = await executeWaitingAction(localProj, store, contTransport, {threadId: 'cont-1', action: 'settle', now: () => nowMs});
  assert.equal(setRes.status, 200);
  await syncProjectWaitingThreads(localProj, store, contTransport, {maxPagesPerScan: 1, pageLimit: 2, readBudgetPerProject: 10, now: () => nowMs + 60_000});
  assert.equal(buildWaitingOverviewPayload([localProj], store).items.some(it => it.thread_id === 'cont-1'), false);

  // --- P1 #7: Replaying client_action_id after ack-unknown (`reconciled_manual`) MUST return 409 (NOT 202!) ---
  writeFileSync(join(instanceDir,'t3-workflow.json'), JSON.stringify({project_id:'uuid-starve',
    roles:{main:'hub-st',decision_report_inbox:'hub-st'}}));
  const failOnceTransport = {
    ...contTransport,
    async sendThreadMessage() { throw new Error('boom'); }
  };
  const unkRes = await executeWaitingAction(localProj, store, failOnceTransport, {threadId: 'cont-2', action: 'nudge', clientActionId: 'cid-reconcile', now: () => nowMs});
  assert.equal(unkRes.status, 502);
  store.acknowledgeUnknownWaitingAction(unkRes.body.action_id);
  const replayAfterAck = await executeWaitingAction(localProj, store, failOnceTransport, {threadId: 'cont-2', action: 'nudge', clientActionId: 'cid-reconcile', now: () => nowMs});
  assert.equal(replayAfterAck.status, 409);
  assert.equal(replayAfterAck.body.ok, false);
  assert.equal(replayAfterAck.body.error, 'action_already_reconciled_new_id_required');

  // --- P2 #2: Live non-PR monitor counts as healthy_async (NOT false stuck_dead_wait) ---
  const nonPrMon = classifyWaitingThread({
    threadId: 't-mon',
    title: 'Watching build log',
    status: 'waiting',
    updatedAt: '2026-12-21T08:00:00Z',
    pullRequests: [],
    pendingBackgroundTasks: [{taskId: 'file-watch:build.log', kind: 'monitor', status: 'running', description: 'Watch remote build log'}]
  }, {project: localProj, excerpt: {last_message_full: 'Monitoring build'}, readVerified: true, schedulesAvailable: true, activeTimers: [], inboxDecisions: [], nowMs});
  assert.equal(nonPrMon.category, 'healthy_async');

  // --- P2 #1: APPS.md escaped pipes, mixed table+bullets, and fenced ## heading ---
  const appsDir = join(dir, 'apps');
  mkdirSync(appsDir, {recursive: true});
  writeFileSync(join(appsDir, 'APPS.md'), [
    '## 1. Mixed Section',
    '| App | Purpose | Notes |',
    '| --- | --- | --- |',
    '| `Pipe\\|App` | Handles A \\| B | Clean |',
    '',
    '- **Extras**: `ExtraOne`, `ExtraTwo`',
    '',
    '## 2. Script',
    '```bash',
    '## Fake Heading Inside Fence',
    '- Fake bullet inside fence',
    '```'
  ].join('\n'));
  const appsDash = generatePersonalAppsDashboard({projectRoot: appsDir, instanceRoot: appsDir});
  const appsRows = appsDash.views[0].blocks.find(b => b.type === 'grouped_table').rows;
  assert.equal(appsRows.length, 2);
  assert.equal(appsRows[0].cells.app, 'Pipe|App');
  assert.equal(appsRows[0].cells.purpose, 'Handles A | B');
  assert.equal(appsRows[1].cells.app, 'Extras');
  assert.doesNotMatch(JSON.stringify(appsRows), /Fake bullet|Fake Heading/);
});

test('Gate 2 Step 2A R2 regressions: missing instance_dir fails closed, failed action persists restrictive policy, out-of-order SSH sync rejected, 3-message exclusion parity, payload-bound replay, and pre-status receipt replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-wait-g2r2-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const instanceDir = join(dir, 'instance');
  mkdirSync(instanceDir, {recursive: true});
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['CONF-1']}));

  const store = new CommandCenterStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const {syncAllProjects} = await import('../command-center/sync.mjs');

  const proj = {id: 'p-r2', name: 'R2Proj', host: 'local', project_id: 'uuid-r2', hub_thread_id: 'hub-r2', instance_dir: instanceDir};
  await syncAllProjects([proj], store);

  // --- P1 #1: Missing instance_dir fails closed on BOTH scan and settle ---
  let muts = 0;
  const missingProj = {...proj, id: 'p-missing', instance_dir: join(dir, 'deleted-instance')};
  await syncAllProjects([missingProj], store);
  const missTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() { return {threads: [{threadId: 't-1', projectId: 'uuid-r2', title: 'CONF-1 leak', status: 'waiting', updatedAt: '2026-12-21T08:00:00Z'}], nextCursor: null}; },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) { return {thread: {threadId: tid, projectId: 'uuid-r2', status: 'waiting', settled: false, archived: false}, items: []}; },
    async organizeThread() { muts++; return {ok: true}; }
  };
  assert.equal((await syncProjectWaitingThreads(missingProj, store, missTransport, {now: () => nowMs})).ok, false);
  assert.equal((await executeWaitingAction(missingProj, store, missTransport, {threadId: 't-1', action: 'settle', now: () => nowMs})).status, 503);
  assert.equal(muts, 0);

  // --- P1 #2: Restrictive policy + unreadable inbox during action persists new policy so next scan CANNOT restore old policy ---
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['CONF-1', 'NEW-SECRET']}));
  writeFileSync(join(instanceDir, 'decision-inbox.json'), '{broken json');
  const rUnreadable = await executeWaitingAction(proj, store, missTransport, {threadId: 't-new', action: 'nudge', now: () => nowMs});
  assert.equal(rUnreadable.status, 503);
  // Next scan MUST see NEW-SECRET in stored policy and exclude it!
  const scanAfter = await syncProjectWaitingThreads(proj, store, {
    ...missTransport,
    async listThreads() { return {threads: [{threadId: 't-new', projectId: 'uuid-r2', title: 'NEW-SECRET task', status: 'waiting', updatedAt: '2026-12-21T08:00:00Z'}], nextCursor: null}; }
  }, {now: () => nowMs});
  assert.equal(scanAfter.ok, true);
  assert.equal(buildWaitingOverviewPayload([proj], store).items.length, 0);

  // --- P1 #3: Out-of-order delayed SSH response during auth2 MUST NOT overwrite newer pending decision or send ---
  const sshProj = {id: 'p-ssh-ooo', name: 'SshOoo', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-ooo', hub_thread_id: 'hub-ooo', instance_dir: '/remote/inst'};
  let oooSends = 0;
  let sshCall = 0;
  const oooRes = await executeWaitingAction(sshProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) { return {thread: {threadId: tid, projectId: 'uuid-ooo', status: 'waiting', settled: false, archived: false}, items: []}; },
    async sendThreadMessage() { oooSends++; return {ok: true}; }
  }, {
    threadId: 't-ooo',
    action: 'nudge',
    runSsh: async () => {
      sshCall++;
      if (sshCall === 2) {
        // While auth2's SSH call is in flight, a newer sync commits a pending Hub decision!
        store.saveProjectSnapshot('p-ssh-ooo', {
          inbox: {schema_version: 2, open_decisions: [{event_key: 'ek-new', owner_thread_id: 't-ooo', options: [{num: '1', label: 'Yes'}]}], pending_completions: []},
          policy: {exclude_ids: [], standing_thread_ids: [], policy_hash: 'newer-hash', policy_error: null}
        });
      }
      return {
        stdout: JSON.stringify({
          'p-ssh-ooo': {
            ok: true,
            inbox: {schema_version: 2, open_decisions: [], pending_completions: []},
            inbox_present: true,
            dashboard_config: null,
            dashboard_config_present: false,
            workflow_config: null,
            workflow_config_present: false
          }
        })
      };
    },
    now: () => nowMs
  });
  assert.equal(oooRes.status, 409);
  assert.equal(oooRes.body.error, 'sync_superseded_retry');
  assert.equal(oooSends, 0);
  // Newer snapshot MUST remain intact (not overwritten by delayed SSH response!)
  assert.equal(store.getProjectSnapshot('p-ssh-ooo').inbox.open_decisions.length, 1);

  // --- P1 #4: Action authorization reads same 3-message window as scan (catches excluded ID in 3rd-most-recent message!) ---
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['THIRD-MSG-SECRET']}));
  await syncAllProjects([proj], store);
  let thirdMsgSends = 0;
  const thirdMsgRes = await executeWaitingAction(proj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid, {limit}) {
      const allMsgs = [
        {type: 'user_message', text: 'Contains THIRD-MSG-SECRET in 3rd-most-recent message'},
        {type: 'assistant_message', text: 'Clean message 2'},
        {type: 'assistant_message', text: 'Clean message 1'}
      ];
      return {
        thread: {threadId: tid, projectId: 'uuid-r2', status: 'waiting', settled: false, archived: false},
        items: allMsgs.slice(-limit)
      };
    },
    async sendThreadMessage() { thirdMsgSends++; return {ok: true}; }
  }, {threadId: 't-3rd', action: 'nudge', now: () => nowMs});
  assert.equal(thirdMsgRes.status, 409);
  assert.equal(thirdMsgRes.body.error, 'thread_confidential_excluded');
  assert.equal(thirdMsgSends, 0);

  // --- P1 #5 & #6: Payload-bound replay AND pre-status receipt resolution while thread is running ---
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: []}));
  await syncAllProjects([proj], store);
  let liveRunning = false;
  let msgSends = 0;
  const retryTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) {
      return {
        thread: {threadId: tid, projectId: 'uuid-r2', status: liveRunning ? 'running' : 'waiting', settled: false, archived: false},
        items: []
      };
    },
    async sendThreadMessage() {
      msgSends++;
      liveRunning = true; // Sending starts the thread running!
      return {ok: true};
    }
  };
  const firstSend = await executeWaitingAction(proj, store, retryTransport, {threadId: 't-retry', action: 'message', note: 'Original instruction', clientActionId: 'cid-stable', now: () => nowMs});
  assert.equal(firstSend.status, 200);
  assert.equal(msgSends, 1);

  // Retry SAME payload while thread is now running -> MUST replay 200 (NOT 409 thread_currently_running!)
  const retrySame = await executeWaitingAction(proj, store, retryTransport, {threadId: 't-retry', action: 'message', note: 'Original instruction', clientActionId: 'cid-stable', now: () => nowMs});
  assert.equal(retrySame.status, 200);
  assert.equal(retrySame.body.replayed, true);
  assert.equal(msgSends, 1);

  // Reusing SAME client_action_id with EDITED instruction -> MUST reject 409 client_action_id_payload_mismatch!
  const retryEdited = await executeWaitingAction(proj, store, retryTransport, {threadId: 't-retry', action: 'message', note: 'Edited instruction!', clientActionId: 'cid-stable', now: () => nowMs});
  assert.equal(retryEdited.status, 409);
  assert.equal(retryEdited.body.error, 'client_action_id_payload_mismatch');
  assert.equal(msgSends, 1);
});

test('Gate 2 Step 2A R3 regressions: omitted SSH instance_dir fails closed, serialized project sync prevents decision overwrite, post-SSH native revalidation + syncSeq fence, and snoozeHours payload binding', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-g2-r3-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const instanceDir = join(dir, 'inst');
  mkdirSync(instanceDir, {recursive: true});
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));
  writeFileSync(join(instanceDir, 'dashboard-config.json'), JSON.stringify({exclude_ids: []}));

  const nowMs = Date.parse('2026-12-21T16:00:00Z');
  const store = new CommandCenterStore(join(dir, 'state.sqlite'), {now: () => nowMs});
  t.after(() => store.close());
  const {syncAllProjects} = await import('../command-center/sync.mjs');

  // --- P1 #1: Omitted SSH instance_dir MUST NOT throw, MUST persist unavailable policy, and MUST fail closed on scan + settle ---
  const omittedSshProj = {id: 'ssh-no-dir', name: 'NoDirSsh', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-nodir', hub_thread_id: 'hub-nd'};
  const syncSummary = await syncAllProjects([omittedSshProj], store, {
    runSsh: async () => { throw new Error('SSH must not be invoked when instance_dir is omitted'); }
  });
  assert.equal(syncSummary[0].ok, false);
  assert.equal(syncSummary[0].error, 'instance_dir_missing');
  assert.equal(store.getProjectPolicy('ssh-no-dir')?.policy_error, 'invalid_dashboard_config');

  let omittedMuts = 0;
  const omittedTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() { return {threads: [{threadId: 't-leak', projectId: 'uuid-nodir', title: 'Should never be visible', status: 'waiting', updatedAt: '2026-12-21T12:00:00Z'}], nextCursor: null}; },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) { return {thread: {threadId: tid, projectId: 'uuid-nodir', status: 'waiting', settled: false, archived: false}, items: []}; },
    async organizeThread() { omittedMuts++; return {ok: true}; }
  };
  const omittedScan = await syncProjectWaitingThreads(omittedSshProj, store, omittedTransport, {now: () => nowMs});
  assert.equal(omittedScan.ok, false);
  assert.equal(buildWaitingOverviewPayload([omittedSshProj], store).items.length, 0);
  const omittedSettle = await executeWaitingAction(omittedSshProj, store, omittedTransport, {threadId: 't-leak', action: 'settle', now: () => nowMs});
  assert.equal(omittedSettle.status, 503);
  assert.equal(omittedSettle.body.error, 'invalid_dashboard_config');
  assert.equal(omittedMuts, 0);

  // Also test when syncAllProjects has NEVER run for an omitted-instance_dir SSH project (cold DB)
  const coldOmitted = {id: 'ssh-cold-nodir', name: 'ColdNoDir', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-cold', hub_thread_id: 'hub-c'};
  const coldScan = await syncProjectWaitingThreads(coldOmitted, store, omittedTransport, {now: () => nowMs});
  assert.equal(coldScan.ok, false);
  const coldSettle = await executeWaitingAction(coldOmitted, store, omittedTransport, {threadId: 't-leak', action: 'settle', now: () => nowMs});
  assert.equal(coldSettle.status, 503);
  assert.equal(omittedMuts, 0);

  // --- P1 #2: Overlapping background SSH sync & action refresh MUST serialize so newer Hub decision is NEVER overwritten ---
  const raceProj = {id: 'ssh-race', name: 'RaceSsh', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-race', hub_thread_id: 'hub-r', instance_dir: '/remote/inst'};
  let remoteDecisions = [];
  let releaseBgRead;
  const bgReadStarted = new Promise(r => { releaseBgRead = r; });
  let allowBgFinish;
  const bgFinishGate = new Promise(r => { allowBgFinish = r; });
  let activeSshCalls = 0;
  let maxConcurrentSshCalls = 0;

  const serializedRunSsh = async () => {
    activeSshCalls++;
    maxConcurrentSshCalls = Math.max(maxConcurrentSshCalls, activeSshCalls);
    try {
      if (remoteDecisions.length === 0) {
        releaseBgRead();
        await bgFinishGate;
        // Remote decision appears before background sync completes!
        remoteDecisions = [{event_key: 'ek-created', owner_thread_id: 't-race', title: 'New Hub Decision', options: [{num: '1', label: 'Go'}]}];
      }
      return {
        stdout: JSON.stringify({
          'ssh-race': {
            ok: true,
            inbox: {schema_version: 2, open_decisions: remoteDecisions, pending_completions: []},
            inbox_present: true,
            dashboard_config: null,
            dashboard_config_present: false,
            workflow_config: null,
            workflow_config_present: false
          }
        })
      };
    } finally {
      activeSshCalls--;
    }
  };

  let raceSends = 0;
  const raceTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) { return {thread: {threadId: tid, projectId: 'uuid-race', status: 'waiting', settled: false, archived: false}, items: []}; },
    async sendThreadMessage() { raceSends++; return {ok: true}; }
  };

  const bgPromise = syncAllProjects([raceProj], store, {runSsh: serializedRunSsh});
  await bgReadStarted;
  // Launch action refresh WHILE background SSH sync is mid-flight!
  const actPromise = executeWaitingAction(raceProj, store, raceTransport, {
    threadId: 't-race',
    action: 'nudge',
    runSsh: serializedRunSsh,
    now: () => nowMs
  });
  // Give action refresh a tick to queue on the project lock, then release background SSH sync
  await new Promise(r => setTimeout(r, 15));
  allowBgFinish();
  const [, actRes] = await Promise.all([bgPromise, actPromise]);
  assert.equal(maxConcurrentSshCalls, 1, 'overlapping SSH syncs for the same project must serialize');
  assert.equal(actRes.status, 409);
  assert.equal(actRes.body.error, 'pending_hub_decision_use_inbox');
  assert.equal(raceSends, 0);
  assert.equal(store.getProjectSnapshot('ssh-race').inbox.open_decisions.length, 1, 'observed Hub decision must not be overwritten');

  // --- P1 #3: Native thread resuming during auth2 SSH refresh MUST be caught by post-SSH revalidation on organize actions (409 + 0 settles) ---
  const wakeProj = {id: 'ssh-wake', name: 'WakeSsh', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-wake', hub_thread_id: 'hub-w', instance_dir: '/remote/inst'};
  let wakeSshCalls = 0;
  let threadWokeUp = false;
  let wakeOrganizes = 0;
  const wakeRes = await executeWaitingAction(wakeProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) {
      return {
        thread: {threadId: tid, projectId: 'uuid-wake', status: threadWokeUp ? 'running' : 'waiting', settled: false, archived: false},
        items: []
      };
    },
    async organizeThread() { wakeOrganizes++; return {ok: true}; }
  }, {
    threadId: 't-wake',
    action: 'settle',
    runSsh: async () => {
      wakeSshCalls++;
      if (wakeSshCalls === 2) {
        // Thread resumes running while auth2 awaits SSH!
        threadWokeUp = true;
      }
      return {
        stdout: JSON.stringify({
          'ssh-wake': {
            ok: true,
            inbox: {schema_version: 2, open_decisions: [], pending_completions: []},
            inbox_present: true,
            dashboard_config: null,
            dashboard_config_present: false,
            workflow_config: null,
            workflow_config_present: false
          }
        })
      };
    },
    now: () => nowMs
  });
  assert.equal(wakeRes.status, 409);
  assert.equal(wakeRes.body.error, 'thread_currently_running');
  assert.equal(wakeOrganizes, 0);

  // --- R6 P1 #1: SSH send actions MUST finish with live remote Hub Decision Guard (auth2) so no Hub decision written during readThread can be bypassed! ---
  let sshSendReads = 0;
  let sshSendCalls = 0;
  let remoteHasDecision = false;
  const sshSendRes = await executeWaitingAction(wakeProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) {
      sshSendReads++;
      remoteHasDecision = true;
      return {thread: {threadId: tid, projectId: 'uuid-wake', status: 'waiting', settled: false, archived: false}, items: []};
    },
    async sendThreadMessage() { sshSendCalls++; return {ok: true}; }
  }, {
    threadId: 't-ssh-guard',
    action: 'nudge',
    runSsh: async () => ({
      stdout: JSON.stringify({
        'ssh-wake': {
          ok: true,
          inbox: {
            schema_version: 2,
            open_decisions: remoteHasDecision
              ? [{event_key: 'ek-remote-late', owner_thread_id: 't-ssh-guard', title: 'Remote Decision', options: [{num: '1', label: 'Ok'}]}]
              : [],
            pending_completions: []
          },
          inbox_present: true,
          dashboard_config: null,
          dashboard_config_present: false,
          workflow_config: null,
          workflow_config_present: false
        }
      })
    }),
    now: () => nowMs
  });
  assert.equal(sshSendReads, 1, 'SSH send must not execute an unguarded second native read after final remote Hub check');
  assert.equal(sshSendRes.status, 409);
  assert.equal(sshSendRes.body.error, 'pending_hub_decision_use_inbox');
  assert.equal(sshSendCalls, 0);

  // --- P1 #3b (R4 P1 #1): Local project has ZERO liveRead2 window (Hub decision written during readThread is ALWAYS caught synchronously!) ---
  let localReadCount = 0;
  let localSends = 0;
  const localProj = {id: 'local-fence', name: 'LocalFence', host: 'local', project_id: 'uuid-fence', hub_thread_id: 'hub-f', instance_dir: instanceDir};
  const localToctouRes = await executeWaitingAction(localProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) {
      localReadCount++;
      // Write pending decision directly to disk (without committing SQLite snapshot!) during native read
      writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({
        schema_version: 2,
        open_decisions: [{event_key: 'ek-disk-race', owner_thread_id: tid, title: 'Late Disk Decision', options: [{num: '1', label: 'Ok'}]}],
        pending_completions: []
      }));
      return {thread: {threadId: tid, projectId: 'uuid-fence', status: 'waiting', settled: false, archived: false}, items: []};
    },
    async sendThreadMessage() { localSends++; return {ok: true}; }
  }, {threadId: 't-local-race', action: 'nudge', now: () => nowMs});
  assert.equal(localReadCount, 1, 'local project must not perform a second unguarded native read');
  assert.equal(localToctouRes.status, 409);
  assert.equal(localToctouRes.body.error, 'pending_hub_decision_use_inbox');
  assert.equal(localSends, 0);
  // Restore empty local inbox for remaining assertions
  writeFileSync(join(instanceDir, 'decision-inbox.json'), JSON.stringify({schema_version: 2, open_decisions: [], pending_completions: []}));

  // --- P1 #3c: SSH snapshot commit landing during organize liveRead2 MUST be rejected by reservation expectedSyncSeq fence ---
  let sshFenceReads = 0;
  let sshFenceOrgs = 0;
  const sshFenceProj = {id: 'ssh-fence', name: 'SshFence', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-sf', hub_thread_id: 'hub-sf', instance_dir: '/remote/inst'};
  const sshFenceRes = await executeWaitingAction(sshFenceProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) {
      sshFenceReads++;
      if (sshFenceReads === 2) {
        // Simulate a newer snapshot committing while liveRead2 is in flight!
        store.saveProjectSnapshot('ssh-fence', {
          inbox: {schema_version: 2, open_decisions: [{event_key: 'ek-late', owner_thread_id: tid, options: [{num: '1', label: 'Ok'}]}], pending_completions: []},
          policy: store.getProjectPolicy('ssh-fence')
        });
      }
      return {thread: {threadId: tid, projectId: 'uuid-sf', status: 'waiting', settled: false, archived: false}, items: []};
    },
    async organizeThread() { sshFenceOrgs++; return {ok: true}; }
  }, {
    threadId: 't-ssh-fence',
    action: 'settle',
    runSsh: async () => ({
      stdout: JSON.stringify({
        'ssh-fence': {
          ok: true,
          inbox: {schema_version: 2, open_decisions: [], pending_completions: []},
          inbox_present: true,
          dashboard_config: null,
          dashboard_config_present: false,
          workflow_config: null,
          workflow_config_present: false
        }
      })
    }),
    now: () => nowMs
  });
  assert.equal(sshFenceRes.status, 409);
  assert.equal(sshFenceRes.body.error, 'sync_superseded_retry');
  assert.equal(sshFenceOrgs, 0);

  // --- R4 P1 #2: Removing instance_dir from a previously cached SSH project MUST hide cached private data IMMEDIATELY (even before slow sibling SSH finishes!) ---
  const cachedSshProj = {id: 'ssh-cached', name: 'CachedSsh', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-cached', hub_thread_id: 'hub-cached', instance_dir: '/remote/cached'};
  await syncAllProjects([cachedSshProj], store, {
    runSsh: async () => ({
      stdout: JSON.stringify({
        'ssh-cached': {
          ok: true,
          inbox: {schema_version: 2, open_decisions: [], pending_completions: []},
          inbox_present: true,
          dashboard_config: null,
          dashboard_config_present: false,
          workflow_config: null,
          workflow_config_present: false
        }
      })
    })
  });
  await syncProjectWaitingThreads(cachedSshProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() {
      return {threads: [{threadId: 't-priv', projectId: 'uuid-cached', title: 'Previously cached task', status: 'waiting', updatedAt: '2026-12-21T12:00:00Z', relationship: 'root'}], nextCursor: null};
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      return {thread: {threadId: tid, projectId: 'uuid-cached', status: 'waiting', settled: false, archived: false}, items: [{role: 'assistant', text: 'Private previously cached excerpt'}]};
    }
  }, {now: () => nowMs});
  assert.equal(buildWaitingOverviewPayload([cachedSshProj], store).items.length, 1);

  // Now simulate restart with instance_dir omitted from ssh-cached AND a slow sibling SSH project on the same host!
  const editedNoDirProj = {id: 'ssh-cached', name: 'CachedSsh', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-cached', hub_thread_id: 'hub-cached'};
  const slowSiblingProj = {id: 'ssh-slow', name: 'SlowSsh', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-slow', hub_thread_id: 'hub-slow', instance_dir: '/remote/slow'};
  let releaseSlowSsh;
  const slowSshGate = new Promise(r => { releaseSlowSsh = r; });
  const {buildCompactWaitingSummary} = await import('../command-center/waiting-monitor.mjs');

  // Even BEFORE syncAllProjects starts, overview & summary MUST immediately refuse to serve cached data for editedNoDirProj!
  const immediateOverview = buildWaitingOverviewPayload([editedNoDirProj], store);
  assert.equal(immediateOverview.items.length, 0);
  assert.equal(immediateOverview.summary.business_total, 0);
  assert.equal(buildCompactWaitingSummary([editedNoDirProj], store).total_count, 0);

  // And DURING a slow sibling SSH batch, cached snapshot MUST also be invalidated & zero-count!
  const slowBatchPromise = syncAllProjects([editedNoDirProj, slowSiblingProj], store, {
    runSsh: async () => {
      await slowSshGate;
      return {
        stdout: JSON.stringify({
          'ssh-slow': {
            ok: true,
            inbox: {schema_version: 2, open_decisions: [], pending_completions: []},
            inbox_present: true,
            dashboard_config: null,
            dashboard_config_present: false,
            workflow_config: null,
            workflow_config_present: false
          }
        })
      };
    }
  });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(buildWaitingOverviewPayload([editedNoDirProj, slowSiblingProj], store).items.length, 0);
  assert.equal(buildCompactWaitingSummary([editedNoDirProj, slowSiblingProj], store).total_count, 0);
  releaseSlowSsh();
  await slowBatchPromise;

  // --- P2 Advisory: Snooze retry identity MUST include snoozeHours ---
  let snoozeCount = 0;
  let snoozedUntilState = null;
  const snoozeTransport = {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) {
      return {
        thread: {threadId: tid, projectId: 'uuid-fence', status: 'waiting', settled: false, archived: false, snoozed: Boolean(snoozedUntilState), snoozedUntil: snoozedUntilState},
        items: []
      };
    },
    async organizeThread(_p, {snoozedUntil}) {
      snoozeCount++;
      snoozedUntilState = snoozedUntil;
      return {ok: true};
    }
  };
  const sn1 = await executeWaitingAction(localProj, store, snoozeTransport, {threadId: 't-sn', action: 'snooze', snoozeHours: 1, clientActionId: 'cid-snooze', now: () => nowMs});
  assert.equal(sn1.status, 200);
  assert.equal(snoozeCount, 1);

  // Replaying with same snoozeHours=1 -> 200 replayed
  const sn1Replay = await executeWaitingAction(localProj, store, snoozeTransport, {threadId: 't-sn', action: 'snooze', snoozeHours: 1, clientActionId: 'cid-snooze', now: () => nowMs});
  assert.equal(sn1Replay.status, 200);
  assert.equal(sn1Replay.body.replayed, true);
  assert.equal(snoozeCount, 1);

  // Reusing same clientActionId with DIFFERENT snoozeHours=72 -> 409 client_action_id_payload_mismatch!
  const sn72 = await executeWaitingAction(localProj, store, snoozeTransport, {threadId: 't-sn', action: 'snooze', snoozeHours: 72, clientActionId: 'cid-snooze', now: () => nowMs});
  assert.equal(sn72.status, 409);
  assert.equal(sn72.body.error, 'client_action_id_payload_mismatch');
  assert.equal(snoozeCount, 1);

  // --- R5 P1 #1: Restarting with a new Store MUST withhold prior-run cached waiting data until first policy refresh succeeds ---
  const restartDbPath = join(dir, 'restart-state.sqlite');
  const storeBefore = new CommandCenterStore(restartDbPath, {now: () => nowMs});
  const restartSshProj = {id: 'ssh-restart', name: 'RestartSsh', host: 'ssh', ssh_host: 'devbox', project_id: 'uuid-rs', hub_thread_id: 'hub-rs', instance_dir: '/remote/rs'};
  await syncAllProjects([restartSshProj], storeBefore, {
    runSsh: async () => ({
      stdout: JSON.stringify({
        'ssh-restart': {
          ok: true,
          inbox: {schema_version: 2, open_decisions: [], pending_completions: []},
          inbox_present: true,
          dashboard_config: {exclude_ids: []},
          dashboard_config_present: true,
          workflow_config: null,
          workflow_config_present: false
        }
      })
    })
  });
  await syncProjectWaitingThreads(restartSshProj, storeBefore, {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() {
      return {threads: [{threadId: 't-rs', projectId: 'uuid-rs', title: 'SECRET-NEW task', status: 'waiting', updatedAt: '2026-12-21T12:00:00Z', relationship: 'root'}], nextCursor: null};
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      return {thread: {threadId: tid, projectId: 'uuid-rs', status: 'waiting', settled: false, archived: false}, items: [{role: 'assistant', text: 'Contains SECRET-NEW excerpt'}]};
    }
  }, {now: () => nowMs});
  assert.equal(buildWaitingOverviewPayload([restartSshProj], storeBefore).items.length, 1);
  storeBefore.close();

  // Simulate process restart while remote dashboard-config.json added SECRET-NEW and SSH has not yet completed!
  const storeAfter = new CommandCenterStore(restartDbPath, {now: () => nowMs});
  t.after(() => storeAfter.close());
  assert.equal(buildWaitingOverviewPayload([restartSshProj], storeAfter).items.length, 0, 'must withhold cached excerpts before first policy refresh');
  assert.equal(buildCompactWaitingSummary([restartSshProj], storeAfter).total_count, 0, 'must withhold cached summary count before first policy refresh');

  // --- R5 P1 #2: Removing native project_id from a cached project MUST hide cached items AND reject mutations; missing liveThread.projectId MUST reject 409 ---
  const noProjIdProj = {id: 'local-fence', name: 'LocalFence', host: 'local', hub_thread_id: 'hub-f', instance_dir: instanceDir};
  await syncAllProjects([localProj], store);
  await syncProjectWaitingThreads(localProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() {
      return {threads: [{threadId: 't-pid', projectId: 'uuid-fence', title: 'Cached task', status: 'waiting', updatedAt: '2026-12-21T12:00:00Z', relationship: 'root'}], nextCursor: null};
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      return {thread: {threadId: tid, projectId: 'uuid-fence', status: 'waiting', settled: false, archived: false}, items: [{role: 'assistant', text: 'Cached excerpt'}]};
    }
  }, {now: () => nowMs});
  assert.equal(buildWaitingOverviewPayload([localProj], store).items.length, 1);
  // Now omit project_id: overview & summary MUST immediately return 0 items AND nudge MUST fail closed with 0 sends!
  assert.equal(buildWaitingOverviewPayload([noProjIdProj], store).items.length, 0);
  assert.equal(buildCompactWaitingSummary([noProjIdProj], store).total_count, 0);
  let noPidSends = 0;
  const noPidRes = await executeWaitingAction(noProjIdProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) { return {thread: {threadId: tid, projectId: 'uuid-fence', status: 'waiting', settled: false, archived: false}, items: []}; },
    async sendThreadMessage() { noPidSends++; return {ok: true}; }
  }, {threadId: 't-pid', action: 'nudge', now: () => nowMs});
  assert.equal(noPidRes.status, 503);
  assert.equal(noPidSends, 0);

  // Missing liveThread.projectId on native read MUST reject 409 thread_project_mismatch with 0 sends!
  const missingLivePidRes = await executeWaitingAction(localProj, store, {
    isConfigured: () => true,
    createClient: () => ({}),
    async readThread(_p, tid) { return {thread: {threadId: tid, status: 'waiting', settled: false, archived: false}, items: []}; },
    async sendThreadMessage() { noPidSends++; return {ok: true}; }
  }, {threadId: 't-pid', action: 'nudge', now: () => nowMs});
  assert.equal(missingLivePidRes.status, 409);
  assert.equal(missingLivePidRes.body.error, 'thread_project_mismatch');
  assert.equal(noPidSends, 0);

  // --- R6 P1 #2: Rebinding native project_id (A -> B) under the same Command Center alias MUST invalidate A's cached waiting snapshot even with identical exclude_ids! ---
  const rebindDbPath = join(dir, 'rebind-state.sqlite');
  const storeA = new CommandCenterStore(rebindDbPath, {now: () => nowMs});
  const projA = {id: 'alias-1', name: 'Alias', host: 'local', project_id: 'uuid-A', hub_thread_id: 'hub-a', instance_dir: instanceDir};
  await syncAllProjects([projA], storeA);
  await syncProjectWaitingThreads(projA, storeA, {
    isConfigured: () => true,
    createClient: () => ({}),
    async listThreads() {
      return {threads: [{threadId: 't-from-a', projectId: 'uuid-A', title: 'Project A private task', status: 'waiting', updatedAt: '2026-12-21T12:00:00Z', relationship: 'root'}], nextCursor: null};
    },
    async listScheduledTasks() { return {tasks: []}; },
    async readThread(_p, tid) {
      return {thread: {threadId: tid, projectId: 'uuid-A', status: 'waiting', settled: false, archived: false}, items: [{role: 'assistant', text: 'Project A confidential excerpt'}]};
    }
  }, {now: () => nowMs});
  assert.equal(buildWaitingOverviewPayload([projA], storeA).items.length, 1);
  storeA.close();

  // Restart with same alias 'alias-1' rebound to project_id 'uuid-B', sync policy for B (T3 transport offline!)
  const storeB = new CommandCenterStore(rebindDbPath, {now: () => nowMs});
  t.after(() => storeB.close());
  const projB = {id: 'alias-1', name: 'Alias', host: 'local', project_id: 'uuid-B', hub_thread_id: 'hub-a', instance_dir: instanceDir};
  await syncAllProjects([projB], storeB);
  assert.equal(buildWaitingOverviewPayload([projB], storeB).items.length, 0, 'must NOT expose Project A cached excerpt after rebinding alias to Project B');
  assert.equal(buildCompactWaitingSummary([projB], storeB).total_count, 0, 'must NOT expose Project A summary count after rebinding alias to Project B');
});

test('a queued handoff edit invalidates an existing web selection before claim', t => {
  const {instanceRoot, kp} = makeTempInstance(t);
  const queue = {open_decisions: [], pending_completions: []};
  const proposed = {...queue, open_decisions: [{
    event_key: 'stale-copy', kind: 'decision', owner_thread_id: 'owner', title: 'Enable feature?',
    options: [{num: 1, label: 'Approve', action: 'activate'}],
    web_card: {title: 'Enable feature?', tldr: 'Only new tables are affected.',
      sections: [{label: 'Scope', text: 'Default for new tables.'}]}
  }]};
  const {candidate} = checkWebCards(queue, proposed);
  const current = candidate.open_decisions[0];
  const selection = makeSignedEnvelope(kp, {items: [{
    item_id: 'prior-choice', event_key: current.event_key, owner_thread_id: 'owner',
    presentation_digest: classifyWebCard(current).presentation_digest, choice_num: '1', choice_label: 'Approve'
  }]});
  current.options[0].action = 'activate_existing_too';
  writeFileSync(join(instanceRoot, 'decision-inbox.json'), JSON.stringify(candidate));
  const result = claimWebBatch(instanceRoot, selection);
  assert.equal(result.claimed.length, 0);
  assert.equal(result.rejected[0].reason, 'read_only_card:stale_web_card');
});

test('note questions receive durable answer cards without consuming their original choices', async t => {
  const decision = {kind: 'decision', title: 'Change the default?', owner_thread_id: 'test-owner',
    event_key: 'example', options: ['1 Approve', '2 Hold']};
  const bundle = {...decision, event_key: 'bundle', routing_targets: [{member_id: 'A', business_owner_thread_id: 'member'}]};
  const regular = {...decision, event_key: 'normal'};
  const {dir, instanceRoot, kp} = makeTempInstance(t, {open_decisions: [decision, bundle, regular]});
  const file = join(instanceRoot, 'decision-inbox.json');
  const inbox = JSON.parse(readFileSync(file));
  const store = new CommandCenterStore(join(dir, 'cc.sqlite'));
  t.after(() => store.close());
  const project = {id: 'sample', name: 'Sample', project_id: 'proj-1', hub_thread_id: 'hub-1', instance_dir: instanceRoot};
  const envelopes = [];
  const srv = createCommandCenterServer({host: '127.0.0.1', port: 0, projects: [project], store, signingKey: kp,
    transport: {isConfigured: () => true, async sendWebBatch(p, env) { envelopes.push(env); return {ok: true}; }}});
  const base = 'http://127.0.0.1:' + (await srv.start()).port;
  t.after(() => srv.stop());
  store.saveProjectSnapshot('sample', {inbox});
  const password = 'test-questions-only';
  store.setPassword(password);
  const login = await fetch(base + '/api/auth/login', {method: 'POST', headers: {Origin: base, 'Content-Type': 'application/json'}, body: JSON.stringify({password})});
  const headers = {Cookie: login.headers.get('set-cookie').split(';')[0], Origin: base,
    'Content-Type': 'application/json', 'X-CC-CSRF': (await login.json()).csrf_token};
  const get = async path => (await fetch(base + path, {headers})).json();
  const post = (path, body = {}) => fetch(base + path, {method: 'POST', headers, body: JSON.stringify(body)});
  const select = (row, choice_num, note) => ({project_id: project.id, event_key: row.event_key,
    presentation_digest: classifyWebCard(row).presentation_digest, choice_num, note});
  assert.equal((await post('/api/submissions', {selections: [select(decision, 'question', '')]})).status, 400);
  const submitted = await post('/api/submissions', {selections: [
    {...select(decision, '1', '为什么不能继续用旧设置？'), edited_draft: 'unsent draft'},
    select(bundle, 'custom', 'What does this change?'),
    select(regular, '1', 'Limit to staging')
  ]});
  assert.equal(submitted.status, 202);
  await srv.drainSubmissions();
  const env = envelopes[0];
  const submissionId = env.payload.submission_id;
  assert.deepEqual(env.payload.items.map(it => it.choice_num), ['question','question','1']);
  assert.equal(env.payload.items[0].edited_draft, null);
  const initial = claimWebBatch(instanceRoot, env);
  assert.equal(initial.claimed.length, 3);
  const [ask, other, approval] = initial.claimed;
  assert.equal(ask.choice_action, 'answer_only');
  assert.equal(ask.about_choice.label, 'Approve');
  assert.equal(other.bundle_reply, undefined);
  assert.deepEqual(other.targets, {});
  assert.equal(approval.choice_num, '1');
  const itemId = ask.item_id;
  for (const state of ['sending','forwarded','settled','nonterminal']) {
    assert.equal(recordWebForward(instanceRoot, {submissionId, itemId, state}).ok, false);
  }
  const late = Date.parse(env.payload.expires_at) + 3_600_000;
  const recovered = claimWebBatch(instanceRoot, env, {nowMs: late});
  assert.equal(recovered.claimed.length, 2);
  assert.ok(recovered.claimed.every(c => c.choice_num === 'question' && c.resumed));
  assert.equal(recovered.rejected[0].item_id, approval.item_id);
  assert.equal((await get('/api/overview')).answers.length, 0);
  const reply = {tldr: 'The old setting still works.', details: 'Only new tables are affected.'};
  const answer = (value, id = itemId) => recordWebForward(instanceRoot,
    {submissionId, itemId: id, state: 'nonterminal', answer: value, nowMs: late});
  assert.equal(answer({tldr: 'a'.repeat(96)}).ok, false);
  assert.equal(answer(reply).ok, true);
  assert.equal(answer(reply).unchanged, true);
  assert.equal(answer({tldr: 'Replacement'}).ok, false);
  assert.equal(answer(reply, other.item_id).ok, true);
  assert.deepEqual(JSON.parse(readFileSync(file)), inbox);
  ackWebReceipts(instanceRoot, [submissionId], {nowMs: late + 1});
  const webState = JSON.parse(readFileSync(join(instanceRoot, 'web-submission-state.json')));
  const sync = ws => store.saveProjectSnapshot(project.id, {inbox, webState: ws, webStateSynced: true});
  const wrong = structuredClone(webState);
  wrong.acked_items[submissionId + ':' + itemId].presentation_digest = 'unrelated';
  sync(wrong);
  assert.equal((await get('/api/overview')).answers.length, 1);
  sync(webState);
  sync(webState);
  const result = await get('/api/overview');
  assert.equal(result.answers.length, 2);
  assert.equal(result.answers.find(r => r.item_id === itemId).answer.tldr, reply.tldr);
  const original = result.all_decisions.find(c => c.event_key === 'example');
  assert.equal(original.submission, null);
  assert.equal(original.replies.length, 1);
  assert.equal(original.replies[0].item_id, itemId);
  assert.equal(original.replies[0].read_at, null);
  assert.equal(original.replies[0].answer.details, reply.details);
  assert.equal(original.presentation_digest, ask.presentation_digest);
  assert.equal((await get('/api/projects/sample/decisions')).decisions
    .find(c => c.event_key === 'example').replies[0].read_at, null);
  const changed = structuredClone(inbox);
  changed.open_decisions[0].title = 'New version';
  store.saveProjectSnapshot(project.id, {inbox: changed, webState, webStateSynced: true});
  const drift = await get('/api/overview');
  assert.deepEqual(drift.all_decisions.find(c => c.event_key === 'example').replies, []);
  assert.equal(drift.answers.find(r => r.item_id === itemId).read_at, null);
  sync(webState);
  assert.equal(store.listAnswers('other-project').length, 0);
  const mark = '/api/answers/' + itemId + '/read';
  assert.equal((await fetch(base + mark, {method: 'POST', headers: {Cookie: headers.Cookie, Origin: base}})).status, 403);
  assert.equal((await post(mark)).status, 200);
  sync(webState);
  assert.equal((await get('/api/overview')).answers.length, 1);
  assert.equal((await get('/api/answers')).answers.length, 2);
  const history = (await get('/api/overview')).all_decisions.find(c => c.event_key === 'example').replies;
  assert.equal(history.length, 1);
  assert.ok(history[0].read_at);
  assert.equal(history[0].question, ask.note);
  const followup = {...select(decision, 'question', 'Please clarify.'), parent_answer_id: itemId};
  assert.equal((await post('/api/submissions', {selections: [{...followup, parent_answer_id: other.item_id}]})).status, 400);
  assert.equal((await post('/api/submissions', {selections: [followup]})).status, 202);
  await srv.drainSubmissions();
  const next = claimWebBatch(instanceRoot, envelopes.at(-1)).claimed[0];
  assert.equal(envelopes.at(-1).payload.delivered_answers.length, 2);
  const compacted = JSON.parse(readFileSync(join(instanceRoot, 'web-submission-state.json')));
  assert.equal(compacted.acked_items[submissionId + ':' + itemId].answer_card, undefined);
  assert.equal(compacted.acked_items[submissionId + ':' + itemId].answer_stored, true);
  sync(compacted);
  assert.equal(store.listAnswers(project.id, {includeRead: true}).length, 2);
  assert.equal(store.deliveredAnswerKeys(project.id).length, 0);
  const replay = claimWebBatch(instanceRoot, env, {nowMs: late + 2});
  assert.equal(replay.claimed.length, 0);
  assert.equal(replay.rejected.length, 3);
  assert.ok(replay.rejected.every(r => r.reason === 'submission_expired_before_claim'));
  assert.equal(next.previous_answer.tldr, reply.tldr);
  const answerFile = join(dir, 'reply.json');
  writeFileSync(answerFile, JSON.stringify({tldr: 'Only new tables.'}));
  const output = JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('../workflow.mjs', import.meta.url)), 't3', 'web-batch-answer', '--instance', instanceRoot,
    '--submission-id', next.submission_id, '--item-id', next.item_id, '--file', answerFile
  ]));
  assert.equal(output.receipt.answer_card.tldr, 'Only new tables.');
  sync(JSON.parse(readFileSync(join(instanceRoot, 'web-submission-state.json'))));
  const refreshed = await get('/api/overview');
  const thread = refreshed.all_decisions.find(c => c.event_key === 'example').replies;
  assert.equal(thread.length, 2);
  assert.equal(thread.filter(r => r.read_at).length, 1);
  assert.equal(thread.find(r => !r.read_at).answer.tldr, 'Only new tables.');
  assert.equal(refreshed.all_decisions.find(c => c.event_key === 'normal').replies.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(file)), inbox);
  assert.match(formatWebDecisionBatchMessage(env), /web-batch-answer/);
});

test('large reply history stays in SQLite and does not accumulate in the SSH sync payload', t => {
  const {instanceRoot, dir, kp} = makeTempInstance(t);
  const store = new CommandCenterStore(join(dir, 'history.sqlite'));
  t.after(() => store.close());
  const now = Date.now();
  const statePath = join(instanceRoot, 'web-submission-state.json');
  const inbox = {open_decisions: [], pending_completions: []};
  const state = {receipts: {}, acked_items: {}, seen_submissions: {}};
  const answer_card = {title: 'Reply', tldr: 'Direct answer', details: '证据'.repeat(1000)};
  const items = [];
  for (let i = 0; i < 525; i++) {
    const item_id = 'item-' + i;
    const row = {item_id, event_key: 'event-' + i, presentation_digest: 'example-' + i, owner_thread_id: 'owner',
      choice_num: 'question', choice_label: 'Ask', note: 'Why?'};
    items.push(row);
    state.acked_items['batch:' + item_id] = {...row, submission_id: 'batch', outcome: 'nonterminal',
      expires_at: new Date(now - 600000).toISOString(), answer_card};
  }
  assert.ok(Buffer.byteLength(JSON.stringify(state)) > 3 * 1024 * 1024);
  store.reserveSubmission({submissionId: 'batch', projectId: 'p', hubThreadId: 'hub-1', signedEnvelope: {}, items});
  store.markSubmissionSending('batch');
  store.markSubmissionDispatched('batch', {ok: true});
  writeFileSync(statePath, JSON.stringify(state));
  assert.deepEqual(store.deliveredAnswerKeys('p'), []);
  for (let i = 0; i < 5; i++) {
    const ws = JSON.parse(readFileSync(statePath));
    store.saveProjectSnapshot('p', {inbox, webState: ws, webStateSynced: true});
    const delivered = store.deliveredAnswerKeys('p');
    assert.equal(delivered.length, Math.min(128, 525 - 128 * i));
    const env = makeSignedEnvelope(kp, {submissionId: 'next-' + i, items: [
      {item_id: 'next-item', event_key: 'gone', choice_num: '1'}
    ]});
    const signed = signWebBatch({...env.payload, delivered_answers: delivered}, kp.private_key_pem);
    assert.equal(claimWebBatch(instanceRoot, signed).ok, true);
  }
  assert.equal(store.listAnswers('p').length, 525);
  assert.equal(store.listAnswers('p')[0].answer.details, answer_card.details);
  assert.ok(readFileSync(statePath).length < 100000);
});

test('confirmed reply ingestion removes only the body while an unexpired question stays non-replayable', t => {
  const row = {event_key: 'question', owner_thread_id: 'owner', options: ['1 Hold'], title: 'Wait?'};
  const {instanceRoot, kp} = makeTempInstance(t, {open_decisions: [row]});
  const env = makeSignedEnvelope(kp, {submissionId: 'q1', items: [
    {event_key: row.event_key, presentation_digest: classifyWebCard(row).presentation_digest,
      choice_num: 'question', item_id: 'ask', note: 'Why?'}
  ]});
  assert.equal(claimWebBatch(instanceRoot, env).claimed.length, 1);
  assert.equal(recordWebForward(instanceRoot, {submissionId: 'q1', itemId: 'ask',
    state: 'nonterminal', answer: {tldr: 'A dependency is pending.'}}).ok, true);
  const ack = signWebBatch({...env.payload, submission_id: 'q2', delivered_answers: ['q1:ask'],
    items: [{...env.payload.items[0], item_id: 'ask2'}]}, kp.private_key_pem);
  assert.equal(claimWebBatch(instanceRoot, ack).claimed.length, 1);
  const replay = claimWebBatch(instanceRoot, env);
  assert.equal(replay.claimed.length, 0);
  assert.equal(replay.already_terminal[0].answer_stored, true);
  assert.equal(replay.already_terminal[0].answer_card, undefined);
});

test('Hub dispatch resolves the original submission without requiring a model to copy the envelope', t => {
  const {kp} = makeTempInstance(t);
  const msg = formatWebDecisionBatchMessage(makeSignedEnvelope(kp, {submissionId:'demo-42'}));
  assert.match(msg, /web-batch-claim .*--submission-id demo-42/);
  assert.doesNotMatch(msg, /Save the JSON envelope/);
});

function recoveryBatch(t, {expired = false, upgrade = false} = {}) {
  const cards = Array.from({length:5}, (_,i)=>({
    event_key: upgrade && i === 4 ? 'workflow-upgrade:migrations:test' : 'ticket-'+i,
    owner_thread_id:'owner-'+i, kind:'decision', title:'Task '+i,
    options:['1 Acknowledge','2 Defer'], head_sha:'abf12891'
  }));
  const {instanceRoot, kp, dir} = makeTempInstance(t,{open_decisions:cards});
  const items = cards.map((card,i)=>({
    event_key:card.event_key, item_id:'item-'+i, owner_thread_id:card.owner_thread_id,
    expected_head_sha:card.head_sha, presentation_digest:buildEffectiveCardView(card).presentation_digest,
    choice_num:i ? '1' : 'question', choice_label:i ? 'Acknowledge' : 'Ask',
    note:i ? null : '为什么？ "行"\n```json\n{}\n```'
  }));
  const envelope = makeSignedEnvelope(kp, {items, issuedMs:Date.now()-(expired ? 20*60*1000 : 0)});
  const message = {role:'user', text:formatWebDecisionBatchMessage(envelope)};
  const page = (...messages)=>({thread:{threadId:'hub-1',projectId:'proj-1'},messages});
  const statePath = join(instanceRoot,'web-submission-state.json');
  return {instanceRoot,kp,dir,items,envelope,page,message,statePath};
}

test('expanded Hub history preserves a mixed batch verbatim and rejects a transcribed digest', t => {
  const {instanceRoot,envelope,page,message,statePath} = recoveryBatch(t);
  const wrong = structuredClone(envelope);
  wrong.payload.items[4].presentation_digest += '1';
  const invalid = claimWebBatch(instanceRoot,wrong);
  assert.equal(invalid.reason,'invalid_signature');
  assert.equal(existsSync(statePath),false);
  const limits=[];
  const read=(hub,limit)=>{
    assert.equal(hub,'hub-1');
    limits.push(limit);
    return limit===32 ? page({...message, role:'assistant'}) : page(message,{role:'user',text:'unrelated'});
  };
  const claim=claimHubBatch(instanceRoot,'sub-1',{read});
  assert.deepEqual(limits,[32,256]);
  assert.equal(claim.claimed.length,5);
  assert.equal(claim.claimed[0].note,envelope.payload.items[0].note);
  assert.equal(claim.claimed[0].choice_num,'question');
  assert.deepEqual(claim.claimed[0].targets,{});
  assert.equal(claim.evidence_ref,undefined);
  const before=readFileSync(statePath,'utf8');
  assert.equal(claimHubBatch(instanceRoot,'sub-1',{read:()=>page(message),expiredOnly:true}).ok,false);
  assert.equal(readFileSync(statePath,'utf8'),before);
});

test('scope, ambiguity, wrong IDs and missing/truncated messages never select another submission', t => {
  const {instanceRoot,page,message,envelope,statePath}=recoveryBatch(t);
  const read=()=>page(message);
  assert.throws(()=>readHubBatch(instanceRoot,'sub-1',()=>page(message,message)),/ambiguous/);
  assert.throws(()=>readHubBatch(instanceRoot,'sub-2',read),/not_found/);
  assert.throws(()=>readHubBatch(instanceRoot,'sub-1',()=>page({...message,textTruncated:true})),/not_found/);
  assert.throws(()=>readHubBatch(instanceRoot,'sub-1',()=>page({...message,text:message.text.slice(0,-12)})),/not_found/);
  for(const field of ['projectId','threadId']){
    const other=page(message);
    other.thread[field]='other';
    assert.throws(()=>readHubBatch(instanceRoot,'sub-1',()=>other),/mismatch/);
  }
  const drift=structuredClone(envelope);
  drift.payload.items[4].presentation_digest+='x';
  assert.equal(claimHubBatch(instanceRoot,'sub-1',{read:()=>page({role:'user',text:formatWebDecisionBatchMessage(drift)})}).reason,'invalid_signature');
  assert.equal(existsSync(statePath),false);
});

test('original private proof is saved for verified upgrades only', t => {
  const {instanceRoot,message,page,envelope}=recoveryBatch(t,{upgrade:true});
  const claim=claimHubBatch(instanceRoot,'sub-1',{read:()=>page(message)});
  assert.equal(claim.claimed[4].is_upgrade,true);
  assert.equal(statSync(claim.evidence_ref).mode & 0o777,0o600);
  assert.deepEqual(JSON.parse(readFileSync(claim.evidence_ref,'utf8')),envelope);
});

test('history beyond the limit recovers using original bytes, expiry receipt sync releases all five items', t => {
  const {instanceRoot,dir,items,envelope,page,statePath,kp}=recoveryBatch(t,{expired:true,upgrade:true});
  const inbox=readFileSync(join(instanceRoot,'decision-inbox.json'),'utf8');
  const store=new CommandCenterStore(join(dir,'cc.sqlite'));
  t.after(()=>store.close());
  const submission={projectId:'local',hubThreadId:'hub-1',submissionId:'sub-1',items,signedEnvelope:envelope};
  assert.equal(store.reserveSubmission(submission).ok,true);
  store.markSubmissionSending('sub-1');
  store.markSubmissionDispatched('sub-1',{});
  const windows=[];
  assert.throws(()=>claimHubBatch(instanceRoot,'sub-1',{expiredOnly:true,read:(hub,n)=>{windows.push(n);return page()}}),/not_found/);
  assert.deepEqual(windows,[32,256,2048]);
  assert.equal(existsSync(statePath),false);
  const file=join(dir,'original.json');
  const row=store.db.prepare('SELECT signed_envelope_json FROM web_submissions WHERE project_id=? AND hub_thread_id=? AND submission_id=?').get('local','hub-1','sub-1');
  writeFileSync(file,row.signed_envelope_json,{mode:0o600});
  const res=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('../workflow.mjs',import.meta.url)),
    't3','web-batch-claim','--instance',instanceRoot,'--file',file,'--expired-only'],{encoding:'utf8'}));
  assert.equal(res.expired,true);
  assert.deepEqual(res.claimed,[]);
  assert.deepEqual(res.reconcile_sending,[]);
  assert.equal(res.evidence_ref,undefined);
  assert.deepEqual(res.rejected.map(i=>i.reason),Array(5).fill('submission_expired_before_claim'));
  assert.equal(readFileSync(join(instanceRoot,'decision-inbox.json'),'utf8'),inbox);
  const state=JSON.parse(readFileSync(statePath,'utf8'));
  assert.deepEqual(state.claims,{});
  store.reconcileProject('local',JSON.parse(inbox),state,{webStateSynced:true});
  assert.deepEqual([...store.getActiveItemsMap('local').values()].map(i=>i.status),Array(5).fill('conflict'));
  // A successful question keeps the original decision in the open queue.
  // Late updates to the previous conflict cannot eclipse this retry.
  const retry={...items[0],item_id:'new-question'};
  const fresh=makeSignedEnvelope(kp,{submissionId:'sub-2',items:[retry]});
  assert.equal(store.reserveSubmission({...submission,submissionId:'sub-2',signedEnvelope:fresh,items:[retry]}).ok,true);
  store.markSubmissionSending('sub-2');
  store.markSubmissionDispatched('sub-2',{});
  store.db.prepare('UPDATE web_submission_items SET updated_at=? WHERE item_id=?').run(Date.now()+1000,items[0].item_id);
  assert.equal(store.getActiveItemsMap('local').get(retry.event_key).status,'dispatched');
  assert.equal(claimWebBatch(instanceRoot,fresh).claimed[0].choice_num,'question');
  const answered=recordWebForward(instanceRoot,{submissionId:'sub-2',itemId:retry.item_id,state:'nonterminal',
    answer:{tldr:'Here is the answer.'},reason:'answered'});
  assert.equal(answered.ok,true);
  store.reconcileProject('local',JSON.parse(inbox),JSON.parse(readFileSync(statePath,'utf8')),{webStateSynced:true});
  const remaining=store.getActiveItemsMap('local');
  assert.equal(remaining.has(retry.event_key),false);
  assert.equal(remaining.size,4);
  assert.equal(store.listAnswers('local').length,1);
  assert.equal(readFileSync(join(instanceRoot,'decision-inbox.json'),'utf8'),inbox);
});

test('an interrupted batch keeps its verified question and uncertain send separate on expiry', t => {
  const {instanceRoot,envelope,statePath}=recoveryBatch(t);
  assert.equal(claimWebBatch(instanceRoot,envelope).claimed.length,5);
  recordWebForward(instanceRoot,{submissionId:'sub-1',itemId:'item-1',state:'sending'});
  const nowMs=Date.now()+20*60*1000;
  const before=readFileSync(statePath,'utf8');
  assert.equal(claimWebBatch(instanceRoot,envelope,{expiredOnly:true,nowMs}).ok,false);
  assert.equal(readFileSync(statePath,'utf8'),before);
  const result=claimWebBatch(instanceRoot,envelope,{nowMs});
  assert.deepEqual(result.claimed.map(i=>i.item_id),['item-0']);
  assert.deepEqual(result.reconcile_sending.map(i=>i.item_id),['item-1']);
  assert.deepEqual(result.rejected.map(i=>i.reason),Array(3).fill('claim_expired_before_forward'));
});

test('submission ID CLI reads the configured Hub through the local T3 executable', t => {
  const {dir,instanceRoot,page,message,statePath}=recoveryBatch(t);
  const cli=fileURLToPath(new URL('../workflow.mjs',import.meta.url));
  writeFileSync(join(dir,'t3'), `#!/bin/sh
[ "$*" = "thread show hub-1 --messages 32 --json" ] || exit 1
cat <<'END_RESPONSE'
${JSON.stringify(page(message))}
END_RESPONSE
`, {mode:0o700});
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,'t3','web-batch-claim','--instance',instanceRoot,...args],
    {encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH},stdio:'pipe'}));
  assert.throws(()=>run('--submission-id','sub-1','--file','bad'));
  assert.throws(()=>run('--submission-id','sub-1','--expired-only'));
  assert.equal(existsSync(statePath),false);
  const claimed=run('--submission-id','sub-1');
  assert.equal(claimed.claimed.length,5);
  assert.equal(claimed.authentic,true);
});

test('queue accepts the next round during a stalled send, preserves per-project FIFO and replays lost acceptance', async t => {
  const cards = ['a','b','c'].map(event_key => ({event_key, kind:'decision', owner_thread_id:'worker',
    title:'Choose '+event_key, options:['1 Accept','2 Wait']}));
  const {dir,kp,instanceRoot}=makeTempInstance(t,{open_decisions:cards});
  const store=new CommandCenterStore(join(dir,'queue.sqlite'));
  const projects=['one','two'].map(id=>({id,project_id:id,hub_thread_id:'hub-'+id,instance_dir:instanceRoot}));
  const sent=[];
  let release;
  const held=new Promise(resolve=>{release=resolve});
  const transport={isConfigured:()=>true,async sendWebBatch(p,env){
    const key=env.payload.items[0].event_key;
    sent.push([p.id,key]);
    if(key==='a') await held;
    if(key==='b') throw Error('ambiguous');
    return {messageId:key};
  }};
  const srv=createCommandCenterServer({host:'127.0.0.1',port:0,store,projects,transport,signingKey:kp});
  const base='http://127.0.0.1:'+(await srv.start()).port;
  t.after(async()=>{release();await srv.stop();store.close()});
  const inbox={open_decisions:cards,pending_completions:[]};
  for(const p of projects)store.saveProjectSnapshot(p.id,{inbox});
  store.setPassword('queue-test-only');
  const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},
    body:JSON.stringify({password:'queue-test-only'})});
  const headers={Origin:base,Cookie:login.headers.get('set-cookie').split(';')[0],'X-CC-CSRF':(await login.json()).csrf_token,'Content-Type':'application/json'};
  const select=(i,project_id='one')=>({project_id,event_key:cards[i].event_key,choice_num:'question',note:'Why?',
    presentation_digest:classifyWebCard(cards[i]).presentation_digest});
  const post=async(request_id,...selections)=>{
    const response=await fetch(base+'/api/submissions',{method:'POST',headers,body:JSON.stringify({request_id,selections}),signal:AbortSignal.timeout(3000)});
    return {status:response.status,...await response.json()};
  };
  const first=await post('first',select(0));
  assert.equal(first.status,202);
  assert.equal(first.results[0].status,'queued');
  const mixed=await post('second',select(1),select(2,'two'));
  assert.equal(mixed.status,202);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent,[['one','a'],['two','c']]);
  assert.equal((await post('duplicate',select(0))).status,409);
  assert.equal((await post('first',select(1))).status,409);
  assert.deepEqual((await post('second',select(1),select(2,'two'))).results,mixed.results);
  const reserved=store.getActiveItemsMap('one');
  assert.equal(reserved.get('b').status,'reserved');
  assert.equal(reserved.get('a').status,'sending');
  release();
  await srv.drainSubmissions();
  assert.deepEqual(sent,[['one','a'],['two','c'],['one','b']]);
  assert.equal(store.getActiveItemsMap('one').get('b').status,'unknown');
  const row=store.getActiveItemsMap('one').get('a');
  store.reconcileProject('one',inbox,{receipts:{[row.submission_id+':'+row.item_id]:{
    ...row, outcome:'nonterminal',answer_card:{tldr:'Answered.'}
  }}},{webStateSynced:true});
  assert.equal(store.getActiveItemsMap('one').has('a'),false);
  const replay=await post('first',select(0));
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.results,first.results);
  assert.equal(sent.length,3);
  assert.equal((await post('intentional-new',select(0))).status,202);
  await srv.drainSubmissions();
  assert.equal(sent.length,4);
});

test('edited drafts on a failed queued delivery are recoverable only for the same writable presentation', () => {
  const card={kind:'decision',event_key:'edit',owner_thread_id:'worker',title:'Post',draft:'Original',options:['1 Approve']};
  const project={id:'p',name:'Test'};
  const entry={status:'failed_before_send',edited_draft:'Corrected',presentation_digest:classifyWebCard(card).presentation_digest};
  const visible=(item, overrides={})=>buildPendingCardsForProject(project,{inbox:{open_decisions:[item]}},
    new Map([[card.event_key,{...entry,...overrides}]]))[0].submission?.recoverable_draft;
  assert.equal(visible(card),'Corrected');
  assert.equal(visible(card,{edited_draft:''}),'');
  assert.equal(visible({...card,draft:'Changed'}),undefined);
  assert.equal(visible(card,{status:'unknown'}),undefined);
  assert.equal(visible(card,{outcome_reason:'queue_binding_changed'}),undefined);
});

test('web decision delivery shows verified Hub outcomes and the current batch without replaying actions', () => {
  const prompt = formatWebDecisionBatchMessage({payload:{submission_id:'dual-view'}}).split('\n```json')[0];
  assert.doesNotMatch(prompt, /End silently|\\u200b/);
  const display = prompt.slice(prompt.indexOf('5. Show'));
  for (const requirement of ['Hub chat', 'answer_card', 'reports', 'substantive revision',
    'inbox-top-up-plan', 'next_batch_slots', 'active_batch[0].event_key', 'queue_silently',
    'no_change', 'inbox-replay', 'html_preview', 'html_render', 'no pending', 'display only',
    'never resend', 'pending or uncertain']) assert.ok(display.includes(requirement), requirement);
});

test('post-decision replay keeps surviving slot identities and displays only the current queue', () => {
  const options = ['1 Proceed', '2 Defer'];
  const card = event_key => ({event_key, owner_thread_id:'owner', options,
    presented_snapshot:{title:'Decide '+event_key, tldr:'Review '+event_key, options}});
  for (const [resolved, waiting, expected, action] of [
    ['a','d','Bb Cc Ad','top_up_and_rerender'], ['a','','Bb Cc','no_change'],
    ['b','d','Aa Cc Bd','top_up_and_rerender'], ['ac','','Bb','no_change'],
    ['abc','defg','Ad Be Cf','top_up_and_rerender'], ['abc','','','no_change'],
    ['d','e','Aa Bb Cc','queue_silently']
  ]) {
    const ids = [...'abc'+waiting].filter(k => !resolved.includes(k));
    const inbox = {open_decisions:ids.map(card),pending_completions:[],
      active_item:'a',active_batch:[...'abc'].map(event_key => ({slot:event_key.toUpperCase(),event_key,options}))};
    const plan = planBatchTopUp(inbox);
    assert.equal(plan.action,action);
    const batch = plan.next_batch_slots.map(({slot,event_key}) => ({slot,event_key,options}));
    assert.equal(batch.map(x=>x.slot+x.event_key).join(' '),expected);
    const current = {...inbox,active_batch:batch,active_item:batch[0]?.event_key ?? null};
    const replay = replayInbox(current);
    if (!expected) {
      assert.equal(replay.action,'no_active_item');
      continue;
    }
    assert.equal(replay.action,'replay_batch');
    const render = () => renderBatchCardsHtml(buildReplayBatchSpec(replayInbox(current)));
    const before = structuredClone(current);
    assert.equal(parseBatchReply('0',batch).action,'replay');
    const shown = render();
    assert.deepEqual(current,before);
    const bare = parseBatchReply('1',batch);
    if (batch.length === 1) {
      assert.equal(bare.decisions[0].slot,batch[0].slot);
      assert.equal(bare.decisions[0].event_key,batch[0].event_key);
    } else assert.equal(bare.action,'clarify');
    assert.deepEqual(shown.slots,expected.split(' ').map(pair => pair[0]));
    for (const {slot,event_key} of batch) {
      assert.ok(shown.html.includes('Decide '+event_key));
      assert.equal(parseBatchReply(slot+'1',batch).decisions[0].event_key,event_key);
    }
    assert.deepEqual(render().slots,shown.slots);
    if (resolved.includes('a')) assert.equal(replayInbox({...current,active_item:'a'}).action,'verify_presentation');
  }
});

test('batch instructions separate answer-only receipts from the same-turn menu review', t => {
  const {kp} = makeTempInstance(t);
  const batch = makeSignedEnvelope(kp, {items:[{item_id:'ask',choice_num:'question',note:'Better name?'}]});
  const message = formatWebDecisionBatchMessage(batch);
  const [instructions, json] = message.split('\n```json\n');
  assert.deepEqual(JSON.parse(json.split('\n```')[0]),batch);
  assert.match(instructions,/question.*answer-only/i);
  assert.match(instructions,/web-batch-answer.*receipt\.answer_card/s);
  const review = instructions.indexOf('Review follow-up choices');
  const reconcile = instructions.indexOf('reconcile_sending');
  assert.ok(reconcile > instructions.indexOf('web-batch-answer') && reconcile < review && review < instructions.indexOf('5. Show'));
  const step = instructions.slice(review);
  for (const required of ['same turn','pure explanation','pending','sending','unknown','same event',
    'unused positive numbers','draft','Q&A','fresh choice','stricter']) assert.ok(step.includes(required),required);
});

test('a follow-up can change the menu without authorizing the rename or reusing a frozen choice', t => {
  const {instanceRoot,kp} = makeTempInstance(t);
  const file = join(instanceRoot,'decision-inbox.json');
  const empty = JSON.parse(readFileSync(file));
  const event_key='review:example', owner_thread_id='reviewer';
  const question='Can we use a better parameter name?';
  const answer='Prefer allow_text_fallback. The Rust migration is acceptable.';
  const draft='Please rename recheck_text to allow_text_fallback.';
  const makeCard = (tldr, options, draft, context) => {
    const web_card={title:'Review the parameter',tldr,sections:[{label:'Context',text:context}]};
    const presented_snapshot={...web_card,options,draft};
    return {event_key,owner_thread_id,kind:'decision',...web_card,options,draft,web_card,presented_snapshot};
  };
  const old = makeCard('Avoid the Rust migration?', ['1 Request a compatible design','2 Wait'],
    'Please keep the old struct.', 'Initial proposal');
  const next = makeCard('Accept the Rust change and request only a rename?', ['3 Request only allow_text_fallback','4 Send nothing'],
    draft,question+' '+answer);
  const menu = (base, row) => ({...base,open_decisions:[row],active_item:event_key,
    active_batch:[{slot:'C',event_key,options:row.options,presented_snapshot:row.presented_snapshot}]});
  function prepare(base, row) {
    const check=checkWebCards(base,menu(base,row));
    assert.deepEqual(check.report.blockers,[]);
    return check.candidate;
  }
  const original=prepare(empty,old);
  writeFileSync(file,JSON.stringify(original));
  const digest=classifyWebCard(old,{inbox:original}).presentation_digest;
  const sign=(id,choice_num,presentation_digest=digest,note=null)=>makeSignedEnvelope(kp,{
    submissionId:id,items:[{event_key,owner_thread_id,presentation_digest,choice_num,note,item_id:id}]
  });
  const stale=sign('old','1');
  const submit=(...args)=>claimWebBatch(instanceRoot,sign(...args));
  assert.equal(submit('ask','question',digest,question).claimed[0].choice_action,'answer_only');
  assert.equal(recordWebForward(instanceRoot,{submissionId:'ask',itemId:'ask',state:'sending'}).ok,false);
  const result=recordWebForward(instanceRoot,{submissionId:'ask',itemId:'ask',state:'nonterminal',
    reason:'answered',answer:{tldr:answer}});
  assert.equal(result.receipt.answer_card.tldr,answer);
  assert.deepEqual(JSON.parse(readFileSync(file)),original);
  // An ordinary frozen edit still fails. Model a permitted replacement in
  // private copies only, with no intermediate gap in the installed fixture.
  const archived={item:original.open_decisions[0],slot:original.active_batch[0],digest,
    question,answer:result.receipt.answer_card,retired_numbers:['1','2']};
  const retired=checkWebCards(original,{...empty,presentation_history:[archived]});
  assert.deepEqual(retired.report.blockers,[]);
  const {presented_snapshot,...source}=next;
  const queued=checkWebCards(retired.candidate,{...retired.candidate,
    open_decisions:[{...source,task_version:'review-2'}]});
  assert.deepEqual(queued.report.blockers,[]);
  const prepared=queued.candidate.open_decisions[0];
  assert.ok(prepared.web_card_source);
  const replacement=prepare(queued.candidate,{...prepared,presented_snapshot});
  assert.deepEqual(replacement.presentation_history,[archived]);
  assert.equal(replacement.open_decisions[0].web_card_source,prepared.web_card_source);
  assert.deepEqual(JSON.parse(readFileSync(file)),original);
  assert.ok(checkWebCards(original,replacement).report.blockers[0].issues.includes('frozen_card_changed'));
  const display=classifyWebCard(replacement.open_decisions[0],{inbox:replacement});
  assert.notEqual(display.presentation_digest,digest);
  assert.equal(display.effective_display.primary_draft,draft);
  assert.deepEqual(display.options.map(o=>o.num),['3','4']);
  assert.deepEqual(replacement.active_batch[0].options,next.options);
  assert.equal(replayInbox(replacement).batch[0].card.sections[0].text,question+' '+answer);
  assert.equal(parseBatchReply('C1',replacement.active_batch).action,'invalid');
  assert.equal(parseBatchReply('C3',replacement.active_batch).action,'resolve');
  writeFileSync(file,JSON.stringify(replacement));
  assert.equal(claimWebBatch(instanceRoot,stale).rejected[0].reason,'presentation_digest_mismatch');
  assert.equal(submit('retired','1',display.presentation_digest).claimed.length,0);
  assert.equal(submit('fresh','3',display.presentation_digest).claimed[0].choice_num,'3');
});

test('a clarification receipt leaves an independent sending item locked and cannot replay either item', t=>{
  const rows=['explain','independent'].map(event_key=>({event_key,kind:'decision',owner_thread_id:'owner',
    title:'Review',options:['1 Continue','2 Hold']}));
  const {instanceRoot,kp}=makeTempInstance(t,{open_decisions:rows});
  const file=join(instanceRoot,'decision-inbox.json');
  const before=readFileSync(file,'utf8');
  const envelope=makeSignedEnvelope(kp,{items:rows.map(row=>({
    event_key:row.event_key,item_id:row.event_key,presentation_digest:classifyWebCard(row).presentation_digest,
    ...(row.event_key==='explain' ? {choice_num:'question',note:'What does this mean?'} : {choice_num:'1'})
  }))});
  assert.equal(claimWebBatch(instanceRoot,envelope).claimed.length,2);
  const receipt=recordWebForward(instanceRoot,{submissionId:'sub-1',itemId:'explain',
    state:'nonterminal',reason:'answered',answer:{tldr:'The existing choices already cover both outcomes.'}});
  assert.equal(receipt.receipt.outcome,'nonterminal');
  assert(recordWebForward(instanceRoot,{submissionId:'sub-1',itemId:'independent',state:'sending'}).ok);
  const recovery=claimWebBatch(instanceRoot,envelope);
  assert.deepEqual(recovery.claimed,[]);
  assert.deepEqual(recovery.already_terminal.map(r=>r.item_id),['explain']);
  assert.deepEqual(recovery.reconcile_sending.map(r=>r.item_id),['independent']);
  assert.equal(readFileSync(file,'utf8'),before);
});
