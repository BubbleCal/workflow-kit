import test from 'node:test';
import assert from 'node:assert/strict';
import {mobileColumns, projectSnapshot, queueScope, queueTotal} from '../command-center/public/dashboard.js';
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
