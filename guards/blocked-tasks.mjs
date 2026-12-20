// Deterministic, fail-closed Long-Blocked Task Auditor & Two-Phase Bundled Hub Reply Router for T3 Maintenance.
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join, basename} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const ACTIVE_STATES = new Set(['running', 'working', 'starting', 'preparing', 'queued', 'resuming', 'retrying']);
const FAILED_STATES = new Set(['failed', 'error', 'interrupted', 'crashed', 'aborted']);
const COMPLETED_STATES = new Set(['completed', 'done', 'succeeded']);
const SUBAGENT_RELATIONSHIPS = new Set(['subagent', 'delegate', 'child_delegate']);

const PR_HOLD_LABELS = new Set(['hold', 'do-not-merge', 'on-hold', 'blocked-external', 'waiting-external']);
const VOTE_LABELS = new Set(['format-spec-vote', 'format-change']);
const VOTE_RESOLVED_STATUSES = new Set(['passed', 'approved', 'waived', 'completed', 'closed', 'not_required']);

export const DEFAULT_BLOCKED_HOLD_PATTERNS = [
  '\\bconfidential\\b',
  '保密',
  '\\bcoordinated\\s+hold\\b',
  '\\bexplicit\\s+hold\\b',
  '\\bon\\s+hold\\b',
  '\\bdo\\s+not\\s+merge\\b',
  '暂不合入',
  '暂缓',
  '\\bdeferred_teammate_design_discussion\\b',
  '\\bauto-archived-private\\b'
];

const READONLY_WATCH_TITLE_RE = /(?:只读复审|只读审查|只读评审|read-?only\s+review|PR\s*审查|PMC\s*评审|评审\s*·)/i;
const GITHUB_PR_URL_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?!\d)/gi;
const REPO_PR_REF_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)(?!\d)/g;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function loadRequiredJsonObject(path, label) {
  if (!path || !existsSync(path)) {
    throw new Error(`Missing required ${label} file: ${path}`);
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid ${label} JSON in ${path}: expected a JSON object`);
  }
  return parsed;
}

export function atomicWriteJson(filePath, payload) {
  const dir = dirname(filePath);
  mkdirSync(dir, {recursive: true});
  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function withFileLock(filePath, fn) {
  // OS kernel-managed exclusive SQLite/fcntl lock: 100% atomic under concurrency and
  // auto-released immediately by the kernel if a lock holder crashes abruptly (no stale lockfile race!).
  const dir = dirname(filePath);
  mkdirSync(dir, {recursive: true});
  const lockDbPath = join(dir, `.${basename(filePath)}.lock.sqlite`);
  const db = new DatabaseSync(lockDbPath);
  let inTx = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('BEGIN IMMEDIATE;');
    inTx = true;
    const result = fn();
    db.exec('COMMIT;');
    inTx = false;
    return result;
  } catch (err) {
    if (inTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
    throw err;
  } finally {
    try { db.close(); } catch {}
  }
}

function slotName(index) {
  let n = index;
  const chars = [];
  while (true) {
    chars.push(String.fromCharCode(65 + (n % 26)));
    n = Math.floor(n / 26) - 1;
    if (n < 0) break;
  }
  return chars.reverse().join('');
}

function unwrapMcpEnvelope(payload) {
  if (!isPlainObject(payload)) return payload;
  if (isPlainObject(payload.structuredContent)) return payload.structuredContent;
  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
        try {
          const parsed = JSON.parse(block.text);
          if (isPlainObject(parsed) || Array.isArray(parsed)) return parsed;
        } catch {}
      }
    }
  }
  return payload;
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value.trim());
  return Number.isNaN(ms) ? null : ms;
}

function isoZ(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function sha256Prefix(text, length = 12) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, length);
}

export function normalizePrKey(prOrUrl) {
  if (isPlainObject(prOrUrl)) {
    const url = String(prOrUrl.url ?? prOrUrl.html_url ?? prOrUrl.href ?? '').trim();
    if (url) {
      const key = normalizePrKey(url);
      if (key) return key;
    }
    const repo = String(prOrUrl.repository ?? prOrUrl.repo ?? '').trim();
    const num = prOrUrl.number;
    if (repo && typeof num === 'number' && Number.isInteger(num)) {
      return `${repo.toLowerCase()}#${num}`;
    }
    return null;
  }
  if (typeof prOrUrl !== 'string' || !prOrUrl.trim()) return null;
  const s = prOrUrl.trim();
  const m1 = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?!\d)/i.exec(s);
  if (m1) return `${m1[1].toLowerCase()}#${Number(m1[2])}`;
  const m2 = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)(?!\d)/.exec(s);
  if (m2) return `${m2[1].toLowerCase()}#${Number(m2[2])}`;
  return s.toLowerCase();
}

function canonicalPrUrl(prOrKey) {
  if (isPlainObject(prOrKey)) {
    const url = String(prOrKey.url ?? prOrKey.html_url ?? '').trim();
    if (url) return url;
    const key = normalizePrKey(prOrKey);
    return key ? canonicalPrUrl(key) : null;
  }
  if (typeof prOrKey === 'string' && prOrKey.includes('#') && !prOrKey.startsWith('http')) {
    const idx = prOrKey.lastIndexOf('#');
    const repo = prOrKey.slice(0, idx);
    const num = prOrKey.slice(idx + 1);
    if (repo.includes('/') && /^\d+$/.test(num)) {
      return `https://github.com/${repo}/pull/${num}`;
    }
  }
  return typeof prOrKey === 'string' ? prOrKey : null;
}

function extractPrKeysFromText(text) {
  const keys = new Set();
  if (typeof text !== 'string' || !text) return keys;
  for (const m of text.matchAll(GITHUB_PR_URL_RE)) {
    keys.add(`${m[1].toLowerCase()}#${Number(m[2])}`);
  }
  for (const m of text.matchAll(REPO_PR_REF_RE)) {
    keys.add(`${m[1].toLowerCase()}#${Number(m[2])}`);
  }
  return keys;
}

