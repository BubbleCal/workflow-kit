import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {evaluateSweepCandidates} from '../guards/thread-sweep.mjs';
import {t3Main} from '../t3/cli.mjs';

function completeThread(id, title, extra = {}) {
  return {
    threadId: id,
    title,
    state: 'completed',
    openPullRequestCount: 0,
    pendingBackgroundTasks: [],
    pullRequests: [],
    ...extra
  };
}

test('evaluateSweepCandidates enforces all fail-closed exclusions and explicit hold precedence', () => {
  const inbox = {
    active_item: {owner_thread_id: 't-active-decision'},
    open_decisions: [{owner_thread_id: 't-open-decision'}],
    pending_completions: [{owner_thread_id: 't-pending-comp'}],
    recent_settled: [{owner_thread_id: 't-inbox-settled'}],
    recent_forwarded: [
      {owner_thread_id: 't-auto-archived', user_reply: 'auto-archived (done)', settled: true},
      {owner_thread_id: 't-unsettled-ro', user_reply: '1', settled: false},
      {
        event_key: 'SEC-001:completion:private-local',
        task_id: 'SEC-001',
        owner_thread_id: 't-private-renamed',
        confidential_no_standup: true,
        user_reply: 'auto-archived-private (owner_settleable: false, hold for coordinated disclosure)',
        settled: false
      }
    ]
  };
  const train = {
    registered_items: [
      {owner_thread_id: 't-train-done', status: 'completed'},
      {owner_thread_id: 't-train-active', status: 'waiting_downstream_pr'}
    ]
  };
  const workflowConfig = {
    roles: {main: {thread_id: 't-hub'}, maintenance: {thread_id: 't-maint'}},
    services: {release_train: {thread_id: 't-train-svc'}}
  };

  const sampleThreads = [
    completeThread('t-hub', 'Hub'),
    completeThread('t-train-svc', 'Release Train'),
    completeThread('t-pinned', 'Pinned thread', {pinned: true}),
    completeThread('t-working', 'Busy', {state: 'working'}),
    completeThread('t-idle-pmc', 'PMC review', {state: 'idle', openPullRequestCount: null, pendingBackgroundTasks: null, pullRequests: null}),
    completeThread('t-null-pr', 'PMC null PR', {openPullRequestCount: null, pullRequests: null}),
    completeThread('t-null-pr-state', 'PMC null PR state', {openPullRequestCount: null, pullRequests: [{state: null, watching: false}]}),
    completeThread('t-conflict-null-pr', 'Count 0 + null PR state', {openPullRequestCount: 0, pullRequests: [{state: null, watching: false}]}),
    completeThread('t-conflict-open-pr', 'Count 0 + OPEN PR', {openPullRequestCount: 0, pullRequests: [{state: 'OPEN', watching: false}]}),
    completeThread('t-null-bg', 'Null BG', {pendingBackgroundTasks: null}),
    completeThread('t-null-watch', 'Null watch', {pullRequests: null, watching: null}),
    completeThread('t-closed-pr-null-watch', 'Read-only review closed PR null watch', {pullRequests: [{state: 'CLOSED', watching: null}]}),
    completeThread('t-open-pr', 'Open PR', {openPullRequestCount: 1}),
    completeThread('t-bg', 'VM running', {pendingBackgroundTasks: ['vm-1']}),
    completeThread('t-watch', 'Watching PR', {pullRequests: [{state: 'MERGED', watching: true}]}),
    completeThread('t-watch-conflict', 'Read-only review watch conflict', {activeWatchCount: 0, pullRequests: [{state: 'MERGED', watching: true}]}),
    completeThread('t-active-decision', 'Waiting decision'),
    completeThread('t-unsettled-ro', 'Read-only review #99'),
    completeThread('t-confidential', 'Confidential security hold'),
    completeThread('t-private-renamed', 'Private fix thread'),
    completeThread('t-train-active', 'Waiting downstream adoption'),
    completeThread('t-already-settled', 'Done', {settled: true}),
    // Eligible auto-settle candidates:
    completeThread('t-train-done', 'Feature adopted'),
    completeThread('t-ro-review', 'Read-only review #42'),
    completeThread('t-inbox-settled', 'Resolved report'),
    completeThread('t-auto-archived', 'Merged PR auto archived'),
    // Ambiguous completed thread -> manual review:
    completeThread('t-ambiguous', 'Misc exploration')
  ];

  const res = evaluateSweepCandidates(sampleThreads, {inbox, workflowConfig, train});
  assert.deepEqual(
    new Set(res.settle_candidates.map(c => c.thread_id)),
    new Set(['t-train-done', 't-ro-review', 't-inbox-settled', 't-auto-archived'])
  );
  assert.deepEqual(res.manual_review_candidates.map(c => c.thread_id), ['t-ambiguous']);
  assert.equal(res.already_settled, 1);
  assert.equal(res.excluded_counts.standing_service, 2);
  assert.equal(res.excluded_counts.explicit_preserve_hold, 2);
  assert.equal(res.excluded_counts.in_inbox_active_or_open, 2);
  assert.equal(res.excluded_counts.not_completed, 2);
  assert.equal(res.excluded_counts.incomplete_pr_evidence, 3);
  assert.equal(res.excluded_counts.has_open_pr, 2);
  assert.equal(res.excluded_counts.has_active_pr_watch, 2);
  assert.equal(res.excluded_counts.incomplete_background_task_evidence, 1);
  assert.equal(res.excluded_counts.incomplete_watch_evidence, 2);
  assert.equal(res.excluded_counts.release_train_in_progress, 1);
});

