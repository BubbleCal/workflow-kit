import {createHash, generateKeyPairSync, sign, verify} from 'node:crypto';
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {parseBundleReply} from '../guards/blocked-tasks.mjs';
import {overlayDraftMatches} from './card-copy.mjs';
import {hasZeroChoice} from '../guards/handoff-preflight.mjs';

export const MAX_BATCH_LIFETIME_MS = 15 * 60 * 1000; // 15 minutes max signed payload lifetime
export const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000; // 2 minutes future skew tolerance

const record = v => !!v && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim().length > 0;

export const DRAFT_ALIASES = Object.freeze(['draft', 'draft_reply', 'comment_draft', 'suggested_comment']);
export const VERSION_FIELDS = Object.freeze([
  'revision', 'revision_id', 'revision_ids', 'head_sha', 'target_commit',
  'source_head_sha', 'pr_head_at_intake', 'task_version'
]);
export const EFFECTIVE_DISPLAY_FIELDS = Object.freeze([
  'task_id', 'kind', 'badge', 'badge_tone', 'meta', 'title', 'tldr', 'question',
  'background', 'summary', 'why_now', 'prod_impact', 'review_gate',
  'recommendation', 'owner_recommendation', 'findings', 'sections',
  'charts', 'images', 'tables', 'links', 'options', 'numbered_items',
  'bundled_members', 'menu', 'routing_targets', ...DRAFT_ALIASES, 'audience', 'scope',
  'action_deadline', 'impacted_threads'
]);

const sameVersion = (key, a, b) =>
  key === 'revision_ids' && Array.isArray(a) && Array.isArray(b)
    ? isDeepStrictEqual([...a].sort(), [...b].sort())
    : isDeepStrictEqual(a, b);

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

// Keep queued copy tied to its source, independently of the signed display.
// Queue timestamps, priority and other bookkeeping do not change the source.
export function webCardSourceId(item) {
  const fields = ['event_key', 'owner_thread_id', 'latest_revision_ids', ...VERSION_FIELDS, ...EFFECTIVE_DISPLAY_FIELDS];
  return sha256Hex(canonicalJson(Object.fromEntries(fields.map(k => [k, item[k]]))));
}

export function normalizeCommitSha(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[0-9a-f]{7,40}$/.test(s) ? s : null;
}

export function commitMatches(a, b) {
  const na = normalizeCommitSha(a);
  const nb = normalizeCommitSha(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(nb) || nb.startsWith(na);
}

/**
 * Resolves a Maintenance blocked-task bundle choice using the authoritative
 * `parseBundleReply` parser from `guards/blocked-tasks.mjs`.
 */
export function resolveBundleChoice(routingTargets, choiceNum, note, {maintThreadId = null, hubThreadId = null} = {}) {
  if (!Array.isArray(routingTargets) || routingTargets.length === 0) {
    return {ok: false, reason: 'missing_routing_targets'};
  }
  const cleanChoice = String(choiceNum ?? '').trim();
  const cleanNote = typeof note === 'string' ? note.trim() : '';

  let selections = null;
  let bundleReply = null;
  if (cleanChoice === 'custom') {
    if (!cleanNote) return {ok: false, reason: 'custom_choice_requires_note'};
    try {
      selections = parseBundleReply(cleanNote, routingTargets);
      bundleReply = cleanNote;
    } catch (err) {
      return {ok: false, reason: `invalid_bundle_reply:${err.message}`};
    }
  } else if (!cleanNote) {
    try {
      selections = parseBundleReply(cleanChoice, routingTargets);
      bundleReply = cleanChoice;
    } catch (err) {
      return {ok: false, reason: `invalid_bundle_reply:${err.message}`};
    }
  } else {
    // Never silently ignore a non-empty note on a Maintenance bundle!
    // If `cleanChoice` is already a direct bundle reply (e.g. "1" or "2"), combining it with
    // a note would conflict or silently drop the note -> fail closed.
    // Only allow `cleanNote` as the authoritative bundle reply when `cleanChoice` is a non-direct
    // combo-selector option (e.g. option "3" "逐项自选" + note "A2+B1").
    let directChoiceValid = false;
    try {
      parseBundleReply(cleanChoice, routingTargets);
      directChoiceValid = true;
    } catch {}
    if (directChoiceValid) {
      return {ok: false, reason: 'invalid_bundle_reply:direct_choice_cannot_combine_with_note'};
    }
    try {
      selections = parseBundleReply(cleanNote, routingTargets);
      bundleReply = cleanNote;
    } catch (err) {
      return {ok: false, reason: `invalid_bundle_reply:${err.message}`};
    }
  }

  const resolvedTargets = [];
  for (const {target, opt} of selections) {
    const mid = text(target.member_id) ? target.member_id.trim() : null;
    if (!mid) return {ok: false, reason: 'bundle_target_missing_member_id'};
    let destTid = null;
    if (opt.target === 'business_owner') {
      destTid = text(target.business_owner_thread_id) ? target.business_owner_thread_id.trim() : null;
      if (!destTid) return {ok: false, reason: `orphan_member_missing_business_owner:${mid}`};
    } else if (opt.target === 'maintenance') {
      destTid = text(maintThreadId) ? maintThreadId.trim() : null;
      if (!destTid) return {ok: false, reason: `bundle_missing_maintenance_thread:${mid}`};
    } else if (opt.target === 'hub') {
      destTid = text(hubThreadId) ? hubThreadId.trim() : null;
      if (!destTid) return {ok: false, reason: `bundle_missing_hub_thread:${mid}`};
    } else if (opt.target === 'none') {
      destTid = null;
    } else {
      return {ok: false, reason: `unknown_bundle_target_role:${opt.target}`};
    }
    resolvedTargets.push({
      target_key: `member:${mid}`,
      member_id: mid,
      slot: text(target.slot) ? target.slot.trim() : null,
      thread_id: destTid,
      role: 'bundled_member',
      routing_mode: 'blocked_bundle_cli',
      choice: String(opt.id ?? ''),
      action: opt.action ?? null,
      target_role: opt.target ?? null,
      business_owner_thread_id: text(target.business_owner_thread_id) ? target.business_owner_thread_id.trim() : null,
      maintenance_thread_id: text(maintThreadId) ? maintThreadId.trim() : null,
      options: Array.isArray(target.options) ? target.options : []
    });
  }
  return {ok: true, targets: resolvedTargets, bundle_reply: bundleReply};
}

/**
 * Normalizes options while strictly preserving every authorization-bearing
 * property (such as `action`, `id`, `index`, `recommended`, etc.).
 */
export function normalizeRichOptions(rawOptions, {reserveReplay = true} = {}) {
  if (reserveReplay && hasZeroChoice(rawOptions)) {
    return {ok: false, reason: 'options contain reserved replay choice 0'};
  }
  let list = [];
  if (typeof rawOptions === 'string') {
    list = rawOptions.split('/').map(s => s.trim()).filter(Boolean);
  } else if (Array.isArray(rawOptions)) {
    list = rawOptions;
  } else {
    return {ok: false, reason: 'missing options'};
  }
  const normalized = [];
  const seenNums = new Set();
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    let num, label, recommended = false, extra = {};
    if (typeof entry === 'string') {
      const m = entry.trim().match(/^(\d+)\s*[.)、:：]?\s*(.+)$/u);
      if (m) {
        num = m[1];
        label = m[2].trim();
      } else {
        num = String(i + 1);
        label = entry.trim();
      }
    } else if (record(entry)) {
      const rawNum = entry.num ?? entry.index ?? entry.id ?? (i + 1);
      num = String(rawNum).trim();
      label = String(entry.label ?? entry.text ?? '').trim();
      recommended = Boolean(entry.recommended);
      for (const [k, v] of Object.entries(entry)) {
        if (!['num', 'index', 'id', 'label', 'text', 'recommended'].includes(k) && v !== undefined) {
          extra[k] = v;
        }
      }
      if (entry.id !== undefined) extra.id = entry.id;
      if (entry.index !== undefined) extra.index = entry.index;
    } else {
      continue;
    }
    if (!label) continue;
    if (!/^[1-9]\d*$/.test(num)) {
      return {ok: false, reason: `invalid option number "${num}"`};
    }
    if (seenNums.has(num)) {
      return {ok: false, reason: `duplicate option number "${num}"`};
    }
    seenNums.add(num);
    normalized.push({num, label, recommended, ...extra});
  }
  if (normalized.length === 0) return {ok: false, reason: 'no valid positive options'};
  return {ok: true, options: normalized};
}