function extractPrKeysFromAny(value) {
  const keys = new Set();
  if (typeof value === 'string') {
    for (const k of extractPrKeysFromText(value)) keys.add(k);
  } else if (isPlainObject(value)) {
    const pk = normalizePrKey(value);
    if (pk && pk.includes('#')) keys.add(pk);
    for (const v of Object.values(value)) {
      if (typeof v === 'string' || Array.isArray(v) || isPlainObject(v)) {
        for (const k of extractPrKeysFromAny(v)) keys.add(k);
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      for (const k of extractPrKeysFromAny(item)) keys.add(k);
    }
  }
  return keys;
}

function hasNextCursor(rawCursor) {
  if (rawCursor === null || rawCursor === undefined || typeof rawCursor === 'boolean') return false;
  if (typeof rawCursor === 'number') return Number.isFinite(rawCursor);
  if (typeof rawCursor === 'string') return rawCursor.trim().length > 0;
  return true;
}

function unwrapThreadPage(payload) {
  if (Array.isArray(payload)) {
    return {threads: payload, has_next_cursor: false, has_more: false, total: null, scope: null};
  }
  if (!isPlainObject(payload)) {
    throw new Error('threads snapshot page must be a JSON array or object');
  }
  const inner = !('threads' in payload) && !('items' in payload) ? unwrapMcpEnvelope(payload) : payload;
  if (Array.isArray(inner)) {
    return {threads: inner, has_next_cursor: false, has_more: false, total: null, scope: null};
  }
  if (!isPlainObject(inner)) {
    throw new Error('threads snapshot page must unwrap to a JSON object or array');
  }
  const threadsList = inner.threads ?? inner.items;
  if (!Array.isArray(threadsList)) {
    throw new Error('threads snapshot page does not contain a "threads" or "items" array');
  }

  let explicitScope = null;
  const rawScope = inner.scope ?? inner.threadsScope ?? inner.threads_scope;
  if (typeof rawScope === 'string' && ['all', 'unsettled', 'settled'].includes(rawScope.trim().toLowerCase())) {
    explicitScope = rawScope.trim().toLowerCase();
  }
  let boolScope = null;
  if (inner.includeSettled === true || inner.include_settled === true) boolScope = 'all';
  else if (inner.includeSettled === false || inner.include_settled === false) boolScope = 'unsettled';

  const pageScopeConflict = explicitScope !== null && boolScope !== null && explicitScope !== boolScope;
  const scope = pageScopeConflict ? 'conflict' : (explicitScope ?? boolScope);

  const rawTotal = inner.total ?? inner.totalCount;
  const total = typeof rawTotal === 'number' && Number.isInteger(rawTotal) ? rawTotal : null;
  const rawCursor = 'nextCursor' in inner ? inner.nextCursor : inner.next_cursor;
  const hasMore = inner.hasMore === true || inner.has_more === true;
  return {threads: threadsList, has_next_cursor: hasNextCursor(rawCursor), has_more: hasMore, total, scope, scope_conflict: pageScopeConflict};
}

export function normalizeThreadsInput(threadsInput, {threadsScope = null} = {}) {
  let pagesRaw;
  if (isPlainObject(threadsInput) && Array.isArray(threadsInput.pages)) {
    pagesRaw = threadsInput.pages;
  } else if (
    Array.isArray(threadsInput) &&
    threadsInput.length > 0 &&
    threadsInput.every(
      x => isPlainObject(x) && ('threads' in x || 'items' in x || 'structuredContent' in x || 'content' in x)
    )
  ) {
    pagesRaw = threadsInput;
  } else {
    pagesRaw = [threadsInput];
  }

  const pages = pagesRaw.map(unwrapThreadPage);
  const deduped = [];
  const seen = new Set();
  let nativeTotal = null;
  const detectedScopes = new Set();
  for (const page of pages) {
    if (page.total !== null) nativeTotal = page.total;
    if (page.scope !== null) detectedScopes.add(page.scope);
    for (const row of page.threads) {
      if (!isPlainObject(row)) continue;
      const tid = String(row.threadId ?? row.thread_id ?? row.id ?? '').trim();
      if (!tid || seen.has(tid)) continue;
      seen.add(tid);
      deduped.push(row);
    }
  }

  const lastPage = pages[pages.length - 1] ?? {has_next_cursor: false, has_more: false};
  const paginationComplete = !lastPage.has_next_cursor && !lastPage.has_more;

  const reqScope = typeof threadsScope === 'string' && threadsScope.trim() ? threadsScope.trim().toLowerCase() : null;
  let scopeConflict = pages.some(p => p.scope_conflict) || detectedScopes.has('conflict');
  let effectiveScope;
  if (scopeConflict) {
    effectiveScope = 'conflict';
  } else if (detectedScopes.has('unsettled') || detectedScopes.has('settled')) {
    const detected = detectedScopes.has('unsettled') ? 'unsettled' : 'settled';
    if (reqScope === 'all') scopeConflict = true;
    effectiveScope = detected;
  } else if (detectedScopes.has('all')) {
    effectiveScope = 'all';
  } else {
    effectiveScope = reqScope ?? 'coverage_unknown';
  }

  const totalVerified = nativeTotal !== null && deduped.length === nativeTotal;
  const orphanPrCheckAllowed = !scopeConflict && effectiveScope === 'all' && paginationComplete && totalVerified;

  const warnings = [];
  if (scopeConflict) warnings.push('threads_scope_conflict_snapshot_excludes_settled');
  if (!paginationComplete) warnings.push('truncated_thread_list_next_cursor_present');
  if (effectiveScope === 'coverage_unknown') warnings.push('thread_list_scope_unknown');
  else if (effectiveScope !== 'all') warnings.push(`thread_list_scope_${effectiveScope}_excludes_settled_owners`);
  if (nativeTotal === null) warnings.push('thread_list_native_total_missing');
  else if (deduped.length !== nativeTotal) warnings.push(`thread_list_count_mismatch:${deduped.length}!=${nativeTotal}`);

  return {
    threads: deduped,
    coverage: {
      pages_consumed: pages.length,
      threads_deduped: deduped.length,
      native_total: nativeTotal,
      threads_scope: effectiveScope,
      pagination_complete: paginationComplete,
      total_verified: totalVerified,
      threads_complete: paginationComplete && (nativeTotal === null || deduped.length === nativeTotal),
      orphan_pr_check_allowed: orphanPrCheckAllowed,
      warnings
    }
  };
}

function threadLinkedPrsRaw(row) {
  const out = [];
  for (const keyName of ['pullRequests', 'linkedPullRequests', 'prs']) {
    const val = row[keyName];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (isPlainObject(item)) out.push(item);
        else if (typeof item === 'string' && item.trim()) out.push({url: item.trim()});
      }
    }
  }
  for (const singular of ['linkedPullRequest', 'linked_pull_request']) {
    const val = row[singular];
    if (isPlainObject(val)) out.push(val);
    else if (typeof val === 'string' && val.trim()) out.push({url: val.trim()});
  }
  return out;
}

function pendingBackgroundCount(row) {
  for (const key of ['pendingBackgroundTasks', 'pending_background_tasks']) {
    if (key in row) {
      const bg = row[key];
      if (Array.isArray(bg)) return bg.length;
      if (typeof bg === 'number' && Number.isInteger(bg) && bg >= 0) return bg;
      return null;
    }
  }
  if ('activeBackgroundTaskCount' in row) {
    const val = row.activeBackgroundTaskCount;
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0) return val;
  }
  return null;
}

function threadStatus(row) {
  for (const key of ['status', 'workState', 'runState', 'state']) {
    if (typeof row[key] === 'string' && row[key].trim()) return row[key].trim().toLowerCase();
  }
  return '';
}

function latestRunStatus(row) {
  for (const key of ['latestRunStatus', 'latest_run_status']) {
    if (typeof row[key] === 'string' && row[key].trim()) return row[key].trim().toLowerCase();
  }
  return '';
}

function latestTerminalStatus(row) {
  for (const key of ['latestTerminalStatus', 'latest_terminal_status', 'lastRunStatus', 'last_run_status']) {
    if (typeof row[key] === 'string' && row[key].trim()) return row[key].trim().toLowerCase();
  }
  return '';
}

function isSubagent(row) {
  if (row.isDelegate === true || row.isSubagent === true) return true;
  const rel = String(row.relationshipToParent ?? row.relationship_to_parent ?? '').trim().toLowerCase();
  return SUBAGENT_RELATIONSHIPS.has(rel);
}

function isSettled(row) {
  if (row.settled === true || row.isSettled === true) return true;
  const shelf = String(row.shelf ?? row.attentionState ?? row.status ?? '').trim().toLowerCase();
  return shelf === 'settled';
}

function isSnoozed(row, nowMs) {
  const untilMs = parseIsoMs(row.snoozedUntil ?? row.snoozed_until);
  if (row.snoozed === true && (untilMs === null || untilMs > nowMs)) return true;
  return untilMs !== null && untilMs > nowMs;
}

function prAuthorLogin(pr) {
  if (typeof pr.author === 'string' && pr.author.trim()) return pr.author.trim().toLowerCase();
  if (isPlainObject(pr.author)) {
    const login = pr.author.login ?? pr.author.name;
    if (typeof login === 'string' && login.trim()) return login.trim().toLowerCase();
  }
  return null;
}

function prLabels(pr) {
  const out = new Set();
  for (const lbl of pr.labels ?? []) {
    if (typeof lbl === 'string' && lbl.trim()) out.add(lbl.trim().toLowerCase());
    else if (isPlainObject(lbl) && typeof lbl.name === 'string' && lbl.name.trim()) out.add(lbl.name.trim().toLowerCase());
  }
  return out;
}

function extractSchedules(schedules) {
  const unwrapped = isPlainObject(schedules) ? unwrapMcpEnvelope(schedules) : schedules;
  const tasks = Array.isArray(unwrapped)
    ? unwrapped
    : isPlainObject(unwrapped)
      ? (unwrapped.tasks ?? unwrapped.scheduledTasks ?? [])
      : [];
  const enabledTasks = [];
  const activeThreadIds = new Set();
  for (const task of tasks) {
    if (!isPlainObject(task) || task.enabled !== true) continue;
    if (
      task.blockedByPolicy === true ||
      task.blocked_by_policy === true ||
      task.paused === true ||
      ['blocked', 'paused', 'disabled', 'cancelled', 'completed', 'succeeded', 'done', 'finished', 'expired'].includes(
        String(task.status ?? '').trim().toLowerCase()
      )
    ) {
      continue;
    }
    enabledTasks.push(task);
    const tid = String(task.boundThreadId ?? task.bound_thread_id ?? '').trim();
    if (tid) activeThreadIds.add(tid);
  }
  return {enabledTasks, activeThreadIds};
}

function hasPrDeadlineOnceWake(enabledTasks, ownerThreadId, prKey, prUrl, voteDeadlineMs) {
  if (!ownerThreadId || !prKey || voteDeadlineMs === null) return false;
  for (const task of enabledTasks) {
    const tid = String(task.boundThreadId ?? task.bound_thread_id ?? '').trim();
    if (tid !== ownerThreadId) continue;
    const sched = isPlainObject(task.schedule) ? task.schedule : {};
    const stype = String(sched.type ?? task.scheduleType ?? '').trim().toLowerCase();
    if (stype !== 'once') continue;
    const runAtMs = parseIsoMs(sched.runAt ?? task.runAt ?? task.nextRunAt);
    if (runAtMs === null) continue;
    if (runAtMs < voteDeadlineMs - 15 * 60_000 || runAtMs > voteDeadlineMs + 2 * 3600_000) continue;
    const taskPrKeys = new Set();
    for (const fld of [task.prUrl, task.pr_url, task.prKey, task.pr_key]) {
      const pk = normalizePrKey(fld);
      if (pk) taskPrKeys.add(pk);
    }
    const haystack = [task.title, task.prompt].map(x => String(x ?? '')).join(' ');
    for (const pk of extractPrKeysFromText(haystack)) taskPrKeys.add(pk);
    if (taskPrKeys.has(prKey)) return true;
  }
  return false;
}

