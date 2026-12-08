import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  evaluateBlockedCandidates,
  routeBlockedBundleReply,
  reconcileBlockedBundleDispatch
} from '../guards/blocked-tasks.mjs';
import {preflightHandoff} from '../guards/handoff-preflight.mjs';
import {planUpgrade, recordUpgrade} from '../t3/upgrade.mjs';
import {t3Main} from '../t3/cli.mjs';

const BASE_MS = Date.parse('2026-03-01T00:00:00Z');
const ts = hoursOffset => new Date(BASE_MS + hoursOffset * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

function wfCfg(extra = {}) {
  return {
    roles: {
      main: {thread_id: 't-hub', pinned: true},
      decision_report_inbox: {thread_id: 't-hub', pinned: true},
      maintenance: {thread_id: 't-maint'}
    },
    sources: {github: {account: {login: 'SampleAuthor'}}},
    features: {
      blocked_task_audit: {
        enabled: true,
        escalate_to_hub: true,
        idle_hours: 24,
        approved_clean_hours: 24,
        pr_stalled_hours: 48
      }
    },
    ...extra
  };
}

test('blocked-candidates enforces native state exclusions, rules a/b, and preflight-valid bundled handoff', () => {
  const sampleThreads = [
    {threadId: 't-maint', title: 'Maintenance', status: 'idle', pendingBackgroundTasks: [], updatedAt: ts(0)},
    {threadId: 't-sub', title: 'Gate 2 review', status: 'failed', relationshipToParent: 'subagent', parentThreadId: 't-owner', pendingBackgroundTasks: [], updatedAt: ts(0)},
    {threadId: 't-fork', title: 'Forked feature', status: 'failed', relationshipToParent: 'fork', parentThreadId: 't-owner', latestRunId: 'run-fork-1', pendingBackgroundTasks: [], updatedAt: ts(29)},
    {threadId: 't-waiting', title: 'Planned wait', status: 'waiting', pendingBackgroundTasks: [], updatedAt: ts(0)},
    {threadId: 't-snoozed', title: 'Snoozed', status: 'idle', snoozed: true, snoozedUntil: ts(40), pendingBackgroundTasks: [], updatedAt: ts(0)},
    {threadId: 't-sched', title: 'Scheduled', status: 'idle', pendingBackgroundTasks: [], updatedAt: ts(0)},
    {threadId: 't-bg-arr', title: 'Active job', status: 'idle', pendingBackgroundTasks: [{taskId: 'job-1'}], updatedAt: ts(0)},
    {threadId: 't-bg-null', title: 'Null BG', status: 'idle', pendingBackgroundTasks: null, updatedAt: ts(0)},
    {threadId: 't-recovering', title: 'Recovering', status: 'queued', latestTerminalStatus: 'failed', latestRunId: 'run-2', latestTerminalRunId: 'run-1', pendingBackgroundTasks: [], updatedAt: ts(29)},
    {threadId: 't-healed', title: 'Healed', status: 'completed', latestTerminalStatus: 'failed', pendingBackgroundTasks: [], updatedAt: ts(29)},
    {threadId: 't-failed', title: 'Failed task', status: 'idle', latestTerminalStatus: 'failed', latestRunId: 'run-9', latestTerminalRunId: 'run-9', pendingBackgroundTasks: [], updatedAt: ts(29)},
    {threadId: 't-idle-stalled', title: 'Stalled idle task', status: 'idle', pendingBackgroundTasks: [], updatedAt: ts(0)},
    {threadId: 't-hold', title: 'Confidential hold task', status: 'idle', pendingBackgroundTasks: [], updatedAt: ts(0)},
    {threadId: 't-ro', title: 'Read-only review PR #999', status: 'idle', pendingBackgroundTasks: [], updatedAt: ts(0)}
  ];
  const schedules = {tasks: [{scheduledTaskId: 's1', enabled: true, boundThreadId: 't-sched', schedule: {type: 'once', runAt: ts(36)}}]};

  const res = evaluateBlockedCandidates(sampleThreads, {
    inbox: {},
    workflowConfig: wfCfg(),
    schedules,
    now: ts(30)
  });

  const byOwner = Object.fromEntries(res.blocked_candidates.map(c => [c.business_owner_thread_id, c.blocker_codes]));
  assert.deepEqual(byOwner, {
    't-fork': ['thread_failed_or_interrupted'],
    't-failed': ['thread_failed_or_interrupted'],
    't-idle-stalled': ['thread_idle_stalled_24h']
  });
  assert.ok(res.incomplete_evidence.some(e => e.thread_id === 't-bg-null' && e.reason === 'missing_background_task_evidence'));
  assert.equal(res.should_notify, true);
  assert.equal(preflightHandoff(res.inbox_handoff.text, {taskType: 'exempt'}).ok, true);
});

test('blocked-candidates normalizes MCP/paginated envelopes, gates orphan PRs on full coverage, and checks ownership', () => {
  const inner = {
    total: 1,
    includeSettled: false,
    nextCursor: null,
    threads: [{
      threadId: 't-held',
      title: 'Explicit hold task',
      status: 'completed',
      settled: false,
      explicit_hold: true,
      pendingBackgroundTasks: [],
      pullRequests: [{url: 'https://github.com/acme/repo/pull/10', state: 'OPEN'}]
    }]
  };
  const mcpEnvelope = {content: [{type: 'text', text: JSON.stringify(inner)}]};
  const prs = [
    {url: 'https://github.com/acme/repo/pull/10', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)},
    {url: 'https://github.com/acme/repo/pull/20', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}
  ];

  // Unsettled snapshot skips orphan pass even when nextCursor is null!
  const resUnsettled = evaluateBlockedCandidates(mcpEnvelope, {inbox: {}, workflowConfig: wfCfg(), prs, now: ts(60)});
  assert.equal(resUnsettled.coverage.orphan_pr_check_allowed, false);
  assert.equal(resUnsettled.blocked_count, 0);
  assert.deepEqual(resUnsettled.unmatched_prs_unverified.map(p => p.pr_key), ['acme/repo#20']);

  // Paginated full-scope snapshot enables orphan pass while protecting held owner's PR #10!
  const pages = {
    pages: [
      {structuredContent: {total: 2, includeSettled: true, nextCursor: 'c2', threads: inner.threads}},
      {structuredContent: {total: 2, includeSettled: true, nextCursor: null, threads: [
        {threadId: 't-settled', title: 'Done', status: 'completed', settled: true, pendingBackgroundTasks: [], pullRequests: []}
      ]}}
    ]
  };
  const resFull = evaluateBlockedCandidates(pages, {inbox: {}, workflowConfig: wfCfg(), prs, now: ts(60)});
  assert.equal(resFull.coverage.orphan_pr_check_allowed, true);
  assert.deepEqual(resFull.blocked_candidates.map(c => c.pr_key), ['acme/repo#20']);
  const orphanTarget = resFull.inbox_handoff.routing_targets[0];
  assert.equal(orphanTarget.is_orphan, true);
  assert.ok(orphanTarget.options.every(o => o.target !== 'business_owner'));

  // Generic project without configured GitHub login requires positive ownership evidence!
  const genericCfg = {roles: {main: {thread_id: 't-hub'}, maintenance: {thread_id: 't-maint'}}};
  const resGeneric = evaluateBlockedCandidates(pages, {
    inbox: {},
    workflowConfig: genericCfg,
    prs: [{url: 'https://github.com/acme/repo/pull/20', state: 'OPEN', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}],
    now: ts(60)
  });
  assert.equal(resGeneric.blocked_count, 0);
  assert.equal(resGeneric.incomplete_evidence[0].reason, 'unknown_pr_ownership');
});

