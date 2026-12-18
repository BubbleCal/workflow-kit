// Deterministic, fail-closed Anti-Pileup Auto-Settle Sweep guard for T3-native instances.
import {existsSync, readFileSync} from 'node:fs';

export const DEFAULT_PRESERVE_PATTERNS = [
  '\\bconfidential\\b',
  '保密',
  '\\bcoordinated\\s+hold\\b',
  '\\bdo\\s+not\\s+settle\\b',
  '暂不\\s*settle',
  'owner_settleable\\s*:\\s*false',
  '保留原线程未结项',
  '\\bauto-archived-private\\b'
];

const READONLY_OR_DELEGATE_RE = /(?:只读复审|只读审查|只读调研|read-?only\s+review|PR\s*审查|PMC|Gate\s*[12]|delegate|subagent|复审\s*·)/i;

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

function extractStandingServiceIds(workflowConfig) {
  const ids = new Set();
  if (!isPlainObject(workflowConfig)) return ids;
  for (const section of ['roles', 'services', 'service_authorizations', 'standing_services']) {
    const block = workflowConfig[section];
    if (!isPlainObject(block)) continue;
    for (const val of Object.values(block)) {
      if (typeof val === 'string' && val.trim()) {
        ids.add(val.trim());
      } else if (isPlainObject(val)) {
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

function extractSideChatGroupId(workflowConfig) {
  if (!isPlainObject(workflowConfig)) return null;
  const g = workflowConfig.features?.side_chat_group ?? workflowConfig.side_chat_group;
  return isPlainObject(g) && typeof g.id === 'string' && g.id.trim() ? g.id.trim() : null;
}

function isInGroup(row, groupId) {
  return Boolean(groupId && isPlainObject(row.group) && typeof row.group.id === 'string' && row.group.id.trim() === groupId);
}

function parseEventTimeMs(item) {
  for (const key of ['forwarded_at', 'settled_at', 'resolved_at', 'reported_at', 'updated_at']) {
    if (typeof item[key] === 'string' && item[key].trim()) {
      const ms = Date.parse(item[key].trim());
      if (!Number.isNaN(ms)) return ms;
    }
  }
  return null;
}

function extractInboxSets(inbox, preserveRes) {
  const activeHold = new Set();
  const explicitHold = new Set();
  const resolvedClosure = new Set();
  const settledLatestMs = new Map();
  const unsettledLatestMs = new Map();
  const unsettledUnknownTs = new Set();
  if (!isPlainObject(inbox)) return {activeHold, explicitHold, resolvedClosure};

  if (isPlainObject(inbox.active_item) && typeof inbox.active_item.owner_thread_id === 'string') {
    activeHold.add(inbox.active_item.owner_thread_id.trim());
  }
  for (const key of ['open_decisions', 'pending_completions']) {
    for (const item of inbox[key] ?? []) {
      if (isPlainObject(item) && typeof item.owner_thread_id === 'string' && item.owner_thread_id.trim()) {
        activeHold.add(item.owner_thread_id.trim());
      }
    }
  }

  for (const bucket of ['recent_forwarded', 'recent_settled', 'recent_completions']) {
    for (const item of inbox[bucket] ?? []) {
      if (!isPlainObject(item) || typeof item.owner_thread_id !== 'string' || !item.owner_thread_id.trim()) continue;
      const tid = item.owner_thread_id.trim();
      const ts = parseEventTimeMs(item);
      const blob = ['event_key', 'task_id', 'user_reply', 'human_reply', 'reply', 'note', 'short_topic', 'resolution']
        .map(k => String(item[k] ?? ''))
        .join(' ');
      const isExplicitHold =
        item.confidential_no_standup === true ||
        item.owner_settleable === false ||
        preserveRes.some(rx => rx.test(blob));
      if (isExplicitHold) {
        explicitHold.add(tid);
        continue;
      }
      if (item.settled === false || item.milestone_only === true) {
        if (ts === null) unsettledUnknownTs.add(tid);
        else if (!unsettledLatestMs.has(tid) || ts > unsettledLatestMs.get(tid)) unsettledLatestMs.set(tid, ts);
        continue;
      }
      if (bucket === 'recent_settled') {
        resolvedClosure.add(tid);
        if (ts !== null && (!settledLatestMs.has(tid) || ts > settledLatestMs.get(tid))) {
          settledLatestMs.set(tid, ts);
        }
      } else if (bucket === 'recent_forwarded') {
        const reply = String(item.user_reply ?? item.human_reply ?? item.reply ?? '');
        if (
          item.settled === true ||
          /(?:\bauto-archived\b(?!-private)|\bauto-settled\b|\bauto-withdrawn-resolved\b|settle\s*原线程)/i.test(reply)
        ) {
          resolvedClosure.add(tid);
          if (ts !== null && (!settledLatestMs.has(tid) || ts > settledLatestMs.get(tid))) {
            settledLatestMs.set(tid, ts);
          }
        }
      }
    }
  }

  // Order-independent hold resolution: any unsettled follow-up newer than (or without timestamp compared to)
  // the latest settled event protects the thread regardless of array ordering.
  for (const tid of unsettledUnknownTs) activeHold.add(tid);
  for (const [tid, unsetTs] of unsettledLatestMs.entries()) {
    const setTs = settledLatestMs.get(tid);
    if (setTs === undefined || unsetTs >= setTs) activeHold.add(tid);
  }

  for (const tid of explicitHold) resolvedClosure.delete(tid);
  for (const tid of activeHold) resolvedClosure.delete(tid);
  return {activeHold, explicitHold, resolvedClosure};
}

function extractTrainIndex(train) {
  const index = new Map();
  if (!isPlainObject(train)) return index;
  const record = (tid, status) => {
    if (typeof tid !== 'string' || !tid.trim()) return;
    const key = tid.trim();
    const entry = index.get(key) ?? {total: 0, completed: 0, active_statuses: []};
    entry.total += 1;
    const norm = String(status ?? '').trim().toLowerCase();
    if (['completed', 'adopted', 'done', 'closed', 'cancelled', 'superseded'].includes(norm)) {
      entry.completed += 1;
    } else {
      entry.active_statuses.push(norm || 'unknown');
    }
    index.set(key, entry);
  };
  for (const item of train.registered_items ?? []) {
    if (!isPlainObject(item)) continue;
    record(item.owner_thread_id, item.status);
    for (const sub of item.subscriber_thread_ids ?? []) record(sub, item.status);
  }
  return index;
}

function threadIdOf(row) {
  return String(row.threadId ?? row.thread_id ?? row.id ?? '').trim();
}

function isSettled(row) {
  if (row.settled === true || row.isSettled === true) return true;
  const shelf = String(row.shelf ?? row.attentionState ?? row.status ?? '').trim().toLowerCase();
  return shelf === 'settled';
}

function isExplicitlyCompleted(row) {
  if (row.isWorking === true || row.working === true) return false;
  const pendingReqs = row.pendingRequestCount ?? row.pending_request_count;
  if (typeof pendingReqs === 'number' && pendingReqs > 0) return false;
  const state = String(row.runState ?? row.workState ?? row.state ?? row.status ?? '').trim().toLowerCase();
  return state === 'completed' || state === 'done';
}

function openPrCount(row) {
  let countField = null;
  for (const key of ['openPullRequestCount', 'open_pull_request_count']) {
    const val = row[key];
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
      countField = val;
      break;
    }
  }

  let hasList = false;
  let listOpenCount = 0;
  for (const key of ['pullRequests', 'linkedPullRequests', 'prs']) {
    const prs = row[key];
    if (Array.isArray(prs)) {
      hasList = true;
      for (const pr of prs) {
        if (!isPlainObject(pr)) return null;
        const state = String(pr.state ?? '').trim().toUpperCase();
        if (state === 'OPEN' || state === 'DRAFT') listOpenCount += 1;
        else if (state === 'MERGED' || state === 'CLOSED') continue;
        else return null; // Unknown or null PR state cannot prove PR is closed/merged.
      }
      break;
    }
  }

  if (hasList && countField !== null) {
    if (listOpenCount > 0 || countField > 0) return Math.max(listOpenCount, countField);
    return 0;
  }
  if (hasList) return listOpenCount;
  return countField;
}

function watchState(row) {
  let hasZeroEvidence = false;
  if (row.watching === true) return 'active';
  if (row.watching === false) hasZeroEvidence = true;

  for (const key of ['activeWatchCount', 'active_watch_count']) {
    const val = row[key];
    if (typeof val === 'number' && Number.isInteger(val)) {
      if (val > 0) return 'active';
      if (val === 0) hasZeroEvidence = true;
    }
  }

  for (const key of ['pullRequests', 'linkedPullRequests', 'prs']) {
    const prs = row[key];
    if (Array.isArray(prs)) {
      if (prs.some(pr => isPlainObject(pr) && pr.watching === true)) return 'active';
      // Only treat a PR list as positive zero-watch evidence if empty or every entry has explicit watching === false.
      if (prs.length === 0 || prs.every(pr => isPlainObject(pr) && pr.watching === false)) {
        hasZeroEvidence = true;
      }
    }
  }

  return hasZeroEvidence ? 'none' : 'unknown';
}

function pendingBackgroundCount(row) {
  for (const key of ['pendingBackgroundTasks', 'pending_background_tasks']) {
    const bg = row[key];
    if (Array.isArray(bg)) return bg.length;
    if (typeof bg === 'number' && Number.isInteger(bg) && bg >= 0) return bg;
  }
  const val = row.activeBackgroundTaskCount;
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0) return val;
  return null;
}

export function evaluateSweepCandidates(threadsInput, {inbox, workflowConfig, train = null, preservePatterns = []} = {}) {
  const threads = Array.isArray(threadsInput)
    ? threadsInput
    : isPlainObject(threadsInput) && Array.isArray(threadsInput.threads ?? threadsInput.items)
      ? (threadsInput.threads ?? threadsInput.items)
      : null;
  if (!threads) {
    throw new Error('threads input must be a JSON array or an object containing a "threads" array');
  }
  if (!isPlainObject(inbox)) throw new Error('inbox must be a JSON object');
  if (!isPlainObject(workflowConfig)) throw new Error('workflowConfig must be a JSON object');
  if (train !== null && train !== undefined && !isPlainObject(train)) {
    throw new Error('train must be a JSON object when provided');
  }

  const patterns = [...DEFAULT_PRESERVE_PATTERNS, ...preservePatterns];
  const preserveRes = patterns.map(pat => new RegExp(pat, 'i'));
  const standingIds = extractStandingServiceIds(workflowConfig);
  const sideChatGroupId = extractSideChatGroupId(workflowConfig);
  const {activeHold, explicitHold, resolvedClosure} = extractInboxSets(inbox, preserveRes);
  const trainIndex = extractTrainIndex(train);

  const settleCandidates = [];
  const manualReviewCandidates = [];
  const excludedCounts = {};
  const excludedSamples = [];
  let alreadySettled = 0;

  const exclude = (tid, title, reason) => {
    excludedCounts[reason] = (excludedCounts[reason] ?? 0) + 1;
    if (excludedSamples.length < 40) excludedSamples.push({thread_id: tid, title, reason});
  };

  for (const row of threads) {
    if (!isPlainObject(row)) continue;
    const tid = threadIdOf(row);
    const title = String(row.title ?? row.name ?? '').trim();
    if (!tid) continue;
    if (isSettled(row)) {
      alreadySettled += 1;
      continue;
    }

    if (standingIds.has(tid) || row.isStandingService === true) {
      exclude(tid, title, 'standing_service');
      continue;
    }
    if (row.pinned === true || row.isPinned === true) {
      exclude(tid, title, 'pinned');
      continue;
    }
    if (isInGroup(row, sideChatGroupId)) {
      exclude(tid, title, 'side_chat_group');
      continue;
    }
    if (activeHold.has(tid)) {
      exclude(tid, title, 'in_inbox_active_or_open');
      continue;
    }

    const haystack = [title, row.notes ?? '', ...(Array.isArray(row.tags) ? row.tags : [])].join(' ');
    if (
      explicitHold.has(tid) ||
      row.owner_settleable === false ||
      row.confidential_no_standup === true ||
      preserveRes.some(rx => rx.test(haystack))
    ) {
      exclude(tid, title, 'explicit_preserve_hold');
      continue;
    }

    if (!isExplicitlyCompleted(row)) {
      exclude(tid, title, 'not_completed');
      continue;
    }

    const openPrs = openPrCount(row);
    if (openPrs === null) {
      exclude(tid, title, 'incomplete_pr_evidence');
      continue;
    }
    if (openPrs > 0) {
      exclude(tid, title, 'has_open_pr');
      continue;
    }

    const pendingBg = pendingBackgroundCount(row);
    if (pendingBg === null) {
      exclude(tid, title, 'incomplete_background_task_evidence');
      continue;
    }
    if (pendingBg > 0) {
      exclude(tid, title, 'has_pending_background_tasks');
      continue;
    }

    const watch = watchState(row);
    if (watch === 'active') {
      exclude(tid, title, 'has_active_pr_watch');
      continue;
    }
    if (watch === 'unknown') {
      exclude(tid, title, 'incomplete_watch_evidence');
      continue;
    }

    const trainInfo = trainIndex.get(tid) ?? null;
    if (trainInfo && trainInfo.active_statuses.length > 0) {
      exclude(tid, title, 'release_train_in_progress');
      continue;
    }

    const reasons = [];
    if (trainInfo && trainInfo.total > 0 && trainInfo.active_statuses.length === 0) {
      reasons.push('release_train_completed');
    }
    if (row.isDelegate === true || row.isSubagent === true || READONLY_OR_DELEGATE_RE.test(title)) {
      reasons.push('archived_readonly_review_or_delegate');
    }
    if (resolvedClosure.has(tid)) {
      reasons.push('inbox_resolved_closure');
    }

    const candidate = {
      thread_id: tid,
      title,
      reasons,
      open_pr_count: 0,
      pending_background_tasks: 0,
      release_train: trainInfo
    };
    if (reasons.length > 0) settleCandidates.push(candidate);
    else manualReviewCandidates.push(candidate);
  }

  return {
    total_inspected: threads.length,
    already_settled: alreadySettled,
    settle_candidate_count: settleCandidates.length,
    manual_review_count: manualReviewCandidates.length,
    settle_candidates: settleCandidates,
    manual_review_candidates: manualReviewCandidates,
    excluded_counts: excludedCounts,
    excluded_samples: excludedSamples
  };
}