function isVoteActivelyPending(pr, labels) {
  if (labels.has('format-waived')) return false;
  const voteStatus = String(pr.voteStatus ?? pr.vote_status ?? '').trim().toLowerCase();
  if (VOTE_RESOLVED_STATUSES.has(voteStatus)) return false;
  for (const lbl of VOTE_LABELS) {
    if (labels.has(lbl)) return true;
  }
  return voteStatus === 'pending';
}

function extractInboxState(inbox, holdRes, periodKey) {
  const openMemberIds = new Set();
  const openPrKeys = new Set();
  const openWholeThreadIds = new Set();
  const explicitHoldThreads = new Set();
  const explicitHoldPrs = new Set();
  const answeredMemberIds = new Set();
  const answeredEventKeys = new Set();

  if (!isPlainObject(inbox)) {
    return {
      openMemberIds,
      openPrKeys,
      openWholeThreadIds,
      explicitHoldThreads,
      explicitHoldPrs,
      answeredMemberIds,
      answeredEventKeys
    };
  }

  const scanOpenItem = item => {
    if (!isPlainObject(item)) return;
    const ek = String(item.event_key ?? '').trim();
    if (ek) answeredEventKeys.add(ek);
    const members = item.blocked_members ?? item.routing_targets ?? [];
    const isBundle = Array.isArray(members) && members.length > 0;
    for (const mid of item.blocked_member_ids ?? []) {
      if (typeof mid === 'string' && mid.trim()) openMemberIds.add(mid.trim());
    }
    if (isBundle) {
      const dispatched = new Set(item.dispatched_member_ids ?? []);
      for (const m of members) {
        if (!isPlainObject(m)) continue;
        const mid = String(m.member_id ?? '').trim();
        if (mid && dispatched.has(mid)) continue;
        if (mid) openMemberIds.add(mid);
        const pk = normalizePrKey(m.pr_url ?? m.pr_key);
        if (pk) openPrKeys.add(pk);
        const scope = String(m.scope ?? '').trim().toLowerCase();
        const btid = String(m.business_owner_thread_id ?? m.thread_id ?? '').trim();
        if (scope === 'thread' && btid) openWholeThreadIds.add(btid);
      }
      return;
    }

    const itemPrKeys = new Set();
    for (const k of ['pr_url', 'pr_key', 'url', 'pr']) {
      const pk = normalizePrKey(item[k]);
      if (pk && pk.includes('#')) itemPrKeys.add(pk);
    }
    for (const k of ['pr_urls', 'blocked_pr_urls', 'links']) {
      for (const pk of extractPrKeysFromAny(item[k])) itemPrKeys.add(pk);
    }
    for (const pk of itemPrKeys) openPrKeys.add(pk);
    const tid = String(item.owner_thread_id ?? '').trim();
    if (tid && (itemPrKeys.size === 0 || item.scope === 'thread')) {
      openWholeThreadIds.add(tid);
    }
  };

  if (isPlainObject(inbox.active_item)) scanOpenItem(inbox.active_item);
  for (const key of ['open_decisions', 'pending_completions']) {
    for (const item of inbox[key] ?? []) scanOpenItem(item);
  }

  for (const bucket of ['recent_forwarded', 'recent_settled', 'recent_completions']) {
    for (const item of inbox[bucket] ?? []) {
      if (!isPlainObject(item)) continue;
      const ek = String(item.event_key ?? '').trim();
      if (ek) answeredEventKeys.add(ek);
      let itemPeriod = String(item.period_key ?? '').trim();
      if (!itemPeriod && ek.startsWith('maintenance-blocked-tasks-')) {
        const parts = ek.split('-');
        if (parts.length >= 6) itemPeriod = parts.slice(3, 6).join('-');
      }
      if (itemPeriod === periodKey) {
        for (const mid of item.blocked_member_ids ?? []) {
          if (typeof mid === 'string' && mid.trim()) answeredMemberIds.add(mid.trim());
        }
        for (const m of [...(item.blocked_members ?? []), ...(item.routing_targets ?? [])]) {
          if (isPlainObject(m) && typeof m.member_id === 'string' && m.member_id.trim()) {
            answeredMemberIds.add(m.member_id.trim());
          }
        }
      }

      const blob = ['event_key', 'task_id', 'user_reply', 'human_reply', 'reply', 'note', 'short_topic', 'resolution']
        .map(k => String(item[k] ?? ''))
        .join(' ');
      const isHold =
        item.confidential_no_standup === true ||
        item.explicit_hold === true ||
        holdRes.some(rx => rx.test(blob));
      if (isHold) {
        const tid = String(item.owner_thread_id ?? '').trim();
        if (tid) explicitHoldThreads.add(tid);
        for (const pk of extractPrKeysFromText(blob)) explicitHoldPrs.add(pk);
        for (const pk of extractPrKeysFromAny(item.links)) explicitHoldPrs.add(pk);
        for (const u of item.pr_urls ?? []) {
          const pk = normalizePrKey(u);
          if (pk) explicitHoldPrs.add(pk);
        }
        const pk = normalizePrKey(item.pr_url);
        if (pk) explicitHoldPrs.add(pk);
      }
    }
  }

  return {
    openMemberIds,
    openPrKeys,
    openWholeThreadIds,
    explicitHoldThreads,
    explicitHoldPrs,
    answeredMemberIds,
    answeredEventKeys
  };
}

function featureConfig(workflowConfig) {
  if (!isPlainObject(workflowConfig)) return {};
  if (isPlainObject(workflowConfig.features?.blocked_task_audit)) return workflowConfig.features.blocked_task_audit;
  if (isPlainObject(workflowConfig.maintenance?.blocked_task_audit)) return workflowConfig.maintenance.blocked_task_audit;
  return {};
}

function roleThreadId(workflowConfig, ...roleNames) {
  const roles = workflowConfig?.roles;
  if (!isPlainObject(roles)) return null;
  for (const name of roleNames) {
    const val = roles[name];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (isPlainObject(val) && typeof val.thread_id === 'string' && val.thread_id.trim()) return val.thread_id.trim();
  }
  return null;
}

export function extractStandingServiceIds(workflowConfig) {
  const ids = new Set();
  if (!isPlainObject(workflowConfig)) return ids;
  for (const section of ['roles', 'services', 'service_authorizations', 'standing_services']) {
    const block = workflowConfig[section];
    if (!isPlainObject(block)) continue;
    for (const val of Object.values(block)) {
      if (typeof val === 'string' && val.trim()) ids.add(val.trim());
      else if (isPlainObject(val)) {
        for (const key of ['thread_id', 'owner_thread_id']) {
          if (typeof val[key] === 'string' && val[key].trim()) ids.add(val[key].trim());
        }
      }
    }
  }
  for (const list of [
    workflowConfig.standing_service_thread_ids,
    workflowConfig.model_policy?.standing_thread_ids
  ]) {
    if (Array.isArray(list)) {
      for (const tid of list) {
        if (typeof tid === 'string' && tid.trim()) ids.add(tid.trim());
      }
    }
  }
  return ids;
}

function buildMemberOptions(member) {
  if (member.business_owner_thread_id === null) {
    return [
      {id: '1', action: 'assign_new_owner', target: 'hub', label: 'Confirm ownership and assign/launch an owner thread (Recommended)'},
      {id: '2', action: 'mark_external_hold', target: 'maintenance', label: 'Mark as external/manual hold (silence future audits)'},
      {id: '3', action: 'defer', target: 'none', label: 'Defer until next scheduled audit'}
    ];
  }
  if (member.blocker_codes.includes('pr_approved_clean_unmerged_24h')) {
    return [
      {id: '1', action: 'merge_pr', target: 'business_owner', label: 'Ask original owner to verify gates and merge PR (Recommended)'},
      {id: '2', action: 'mark_hold', target: 'maintenance', label: 'Record explicit hold (keep unmerged, skip alerts)'},
      {id: '3', action: 'defer', target: 'none', label: 'Defer and continue observing'}
    ];
  }
  return [
    {id: '1', action: 'wake_owner', target: 'business_owner', label: 'Send bounded resume instruction to original business owner (Recommended)'},
    {id: '2', action: 'mark_hold', target: 'maintenance', label: 'Record explicit hold (pause stalled-task alerts)'},
    {id: '3', action: 'defer', target: 'none', label: 'Defer until next scheduled audit'},
    {id: '4', action: 'close_or_cancel', target: 'business_owner', label: 'Ask original owner to close/wind down this task/PR'}
  ];
}