test('blocked-candidates verifies continuous APPROVED+CLEAN transitions (CI flap, base conflict, missing approvedAt) and vote waivers', () => {
  const ownerThread = [{
    threadId: 't-pr',
    title: 'PR owner',
    status: 'waiting',
    pendingBackgroundTasks: [],
    pullRequests: [{url: 'https://github.com/acme/repo/pull/101', state: 'OPEN', watching: true}]
  }];
  const prT0 = {
    url: 'https://github.com/acme/repo/pull/101',
    state: 'OPEN',
    author: 'SampleAuthor',
    headSha: 'sha1',
    reviewDecision: 'APPROVED',
    mergeStateStatus: 'CLEAN',
    approvedAt: ts(0),
    checksCompletedAt: ts(0),
    cleanSince: ts(0),
    updatedAt: ts(0)
  };

  // A. CI flap at T22, rerun green at T23 -> NOT flagged at T24, flagged at T47!
  const r0 = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prT0], now: ts(0)});
  const r18 = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prT0], now: ts(18), priorObservations: r0.next_observations});
  assert.equal(r18.blocked_count, 0);
  const prRerun = {...prT0, checksCompletedAt: ts(23), updatedAt: ts(23)};
  const r24 = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prRerun], now: ts(24), priorObservations: r18.next_observations});
  assert.equal(r24.blocked_count, 0);
  assert.equal(r24.tracking_approved_clean[0].age_hours, 1);
  const r47 = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prRerun], now: ts(47), priorObservations: r24.next_observations});
  assert.deepEqual(r47.blocked_candidates[0].blocker_codes, ['pr_approved_clean_unmerged_24h']);

  // B. Base-branch conflict at T22, revert at T23 while head & checks stay at T0:
  const prBaseKnown = {...prT0, approvedAndCleanSince: ts(23)};
  const rb24 = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prBaseKnown], now: ts(24), priorObservations: r18.next_observations});
  assert.equal(rb24.blocked_count, 0);
  const rb47 = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prBaseKnown], now: ts(47), priorObservations: rb24.next_observations});
  assert.deepEqual(rb47.blocked_candidates[0].blocker_codes, ['pr_approved_clean_unmerged_24h']);

  const {cleanSince: _omitClean, ...prBaseUnknown} = prT0;
  const rbu = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prBaseUnknown], now: ts(47)});
  assert.equal(rbu.blocked_count, 0);
  assert.equal(rbu.tracking_approved_clean[0].reason, 'missing_merge_state_transition_evidence');

  // C. Missing approvedAt (checksCompletedAt=T0, cleanSince=T0) stays tracking; adding approvedAt=T23 -> T24 tracking, T47 triggers!
  const {approvedAt: _omitApp, ...prNoApproved} = prT0;
  const rna = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prNoApproved], now: ts(24)});
  assert.equal(rna.blocked_count, 0);
  assert.equal(rna.tracking_approved_clean[0].reason, 'missing_approved_at_evidence');
  const prApp23 = {...prNoApproved, approvedAt: ts(23)};
  const ra24 = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prApp23], now: ts(24), priorObservations: rna.next_observations});
  assert.equal(ra24.blocked_count, 0);
  const ra47 = evaluateBlockedCandidates(ownerThread, {inbox: {}, workflowConfig: wfCfg(), prs: [prApp23], now: ts(47), priorObservations: ra24.next_observations});
  assert.deepEqual(ra47.blocked_candidates[0].blocker_codes, ['pr_approved_clean_unmerged_24h']);

  // D. Vote protocol + independent waivers
  const voteThread = [{
    threadId: 't-vote',
    title: 'Vote PR',
    status: 'waiting',
    pendingBackgroundTasks: [],
    pullRequests: [{url: 'https://github.com/acme/repo/pull/555', state: 'OPEN', watching: true}]
  }];
  const votePr = {
    url: 'https://github.com/acme/repo/pull/555',
    state: 'OPEN',
    author: 'SampleAuthor',
    labels: ['format-change'],
    voteStatus: 'pending',
    voteDeadline: ts(72),
    updatedAt: ts(0)
  };
  const matchSched = {tasks: [{scheduledTaskId: 's1', enabled: true, boundThreadId: 't-vote', title: 'Vote acme/repo#555', schedule: {type: 'once', runAt: ts(72)}}]};
  const otherSched = {tasks: [{scheduledTaskId: 's2', enabled: true, boundThreadId: 't-vote', title: 'Other acme/repo#999', schedule: {type: 'once', runAt: ts(72)}}]};

  assert.equal(evaluateBlockedCandidates(voteThread, {inbox: {}, workflowConfig: wfCfg(), prs: [votePr], schedules: matchSched, now: ts(49)}).blocked_count, 0);
  assert.deepEqual(
    evaluateBlockedCandidates(voteThread, {inbox: {}, workflowConfig: wfCfg(), prs: [votePr], schedules: otherSched, now: ts(49)}).blocked_candidates[0].blocker_codes,
    ['pr_format_spec_vote_48h', 'pr_vote_missing_deadline_wake']
  );
  assert.deepEqual(
    evaluateBlockedCandidates(voteThread, {inbox: {}, workflowConfig: wfCfg(), prs: [{...votePr, updatedAt: ts(71)}], schedules: matchSched, now: ts(73)}).blocked_candidates[0].blocker_codes,
    ['pr_vote_deadline_reached']
  );
  // Independent waiver 1: format-waived label alone
  assert.equal(
    evaluateBlockedCandidates(voteThread, {inbox: {}, workflowConfig: wfCfg(), prs: [{...votePr, labels: ['format-change', 'format-waived']}], schedules: {tasks: []}, now: ts(60)}).blocked_count,
    0
  );
  // Independent waiver 2: voteStatus="waived" alone
  assert.equal(
    evaluateBlockedCandidates(voteThread, {inbox: {}, workflowConfig: wfCfg(), prs: [{...votePr, voteStatus: 'waived'}], schedules: {tasks: []}, now: ts(60)}).blocked_count,
    0
  );
});

