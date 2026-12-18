import {createHash, generateKeyPairSync, sign, verify} from 'node:crypto';
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {hasZeroChoice} from '../guards/handoff-preflight.mjs';

export const MAX_BATCH_LIFETIME_MS = 15 * 60 * 1000; // 15 minutes max signed payload lifetime
export const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000; // 2 minutes future skew tolerance

const record = v => !!v && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim().length > 0;

export const DRAFT_ALIASES = Object.freeze(['draft', 'draft_reply', 'comment_draft', 'suggested_comment']);
export const VERSION_FIELDS = Object.freeze([
  'revision', 'revision_id', 'revision_ids', 'head_sha',
  'source_head_sha', 'pr_head_at_intake', 'task_version'
]);
export const EFFECTIVE_DISPLAY_FIELDS = Object.freeze([
  'task_id', 'kind', 'badge', 'badge_tone', 'meta', 'title', 'tldr', 'question',
  'background', 'summary', 'why_now', 'prod_impact', 'review_gate',
  'recommendation', 'owner_recommendation', 'findings', 'sections',
  'charts', 'images', 'tables', 'links', 'options', 'numbered_items',
  'bundled_members', 'menu', ...DRAFT_ALIASES, 'audience', 'scope',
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
    if (DRAFT_ALIASES.some(k => item[k] != null) && !DRAFT_ALIASES.some(k => frozen[k])) {
      return {ok: false, reason: 'incomplete snapshot: missing presented draft'};
    }
    for (const key of ['audience', 'scope', 'numbered_items', 'bundled_members', 'menu']) {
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
  if (!optRes.ok) {
    return {ok: false, reason: optRes.reason, view};
  }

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
    options: optRes.options,
    menu: view.menu ?? null,
    audience: view.audience ?? null,
    scope: view.scope ?? null,
    action_deadline: view.action_deadline ?? null,
    numbered_items: view.numbered_items ?? null,
    bundled_members: view.bundled_members ?? null,
    impacted_threads: Array.isArray(view.impacted_threads) ? view.impacted_threads : []
  };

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
  return {
    ok: true,
    effective_display: effectiveDisplay,
    routing: routingAndVersions,
    options: optRes.options,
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

/**
 * Classifies whether a pending inbox card can be submitted via Command Center V1,
 * enforcing identical fail-closed rules on both Command Center submit and Hub claim.
 */
export function classifyWebCard(item, {inbox = null} = {}) {
  if (!record(item) || !text(item.event_key)) {
    return {read_only: true, read_only_reason: 'invalid_card', presentation_digest: null, effective_display: null, options: []};
  }

  let effectiveItem = item;
  let activeConflict = null;
  if (inbox) {
    const resolved = resolveCardInInbox(inbox, item.event_key);
    if (!resolved.found) {
      return {read_only: true, read_only_reason: 'not_in_open_queues', presentation_digest: null, effective_display: null, options: []};
    }
    if (resolved.conflict) {
      activeConflict = resolved.conflict;
    } else if (resolved.item) {
      effectiveItem = resolved.item;
    }
  }

  const viewRes = buildEffectiveCardView(effectiveItem);
  const baseDisplay = viewRes.ok ? viewRes.effective_display : null;
  const baseOptions = viewRes.ok ? viewRes.options : [];
  const digest = viewRes.ok ? viewRes.presentation_digest : null;
  const ownerThreadId = text(effectiveItem.owner_thread_id) ? effectiveItem.owner_thread_id.trim() : null;
  const kind = text(effectiveItem.kind) ? effectiveItem.kind.trim().toLowerCase() : '';

  const ro = reason => ({
    read_only: true,
    read_only_reason: reason,
    presentation_digest: digest,
    effective_display: baseDisplay,
    options: baseOptions,
    routing: viewRes.ok ? viewRes.routing : null
  });

  if (activeConflict) return ro(activeConflict);
  if (!ownerThreadId) return ro('missing_owner');
  if (isServiceSignalV1(effectiveItem)) return ro('service_signal_v1_use_hub');
  if (kind === 'company_signal' || kind === 'doc_comment_reply') return ro('signal_or_cross_thread_use_hub');
  if (record(effectiveItem.routing_targets) || (Array.isArray(effectiveItem.routing_targets) && effectiveItem.routing_targets.length > 0)) {
    return ro('bundled_routing_targets_use_hub');
  }
  if (isUpgradeMigrationCard(effectiveItem)) return ro('native_upgrade_proof_required');

  // Check impacted_threads across raw item and frozen snapshot/web_card.
  const impactedCandidates = [
    ...(Array.isArray(effectiveItem.impacted_threads) ? effectiveItem.impacted_threads : []),
    ...(Array.isArray(effectiveItem.presented_snapshot?.impacted_threads) ? effectiveItem.presented_snapshot.impacted_threads : []),
    ...(Array.isArray(effectiveItem.presented_snapshot?.presented_impacted_threads) ? effectiveItem.presented_snapshot.presented_impacted_threads : []),
    ...(Array.isArray(effectiveItem.web_card?.impacted_threads) ? effectiveItem.web_card.impacted_threads : [])
  ]
    .map(v => (typeof v === 'string' ? v.trim() : (record(v) && text(v.thread_id) ? v.thread_id.trim() : '')))
    .filter(Boolean);

  if (impactedCandidates.some(tid => tid !== ownerThreadId)) {
    return ro('signal_or_cross_thread_use_hub');
  }

  if (!viewRes.ok) {
    return ro(`invalid_presentation:${viewRes.reason}`);
  }

  return {
    read_only: false,
    read_only_reason: null,
    presentation_digest: digest,
    effective_display: baseDisplay,
    options: baseOptions,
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
    return {schema_version: 1, updated_at: null, claims: {}, receipts: {}, acked_items: {}, seen_submissions: {}};
  }
  const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  return {
    schema_version: 1,
    updated_at: parsed.updated_at ?? null,
    claims: record(parsed.claims) ? parsed.claims : {},
    receipts: record(parsed.receipts) ? parsed.receipts : {},
    acked_items: record(parsed.acked_items) ? parsed.acked_items : {},
    seen_submissions: record(parsed.seen_submissions) ? parsed.seen_submissions : {}
  };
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
export function claimWebBatch(instanceRoot, envelope, {nowMs = Date.now()} = {}) {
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
        if (item.expected_head_sha !== undefined && item.expected_head_sha !== null &&
            (resolved.item.head_sha ?? null) !== item.expected_head_sha) {
          return {ok: false, reason: 'stale_head_sha'};
        }
        if (item.expected_revision_ids !== undefined && item.expected_revision_ids !== null &&
            !sameVersion('revision_ids', resolved.item.revision_ids ?? null, item.expected_revision_ids)) {
          return {ok: false, reason: 'stale_revision_ids'};
        }
        const chosenOpt = classified.options.find(o => o.num === String(item.choice_num).trim());
        if (!chosenOpt) return {ok: false, reason: `invalid_choice_num:${item.choice_num}`};
        return {ok: true, queue: resolved.queue, classified, liveOwner, chosenOpt};
      };

      // Case A: Resuming our own existing claim (crash recovery before/after owner send).
      if (existingClaim && existingClaim.submission_id === payload.submission_id && existingClaim.item_id === item.item_id) {
        if (existingClaim.status === 'sending') {
          reconcile_sending.push({
            submission_id: payload.submission_id,
            item_id: item.item_id,
            event_key: item.event_key,
            owner_thread_id: existingClaim.owner_thread_id,
            client_request_id: existingClaim.client_request_id,
            expired: v.expired,
            choice_num: item.choice_num,
            note: item.note ?? null,
            edited_draft: item.edited_draft ?? null
          });
          continue;
        }
        if (existingClaim.status === 'claimed') {
          if (v.expired) {
            delete state.claims[item.event_key];
            const rec = recordReceipt(item, 'conflict', 'claim_expired_before_forward');
            rejected.push(rec);
            continue;
          }
          // Re-validate against live inbox before allowing a resumed claim to proceed to forward!
          const liveCheck = validateLiveItem();
          if (!liveCheck.ok) {
            delete state.claims[item.event_key];
            const rec = recordReceipt(item, 'conflict', liveCheck.reason);
            rejected.push(rec);
            continue;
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

      const claimObj = {
        submission_id: payload.submission_id,
        item_id: item.item_id,
        event_key: item.event_key,
        queue: liveCheck.queue,
        kind: liveCheck.classified.routing.kind,
        owner_thread_id: liveCheck.liveOwner,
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
 * Hub-side Phase 2: Transitions a claimed item `claimed -> sending` before
 * calling `t3_thread_send(mode: "queue", clientRequestId: "web-forward:<item_id>")`,
 * or settles it to terminal `forwarded | settled | conflict` with an unbounded
 * durable receipt. Passing `--state inconclusive` keeps `sending` locked.
 */
export function recordWebForward(instanceRoot, {submissionId, itemId, state: nextState, ownerMessageId = null, reason = null, nowMs = Date.now()}) {
  if (!text(submissionId) || !text(itemId)) throw Error('submissionId and itemId are required');
  if (!['sending', 'forwarded', 'settled', 'conflict', 'inconclusive'].includes(nextState)) {
    throw Error(`Invalid state "${nextState}"; expected sending|forwarded|settled|conflict|inconclusive`);
  }
  const statePath = join(instanceRoot, 'web-submission-state.json');
  const nowIso = new Date(nowMs).toISOString();

  return withLock(statePath, () => {
    const st = loadState(statePath);
    const rk = receiptKey(submissionId, itemId);
    const existingTerminal = st.receipts[rk] ?? st.acked_items[rk] ?? null;
    if (existingTerminal) {
      if (nextState === 'sending' || nextState === 'inconclusive' || existingTerminal.outcome !== nextState) {
        return {ok: false, already_terminal: true, receipt: existingTerminal};
      }
      return {ok: true, unchanged: true, receipt: existingTerminal};
    }
    const entry = Object.entries(st.claims).find(([, c]) => c.submission_id === submissionId && c.item_id === itemId);
    if (!entry) {
      throw Error(`No active claim found for ${submissionId}:${itemId}`);
    }
    const [eventKey, claim] = entry;

    if (nextState === 'inconclusive') {
      // Explicitly retain the `sending` lock when delivery evidence is inconclusive.
      claim.status = 'sending';
      claim.last_reconcile_inconclusive_at = nowIso;
      if (reason) claim.last_inconclusive_reason = reason;
      st.updated_at = nowIso;
      atomicWriteJson(statePath, st);
      return {ok: true, locked_in_sending: true, claim};
    }

    if (nextState === 'sending') {
      const expiresMs = Date.parse(claim.expires_at ?? '');
      if (claim.status !== 'sending' && (!Number.isFinite(expiresMs) || nowMs > expiresMs)) {
        delete st.claims[eventKey];
        const rec = {
          submission_id: submissionId,
          item_id: itemId,
          event_key: eventKey,
          outcome: 'conflict',
          owner_thread_id: claim.owner_thread_id,
          client_request_id: claim.client_request_id,
          owner_message_id: null,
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

    // Terminal outcome: write unbounded receipt and release active claim lock.
    delete st.claims[eventKey];
    const rec = {
      submission_id: submissionId,
      item_id: itemId,
      event_key: eventKey,
      outcome: nextState,
      owner_thread_id: claim.owner_thread_id,
      client_request_id: claim.client_request_id,
      owner_message_id: ownerMessageId ?? null,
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
          outcome: rec.outcome,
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
      if (Number.isFinite(expMs) && nowMs > expMs + MAX_CLOCK_SKEW_MS) {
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
