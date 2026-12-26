// Cross-project P2 report-digest host-pool slot allocator, two-phase publish
// gate, and reconciliation-guarded finalizer.
//
// Invariants:
// - Strict project write isolation: each project writes ONLY inside its own
//   <instance>/services/hub-digest/editions/<logical_slot>.json and reads peer
//   policy/events/editions strictly read-only.
// - Unified logical edition key: YYYYMMDD-1000 or YYYYMMDD-1800 (Asia/Shanghai).
// - Fail-closed on corrupt/unreadable peer state (`blocked_peer_unreadable`).
// - Hard anti-starvation via per-project `consecutive_missed_grants` +
//   `last_served_slot` (resetting on service or empty edition).
// - Two-phase publish gate protects own `delivered`/`awaiting_readback`/
//   `publishing` receipts BEFORE expiry checks and enforces peer in-flight &
//   minimum terminal spacing (`min_spacing_seconds`) before publishing.
// - Cancellation after publish start requires explicit proof that NEITHER
//   Web (`decision-inbox.json`) NOR native chat published.

import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync
} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';

const SLOT_RE = /^(\d{4})(\d{2})(\d{2})-(1000|1800)$/;
const EDITION_FILE_RE = /^(\d{8}-(?:1000|1800))\.json$/;

const CHARGED_STATUSES = new Set(['reserved', 'publishing', 'awaiting_readback', 'delivered']);
const IN_FLIGHT_STATUSES = new Set(['reserved', 'publishing', 'awaiting_readback']);
const RECONCILE_OWN_STATUSES = new Set(['delivered', 'awaiting_readback', 'publishing']);
const TERMINAL_NON_PUBLISH_STATUSES = new Set([
  'empty', 'deferred_pool_cap', 'deferred_spacing', 'expired_deferred', 'blocked_peer_unreadable', 'cancelled'
]);
const KNOWN_RECEIPT_STATUSES = new Set([...CHARGED_STATUSES, ...TERMINAL_NON_PUBLISH_STATUSES]);
const DELIVERED_DEDUP_STATUSES = new Set(['delivered', 'awaiting_readback', 'publishing']);
const SERVED_STATUSES = new Set(['delivered', 'awaiting_readback']);

const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim().length > 0;
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

export function parseLogicalSlot(slot) {
  if (typeof slot !== 'string') throw Error(`Invalid logical slot: ${slot}`);
  const m = slot.match(SLOT_RE);
  if (!m) throw Error(`Logical slot must match YYYYMMDD-1000 or YYYYMMDD-1800: ${slot}`);
  const [, y, mo, d, hhmm] = m;
  const hh = hhmm.slice(0, 2);
  const mm = hhmm.slice(2, 4);
  const iso = `${y}-${mo}-${d}T${hh}:${mm}:00+08:00`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw Error(`Invalid date in logical slot: ${slot}`);
  // Verify calendar rollover did not happen (e.g. Feb 30).
  const check = new Date(ms + 8 * 3600 * 1000);
  const cy = String(check.getUTCFullYear()).padStart(4, '0');
  const cmo = String(check.getUTCMonth() + 1).padStart(2, '0');
  const cd = String(check.getUTCDate()).padStart(2, '0');
  if (cy !== y || cmo !== mo || cd !== d) throw Error(`Non-existent calendar date in logical slot: ${slot}`);
  return {slot, year: y, month: mo, day: d, hhmm, iso, ms};
}

export function nextLogicalSlot(slot) {
  const parsed = parseLogicalSlot(slot);
  if (parsed.hhmm === '1000') return `${parsed.year}${parsed.month}${parsed.day}-1800`;
  const utcDay = Date.UTC(Number(parsed.year), Number(parsed.month) - 1, Number(parsed.day)) + 86400 * 1000;
  const d = new Date(utcDay);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${mo}${day}-1000`;
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), {recursive: true});
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
  renameSync(tmp, filePath);
}

function withPoolLock(hostPoolId, lockDir, fn, {staleMs = 60000, waitMs = 10000} = {}) {
  const safePool = String(hostPoolId).replace(/[^a-zA-Z0-9._-]/g, '_');
  const dir = lockDir ? resolve(lockDir) : tmpdir();
  mkdirSync(dir, {recursive: true});
  const lockPath = join(dir, `t3-digest-pool-${safePool}.lock`);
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
      if (Date.now() >= deadline) throw Error(`Timed out acquiring host-pool lock: ${lockPath}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}