test('blocked-candidates deduplicates per PR (never hides sibling PR) and routes bundled replies with fail-closed reconciliation', () => {
  const rows = [
    {
      threadId: 't-1',
      title: 'Multi-PR owner',
      status: 'waiting',
      pendingBackgroundTasks: [],
      pullRequests: [
        {url: 'https://github.com/acme/repo/pull/101', state: 'OPEN', watching: true},
        {url: 'https://github.com/acme/repo/pull/102', state: 'OPEN', watching: true}
      ]
    },
    {threadId: 't-2', title: 'Later independent fail', status: 'failed', latestRunId: 'run-new-2', pendingBackgroundTasks: [], updatedAt: ts(59)}
  ];
  const prs = [
    {url: 'https://github.com/acme/repo/pull/101', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)},
    {url: 'https://github.com/acme/repo/pull/102', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'UNSTABLE', updatedAt: ts(0)}
  ];
  const inbox = {
    open_decisions: [{
      event_key: 'maintenance-blocked-tasks-2026-03-01-old',
      owner_thread_id: 't-maint',
      blocked_members: [{member_id: 'm-a', scope: 'pr', business_owner_thread_id: 't-1', pr_url: 'https://github.com/acme/repo/pull/101'}]
    }],
    recent_forwarded: [{event_key: 'prev-t2', owner_thread_id: 't-2', settled: false, user_reply: '1'}]
  };

  const res = evaluateBlockedCandidates(rows, {inbox, workflowConfig: wfCfg(), prs, now: ts(60)});
  assert.deepEqual(res.blocked_candidates.map(c => [c.business_owner_thread_id, c.pr_key]), [
    ['t-1', 'acme/repo#102'],
    ['t-2', null]
  ]);

  // Two-phase bundle reply routing: choose B1 only -> routes to t-2 (NOT t-maint), leaves A open!
  const bundle = res.inbox_handoff;
  const midA = bundle.routing_targets[0].member_id;
  const midB = bundle.routing_targets[1].member_id;

  const p1 = routeBlockedBundleReply(bundle, 'B1', {}, {now: ts(60)});
  assert.equal(p1.dispatches.length, 1);
  assert.equal(p1.dispatches[0].target_thread_id, 't-2');
  assert.equal(p1.bundle_resolved, false);
  assert.deepEqual(p1.remaining_member_ids, [midA, midB]);

  // Crash between send and writeback -> replay B1 MUST NOT resend (resend_allowed: false)!
  const crashReplay = routeBlockedBundleReply(bundle, 'B1', p1.state, {now: ts(61)});
  assert.deepEqual(crashReplay.dispatches, []);
  assert.equal(crashReplay.pending_reconciliation.length, 1);
  assert.equal(crashReplay.pending_reconciliation[0].resend_allowed, false);
  assert.deepEqual(crashReplay.remaining_member_ids, [midA, midB]);

  // Reconcile confirmed_not_delivered -> returns same client_request_id for single retry
  const retry = reconcileBlockedBundleDispatch(bundle, midB, 'confirmed_not_delivered', crashReplay.state, {evidenceRef: '/tmp/readback.json', now: ts(61)});
  assert.equal(retry.retry_dispatch.client_request_id, p1.dispatches[0].client_request_id);

  // Reconcile confirmed_delivered -> B dispatched, replay B1 is no-op, A stays open!
  const conf = reconcileBlockedBundleDispatch(bundle, midB, 'confirmed_delivered', retry.state, {messageId: 'msg-2', now: ts(61)});
  assert.equal(conf.confirmed, true);
  assert.equal(conf.bundle_resolved, false);
  assert.deepEqual(conf.remaining_member_ids, [midA]);

  const replayAfter = routeBlockedBundleReply(bundle, 'B1', conf.state, {now: ts(62)});
  assert.deepEqual(replayAfter.dispatches, []);
  assert.deepEqual(replayAfter.already_dispatched, [midB]);
  assert.deepEqual(replayAfter.remaining_member_ids, [midA]);
});

