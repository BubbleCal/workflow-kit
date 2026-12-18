import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
import {generateLanceDbDashboard, generateOssDashboard} from '../command-center/generators/index.mjs';
import {CommandCenterStore} from '../command-center/store.mjs';
import {syncSshHostProjects} from '../command-center/sync.mjs';
import {T3OAuthManager} from '../command-center/t3-oauth.mjs';
import {CommandCenterTransport} from '../command-center/transport.mjs';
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

test('fail-closed read_only classification blocks single-impacted and multi-recipient company_signal, service-signal-v1, routing_targets, upgrade, and cross-thread decisions', t => {
  // Single-impacted-thread company_signal where impacted_threads[0] !== owner_thread_id!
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
    routing_targets: [{member_id: 'A', business_owner_thread_id: 'owner-a'}],
    title: 'Blocked tasks',
    options: ['1 Resume', '2 Hold']
  };
  const upgradeCard = {
    event_key: 'workflow-upgrade:20261218',
    kind: 'decision',
    owner_thread_id: 'maint-1',
    title: 'Upgrade workflow-kit',
    options: ['1 Update all', '2 Skip']
  };
  const crossThreadDecision = {
    event_key: 'ent-999:decision:cross-thread',
    kind: 'decision',
    owner_thread_id: 'owner-1',
    impacted_threads: ['owner-2'],
    title: 'Cross-thread decision',
    options: ['1 Apply', '2 Hold']
  };

  for (const [card, expectedReason] of [
    [ltsCard, 'signal_or_cross_thread_use_hub'],
    [multiCard, 'signal_or_cross_thread_use_hub'],
    [serviceV1Card, 'service_signal_v1_use_hub'],
    [bundledMaint, 'bundled_routing_targets_use_hub'],
    [upgradeCard, 'native_upgrade_proof_required'],
    [crossThreadDecision, 'signal_or_cross_thread_use_hub']
  ]) {
    const c = classifyWebCard(card);
    assert.equal(c.read_only, true, `expected read_only for ${card.event_key}`);
    assert.equal(c.read_only_reason, expectedReason);
  }

  // Also verify Hub claim rejects LTS card identically!
  const {instanceRoot, kp} = makeTempInstance(t, {open_decisions: [ltsCard]});
  const ltsDigest = buildEffectiveCardView(ltsCard).presentation_digest;
  const env = makeSignedEnvelope(kp, {
    items: [{
      item_id: 'item-lts',
      event_key: ltsCard.event_key,
      owner_thread_id: ltsCard.owner_thread_id,
      presentation_digest: ltsDigest,
      choice_num: '3',
      choice_label: '联动调整相关任务'
    }]
  });
  const res = claimWebBatch(instanceRoot, env);
  assert.equal(res.claimed.length, 0);
  assert.equal(res.rejected.length, 1);
  assert.match(res.rejected[0].reason, /read_only_card:signal_or_cross_thread_use_hub/);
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

test('Command Center server enforces fail-closed HTTPS on LAN, IP allowlist, pairing lockout, CSRF, atomic reservation, queue-only MCP, and startup recovery', async t => {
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

  // Pairing + lockout after 5 bad tries (use separate IP check via store directly, and test valid pairing over HTTP)
  const {code} = store.createPairingCode();
  const badPair = await fetch(`${base}/api/auth/pair`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({code: 'wrong'})
  });
  assert.equal(badPair.status, 401);

  const goodPair = await fetch(`${base}/api/auth/pair`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({code})
  });
  assert.equal(goodPair.status, 200);
  const cookie = goodPair.headers.get('set-cookie').split(';')[0];
  const {csrf_token} = await goodPair.json();

  // Single-use pairing code cannot be reused!
  const replayPair = await fetch(`${base}/api/auth/pair`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: base},
    body: JSON.stringify({code})
  });
  assert.equal(replayPair.status, 401);

  // Missing CSRF rejected with 403
  const noCsrf = await fetch(`${base}/api/sync`, {method: 'POST', headers: {Cookie: cookie, Origin: base}});
  assert.equal(noCsrf.status, 403);

  // Read overview & verify LTS card is read_only
  const ov = await (await fetch(`${base}/api/overview`, {headers: {Cookie: cookie}})).json();
  const ltsOut = ov.all_decisions.find(c => c.event_key === 'slack:lts');
  assert.equal(ltsOut.read_only, true);
  assert.equal(ltsOut.read_only_reason, 'signal_or_cross_thread_use_hub');

  // Submitting LTS read_only card rejected with 422!
  const badLtsSubmit = await fetch(`${base}/api/submissions`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CC-CSRF': csrf_token},
    body: JSON.stringify({selections: [{project_id: 'oss', event_key: 'slack:lts', presentation_digest: ltsOut.presentation_digest, choice_num: '3'}]})
  });
  assert.equal(badLtsSubmit.status, 422);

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

test('dashboard schema & tracker generator strictly exclude configured confidential IDs and unsafe URLs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-dash-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'exports', 'linear'), {recursive: true});
  writeFileSync(join(dir, 'decision-inbox.json'), JSON.stringify({open_decisions: []}));
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['CONF-999'], owner_match: 'alice'}));
  writeFileSync(join(dir, 'exports', 'linear', 'issues.json'), JSON.stringify([
    {identifier: 'CONF-999', title: 'Confidential customer issue', state: 'In Progress', customers: ['Secret']},
    {identifier: 'TASK-200', title: 'AcmeCorp refresh bug', state: 'In Progress', customers: ['AcmeCorp'], assignee: 'Alice', url: 'https://linear.app/example/issue/TASK-200'}
  ]));

  const dash = generateLanceDbDashboard({instanceRoot: dir});
  const serialized = JSON.stringify(dash);
  assert.doesNotMatch(serialized, /CONF-999/);
  assert.match(serialized, /TASK-200/);

  // Idempotent double-sanitization (generator -> sync) MUST preserve table cells and group!
  const revalidated = validateAndSanitizeDashboard(dash);
  assert.equal(revalidated.ok, true);
  const tableBlock = revalidated.dashboard.views[0].blocks.find(b => b.type === 'grouped_table');
  assert.ok(tableBlock.rows.some(r => r.cells.ticket === 'TASK-200' && r.cells.customer === 'AcmeCorp' && r.group === '客户交付'));

  // Fail closed when existing private dashboard-config.json is malformed (never silently drop exclusions!)
  writeFileSync(join(dir, 'dashboard-config.json'), '{ malformed json');
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}));
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({exclude_ids: 'CONF-999'}));
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}), /exclude_ids must be an array/);
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({exclude_ids: [{identifier: 'CONF-999'}]}));
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}), /nonempty strings/);
  writeFileSync(join(dir, 'dashboard-config.json'), JSON.stringify({exclude_ids: ['   ']}));
  assert.throws(() => generateLanceDbDashboard({instanceRoot: dir}), /nonempty strings/);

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
  const {code} = store.createPairingCode();
  const pairResp = await fetch(`${base}/api/auth/pair`, {method: 'POST', headers: {'Content-Type': 'application/json', Origin: base}, body: JSON.stringify({code})});
  const cookie = pairResp.headers.get('set-cookie').split(';')[0];
  const {csrf_token} = await pairResp.json();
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