/**
 * Resolves the complete effective presentation view of a pending inbox card,
 * matching `t3/inbox-replay.mjs` frozen-field precedence AND renderer display
 * fallbacks 1:1 (including `web_card`, `presented_snapshot`, whitespace-aware
 * `title || task_id`, `meta || task_id`, `tldr || summary || question`, and
 * fallback sections).
 */
export function buildEffectiveCardView(item) {
  if (!record(item)) {
    return {ok: false, reason: 'invalid card record'};
  }
  const snapshot = item.presented_snapshot ?? null;
  const webCard = record(item.web_card) ? item.web_card : null;
  if (snapshot != null && !record(snapshot)) {
    return {ok: false, reason: 'invalid presented_snapshot'};
  }

  // Verify frozen snapshot integrity exactly as inbox-replay.mjs does.
  for (const key of ['event_key', 'owner_thread_id', ...VERSION_FIELDS]) {
    const frozen = snapshot?.['presented_' + key] ?? snapshot?.[key] ?? item['presented_' + key];
    if (frozen !== undefined && !sameVersion(key, frozen, item[key])) {
      return {ok: false, reason: `stale ${key}`};
    }
  }
  if (item.latest_revision_ids && !sameVersion('revision_ids', item.latest_revision_ids, item.revision_ids)) {
    return {ok: false, reason: 'pending revision'};
  }
  if (item.updated_at && item.presented_at && Date.parse(item.updated_at) > Date.parse(item.presented_at)) {
    return {ok: false, reason: 'updated after presentation'};
  }

  const frozen = {};
  for (const key of EFFECTIVE_DISPLAY_FIELDS) {
    const shown = 'presented_' + key;
    if (snapshot && shown in snapshot) frozen[key] = snapshot[shown];
    else if (snapshot && key in snapshot) frozen[key] = snapshot[key];
    else if (!snapshot && shown in item) frozen[key] = item[shown];
  }
  const hasPresentation = Boolean(snapshot) || Object.keys(frozen).length > 0;
  if (hasPresentation) {
    if (!frozen.options) return {ok: false, reason: 'incomplete snapshot: missing presented_options'};
    if (!overlayDraftMatches(item, frozen, DRAFT_ALIASES)) {
      return {ok: false, reason: 'incomplete snapshot: web draft missing or changed'};
    }
    if (DRAFT_ALIASES.some(k => item[k] != null) && !DRAFT_ALIASES.some(k => frozen[k])) {
      return {ok: false, reason: 'incomplete snapshot: missing presented draft'};
    }
    for (const key of ['audience', 'scope', 'numbered_items', 'bundled_members', 'menu', 'routing_targets']) {
      if (item[key] != null && frozen[key] == null) {
        return {ok: false, reason: `incomplete snapshot: missing presented ${key}`};
      }
    }
  }

  const view = {};
  for (const key of EFFECTIVE_DISPLAY_FIELDS) {
    if (hasPresentation && DRAFT_ALIASES.includes(key) && !(key in frozen)) continue;
    let value;
    if (key in frozen) value = frozen[key];
    else if (!hasPresentation && webCard && key in webCard) value = webCard[key];
    else value = item[key];
    if (value != null) view[key] = value;
  }

  const optRes = normalizeRichOptions(view.options, {reserveReplay: true});
  // An informational completion can have no choices. Resolve its prose
  // normally but never issue an actionable display or digest for it.
  const informational = !optRes.ok && (view.options == null ||
    (Array.isArray(view.options) && view.options.length === 0));
  if (!optRes.ok && !informational) return {ok: false, reason: optRes.reason, view};

  const effectiveTitle = text(view.title)
    ? view.title
    : (text(view.task_id) ? view.task_id : 'Active decision');
  const effectiveMeta = text(view.meta)
    ? view.meta
    : (text(view.task_id) ? view.task_id : null);
  const effectiveTldr = text(view.tldr)
    ? view.tldr
    : (text(view.summary) ? view.summary : (text(view.question) ? view.question : ''));

  const sections = Array.isArray(view.sections) && view.sections.length > 0 ? [...view.sections] : [];
  if (sections.length === 0) {
    if (text(view.background)) sections.push({label: '背景', text: view.background});
    if (text(view.summary) && view.summary !== effectiveTldr) sections.push({label: '摘要', text: view.summary});
    if (text(view.why_now)) sections.push({label: '为何现在拍板', text: view.why_now});
    if (Array.isArray(view.findings) && view.findings.length > 0) {
      sections.push({label: '关键发现', bullets: view.findings.map(String)});
    } else if (text(view.findings)) {
      sections.push({label: '关键发现', text: view.findings});
    }
    if (text(view.prod_impact)) sections.push({label: '线上影响', text: view.prod_impact});
    const rec = text(view.recommendation)
      ? view.recommendation
      : (text(view.owner_recommendation) ? view.owner_recommendation : '');
    if (rec) sections.push({label: '建议', text: rec});
    if (Array.isArray(view.numbered_items) && view.numbered_items.length > 0) {
      sections.push({
        label: '包含条目',
        bullets: view.numbered_items.map(it => `${it?.index ?? ''}. ${it?.title ?? ''}`.trim())
      });
    }
    const scopeLines = [];
    if (text(view.audience)) scopeLines.push(`受众: ${view.audience}`);
    if (text(view.scope)) scopeLines.push(`范围: ${view.scope}`);
    if (text(view.action_deadline)) scopeLines.push(`截止时间: ${view.action_deadline}`);
    if (scopeLines.length > 0) sections.push({label: '范围与时限', bullets: scopeLines});
  }

  const draftsObj = {};
  for (const dk of DRAFT_ALIASES) {
    if (view[dk] != null) draftsObj[dk] = view[dk];
  }
  const primaryDraft = DRAFT_ALIASES.map(k => view[k]).find(text) ?? null;

  const effectiveDisplay = {
    title: effectiveTitle,
    meta: effectiveMeta,
    badge: text(view.badge) ? view.badge : null,
    badge_tone: text(view.badge_tone) ? view.badge_tone : null,
    tldr: effectiveTldr,
    summary: view.summary ?? null,
    background: view.background ?? null,
    why_now: view.why_now ?? null,
    findings: view.findings ?? null,
    prod_impact: view.prod_impact ?? null,
    recommendation: view.recommendation ?? view.owner_recommendation ?? null,
    review_gate: view.review_gate ?? null,
    sections,
    charts: Array.isArray(view.charts) ? view.charts : [],
    images: Array.isArray(view.images) ? view.images : [],
    tables: Array.isArray(view.tables) ? view.tables : [],
    links: Array.isArray(view.links) ? view.links : [],
    drafts: draftsObj,
    primary_draft: primaryDraft,
    options: optRes.options ?? [],
    menu: view.menu ?? null,
    audience: view.audience ?? null,
    scope: view.scope ?? null,
    action_deadline: view.action_deadline ?? null,
    numbered_items: view.numbered_items ?? null,
    bundled_members: view.bundled_members ?? null,
    routing_targets: view.routing_targets ?? null,
    impacted_threads: Array.isArray(view.impacted_threads) ? view.impacted_threads : []
  };

  if (informational) return {ok: false, reason: optRes.reason, view, display_only: effectiveDisplay};
  const versions = {};
  for (const vk of VERSION_FIELDS) {
    if (item[vk] !== undefined) {
      versions[vk] = vk === 'revision_ids' && Array.isArray(item[vk]) ? [...item[vk]].sort() : item[vk];
    }
  }

  const routingAndVersions = {
    event_key: text(item.event_key) ? item.event_key.trim() : null,
    kind: text(item.kind) ? item.kind.trim() : null,
    task_id: text(item.task_id) ? item.task_id.trim() : null,
    owner_thread_id: text(item.owner_thread_id) ? item.owner_thread_id.trim() : null,
    versions
  };

  const digest = 'sha256:' + sha256Hex(canonicalJson({effective_display: effectiveDisplay, routing: routingAndVersions}));
  const effectiveTargets = extractEffectiveTargets(routingAndVersions.owner_thread_id, effectiveDisplay);
  return {
    ok: true,
    effective_display: effectiveDisplay,
    routing: routingAndVersions,
    options: optRes.options,
    targets: effectiveTargets,
    presentation_digest: digest
  };
}