test('upgrade opt-in migration connects cleanly to scheduled t3 blocked-candidates --respect-feature-gate', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-blocked-optin-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const projectRoot = join(dir, 'project');
  const instanceRoot = join(dir, 'instance');
  mkdirSync(projectRoot, {recursive: true});
  mkdirSync(instanceRoot, {recursive: true});
  writeFileSync(join(projectRoot, 'AGENTS.md'), 'a'.repeat(5000));
  writeFileSync(join(instanceRoot, 'decision-inbox.json'), JSON.stringify({open_decisions: [], pending_completions: []}));
  const threadsPath = join(dir, 'threads.json');
  writeFileSync(threadsPath, JSON.stringify([
    {threadId: 't-fail', title: 'Broken owner', status: 'failed', latestRunId: 'r-1', pendingBackgroundTasks: [], updatedAt: ts(10)}
  ]));

  const initConfig = () => writeFileSync(join(instanceRoot, 't3-workflow.json'), JSON.stringify({
    backend: 't3-native',
    domain_profile: 'general',
    project_id: 'proj-optin',
    environment_id: 'env-1',
    project_root: projectRoot,
    authority: {agent_authored_message_ids: ['agent-init']},
    roles: {
      main: {thread_id: 'hub-1', pinned: true},
      decision_report_inbox: {thread_id: 'hub-1', pinned: true},
      maintenance: {thread_id: 'maint-1'}
    },
    features: {anti_pileup_sweep: {enabled: true, dry_run_only: false}}
  }, null, 2));

  let seq = 0;
  const writeProof = (messageId, text) => {
    const ref = join(dir, `proof-${++seq}.json`);
    const body = {thread: {threadId: 'hub-1', projectId: 'proj-optin'}, items: [{type: 'user_message', messageId, text, createdBy: 'user', creationSource: 'web', textTruncated: false}]};
    writeFileSync(ref, JSON.stringify({response: {content: [{type: 'text', text: JSON.stringify(body)}], isError: false}}));
    return {source: 't3code.mcp.t3_thread_read', evidence_ref: ref};
  };

  const runBlockedCli = async () => {
    let out;
    await t3Main(['blocked-candidates', '--threads', threadsPath, '--instance', instanceRoot, '--now', ts(12), '--respect-feature-gate'], {output: v => { out = v; }});
    return out;
  };

  // 1. Untouched instance -> disabled!
  initConfig();
  const rUntouched = await runBlockedCli();
  assert.equal(rUntouched.enabled, false);
  assert.equal(rUntouched.should_notify, false);

  // 2. Declined migration (Option 3) -> stays disabled!
  const plan1 = planUpgrade(instanceRoot, {targetCommit: 'aaa111111111'});
  recordUpgrade(instanceRoot, {
    notified_commit: 'aaa111111111',
    notified_event_key: plan1.inbox_handoff.event_key,
    notified_applicable_ids: plan1.applicable_ids,
    notified_menu: plan1.inbox_handoff.menu
  });
  recordUpgrade(instanceRoot, {
    source_message_id: 'h-decline',
    verbatim_text: 'A3',
    native_proof: writeProof('h-decline', 'A3'),
    declined: [{id: '2026-12-08-maintenance-long-blocked-task-audit', chosen_option: '3'}]
  });
  const rDeclined = await runBlockedCli();
  assert.equal(rDeclined.enabled, false);
  assert.equal(rDeclined.should_notify, false);

  // 3. Report-only acceptance (Option 2) -> detects without escalating to Hub!
  initConfig();
  const plan2 = planUpgrade(instanceRoot, {targetCommit: 'bbb222222222'});
  recordUpgrade(instanceRoot, {
    notified_commit: 'bbb222222222',
    notified_event_key: plan2.inbox_handoff.event_key,
    notified_applicable_ids: plan2.applicable_ids,
    notified_menu: plan2.inbox_handoff.menu
  });
  recordUpgrade(instanceRoot, {
    source_message_id: 'h-opt2',
    verbatim_text: 'A2',
    native_proof: writeProof('h-opt2', 'A2'),
    applied: [{id: '2026-12-08-maintenance-long-blocked-task-audit', chosen_option: '2'}]
  });
  const rReportOnly = await runBlockedCli();
  assert.equal(rReportOnly.enabled, true);
  assert.equal(rReportOnly.blocked_count, 1);
  assert.equal(rReportOnly.should_notify, false);
  assert.equal(rReportOnly.inbox_handoff, null);

  // 4. Full acceptance (Option 1) -> activates scheduled audit & bundled Hub escalation!
  initConfig();
  const plan3 = planUpgrade(instanceRoot, {targetCommit: 'ccc333333333'});
  recordUpgrade(instanceRoot, {
    notified_commit: 'ccc333333333',
    notified_event_key: plan3.inbox_handoff.event_key,
    notified_applicable_ids: plan3.applicable_ids,
    notified_menu: plan3.inbox_handoff.menu
  });
  recordUpgrade(instanceRoot, {
    source_message_id: 'h-opt1',
    verbatim_text: '1',
    native_proof: writeProof('h-opt1', '1'),
    applied: [
      {id: '2026-12-08-harness-eval-cli'},
      {id: '2026-12-08-maintenance-long-blocked-task-audit', chosen_option: '1'}
    ]
  });
  const rEnabled = await runBlockedCli();
  assert.equal(rEnabled.enabled, true);
  assert.equal(rEnabled.blocked_count, 1);
  assert.equal(rEnabled.should_notify, true);
  assert.ok(rEnabled.inbox_handoff);
  assert.equal(JSON.parse(readFileSync(join(instanceRoot, 't3-workflow.json'), 'utf8')).features.blocked_task_audit.idle_hours, 24);
});

