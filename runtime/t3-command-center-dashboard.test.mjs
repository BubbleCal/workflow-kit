import test from 'node:test';
import assert from 'node:assert/strict';
import {ossQueue, ossRepository, noteIsQuestion, nudgeErrorStatus, nudgeSkipReason, mobileColumns, projectSnapshot, queueScope, queueTotal} from '../command-center/public/dashboard.js';
import {computeWaitingSummary} from '../command-center/waiting-monitor.mjs';

test('portfolio counts distinguish known zero from unavailable snapshots per source', () => {
  const synced_at = '2026-01-01T00:00:00Z';
  const project = {id: 'one', pending_count: 0, synced_at};
  const summary = {by_project: {
    one: {synced_at, stuck_count: 0, attention_count: 4},
    two: {synced_at, stuck_count: 3, attention_count: 9, sync_error: 'unavailable'},
    three: {synced_at: null, stuck_count: 0, attention_count: 0}
  }};
  const items = [
    projectSnapshot(project, summary),
    projectSnapshot({...project, id: 'two', pending_count: 5}, summary),
    projectSnapshot({...project, id: 'three', sync_error: 'unavailable'}, summary),
    projectSnapshot({id: 'four', pending_count: 7}, summary)
  ];
  assert.deepEqual(queueTotal(items, 'pending'), {count: 5, covered: 2});
  assert.deepEqual(queueTotal(items, 'attention'), {count: 4, covered: 1});
  assert.deepEqual(queueTotal(items, 'stuck'), {count: 0, covered: 1});
  assert.deepEqual(queueTotal(items.slice(1), 'stuck'), {count: null, covered: 0});
});

test('portfolio drilldowns match the waiting monitor for overlapping review and work queues', () => {
  const items = [
    {category: 'stuck_dead_wait', is_readonly_review: true},
    {category: 'stuck_dead_wait'},
    {category: 'waiting_user'},
    {category: 'waiting_external'},
    {category: 'healthy_async'}
  ];
  const summary = computeWaitingSummary(items);
  for (const kind of ['stuck', 'attention']) {
    const scope = queueScope(kind);
    assert.equal(scope.activeTab, 'waiting');
    const rows = items.filter(it => !scope.waitingHideReadonly || !it.is_readonly_review)
      .filter(it => scope.waitingFilter === 'attention' ? it.category !== 'healthy_async' : it.category === scope.waitingFilter);
    assert.equal(rows.length, summary[kind + '_count']);
  }
  assert.deepEqual(queueScope('pending'), {activeTab: 'decisions', decisionFilter: 'all'});
});

test('compact rows retain ticket titles and states, and label numeric rollups', () => {
  const columns = keys => mobileColumns(keys.map(key => ({key})));
  assert.deepEqual(columns(['ticket', 'title', 'state', 'owner']), ['identifier', 'row-headline', 'row-status', 'row-field']);
  assert.deepEqual(columns(['project', 'active', 'done']), ['identifier', 'row-stat', 'row-stat']);
});

test('bulk wake eligibility excludes protected, stale and already handled rows', () => {
  const item = {category: 'stuck_dead_wait', updated_at: '2026-01-01T00:00:00Z'};
  const scan = {synced_at: 1};
  assert.equal(nudgeSkipReason(item, scan, false), '');
  for (const patch of [
    {category: 'paused_hold'}, {snoozed: true}, {updated_at: null}, {direct_send_blocked: true},
    {wake_sources: [{kind: 'waiting_input'}]}, {latest_action: {status: 'unknown'}},
    {latest_action: {status: 'completed', updated_at: Date.parse(item.updated_at)}}
  ]) assert.ok(nudgeSkipReason({...item, ...patch}, scan, false));
  assert.ok(nudgeSkipReason(item, scan, true));
  assert.ok(nudgeSkipReason(item, {...scan, sync_error: 'unavailable'}, false));
});