function isServiceSignalV1(item) {
  if (!record(item)) return false;
  if (String(item.protocol ?? '').trim().toLowerCase() === 'service-signal-v1') return true;
  if (record(item.service_signal_v1)) return true;
  if (String(item.event_key ?? '').startsWith('service-inbox:')) return true;
  return false;
}

function isUpgradeMigrationCard(item) {
  if (!record(item)) return false;
  const ek = String(item.event_key ?? '').toLowerCase();
  const tid = String(item.task_id ?? '').toLowerCase();
  return ek.includes('workflow-upgrade') || ek.startsWith('upgrade:') || tid === 'workflow-upgrade';
}

function extractActiveRefForEvent(inbox, eventKey) {
  if (!record(inbox) || !text(eventKey)) return {ref: null, conflict: null};
  const refs = [];
  if (record(inbox.active_item) && inbox.active_item.event_key === eventKey) {
    refs.push(inbox.active_item);
  }
  if (Array.isArray(inbox.active_batch)) {
    for (const entry of inbox.active_batch) {
      if (record(entry) && entry.event_key === eventKey) {
        const {slot: _slot, ...rest} = entry;
        refs.push(rest);
      }
    }
  }
  if (refs.length === 0) return {ref: null, conflict: null};
  const merged = {...refs[0]};
  const checkKeys = ['owner_thread_id', 'latest_revision_ids', ...VERSION_FIELDS, ...EFFECTIVE_DISPLAY_FIELDS];
  for (let i = 1; i < refs.length; i++) {
    const r = refs[i];
    for (const key of checkKeys) {
      if (key in merged && key in r && !sameVersion(key, merged[key], r[key])) {
        return {ref: null, conflict: `conflicting_active_presentation:${key}`};
      }
    }
    for (const key of Object.keys(r).filter(k => k.startsWith('presented_'))) {
      if (key in merged && !isDeepStrictEqual(merged[key], r[key])) {
        return {ref: null, conflict: `conflicting_active_presentation:${key}`};
      }
    }
    Object.assign(merged, r);
  }
  return {ref: merged, conflict: null};
}

/**
 * Resolves a pending card inside an inbox with 1:1 active_item / active_batch
 * conflict detection matching `t3/inbox-replay.mjs`.
 */
export function resolveCardInInbox(inbox, eventKey) {
  if (!record(inbox) || !text(eventKey)) return {found: false, item: null, queue: null, conflict: 'not_in_open_queues'};
  const matches = [];
  for (const queue of ['open_decisions', 'pending_completions']) {
    const arr = Array.isArray(inbox?.[queue]) ? inbox[queue] : [];
    for (const it of arr) {
      if (record(it) && it.event_key === eventKey) matches.push({queue, item: it});
    }
  }
  if (matches.length === 0) return {found: false, item: null, queue: null, conflict: 'not_in_open_queues'};
  if (matches.length > 1) return {found: true, item: matches[0].item, queue: matches[0].queue, conflict: 'duplicate_event_key'};

  const {queue, item} = matches[0];
  // Canonical queued item must own `owner_thread_id` (matching inbox-replay.mjs:25);
  // never allow an active reference to supply a missing owner.
  if (!text(item.owner_thread_id)) {
    return {found: true, item, queue, conflict: 'missing_owner'};
  }
  const {ref: active, conflict: refConflict} = extractActiveRefForEvent(inbox, eventKey);
  if (refConflict) return {found: true, item, queue, conflict: refConflict};
  if (!active) return {found: true, item, queue, conflict: null};

  const checkKeys = ['owner_thread_id', 'latest_revision_ids', ...VERSION_FIELDS, ...EFFECTIVE_DISPLAY_FIELDS];
  for (const key of checkKeys) {
    if (key in active && key in item && !sameVersion(key, active[key], item[key])) {
      return {found: true, item, queue, conflict: `conflicting_active_presentation:${key}`};
    }
  }
  for (const key of Object.keys(active).filter(k => k.startsWith('presented_'))) {
    if (key in item && !isDeepStrictEqual(active[key], item[key])) {
      return {found: true, item, queue, conflict: `conflicting_active_presentation:${key}`};
    }
  }
  return {found: true, item: {...item, ...active}, queue, conflict: null};
}

export function extractEffectiveTargets(ownerThreadId, effectiveDisplay) {
  const targets = [];
  const seenKeys = new Set();
  const addTarget = (targetKey, threadId, role, extra = {}) => {
    if (!text(targetKey)) return;
    const cleanKey = targetKey.trim();
    const cleanTid = text(threadId) ? threadId.trim() : null;
    if (seenKeys.has(cleanKey)) return;
    seenKeys.add(cleanKey);
    targets.push({target_key: cleanKey, thread_id: cleanTid, role, ...extra});
  };

  // Maintenance blocked-task bundles are governed strictly by `routing_targets` +
  // `parseBundleReply` (`guards/blocked-tasks.mjs`) — do NOT inject an extra phantom
  // `thread:<maint>` target that nothing dispatches to!
  const rawRt = effectiveDisplay?.routing_targets;
  const rtList = Array.isArray(rawRt) ? rawRt : (record(rawRt) ? Object.values(rawRt) : []);
  if (rtList.length > 0) {
    const maintTid = text(ownerThreadId) ? ownerThreadId.trim() : null;
    for (let i = 0; i < rtList.length; i++) {
      const rt = rtList[i];
      if (typeof rt === 'string' && text(rt)) {
        addTarget(`member:${i + 1}`, rt.trim(), 'bundled_member', {member_id: String(i + 1), routing_mode: 'blocked_bundle_cli'});
      } else if (record(rt)) {
        const mid = text(rt.member_id) ? rt.member_id.trim() : (text(rt.id) ? rt.id.trim() : String(i + 1));
        const bizTid = text(rt.business_owner_thread_id) ? rt.business_owner_thread_id.trim() : null;
        const fallbackTid = bizTid ?? (text(rt.owner_thread_id) ? rt.owner_thread_id.trim() : (text(rt.thread_id) ? rt.thread_id.trim() : maintTid));
        addTarget(`member:${mid}`, fallbackTid, 'bundled_member', {
          member_id: mid,
          routing_mode: 'blocked_bundle_cli',
          business_owner_thread_id: bizTid,
          maintenance_thread_id: maintTid,
          ...(Array.isArray(rt.options) ? {options: rt.options} : {}),
          ...(text(rt.slot) ? {slot: rt.slot.trim()} : {})
        });
      }
    }
    return targets;
  }

  if (text(ownerThreadId)) {
    addTarget(`thread:${ownerThreadId.trim()}`, ownerThreadId.trim(), 'owner');
  }
  const impacted = Array.isArray(effectiveDisplay?.impacted_threads) ? effectiveDisplay.impacted_threads : [];
  for (const v of impacted) {
    const tid = typeof v === 'string' ? v : (record(v) ? v.thread_id : null);
    if (text(tid)) addTarget(`thread:${tid.trim()}`, tid.trim(), 'impacted');
  }
  return targets;
}

/**
 * Classifies whether a pending inbox card can be submitted via Command Center.
 * All valid card kinds (standard decisions, completions, service-signal-v1,
 * company_signal, doc_comment_reply, cross-thread impacted_threads,
 * bundled routing_targets, and workflow-upgrade cards) are actionable directly
 * in Command Center with full Ed25519 signing and per-target crash-safe claims.
 * Only structurally invalid, stale, or conflicting cards remain read-only.
 */