test('gate 2 regressions: batch defer safety, required state-file, single-use evidence, canonical PR owner, links, cursors, vote match, MCP schedules, and 27+ slots', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-blocked-g2-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  // 1. Batch defer ("2") on two failed owners MUST NEVER emit close_or_cancel!
  const twoFailed = [
    {threadId: 't-f1', title: 'Fail 1', status: 'failed', latestRunId: 'r1', pendingBackgroundTasks: [], updatedAt: ts(10)},
    {threadId: 't-f2', title: 'Fail 2', status: 'failed', latestRunId: 'r2', pendingBackgroundTasks: [], updatedAt: ts(10)}
  ];
  const bundlePath = join(dir, 'bundle.json');
  const rTwo = evaluateBlockedCandidates(twoFailed, {inbox: {}, workflowConfig: wfCfg(), now: ts(12), bundleRef: bundlePath});
  const bundle = rTwo.inbox_handoff;
  assert.match(bundle.text, /member_id=/);
  assert.match(bundle.text, /bundle_ref=/);
  const deferRes = routeBlockedBundleReply(bundle, '2', {}, {now: ts(12)});
  assert.deepEqual(deferRes.dispatches, []);
  assert.equal(deferRes.bundle_resolved, true);
  assert.ok(Object.values(deferRes.state.dispatched_members).every(v => v.action === 'defer'));

  // 2. CLI route-blocked-reply requires --state-file!
  writeFileSync(bundlePath, JSON.stringify(bundle));
  await assert.rejects(() => t3Main(['route-blocked-reply', '--bundle', bundlePath, '--reply', 'A1']), /--state-file/);

  // 3. Replaying confirmed_not_delivered with the same evidenceRef MUST throw!
  const p1 = routeBlockedBundleReply(bundle, 'A1', {}, {now: ts(12)});
  const midA = bundle.routing_targets[0].member_id;
  const nd1 = reconcileBlockedBundleDispatch(bundle, midA, 'confirmed_not_delivered', p1.state, {evidenceRef: '/tmp/rb1.json', now: ts(12)});
  assert.equal(nd1.retry_dispatch.attempt, 2);
  assert.throws(
    () => reconcileBlockedBundleDispatch(bundle, midA, 'confirmed_not_delivered', nd1.state, {evidenceRef: '/tmp/rb1.json', now: ts(12)}),
    /already consumed/
  );

  // 4. Orphan ownership confirmation routes to real configured hub_thread_id ("t-hub"), not literal "hub"!
  const orphanPage = {
    total: 1,
    includeSettled: true,
    nextCursor: null,
    threads: [{threadId: 't-done', title: 'Done', status: 'completed', settled: true, pendingBackgroundTasks: [], linkedPullRequest: null}]
  };
  const rOrph = evaluateBlockedCandidates(orphanPage, {
    inbox: {},
    workflowConfig: wfCfg(),
    prs: [{url: 'https://github.com/acme/repo/pull/77', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}],
    now: ts(60)
  });
  const oRoute = routeBlockedBundleReply(rOrph.inbox_handoff, '1', {}, {now: ts(60)});
  assert.equal(oRoute.dispatches[0].target_thread_id, 't-hub');

  // 5. Same authored PR linked to two threads produces ONE slot routed to canonical creator owner!
  const dupThreads = [
    {threadId: 't-watcher', title: 'Watcher', status: 'waiting', createdAt: ts(1), pendingBackgroundTasks: [],
      pullRequests: [{url: 'https://github.com/acme/repo/pull/88', state: 'OPEN', source: 'manual', watching: true}]},
    {threadId: 't-creator', title: 'Creator', status: 'waiting', createdAt: ts(2), pendingBackgroundTasks: [],
      pullRequests: [{url: 'https://github.com/acme/repo/pull/88', state: 'OPEN', source: 'created', watching: true}]}
  ];
  const rDup = evaluateBlockedCandidates(dupThreads, {
    inbox: {},
    workflowConfig: wfCfg(),
    prs: [{url: 'https://github.com/acme/repo/pull/88', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}],
    now: ts(60)
  });
  assert.equal(rDup.blocked_count, 1);
  assert.equal(rDup.blocked_candidates[0].business_owner_thread_id, 't-creator');

  // 6. Open PR A stored in inbox `links` array must NOT hide sibling PR B on same owner!
  const sibThreads = [{threadId: 't-sib', title: 'Two PRs', status: 'waiting', pendingBackgroundTasks: [], pullRequests: [
    {url: 'https://github.com/acme/repo/pull/101', state: 'OPEN'},
    {url: 'https://github.com/acme/repo/pull/102', state: 'OPEN'}
  ]}];
  const sibPrs = [
    {url: 'https://github.com/acme/repo/pull/101', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)},
    {url: 'https://github.com/acme/repo/pull/102', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'UNSTABLE', updatedAt: ts(0)}
  ];
  const inboxLinks = {open_decisions: [{event_key: 'ev-101', owner_thread_id: 't-sib', links: ['https://github.com/acme/repo/pull/101']}]};
  const rSib = evaluateBlockedCandidates(sibThreads, {inbox: inboxLinks, workflowConfig: wfCfg(), prs: sibPrs, now: ts(60)});
  assert.deepEqual(rSib.blocked_candidates.map(c => c.pr_key), ['acme/repo#102']);

  // 7. Orphan coverage: singular linkedPullRequest, numeric nextCursor=1, and includeSettled=false vs threadsScope="all"!
  const settledSingular = {
    total: 1,
    includeSettled: true,
    nextCursor: null,
    threads: [{threadId: 't-s1', title: 'Settled', status: 'completed', settled: true, pendingBackgroundTasks: [],
      linkedPullRequest: {url: 'https://github.com/acme/repo/pull/303', state: 'OPEN'}}]
  };
  assert.equal(
    evaluateBlockedCandidates(settledSingular, {
      inbox: {},
      workflowConfig: wfCfg(),
      prs: [{url: 'https://github.com/acme/repo/pull/303', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}],
      now: ts(60)
    }).blocked_count,
    0
  );
  const rNumCursor = evaluateBlockedCandidates(
    {total: 1, includeSettled: true, nextCursor: 1, threads: settledSingular.threads},
    {inbox: {}, workflowConfig: wfCfg(), prs: [{url: 'https://github.com/acme/repo/pull/404', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}], now: ts(60)}
  );
  assert.equal(rNumCursor.coverage.pagination_complete, false);
  assert.equal(rNumCursor.coverage.orphan_pr_check_allowed, false);

  const rConflict = evaluateBlockedCandidates(
    {total: 1, includeSettled: false, nextCursor: null, threads: settledSingular.threads},
    {inbox: {}, workflowConfig: wfCfg(), threadsScope: 'all', prs: [{url: 'https://github.com/acme/repo/pull/404', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}], now: ts(60)}
  );
  assert.equal(rConflict.coverage.orphan_pr_check_allowed, false);

  // 8. Vote wake #555 must NOT match #55, and wakeArmed=true with empty schedules must NOT bypass!
  const vThread = [{threadId: 't-v55', title: 'Vote 55', status: 'waiting', pendingBackgroundTasks: [],
    pullRequests: [{url: 'https://github.com/acme/repo/pull/55', state: 'OPEN'}]}];
  const vPr = {url: 'https://github.com/acme/repo/pull/55', state: 'OPEN', author: 'SampleAuthor',
    labels: ['format-change'], voteStatus: 'pending', voteDeadline: ts(72), wakeArmed: true, updatedAt: ts(0)};
  const sched555 = {tasks: [{scheduledTaskId: 's555', enabled: true, boundThreadId: 't-v55', title: 'Vote acme/repo#555', schedule: {type: 'once', runAt: ts(72)}}]};
  const rV55 = evaluateBlockedCandidates(vThread, {inbox: {}, workflowConfig: wfCfg(), prs: [vPr], schedules: sched555, now: ts(49)});
  assert.ok(rV55.blocked_candidates[0].blocker_codes.includes('pr_vote_missing_deadline_wake'));

  // 9. Healthy idle thread with completed latestRunStatus + unattributed failure, and MCP structuredContent schedules!
  const healthyThreads = [
    {threadId: 't-ok-fail', title: 'Completed latest run', status: 'idle', latestRunStatus: 'completed',
      latestRunId: 'run-5', latestTerminalStatus: 'failed', pendingBackgroundTasks: [], updatedAt: ts(29)},
    {threadId: 't-mcp-sched', title: 'Scheduled via MCP', status: 'idle', pendingBackgroundTasks: [], updatedAt: ts(0)}
  ];
  const mcpSched = {structuredContent: {tasks: [{scheduledTaskId: 'sm1', enabled: true, boundThreadId: 't-mcp-sched', schedule: {type: 'once', runAt: ts(40)}}]}};
  assert.equal(evaluateBlockedCandidates(healthyThreads, {inbox: {}, workflowConfig: wfCfg(), schedules: mcpSched, now: ts(30)}).blocked_count, 0);

  // 10. Large bundle (27 items) uses slot AA and parses AA1 cleanly!
  const manyThreads = Array.from({length: 27}, (_, i) => ({
    threadId: `t-m-${String(i).padStart(2, '0')}`,
    title: `Fail ${i}`,
    status: 'failed',
    latestRunId: `r-${i}`,
    pendingBackgroundTasks: [],
    updatedAt: ts(10)
  }));
  const rMany = evaluateBlockedCandidates(manyThreads, {inbox: {}, workflowConfig: wfCfg(), now: ts(12)});
  assert.equal(rMany.inbox_handoff.routing_targets[26].slot, 'AA');
  const aaRoute = routeBlockedBundleReply(rMany.inbox_handoff, 'AA1', {}, {now: ts(12)});
  assert.equal(aaRoute.dispatches[0].target_thread_id, 't-m-26');
});