function renderBundledHandoff(candidates, {eventKey, periodKey, fingerprint, maintThreadId, hubThreadId = null, bundleRef = null}) {
  const routingTargets = [];
  const itemLines = [];
  const optionLines = [];
  const linkLines = [];

  candidates.forEach((c, idx) => {
    const slot = slotName(idx);
    const options = buildMemberOptions(c);
    routingTargets.push({
      slot,
      member_id: c.member_id,
      scope: c.scope,
      business_owner_thread_id: c.business_owner_thread_id,
      is_orphan: c.business_owner_thread_id === null,
      pr_url: c.pr_url ?? null,
      pr_key: c.pr_key ?? null,
      blocker_codes: c.blocker_codes,
      options
    });
    const threadRef = c.thread_link ?? c.business_owner_thread_id ?? '(no bound business owner — confirm ownership)';
    const prRef = c.pr_url ?? 'none';
    const ageStr = c.age_hours !== null ? `${c.age_hours.toFixed(1)}h (${c.age_basis})` : 'immediate';
    const ownerTag = c.business_owner_thread_id ?? 'orphan';
    itemLines.push(`- [${slot}] (member_id=${c.member_id}, owner=${ownerTag}) ${c.title} | thread: ${threadRef} | PR: ${prRef} | age: ${ageStr} | blockers: ${c.blocker_codes.join(', ')}`);
    linkLines.push(`- [${slot}] member_id=${c.member_id} | owner=${ownerTag} | thread=${threadRef}${c.pr_url ? ` | pr=${c.pr_url}` : ''}`);
    for (const o of options) {
      const prefix = candidates.length === 1 ? o.id : `${slot}${o.id}`;
      optionLines.push(`${prefix}. ${o.label}`);
    }
  });

  if (candidates.length > 1) {
    optionLines.unshift(
      '1. Apply the recommended option to all items in this bundle (Recommended)',
      '2. Defer all items in this bundle until the next scheduled audit'
    );
  }
  if (bundleRef) linkLines.push(`- bundle_ref=${bundleRef}`);

  const lines = [
    '[INBOX_HANDOFF]',
    `event_key: ${eventKey}`,
    'kind: decision',
    `task_id: maintenance-blocked-tasks-${periodKey}`,
    `title: Long-Blocked Tasks Audit Bundle (${candidates.length} item(s) · ${periodKey})`,
    `owner_thread_id: ${maintThreadId ?? 'maintenance'}`,
    'owner_settleable: false',
    'review_gate: Gate1=EXEMPT(maintenance_blocked_task_audit) | Gate2=EXEMPT(maintenance_blocked_task_audit)',
    `background: Scheduled Maintenance audited unsettled non-standing business threads and authored PRs (excluding standing services, explicit holds, external colleague PR watches, and open inbox items). Maintenance never merges or closes business PRs unilaterally.${bundleRef ? ` Structured routing bundle: ${bundleRef}` : ''}`,
    `summary: Detected ${candidates.length} newly long-blocked task(s):`,
    ...itemLines,
    'options:',
    ...optionLines,
    'links:',
    ...linkLines
  ];

  return {
    event_key: eventKey,
    period_key: periodKey,
    fingerprint,
    kind: 'decision',
    owner_thread_id: maintThreadId ?? 'maintenance',
    hub_thread_id: hubThreadId,
    bundle_ref: bundleRef,
    owner_settleable: false,
    blocked_member_ids: candidates.map(c => c.member_id),
    blocked_members: candidates.map(c => ({
      member_id: c.member_id,
      scope: c.scope,
      business_owner_thread_id: c.business_owner_thread_id,
      pr_url: c.pr_url ?? null,
      pr_key: c.pr_key ?? null,
      blocker_codes: c.blocker_codes
    })),
    routing_targets: routingTargets,
    text: lines.join('\n')
  };
}

