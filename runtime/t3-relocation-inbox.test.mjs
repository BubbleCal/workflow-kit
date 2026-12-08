import assert from 'node:assert/strict';
import test from 'node:test';
import { rebindInbox } from '../t3/relocation-inbox.mjs';

const target = { environmentId: 'dev', projectId: 'target' };
const native = threadId => ({ thread: { threadId, projectId: target.projectId,
  link: `[Owner](t3-thread://v2/dev/${threadId})`,
  runtimeMode: 'full-access', runCount: 0, itemCount: 0, archived: false } });
const binding = (sourceThreadId, targetThreadId) => ({ sourceThreadId, nativeReadback: native(targetThreadId) });
const pending = (event_key, owner_thread_id) => ({ event_key, owner_thread_id });
const source = () => ({
  inbox_thread_id: 'hub', inbox_link: 'source-hub',
  open_decisions: [pending('decision-1', 'owner1'), pending('decision-2', 'hub')],
  active_item: { ...pending('decision-1', 'owner1'), options: [{ id: '1', label: 'Keep scope' }] },
  pending_completions: [pending('completion-1', 'owner2')],
  recent_forwarded: [pending('old-answer', 'owner1')],
  recent_settled: [pending('old-completion', 'owner2')],
  recent_completions: [pending('old-zero-option', 'owner1')],
  resolved_items: [pending('old-resolution', 'hub')],
});
const setup = () => ({ sourceHub: 'hub', target,
  bindings: [binding('hub','new-hub'),binding('owner1','new-owner1'),binding('owner2','new-owner2')] });

test('relocation binds pending decisions and completions and preserves historical dedup keys', () => {
  const before = source(), draft = rebindInbox(before, setup());
  assert.equal(draft.inbox_thread_id, 'new-hub');
  assert.equal(draft.active_item.owner_thread_id, 'new-owner1');
  assert.deepEqual(draft.active_item.options, before.active_item.options);
  assert.deepEqual(draft.open_decisions.map(x => [x.event_key,x.owner_thread_id]),
    [['decision-1','new-owner1'],['decision-2','new-hub']]);
  assert.equal(draft.pending_completions[0].owner_thread_id,'new-owner2');
  for (const key of ['recent_forwarded','recent_settled','recent_completions','resolved_items']) {
    assert.deepEqual(draft[key],before[key]);
  }
  assert.deepEqual(before,source());
});

test('relocation rejects missing owners, duplicate target owners and stale active items', () => {
  const before = source(), options = setup();
  assert.throws(() => rebindInbox(before,{ ...options, bindings: options.bindings.slice(0,2) }), /Missing target owner/);
  assert.throws(() => rebindInbox(before,{ ...options, bindings: [...options.bindings.slice(0,2),binding('owner2','new-owner1')] }), /share a target owner/);
  assert.throws(() => rebindInbox({ ...before, active_item: pending('other','owner1') },options), /must match/);
  options.bindings[1].nativeReadback.thread.projectId = 'wrong';
  assert.throws(() => rebindInbox(before, options), /Wrong native target project/);
});

test('relocation rejects a destination with execution or with a source environment link', () => {
  const before = source(), options = setup(), owner = options.bindings[1].nativeReadback.thread;
  owner.runCount = 1;
  assert.throws(() => rebindInbox(before, options), /Only empty/);
  owner.runCount = 0;
  owner.link = '[Owner](t3-thread://v2/mac/new-owner1)';
  assert.throws(() => rebindInbox(before, options), /must match/);
});