test('gate 2 r2 regressions: immutable bundle-out, event-scoped defer, positive delivery proof, creator preservation, repo boundary, policy-blocked schedule, stale lock recovery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-blocked-g2r2-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  // 1. Immutable --bundle-out refuses overwriting a different event_key + expectedEventKey verification!
  const t1Path = join(dir, 't1.json');
  const t2Path = join(dir, 't2.json');
  const inboxPath = join(dir, 'inbox.json');
  const wfPath = join(dir, 'wf.json');
  const bundlePath = join(dir, 'bundle.json');
  writeFileSync(inboxPath, '{}\n');
  writeFileSync(wfPath, JSON.stringify(wfCfg()));
  writeFileSync(t1Path, JSON.stringify([{threadId: 't-1', title: 'Fail 1', status: 'failed', latestRunId: 'r1', pendingBackgroundTasks: [], updatedAt: ts(10)}]));
  writeFileSync(t2Path, JSON.stringify([{threadId: 't-2', title: 'Fail 2', status: 'failed', latestRunId: 'r2', pendingBackgroundTasks: [], updatedAt: ts(10)}]));

  let out1;
  await t3Main(['blocked-candidates', '--threads', t1Path, '--inbox', inboxPath, '--workflow-config', wfPath, '--now', ts(12), '--period-key', '2026-03-01', '--bundle-out', bundlePath], {output: v => { out1 = v; }});
  await assert.rejects(
    () => t3Main(['blocked-candidates', '--threads', t2Path, '--inbox', inboxPath, '--workflow-config', wfPath, '--now', ts(12), '--period-key', '2026-03-01', '--bundle-out', bundlePath], {output: () => {}}),
    /Refusing to overwrite immutable bundle/
  );
  assert.throws(
    () => routeBlockedBundleReply(out1.inbox_handoff, '1', {}, {now: ts(12), expectedEventKey: 'wrong-ek'}),
    /event_key mismatch/
  );

  // 2. Stale lockfile from a dead PID is reclaimed immediately without 5s timeout!
  const statePath = join(dir, 'route-state.json');
  const staleLock = join(dir, '.route-state.json.lock');
  writeFileSync(staleLock, JSON.stringify({pid: 99999999, acquired_at: Date.now() - 10000}));
  const t0 = Date.now();
  let routed;
  await t3Main(['route-blocked-reply', '--bundle', bundlePath, '--reply', '1', '--state-file', statePath, '--expected-event-key', out1.inbox_handoff.event_key, '--now', ts(12)], {output: v => { routed = v; }});
  assert.equal(routed.dispatches.length, 1);
  assert.ok(Date.now() - t0 < 2000, 'stale lock must be recovered immediately');

  // 3. Defer in Period 1 MUST NOT suppress wake_owner in Period 2 using the same state file!
  const rowInc = [{threadId: 't-inc', title: 'Inc', status: 'failed', latestRunId: 'r-inc', pendingBackgroundTasks: [], updatedAt: ts(10)}];
  const bP1 = evaluateBlockedCandidates(rowInc, {inbox: {}, workflowConfig: wfCfg(), now: ts(12), periodKey: '2026-03-01'}).inbox_handoff;
  const bP2 = evaluateBlockedCandidates(rowInc, {inbox: {}, workflowConfig: wfCfg(), now: ts(36), periodKey: '2026-03-02'}).inbox_handoff;
  const stDefer = routeBlockedBundleReply(bP1, '3', {}, {now: ts(12)});
  assert.equal(stDefer.bundle_resolved, true);
  const stWake = routeBlockedBundleReply(bP2, '1', stDefer.state, {now: ts(36)});
  assert.equal(stWake.dispatches.length, 1);
  assert.equal(stWake.dispatches[0].action, 'wake_owner');

  // 4. Consumed absence readback MUST NOT be accepted as sole evidence for confirmed_delivered!
  const mid = bP2.routing_targets[0].member_id;
  const nd = reconcileBlockedBundleDispatch(bP2, mid, 'confirmed_not_delivered', stWake.state, {evidenceRef: '/tmp/absent.json', now: ts(36)});
  assert.throws(
    () => reconcileBlockedBundleDispatch(bP2, mid, 'confirmed_delivered', nd.state, {evidenceRef: '/tmp/absent.json', now: ts(36)}),
    /already consumed as a not-delivered/
  );

  // 5. Settled creator keeps ownership (watcher does NOT steal PR) & idle watcher on healthy PR is NOT falsely idle!
  const scRows = [
    {threadId: 't-cr', title: 'Creator', status: 'completed', settled: true, pendingBackgroundTasks: [],
      pullRequests: [{url: 'https://github.com/acme/repo/pull/601', state: 'OPEN', source: 'created'}]},
    {threadId: 't-wa', title: 'Watcher', status: 'waiting', pendingBackgroundTasks: [],
      pullRequests: [{url: 'https://github.com/acme/repo/pull/601', state: 'OPEN', source: 'manual', watching: true}]}
  ];
  assert.equal(
    evaluateBlockedCandidates(scRows, {
      inbox: {}, workflowConfig: wfCfg(),
      prs: [{url: 'https://github.com/acme/repo/pull/601', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}],
      now: ts(60)
    }).blocked_count,
    0
  );
  const hwRows = [
    {threadId: 't-cr2', title: 'Creator', status: 'waiting', pendingBackgroundTasks: [],
      pullRequests: [{url: 'https://github.com/acme/repo/pull/602', state: 'OPEN', source: 'created', watching: true}]},
    {threadId: 't-wa2', title: 'Watcher', status: 'idle', pendingBackgroundTasks: [], updatedAt: ts(0),
      pullRequests: [{url: 'https://github.com/acme/repo/pull/602', state: 'OPEN', source: 'manual', watching: true}]}
  ];
  assert.equal(
    evaluateBlockedCandidates(hwRows, {
      inbox: {}, workflowConfig: wfCfg(),
      prs: [{url: 'https://github.com/acme/repo/pull/602', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'BLOCKED', updatedAt: ts(25)}],
      now: ts(30)
    }).blocked_count,
    0
  );

  // 6. Exact repo boundary (acme/repo-tools#55 != acme/repo#55) AND blockedByPolicy schedule rejected!
  const vt = [{threadId: 't-vr', title: 'Vote', status: 'waiting', pendingBackgroundTasks: [],
    pullRequests: [{url: 'https://github.com/acme/repo/pull/55', state: 'OPEN'}]}];
  const vp = {url: 'https://github.com/acme/repo/pull/55', state: 'OPEN', author: 'SampleAuthor',
    labels: ['format-change'], voteStatus: 'pending', voteDeadline: ts(72), updatedAt: ts(0)};
  const badScheds = {tasks: [
    {scheduledTaskId: 's1', enabled: true, boundThreadId: 't-vr', title: 'Vote acme/repo-tools#55', schedule: {type: 'once', runAt: ts(72)}},
    {scheduledTaskId: 's2', enabled: true, blockedByPolicy: true, boundThreadId: 't-vr', title: 'Vote acme/repo#55', schedule: {type: 'once', runAt: ts(72)}}
  ]};
  const rVr = evaluateBlockedCandidates(vt, {inbox: {}, workflowConfig: wfCfg(), prs: [vp], schedules: badScheds, now: ts(49)});
  assert.ok(rVr.blocked_candidates[0].blocker_codes.includes('pr_vote_missing_deadline_wake'));

  // 7. Conflicting snapshot scope (scope="all" + includeSettled=false) disables orphan pass,
  //    and idle thread with latestRunId + latestRunStatus="failed" (no latestTerminalRunId) triggers Rule (a)!
  const confSnap = {scope: 'all', includeSettled: false, total: 1, nextCursor: null, threads: [
    {threadId: 't-lr-fail', title: 'Current run failed', status: 'idle', latestRunId: 'run-7', latestRunStatus: 'failed', pendingBackgroundTasks: [], updatedAt: ts(29)}
  ]};
  const rCf = evaluateBlockedCandidates(confSnap, {
    inbox: {}, workflowConfig: wfCfg(),
    prs: [{url: 'https://github.com/acme/repo/pull/999', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)}],
    now: ts(30)
  });
  assert.equal(rCf.coverage.orphan_pr_check_allowed, false);
  assert.deepEqual(rCf.blocked_candidates.map(c => c.business_owner_thread_id), ['t-lr-fail']);
  assert.deepEqual(rCf.blocked_candidates[0].blocker_codes, ['thread_failed_or_interrupted']);
});