export function classifyWebCard(item, {inbox = null} = {}) {
  if (!record(item) || !text(item.event_key)) {
    return {read_only: true, read_only_reason: 'invalid_card', presentation_digest: null, effective_display: null, options: [], targets: []};
  }

  let effectiveItem = item;
  let activeConflict = null;
  if (inbox) {
    const resolved = resolveCardInInbox(inbox, item.event_key);
    if (!resolved.found) {
      return {read_only: true, read_only_reason: 'not_in_open_queues', presentation_digest: null, effective_display: null, options: [], targets: []};
    }
    if (resolved.conflict) {
      activeConflict = resolved.conflict;
    } else if (resolved.item) {
      effectiveItem = resolved.item;
    }
  }

  const frozen = effectiveItem.presented_snapshot != null ||
    EFFECTIVE_DISPLAY_FIELDS.some(k => ('presented_' + k) in effectiveItem);
  const staleCopy = !frozen && effectiveItem.web_card_source != null &&
    (!record(effectiveItem.web_card) || effectiveItem.web_card_source !== webCardSourceId(effectiveItem));
  const viewRes = buildEffectiveCardView(staleCopy ? {...effectiveItem, web_card: null} : effectiveItem);
  const baseDisplay = viewRes.ok ? viewRes.effective_display : (viewRes.display_only ?? null);
  const baseOptions = viewRes.ok ? viewRes.options : [];
  const digest = viewRes.ok ? viewRes.presentation_digest : null;
  const ownerThreadId = text(effectiveItem.owner_thread_id) ? effectiveItem.owner_thread_id.trim() : null;
  // Targets are derived strictly from the digest-bound effective presentation!
  const targets = viewRes.ok ? viewRes.targets : [];
  const protocol = isServiceSignalV1(effectiveItem) ? 'service-signal-v1' : null;
  const isUpgrade = isUpgradeMigrationCard(effectiveItem);
  const hasBundledRoutingTargets = Array.isArray(baseDisplay?.routing_targets) && baseDisplay.routing_targets.length > 0;

  const ro = reason => ({
    read_only: true,
    read_only_reason: reason,
    presentation_digest: digest,
    effective_display: baseDisplay,
    options: baseOptions,
    targets,
    protocol,
    is_upgrade: isUpgrade,
    has_bundled_routing_targets: hasBundledRoutingTargets,
    routing: viewRes.ok ? viewRes.routing : null
  });

  if (activeConflict) return ro(activeConflict);
  if (staleCopy) return ro('stale_web_card');
  if (!ownerThreadId) return ro('missing_owner');
  if (!viewRes.ok) {
    return ro(`invalid_presentation:${viewRes.reason}`);
  }
  if (isUpgrade && !normalizeCommitSha(effectiveItem.head_sha ?? effectiveItem.target_commit)) {
    return ro('upgrade_missing_target_commit');
  }

  return {
    read_only: false,
    read_only_reason: null,
    presentation_digest: digest,
    effective_display: baseDisplay,
    options: baseOptions,
    targets,
    protocol,
    is_upgrade: isUpgrade,
    has_bundled_routing_targets: hasBundledRoutingTargets,
    routing: viewRes.routing
  };
}

export function generateSigningKeypair() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519', {
    publicKeyEncoding: {type: 'spki', format: 'pem'},
    privateKeyEncoding: {type: 'pkcs8', format: 'pem'}
  });
  const key_id = 'ed25519:' + sha256Hex(publicKey).slice(0, 16);
  return {key_id, public_key_pem: publicKey, private_key_pem: privateKey};
}

export function signWebBatch(payload, privateKeyPem) {
  if (!record(payload)) throw Error('payload must be a plain object');
  const bytes = Buffer.from(canonicalJson(payload), 'utf8');
  const sig = sign(null, bytes, privateKeyPem);
  return {payload, signature_b64: sig.toString('base64')};
}

export function verifyWebBatchEnvelope(envelope, authorityConfig, {expectedProjectId, expectedHubThreadId, nowMs = Date.now()} = {}) {
  if (!record(envelope) || !record(envelope.payload) || !text(envelope.signature_b64)) {
    return {ok: false, authentic: false, expired: false, reason: 'malformed_envelope'};
  }
  if (!record(authorityConfig) || authorityConfig.enabled !== true || !text(authorityConfig.public_key_pem)) {
    return {ok: false, authentic: false, expired: false, reason: 'web_command_center_not_authorized'};
  }
  const p = envelope.payload;
  if (p.schema_version !== 1 || !text(p.submission_id) || !text(p.project_id) || !text(p.hub_thread_id) ||
      !text(p.key_id) || !text(p.issued_at) || !text(p.expires_at) || !Array.isArray(p.items) || p.items.length === 0) {
    return {ok: false, authentic: false, expired: false, reason: 'missing_required_payload_fields'};
  }
  if (text(authorityConfig.key_id) && p.key_id !== authorityConfig.key_id) {
    return {ok: false, authentic: false, expired: false, reason: 'key_id_mismatch'};
  }
  if (expectedProjectId && p.project_id !== expectedProjectId) {
    return {ok: false, authentic: false, expired: false, reason: 'project_id_mismatch'};
  }
  if (expectedHubThreadId && p.hub_thread_id !== expectedHubThreadId) {
    return {ok: false, authentic: false, expired: false, reason: 'hub_thread_id_mismatch'};
  }

  let sigOk = false;
  try {
    sigOk = verify(
      null,
      Buffer.from(canonicalJson(p), 'utf8'),
      authorityConfig.public_key_pem,
      Buffer.from(envelope.signature_b64, 'base64')
    );
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return {ok: false, authentic: false, expired: false, reason: 'invalid_signature'};
  }

  const issuedMs = Date.parse(p.issued_at);
  const expiresMs = Date.parse(p.expires_at);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    return {ok: false, authentic: true, expired: false, reason: 'invalid_timestamps'};
  }
  if (expiresMs - issuedMs > MAX_BATCH_LIFETIME_MS) {
    return {ok: false, authentic: true, expired: false, reason: 'lifetime_exceeds_15m_limit'};
  }
  if (issuedMs > nowMs + MAX_CLOCK_SKEW_MS) {
    return {ok: false, authentic: true, expired: false, reason: 'issued_in_future'};
  }
  if (nowMs > expiresMs) {
    return {ok: false, authentic: true, expired: true, reason: 'submission_expired'};
  }

  return {ok: true, authentic: true, expired: false, reason: null};
}

// --- Atomic file lock & state helpers for Hub-side 2-phase claims and unbounded unacked receipts ---

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), {recursive: true});
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
  renameSync(tmp, filePath);
}