test('t3 sweep-candidates CLI fails closed on missing/invalid sources, order-independent holds, and milestone completions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-sweep-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const threadsPath = join(dir, 'threads.json');
  const nullInbox = join(dir, 'null-inbox.json');
  const validObj = join(dir, 'valid.json');
  writeFileSync(threadsPath, JSON.stringify([completeThread('t-ro', 'Read-only review #1')]));
  writeFileSync(nullInbox, 'null\n');
  writeFileSync(validObj, '{}\n');

  await assert.rejects(
    t3Main(['sweep-candidates', '--threads', threadsPath, '--inbox', join(dir, 'missing.json'), '--workflow-config', validObj], {output: () => {}}),
    /Missing required inbox file/
  );
  await assert.rejects(
    t3Main(['sweep-candidates', '--threads', threadsPath, '--inbox', nullInbox, '--workflow-config', validObj], {output: () => {}}),
    /Invalid inbox JSON/
  );
  await assert.rejects(
    t3Main(['sweep-candidates', '--threads', threadsPath, '--inbox', validObj, '--workflow-config', validObj, '--train'], {output: () => {}}),
    /Option --train requires a value/
  );
  await assert.rejects(
    t3Main(['sweep-candidates', '--threads', threadsPath, '--inbox', validObj, '--workflow-config', validObj, '--preserve-pattern'], {output: () => {}}),
    /Option --preserve-pattern requires a value/
  );

  // Newer unsettled follow-up must protect the thread regardless of recent_forwarded array order.
  const oldSettled = {owner_thread_id: 't-ro', forwarded_at: '2026-01-10T00:00:00Z', user_reply: 'auto-settled', settled: true};
  const newUnsettled = {owner_thread_id: 't-ro', forwarded_at: '2026-01-11T00:00:00Z', user_reply: '1', settled: false};
  for (const order of [[oldSettled, newUnsettled], [newUnsettled, oldSettled]]) {
    const res = evaluateSweepCandidates([completeThread('t-ro', 'Read-only review #1')], {
      inbox: {recent_forwarded: order},
      workflowConfig: {}
    });
    assert.equal(res.settle_candidate_count, 0);
    assert.equal(res.excluded_counts.in_inbox_active_or_open, 1);
  }

  // recent_completions milestone_only: true / settled: false must protect the thread too.
  const milestoneRes = evaluateSweepCandidates([completeThread('t-ro', 'Read-only review #1')], {
    inbox: {
      recent_completions: [{owner_thread_id: 't-ro', milestone_only: true, settled: false, reported_at: '2026-01-12T00:00:00Z'}]
    },
    workflowConfig: {}
  });
  assert.equal(milestoneRes.settle_candidate_count, 0);
  assert.equal(milestoneRes.excluded_counts.in_inbox_active_or_open, 1);

  // Threads in configured features.side_chat_group ("<Project> Chats") are always excluded even when unpinned.
  const sideChatRes = evaluateSweepCandidates(
    [{...completeThread('t-chat', '自由对话'), pinned: false, group: {id: 'g-chats-1', name: 'Demo Chats'}}],
    {
      inbox: {},
      workflowConfig: {features: {side_chat_group: {id: 'g-chats-1', name: 'Demo Chats', pinned: true}}}
    }
  );
  assert.equal(sideChatRes.settle_candidate_count, 0);
  assert.equal(sideChatRes.excluded_counts.side_chat_group, 1);
});
