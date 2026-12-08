import assert from 'node:assert/strict';
import { matchesNativeThreadLink } from './relocation-provenance.mjs';

/** Build a target inbox draft from the source cutoff and actual native owner readbacks. */
export function rebindInbox(source, { sourceHub, target, bindings }) {
  assert.equal(source.inbox_thread_id, sourceHub, 'Unexpected source inbox identity');
  const bySource = new Map();
  const destinationIds = new Set();
  for (const { sourceThreadId, nativeReadback } of bindings) {
    assert(typeof sourceThreadId === 'string' && sourceThreadId.trim());
    assert(!bySource.has(sourceThreadId), 'Source owner appears twice');
    const thread = nativeReadback.thread;
    assert.equal(thread.projectId, target.projectId, 'Wrong native target project');
    assert.equal(thread.runtimeMode, 'full-access', 'Target owner requires full access');
    assert(thread.threadId && thread.threadId !== sourceThreadId && !thread.archived && !thread.activeRunId &&
      thread.runCount === 0 && thread.itemCount === 0,
    'Only empty, independently read native destination owners may be bound');
    assert(matchesNativeThreadLink(thread.link,target.environmentId,thread.threadId),
      'Target owner link must match the native target environment and thread');
    assert(!destinationIds.has(thread.threadId), 'Two source owners cannot share a target owner');
    bySource.set(sourceThreadId, thread);
    destinationIds.add(thread.threadId);
  }

  const hub = bySource.get(sourceHub);
  assert(hub, 'Missing native target inbox owner');
  const draft = structuredClone(source);
  const pending = [...draft.open_decisions, ...draft.pending_completions];
  const byKey = new Map();
  for (const item of pending) {
    assert(item.event_key && !byKey.has(item.event_key), 'Pending inbox event keys must be stable and unique');
    byKey.set(item.event_key, item.owner_thread_id);
  }
  if (draft.active_item) {
    assert.equal(byKey.get(draft.active_item.event_key), draft.active_item.owner_thread_id,
      'The active inbox event must match a current pending owner');
    pending.push(draft.active_item);
  }
  for (const item of pending) {
    const owner = bySource.get(item.owner_thread_id);
    assert(owner, `Missing target owner for pending event ${item.event_key}`);
    item.owner_thread_id = owner.threadId;
    item.owner_link = owner.link;
  }
  draft.inbox_thread_id = hub.threadId;
  draft.inbox_link = hub.link;
  return draft;
}