export function evaluateBlockedCandidates(
  threadsInput,
  {
    inbox,
    workflowConfig,
    prs = null,
    schedules = null,
    authoredLogins = [],
    now = null,
    idleHours = null,
    approvedCleanHours = null,
    prStalledHours = null,
    periodKey = null,
    threadsScope = null,
    preservePatterns = [],
    priorObservations = null,
    respectFeatureGate = false,
    bundleRef = null
  } = {}
) {
  if (!isPlainObject(inbox)) throw new Error('inbox must be a JSON object');
  if (!isPlainObject(workflowConfig)) throw new Error('workflowConfig must be a JSON object');

  const feat = featureConfig(workflowConfig);
  const featureEnabled = feat.enabled === true;
  const escalateToHub = feat.escalate_to_hub !== false;

  const nowMs = now === null || now === undefined ? Date.now() : parseIsoMs(String(now));
  if (nowMs === null) throw new Error(`Invalid --now ISO timestamp: ${now}`);
  const nowIso = isoZ(nowMs);
  const effPeriodKey = typeof periodKey === 'string' && periodKey.trim() ? periodKey.trim() : nowIso.slice(0, 10);

  const effIdleHours = Number(idleHours ?? feat.idle_hours ?? 24);
  const effApprovedCleanHours = Number(approvedCleanHours ?? feat.approved_clean_hours ?? 24);
  const effPrStalledHours = Number(prStalledHours ?? feat.pr_stalled_hours ?? 48);

  if (respectFeatureGate && !featureEnabled) {
    return {
      enabled: false,
      skipped_reason: 'feature_not_enabled',
      feature_enabled: false,
      escalate_to_hub: false,
      should_notify: false,
      already_reported: false,
      blocked_count: 0,
      blocked_candidates: [],
      tracking_approved_clean: [],
      incomplete_evidence: [],
      unmatched_prs_unverified: [],
      excluded_counts: {},
      next_observations: {...(priorObservations ?? {})},
      inbox_handoff: null
    };
  }

  const {threads: threadsList, coverage} = normalizeThreadsInput(threadsInput, {threadsScope});
  const {enabledTasks, activeThreadIds: activeScheduleIds} = extractSchedules(schedules);
  coverage.schedules_provided = schedules !== null && schedules !== undefined;

  let prRows = [];
  if (prs !== null && prs !== undefined) {
    const unwrappedPrs = isPlainObject(prs) ? unwrapMcpEnvelope(prs) : prs;
    if (Array.isArray(unwrappedPrs)) prRows = unwrappedPrs.filter(isPlainObject);
    else if (isPlainObject(unwrappedPrs) && Array.isArray(unwrappedPrs.prs ?? unwrappedPrs.pullRequests)) {
      prRows = (unwrappedPrs.prs ?? unwrappedPrs.pullRequests).filter(isPlainObject);
    } else {
      throw new Error('prs input must be a JSON array or object containing "prs"/"pullRequests"');
    }
  }
  coverage.pr_enrichment_provided = prs !== null && prs !== undefined;
  coverage.pr_coverage_complete = coverage.pr_enrichment_provided;
  if (!coverage.pr_enrichment_provided) coverage.warnings.push('pr_snapshot_not_provided');

  const prByKey = new Map();
  const prByThread = new Map();
  for (const pr of prRows) {
    const pk = normalizePrKey(pr);
    if (pk) prByKey.set(pk, pr);
    const ptid = String(pr.thread_id ?? pr.threadId ?? '').trim();
    if (ptid) {
      if (!prByThread.has(ptid)) prByThread.set(ptid, []);
      prByThread.get(ptid).push(pr);
    }
  }

  const logins = new Set(
    (authoredLogins ?? []).filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().toLowerCase())
  );
  if (logins.size === 0) {
    const cfgLogin = workflowConfig.sources?.github?.account?.login;
    if (typeof cfgLogin === 'string' && cfgLogin.trim()) logins.add(cfgLogin.trim().toLowerCase());
  }

  const holdRes = [...DEFAULT_BLOCKED_HOLD_PATTERNS, ...preservePatterns].map(p => new RegExp(p, 'i'));
  const inboxState = extractInboxState(inbox, holdRes, effPeriodKey);
  const standingIds = extractStandingServiceIds(workflowConfig);
  const sideChatGroupId = (() => {
    const g = workflowConfig.features?.side_chat_group ?? workflowConfig.side_chat_group;
    return isPlainObject(g) && typeof g.id === 'string' && g.id.trim() ? g.id.trim() : null;
  })();
  const isSideChatGroup = row =>
    Boolean(sideChatGroupId && isPlainObject(row.group) && typeof row.group.id === 'string' && row.group.id.trim() === sideChatGroupId);

  // Pass 0: retain PR keys across ALL threads (including settled/excluded owners & singular linkedPullRequest)
  // and resolve one canonical owner per PR so the same PR never routes to two threads.
  const claimedPrKeys = new Set();
  const threadPrKeys = new Map();
  const prCandidatesByKey = new Map();

  for (const row of threadsList) {
    const tid = String(row.threadId ?? row.thread_id ?? row.id ?? '').trim();
    if (!tid) continue;
    const title = String(row.title ?? row.name ?? '').trim();
    const keys = new Set();
    const sourceByPk = new Map();
    const watchingByPk = new Map();
    for (const tpr of threadLinkedPrsRaw(row)) {
      const pk = normalizePrKey(tpr);
      if (pk) {
        keys.add(pk);
        const src = String(tpr.source ?? '').trim().toLowerCase();
        if (src) sourceByPk.set(pk, src);
        if (tpr.watching === true) watchingByPk.set(pk, true);
      }
    }
    for (const pk of extractPrKeysFromText(title)) keys.add(pk);
    for (const pk of extractPrKeysFromText(String(row.notes ?? ''))) keys.add(pk);
    for (const pr of prByThread.get(tid) ?? []) {
      const pk = normalizePrKey(pr);
      if (pk) keys.add(pk);
    }
    threadPrKeys.set(tid, keys);
    for (const pk of keys) claimedPrKeys.add(pk);

    const isExcludedOwner =
      isSettled(row) ||
      standingIds.has(tid) ||
      row.isStandingService === true ||
      row.pinned === true ||
      row.isPinned === true ||
      isSideChatGroup(row) ||
      isSubagent(row) ||
      row.isReadOnlyWatch === true ||
      row.isExternalPrWatch === true;
    const createdAtS = String(row.createdAt ?? row.created_at ?? '9999-99-99');
    for (const pk of keys) {
      const extPr = prByKey.get(pk) ?? {};
      const explicitMatch = String(extPr.thread_id ?? extPr.threadId ?? '').trim() === tid;
      const isCreator = sourceByPk.get(pk) === 'created';
      const isRoTitle = READONLY_WATCH_TITLE_RE.test(title);
      const prio = [
        explicitMatch ? 0 : 1,
        isCreator ? 0 : 1,
        isExcludedOwner ? 1 : 0,
        isRoTitle ? 1 : 0,
        watchingByPk.get(pk) ? 0 : 1,
        createdAtS,
        tid
      ];
      if (!prCandidatesByKey.has(pk)) prCandidatesByKey.set(pk, []);
      prCandidatesByKey.get(pk).push({prio, tid});
    }
  }

  const compareTuple = (a, b) => {
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] < b[i]) return -1;
      if (a[i] > b[i]) return 1;
    }
    return 0;
  };
  const canonicalPrOwner = new Map();
  for (const [pk, cands] of prCandidatesByKey.entries()) {
    cands.sort((x, y) => compareTuple(x.prio, y.prio));
    canonicalPrOwner.set(pk, cands[0].tid);
  }

  const priorObs = {...(priorObservations ?? {})};
  const nextObs = {...priorObs};
  const blockedCandidates = [];
  const trackingApprovedClean = [];
  const incompleteEvidence = [];
  const unmatchedPrsUnverified = [];
  const excludedCounts = {};
  const evaluatedPrKeys = new Set();

  const exclude = reason => {
    excludedCounts[reason] = (excludedCounts[reason] ?? 0) + 1;
  };

  const checkPrOwnership = (pr, linkedFromOwner) => {
    if (pr.is_authored === false || pr.isExternal === true) return 'external';
    const author = prAuthorLogin(pr);
    if (logins.size > 0) {
      if (pr.is_authored === true) return 'authored';
      if (author !== null) return logins.has(author) ? 'authored' : 'external';
      return 'unknown_author';
    }
    if (pr.is_authored === true || (linkedFromOwner && String(pr.source ?? '').trim().toLowerCase() === 'created')) {
      return 'authored';
    }
    return 'unknown_ownership';
  };

  const evaluateSinglePr = (pr, {ownerThreadId, ownerTitle, ownerLink, linkedFromOwner}) => {
    const pk = normalizePrKey(pr);
    if (pk && evaluatedPrKeys.has(pk)) {
      exclude('duplicate_pr_link_non_canonical_owner');
      return {hadBlocker: false, isHealthyWatched: false};
    }
    if (pk) evaluatedPrKeys.add(pk);

    const prUrl = canonicalPrUrl(pr) ?? canonicalPrUrl(pk);
    const state = String(pr.state ?? '').trim().toUpperCase();
    if (state === 'MERGED' || state === 'CLOSED') {
      if (pk && pk in nextObs) {
        nextObs[pk] = {head_sha: pr.headSha ?? pr.head_sha ?? null, is_approved_clean: false, observed_at: nowIso};
      }
      return {hadBlocker: false, isHealthyWatched: false};
    }

    const ownership = checkPrOwnership(pr, linkedFromOwner);
    if (ownership === 'external') {
      exclude('external_pr_readonly_watch');
      return {hadBlocker: false, isHealthyWatched: false};
    }
    if (ownership === 'unknown_author' || ownership === 'unknown_ownership') {
      incompleteEvidence.push({
        thread_id: ownerThreadId,
        pr_key: pk,
        pr_url: prUrl,
        reason: ownership === 'unknown_author' ? 'unknown_pr_author' : 'unknown_pr_ownership'
      });
      return {hadBlocker: false, isHealthyWatched: false};
    }

    const labels = prLabels(pr);
    const prBlob = [pr.title, pr.notes, pr.hold_reason, ...labels].map(x => String(x ?? '')).join(' ');
    const hasHoldLabel = [...labels].some(l => PR_HOLD_LABELS.has(l));
    if (
      (pk && inboxState.explicitHoldPrs.has(pk)) ||
      pr.explicit_hold === true ||
      pr.hold === true ||
      hasHoldLabel ||
      holdRes.some(rx => rx.test(prBlob))
    ) {
      exclude('explicit_hold_pr');
      return {hadBlocker: false, isHealthyWatched: false};
    }

    const isDraft = pr.isDraft === true || state === 'DRAFT';
    const reviewDecision = String(pr.reviewDecision ?? pr.review_decision ?? '').trim().toUpperCase();
    const mergeState = String(pr.mergeStateStatus ?? pr.merge_state_status ?? '').trim().toUpperCase();
    const mergeable = String(pr.mergeable ?? '').trim().toUpperCase();
    const headSha = String(pr.headSha ?? pr.head_sha ?? '').trim() || null;

    const blockerCodes = [];
    let ageHours = null;
    let ageBasis = null;
    let continuousCleanVerified = null;

    const isApprovedClean = !isDraft && reviewDecision === 'APPROVED' && mergeState === 'CLEAN';
    if (isApprovedClean) {
      const tsApproved = parseIsoMs(pr.approvedAt ?? pr.approved_at);
      const tsChecks = parseIsoMs(pr.checksCompletedAt ?? pr.checks_completed_at ?? pr.lastCheckRunCompletedAt);
      const tsClean = parseIsoMs(pr.cleanSince ?? pr.clean_since ?? pr.mergeStateChangedAt ?? pr.merge_state_changed_at);
      const tsCombined = parseIsoMs(pr.approvedAndCleanSince ?? pr.approved_and_clean_since);
      const tsHead = parseIsoMs(pr.headCommittedAt ?? pr.head_committed_at);

      const hasTransitionProof = tsCombined !== null || (tsApproved !== null && tsChecks !== null && tsClean !== null);
      const allTs = [tsApproved, tsChecks, tsClean, tsCombined, tsHead].filter(t => t !== null);
      const latestTransition = allTs.length > 0 ? Math.max(...allTs) : null;

      const prior = pk ? priorObs[pk] : null;
      let priorAnchor = null;
      if (
        isPlainObject(prior) &&
        prior.is_approved_clean === true &&
        prior.verified === true &&
        headSha !== null &&
        prior.head_sha === headSha
      ) {
        priorAnchor = parseIsoMs(prior.anchor_at ?? prior.first_observed_at);
      }

      if (hasTransitionProof && latestTransition !== null) {
        const effectiveAnchor = priorAnchor !== null ? Math.max(priorAnchor, latestTransition) : latestTransition;
        if (pk) {
          nextObs[pk] = {
            head_sha: headSha,
            is_approved_clean: true,
            verified: true,
            anchor_at: isoZ(effectiveAnchor),
            observed_at: nowIso
          };
        }
        const hours = (nowMs - effectiveAnchor) / 3600_000;
        if (hours >= effApprovedCleanHours) {
          blockerCodes.push('pr_approved_clean_unmerged_24h');
          ageHours = hours;
          ageBasis = 'approved_and_clean_since';
          continuousCleanVerified = true;
        } else {
          trackingApprovedClean.push({
            thread_id: ownerThreadId,
            pr_key: pk,
            pr_url: prUrl,
            head_sha: headSha,
            continuous_clean_verified: true,
            anchor_at: isoZ(effectiveAnchor),
            age_hours: Number(hours.toFixed(2)),
            remaining_hours: Number((effApprovedCleanHours - hours).toFixed(2)),
            reason: 'below_threshold'
          });
        }
      } else {
        const missingReason =
          tsApproved === null
            ? 'missing_approved_at_evidence'
            : tsChecks === null
              ? 'missing_checks_completed_at'
              : 'missing_merge_state_transition_evidence';
        if (pk) {
          nextObs[pk] = {
            head_sha: headSha,
            is_approved_clean: true,
            verified: false,
            anchor_at: latestTransition !== null ? isoZ(latestTransition) : null,
            observed_at: nowIso
          };
        }
        trackingApprovedClean.push({
          thread_id: ownerThreadId,
          pr_key: pk,
          pr_url: prUrl,
          head_sha: headSha,
          continuous_clean_verified: false,
          reason: missingReason
        });
      }
    } else if (pk) {
      nextObs[pk] = {head_sha: headSha, is_approved_clean: false, observed_at: nowIso};
    }

    const prUpdated = parseIsoMs(pr.updatedAt ?? pr.updated_at);
    const prCondSince = parseIsoMs(pr.conditionSince ?? pr.dirtySince ?? pr.unstableSince ?? pr.draftSince);
    const stallAnchor = prCondSince ?? prUpdated;
    const stallBasis = prCondSince !== null ? 'condition_since' : 'time_since_last_pr_activity';
    const stallHours = stallAnchor !== null ? (nowMs - stallAnchor) / 3600_000 : null;

    if (isVoteActivelyPending(pr, labels)) {
      const voteDeadline = parseIsoMs(pr.voteDeadline ?? pr.vote_deadline);
      const hasWake = hasPrDeadlineOnceWake(enabledTasks, ownerThreadId, pk, prUrl, voteDeadline);
      if (voteDeadline !== null && nowMs >= voteDeadline) {
        blockerCodes.push('pr_vote_deadline_reached');
        if (ageHours === null) {
          ageHours = (nowMs - voteDeadline) / 3600_000;
          ageBasis = 'past_vote_deadline';
        }
      } else if (voteDeadline !== null && nowMs < voteDeadline) {
        if (!coverage.schedules_provided) {
          incompleteEvidence.push({
            thread_id: ownerThreadId,
            pr_key: pk,
            pr_url: prUrl,
            reason: 'missing_schedules_for_vote_wake_check'
          });
        } else if (!hasWake) {
          blockerCodes.push('pr_vote_missing_deadline_wake');
          if (ageHours === null) {
            ageHours = stallHours;
            ageBasis = 'vote_deadline_unarmed';
          }
        }
      }
      if (stallHours !== null && stallHours >= effPrStalledHours) {
        if (voteDeadline === null || nowMs >= voteDeadline || (coverage.schedules_provided && !hasWake)) {
          blockerCodes.push('pr_format_spec_vote_48h');
          if (ageHours === null) {
            ageHours = stallHours;
            ageBasis = stallBasis;
          }
        }
      }
    }

    if (stallHours !== null && stallHours >= effPrStalledHours) {
      if (mergeState === 'DIRTY' || mergeable === 'CONFLICTING') blockerCodes.push('pr_dirty_48h');
      if (mergeState === 'UNSTABLE') blockerCodes.push('pr_unstable_48h');
      if (isDraft) blockerCodes.push('pr_draft_48h');
      if (blockerCodes.length > 0 && ageHours === null) {
        ageHours = stallHours;
        ageBasis = stallBasis;
      }
    }

    if (blockerCodes.length === 0) {
      return {hadBlocker: false, isHealthyWatched: !isDraft && pr.watching === true};
    }

    const sortedCodes = [...new Set(blockerCodes)].sort();
    const anchorToken = headSha ?? (prUpdated !== null ? isoZ(prUpdated) : 'pr');
    const ownerToken = ownerThreadId ?? 'orphan';
    const targetToken = `pr:${pk ?? prUrl}:${ownerToken}`;
    const memberId = sha256Prefix(`${targetToken}|${sortedCodes.join('+')}|${anchorToken}`);

    if (
      inboxState.openMemberIds.has(memberId) ||
      (pk && inboxState.openPrKeys.has(pk)) ||
      (ownerThreadId && inboxState.openWholeThreadIds.has(ownerThreadId))
    ) {
      exclude('in_inbox_active_or_open');
      return {hadBlocker: true, isHealthyWatched: false};
    }
    if (inboxState.answeredMemberIds.has(memberId)) {
      exclude('already_answered_this_period');
      return {hadBlocker: true, isHealthyWatched: false};
    }

    blockedCandidates.push({
      member_id: memberId,
      scope: 'pr',
      business_owner_thread_id: ownerThreadId,
      thread_link: ownerLink,
      title: String(pr.title ?? ownerTitle ?? prUrl ?? pk ?? 'Unnamed PR').trim(),
      pr_key: pk,
      pr_url: prUrl,
      head_sha: headSha,
      blocker_codes: sortedCodes,
      age_hours: ageHours !== null ? Number(ageHours.toFixed(2)) : null,
      age_basis: ageBasis,
      continuous_clean_verified: continuousCleanVerified
    });
    return {hadBlocker: true, isHealthyWatched: false};
  };

  for (const row of threadsList) {
    const tid = String(row.threadId ?? row.thread_id ?? row.id ?? '').trim();
    const title = String(row.title ?? row.name ?? '').trim();
    const link = typeof row.link === 'string' && row.link.trim() ? row.link.trim() : null;
    if (!tid) continue;
    if (isSettled(row)) {
      exclude('settled');
      continue;
    }
    if (standingIds.has(tid) || row.isStandingService === true) {
      exclude('standing_service');
      continue;
    }
    if (row.pinned === true || row.isPinned === true) {
      exclude('pinned');
      continue;
    }
    if (isSideChatGroup(row)) {
      exclude('side_chat_group');
      continue;
    }
    if (isSubagent(row)) {
      exclude('subagent_or_delegate');
      continue;
    }

    const haystack = [title, row.notes ?? '', row.hold_reason ?? '', ...(Array.isArray(row.tags) ? row.tags : [])].join(' ');
    if (
      inboxState.explicitHoldThreads.has(tid) ||
      row.confidential_no_standup === true ||
      row.explicit_hold === true ||
      row.hold === true ||
      holdRes.some(rx => rx.test(haystack))
    ) {
      exclude('explicit_hold_thread');
      continue;
    }

    const mergedPrs = [];
    const seenPks = new Set();
    for (const tpr of threadLinkedPrsRaw(row)) {
      const pk = normalizePrKey(tpr);
      const enriched = {...tpr};
      if (pk && prByKey.has(pk)) {
        const ext = prByKey.get(pk);
        Object.assign(enriched, ext);
        if (!('watching' in ext) && 'watching' in tpr) enriched.watching = tpr.watching;
        if (!('source' in ext) && 'source' in tpr) enriched.source = tpr.source;
      }
      mergedPrs.push(enriched);
      if (pk) seenPks.add(pk);
    }
    for (const p of prByThread.get(tid) ?? []) {
      const pk = normalizePrKey(p);
      if (pk && seenPks.has(pk)) continue;
      mergedPrs.push({...p});
      if (pk) seenPks.add(pk);
    }
    for (const pk of threadPrKeys.get(tid) ?? []) {
      if (seenPks.has(pk) || !prByKey.has(pk)) continue;
      mergedPrs.push({...prByKey.get(pk)});
      seenPks.add(pk);
    }

    const hasAuthoredOpenPr = mergedPrs.some(
      p => !['MERGED', 'CLOSED'].includes(String(p.state ?? '').trim().toUpperCase()) && checkPrOwnership(p, true) === 'authored'
    );
    if (
      row.isReadOnlyWatch === true ||
      row.isExternalPrWatch === true ||
      (READONLY_WATCH_TITLE_RE.test(title) && !hasAuthoredOpenPr)
    ) {
      exclude('external_pr_readonly_watch');
      continue;
    }

    let anyPrBlocker = false;
    let hasHealthyWatchedPr = false;
    for (const pr of mergedPrs) {
      const pk = normalizePrKey(pr);
      const stUpper = String(pr.state ?? '').trim().toUpperCase();
      const msUpper = String(pr.mergeStateStatus ?? pr.merge_state_status ?? '').trim().toUpperCase();
      if (
        pr.watching === true &&
        stUpper === 'OPEN' &&
        pr.isDraft !== true &&
        msUpper !== 'DIRTY' &&
        msUpper !== 'UNSTABLE'
      ) {
        hasHealthyWatchedPr = true;
      }
      if (pk && canonicalPrOwner.get(pk) !== tid) {
        exclude('duplicate_pr_link_non_canonical_owner');
        continue;
      }
      const r = evaluateSinglePr(pr, {
        ownerThreadId: tid,
        ownerTitle: title,
        ownerLink: link,
        linkedFromOwner: true
      });
      if (r.hadBlocker) anyPrBlocker = true;
      if (r.isHealthyWatched) hasHealthyWatchedPr = true;
    }

    const curStatus = threadStatus(row);
    const runStatus = latestRunStatus(row);
    const termStatus = latestTerminalStatus(row);
    const isActivelyRunning =
      row.isWorking === true ||
      row.working === true ||
      ACTIVE_STATES.has(curStatus) ||
      ACTIVE_STATES.has(runStatus);
    if (isActivelyRunning) {
      exclude('active_or_recovering');
      continue;
    }

    const threadBlockers = [];
    let threadAgeHours = null;
    let threadAgeBasis = null;
    let incidentAnchor = null;

    const latestRunId = String(row.latestRunId ?? row.latest_run_id ?? '').trim() || null;
    const latestTermRunId = String(row.latestTerminalRunId ?? row.latest_terminal_run_id ?? '').trim() || null;
    const latestRunCompleted = COMPLETED_STATES.has(runStatus);
    const terminalFailedCurrent =
      FAILED_STATES.has(termStatus) &&
      !latestRunCompleted &&
      !COMPLETED_STATES.has(curStatus) &&
      ((latestRunId === null && latestTermRunId === null) ||
        (latestRunId !== null && latestTermRunId === latestRunId));

    if ((FAILED_STATES.has(curStatus) && !latestRunCompleted) || FAILED_STATES.has(runStatus) || terminalFailedCurrent) {
      threadBlockers.push('thread_failed_or_interrupted');
      incidentAnchor = latestRunId ?? latestTermRunId ?? String(row.updatedAt ?? 'failed');
      threadAgeBasis = 'immediate_failure_state';
    } else if (curStatus === 'idle') {
      if (isSnoozed(row, nowMs)) {
        exclude('snoozed');
      } else if (row.blockedOnThreadWait === true) {
        exclude('planned_thread_wait');
      } else if (activeScheduleIds.has(tid)) {
        exclude('has_active_schedule');
      } else {
        const pendingBg = pendingBackgroundCount(row);
        if (pendingBg === null) {
          incompleteEvidence.push({thread_id: tid, title, reason: 'missing_background_task_evidence'});
        } else if (pendingBg > 0) {
          exclude('has_pending_background_tasks');
        } else if (hasHealthyWatchedPr) {
          exclude('healthy_watched_pr_waiting_review');
        } else {
          const lastActMs = parseIsoMs(
            row.lastActivityAt ?? row.last_activity_at ?? row.lastMessageAt ?? row.last_message_at ?? row.updatedAt ?? row.updated_at
          );
          if (lastActMs === null) {
            incompleteEvidence.push({thread_id: tid, title, reason: 'missing_thread_timestamp'});
          } else {
            const idleH = (nowMs - lastActMs) / 3600_000;
            if (idleH >= effIdleHours && !anyPrBlocker) {
              threadBlockers.push('thread_idle_stalled_24h');
              threadAgeHours = idleH;
              threadAgeBasis = 'idle_since_last_activity';
              incidentAnchor = isoZ(lastActMs);
            }
          }
        }
      }
    }

    if (threadBlockers.length > 0) {
      const sortedCodes = [...new Set(threadBlockers)].sort();
      const memberId = sha256Prefix(`thread:${tid}|${sortedCodes.join('+')}|${incidentAnchor}`);
      if (inboxState.openMemberIds.has(memberId) || inboxState.openWholeThreadIds.has(tid)) {
        exclude('in_inbox_active_or_open');
      } else if (inboxState.answeredMemberIds.has(memberId)) {
        exclude('already_answered_this_period');
      } else {
        blockedCandidates.push({
          member_id: memberId,
          scope: 'thread',
          business_owner_thread_id: tid,
          thread_link: link,
          title: title || tid,
          pr_key: null,
          pr_url: null,
          head_sha: null,
          blocker_codes: sortedCodes,
          age_hours: threadAgeHours !== null ? Number(threadAgeHours.toFixed(2)) : null,
          age_basis: threadAgeBasis,
          continuous_clean_verified: null
        });
      }
    }
  }

  for (const pr of prRows) {
    const pk = normalizePrKey(pr);
    if (pk && claimedPrKeys.has(pk)) continue;
    const state = String(pr.state ?? '').trim().toUpperCase();
    if (state === 'MERGED' || state === 'CLOSED') continue;
    if (!coverage.orphan_pr_check_allowed) {
      unmatchedPrsUnverified.push({
        pr_key: pk,
        pr_url: canonicalPrUrl(pr) ?? canonicalPrUrl(pk),
        reason: 'orphan_check_skipped_incomplete_thread_coverage'
      });
      continue;
    }
    evaluateSinglePr(pr, {
      ownerThreadId: null,
      ownerTitle: String(pr.title ?? '').trim(),
      ownerLink: null,
      linkedFromOwner: false
    });
  }

  blockedCandidates.sort((a, b) => {
    const ka = `${a.business_owner_thread_id ?? '~orphan'}|${a.pr_key ?? ''}|${a.member_id}`;
    const kb = `${b.business_owner_thread_id ?? '~orphan'}|${b.pr_key ?? ''}|${b.member_id}`;
    return ka.localeCompare(kb);
  });

  const fingerprint = blockedCandidates.length > 0 ? sha256Prefix(blockedCandidates.map(c => c.member_id).join(',')) : null;
  const eventKey = fingerprint ? `maintenance-blocked-tasks-${effPeriodKey}-${fingerprint}` : null;
  const alreadyReported = Boolean(eventKey && inboxState.answeredEventKeys.has(eventKey));
  const shouldNotify = blockedCandidates.length > 0 && !alreadyReported && escalateToHub;

  const inboxHandoff = shouldNotify
    ? renderBundledHandoff(blockedCandidates, {
        eventKey,
        periodKey: effPeriodKey,
        fingerprint,
        maintThreadId: roleThreadId(workflowConfig, 'maintenance'),
        hubThreadId: roleThreadId(workflowConfig, 'decision_report_inbox', 'main'),
        bundleRef
      })
    : null;

  return {
    enabled: respectFeatureGate ? featureEnabled : true,
    feature_enabled: featureEnabled,
    escalate_to_hub: escalateToHub,
    now: nowIso,
    period_key: effPeriodKey,
    thresholds: {
      idle_hours: effIdleHours,
      approved_clean_hours: effApprovedCleanHours,
      pr_stalled_hours: effPrStalledHours
    },
    coverage,
    blocked_count: blockedCandidates.length,
    blocked_candidates: blockedCandidates,
    tracking_approved_clean: trackingApprovedClean,
    incomplete_evidence: incompleteEvidence,
    unmatched_prs_unverified: unmatchedPrsUnverified,
    excluded_counts: excludedCounts,
    fingerprint,
    event_key: eventKey,
    already_reported: alreadyReported,
    should_notify: shouldNotify,
    inbox_handoff: inboxHandoff,
    next_observations: nextObs
  };
}

