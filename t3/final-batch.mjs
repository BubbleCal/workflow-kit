// Read-only validation of the last ordinary presentation, after routing.
// The Hub owns eligibility checks against external sources and all publication.
import {isDeepStrictEqual as equal} from 'node:util';
import {planBatchTopUp, DEFAULT_SLOTS} from './inbox-batch-cards.mjs';
import {replayInbox} from './inbox-replay.mjs';
import {classifyWebCard, normalizeRichOptions, recheckKey} from './web-decision-batch.mjs';

const record = x => x && typeof x === 'object' && !Array.isArray(x);
const entries = box => [...box.open_decisions, ...box.pending_completions];
const binding = ({slot,event_key}) => ({slot,event_key});
const primary = box => box.active_item?.event_key ?? box.active_item;

function unavailable(row, now) {
  if (row.requires_yang_action === false || row.read_only || row.eligible === false ||
      row.stale || row.expired || row.superseded_by || row.deferred ||
      (row.status != null && !['open','pending','queued','presented'].includes(row.status)))
    return 'ineligible';
  if (row.in_flight || row.pending_submission || row.sending || row.delivery_unknown)
    return 'in_flight';
  for (const ts of [row.expires_at, row.action_deadline]) {
    if (ts != null && (typeof ts !== 'string' || !(Date.parse(ts) > now))) return 'expired';
  }
  if (row.head_sha && row.pr_head && row.head_sha !== row.pr_head) return 'stale_head';
  return null;
}

// Only after checkWebCards has checked unique keys and prepared the overlays.
// Reconstruct from the original slots, not the slots claimed by a partial draft.
export function checkFinalBatch(live, candidate, {
  config = {}, state = {claims:{}}, exclusions = [], now = Date.now()
} = {}) {
  if (live.side_chat_batch_invalidated || candidate.side_chat_batch_invalidated)
    return {ok:false, issues:['use_silent_invalidation_recovery']};
  if (!record(state) || !record(state.claims) || !record(state.rechecks ?? {}))
    throw Error('Unverified web submission state');
  if (!Array.isArray(exclusions)) throw Error('Expected an array of eligibility exclusions');
  const excluded = new Map();
  for (const entry of exclusions) {
    if (!entry?.event_key || excluded.has(entry.event_key) ||
        !['in_flight','stale','ineligible'].includes(entry.reason) ||
        !entry.presentation_digest || typeof entry.evidence !== 'string' || !entry.evidence.trim())
      throw Error('Invalid or duplicate eligibility exclusion');
    excluded.set(entry.event_key,entry);
  }
  const old = new Map(entries(live).map(x=>[x.event_key,x]));
  const pending = new Set(entries(candidate).map(x=>x.event_key));
  const original = live.active_batch?.length ? live.active_batch :
    primary(live) ? [{slot:'A',event_key:primary(live)}] : [];
  const survivors = original.filter(x=>pending.has(x.event_key));
  const actual = candidate.active_batch ?? [];
  const issues = [], skipped = [];
  const options = {batchSize:config.batch_size ?? 3, enabled:config.enabled !== false,
    autoTopUp:config.auto_top_up !== false};
  if (!options.enabled) return {ok:true, disabled:true, issues};
  if (original.length && replayInbox(live).action === 'verify_presentation')
    issues.push('unverified_original_presentation');
  if (survivors.length && live.active_batch?.length && !equal(actual.slice(0,survivors.length),survivors))
    issues.push('survivor_binding_changed');
  if (actual.some(x=>!DEFAULT_SLOTS.slice(0,options.batchSize).includes(x.slot)))
    issues.push('invalid_final_slot');
  const needsRecheck = (key,view) => view?.presentation_digest &&
    Object.hasOwn(state.rechecks ?? {},recheckKey(key,view.presentation_digest));
  for (const [key,row] of old) {
    if (pending.has(key)) continue;
    if (Object.hasOwn(state.claims,key)) issues.push('removed_pending_claim');
    if (needsRecheck(key,classifyWebCard(row,{inbox:live}))) issues.push('removed_pending_recheck');
  }
  const available = row => {
    const key = row.event_key;
    const view = classifyWebCard(row,{inbox:candidate});
    const prior = old.get(key);
    const skip = excluded.get(key);
    if (skip) {
      if (skip.presentation_digest !== view.presentation_digest) throw Error('Stale eligibility exclusion');
      excluded.delete(key);
    }
    const pendingClaim = Object.hasOwn(state.claims,key);
    const priorView = prior && classifyWebCard(prior,{inbox:live});
    const recheck = needsRecheck(key,view) || needsRecheck(key,priorView);
    const reason = unavailable(row,now) || (prior && unavailable(prior,now)) ||
      (pendingClaim && 'web_claim') || (recheck && 'web_recheck') ||
      view.read_only_reason || (!view.options.length && 'no_choices') || skip?.reason;
    if (!reason) return true;
    skipped.push({event_key:key,reason});
    if (survivors.some(x=>x.event_key===key)) issues.push('unsafe_survivor');
    return false;
  };
  const eligible = {open_decisions:candidate.open_decisions.filter(available),
    pending_completions:candidate.pending_completions.filter(available),
    active_batch:survivors, active_item:survivors[0]?.event_key ?? null};
  if (excluded.size) throw Error('Exclusion outside proposed queues');
  const plan = planBatchTopUp(eligible,options);
  if (plan.stale_slots.length || actual.length > options.batchSize ||
      !equal(actual.map(binding),plan.next_batch_slots.map(binding)))
    issues.push('final_batch_mismatch');
  // Replay can inherit choices from the row. The reply parser instead reads
  // active_batch directly, so it must have the same complete option bindings.
  const replay = replayInbox(candidate);
  if (replay.action === 'replay_batch') {
    for (const [idx,entry] of actual.entries()) {
      const choices = normalizeRichOptions(entry.options);
      const shown = normalizeRichOptions(replay.batch[idx].card.options);
      if (!choices.ok || !choices.options.length || !shown.ok || !equal(choices.options,shown.options))
        issues.push('unbound_slot_options');
    }
  }
  if (primary(candidate) !== (actual[0]?.event_key ?? null) ||
      replay.action !== (actual.length ? 'replay_batch' : 'no_active_item'))
    issues.push('verify_final_presentation');
  return {ok:!issues.length,issues,plan,skipped};
}
