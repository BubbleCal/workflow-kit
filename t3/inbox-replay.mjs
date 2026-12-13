import {hasZeroChoice} from '../guards/handoff-preflight.mjs';
import {isDeepStrictEqual} from 'node:util';

const record = v => !!v && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim().length > 0;
const drafts = ['draft', 'draft_reply', 'comment_draft', 'suggested_comment'];
const fields = [
  'task_id', 'kind', 'title', 'question', 'background', 'summary', 'why_now',
  'prod_impact', 'review_gate', 'recommendation', 'owner_recommendation',
  'findings', 'links', 'options', 'numbered_items', 'bundled_members', 'menu',
  ...drafts, 'audience', 'scope', 'action_deadline'
];
const versions = ['revision', 'revision_id', 'revision_ids', 'head_sha', 'source_head_sha', 'pr_head_at_intake', 'task_version'];
const same = (key, a, b) => key === 'revision_ids' && Array.isArray(a) && Array.isArray(b)
  ? isDeepStrictEqual([...a].sort(), [...b].sort()) : isDeepStrictEqual(a, b);

// This is a projection of one file read. No receipt, ledger or native action.
export function replayInbox(inbox) {
  const verify = reason => ({action: 'verify_presentation', reason});
  if (inbox.active_item === null) return {action: 'no_active_item'};
  const active = text(inbox.active_item) ? {event_key: inbox.active_item} : inbox.active_item;
  if (!record(active) || !text(active.event_key)) return verify('invalid active reference');
  const queues = [inbox.open_decisions, inbox.pending_completions];
  if (!queues.every(Array.isArray)) return verify('missing queue');
  const matches = queues.flat().filter(item => item?.event_key === active.event_key);
  if (matches.length !== 1) return verify('missing or duplicate active event');
  const item = matches[0];
  if (!text(item.owner_thread_id)) return verify('missing owner');
  for (const key of ['owner_thread_id', 'latest_revision_ids', ...versions, ...fields]) {
    if (key in active && key in item && !same(key, active[key], item[key])) return verify('conflicting ' + key);
  }
  for (const key of Object.keys(active).filter(k => k.startsWith('presented_'))) {
    if (key in item && !isDeepStrictEqual(active[key], item[key])) return verify('conflicting presentation');
  }
  const card = {...item, ...active};
  const snapshot = card.presented_snapshot;
  if (snapshot != null && !record(snapshot)) return verify('invalid snapshot');
  for (const key of ['event_key', 'owner_thread_id', ...versions]) {
    const frozen = snapshot?.['presented_' + key] ?? snapshot?.[key] ?? card['presented_' + key];
    if (frozen !== undefined && !same(key, frozen, card[key])) return verify('stale ' + key);
  }
  if (card.latest_revision_ids && !same('revision_ids', card.latest_revision_ids, card.revision_ids))
    return verify('pending revision');
  if (card.updated_at && card.presented_at &&
      Date.parse(card.updated_at) > Date.parse(card.presented_at)) return verify('updated after presentation');
  // One presentation owns all choices and their authorization context.
  // Never splice a raw or newly arrived draft into a frozen menu.
  const frozen = {};
  for (const key of fields) {
    const shown = 'presented_' + key;
    if (snapshot && shown in snapshot) frozen[key] = snapshot[shown];
    else if (snapshot && key in snapshot) frozen[key] = snapshot[key];
    else if (!snapshot && shown in card) frozen[key] = card[shown];
  }
  const view = {};
  const hasPresentation = snapshot || Object.keys(frozen).length > 0;
  if (hasPresentation) {
    if (!frozen.options) return verify('incomplete snapshot');
    if (drafts.some(k => card[k] != null) && !drafts.some(k => frozen[k]))
      return verify('missing presented draft');
    for (const key of ['audience', 'scope', 'numbered_items', 'bundled_members', 'menu']) {
      if (card[key] != null && frozen[key] == null) return verify('missing presented ' + key);
    }
  }
  for (const key of fields) {
    if (hasPresentation && drafts.includes(key) && !(key in frozen)) continue;
    const value = key in frozen ? frozen[key] : card[key];
    if (value != null) view[key] = value;
  }
  if (!(text(view.options) || (Array.isArray(view.options) && view.options.length)) || hasZeroChoice(view.options))
    return verify('missing or conflicting choices');
  return {action: 'replay', event_key: card.event_key, remaining: queues[0].length + queues[1].length, card: view};
}