export function parseBundleReply(replyText, routingTargets) {
  const trimmed = String(replyText ?? '').trim();
  if (!trimmed) throw new Error('Reply text must be non-empty');
  const bySlot = new Map(routingTargets.map(t => [String(t.slot).toUpperCase(), t]));

  if (/^[A-Z]+\d+(?:\s*[+,，、\s]\s*[A-Z]+\d+)*$/i.test(trimmed)) {
    const chosen = [];
    const seen = new Map();
    for (const m of trimmed.matchAll(/([A-Za-z]+)(\d+)/g)) {
      const slot = m[1].toUpperCase();
      const optId = m[2];
      const target = bySlot.get(slot);
      if (!target) throw new Error(`Unknown bundle slot "${slot}"`);
      if (seen.has(slot) && seen.get(slot) !== optId) {
        throw new Error(`Conflicting choices for slot "${slot}": "${seen.get(slot)}" vs "${optId}"`);
      }
      const opt = target.options.find(o => o.id === optId);
      if (!opt) throw new Error(`Unknown option "${optId}" for slot "${slot}"`);
      if (!seen.has(slot)) {
        seen.set(slot, optId);
        chosen.push({target, opt});
      }
    }
    return chosen;
  }

  if (/^\d+$/.test(trimmed)) {
    if (routingTargets.length === 1) {
      const target = routingTargets[0];
      const opt = target.options.find(o => o.id === trimmed);
      if (!opt) throw new Error(`Unknown option "${trimmed}" for single-item bundle`);
      return [{target, opt}];
    }
    if (trimmed === '1') return routingTargets.map(t => ({target: t, opt: t.options[0]}));
    if (trimmed === '2') {
      return routingTargets.map(t => ({
        target: t,
        opt: t.options.find(o => o.action === 'defer') ?? {id: 'defer', action: 'defer', target: 'none', label: 'Defer'}
      }));
    }
    throw new Error(`Numeric reply "${trimmed}" is not valid for multi-item bundle; use "1", "2", or slot choices like "B1"`);
  }

  throw new Error(`Unrecognized bundle reply "${trimmed}"; expected option number or slot choices like "B1" / "A2+B1"`);
}