function readJsonStrict(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function parsePolicyPeers(data, projectId, root, policyPath) {
  if (!Array.isArray(data.host_pool_peers)) {
    return {ok: false, error: `Missing or non-array host_pool_peers in ${policyPath}`};
  }
  if (data.host_pool_peers.length === 0) {
    return {ok: false, error: `Empty host_pool_peers in ${policyPath}`};
  }
  const seenPeers = new Set();
  const seenRoots = new Set();
  const normalizedPeers = [];
  for (const p of data.host_pool_peers) {
    if (!record(p) || !text(p.id) || !text(p.root)) {
      return {ok: false, error: `Invalid host_pool_peers entry in ${policyPath}`};
    }
    const pid = p.id.trim();
    const proot = resolve(p.root);
    if (pid === projectId || proot === root || seenPeers.has(pid) || seenRoots.has(proot)) {
      return {ok: false, error: `Duplicate or self-referencing host_pool_peers entry "${pid}" in ${policyPath}`};
    }
    seenPeers.add(pid);
    seenRoots.add(proot);
    normalizedPeers.push({id: pid, root: proot});
  }
  return {ok: true, peers: normalizedPeers};
}

function loadPolicy(instanceRoot, {allowPeerError = false} = {}) {
  const root = resolve(instanceRoot);
  const policyPath = join(root, 'services', 'hub-digest', 'policy.json');
  const data = readJsonStrict(policyPath);
  if (!record(data)) throw Error(`Invalid policy.json: ${policyPath}`);
  if (!text(data.host_pool_id)) throw Error(`Missing host_pool_id in ${policyPath}`);
  if (!Number.isInteger(data.host_pool_cap) || data.host_pool_cap < 1) {
    throw Error(`Invalid host_pool_cap in ${policyPath}`);
  }
  const deliveryOffset = data.delivery_offset_minutes ?? 0;
  const minSpacing = data.min_spacing_seconds ?? 180;
  const slotExpiry = data.slot_expiry_minutes ?? 90;
  if (!Number.isInteger(deliveryOffset) || deliveryOffset < 0) {
    throw Error(`Invalid delivery_offset_minutes in ${policyPath}`);
  }
  if (!Number.isFinite(minSpacing) || minSpacing < 0) {
    throw Error(`Invalid min_spacing_seconds in ${policyPath}`);
  }
  if (!Number.isFinite(slotExpiry) || slotExpiry <= 0) {
    throw Error(`Invalid slot_expiry_minutes in ${policyPath}`);
  }
  const projectId = text(data.project_id) ? data.project_id.trim() : basename(root);
  const peerResult = parsePolicyPeers(data, projectId, root, policyPath);
  if (!peerResult.ok && !allowPeerError) {
    throw Error(peerResult.error);
  }
  return {
    ...data,
    project_id: projectId,
    host_pool_id: data.host_pool_id.trim(),
    host_pool_cap: data.host_pool_cap,
    delivery_offset_minutes: deliveryOffset,
    min_spacing_seconds: minSpacing,
    slot_expiry_minutes: slotExpiry,
    host_pool_peers: peerResult.ok ? peerResult.peers : [],
    _peer_membership_error: peerResult.ok ? null : peerResult.error
  };
}

function poolMemberSignature(policy, instanceRoot) {
  return [
    `${policy.project_id}:${resolve(instanceRoot)}`,
    ...policy.host_pool_peers.map(p => `${p.id}:${resolve(p.root)}`)
  ].sort();
}

function validatePeerPolicy(ownPolicy, ownRoot, peer) {
  const peerPolicy = loadPolicy(peer.root);
  if (peerPolicy.project_id !== peer.id) {
    throw Error(`Peer ${peer.id} project_id mismatch: ${peerPolicy.project_id} !== ${peer.id}`);
  }
  if (peerPolicy.host_pool_id !== ownPolicy.host_pool_id) {
    throw Error(`Peer ${peer.id} host_pool_id mismatch: ${peerPolicy.host_pool_id} !== ${ownPolicy.host_pool_id}`);
  }
  if (peerPolicy.host_pool_cap !== ownPolicy.host_pool_cap) {
    throw Error(`Peer ${peer.id} host_pool_cap mismatch: ${peerPolicy.host_pool_cap} !== ${ownPolicy.host_pool_cap}`);
  }
  const ownSig = poolMemberSignature(ownPolicy, ownRoot);
  const peerSig = poolMemberSignature(peerPolicy, peer.root);
  if (ownSig.length !== peerSig.length || ownSig.some((v, i) => v !== peerSig[i])) {
    throw Error(`Peer ${peer.id} host_pool_peers membership mismatch with ${ownPolicy.project_id}`);
  }
  return peerPolicy;
}

function validateReceiptShape(data, filePath) {
  if (!record(data)) throw Error(`Receipt must be an object: ${filePath}`);
  if (!text(data.status) || !KNOWN_RECEIPT_STATUSES.has(data.status)) {
    throw Error(`Receipt has unknown or invalid status "${data.status}": ${filePath}`);
  }
  if (!Number.isInteger(data.allocated_count) || data.allocated_count < 0) {
    throw Error(`Receipt missing valid non-negative integer allocated_count: ${filePath}`);
  }
  if (data.selected_revisions !== undefined) {
    if (!record(data.selected_revisions) ||
        Object.entries(data.selected_revisions).some(([k, v]) => !text(k) || (v !== null && !text(v)))) {
      throw Error(`Receipt has invalid selected_revisions: ${filePath}`);
    }
  }
  if (CHARGED_STATUSES.has(data.status)) {
    if (data.allocated_count < 1) {
      throw Error(`Charged receipt status "${data.status}" must have allocated_count >= 1: ${filePath}`);
    }
    if (!Array.isArray(data.selected_keys) || !data.selected_keys.every(text)) {
      throw Error(`Charged receipt missing valid selected_keys array: ${filePath}`);
    }
    const trimmedKeys = data.selected_keys.map(k => k.trim());
    if (new Set(trimmedKeys).size !== trimmedKeys.length || trimmedKeys.length !== data.allocated_count) {
      throw Error(`Charged receipt selected_keys inconsistent with allocated_count: ${filePath}`);
    }
    if (data.selected_revisions !== undefined) {
      const keySet = new Set(trimmedKeys);
      for (const revKey of Object.keys(data.selected_revisions)) {
        if (!keySet.has(revKey.trim())) {
          throw Error(`Charged receipt selected_revisions key "${revKey}" missing from selected_keys: ${filePath}`);
        }
      }
    }
    if (data.status === 'delivered' && !Number.isFinite(Date.parse(data.published_at))) {
      throw Error(`Delivered receipt missing valid published_at: ${filePath}`);
    }
  } else {
    if (data.allocated_count !== 0) {
      throw Error(`Non-charged receipt status "${data.status}" must have allocated_count === 0: ${filePath}`);
    }
    if (data.selected_keys !== undefined && (!Array.isArray(data.selected_keys) || data.selected_keys.length !== 0)) {
      throw Error(`Non-charged receipt must not carry non-empty selected_keys: ${filePath}`);
    }
    if (data.selected_revisions !== undefined && Object.keys(data.selected_revisions).length !== 0) {
      throw Error(`Non-charged receipt must not carry non-empty selected_revisions: ${filePath}`);
    }
  }
  return data;
}

function readEditionReceiptIfExists(editionsDir, slot) {
  const path = join(editionsDir, `${slot}.json`);
  try {
    const data = readJsonStrict(path);
    return validateReceiptShape(data, path);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function unpackRevisionTokens(revisionKey) {
  if (!text(revisionKey)) return [];
  const trimmed = revisionKey.trim();
  if (trimmed.startsWith('revision_ids:')) {
    try {
      const arr = JSON.parse(trimmed.slice('revision_ids:'.length));
      if (Array.isArray(arr) && arr.length > 0 && arr.every(text)) {
        return arr.map(s => `rev:${s.trim()}`);
      }
    } catch {
      // Fall through to literal token below.
    }
  }
  if (trimmed.startsWith('revision_id:')) {
    return [`rev:${trimmed.slice('revision_id:'.length).trim()}`];
  }
  return [trimmed];
}

function recordDeliveredRevision(map, eventKey, revisionKey) {
  const key = eventKey.trim();
  let state = map.get(key);
  if (!state) {
    state = {any: false, tokens: new Set()};
    map.set(key, state);
  }
  state.any = true;
  for (const tok of unpackRevisionTokens(revisionKey)) {
    state.tokens.add(tok);
  }
}

function candidateRevisionId(item) {
  if (Array.isArray(item.revision_ids)) {
    const ids = [...new Set(item.revision_ids.filter(text).map(s => s.trim()))].sort();
    if (ids.length > 0) return `revision_ids:${JSON.stringify(ids)}`;
  }
  if (text(item.revision_id)) return `revision_id:${item.revision_id.trim()}`;
  if (text(item.revision)) return `revision:${item.revision.trim()}`;
  if (text(item.version)) return `version:${item.version.trim()}`;
  if (text(item.content_hash)) return `content_hash:${item.content_hash.trim()}`;
  return null;
}

function isDeliveredCandidate(item, deliveredRevisions) {
  const state = deliveredRevisions.get(item.event_key);
  if (!state || !state.any) return false;
  if (item._revision_key !== null) {
    const tokens = unpackRevisionTokens(item._revision_key);
    if (tokens.length > 0) return tokens.every(tok => state.tokens.has(tok));
  }
  return true;
}

function scanPriorEditions(editionsDir, currentSlot) {
  let entries;
  try {
    entries = readdirSync(editionsDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {consecutive_missed_grants: 0, last_served_slot: '', delivered_revisions: new Map()};
    }
    throw err;
  }
  const priorSlots = [];
  for (const name of entries) {
    const m = name.match(EDITION_FILE_RE);
    if (!m) continue;
    const slotKey = m[1];
    if (slotKey < currentSlot) priorSlots.push({slotKey, file: join(editionsDir, name)});
  }
  priorSlots.sort((a, b) => cmpStr(b.slotKey, a.slotKey)); // reverse chronological

  let consecutiveMissed = 0;
  let countingMissed = true;
  let lastServedSlot = '';
  const deliveredRevisions = new Map();

  for (const {slotKey, file} of priorSlots) {
    const r = validateReceiptShape(readJsonStrict(file), file);
    if (DELIVERED_DEDUP_STATUSES.has(r.status)) {
      const seenInReceipt = new Set();
      if (record(r.selected_revisions)) {
        for (const [k, rev] of Object.entries(r.selected_revisions)) {
          if (text(k)) {
            recordDeliveredRevision(deliveredRevisions, k, rev);
            seenInReceipt.add(k.trim());
          }
        }
      }
      if (Array.isArray(r.selected_keys)) {
        for (const k of r.selected_keys) {
          if (text(k) && !seenInReceipt.has(k.trim())) {
            recordDeliveredRevision(deliveredRevisions, k, null);
          }
        }
      }
    }
    const served = r.allocated_count > 0 && SERVED_STATUSES.has(r.status);
    if (!lastServedSlot && served) lastServedSlot = slotKey;
    if (countingMissed) {
      if (r.allocated_count > 0) {
        countingMissed = false;
      } else if (r.deferred_without_grant === true || (Number.isInteger(r.eligible_count) && r.eligible_count > 0)) {
        consecutiveMissed++;
      } else {
        countingMissed = false;
      }
    }
  }
  return {
    consecutive_missed_grants: consecutiveMissed,
    last_served_slot: lastServedSlot,
    delivered_revisions: deliveredRevisions
  };
}

function validateRawItemArray(arr, sourceLabel) {
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!record(item) || !text(item.event_key)) {
      throw Error(`Invalid digest event entry at index ${i} in ${sourceLabel}: expected object with non-empty event_key`);
    }
  }
  return arr;
}

function extractRawItems(payload, sourceLabel = 'event payload') {
  if (Array.isArray(payload)) return validateRawItemArray(payload, sourceLabel);
  if (record(payload)) {
    const hasItems = Object.prototype.hasOwnProperty.call(payload, 'items');
    const hasCandidates = Object.prototype.hasOwnProperty.call(payload, 'candidates');
    if (hasItems && hasCandidates) {
      throw Error(`Invalid digest event container in ${sourceLabel}: cannot specify both items and candidates`);
    }
    if (hasItems) {
      if (!Array.isArray(payload.items)) {
        throw Error(`Invalid digest event container in ${sourceLabel}: items must be an array`);
      }
      return validateRawItemArray(payload.items, sourceLabel);
    }
    if (hasCandidates) {
      if (!Array.isArray(payload.candidates)) {
        throw Error(`Invalid digest event container in ${sourceLabel}: candidates must be an array`);
      }
      return validateRawItemArray(payload.candidates, sourceLabel);
    }
    if (text(payload.event_key)) return [payload];
  }
  throw Error(`Invalid digest event payload in ${sourceLabel}: expected array, {items:[...]}, {candidates:[...]}, or object with non-empty event_key`);
}

function normalizeCandidate(item) {
  if (!record(item) || !text(item.event_key)) return null;
  if (item.delivered === true || item.status === 'delivered' || item.status === 'superseded') return null;
  const pr = Number.isFinite(Number(item.priority_rank)) ? Number(item.priority_rank) : 2;
  const tsRaw = item.received_at ?? item.created_at ?? '1970-01-01T00:00:00Z';
  const tsMs = Date.parse(tsRaw);
  const receivedMs = Number.isFinite(tsMs) ? tsMs : 0;
  return {
    ...item,
    event_key: item.event_key.trim(),
    priority_rank: pr,
    received_at: new Date(receivedMs).toISOString(),
    _received_ms: receivedMs,
    _revision_key: candidateRevisionId(item)
  };
}

function normalizeCandidateList(rawItems, deliveredRevisions, {preserveOrder = false} = {}) {
  if (preserveOrder) {
    const seen = new Set();
    const out = [];
    for (const raw of rawItems) {
      const item = normalizeCandidate(raw);
      if (!item) continue;
      if (isDeliveredCandidate(item, deliveredRevisions) || seen.has(item.event_key)) continue;
      seen.add(item.event_key);
      out.push({...item, _ranked_idx: out.length});
    }
    return out;
  }
  const byKey = new Map();
  for (const raw of rawItems) {
    const item = normalizeCandidate(raw);
    if (!item || isDeliveredCandidate(item, deliveredRevisions)) continue;
    const prev = byKey.get(item.event_key);
    if (!prev || item._received_ms > prev._received_ms ||
        (item._received_ms === prev._received_ms && item.priority_rank < prev.priority_rank)) {
      byKey.set(item.event_key, item);
    }
  }
  const out = [...byKey.values()];
  out.sort((a, b) =>
    (a.priority_rank - b.priority_rank) ||
    (a._received_ms - b._received_ms) ||
    cmpStr(a.event_key, b.event_key)
  );
  return out.map((item, idx) => ({...item, _ranked_idx: idx}));
}

function readEventsDir(eventsDir, deliveredRevisions) {
  let names;
  try {
    names = readdirSync(eventsDir).filter(n => n.endsWith('.json')).sort();
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const raw = [];
  for (const name of names) {
    const full = join(eventsDir, name);
    const data = readJsonStrict(full);
    raw.push(...extractRawItems(data, full));
  }
  return normalizeCandidateList(raw, deliveredRevisions, {preserveOrder: false});
}

function parseNowMs(now) {
  const iso = now ?? new Date().toISOString();
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw Error(`Invalid --now timestamp: ${now}`);
  return {nowIso: new Date(ms).toISOString(), nowMs: ms};
}

function stripInternal(item) {
  const {_received_ms: _ignoreMs, _revision_key: _ignoreRev, _ranked_idx: _ignoreIdx, ...rest} = item;
  return rest;
}

export function allocateDigestSlot({instanceRoot, slot, ranked = null, now = null, lockDir = null}) {
  const root = resolve(instanceRoot);
  const parsedSlot = parseLogicalSlot(slot);
  const {nowIso, nowMs} = parseNowMs(now);
  const policy = loadPolicy(root, {allowPeerError: true});
  const digestDir = join(root, 'services', 'hub-digest');
  const editionsDir = join(digestDir, 'editions');
  const eventsDir = join(digestDir, 'events');
  const ownReceiptPath = join(editionsDir, `${slot}.json`);

  return withPoolLock(policy.host_pool_id, lockDir, () => {
    // 1. Own existing-receipt guard FIRST (before window, expiry, or peer scans!)
    const existingOwn = readEditionReceiptIfExists(editionsDir, slot);
    if (existingOwn) {
      if (RECONCILE_OWN_STATUSES.has(existingOwn.status)) {
        return {
          ok: true,
          allow_publish: false,
          status: 'reconcile_required',
          slot,
          project_id: policy.project_id,
          allocated_cap: 0,
          selected_keys: [],
          selected_items: [],
          existing_receipt: existingOwn
        };
      }
      if (TERMINAL_NON_PUBLISH_STATUSES.has(existingOwn.status)) {
        return {
          ok: true,
          allow_publish: false,
          status: 'already_finalized_for_slot',
          slot,
          project_id: policy.project_id,
          allocated_cap: 0,
          selected_keys: [],
          selected_items: [],
          existing_receipt: existingOwn
        };
      }
      if (existingOwn.status === 'reserved') {
        return {
          ok: true,
          allow_publish: false,
          status: 'already_reserved',
          slot,
          project_id: policy.project_id,
          allocated_cap: existingOwn.allocated_count,
          selected_keys: existingOwn.selected_keys ?? [],
          selected_items: [],
          existing_receipt: existingOwn
        };
      }
    }

    // 2. Window check
    const windowStartMs = parsedSlot.ms + policy.delivery_offset_minutes * 60_000;
    const expiryMs = parsedSlot.ms + policy.slot_expiry_minutes * 60_000;
    if (nowMs < windowStartMs) {
      return {
        ok: true,
        allow_publish: false,
        status: 'before_window',
        slot,
        project_id: policy.project_id,
        window_start: new Date(windowStartMs).toISOString(),
        allocated_cap: 0,
        selected_keys: [],
        selected_items: [],
        overflow_count: 0,
        rearm_next_slot: false
      };
    }

    // 3. Scan own prior editions & normalize own eligible candidates (revision-aware receipt dedup)
    const ownHistory = scanPriorEditions(editionsDir, slot);
    const eligible = ranked !== null && ranked !== undefined
      ? normalizeCandidateList(extractRawItems(ranked, 'ranked'), ownHistory.delivered_revisions, {preserveOrder: true})
      : readEventsDir(eventsDir, ownHistory.delivered_revisions);

    // 3b. Validate own host-pool membership BEFORE empty/expiry/allocation (fail closed!)
    if (policy._peer_membership_error || policy.host_pool_peers.length === 0) {
      const nextSlot = nextLogicalSlot(slot);
      const errDetail = policy._peer_membership_error || `Empty host_pool_peers for ${policy.project_id}`;
      const receipt = {
        schema_version: 1,
        project_id: policy.project_id,
        host_pool_id: policy.host_pool_id,
        slot,
        status: 'blocked_peer_unreadable',
        allocated_count: 0,
        selected_keys: [],
        eligible_count: eligible.length,
        deferred_without_grant: eligible.length > 0,
        consecutive_missed_grants: ownHistory.consecutive_missed_grants,
        last_served_slot: ownHistory.last_served_slot,
        blocking_peer: policy.project_id,
        error_detail: errDetail,
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, receipt);
      return {
        ok: true,
        allow_publish: false,
        status: 'blocked_peer_unreadable',
        slot,
        project_id: policy.project_id,
        allocated_cap: 0,
        selected_keys: [],
        selected_items: [],
        overflow_count: eligible.length,
        rearm_next_slot: true,
        next_slot: nextSlot,
        blocking_peer: policy.project_id,
        error_detail: errDetail,
        receipt
      };
    }

    if (eligible.length === 0) {
      const receipt = {
        schema_version: 1,
        project_id: policy.project_id,
        host_pool_id: policy.host_pool_id,
        slot,
        status: 'empty',
        allocated_count: 0,
        selected_keys: [],
        eligible_count: 0,
        deferred_without_grant: false,
        consecutive_missed_grants: ownHistory.consecutive_missed_grants,
        last_served_slot: ownHistory.last_served_slot,
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, receipt);
      return {
        ok: true,
        allow_publish: false,
        status: 'empty',
        slot,
        project_id: policy.project_id,
        allocated_cap: 0,
        selected_keys: [],
        selected_items: [],
        overflow_count: 0,
        rearm_next_slot: false,
        receipt
      };
    }

    // 4. Expiry check at allocation time (only when own receipt does not yet exist)
    if (nowMs > expiryMs) {
      const nextSlot = nextLogicalSlot(slot);
      const receipt = {
        schema_version: 1,
        project_id: policy.project_id,
        host_pool_id: policy.host_pool_id,
        slot,
        status: 'expired_deferred',
        allocated_count: 0,
        selected_keys: [],
        eligible_count: eligible.length,
        deferred_without_grant: true,
        consecutive_missed_grants: ownHistory.consecutive_missed_grants,
        last_served_slot: ownHistory.last_served_slot,
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, receipt);
      return {
        ok: true,
        allow_publish: false,
        status: 'expired_deferred',
        slot,
        project_id: policy.project_id,
        allocated_cap: 0,
        selected_keys: [],
        selected_items: [],
        overflow_count: eligible.length,
        rearm_next_slot: true,
        next_slot: nextSlot,
        receipt
      };
    }

    // 5. Read all host-pool peers strictly read-only (fail closed on any unreadable/corrupt/mismatched peer!)
    let peerUsed = 0;
    const unrunNonemptyPeers = [];
    for (const peer of policy.host_pool_peers) {
      try {
        validatePeerPolicy(policy, root, peer);
        const peerEditionsDir = join(peer.root, 'services', 'hub-digest', 'editions');
        const peerEventsDir = join(peer.root, 'services', 'hub-digest', 'events');
        const peerSlotReceipt = readEditionReceiptIfExists(peerEditionsDir, slot);
        const peerHistory = scanPriorEditions(peerEditionsDir, slot);
        const peerItems = readEventsDir(peerEventsDir, peerHistory.delivered_revisions);
        if (peerSlotReceipt) {
          if (CHARGED_STATUSES.has(peerSlotReceipt.status)) {
            peerUsed += peerSlotReceipt.allocated_count;
          }
        } else if (peerItems.length > 0) {
          unrunNonemptyPeers.push({
            project_id: peer.id,
            consecutive_missed_grants: peerHistory.consecutive_missed_grants,
            last_served_slot: peerHistory.last_served_slot,
            items: peerItems,
            best_priority_rank: peerItems[0].priority_rank,
            oldest_received_ms: peerItems[0]._received_ms
          });
        }
      } catch (err) {
        const nextSlot = nextLogicalSlot(slot);
        const receipt = {
          schema_version: 1,
          project_id: policy.project_id,
          host_pool_id: policy.host_pool_id,
          slot,
          status: 'blocked_peer_unreadable',
          allocated_count: 0,
          selected_keys: [],
          eligible_count: eligible.length,
          deferred_without_grant: true,
          consecutive_missed_grants: ownHistory.consecutive_missed_grants,
          last_served_slot: ownHistory.last_served_slot,
          blocking_peer: peer.id,
          error_detail: err.message,
          updated_at: nowIso
        };
        atomicWriteJson(ownReceiptPath, receipt);
        return {
          ok: true,
          allow_publish: false,
          status: 'blocked_peer_unreadable',
          slot,
          project_id: policy.project_id,
          allocated_cap: 0,
          selected_keys: [],
          selected_items: [],
          overflow_count: eligible.length,
          rearm_next_slot: true,
          next_slot: nextSlot,
          blocking_peer: peer.id,
          error_detail: err.message,
          receipt
        };
      }
    }

    // 6. Fair Round-1 + Round-2 allocation with hard anti-starvation
    const remainingPool = Math.max(0, policy.host_pool_cap - peerUsed);
    const selfContender = {
      project_id: policy.project_id,
      consecutive_missed_grants: ownHistory.consecutive_missed_grants,
      last_served_slot: ownHistory.last_served_slot,
      items: eligible,
      best_priority_rank: eligible[0].priority_rank,
      oldest_received_ms: eligible[0]._received_ms
    };
    const contenders = [selfContender, ...unrunNonemptyPeers];
    contenders.sort((a, b) =>
      (b.consecutive_missed_grants - a.consecutive_missed_grants) ||
      cmpStr(a.last_served_slot, b.last_served_slot) ||
      (a.best_priority_rank - b.best_priority_rank) ||
      (a.oldest_received_ms - b.oldest_received_ms) ||
      cmpStr(a.project_id, b.project_id)
    );

    const assigned = new Map();
    let slotsLeft = remainingPool;
    // Round 1: 1 slot per top project up to remainingPool
    for (const c of contenders) {
      if (slotsLeft <= 0) break;
      assigned.set(c.project_id, 1);
      slotsLeft--;
    }
    // Round 2: distribute leftover slots by global (missed_grants desc, priority_rank asc, ranked_idx asc, received_at asc)
    if (slotsLeft > 0) {
      const extras = [];
      for (const c of contenders) {
        const startIdx = assigned.get(c.project_id) ?? 0;
        for (let i = startIdx; i < c.items.length; i++) {
          extras.push({
            project_id: c.project_id,
            consecutive_missed_grants: c.consecutive_missed_grants,
            priority_rank: c.items[i].priority_rank,
            ranked_idx: c.items[i]._ranked_idx ?? i,
            received_ms: c.items[i]._received_ms,
            event_key: c.items[i].event_key
          });
        }
      }
      extras.sort((a, b) =>
        (b.consecutive_missed_grants - a.consecutive_missed_grants) ||
        (a.priority_rank - b.priority_rank) ||
        (a.ranked_idx - b.ranked_idx) ||
        (a.received_ms - b.received_ms) ||
        cmpStr(a.project_id, b.project_id) ||
        cmpStr(a.event_key, b.event_key)
      );
      for (let i = 0; i < Math.min(slotsLeft, extras.length); i++) {
        const pid = extras[i].project_id;
        assigned.set(pid, (assigned.get(pid) ?? 0) + 1);
      }
    }

    const selfAllocated = assigned.get(policy.project_id) ?? 0;
    const selectedItems = eligible.slice(0, selfAllocated);
    const selectedKeys = selectedItems.map(i => i.event_key);
    const selectedRevisions = Object.fromEntries(selectedItems.map(i => [i.event_key, i._revision_key]));
    const overflowCount = eligible.length - selectedItems.length;
    const nextSlot = nextLogicalSlot(slot);

    if (selfAllocated === 0) {
      const receipt = {
        schema_version: 1,
        project_id: policy.project_id,
        host_pool_id: policy.host_pool_id,
        slot,
        status: 'deferred_pool_cap',
        allocated_count: 0,
        selected_keys: [],
        eligible_count: eligible.length,
        deferred_without_grant: true,
        consecutive_missed_grants: ownHistory.consecutive_missed_grants,
        last_served_slot: ownHistory.last_served_slot,
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, receipt);
      return {
        ok: true,
        allow_publish: false,
        status: 'deferred_pool_cap',
        slot,
        project_id: policy.project_id,
        allocated_cap: 0,
        selected_keys: [],
        selected_items: [],
        overflow_count: eligible.length,
        rearm_next_slot: true,
        next_slot: nextSlot,
        consecutive_missed_grants: ownHistory.consecutive_missed_grants,
        last_served_slot: ownHistory.last_served_slot,
        peer_used: peerUsed,
        host_pool_cap: policy.host_pool_cap,
        receipt
      };
    }

    const receipt = {
      schema_version: 1,
      project_id: policy.project_id,
      host_pool_id: policy.host_pool_id,
      pool_member_signature: poolMemberSignature(policy, root),
      slot,
      status: 'reserved',
      allocated_count: selfAllocated,
      reserved_at: nowIso,
      selected_keys: selectedKeys,
      selected_revisions: selectedRevisions,
      eligible_count: eligible.length,
      deferred_without_grant: false,
      consecutive_missed_grants: ownHistory.consecutive_missed_grants,
      last_served_slot: ownHistory.last_served_slot,
      updated_at: nowIso
    };
    atomicWriteJson(ownReceiptPath, receipt);
    return {
      ok: true,
      allow_publish: true,
      status: 'reserved',
      slot,
      project_id: policy.project_id,
      allocated_cap: selfAllocated,
      selected_keys: selectedKeys,
      selected_items: selectedItems.map(stripInternal),
      overflow_count: overflowCount,
      rearm_next_slot: overflowCount > 0,
      next_slot: overflowCount > 0 ? nextSlot : null,
      consecutive_missed_grants: ownHistory.consecutive_missed_grants,
      last_served_slot: ownHistory.last_served_slot,
      peer_used: peerUsed,
      host_pool_cap: policy.host_pool_cap,
      receipt
    };
  });
}

export function publishGateDigestSlot({instanceRoot, slot, now = null, lockDir = null}) {
  const root = resolve(instanceRoot);
  const parsedSlot = parseLogicalSlot(slot);
  const {nowIso, nowMs} = parseNowMs(now);
  const policy = loadPolicy(root, {allowPeerError: true});
  const editionsDir = join(root, 'services', 'hub-digest', 'editions');
  const ownReceiptPath = join(editionsDir, `${slot}.json`);

  return withPoolLock(policy.host_pool_id, lockDir, () => {
    const own = readEditionReceiptIfExists(editionsDir, slot);

    // 1. Own uncertain/terminal-state guard FIRST (runs BEFORE expiry!)
    if (own && RECONCILE_OWN_STATUSES.has(own.status)) {
      return {
        ok: true,
        allow_publish: false,
        status: 'reconcile_required',
        slot,
        project_id: policy.project_id,
        allocated_cap: own.allocated_count,
        selected_keys: own.selected_keys ?? [],
        receipt: own
      };
    }
    if (!own || own.status !== 'reserved') {
      return {
        ok: true,
        allow_publish: false,
        status: 'not_reserved',
        slot,
        project_id: policy.project_id,
        allocated_cap: 0,
        selected_keys: [],
        receipt: own
      };
    }

    const nextSlot = nextLogicalSlot(slot);

    // 2. Publication-time expiry (ONLY for status === 'reserved')
    const expiryMs = parsedSlot.ms + policy.slot_expiry_minutes * 60_000;
    if (nowMs > expiryMs) {
      const updated = {
        ...own,
        status: 'expired_deferred',
        allocated_count: 0,
        selected_keys: [],
        selected_revisions: {},
        deferred_without_grant: true,
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, updated);
      return {
        ok: true,
        allow_publish: false,
        status: 'expired_deferred',
        slot,
        project_id: policy.project_id,
        allocated_cap: 0,
        selected_keys: [],
        rearm_next_slot: true,
        next_slot: nextSlot,
        receipt: updated
      };
    }

    // 3. Validate own membership & continuity, then revalidate every peer (fail closed!)
    const ownSig = policy._peer_membership_error ? null : poolMemberSignature(policy, root);
    let ownMembershipError = policy._peer_membership_error || (policy.host_pool_peers.length === 0 ? `Empty host_pool_peers for ${policy.project_id}` : null);
    if (!ownMembershipError && Array.isArray(own.pool_member_signature)) {
      if (own.pool_member_signature.length !== ownSig.length ||
          own.pool_member_signature.some((v, i) => v !== ownSig[i])) {
        ownMembershipError = `Host-pool membership changed between allocation and publication for ${policy.project_id}`;
      }
    }
    if (ownMembershipError) {
      const updated = {
        ...own,
        status: 'blocked_peer_unreadable',
        allocated_count: 0,
        selected_keys: [],
        selected_revisions: {},
        deferred_without_grant: true,
        blocking_peer: policy.project_id,
        error_detail: ownMembershipError,
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, updated);
      return {
        ok: true,
        allow_publish: false,
        status: 'blocked_peer_unreadable',
        slot,
        project_id: policy.project_id,
        allocated_cap: 0,
        selected_keys: [],
        blocking_peer: policy.project_id,
        error_detail: ownMembershipError,
        rearm_next_slot: true,
        next_slot: nextSlot,
        receipt: updated
      };
    }

    let peerUsed = 0;
    for (const peer of policy.host_pool_peers) {
      let peerReceipt = null;
      try {
        validatePeerPolicy(policy, root, peer);
        const peerEditionsDir = join(peer.root, 'services', 'hub-digest', 'editions');
        const peerEventsDir = join(peer.root, 'services', 'hub-digest', 'events');
        const peerHistory = scanPriorEditions(peerEditionsDir, slot);
        readEventsDir(peerEventsDir, peerHistory.delivered_revisions);
        peerReceipt = readEditionReceiptIfExists(peerEditionsDir, slot);
      } catch (err) {
        const updated = {
          ...own,
          status: 'blocked_peer_unreadable',
          allocated_count: 0,
          selected_keys: [],
          selected_revisions: {},
          deferred_without_grant: true,
          blocking_peer: peer.id,
          error_detail: err.message,
          updated_at: nowIso
        };
        atomicWriteJson(ownReceiptPath, updated);
        return {
          ok: true,
          allow_publish: false,
          status: 'blocked_peer_unreadable',
          slot,
          project_id: policy.project_id,
          allocated_cap: 0,
          selected_keys: [],
          blocking_peer: peer.id,
          error_detail: err.message,
          rearm_next_slot: true,
          next_slot: nextSlot,
          receipt: updated
        };
      }
      if (!peerReceipt || peerReceipt.allocated_count <= 0) continue;

      if (CHARGED_STATUSES.has(peerReceipt.status)) {
        peerUsed += peerReceipt.allocated_count;
      }

      if (IN_FLIGHT_STATUSES.has(peerReceipt.status)) {
        const updated = {
          ...own,
          status: 'deferred_spacing',
          defer_reason: 'wait_peer_in_flight',
          blocking_peer: peer.id,
          allocated_count: 0,
          selected_keys: [],
          selected_revisions: {},
          deferred_without_grant: true,
          updated_at: nowIso
        };
        atomicWriteJson(ownReceiptPath, updated);
        return {
          ok: true,
          allow_publish: false,
          status: 'deferred_spacing',
          defer_reason: 'wait_peer_in_flight',
          blocking_peer: peer.id,
          slot,
          project_id: policy.project_id,
          allocated_cap: 0,
          selected_keys: [],
          rearm_next_slot: true,
          next_slot: nextSlot,
          receipt: updated
        };
      }

      if (peerReceipt.status === 'delivered') {
        const pubMs = Date.parse(peerReceipt.published_at);
        if (!Number.isFinite(pubMs)) {
          const updated = {
            ...own,
            status: 'blocked_peer_unreadable',
            allocated_count: 0,
            selected_keys: [],
            selected_revisions: {},
            deferred_without_grant: true,
            blocking_peer: peer.id,
            error_detail: `Peer ${peer.id} delivered receipt missing valid published_at`,
            updated_at: nowIso
          };
          atomicWriteJson(ownReceiptPath, updated);
          return {
            ok: true,
            allow_publish: false,
            status: 'blocked_peer_unreadable',
            slot,
            project_id: policy.project_id,
            allocated_cap: 0,
            selected_keys: [],
            blocking_peer: peer.id,
            error_detail: updated.error_detail,
            rearm_next_slot: true,
            next_slot: nextSlot,
            receipt: updated
          };
        }
        const elapsedSec = (nowMs - pubMs) / 1000;
        if (elapsedSec < policy.min_spacing_seconds) {
          const updated = {
            ...own,
            status: 'deferred_spacing',
            defer_reason: 'wait_spacing',
            blocking_peer: peer.id,
            elapsed_seconds: elapsedSec,
            min_spacing_seconds: policy.min_spacing_seconds,
            allocated_count: 0,
            selected_keys: [],
            selected_revisions: {},
            deferred_without_grant: true,
            updated_at: nowIso
          };
          atomicWriteJson(ownReceiptPath, updated);
          return {
            ok: true,
            allow_publish: false,
            status: 'deferred_spacing',
            defer_reason: 'wait_spacing',
            blocking_peer: peer.id,
            elapsed_seconds: elapsedSec,
            min_spacing_seconds: policy.min_spacing_seconds,
            slot,
            project_id: policy.project_id,
            allocated_cap: 0,
            selected_keys: [],
            rearm_next_slot: true,
            next_slot: nextSlot,
            receipt: updated
          };
        }
      }
    }

    if (peerUsed + own.allocated_count > policy.host_pool_cap) {
      const updated = {
        ...own,
        status: 'deferred_pool_cap',
        allocated_count: 0,
        selected_keys: [],
        selected_revisions: {},
        deferred_without_grant: true,
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, updated);
      return {
        ok: true,
        allow_publish: false,
        status: 'deferred_pool_cap',
        slot,
        project_id: policy.project_id,
        allocated_cap: 0,
        selected_keys: [],
        peer_used: peerUsed,
        host_pool_cap: policy.host_pool_cap,
        rearm_next_slot: true,
        next_slot: nextSlot,
        receipt: updated
      };
    }

    // 4. All checks passed -> transition reserved -> publishing
    const updated = {
      ...own,
      status: 'publishing',
      publish_started_at: nowIso,
      updated_at: nowIso
    };
    atomicWriteJson(ownReceiptPath, updated);
    return {
      ok: true,
      allow_publish: true,
      status: 'publishing',
      slot,
      project_id: policy.project_id,
      allocated_cap: updated.allocated_count,
      selected_keys: updated.selected_keys ?? [],
      publish_started_at: nowIso,
      receipt: updated
    };
  });
}

export function finalizeDigestSlot({
  instanceRoot,
  slot,
  status,
  publishedAt = null,
  reconciledUnsentWeb = false,
  reconciledUnsentChat = false,
  note = null,
  now = null,
  lockDir = null
}) {
  const root = resolve(instanceRoot);
  parseLogicalSlot(slot);
  const {nowIso} = parseNowMs(now);
  const policy = loadPolicy(root, {allowPeerError: true});
  const editionsDir = join(root, 'services', 'hub-digest', 'editions');
  const ownReceiptPath = join(editionsDir, `${slot}.json`);

  if (!['delivered', 'awaiting_readback', 'cancelled'].includes(status)) {
    return {ok: false, error: `invalid_finalize_status:${status}`};
  }

  return withPoolLock(policy.host_pool_id, lockDir, () => {
    const own = readEditionReceiptIfExists(editionsDir, slot);
    if (!own) {
      return {ok: false, error: 'missing_slot_receipt', slot, project_id: policy.project_id};
    }

    if (status === 'cancelled') {
      if (!['publishing', 'awaiting_readback', 'reserved'].includes(own.status)) {
        return {ok: false, error: `cannot_cancel_from_status:${own.status}`, slot, project_id: policy.project_id, receipt: own};
      }
      if (!reconciledUnsentWeb || !reconciledUnsentChat) {
        return {
          ok: false,
          error: 'cancel_requires_both_surfaces_reconciled_unsent',
          slot,
          project_id: policy.project_id,
          receipt: own
        };
      }
      const updated = {
        ...own,
        status: 'cancelled',
        allocated_count: 0,
        selected_keys: [],
        selected_revisions: {},
        deferred_without_grant: true,
        reconciled_unsent_web: true,
        reconciled_unsent_chat: true,
        ...(text(note) ? {note: note.trim()} : {}),
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, updated);
      return {ok: true, status: 'cancelled', slot, project_id: policy.project_id, allocated_cap: 0, receipt: updated};
    }

    if (!['publishing', 'awaiting_readback'].includes(own.status)) {
      return {ok: false, error: `cannot_finalize_${status}_from:${own.status}`, slot, project_id: policy.project_id, receipt: own};
    }

    if (status === 'delivered') {
      const pubIso = publishedAt ?? nowIso;
      const pubMs = Date.parse(pubIso);
      if (!Number.isFinite(pubMs)) {
        return {ok: false, error: `invalid_published_at:${pubIso}`, slot, project_id: policy.project_id, receipt: own};
      }
      const updated = {
        ...own,
        status: 'delivered',
        published_at: new Date(pubMs).toISOString(),
        ...(text(note) ? {note: note.trim()} : {}),
        updated_at: nowIso
      };
      atomicWriteJson(ownReceiptPath, updated);
      return {
        ok: true,
        status: 'delivered',
        slot,
        project_id: policy.project_id,
        allocated_cap: updated.allocated_count,
        published_at: updated.published_at,
        receipt: updated
      };
    }

    // awaiting_readback
    const updated = {
      ...own,
      status: 'awaiting_readback',
      ...(text(note) ? {note: note.trim()} : {}),
      updated_at: nowIso
    };
    atomicWriteJson(ownReceiptPath, updated);
    return {
      ok: true,
      status: 'awaiting_readback',
      slot,
      project_id: policy.project_id,
      allocated_cap: updated.allocated_count,
      receipt: updated
    };
  });
}