test('a timeout receipt requires verification even when the error code is numeric', () => {
  assert.equal(nudgeErrorStatus({status: 502, message: '23', data: {status: 'unknown', error: 23}}), 'check');
  assert.equal(nudgeErrorStatus({status: 409, message: 'action_outcome_unknown_ack_required'}), 'check');
  assert.equal(nudgeErrorStatus(new Error('network unavailable')), 'check');
  assert.equal(nudgeErrorStatus({status: 409, message: 'stuck_evidence_changed'}), 'skipped');
  assert.equal(nudgeErrorStatus({status: 502, message: 'live_thread_read_failed'}), 'failed');
});

test('note questions are explicit or detected, and plain instructions remain available', () => {
  for (const note of ['为什么现在就做', '如果选 1 会影响谁？', '能不能说清楚', 'Where is the benchmark', 'Is it required?', '解释一下']) {
    assert.equal(noteIsQuestion(note), true, note);
    assert.equal(noteIsQuestion(note, 'instruction'), false);
  }
  assert.equal(noteIsQuestion('再举个例子', 'question'), true);
  for (const note of ['', '只在测试环境执行', 'A1+B2', 'Use https://example.test/view?q=data', '先复现这个问题，不要提交']) {
    assert.equal(noteIsQuestion(note), false, note);
  }
});

test('OSS decisions identify the primary repository even for fork-only and linkless cards',()=>{
  const links = (...paths) => paths.map(path=>({url:'https://github.com/'+path}));
  assert.equal(ossRepository({task_id:'apache/arrow-rs#12857',title:'Arrow #12857',links:links('apache/datafusion/pull/1')}),'arrow-rs');
  assert.equal(ossRepository({task_id:'APACHE/datafusion:scan',links:[]}),'DataFusion');
  assert.equal(ossRepository({title:'OpenDAL · review',links:links('apache/arrow-rs/issues/1')}),'OpenDAL');
  assert.equal(ossRepository({links:links('BubbleCal/arrow-rs/tree/fix','apache/arrow-rs/issues/1')}),'arrow-rs');
  assert.equal(ossRepository({links:links('BubbleCal/workflow-kit/compare/a...b')}),'workflow-kit');
  assert.equal(ossRepository({title:'Unrelated DataFusion detail',links:links('apache/datafusion-python/pull/1')}),'apache/datafusion-python');
  assert.equal(ossRepository({event_key:'oss-discovery:opendal-9853',links:[]}),'OpenDAL');
  assert.equal(ossRepository({title:'DataFusionX',links:links('apache/arrow-rs/pull/1','apache/opendal/issues/2')}),'未归类');
  assert.equal(ossRepository({links:[{url:'https://github.com.invalid/apache/opendal'}]}),'未归类');
});

test('OSS counts and submission scope follow search and status without falling back to all on a missing repo',()=>{
  const rows=[{title:'OpenDAL #4'},{title:'DataFusion #1'},{title:'OpenDAL #6',read_only:true},
    {title:'OpenDAL #8',submission:{status:'dispatched'}},{title:'OpenDAL #9',submission:{status:'conflict'}}];
  const active=ossQueue(rows,'OpenDAL','submittable',()=>true);
  assert.deepEqual(active.visible,[rows[0],rows[4]]);
  assert.equal(active.total,3);
  assert.equal(active.counts.get('OpenDAL'),2);
  assert.equal(active.counts.get('DataFusion'),1);
  assert.equal(active.scoped.length,4);
  assert.deepEqual(ossQueue(rows,'OpenDAL','in_flight',()=>true).visible,[rows[3]]);
  assert.deepEqual(ossQueue(rows,'OpenDAL','read_only',()=>true).visible,[rows[2]]);
  assert.deepEqual(ossQueue(rows,'OpenDAL','all',c=>c.title.includes('#1')).visible,[]);
  const gone=ossQueue([rows[1]],'OpenDAL','all',()=>true);
  assert.equal(gone.counts.get('OpenDAL'),0);
  assert.deepEqual(gone.visible,[]);
  assert.deepEqual(ossQueue(rows,'','all',()=>true).visible,rows);
});