test('gate 2 r3 regressions: orphan-to-owner distinct event_key, cross-period receipt isolation, complete PR wake match, completed schedule exclusion, and concurrent crash-safe SQLite lock', async t => {
  const {spawn} = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'wf-blocked-g2r3-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  // 1. Orphan PR vs later owner-bound PR produce distinct event_key & routing_targets!
  const prItem = {url: 'https://github.com/acme/repo/pull/808', state: 'OPEN', author: 'SampleAuthor', mergeStateStatus: 'DIRTY', updatedAt: ts(0)};
  const orphanSnap = {scope: 'all', total: 1, nextCursor: null, threads: [
    {threadId: 't-done', title: 'Done', status: 'completed', settled: true, pendingBackgroundTasks: []}
  ]};
  const ownedSnap = {scope: 'all', total: 1, nextCursor: null, threads: [
    {threadId: 't-own', title: 'Owner', status: 'waiting', pendingBackgroundTasks: [],
      pullRequests: [{url: 'https://github.com/acme/repo/pull/808', state: 'OPEN', source: 'created'}]}
  ]};
  const bOrph = evaluateBlockedCandidates(orphanSnap, {inbox: {}, workflowConfig: wfCfg(), prs: [prItem], now: ts(60), periodKey: '2026-03-01'}).inbox_handoff;
  const bOwn = evaluateBlockedCandidates(ownedSnap, {inbox: {}, workflowConfig: wfCfg(), prs: [prItem], now: ts(60), periodKey: '2026-03-01'}).inbox_handoff;
  assert.notEqual(bOrph.event_key, bOwn.event_key);
  assert.notEqual(bOrph.routing_targets[0].member_id, bOwn.routing_targets[0].member_id);

  // 2. Replaying Period-1 bundle & receipt MUST NOT clear Period-2 pending dispatch!
  const rowInc = [{threadId: 't-inc2', title: 'Inc2', status: 'failed', latestRunId: 'r-inc2', pendingBackgroundTasks: [], updatedAt: ts(10)}];
  const b1 = evaluateBlockedCandidates(rowInc, {inbox: {}, workflowConfig: wfCfg(), now: ts(12), periodKey: '2026-03-01'}).inbox_handoff;
  const b2 = evaluateBlockedCandidates(rowInc, {inbox: {}, workflowConfig: wfCfg(), now: ts(36), periodKey: '2026-03-02'}).inbox_handoff;
  const mid = b1.routing_targets[0].member_id;
  const r1 = routeBlockedBundleReply(b1, '1', {}, {now: ts(12)});
  const c1 = reconcileBlockedBundleDispatch(b1, mid, 'confirmed_delivered', r1.state, {messageId: 'msg-p1', now: ts(12)});
  const r2 = routeBlockedBundleReply(b2, '1', c1.state, {now: ts(36)});
  assert.ok(mid in r2.state.pending_dispatches);
  const replayC1 = reconcileBlockedBundleDispatch(b1, mid, 'confirmed_delivered', r2.state, {messageId: 'msg-p1', now: ts(36)});
  assert.equal(replayC1.already_dispatched, true);
  assert.ok(mid in replayC1.state.pending_dispatches);
  assert.equal(replayC1.state.pending_dispatches[mid].event_key, b2.event_key);

  // 3. Cross-PR split match ("Vote acme/repo#12 and other/repo#55") AND completed schedule MUST NOT suppress vote alert!
  const vt = [{threadId: 't-v55', title: 'Vote 55', status: 'waiting', pendingBackgroundTasks: [],
    pullRequests: [{url: 'https://github.com/acme/repo/pull/55', state: 'OPEN'}]}];
  const vp = {url: 'https://github.com/acme/repo/pull/55', state: 'OPEN', author: 'SampleAuthor',
    labels: ['format-change'], voteStatus: 'pending', voteDeadline: ts(72), updatedAt: ts(0)};
  const badScheds = {tasks: [
    {scheduledTaskId: 's1', enabled: true, boundThreadId: 't-v55', title: 'Vote acme/repo#12 and other/repo#55', schedule: {type: 'once', runAt: ts(72)}},
    {scheduledTaskId: 's2', enabled: true, status: 'completed', boundThreadId: 't-v55', title: 'Vote acme/repo#55', schedule: {type: 'once', runAt: ts(72)}}
  ]};
  const rV = evaluateBlockedCandidates(vt, {inbox: {}, workflowConfig: wfCfg(), prs: [vp], schedules: badScheds, now: ts(49)});
  assert.ok(rV.blocked_candidates[0].blocker_codes.includes('pr_vote_missing_deadline_wake'));

  // 4. Concurrent CLI processes + SIGKILL crash recovery preserve strict mutual exclusion (exactly 1 dispatch out of 6)!
  const bundleFile = join(dir, 'conc-bundle.json');
  const stateFile = join(dir, 'conc-state.json');
  writeFileSync(bundleFile, JSON.stringify(b1));
  // First simulate a process killed abruptly while holding the lock!
  const holder = spawn(process.execPath, [
    '--input-type=module', '-e',
    `import {withFileLock} from './guards/blocked-tasks.mjs'; withFileLock(${JSON.stringify(stateFile)}, () => { console.log('LOCKED'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000); });`
  ], {cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe']});
  await new Promise((resolveP, rejectP) => {
    holder.stdout.on('data', d => { if (String(d).includes('LOCKED')) resolveP(); });
    holder.on('exit', code => rejectP(new Error(`holder exited early: ${code}`)));
  });
  holder.kill('SIGKILL');
  await new Promise(resolveP => holder.on('exit', resolveP));

  // Now launch 6 concurrent route-blocked-reply processes right after SIGKILL!
  const cliPath = join(process.cwd(), 'workflow.mjs');
  const runRouter = () => new Promise((resolveP, rejectP) => {
    const child = spawn(process.execPath, [cliPath, 't3', 'route-blocked-reply', '--bundle', bundleFile, '--reply', '1', '--state-file', stateFile, '--now', ts(12)], {stdio: 'pipe'});
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('exit', code => code === 0 ? resolveP(JSON.parse(out)) : rejectP(new Error(`exit ${code}: ${err}`)));
  });
  const results = await Promise.all(Array.from({length: 6}, () => runRouter()));
  const dispatchedCount = results.filter(r => r.dispatches.length === 1).length;
  const pendingCount = results.filter(r => r.pending_reconciliation.length === 1).length;
  assert.equal(dispatchedCount, 1);
  assert.equal(pendingCount, 5);

  // 5. Wrong/malformed bundle (e.g. observations JSON) or missing member MUST be rejected by reconcile without clearing pending!
  assert.throws(
    () => reconcileBlockedBundleDispatch({observations: {}}, mid, 'confirmed_delivered', r2.state, {messageId: 'msg-bad', now: ts(36)}),
    /routing_targets/
  );
  assert.throws(
    () => reconcileBlockedBundleDispatch({event_key: b2.event_key, routing_targets: [{member_id: 'other-mid'}]}, mid, 'confirmed_delivered', r2.state, {messageId: 'msg-bad', now: ts(36)}),
    /does not belong to bundle/
  );
  // Trailing space or array event_key MUST be rejected without clearing pending!
  assert.throws(
    () => reconcileBlockedBundleDispatch({...b2, event_key: `${b2.event_key} `}, mid, 'confirmed_delivered', r2.state, {messageId: 'msg-bad', now: ts(36)}),
    /no surrounding whitespace/
  );
  assert.throws(
    () => reconcileBlockedBundleDispatch({...b2, event_key: [b2.event_key]}, mid, 'confirmed_delivered', r2.state, {messageId: 'msg-bad', now: ts(36)}),
    /non-empty string/
  );
  assert.ok(mid in r2.state.pending_dispatches);

  // 6. blocked-candidates --state-file acquires shared .<name>.lock.sqlite!
  const {existsSync} = await import('node:fs');
  const obsThreads = join(dir, 'obs-t.json');
  const obsInbox = join(dir, 'obs-i.json');
  const obsWf = join(dir, 'obs-w.json');
  const obsState = join(dir, 'obs.json');
  writeFileSync(obsThreads, '[]\n');
  writeFileSync(obsInbox, '{}\n');
  writeFileSync(obsWf, JSON.stringify(wfCfg()));
  await t3Main(['blocked-candidates', '--threads', obsThreads, '--inbox', obsInbox, '--workflow-config', obsWf, '--state-file', obsState, '--now', ts(12)], {output: () => {}});
  assert.equal(existsSync(join(dir, '.obs.json.lock.sqlite')), true);
});