function withLock(targetPath, fn, {staleMs = 30000, waitMs = 5000} = {}) {
  const lockPath = `${targetPath}.lock`;
  mkdirSync(dirname(targetPath), {recursive: true});
  const deadline = Date.now() + waitMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw Error(`Timed out acquiring lock: ${lockPath}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}

function loadState(statePath) {
  if (!existsSync(statePath)) {
    return {schema_version: 1, updated_at: null, claims: {}, receipts: {}, acked_items: {}, seen_submissions: {}, rechecks: {}};
  }
  const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  return {
    schema_version: 1,
    updated_at: parsed.updated_at ?? null,
    rechecks: record(parsed.rechecks) ? parsed.rechecks : {},
    claims: record(parsed.claims) ? parsed.claims : {},
    receipts: record(parsed.receipts) ? parsed.receipts : {},
    acked_items: record(parsed.acked_items) ? parsed.acked_items : {},
    seen_submissions: record(parsed.seen_submissions) ? parsed.seen_submissions : {}
  };
}

// A concern belongs to a single version of one decision. Reading the warning
// or asking about it never authorizes the original action.
export function recheckKey(eventKey, digest) {
  return sha256Hex(canonicalJson([eventKey, digest]));
}

export function requestDecisionRecheck(root, {submissionId, itemId, concern, nowMs = Date.now()}) {
  const fields = ['tldr','evidence','impact','recommendation','question'];
  if (!text(submissionId) || !text(itemId) || !record(concern) ||
      fields.some(k => !text(concern[k]) || Array.from(concern[k].trim()).length > (k === 'tldr' ? 95 : 500)) ||
      /[\r\n]/.test(concern.tldr.trim())) return {ok:false, reason:'invalid_concern'};
  const details = Object.fromEntries(fields.map(k=>[k,concern[k].trim()]));
  const statePath = join(root,'web-submission-state.json');
  return withLock(statePath, () => {
    const st = loadState(statePath);
    const id = receiptKey(submissionId,itemId);
    const previous = st.receipts[id] ?? st.acked_items[id];
    if (previous) {
      return previous.reason === 'decision_recheck' && previous.concern_hash === sha256Hex(canonicalJson(details))
        ? {ok:true,unchanged:true,receipt:previous}
        : {ok:false,reason:'item_already_processed'};
    }
    const claim = Object.values(st.claims).find(c=>c.submission_id===submissionId && c.item_id===itemId);
    if (!claim?.can_recheck || claim.status!=='claimed' || claim.choice_num==='question' ||
        claim.sending_started_at || claim.owner_message_id || !(Date.parse(claim.expires_at)>nowMs) ||
        Object.values(claim.targets ?? {}).some(t=>t.sending_started_at || t.owner_message_id ||
          !['pending','skipped'].includes(t.status))) return {ok:false,reason:'requires_fresh_unsent_choice'};
    const inbox = JSON.parse(readFileSync(join(root,'decision-inbox.json'),'utf8'));
    const live = resolveCardInInbox(inbox,claim.event_key);
    const card = live.found && !live.conflict && classifyWebCard(live.item,{inbox});
    if (!card || card.read_only || card.presentation_digest!==claim.presentation_digest ||
        card.routing.owner_thread_id!==claim.owner_thread_id) return {ok:false,reason:'recheck_source_changed'};
    const key = recheckKey(claim.event_key,claim.presentation_digest);
    const concernHash = sha256Hex(canonicalJson(details));
    if (st.rechecks[key]?.concern_hash===concernHash && st.rechecks[key].choice_num===claim.choice_num)
      return {ok:false,reason:'concern_already_raised'};
    const choice = {num:claim.choice_num,label:claim.choice_label};
    const receipt = {
      submission_id:submissionId, item_id:itemId, event_key:claim.event_key, owner_thread_id:claim.owner_thread_id,
      presentation_digest:claim.presentation_digest, outcome:'nonterminal', reason:'decision_recheck',
      recorded_at:new Date(nowMs).toISOString(), owner_message_id:null, concern_hash:concernHash,
      answer_card:{kind:'decision_recheck', title:claim.source_title || claim.event_key, ...details,
        about_choice:choice, details:[details.evidence,details.impact,details.recommendation,details.question].join('\n\n')}
    };
    st.receipts[id]=receipt;
    st.rechecks[key]={id,choice_num:claim.choice_num,concern_hash:concernHash,
      impact:details.impact,question:details.question};
    delete st.claims[claim.event_key];
    st.updated_at=receipt.recorded_at;
    atomicWriteJson(statePath,st);
    return {ok:true,receipt};
  });
}

function findPendingCard(inbox, eventKey) {
  for (const queue of ['open_decisions', 'pending_completions']) {
    const arr = Array.isArray(inbox?.[queue]) ? inbox[queue] : [];
    const hit = arr.find(it => record(it) && it.event_key === eventKey);
    if (hit) return {queue, item: hit};
  }
  return null;
}

function receiptKey(submissionId, itemId) {
  return `${submissionId}:${itemId}`;
}

/**
 * Hub-side Phase 1: Verifies Ed25519 signature, lifetime, replay, and live inbox
 * state, then atomically claims eligible items or records durable conflict receipts
 * (including post-expiry conflict receipts and crash-recovery `reconcile_sending`).
 */
export function claimWebBatch(instanceRoot, envelope, {nowMs = Date.now(), expiredOnly = false} = {}) {
  const wfPath = join(instanceRoot, 't3-workflow.json');
  const inboxPath = join(instanceRoot, 'decision-inbox.json');
  const statePath = join(instanceRoot, 'web-submission-state.json');

  const cfg = JSON.parse(readFileSync(wfPath, 'utf8'));
  const inbox = JSON.parse(readFileSync(inboxPath, 'utf8'));
  const expectedProjectId = cfg.project_id ?? null;
  const hubRole = cfg.roles?.decision_report_inbox ?? cfg.roles?.main;
  const expectedHubThreadId = typeof hubRole === 'string' ? hubRole : (hubRole?.thread_id ?? null);
  const authCfg = cfg.authority?.web_command_center ?? null;

  const v = verifyWebBatchEnvelope(envelope, authCfg, {expectedProjectId, expectedHubThreadId, nowMs});
  if (!v.authentic) {
    return {ok: false, authentic: false, reason: v.reason, claimed: [], reconcile_sending: [], rejected: [], already_terminal: []};
  }
  if (!v.ok && !v.expired) {
    return {ok: false, authentic: true, reason: v.reason, claimed: [], reconcile_sending: [], rejected: [], already_terminal: []};
  }

  const nowIso = new Date(nowMs).toISOString();
  const payload = envelope.payload;

  return withLock(statePath, () => {
    const state = loadState(statePath);
    const claimed = [];
    const reconcile_sending = [];
    const rejected = [];
    const already_terminal = [];
    let mutated = false;

    const recordReceipt = (item, outcome, reason, extra = {}) => {
      const rk = receiptKey(payload.submission_id, item.item_id);
      const rec = {
        submission_id: payload.submission_id,
        item_id: item.item_id,
        event_key: item.event_key,
        outcome,
        reason: reason ?? null,
        recorded_at: nowIso,
        ...extra
      };
      state.receipts[rk] = rec;
      mutated = true;
      return rec;
    };

    const seenSub = state.seen_submissions[payload.submission_id];
    // Operator recovery must never resume a live question or touch any
    // previously processed batch. Recheck this under the normal state lock.
    if (expiredOnly && (!v.expired || seenSub || payload.items.some(item =>
        !item?.item_id || !item.event_key || state.claims[item.event_key] ||
        state.receipts[receiptKey(payload.submission_id, item.item_id)] ||
        state.acked_items[receiptKey(payload.submission_id, item.item_id)]))) {
      return {ok: false, authentic: true, expired: v.expired, reason: 'expected_expired_unseen_batch',
        claimed: [], reconcile_sending: [], rejected: [], already_terminal: []};
    }
    if (seenSub && seenSub.payload_hash !== sha256Hex(canonicalJson(payload))) {
      return {ok: false, authentic: true, reason: 'submission_id_payload_conflict', claimed: [], reconcile_sending: [], rejected: [], already_terminal: []};
    }
    if (!seenSub) {
      state.seen_submissions[payload.submission_id] = {
        first_seen_at: nowIso,
        expires_at: payload.expires_at,
        payload_hash: sha256Hex(canonicalJson(payload))
      };
      mutated = true;
    }

    // Account for durable delivery independently of read/unread state.
    // Keep the small replay tombstone through expiry, not the answer body.
    if (!v.expired && Array.isArray(payload.delivered_answers)) {
      for (const key of payload.delivered_answers) {
        if (!text(key)) continue;
        const r = state.receipts[key] ?? state.acked_items[key];
        if (!r?.answer_card || r.outcome !== 'nonterminal' || key !== receiptKey(r.submission_id, r.item_id)) continue;
        const expiresAt = state.seen_submissions[r.submission_id]?.expires_at ?? r.expires_at ?? payload.expires_at;
        const {answer_card: _answer, targets: _targets, ...metadata} = r;
        state.acked_items[key] = {...metadata, expires_at: expiresAt, acked_at: nowIso, answer_stored: true};
        delete state.receipts[key];
        mutated = true;
      }
    }
    for (const [key, r] of Object.entries(state.acked_items)) {
      if (!expiredOnly && r?.answer_stored && nowMs > Date.parse(r.expires_at) + MAX_CLOCK_SKEW_MS) {
        delete state.acked_items[key];
        mutated = true;
      }
    }

    for (const item of payload.items) {
      if (!record(item) || !text(item.item_id) || !text(item.event_key) || !text(item.choice_num)) {
        rejected.push({item_id: item?.item_id ?? null, event_key: item?.event_key ?? null, reason: 'malformed_item'});
        continue;
      }

      const rk = receiptKey(payload.submission_id, item.item_id);
      if (state.receipts[rk]) {
        already_terminal.push(state.receipts[rk]);
        continue;
      }
      if (state.acked_items[rk]) {
        already_terminal.push(state.acked_items[rk]);
        continue;
      }

      const existingClaim = state.claims[item.event_key];

      // Shared live inbox validation used for BOTH new claims and resumed `claimed` items.
      const validateLiveItem = () => {
        const resolved = resolveCardInInbox(inbox, item.event_key);
        if (!resolved.found) return {ok: false, reason: 'not_in_open_queues'};
        if (resolved.conflict) return {ok: false, reason: `read_only_card:${resolved.conflict}`};

        const classified = classifyWebCard(resolved.item, {inbox});
        if (classified.read_only) return {ok: false, reason: `read_only_card:${classified.read_only_reason}`};
        if (classified.presentation_digest !== item.presentation_digest) return {ok: false, reason: 'presentation_digest_mismatch'};

        const liveOwner = classified.routing.owner_thread_id;
        if (item.owner_thread_id && item.owner_thread_id !== liveOwner) return {ok: false, reason: 'owner_thread_id_mismatch'};
        const liveHeadSha = resolved.item.head_sha ?? resolved.item.target_commit ?? null;
        if (classified.is_upgrade) {
          if (!normalizeCommitSha(item.expected_head_sha) || !commitMatches(item.expected_head_sha, liveHeadSha)) {
            return {ok: false, reason: 'stale_head_sha'};
          }
        } else if (item.expected_head_sha !== undefined && item.expected_head_sha !== null &&
            liveHeadSha !== item.expected_head_sha) {
          return {ok: false, reason: 'stale_head_sha'};
        }
        if (item.expected_revision_ids !== undefined && item.expected_revision_ids !== null &&
            !sameVersion('revision_ids', resolved.item.revision_ids ?? null, item.expected_revision_ids)) {
          return {ok: false, reason: 'stale_revision_ids'};
        }
        const rawChoice = String(item.choice_num).trim();
        const concern = state.rechecks[recheckKey(item.event_key, item.presentation_digest)];
        if (rawChoice !== 'question' && (item.recheck_id ?? null) !== (concern?.id ?? null))
          return {ok:false,reason:'decision_recheck_required'};
        let chosenOpt;
        if (rawChoice === 'question') {
          if (!text(item.note) || item.edited_draft != null) return {ok: false, reason: 'invalid_question'};
          const about = item.about_choice_num;
          const context = classified.options.find(o => o.num === about);
          if (about != null && !context) return {ok: false, reason: 'invalid_question_context'};
          chosenOpt = {num: 'question', label: '提问', action: 'answer_only'};
          return {ok: true, queue: resolved.queue, classified, liveOwner, liveHeadSha, chosenOpt,
            question: true, context: context ? {num: context.num, label: context.label} : null};
        }
        if (rawChoice === 'custom') {
          if (!text(item.note)) return {ok: false, reason: 'custom_choice_requires_note'};
          chosenOpt = {num: 'custom', label: '自定义指令（见备注）', action: 'custom_note'};
        } else {
          chosenOpt = classified.options.find(o => o.num === rawChoice);
          if (!chosenOpt) return {ok: false, reason: `invalid_choice_num:${item.choice_num}`};
        }
        let bundleTargets = null;
        let bundleReply = null;
        if (classified.has_bundled_routing_targets) {
          const bRes = resolveBundleChoice(classified.effective_display.routing_targets, rawChoice, item.note, {
            maintThreadId: liveOwner,
            hubThreadId: expectedHubThreadId
          });
          if (!bRes.ok) return {ok: false, reason: bRes.reason};
          bundleTargets = bRes.targets;
          bundleReply = bRes.bundle_reply;
        }
        return {ok: true, queue: resolved.queue, classified, liveOwner, liveHeadSha, chosenOpt, bundleTargets, bundleReply};
      };

      // Case A: Resuming our own existing claim (crash recovery before/after owner send).
      if (existingClaim && existingClaim.submission_id === payload.submission_id && existingClaim.item_id === item.item_id) {
        const targetEntries = record(existingClaim.targets) ? Object.values(existingClaim.targets) : [];
        const sendingTargets = targetEntries.filter(t => t.status === 'sending');
        const forwardedTargets = targetEntries.filter(t => t.status === 'forwarded');
        const pendingTargets = targetEntries.filter(t => t.status === 'pending');

        if (existingClaim.status === 'sending' || sendingTargets.length > 0 || (v.expired && forwardedTargets.length > 0)) {
          reconcile_sending.push({
            submission_id: payload.submission_id,
            item_id: item.item_id,
            event_key: item.event_key,
            owner_thread_id: existingClaim.owner_thread_id,
            client_request_id: existingClaim.client_request_id,
            protocol: existingClaim.protocol ?? null,
            is_upgrade: Boolean(existingClaim.is_upgrade),
            sending_targets: sendingTargets,
            forwarded_targets: forwardedTargets,
            pending_targets: pendingTargets,
            expired: v.expired,
            choice_num: item.choice_num,
            choice_action: existingClaim.choice_action ?? null,
            note: item.note ?? null,
            edited_draft: item.edited_draft ?? null
          });
          continue;
        }
        if (existingClaim.status === 'claimed') {
          // Only an already verified, non-authorizing question can resume
          // after expiry or source drift. It cannot acquire action targets.
          if (existingClaim.choice_num === 'question') {
            claimed.push({...existingClaim, resumed: true});
            continue;
          }
          if (v.expired) {
            delete state.claims[item.event_key];
            const rec = recordReceipt(item, 'conflict', 'claim_expired_before_forward', {
              ...(record(existingClaim.targets) && Object.keys(existingClaim.targets).length > 0 ? {targets: existingClaim.targets} : {}),
              expected_head_sha: existingClaim.expected_head_sha ?? null,
              presentation_digest: existingClaim.presentation_digest ?? null
            });
            rejected.push(rec);
            continue;
          }
          // Re-validate against live inbox before allowing a resumed claim to proceed to forward!
          const liveCheck = validateLiveItem();
          if (!liveCheck.ok) {
            delete state.claims[item.event_key];
            const rec = recordReceipt(item, 'conflict', liveCheck.reason, {
              ...(record(existingClaim.targets) && Object.keys(existingClaim.targets).length > 0 ? {targets: existingClaim.targets} : {}),
              expected_head_sha: existingClaim.expected_head_sha ?? null,
              presentation_digest: existingClaim.presentation_digest ?? null
            });
            rejected.push(rec);
            continue;
          }
          if (existingClaim.can_recheck) {
            existingClaim.can_recheck = false;
            mutated = true;
          }
          claimed.push({...existingClaim, resumed: true});
          continue;
        }
      }

      // Case B: Batch arrived expired before any claim existed -> write durable conflict receipt so Command Center unlocks!
      if (v.expired) {
        const rec = recordReceipt(item, 'conflict', 'submission_expired_before_claim');
        rejected.push(rec);
        continue;
      }

      // Case C: Another active submission already claimed this event_key.
      if (existingClaim) {
        const rec = recordReceipt(item, 'conflict', `already_claimed_by_${existingClaim.submission_id}`);
        rejected.push(rec);
        continue;
      }

      // Case D: Validate against live decision-inbox.json.
      const liveCheck = validateLiveItem();
      if (!liveCheck.ok) {
        const rec = recordReceipt(item, 'conflict', liveCheck.reason);
        rejected.push(rec);
        continue;
      }

      const targetsMap = {};
      if (liveCheck.question) {
        // No targets. The Hub answers in Command Center without routing a decision.
      } else if (liveCheck.bundleTargets) {
        for (const t of liveCheck.bundleTargets) {
          targetsMap[t.target_key] = {
            target_key: t.target_key,
            thread_id: t.thread_id,
            role: t.role,
            routing_mode: t.routing_mode,
            member_id: t.member_id,
            ...(t.slot ? {slot: t.slot} : {}),
            choice: t.choice,
            action: t.action,
            target_role: t.target_role,
            business_owner_thread_id: t.business_owner_thread_id,
            maintenance_thread_id: t.maintenance_thread_id,
            options: t.options,
            client_request_id: `blocked-bundle:${item.event_key}:${t.member_id}:${t.choice}`,
            status: t.thread_id === null ? 'skipped' : 'pending',
            ...(t.thread_id === null ? {reason: 'defer_no_dispatch', recorded_at: nowIso} : {})
          };
        }
      } else {
        for (const t of liveCheck.classified.targets ?? []) {
          targetsMap[t.target_key] = {
            target_key: t.target_key,
            thread_id: t.thread_id,
            role: t.role,
            client_request_id: `web-forward:${item.item_id}:${sha256Hex(t.target_key).slice(0, 12)}`,
            status: 'pending'
          };
        }
      }

      const claimObj = {
        submission_id: payload.submission_id,
        item_id: item.item_id,
        event_key: item.event_key,
        queue: liveCheck.queue,
        kind: liveCheck.classified.routing.kind,
        protocol: liveCheck.question ? 'answer-card' : (liveCheck.classified.protocol ?? null),
        is_upgrade: !liveCheck.question && Boolean(liveCheck.classified.is_upgrade),
        source_title: liveCheck.classified.effective_display.title,
        ...(item.recheck_supported===true && !liveCheck.question && cfg.features?.decision_recheck?.enabled===true
          ? {requires_sending:true, can_recheck:true} : {}),
        ...(item.recheck_id && !liveCheck.question ? {
          recheck_id:item.recheck_id,
          recheck_context:state.rechecks[recheckKey(item.event_key,item.presentation_digest)]
        } : {}),
        ...(liveCheck.question ? {about_choice: liveCheck.context, previous_answer: item.previous_answer ?? null} : {}),
        owner_thread_id: liveCheck.liveOwner,
        expected_head_sha: liveCheck.liveHeadSha ?? item.expected_head_sha ?? null,
        ...(liveCheck.bundleReply ? {bundle_reply: liveCheck.bundleReply} : {}),
        targets: targetsMap,
        presentation_digest: liveCheck.classified.presentation_digest,
        choice_num: liveCheck.chosenOpt.num,
        choice_label: liveCheck.chosenOpt.label,
        choice_action: liveCheck.chosenOpt.action ?? null,
        note: text(item.note) ? item.note.trim() : null,
        edited_draft: typeof item.edited_draft === 'string' ? item.edited_draft : null,
        client_request_id: `web-forward:${item.item_id}`,
        status: 'claimed',
        claimed_at: nowIso,
        expires_at: payload.expires_at
      };
      state.claims[item.event_key] = claimObj;
      claimed.push({...claimObj, resumed: false});
      mutated = true;
    }

    if (mutated) {
      state.updated_at = nowIso;
      atomicWriteJson(statePath, state);
    }

    return {
      ok: true,
      authentic: true,
      expired: v.expired,
      submission_id: payload.submission_id,
      claimed,
      reconcile_sending,
      rejected,
      already_terminal
    };
  });
}

/**
 * Hub-side Phase 2: Transitions a claimed item (or a specific per-target recipient
 * via `targetKey` or unambiguous `targetThread`) through
 * `sending -> forwarded | settled | nonterminal | skipped | conflict`.
 * Passing `--state inconclusive` keeps `sending` locked.
 */
export function recordWebForward(instanceRoot, {submissionId, itemId, state: nextState, answer = null, targetKey = null, targetThread = null, ownerMessageId = null, reason = null, nowMs = Date.now()}) {
  if (!text(submissionId) || !text(itemId)) throw Error('submissionId and itemId are required');
  const hasTargetSelector = text(targetKey) || text(targetThread);
  if (answer !== null && (nextState !== 'nonterminal' || hasTargetSelector ||
      !record(answer) || !text(answer.tldr) || Array.from(answer.tldr.trim()).length > 95 ||
      /[\r\n]/.test(answer.tldr.trim()) ||
      (answer.details != null && (typeof answer.details !== 'string' || answer.details.length > 8000)))) {
    return {ok: false, reason: 'invalid_answer_card'};
  }
  const validStates = hasTargetSelector
    ? ['sending', 'forwarded', 'skipped', 'conflict', 'inconclusive']
    : ['sending', 'forwarded', 'settled', 'nonterminal', 'conflict', 'inconclusive'];
  if (!validStates.includes(nextState)) {
    throw Error(`Invalid state "${nextState}"; expected ${validStates.join('|')}`);
  }
  const statePath = join(instanceRoot, 'web-submission-state.json');
  const nowIso = new Date(nowMs).toISOString();

  return withLock(statePath, () => {
    const st = loadState(statePath);
    const rk = receiptKey(submissionId, itemId);
    const existingTerminal = st.receipts[rk] ?? st.acked_items[rk] ?? null;
    if (existingTerminal) {
      if (answer && !existingTerminal.answer_stored && (existingTerminal.answer_card?.tldr !== answer.tldr.trim() ||
          existingTerminal.answer_card?.details !== (answer.details?.trim() || ''))) {
        return {ok: false, already_terminal: true, reason: 'different_answer_already_recorded'};
      }
      if (hasTargetSelector || nextState === 'sending' || nextState === 'inconclusive' || existingTerminal.outcome !== nextState) {
        return {ok: false, already_terminal: true, receipt: existingTerminal};
      }
      return {ok: true, unchanged: true, receipt: existingTerminal};
    }
    const entry = Object.entries(st.claims).find(([, c]) => c.submission_id === submissionId && c.item_id === itemId);
    if (!entry) {
      throw Error(`No active claim found for ${submissionId}:${itemId}`);
    }
    const [eventKey, claim] = entry;
    const question = claim.choice_num === 'question';
    if (question && !answer && (nextState !== 'conflict' || hasTargetSelector)) {
      return {ok: false, reason: 'question_requires_answer_card'};
    }
    // The Hub can also recognize an unmarked question before any action.
    // Never let an answer conceal a prior send or release an uncertain target.
    if (answer && (!text(claim.note) || claim.status !== 'claimed' || ownerMessageId ||
        Object.values(claim.targets ?? {}).some(t => !['pending', 'skipped'].includes(t.status)))) {
      return {ok: false, reason: 'answer_requires_unsent_note'};
    }

    // Per-target state machine for multi-recipient / impacted_threads / bundled routing_targets.
    if (hasTargetSelector) {
      const targets = record(claim.targets) ? claim.targets : {};
      let tgt = null;
      if (text(targetKey)) {
        tgt = targets[targetKey.trim()] ?? null;
      } else {
        const cleanTid = targetThread.trim();
        const matches = Object.values(targets).filter(t => t.thread_id === cleanTid);
        if (matches.length > 1) {
          return {ok: false, reason: `ambiguous_target_thread:${cleanTid}`, matching_target_keys: matches.map(m => m.target_key)};
        }
        tgt = matches[0] ?? targets[`thread:${cleanTid}`] ?? null;
      }
      if (!tgt) {
        return {ok: false, reason: `unknown_target:${targetKey ?? targetThread}`};
      }
      // Never allow an already-terminal target to re-enter sending or change terminal outcome!
      if (['forwarded', 'skipped', 'conflict'].includes(tgt.status)) {
        if (nextState === tgt.status) {
          return {ok: true, unchanged: true, target: tgt, claim};
        }
        return {ok: false, target_already_terminal: true, target: tgt};
      }
      if (nextState === 'inconclusive') {
        // Require a prior active `sending` transition; never allow `pending -> inconclusive -> sending`!
        if (tgt.status !== 'sending') {
          return {ok: false, reason: 'inconclusive_requires_prior_sending', target: tgt};
        }
        tgt.last_reconcile_inconclusive_at = nowIso;
        if (reason) tgt.last_inconclusive_reason = reason;
        st.updated_at = nowIso;
        atomicWriteJson(statePath, st);
        return {ok: true, locked_in_sending: true, target: tgt, claim};
      }
      if (nextState === 'sending') {
        const expiresMs = Date.parse(claim.expires_at ?? '');
        if (tgt.status !== 'sending' && (!Number.isFinite(expiresMs) || nowMs > expiresMs)) {
          tgt.status = 'conflict';
          tgt.reason = 'claim_expired_before_target_forward';
          tgt.recorded_at = nowIso;
          st.updated_at = nowIso;
          atomicWriteJson(statePath, st);
          return {ok: false, expired: true, reason: 'claim_expired_before_target_forward', target: tgt};
        }
        tgt.status = 'sending';
        tgt.sending_started_at = tgt.sending_started_at ?? nowIso;
        st.updated_at = nowIso;
        atomicWriteJson(statePath, st);
        return {ok: true, target: tgt, claim};
      }
      if (claim.requires_sending && nextState==='forwarded' && tgt.status!=='sending')
        return {ok:false,reason:'sending_required'};
      if (nextState === 'forwarded' && tgt.status !== 'sending') {
        const expiresMs = Date.parse(claim.expires_at ?? '');
        if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
          tgt.status = 'conflict';
          tgt.reason = 'claim_expired_before_target_forward';
          tgt.recorded_at = nowIso;
          st.updated_at = nowIso;
          atomicWriteJson(statePath, st);
          return {ok: false, expired: true, reason: 'claim_expired_before_target_forward', target: tgt};
        }
      }
      tgt.status = nextState;
      tgt.owner_message_id = ownerMessageId ?? tgt.owner_message_id ?? null;
      if (reason) tgt.reason = reason;
      tgt.recorded_at = nowIso;
      st.updated_at = nowIso;
      atomicWriteJson(statePath, st);
      return {ok: true, target: tgt, claim};
    }

    const targetList = record(claim.targets) ? Object.values(claim.targets) : [];
    const unresolvedSending = targetList.filter(t => t.status === 'sending');

    if (nextState === 'inconclusive') {
      // Require an existing prior `sending` transition; NEVER let an expired `claimed` item
      // synthesize a `sending` lock via `inconclusive`!
      if (claim.status !== 'sending') {
        return {ok: false, reason: 'inconclusive_requires_prior_sending', claim};
      }
      claim.last_reconcile_inconclusive_at = nowIso;
      if (reason) claim.last_inconclusive_reason = reason;
      st.updated_at = nowIso;
      atomicWriteJson(statePath, st);
      return {ok: true, locked_in_sending: true, claim};
    }

    if (nextState === 'sending') {
      const expiresMs = Date.parse(claim.expires_at ?? '');
      if (claim.status !== 'sending' && (!Number.isFinite(expiresMs) || nowMs > expiresMs)) {
        // Never drop a claim while any per-target recipient is still locked in `sending`!
        if (unresolvedSending.length > 0) {
          return {ok: false, reason: 'unresolved_sending_targets', sending_targets: unresolvedSending};
        }
        delete st.claims[eventKey];
        const rec = {
          submission_id: submissionId,
          item_id: itemId,
          event_key: eventKey,
          outcome: 'conflict',
          owner_thread_id: claim.owner_thread_id,
          expected_head_sha: claim.expected_head_sha ?? null,
          presentation_digest: claim.presentation_digest ?? null,
          client_request_id: claim.client_request_id,
          owner_message_id: null,
          ...(targetList.length > 0 ? {targets: claim.targets} : {}),
          reason: 'claim_expired_before_forward',
          recorded_at: nowIso
        };
        st.receipts[rk] = rec;
        st.updated_at = nowIso;
        atomicWriteJson(statePath, st);
        return {ok: false, expired: true, terminal: true, receipt: rec};
      }
      claim.status = 'sending';
      claim.sending_started_at = claim.sending_started_at ?? nowIso;
      st.updated_at = nowIso;
      atomicWriteJson(statePath, st);
      return {ok: true, claim};
    }

    // NEVER allow ANY item-level finalize (including `conflict`!) while any target is still locked in `sending`!
    if (unresolvedSending.length > 0) {
      return {ok: false, reason: 'unresolved_sending_targets', sending_targets: unresolvedSending};
    }

    // NEVER allow an expired `claimed` item with NO prior pre-expiry send to produce an accepted
    // (`forwarded`/`settled`/`nonterminal`) receipt!
    if (['forwarded', 'settled', 'nonterminal'].includes(nextState)) {
      const expiresMs = Date.parse(claim.expires_at ?? '');
      const isExpired = !Number.isFinite(expiresMs) || nowMs > expiresMs;
      const hadPriorSend = claim.status === 'sending' || (targetList.length > 0 && targetList.some(t => t.status === 'forwarded'));
      if (isExpired && !hadPriorSend && !(question && answer)) {
        delete st.claims[eventKey];
        const rec = {
          submission_id: submissionId,
          item_id: itemId,
          event_key: eventKey,
          outcome: 'conflict',
          owner_thread_id: claim.owner_thread_id,
          expected_head_sha: claim.expected_head_sha ?? null,
          presentation_digest: claim.presentation_digest ?? null,
          client_request_id: claim.client_request_id,
          owner_message_id: null,
          ...(targetList.length > 0 ? {targets: claim.targets} : {}),
          reason: 'claim_expired_before_forward',
          recorded_at: nowIso
        };
        st.receipts[rk] = rec;
        st.updated_at = nowIso;
        atomicWriteJson(statePath, st);
        return {ok: false, expired: true, terminal: true, receipt: rec};
      }
    }

    // For multi-target claims, `forwarded`/`settled` requires EVERY target to be explicitly
    // finalized as `forwarded` or `skipped` (no leftover `pending` or failed `conflict` targets!).
    if (targetList.length > 1 && (nextState === 'forwarded' || nextState === 'settled')) {
      const incomplete = targetList.filter(t => t.status !== 'forwarded' && t.status !== 'skipped');
      if (incomplete.length > 0) {
        return {ok: false, reason: 'incomplete_targets', incomplete_targets: incomplete};
      }
    }

    if (claim.requires_sending && ['forwarded','settled'].includes(nextState) && claim.status!=='sending' &&
        !targetList.some(t=>t.status==='forwarded' && t.sending_started_at)) {
      return {ok:false,reason:'sending_required'};
    }
    if (claim.recheck_id && ['forwarded','settled'].includes(nextState)) {
      const key = recheckKey(eventKey,claim.presentation_digest);
      if (st.rechecks[key]?.id===claim.recheck_id) delete st.rechecks[key];
    }
    // Terminal outcome: write unbounded receipt (including per-target receipts) and release active claim lock.
    delete st.claims[eventKey];
    const rec = {
      submission_id: submissionId,
      item_id: itemId,
      event_key: eventKey,
      outcome: nextState,
      ...(answer ? {answer_card: {
        title: claim.source_title || claim.event_key,
        tldr: answer.tldr.trim(), details: answer.details?.trim() || '',
        about_choice: claim.about_choice ?? null
      }} : {}),
      owner_thread_id: claim.owner_thread_id,
      expected_head_sha: claim.expected_head_sha ?? null,
      presentation_digest: claim.presentation_digest ?? null,
      client_request_id: claim.client_request_id,
      owner_message_id: ownerMessageId ?? null,
      ...(targetList.length > 0 ? {targets: claim.targets} : {}),
      reason: reason ?? null,
      recorded_at: nowIso
    };
    st.receipts[rk] = rec;
    st.updated_at = nowIso;
    atomicWriteJson(statePath, st);
    return {ok: true, terminal: true, receipt: rec};
  });
}

export function ackWebReceipts(instanceRoot, submissionIds, {nowMs = Date.now()} = {}) {
  const ids = new Set((Array.isArray(submissionIds) ? submissionIds : [submissionIds]).filter(text));
  const statePath = join(instanceRoot, 'web-submission-state.json');
  const nowIso = new Date(nowMs).toISOString();
  return withLock(statePath, () => {
    const st = loadState(statePath);
    let removed = 0;
    for (const [k, rec] of Object.entries(st.receipts)) {
      if (ids.has(rec.submission_id)) {
        // Preserve terminal item tombstone through submission expiry (+ clock skew)
        // so acknowledging a receipt never allows reprocessing an unexpired envelope!
        const seenSub = st.seen_submissions[rec.submission_id];
        const expiresAt = seenSub?.expires_at ?? new Date(nowMs + MAX_BATCH_LIFETIME_MS).toISOString();
        st.acked_items[k] = {
          submission_id: rec.submission_id,
          item_id: rec.item_id,
          event_key: rec.event_key,
          ...(rec.reason === 'decision_recheck' ? {
            owner_thread_id: rec.owner_thread_id, concern_hash: rec.concern_hash
          } : {}),
          expected_head_sha: rec.expected_head_sha ?? null,
          presentation_digest: rec.presentation_digest ?? null,
          outcome: rec.outcome,
          ...(rec.answer_card ? {answer_card: rec.answer_card, recorded_at: rec.recorded_at} : {}),
          reason: rec.reason ?? null,
          expires_at: expiresAt,
          acked_at: nowIso
        };
        delete st.receipts[k];
        removed += 1;
      }
    }
    // Prune tombstones strictly after their submission expiry + clock skew window has passed.
    let pruned = 0;
    for (const [k, tomb] of Object.entries(st.acked_items)) {
      const expMs = Date.parse(tomb?.expires_at ?? '');
      // Answer cards must outlive a delayed first sync of an acknowledged receipt.
      if (!tomb.answer_card && Number.isFinite(expMs) && nowMs > expMs + MAX_CLOCK_SKEW_MS) {
        delete st.acked_items[k];
        pruned += 1;
      }
    }
    if (removed > 0 || pruned > 0) {
      st.updated_at = nowIso;
      atomicWriteJson(statePath, st);
    }
    return {ok: true, removed, remaining_receipts: Object.keys(st.receipts).length};
  });
}