function eventMemberKey(eventKey, memberId) {
  return `${eventKey}::${memberId}`;
}

export function routeBlockedBundleReply(bundle, replyText, state = {}, {now = null, expectedEventKey = null} = {}) {
  if (!isPlainObject(bundle) || !Array.isArray(bundle.routing_targets)) {
    throw new Error('bundle must be an object containing a "routing_targets" array');
  }
  const rawEk = bundle.event_key;
  if (typeof rawEk !== 'string' || !rawEk || rawEk !== rawEk.trim()) {
    throw new Error('bundle.event_key must be a non-empty string with no surrounding whitespace');
  }
  const eventKey = rawEk;
  if (expectedEventKey !== null && expectedEventKey !== undefined && (typeof expectedEventKey !== 'string' || expectedEventKey !== eventKey)) {
    throw new Error(`Bundle event_key mismatch: expected "${expectedEventKey}" but loaded bundle has "${eventKey}"`);
  }
  const maintTid = String(bundle.owner_thread_id ?? 'maintenance').trim();
  const hubTid = typeof bundle.hub_thread_id === 'string' && bundle.hub_thread_id.trim() ? bundle.hub_thread_id.trim() : null;

  const nowMs = now === null || now === undefined ? Date.now() : parseIsoMs(String(now));
  const nowIso = isoZ(nowMs ?? Date.now());

  const nextState = {
    pending_dispatches: {...(state?.pending_dispatches ?? {})},
    dispatched_members: {...(state?.dispatched_members ?? {})}
  };

  const selections = parseBundleReply(replyText, bundle.routing_targets);
  const dispatches = [];
  const alreadyDispatched = [];
  const pendingReconciliation = [];

  for (const {target, opt} of selections) {
    const mid = target.member_id;
    const evMid = eventMemberKey(eventKey, mid);
    if (evMid in nextState.dispatched_members) {
      alreadyDispatched.push(mid);
      continue;
    }
    if (mid in nextState.pending_dispatches) {
      pendingReconciliation.push({
        ...nextState.pending_dispatches[mid],
        resend_allowed: false,
        next_action: 'reconcile_target_thread_via_t3_thread_read'
      });
      continue;
    }

    let destTid = null;
    if (opt.target === 'business_owner') {
      destTid = target.business_owner_thread_id;
      if (!destTid) throw new Error(`Orphan member ${mid} cannot route owner-execution action "${opt.action}"`);
    } else if (opt.target === 'maintenance') {
      destTid = maintTid;
    } else if (opt.target === 'hub') {
      if (!hubTid) throw new Error(`Bundle is missing hub_thread_id required to route orphan ownership confirmation for ${mid}`);
      destTid = hubTid;
    }

    const cid = `blocked-bundle:${eventKey}:${mid}:${opt.id}`;
    const entry = {
      event_key: eventKey,
      member_id: mid,
      slot: target.slot,
      choice: opt.id,
      action: opt.action,
      target_role: opt.target,
      target_thread_id: destTid,
      pr_url: target.pr_url ?? null,
      client_request_id: cid,
      attempt: 1,
      used_reconciliation_evidence_refs: [],
      status: destTid === null ? 'dispatched' : 'pending',
      resend_allowed: false,
      prepared_at: nowIso
    };
    if (destTid === null) {
      nextState.dispatched_members[evMid] = entry;
    } else {
      nextState.pending_dispatches[mid] = entry;
      dispatches.push(entry);
    }
  }

  const allIds = bundle.routing_targets.map(t => t.member_id);
  const remaining = allIds.filter(mid => !(eventMemberKey(eventKey, mid) in nextState.dispatched_members));
  return {
    event_key: eventKey,
    dispatches,
    already_dispatched: alreadyDispatched,
    pending_reconciliation: pendingReconciliation,
    remaining_member_ids: remaining,
    bundle_resolved: remaining.length === 0,
    state: nextState
  };
}

