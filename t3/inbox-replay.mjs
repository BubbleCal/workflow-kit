import {overlayDraftMatches} from './card-copy.mjs';
import {hasZeroChoice} from '../guards/handoff-preflight.mjs';
import {isDeepStrictEqual} from 'node:util';

const record = v => !!v && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim().length > 0;
const drafts = ['draft', 'draft_reply', 'comment_draft', 'suggested_comment'];
const fields = [
  'task_id', 'kind', 'badge', 'badge_tone', 'meta', 'title', 'tldr', 'question',
  'background', 'summary', 'why_now', 'prod_impact', 'review_gate',
  'recommendation', 'owner_recommendation', 'findings', 'sections',
  'charts', 'images', 'tables', 'links', 'options', 'numbered_items',
  'bundled_members', 'menu', ...drafts, 'audience', 'scope', 'action_deadline'
];
const versions = ['revision', 'revision_id', 'revision_ids', 'head_sha', 'source_head_sha', 'pr_head_at_intake', 'task_version'];
const same = (key, a, b) => key === 'revision_ids' && Array.isArray(a) && Array.isArray(b)
  ? isDeepStrictEqual([...a].sort(), [...b].sort()) : isDeepStrictEqual(a, b);

function replaySingle(activeRef, queues) {
  const verify = reason => ({ok: false, reason});
  const active = text(activeRef) ? {event_key: activeRef} : activeRef;
  if (!record(active) || !text(active.event_key)) return verify('invalid active reference');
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
    if (!overlayDraftMatches(card, frozen, drafts)) return verify('web draft missing or changed');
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
  return {ok: true, event_key: card.event_key, card: view};
}

// This is a projection of one file read. No receipt, ledger or native action.
export function replayInbox(inbox) {
  const verify = reason => ({action: 'verify_presentation', reason});
  const queues = [inbox.open_decisions, inbox.pending_completions];
  if (inbox.active_item === null) {
    if (Array.isArray(inbox.active_batch) && inbox.active_batch.length > 0) {
      return verify('active_batch present while active_item is null');
    }
    return {action: 'no_active_item'};
  }
  if (!queues.every(Array.isArray)) return verify('missing queue');

  if (inbox.active_batch != null) {
    if (!Array.isArray(inbox.active_batch)) return verify('invalid active_batch');
    if (inbox.active_batch.length > 0) {
      if (inbox.active_batch.length > 5) return verify('active_batch exceeds max size');
      const primaryKey = text(inbox.active_item) ? inbox.active_item : inbox.active_item?.event_key;
      if (!text(primaryKey) || inbox.active_batch[0]?.event_key !== primaryKey) {
        return verify('active_item does not match first active_batch slot');
      }
      const seenSlots = new Set();
      const seenKeys = new Set();
      const batch = [];
      for (const entry of inbox.active_batch) {
        if (!record(entry) || !text(entry.slot) || !/^[A-Z]$/i.test(entry.slot.trim())) {
          return verify('invalid batch slot');
        }
        const slot = entry.slot.trim().toUpperCase();
        if (seenSlots.has(slot)) return verify('duplicate batch slot ' + slot);
        seenSlots.add(slot);
        const {slot: _slot, ...ref} = entry;
        const res = replaySingle(ref, queues);
        if (!res.ok) return verify(`slot ${slot}: ${res.reason}`);
        if (seenKeys.has(res.event_key)) return verify('duplicate batch event ' + res.event_key);
        seenKeys.add(res.event_key);
        batch.push({slot, event_key: res.event_key, card: res.card});
      }
      return {
        action: 'replay_batch',
        event_key: batch[0].event_key,
        remaining: queues[0].length + queues[1].length,
        batch
      };
    }
  }

  const single = replaySingle(inbox.active_item, queues);
  if (!single.ok) return verify(single.reason);
  return {action: 'replay', event_key: single.event_key, remaining: queues[0].length + queues[1].length, card: single.card};
}

function cardViewToRenderCard(slot, view) {
  const tldr = text(view.tldr) ? view.tldr : (text(view.summary) ? view.summary : (text(view.question) ? view.question : ''));
  const sections = Array.isArray(view.sections) && view.sections.length > 0 ? [...view.sections] : [];
  if (sections.length === 0) {
    if (text(view.background)) sections.push({label: 'Background', text: view.background});
    if (text(view.summary) && view.summary !== tldr) sections.push({label: 'Summary', text: view.summary});
    if (text(view.why_now)) sections.push({label: 'Why now', text: view.why_now});
    if (Array.isArray(view.findings) && view.findings.length > 0) {
      sections.push({label: 'Findings', bullets: view.findings.map(String)});
    } else if (text(view.findings)) {
      sections.push({label: 'Findings', text: view.findings});
    }
    if (text(view.prod_impact)) sections.push({label: 'Impact', text: view.prod_impact});
    const rec = text(view.recommendation) ? view.recommendation : (text(view.owner_recommendation) ? view.owner_recommendation : '');
    if (rec) sections.push({label: 'Recommendation', text: rec});
    if (Array.isArray(view.numbered_items) && view.numbered_items.length > 0) {
      sections.push({
        label: 'Items',
        bullets: view.numbered_items.map(it => `${it?.index ?? ''}. ${it?.title ?? ''}`.trim())
      });
    }
    const metaLines = [];
    if (text(view.audience)) metaLines.push(`Audience: ${view.audience}`);
    if (text(view.scope)) metaLines.push(`Scope: ${view.scope}`);
    if (text(view.action_deadline)) metaLines.push(`Deadline: ${view.action_deadline}`);
    if (metaLines.length > 0) sections.push({label: 'Scope', bullets: metaLines});
  }
  const draft = drafts.map(k => view[k]).find(text) ?? null;
  return {
    slot,
    ...(text(view.badge) ? {badge: view.badge} : {}),
    ...(text(view.badge_tone) ? {badge_tone: view.badge_tone} : {}),
    ...(text(view.meta) ? {meta: view.meta} : (text(view.task_id) ? {meta: view.task_id} : {})),
    title: text(view.title) ? view.title : (text(view.task_id) ? view.task_id : 'Active decision'),
    tldr,
    ...(sections.length > 0 ? {sections} : {}),
    ...(Array.isArray(view.charts) && view.charts.length > 0 ? {charts: view.charts} : {}),
    ...(Array.isArray(view.images) && view.images.length > 0 ? {images: view.images} : {}),
    ...(Array.isArray(view.tables) && view.tables.length > 0 ? {tables: view.tables} : {}),
    ...(draft ? {draft} : {}),
    ...(Array.isArray(view.links) && view.links.length > 0 ? {links: view.links} : {}),
    options: view.options
  };
}

export function buildReplayBatchSpec(replayResult) {
  if (!replayResult || typeof replayResult !== 'object') return null;
  if (replayResult.action === 'replay_batch' && Array.isArray(replayResult.batch) && replayResult.batch.length > 0) {
    return {
      total_pending: replayResult.remaining,
      cards: replayResult.batch.map(entry => cardViewToRenderCard(entry.slot, entry.card))
    };
  }
  if (replayResult.action === 'replay' && record(replayResult.card)) {
    return {
      total_pending: replayResult.remaining,
      cards: [cardViewToRenderCard('A', replayResult.card)]
    };
  }
  return null;
}