export function reconcileBlockedBundleDispatch(
  bundle,
  memberId,
  outcome,
  state,
  {messageId = null, evidenceRef = null, now = null} = {}
) {
  if (outcome !== 'confirmed_delivered' && outcome !== 'confirmed_not_delivered') {
    throw new Error('outcome must be "confirmed_delivered" or "confirmed_not_delivered"');
  }
  if (!isPlainObject(bundle) || !Array.isArray(bundle.routing_targets)) {
    throw new Error('bundle must be an object containing a "routing_targets" array');
  }
  const rawEk = bundle.event_key;
  if (typeof rawEk !== 'string' || !rawEk || rawEk !== rawEk.trim()) {
    throw new Error('bundle.event_key must be a non-empty string with no surrounding whitespace');
  }
  const eventKey = rawEk;
  const allIds = bundle.routing_targets.filter(t => isPlainObject(t) && t.member_id).map(t => t.member_id);
  if (!allIds.includes(memberId)) {
    throw new Error(`member_id "${memberId}" does not belong to bundle "${eventKey}"`);
  }

  const nextState = {
    pending_dispatches: {...(state?.pending_dispatches ?? {})},
    dispatched_members: {...(state?.dispatched_members ?? {})}
  };
  const evMid = eventMemberKey(eventKey, memberId);

  if (outcome === 'confirmed_delivered' && evMid in nextState.dispatched_members) {
    const remaining = allIds.filter(mid => !(eventMemberKey(eventKey, mid) in nextState.dispatched_members));
    return {
      already_dispatched: true,
      retry_dispatch: null,
      remaining_member_ids: remaining,
      bundle_resolved: remaining.length === 0,
      state: nextState
    };
  }
  if (!(memberId in nextState.pending_dispatches)) {
    throw new Error(`No pending dispatch found for member_id "${memberId}"`);
  }

  const nowMs = now === null || now === undefined ? Date.now() : parseIsoMs(String(now));
  const nowIso = isoZ(nowMs ?? Date.now());
  const pending = {...nextState.pending_dispatches[memberId]};
  const rawPendingEk = pending.event_key;
  if (typeof rawPendingEk !== 'string' || !rawPendingEk || rawPendingEk !== eventKey) {
    throw new Error(
      `Pending dispatch for member_id "${memberId}" belongs to event_key "${rawPendingEk || '<missing>'}", ` +
      `not bundle event_key "${eventKey}"`
    );
  }
  const pendingEvMid = eventMemberKey(rawPendingEk, memberId);
  const usedRefs = Array.isArray(pending.used_reconciliation_evidence_refs) ? [...pending.used_reconciliation_evidence_refs] : [];

  if (outcome === 'confirmed_delivered') {
    const normMsg = String(messageId ?? '').trim();
    const normEv = String(evidenceRef ?? '').trim();
    if (!normMsg && !normEv) throw new Error('confirmed_delivered requires messageId or fresh positive evidenceRef');
    if (normEv && usedRefs.includes(normEv)) {
      throw new Error(`Cannot confirm delivery using evidenceRef "${normEv}" already consumed as a not-delivered readback`);
    }
    pending.status = 'dispatched';
    pending.message_id = normMsg || null;
    pending.evidence_ref = normEv || null;
    pending.confirmed_at = nowIso;
    delete nextState.pending_dispatches[memberId];
    nextState.dispatched_members[pendingEvMid] = pending;
    const remaining = allIds.filter(mid => !(eventMemberKey(eventKey, mid) in nextState.dispatched_members));
    return {
      confirmed: true,
      retry_dispatch: null,
      remaining_member_ids: remaining,
      bundle_resolved: remaining.length === 0,
      state: nextState
    };
  }

  const normEv = String(evidenceRef ?? '').trim();
  if (!normEv) throw new Error('confirmed_not_delivered requires evidenceRef proving target thread readback');
  if (usedRefs.includes(normEv)) {
    throw new Error(
      `Reconciliation evidenceRef "${normEv}" was already consumed for an earlier retry; ` +
      'perform a fresh t3_thread_read after the latest send attempt before authorizing another retry.'
    );
  }
  usedRefs.push(normEv);
  pending.used_reconciliation_evidence_refs = usedRefs;
  pending.attempt = Number(pending.attempt ?? 1) + 1;
  pending.reconciled_not_delivered_at = nowIso;
  pending.reconciliation_evidence_ref = normEv;
  pending.retrying_after_reconciliation = true;
  nextState.pending_dispatches[memberId] = pending;
  const remaining = allIds.filter(mid => !(eventMemberKey(eventKey, mid) in nextState.dispatched_members));
  return {
    confirmed: false,
    retry_dispatch: pending,
    remaining_member_ids: remaining,
    bundle_resolved: remaining.length === 0,
    state: nextState
  };
}
