import {randomUUID} from 'node:crypto';
import {classifyWebCard, extractEffectiveTargets} from '../t3/web-decision-batch.mjs';
import {sanitizeUrl} from './dashboard-schema.mjs';
import {
  buildProjectPolicy,
  syncLocalProject,
  syncSingleProject,
  validateProjectConfigPolicy,
  validateRawInboxStructure,
  withProjectSyncLocks
} from './sync.mjs';

const ACTIVE_RUN_STATES = new Set(['running', 'working', 'starting', 'preparing', 'queued', 'resuming', 'retrying']);
const THREAD_READ_LIMIT = 3;
const THREAD_READ_MAX_CHARS = 1200;
const FAILED_STATES = new Set(['failed', 'error', 'interrupted', 'crashed', 'aborted', 'rolled_back']);
const COMPLETED_STATES = new Set(['completed', 'done', 'succeeded']);
const SUBAGENT_RELATIONSHIPS = new Set(['subagent', 'delegate', 'child_delegate']);
const TERMINAL_BG_STATES = new Set(['blocked', 'paused', 'disabled', 'cancelled', 'canceled', 'completed', 'succeeded', 'done', 'finished', 'expired', 'failed', 'error', 'stopped', 'terminated']);
const TERMINAL_SCHED_STATES = new Set(['blocked', 'paused', 'disabled', 'cancelled', 'canceled', 'completed', 'succeeded', 'done', 'finished', 'expired']);

const STANDING_GROUP_RE = /^(?:常驻服务与编排|Hubs|Standing Services|Workflow Services|System|深度学习笔记本|Study Notebooks|.+ Chats)$/i;
const READONLY_REVIEW_GROUP_RE = /^(?:PR\s*与\s*PMC\s*审查|Reviews|PR Reviews)$/i;
const READONLY_REVIEW_TITLE_RE = /^(?:PMC\s*(?:评审|投票审查)|PR\s*review\s*owner|Review\s+|只读(?:审查|评审|复审)|SRID\s*GA\s*预审|read-?only\s+review)/i;

const PAUSED_HOLD_RE = /(?:已按决定暂停|按(?:要求|决定|指示)暂停|暂时暂停|暂缓|暂停推进|暂不合入|暂不推进|停止推进|on\s+hold|explicit\s+hold|coordinated\s+hold|defer(?:red)?\s+for\s+now|do\s+not\s+merge|HOLD_AUTHORIZED\s*:\s*true)/i;
const PREREQUISITE_RE = /(?:前置(?:任务|PR|依赖|合入)|等待前置|发布仍待上游|仍待上游|待上游|只读跟踪上游|blocked\s+(?:on|by)\s+(?:upstream|prerequisite|dependency|#\d+|PR\s*#\d+)|waiting\s+(?:on|for)\s+(?:upstream|prerequisite|dependency|#\d+|PR\s*#\d+)|等待.*(?:前置|上游|依赖|#\d+\s*(?:合入|合并|落地|完成))|接续.*#\d+)/i;
const EXTERNAL_WAIT_RE = /(?:等(?:待)?(?:同事|作者|上游|维护者|review|approve|审查|审批|回复|合入|PMC|投票|CI)|waiting\s+for\s+(?:review|approval|ci|maintainer|author|teammate|vote|merge)|仍有冲突.*尚未解决|等待.*回复)/i;
const DRAFT_HOLD_RE = /(?:保持\s*Draft|停在\s*Draft|REVISE.*停止推进|停止推进.*Draft|Draft\s*PR.*(?:暂停|停止|hold))/i;
const PR_WATCH_ID_RE = /pull-request-watch:(?:https?:\/\/)?(?:github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)(?!\d)/i;

export const WAITING_CATEGORIES = Object.freeze([
  {id: 'stuck_dead_wait', label: '疑似死等 / 异常停滞', short: '疑似死等', tone: 'danger', rank: 0},
  {id: 'waiting_user', label: '等你拍板 / 需你输入', short: '等你拍板', tone: 'warning', rank: 1},
  {id: 'waiting_prerequisite', label: '等前置任务 / 上游依赖', short: '等前置', tone: 'accent', rank: 2},
  {id: 'waiting_external', label: '等别人 / PR 审批与 CI', short: '等别人/PR', tone: 'info', rank: 3},
  {id: 'paused_hold', label: '已暂停 / 主动暂缓', short: '已暂停', tone: 'neutral', rank: 4},
  {id: 'healthy_async', label: '后台运行 / 定时等待中', short: '正常异步', tone: 'success', rank: 5}
]);

const CATEGORY_META = Object.fromEntries(WAITING_CATEGORIES.map(c => [c.id, c]));

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function cleanExcerpt(text, maxLen = 220) {
  const s = String(text ?? '')
    .replace(/\[([^\]]+)\]\((?:file:\/\/|https?:\/\/|t3-thread:\/\/)[^)]+\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\s*#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function parseIsoMs(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const ms = Date.parse(v.trim());
  return Number.isFinite(ms) ? ms : null;
}

function groupNameOf(thread) {
  if (!thread) return '';
  if (typeof thread.group === 'string') return thread.group.trim();
  if (isPlainObject(thread.group) && typeof thread.group.name === 'string') return thread.group.name.trim();
  if (typeof thread.groupName === 'string') return thread.groupName.trim();
  return '';
}

export function matchesExcludeIds(value, excludeIds) {
  if (!Array.isArray(excludeIds) || excludeIds.length === 0) return false;
  let hay = '';
  try {
    hay = typeof value === 'string' ? value.toUpperCase() : JSON.stringify(value ?? '').toUpperCase();
  } catch {
    return true; // fail closed if unserializable
  }
  for (const id of excludeIds) {
    if (id && hay.includes(String(id).toUpperCase())) return true;
  }
  return false;
}

function addThreadIdsFromEntry(entry, outSet, malformedFlag) {
  if (typeof entry === 'string') {
    if (entry.trim()) outSet.add(entry.trim());
    else malformedFlag.bad = true;
    return;
  }
  if (!isPlainObject(entry)) {
    malformedFlag.bad = true;
    return;
  }
  let found = false;
  for (const k of ['business_owner_thread_id', 'owner_thread_id', 'thread_id']) {
    if (typeof entry[k] === 'string' && entry[k].trim()) {
      outSet.add(entry[k].trim());
      found = true;
    }
  }
  // Orphan member (`business_owner_thread_id === null`) is valid when `is_orphan` is true,
  // otherwise an object with no thread identifier at all is treated as unresolved.
  if (!found && entry.is_orphan !== true && entry.business_owner_thread_id !== null) {
    malformedFlag.bad = true;
  }
}

function collectIdsFromCollection(raw, outSet, malformedFlag) {
  if (raw === undefined || raw === null) return;
  const list = Array.isArray(raw) ? raw : (isPlainObject(raw) ? Object.values(raw) : null);
  if (!list) {
    malformedFlag.bad = true;
    return;
  }
  for (const item of list) {
    addThreadIdsFromEntry(item, outSet, malformedFlag);
  }
}

/**
 * Conservative intervention guard over live `decision-inbox.json`.
 * Strictly separate from signed Hub dispatch (preserves `extractEffectiveTargets` / `classifyWebCard` semantics).
 * Unions ALL signed targets, explicit owners, `blocked_members`, `routing_targets`, `impacted_threads`,
 * `active_batch`, and `active_item` entries, and fails closed on ANY unresolved/duplicate/invalid card.
 */
export function collectOpenInboxProtectedThreads(inbox) {
  const struct = validateRawInboxStructure(inbox);
  if (!struct.ok) {
    return {
      ok: false,
      error: 'invalid_inbox_structure',
      protectedByThread: new Map(),
      unresolvedCards: [],
      hasUnscopedUnresolved: true
    };
  }

  const protectedByThread = new Map();
  const unresolvedCards = [];
  let hasUnscopedUnresolved = false;
  const seenEventKeys = new Set();

  const registerCardForThread = (tid, cardInfo) => {
    if (!tid) return;
    const list = protectedByThread.get(tid) ?? [];
    if (!list.some(x => x.event_key === cardInfo.event_key && x.queue === cardInfo.queue)) {
      list.push(cardInfo);
      protectedByThread.set(tid, list);
    }
  };

  for (const queue of ['open_decisions', 'pending_completions']) {
    const arr = Array.isArray(inbox[queue]) ? inbox[queue] : [];
    for (let i = 0; i < arr.length; i++) {
      const raw = arr[i];
      const ek = typeof raw?.event_key === 'string' && raw.event_key.trim() ? raw.event_key.trim() : `__missing_key_${queue}_${i}`;
      const isDuplicate = seenEventKeys.has(ek);
      seenEventKeys.add(ek);

      const classified = classifyWebCard(raw, {inbox});
      const disp = classified?.effective_display ?? null;
      const cardInfo = {
        event_key: ek,
        queue,
        title: String(disp?.title ?? raw?.title ?? raw?.task_id ?? ek).slice(0, 120),
        task_id: raw?.task_id ?? null,
        kind: raw?.kind ?? 'decision'
      };

      const tids = new Set();
      const malformed = {bad: false};

      if (disp) {
        for (const t of extractEffectiveTargets(raw?.owner_thread_id, disp)) {
          if (typeof t?.thread_id === 'string' && t.thread_id.trim()) tids.add(t.thread_id.trim());
          if (typeof t?.business_owner_thread_id === 'string' && t.business_owner_thread_id.trim()) tids.add(t.business_owner_thread_id.trim());
        }
      }
      for (const direct of [raw?.owner_thread_id, disp?.owner_thread_id, raw?.business_owner_thread_id, disp?.business_owner_thread_id]) {
        if (typeof direct === 'string' && direct.trim()) tids.add(direct.trim());
      }
      for (const coll of [
        raw?.blocked_members, raw?.presented_blocked_members, disp?.blocked_members,
        raw?.routing_targets, raw?.presented_routing_targets, disp?.routing_targets,
        raw?.impacted_threads, raw?.presented_impacted_threads, disp?.impacted_threads
      ]) {
        collectIdsFromCollection(coll, tids, malformed);
      }

      for (const tid of tids) registerCardForThread(tid, cardInfo);

      const roReason = String(classified?.read_only_reason ?? '');
      const isUnresolvedReason = Boolean(
        roReason === 'invalid_card' ||
        roReason === 'missing_owner' ||
        roReason.startsWith('invalid_presentation:') ||
        roReason.startsWith('conflicting_active_presentation:')
      );
      if (isDuplicate || malformed.bad || isUnresolvedReason || tids.size === 0) {
        let rawJson = '';
        try { rawJson = JSON.stringify(raw); } catch { rawJson = ''; }
        unresolvedCards.push({
          event_key: ek,
          reason: isDuplicate ? 'duplicate_event_key' : (roReason || (malformed.bad ? 'malformed_targets' : 'no_resolved_targets')),
          raw_json: rawJson
        });
        if (isUnresolvedReason || isDuplicate || malformed.bad || tids.size === 0) {
          hasUnscopedUnresolved = true;
        }
      }
    }
  }

  // Also scan `active_batch` and `active_item` for stale/drifted entries containing thread IDs absent from queued items!
  const activeEntries = [];
  if (Array.isArray(inbox.active_batch)) {
    for (const entry of inbox.active_batch) {
      if (!isPlainObject(entry)) {
        hasUnscopedUnresolved = true;
        unresolvedCards.push({event_key: 'active_batch', reason: 'malformed_active_batch_entry', raw_json: JSON.stringify(entry)});
      } else {
        activeEntries.push(entry);
      }
    }
  }
  if (typeof inbox.active_item === 'string' && inbox.active_item.trim()) {
    const activeRef = inbox.active_item.trim();
    if (!seenEventKeys.has(activeRef)) {
      hasUnscopedUnresolved = true;
      unresolvedCards.push({event_key: activeRef, reason: 'stale_active_item_missing_from_queue', raw_json: JSON.stringify(activeRef)});
    }
  } else if (isPlainObject(inbox.active_item)) {
    activeEntries.push(inbox.active_item);
  }
  for (const act of activeEntries) {
    const actTids = new Set();
    const mFlag = {bad: false};
    for (const k of ['owner_thread_id', 'business_owner_thread_id', 'thread_id']) {
      if (typeof act[k] === 'string' && act[k].trim()) actTids.add(act[k].trim());
    }
    for (const coll of [
      act.blocked_members, act.presented_blocked_members,
      act.routing_targets, act.presented_routing_targets,
      act.impacted_threads, act.presented_impacted_threads
    ]) {
      collectIdsFromCollection(coll, actTids, mFlag);
    }
    const actEk = typeof act.event_key === 'string' ? act.event_key.trim() : '';
    const info = {
      event_key: actEk || 'active_presentation',
      queue: 'active',
      title: String(act.title ?? actEk ?? 'Hub 活跃待决卡').slice(0, 120),
      task_id: act.task_id ?? null,
      kind: act.kind ?? 'decision'
    };
    if (mFlag.bad) {
      hasUnscopedUnresolved = true;
      unresolvedCards.push({event_key: info.event_key, reason: 'malformed_active_targets', raw_json: JSON.stringify(act)});
    }
    for (const tid of actTids) {
      if (!protectedByThread.has(tid)) {
        // Stale active_batch/active_item snapshot references a thread absent from queued items -> treat as unresolved!
        hasUnscopedUnresolved = true;
        unresolvedCards.push({event_key: info.event_key, reason: 'stale_active_presentation_drift', raw_json: JSON.stringify(act)});
      }
      registerCardForThread(tid, info);
    }
    if (!actEk || !seenEventKeys.has(actEk)) {
      hasUnscopedUnresolved = true;
      unresolvedCards.push({event_key: info.event_key, reason: 'stale_active_event_missing_from_queue', raw_json: JSON.stringify(act)});
    }
  }

  return {
    ok: true,
    error: null,
    protectedByThread,
    unresolvedCards,
    hasUnscopedUnresolved
  };
}

export function isBusinessThreadEligible(thread, policy, project) {
  if (!thread || typeof thread !== 'object') return {eligible: false, reason: 'invalid_thread'};
  const tid = typeof thread.threadId === 'string' ? thread.threadId.trim() : '';
  if (!tid) return {eligible: false, reason: 'missing_thread_id'};
  if (thread.archived === true) return {eligible: false, reason: 'archived'};
  if (thread.settled === true) return {eligible: false, reason: 'settled'};

  const standingSet = new Set(policy?.standing_thread_ids ?? []);
  if (project?.hub_thread_id) standingSet.add(project.hub_thread_id);
  if (project?.side_chat_thread_id) standingSet.add(project.side_chat_thread_id);
  if (standingSet.has(tid)) return {eligible: false, reason: 'standing_service_or_hub'};

  const rel = String(thread.relationshipToParent ?? '').trim().toLowerCase();
  if (SUBAGENT_RELATIONSHIPS.has(rel)) return {eligible: false, reason: 'subagent_child'};
  // Note: preserve business forks (`relationshipToParent === 'fork'`)!

  const groupName = groupNameOf(thread);
  if (groupName && STANDING_GROUP_RE.test(groupName)) return {eligible: false, reason: 'standing_or_chat_group'};

  return {eligible: true, reason: null};
}

function isPolicyBlockedSchedule(task) {
  if (!isPlainObject(task)) return true;
  if (task.enabled === false) return true;
  const bp = task.blockedByPolicy ?? task.blocked_by_policy;
  if (bp === true) return true;
  if (typeof bp === 'string' && bp.trim().length > 0) return true;
  const st = String(task.status ?? task.state ?? '').trim().toLowerCase();
  if (st && TERMINAL_SCHED_STATES.has(st)) return true;
  return false;
}

export function indexActiveSchedulesByThread(rawSchedResponse, nowMs) {
  if (!rawSchedResponse || typeof rawSchedResponse !== 'object') {
    return {available: false, byThread: new Map()};
  }
  const list = Array.isArray(rawSchedResponse.tasks)
    ? rawSchedResponse.tasks
    : (Array.isArray(rawSchedResponse.scheduledTasks) ? rawSchedResponse.scheduledTasks : null);
  if (!list) return {available: false, byThread: new Map()};

  const byThread = new Map();
  const graceMs = 10 * 60 * 1000;
  for (const task of list) {
    if (isPolicyBlockedSchedule(task)) continue;
    const tid = typeof task.boundThreadId === 'string' ? task.boundThreadId.trim() : '';
    if (!tid) continue;
    const nextMs = parseIsoMs(task.nextRunAt ?? task.schedule?.runAt);
    if (nextMs === null || nextMs < nowMs - graceMs) continue;
    const arr = byThread.get(tid) ?? [];
    arr.push({
      id: String(task.scheduledTaskId ?? task.id ?? ''),
      title: String(task.title ?? '定时唤醒').slice(0, 80),
      next_run_at: new Date(nextMs).toISOString(),
      type: String(task.schedule?.type ?? 'once')
    });
    byThread.set(tid, arr);
  }
  return {available: true, byThread};
}

function summarizeBgTask(bg) {
  const kind = String(bg?.kind ?? 'task').toLowerCase();
  const desc = String(bg?.description ?? bg?.title ?? bg?.taskId ?? '').trim();
  if (kind === 'subagent') return `子代理: ${cleanExcerpt(desc || bg.taskId, 60)}`;
  if (kind === 'workflow') return `工作流: ${cleanExcerpt(desc || bg.taskId, 60)}`;
  if (kind === 'command') {
    // Extract concise human intent instead of dumping multi-line shell script
    if (/cargo\s+(?:check|test|build)/i.test(desc)) return '后台命令: Cargo 编译/测试中';
    if (/pre-push/i.test(desc)) return '后台命令: pre-push 检查中';
    if (/ssh|rsync/i.test(desc)) return '后台命令: 远程 VM 同步/执行中';
    if (/bench|qual/i.test(desc)) return '后台命令: 压测/验证脚本运行中';
    return `后台命令: ${cleanExcerpt(desc.split('\n')[0], 56)}`;
  }
  return `后台任务(${kind}): ${cleanExcerpt(desc || bg.taskId, 56)}`;
}

function normalizePrKey(repo, num) {
  if (!repo || !Number.isInteger(Number(num))) return null;
  return `${String(repo).trim().toLowerCase()}#${Number(num)}`;
}

function analyzeBackgroundAndPrs(thread) {
  const status = String(thread.status ?? '').toLowerCase();
  const rawBg = thread.pendingBackgroundTasks;
  const bgEvidenceAvailable = Array.isArray(rawBg) || (status !== 'waiting' && status !== 'idle');
  const bgList = Array.isArray(rawBg) ? rawBg : [];

  const prs = (Array.isArray(thread.pullRequests) ? thread.pullRequests : []).map(p => ({
    repository: String(p?.repository ?? p?.repo ?? '').trim(),
    number: Number(p?.number),
    key: normalizePrKey(p?.repository ?? p?.repo, p?.number),
    url: sanitizeUrl(p?.url) ?? null,
    source: String(p?.source ?? '').toLowerCase(),
    state: String(p?.state ?? 'open').toLowerCase(),
    watching: Boolean(p?.watching),
    watchStartedAt: p?.watchStartedAt ?? null
  })).filter(p => p.repository && Number.isInteger(p.number));

  const prByKey = new Map(prs.map(p => [p.key, p]));
  const openPrs = prs.filter(p => p.state === 'open');
  const authoredOpenPrs = openPrs.filter(p => p.source === 'created');
  const watchedOpenPrs = openPrs.filter(p => p.watching);

  const activeNonMonitorBg = [];
  const closedPrsWatched = [];
  const watchedKeysFromBg = new Set();

  for (const bg of bgList) {
    if (!isPlainObject(bg)) continue;
    const bgState = String(bg.status ?? bg.state ?? '').trim().toLowerCase();
    if (bgState && TERMINAL_BG_STATES.has(bgState)) continue;
    const kind = String(bg.kind ?? '').trim().toLowerCase();
    const taskIdStr = String(bg.taskId ?? bg.id ?? '');
    const mPr = taskIdStr.match(PR_WATCH_ID_RE);
    if (mPr) {
      const pk = normalizePrKey(mPr[1], Number(mPr[2]));
      watchedKeysFromBg.add(pk);
      const prRec = prByKey.get(pk);
      if (prRec) {
        if (prRec.state !== 'open') {
          if (!closedPrsWatched.some(c => c.key === prRec.key)) closedPrsWatched.push(prRec);
        } else {
          prRec.watching = true;
          if (!watchedOpenPrs.some(w => w.key === prRec.key)) watchedOpenPrs.push(prRec);
        }
      } else {
        // Live PR watch not yet mirrored in pullRequests array -> treat conservatively as open watch
        const synthetic = {
          repository: mPr[1],
          number: Number(mPr[2]),
          key: pk,
          url: `https://github.com/${mPr[1]}/pull/${Number(mPr[2])}`,
          source: '',
          state: 'open',
          watching: true,
          watchStartedAt: null
        };
        watchedOpenPrs.push(synthetic);
      }
      continue;
    }
    // Any other non-terminal background work (including live non-PR monitors, command, subagent, background_task, workflow)
    activeNonMonitorBg.push({
      task_id: taskIdStr.slice(0, 64),
      kind: kind || 'background_task',
      summary: summarizeBgTask(bg),
      awaited: Boolean(bg.awaited)
    });
  }

  // Also check `prs` marked `watching: true` whose state is merged/closed
  for (const p of prs) {
    if (p.watching && p.state !== 'open' && !closedPrsWatched.some(c => c.key === p.key)) {
      closedPrsWatched.push(p);
    }
  }

  return {
    bgEvidenceAvailable,
    prs,
    openPrs,
    authoredOpenPrs,
    watchedOpenPrs,
    closedPrsWatched,
    activeNonMonitorBg
  };
}

// The same three fetched messages drive both the scan and the live guard.
// Store the signals, not extra user text. An older excerpt cannot establish
// that no hold exists merely because its display preview ends at 180 chars.
const WAIT_EVIDENCE_VERSION = 2;

function hasCurrentEvidence(cached, updatedAt) {
  return Boolean(cached && cached.thread_updated_at === updatedAt && cached.cached_at > 0 &&
    (cached.excerpt?.excluded === true || cached.excerpt?.wait_evidence_version === WAIT_EVIDENCE_VERSION));
}

function waitSignals(latest, userTexts) {
  const user = userTexts.at(-1) || '';
  // The common excerpt cleaner handles web links; project-local Markdown
  // links can also separate the design title from its completion statement.
  const evidence = [latest, user].map(s => cleanExcerpt(s, Infinity).replace(/\]\([^\n)]*\)/g, ']'));
  const matches = pattern => [latest, user, ...evidence].some(s => pattern.test(s));
  const held = matches(PAUSED_HOLD_RE) || userTexts.slice(0, -1).some(s =>
    PAUSED_HOLD_RE.test(s) || PAUSED_HOLD_RE.test(cleanExcerpt(s, Infinity)));
  const waitsForPin = evidence.some(s =>
    /(?:等待|待上游|仍待|等到|waiting (?:on|for))[^。；\n]{0,80}(?:统一升级|统一(?:的)?\s*pin|共享\s*pin|对齐\s*pin|(?:shared|aligned) (?:re)?pin)/i.test(s) &&
    /\b(?:re)?pin\b|发布传播|release train/i.test(s));
  // A bare "保持 Draft" is not evidence of a planned continuation.
  const designOnly = evidence.some(s => /(?:仅|只)授权(?:做)?设计|design[- ]only/i.test(s)) ||
    (/(?:方案|设计)[^。\n]{0,40}已完成/.test(evidence[0]) &&
     /已确认收件|已交付/.test(evidence[0]) && /未修改代码|未执行代码修改/.test(evidence[0]));
  const deliberateWatch = designOnly && evidence.some(s =>
    /(?:保持|保留|维持|keep)\s*(?:PR\s*)?Draft[^。；\n]{0,32}(?:监听|监控|watch)/i.test(s));
  return {
    held, waitsForPin, deliberateWatch,
    prerequisite: matches(PREREQUISITE_RE),
    draft: matches(DRAFT_HOLD_RE),
    external: matches(EXTERNAL_WAIT_RE)
  };
}

function nudgeBlocker(signals) {
  if (signals.held) return 'nudge_on_hold';
  if (signals.waitsForPin) return 'nudge_waiting_pin';
  if (signals.deliberateWatch) return 'nudge_design_watch';
  return null;
}

export function extractThreadReadExcerpt(readResp) {
  const thread = readResp?.thread ?? {};
  const items = Array.isArray(readResp?.items) ? readResp.items : [];
  let lastAssistant = null;
  const users = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (!it || typeof it.text !== 'string' || !it.text.trim()) continue;
    if (!lastAssistant && (it.type === 'assistant_message' || it.role === 'assistant')) lastAssistant = it;
    if (it.type === 'user_message' || it.role === 'user') users.unshift(it);
  }
  const lastUser = users.at(-1);
  const fullText = lastAssistant?.text?.trim() || lastUser?.text?.trim() || '';
  return {
    wait_evidence_version: WAIT_EVIDENCE_VERSION,
    wait_signals: waitSignals(fullText, users.map(it => it.text)),
    branch: typeof thread.branch === 'string' ? thread.branch : null,
    pending_request_count: Number(thread.pendingRequestCount ?? 0) || 0,
    latest_run_status: Array.isArray(readResp?.recentRuns) && readResp.recentRuns[0]?.status
      ? String(readResp.recentRuns[0].status).toLowerCase()
      : null,
    last_message_role: lastAssistant ? 'assistant' : (lastUser ? 'user' : null),
    last_message_at: lastAssistant?.updatedAt ?? lastUser?.updatedAt ?? thread.updatedAt ?? null,
    last_message_excerpt: cleanExcerpt(fullText, 240),
    last_message_full: fullText.slice(0, 1200),
    last_user_excerpt: lastUser ? cleanExcerpt(lastUser.text, 180) : ''
  };
}

function fmtAgeZh(ageHours) {
  if (!Number.isFinite(ageHours) || ageHours < 0) return '未知';
  if (ageHours < 1) return `${Math.max(1, Math.round(ageHours * 60))} 分钟`;
  if (ageHours < 48) return `${Math.round(ageHours * 10) / 10} 小时`;
  return `${Math.round((ageHours / 24) * 10) / 10} 天`;
}

function shortPrLabel(pr) {
  const shortRepo = pr.repository.includes('/') ? pr.repository.split('/').pop() : pr.repository;
  return `${shortRepo}#${pr.number}`;
}

/**
 * Deterministic 8-step precedence classifier matching all Gate 1 R1-R4 invariants.
 */
export function classifyWaitingThread(thread, {
  project,
  excerpt = null,
  readVerified = false,
  schedulesAvailable = false,
  activeTimers = [],
  inboxDecisions = [],
  latestAction = null,
  nowMs = Date.now()
}) {
  const status = String(thread.status ?? 'unknown').toLowerCase();
  const groupName = groupNameOf(thread);
  const title = String(thread.title ?? thread.threadId ?? '').trim();
  const updatedMs = parseIsoMs(thread.updatedAt ?? thread.lastActivityAt ?? thread.createdAt) ?? nowMs;
  const ageHours = Math.max(0, (nowMs - updatedMs) / 3_600_000);
  const ageLabel = fmtAgeZh(ageHours);

  const {
    bgEvidenceAvailable,
    prs,
    openPrs,
    authoredOpenPrs,
    watchedOpenPrs,
    closedPrsWatched,
    activeNonMonitorBg
  } = analyzeBackgroundAndPrs(thread);

  const isReadonlyReview = Boolean(
    (groupName && READONLY_REVIEW_GROUP_RE.test(groupName)) ||
    READONLY_REVIEW_TITLE_RE.test(title)
  );
  const pendingReqCount = Number(excerpt?.pending_request_count ?? thread.pendingRequestCount ?? 0) || 0;
  const waitingForInput = thread.waitingForInput === true || pendingReqCount > 0;
  const blockedOnThreadWait = thread.blockedOnThreadWait === true;
  const snoozed = Boolean(thread.snoozed && (!thread.snoozedUntil || (parseIsoMs(thread.snoozedUntil) ?? 0) > nowMs));

  const signals = excerpt?.wait_signals ??
    waitSignals(excerpt?.last_message_full || '', [excerpt?.last_user_excerpt || '']);
  const blocked = nudgeBlocker(signals);
  const completeEvidence = Boolean(schedulesAvailable && readVerified && bgEvidenceAvailable);
  const missingReasons = [];
  if (!schedulesAvailable) missingReasons.push('定时任务列表未就绪');
  if (!readVerified) missingReasons.push('最新回复尚未读取');
  if (!bgEvidenceAvailable) missingReasons.push('后台任务状态缺失');

  // Build visible wake-source chips
  const wakeSources = [];
  for (const bg of activeNonMonitorBg) {
    wakeSources.push({kind: bg.kind, label: bg.summary, tone: 'success'});
  }
  for (const tm of activeTimers) {
    const tStr = tm.next_run_at ? tm.next_run_at.slice(11, 16) + ' UTC' : '';
    wakeSources.push({kind: 'schedule', label: `定时唤醒 ${tStr} · ${tm.title}`.slice(0, 64), tone: 'success'});
  }
  for (const pr of watchedOpenPrs) {
    wakeSources.push({kind: 'pr_watch', label: `PR Watch: ${shortPrLabel(pr)}`, tone: 'info'});
  }
  for (const pr of closedPrsWatched) {
    wakeSources.push({kind: 'closed_pr_watch', label: `失效 Watch: ${shortPrLabel(pr)} (${pr.state})`, tone: 'danger'});
  }
  if (blockedOnThreadWait) {
    wakeSources.push({kind: 'thread_wait', label: '等待前置线程', tone: 'accent'});
  }
  if (waitingForInput) {
    wakeSources.push({kind: 'waiting_input', label: '等待原生输入/授权', tone: 'warning'});
  }
  if (inboxDecisions.length > 0) {
    wakeSources.push({kind: 'hub_inbox', label: `待决卡 ×${inboxDecisions.length}`, tone: 'warning'});
  }

  // Strict 8-step precedence
  const latestRunCompleted = COMPLETED_STATES.has(String(excerpt?.latest_run_status ?? ''));
  let category = 'healthy_async';
  let waitingFor = '';
  let suggestedAction = '';
  let stalledWarning = false;
  let evidenceIncomplete = false;

  if (FAILED_STATES.has(status) && !latestRunCompleted) {
    // Step 1: Hard terminal failure
    category = 'stuck_dead_wait';
    waitingFor = `线程状态为 ${status}（异常中断/失败），已停止推进（${ageLabel}前）`;
    suggestedAction = '请 Hub 独立核实卡点并安排接续，或确认后「结案」';
  } else if (waitingForInput || inboxDecisions.length > 0) {
    // Step 2: Human action required (BEFORE any inferred dead-wait!)
    category = 'waiting_user';
    if (inboxDecisions.length > 0) {
      const firstTitle = inboxDecisions[0].title;
      waitingFor = `已发待决卡片等你拍板：「${firstTitle}」${inboxDecisions.length > 1 ? ` 等 ${inboxDecisions.length} 项` : ''}`;
      suggestedAction = '点「去待决中心」使用正式签名审批流批复（不可绕过直发指令）';
    } else {
      waitingFor = '卡在原生输入框或权限确认，正在等你回复';
      suggestedAction = '点「打开 T3 线程」查看原弹窗，或发指令解除等待';
    }
  } else if (activeNonMonitorBg.length > 0 || activeTimers.length > 0) {
    // Step 3: Live async execution (BEFORE any inferred dead-wait — e.g. closed watch + live VM command is healthy!)
    category = 'healthy_async';
    if (activeNonMonitorBg.length > 0) {
      waitingFor = `正在等后台任务执行：${activeNonMonitorBg[0].summary}${activeNonMonitorBg.length > 1 ? ` 等 ${activeNonMonitorBg.length} 项` : ''}`;
      suggestedAction = '异步执行中，通常无需介入';
    } else {
      waitingFor = `已设定时巡检唤醒（${activeTimers[0].title}）`;
      suggestedAction = '等待定时触发，无需介入';
    }
  } else if (signals.held) {
    category = 'paused_hold';
    waitingFor = `已明确暂停或暂缓推进，已静置 ${ageLabel}`;
    suggestedAction = '请先核对暂停范围，需要恢复时明确发出新指令';
  } else if (signals.waitsForPin) {
    category = 'waiting_prerequisite';
    waitingFor = '等待共享依赖版本（pin）统一升级后再验收';
    suggestedAction = '先确认发布进度，再安排后续验收';
  } else if (blockedOnThreadWait || signals.prerequisite) {
    // Step 4: Explicit prerequisite / upstream dependency
    category = 'waiting_prerequisite';
    const refPrs = openPrs.filter(p => p.source !== 'created');
    const prHint = refPrs.length > 0 ? `（关联 ${refPrs.map(shortPrLabel).join(' / ')}）` : '';
    waitingFor = blockedOnThreadWait
      ? `原生等待前置线程完成${prHint}`
      : `等待前置任务或上游 PR 完成${prHint}`;
    suggestedAction = '如需提速可去推进前置项，或点「发指令」让 Owner 调整依赖策略';
    if (ageHours >= 48) stalledWarning = true;
  } else if (signals.deliberateWatch && watchedOpenPrs.length) {
    category = 'waiting_external';
    waitingFor = `设计阶段保留 Draft 和 PR 监听：${watchedOpenPrs.map(shortPrLabel).join(' / ')}`;
    suggestedAction = '等待进一步授权或 PR 更新，保留现有监听';
  } else if (
    status === 'waiting' &&
    watchedOpenPrs.length === 0 &&
    closedPrsWatched.length > 0
  ) {
    // Step 6a: Waiting only on already-merged/closed PR watch — requires global complete evidence!
    if (completeEvidence) {
      category = 'stuck_dead_wait';
      waitingFor = `监控的 PR（${closedPrsWatched.map(shortPrLabel).join(', ')}）已合并/关闭，但线程未唤醒（假等待 · ${ageLabel}）`;
      suggestedAction = '请 Hub 核对合并结果和剩余收尾工作';
    } else {
      category = 'waiting_external';
      evidenceIncomplete = true;
      waitingFor = `PR 监控可能已结束，但证据未补齐（${missingReasons.join('、')}），暂不判定死等`;
      suggestedAction = '等待下轮扫描补齐，或点「立即扫描」';
    }
  } else if (status === 'waiting' && watchedOpenPrs.length === 0) {
    // Step 6b: Waiting with zero live wake sources
    if (completeEvidence) {
      category = 'stuck_dead_wait';
      waitingFor = `处于 waiting 状态但无任何活跃 PR watch / 定时器 / 后台任务（死等 · ${ageLabel}）`;
      suggestedAction = '请 Hub 核对最新状态，确认下一步和跟进安排';
    } else {
      category = 'waiting_external';
      evidenceIncomplete = true;
      waitingFor = `处于 waiting 状态，但部分唤醒证据未补齐（${missingReasons.join('、')}）`;
      suggestedAction = '点「立即扫描」或「打开线程」核对';
    }
  } else if (status === 'waiting' && signals.draft && watchedOpenPrs.length > 0 && ageHours >= 6) {
    // Step 6c: Draft/stopped candidate hanging in waiting for >= 6h
    if (completeEvidence) {
      category = 'stuck_dead_wait';
      waitingFor = `Draft 已停留 ${ageLabel}，仍有 PR 监听，但未发现明确的下一步（${watchedOpenPrs.map(shortPrLabel).join(', ')}）`;
      suggestedAction = 'PR 监听仍在，未发现明确的下一步。请单条核查，不参与批量核查';
    } else {
      category = 'waiting_external';
      evidenceIncomplete = true;
      waitingFor = `Draft PR 挂起中（${watchedOpenPrs.map(shortPrLabel).join(', ')}），证据待补齐`;
      suggestedAction = '点「立即扫描」补齐证据后判断';
    }
  } else if (watchedOpenPrs.length > 0 || (status === 'waiting' && openPrs.length > 0)) {
    // Step 7a: Waiting on open PR watch
    category = 'waiting_external';
    const prNames = (watchedOpenPrs.length > 0 ? watchedOpenPrs : openPrs).map(shortPrLabel).join(' / ');
    if (isReadonlyReview) {
      waitingFor = `只读跟踪他人 PR / PMC 投票（${prNames} · ${ageLabel}）`;
      suggestedAction = '被动评审跟踪，通常等作者更新或投票结束即可';
    } else if (authoredOpenPrs.length > 0) {
      waitingFor = `等待我方 PR 审批 / CI（${prNames} · 已等 ${ageLabel}）`;
      if (ageHours >= 18) {
        stalledWarning = true;
        suggestedAction = '已等待超 18 小时，点「请 Hub 核查」确认是否 CI/审批已就绪但漏唤醒';
      } else {
        suggestedAction = '等待 Review 或 CI，必要时可点「请 Hub 核查」核查最新状态';
      }
    } else {
      waitingFor = `等待关联 PR 进展（${prNames} · ${ageLabel}）`;
      suggestedAction = '查看上游 PR 状态，或发指令调整方案';
    }
  } else if ((status === 'completed' || status === 'idle') && ageHours >= 2) {
    // Step 6d: Unsettled completed/idle >= 2h with no wake source & no pause/inbox decision
    if (completeEvidence) {
      category = 'stuck_dead_wait';
      if (openPrs.length > 0) {
        waitingFor = `有未关闭 PR（${openPrs.map(shortPrLabel).join(', ')}）但已停止监控且未结案（已静置 ${ageLabel}）`;
        suggestedAction = '点「请 Hub 核查」重连 PR 状态，或确认无需继续后「结案」';
      } else {
        waitingFor = `线程停在 ${status} 已 ${ageLabel}，无定时唤醒/PR监控且未结案`;
        suggestedAction = '看下方最后回复：已完成则点「结案」，需继续推进则点「请 Hub 核查」';
      }
    } else {
      category = 'waiting_external';
      evidenceIncomplete = true;
      waitingFor = `线程停在 ${status}（${ageLabel}），但证据待补齐（${missingReasons.join('、')}）`;
      suggestedAction = '等待补齐最新回复与定时任务状态后再判定';
    }
  } else if (openPrs.length > 0 || signals.external) {
    // Step 7b: Explicit external wait text or freshly completed with open PR
    category = 'waiting_external';
    const prNames = openPrs.map(shortPrLabel).join(' / ');
    waitingFor = prNames
      ? `等待外部 PR 进展（${prNames} · ${ageLabel}）`
      : `等待外部或他人回复（${ageLabel}）`;
    suggestedAction = '可按需核查外部进展或发指令跟进';
  } else {
    // Step 8: Freshly completed/idle (< 2h)
    category = 'healthy_async';
    waitingFor = `刚结束上一轮（${ageLabel}前），暂无阻塞异常`;
    suggestedAction = '刚完成一轮，可稍后观察或直接结案';
  }

  // Live verification can still reject a changed thread. Do not advertise
  // a bulk action which is already known to be ineligible at scan time.
  let batchBlocker = blocked;
  if (!batchBlocker && watchedOpenPrs.length) batchBlocker = 'nudge_pr_watch';
  if (!batchBlocker && (activeNonMonitorBg.length || activeTimers.length)) batchBlocker = 'nudge_async';
  if (!batchBlocker && (waitingForInput || blockedOnThreadWait || inboxDecisions.length)) batchBlocker = 'nudge_waiting';
  if (!batchBlocker && (!completeEvidence || !Array.isArray(thread.pullRequests) ||
      !Array.isArray(thread.pendingBackgroundTasks))) batchBlocker = 'nudge_missing_evidence';
  if (blocked && category === 'stuck_dead_wait') suggestedAction = '有明确的暂停或等待安排，请先核对原指令';
  const meta = CATEGORY_META[category] ?? CATEGORY_META.waiting_external;
  const threadLink = project?.environment_id && thread.threadId
    ? `t3-thread://v2/${project.environment_id}/${thread.threadId}`
    : null;

  return {
    project_id: project.id,
    project_name: project.name,
    thread_id: thread.threadId,
    title: title.slice(0, 180),
    group: groupName || '未分组',
    status,
    category,
    category_label: meta.label,
    category_short: meta.short,
    category_rank: meta.rank,
    tone: meta.tone,
    waiting_for: waitingFor,
    suggested_action: suggestedAction,
    stalled_warning: stalledWarning,
    evidence_incomplete: evidenceIncomplete,
    nudge_blocked_reason: blocked,
    batch_nudge_blocked_reason: batchBlocker,
    is_readonly_review: isReadonlyReview,
    snoozed,
    snoozed_until: snoozed ? (thread.snoozedUntil ?? null) : null,
    age_hours: Math.round(ageHours * 10) / 10,
    age_label: ageLabel,
    updated_at: thread.updatedAt ?? null,
    branch: excerpt?.branch ?? null,
    last_message_excerpt: excerpt?.last_message_excerpt ?? '',
    last_message_full: excerpt?.last_message_full ?? '',
    last_message_role: excerpt?.last_message_role ?? null,
    wake_sources: wakeSources,
    prs: prs.map(p => ({
      key: p.key,
      label: shortPrLabel(p),
      url: p.url,
      state: p.state,
      source: p.source,
      watching: p.watching
    })),
    inbox_decisions: inboxDecisions.map(d => ({
      event_key: d.event_key,
      title: d.title,
      queue: d.queue
    })),
    direct_send_blocked: inboxDecisions.length > 0,
    link: threadLink,
    latest_action: latestAction ?? null
  };
}

export function computeWaitingSummary(items, {partialCoverage = false, unverifiedWithheldCount = 0, schedulesAvailable = true} = {}) {
  const counts = {
    stuck_dead_wait: 0,
    waiting_user: 0,
    waiting_prerequisite: 0,
    waiting_external: 0,
    paused_hold: 0,
    healthy_async: 0
  };
  let readonlyReviews = 0;
  let stalledWarnings = 0;
  let attentionCount = 0;
  let businessTotal = 0;

  for (const it of items) {
    if (it.category in counts) counts[it.category]++;
    if (it.is_readonly_review) {
      readonlyReviews++;
    } else {
      businessTotal++;
      if (it.category !== 'healthy_async') attentionCount++;
      if (it.stalled_warning) stalledWarnings++;
    }
  }
  return {
    total_count: items.length,
    business_total: businessTotal,
    attention_count: attentionCount,
    stuck_count: counts.stuck_dead_wait,
    waiting_user_count: counts.waiting_user,
    stalled_warnings: stalledWarnings,
    readonly_reviews: readonlyReviews,
    counts,
    partial_coverage: partialCoverage,
    unverified_withheld_count: unverifiedWithheldCount,
    schedules_available: schedulesAvailable
  };
}

function compareWaitingItems(a, b) {
  if (a.category_rank !== b.category_rank) return a.category_rank - b.category_rank;
  if (a.is_readonly_review !== b.is_readonly_review) return a.is_readonly_review ? 1 : -1;
  if (a.stalled_warning !== b.stalled_warning) return a.stalled_warning ? -1 : 1;
  return (b.age_hours ?? 0) - (a.age_hours ?? 0);
}

async function runPool(items, concurrency, fn) {
  const limit = Math.max(1, concurrency);
  let idx = 0;
  const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
    while (idx < items.length) {
      const i = idx++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

function normalizeCursorValue(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  return s;
}

export function resolveStoredPolicyOrFailClosed(project, store) {
  const cfgCheck = validateProjectConfigPolicy(project);
  if (!cfgCheck.ok) return cfgCheck.policy;
  // Refuse to expose cached waiting snapshots from a prior process until this process has
  // completed at least one fresh policy refresh for the project (eliminates startup stale-policy leak!).
  if (typeof store.isPolicyVerifiedInProcess === 'function' && !store.isPolicyVerifiedInProcess(project.id)) {
    return buildProjectPolicy(project, {
      dashCfgRes: {present: true, err: 'policy_refresh_pending'},
      workflowCfgRes: {present: false}
    });
  }
  const stored = store.getProjectPolicy(project.id);
  if (!stored) {
    return buildProjectPolicy(project, {
      dashCfgRes: {present: true, err: 'policy_unavailable'},
      workflowCfgRes: {present: false}
    });
  }
  const curNativeProjectId = typeof project?.project_id === 'string' ? project.project_id.trim() : '';
  const rawCurEnv = project?.remote_environment_id ?? project?.environment_id;
  const curNativeEnvId = typeof rawCurEnv === 'string' ? rawCurEnv.trim() : '';
  if (
    (stored.native_project_id ?? '') !== curNativeProjectId ||
    (stored.native_environment_id ?? '') !== curNativeEnvId
  ) {
    return buildProjectPolicy(project, {
      dashCfgRes: {present: true, err: 'policy_project_identity_changed'},
      workflowCfgRes: {present: false}
    });
  }
  const storedExcl = new Set(Array.isArray(stored.exclude_ids) ? stored.exclude_ids : []);
  for (const id of cfgCheck.exclude_ids) {
    if (!storedExcl.has(id)) {
      return buildProjectPolicy(project, {
        dashCfgRes: {present: true, err: 'policy_config_changed'},
        workflowCfgRes: {present: false}
      });
    }
  }
  return stored;
}

function extractLiveThreadState(liveT) {
  if (!isPlainObject(liveT)) return null;
  return {
    threadId: typeof liveT.threadId === 'string' ? liveT.threadId : null,
    projectId: typeof liveT.projectId === 'string' ? liveT.projectId : null,
    status: liveT.status,
    updatedAt: liveT.updatedAt,
    settled: liveT.settled,
    archived: liveT.archived,
    snoozed: liveT.snoozed,
    snoozedUntil: liveT.snoozedUntil,
    waitingForInput: liveT.waitingForInput,
    blockedOnThreadWait: liveT.blockedOnThreadWait,
    pendingRequestCount: liveT.pendingRequestCount,
    pendingBackgroundTasks: Array.isArray(liveT.pendingBackgroundTasks) ? liveT.pendingBackgroundTasks : undefined,
    pullRequests: Array.isArray(liveT.pullRequests) ? liveT.pullRequests : undefined,
    branch: typeof liveT.branch === 'string' ? liveT.branch : undefined
  };
}

function reconcileThreadWithLive(listThread, liveState) {
  if (!isPlainObject(liveState)) return listThread;
  const merged = {...listThread};
  for (const k of [
    'status', 'updatedAt', 'settled', 'archived', 'snoozed', 'snoozedUntil',
    'waitingForInput', 'blockedOnThreadWait', 'pendingRequestCount',
    'pendingBackgroundTasks', 'pullRequests', 'branch'
  ]) {
    if (liveState[k] !== undefined) merged[k] = liveState[k];
  }
  return merged;
}

const inFlightProjectSyncs = new Map();

export function getInFlightWaitingSyncPromises() {
  return [...inFlightProjectSyncs.values()];
}

export async function syncProjectWaitingThreads(project, store, transport, {
  now = () => Date.now(),
  maxPagesPerScan = 25,
  pageLimit = 100,
  readBudgetPerProject = 40,
  readConcurrency = 4
} = {}) {
  if (!project?.project_id) {
    return {project_id: project?.id, ok: false, error: 'missing_project_id'};
  }
  if (inFlightProjectSyncs.has(project.id)) {
    return await inFlightProjectSyncs.get(project.id);
  }

  const runPromise = (async () => {
    const snap = store.getProjectSnapshot(project.id);
    const effectivePolicy = snap?.policy ?? resolveStoredPolicyOrFailClosed(project, store);
    const polState = store.reconcileWaitingPolicy(project.id, effectivePolicy);
    if (polState.policy_error) {
      return {project_id: project.id, ok: false, error: polState.policy_error};
    }
    if (!transport || !transport.isConfigured(project)) {
      store.saveWaitingSnapshot(project.id, {
        expectedGeneration: polState.generation,
        expectedPolicyHash: polState.policy_hash,
        syncError: 'transport_not_configured'
      });
      return {project_id: project.id, ok: false, error: 'transport_not_configured'};
    }

    const expectedGeneration = polState.generation;
    const expectedPolicyHash = polState.policy_hash;
    const prevWaiting = store.getWaitingSnapshot(project.id);
    const startCursor = normalizeCursorValue(prevWaiting?.continuation_cursor);
    const nowMs = now();

    let client;
    try {
      client = transport.createClient(project, {allowWrites: false});
    } catch (err) {
      store.saveWaitingSnapshot(project.id, {
        expectedGeneration,
        expectedPolicyHash,
        syncError: err?.code || 'transport_not_configured'
      });
      return {project_id: project.id, ok: false, error: err?.code || 'transport_not_configured'};
    }

    await collectHubReviews(project, store, effectivePolicy, transport, client, nowMs).catch(() => {});
    // 1) Paginate unsettled threads (preserving numeric cursors cleanly across >2500-thread workspaces!)
    const fetchedById = new Map();
    let cursor = startCursor;
    let pages = 0;
    let nextContinuationCursor = null;
    try {
      while (pages < maxPagesPerScan) {
        const page = await transport.listThreads(project, {cursor: cursor ?? undefined, limit: pageLimit, settled: false, client});
        const list = Array.isArray(page?.threads) ? page.threads : [];
        for (const t of list) {
          if (t && typeof t.threadId === 'string' && t.threadId.trim()) {
            fetchedById.set(t.threadId.trim(), t);
          }
        }
        pages++;
        const nc = normalizeCursorValue(page?.nextCursor);
        if (nc === null || list.length === 0) {
          cursor = null;
          nextContinuationCursor = null;
          break;
        }
        cursor = nc;
        if (pages >= maxPagesPerScan) {
          nextContinuationCursor = nc;
        }
      }
    } catch (err) {
      store.saveWaitingSnapshot(project.id, {
        expectedGeneration,
        expectedPolicyHash,
        continuationCursor: startCursor,
        syncError: 't3_thread_list_failed'
      });
      return {project_id: project.id, ok: false, error: err?.message || 't3_thread_list_failed'};
    }

    // Merge with previously accumulated safe raw_threads if mid-continuation; drop threads settled via UI during continuation!
    const fullSweepCompleted = startCursor === null && nextContinuationCursor === null;
    const partialCoverage = Boolean(startCursor !== null || nextContinuationCursor !== null);
    const settledDuringCont = new Set(
      !fullSweepCompleted && Array.isArray(prevWaiting?.payload?.settled_during_continuation)
        ? prevWaiting.payload.settled_during_continuation
        : []
    );
    const mergedRawThreads = new Map();
    if (!fullSweepCompleted && isPlainObject(prevWaiting?.payload?.raw_threads)) {
      for (const [tid, rawT] of Object.entries(prevWaiting.payload.raw_threads)) {
        if (settledDuringCont.has(tid)) continue;
        if (rawT && typeof rawT === 'object') mergedRawThreads.set(tid, rawT);
      }
    }
    for (const [tid, rawT] of fetchedById.entries()) {
      if (settledDuringCont.has(tid)) continue;
      mergedRawThreads.set(tid, rawT);
    }

    // 2) Fetch scheduled tasks (best-effort; tracks schedules_available honestly!)
    let schedRes = {available: false, byThread: new Map()};
    try {
      const rawSched = await transport.listScheduledTasks(project, {client});
      schedRes = indexActiveSchedulesByThread(rawSched, nowMs);
    } catch {
      schedRes = {available: false, byThread: new Map()};
    }

    // 3) Build conservative inbox map from project's latest synced inbox snapshot
    const inboxGuard = snap?.inbox
      ? collectOpenInboxProtectedThreads(snap.inbox)
      : {ok: false, protectedByThread: new Map(), unresolvedCards: [], hasUnscopedUnresolved: false};

    // 4) Filter to unsettled non-running business threads + apply initial metadata confidential exclusion
    const excludeIds = effectivePolicy.exclude_ids ?? [];
    const candidateThreads = [];
    for (const thread of mergedRawThreads.values()) {
      const elig = isBusinessThreadEligible(thread, effectivePolicy, project);
      if (!elig.eligible) continue;
      const st = String(thread.status ?? '').toLowerCase();
      if (ACTIVE_RUN_STATES.has(st) && thread.waitingForInput !== true) continue;
      if (excludeIds.length > 0 && matchesExcludeIds(thread, excludeIds)) continue;
      candidateThreads.push(thread);
    }

    // 5) Incremental t3_thread_read enrichment with fair rotating allocation, opaque confidential tombstones & live reconciliation!
    const cacheMap = store.getThreadReadCacheMap(project.id, expectedPolicyHash);
    const needsRead = [];
    for (const thread of candidateThreads) {
      const cached = cacheMap.get(thread.threadId);
      const up = String(thread.updatedAt ?? '');
      const cacheFresh = hasCurrentEvidence(cached, up);
      if (cacheFresh) continue;
      // Backoff on repeatedly failing reads so one broken thread never starves healthy threads
      const fails = cached?.fail_count ?? 0;
      const cooldownMs = fails > 0 ? Math.min(15 * 60 * 1000, fails * 60 * 1000) : 0;
      const lastAttempt = cached?.last_attempt_at ?? 0;
      const inCooldown = fails > 0 && (nowMs - lastAttempt) < cooldownMs;
      const st = String(thread.status ?? '').toLowerCase();
      const isHighPri = st === 'waiting' || FAILED_STATES.has(st) || thread.waitingForInput === true ||
        thread.blockedOnThreadWait === true || (Array.isArray(thread.pullRequests) && thread.pullRequests.some(p => p.state === 'open'));
      needsRead.push({
        thread,
        neverRead: !cached || cached.cached_at === 0,
        lastAttempt,
        inCooldown,
        isHighPri,
        updatedMs: parseIsoMs(thread.updatedAt) ?? 0
      });
    }

    const eligibleReads = needsRead.filter(r => !r.inCooldown);
    const toRead = [];
    const pickedIds = new Set();
    const budget = Math.max(0, readBudgetPerProject);

    // Guaranteed rotating fairness quota (>= 30% of budget) for never-read / oldest-attempted threads
    const fairQuota = budget > 0 ? Math.max(1, Math.ceil(budget * 0.3)) : 0;
    const byOldestAttempt = [...eligibleReads].sort((a, b) => {
      if (a.neverRead !== b.neverRead) return a.neverRead ? -1 : 1;
      if (a.lastAttempt !== b.lastAttempt) return a.lastAttempt - b.lastAttempt;
      return a.updatedMs - b.updatedMs;
    });
    for (const r of byOldestAttempt) {
      if (toRead.length >= fairQuota) break;
      toRead.push(r.thread);
      pickedIds.add(r.thread.threadId);
    }

    // Priority reads (waiting / failed / open PR / newest)
    const byPriority = [...eligibleReads].sort((a, b) => {
      if (a.isHighPri !== b.isHighPri) return a.isHighPri ? -1 : 1;
      return b.updatedMs - a.updatedMs;
    });
    for (const r of byPriority) {
      if (toRead.length >= budget) break;
      if (pickedIds.has(r.thread.threadId)) continue;
      toRead.push(r.thread);
      pickedIds.add(r.thread.threadId);
    }

    const confidentialDropIds = new Set();
    await runPool(toRead, readConcurrency, async thread => {
      try {
        const readResp = await transport.readThread(project, thread.threadId, {
          limit: THREAD_READ_LIMIT,
          maxCharsPerItem: THREAD_READ_MAX_CHARS,
          client
        });
        const liveT = readResp?.thread;
        if (!liveT || liveT.threadId !== thread.threadId ||
            (liveT.projectId && project.project_id && liveT.projectId !== project.project_id)) {
          store.recordThreadReadFailure(project.id, thread.threadId, {expectedGeneration, expectedPolicyHash});
          return;
        }
        // Check FULL fetched readResp (every message, run, branch, PR, metadata) BEFORE ever caching or emitting!
        if (excludeIds.length > 0 && matchesExcludeIds(readResp, excludeIds)) {
          confidentialDropIds.add(thread.threadId);
          // Persist ONLY an opaque tombstone (`{excluded: true}`, ZERO confidential text!) so this thread
          // is not re-read on every future scan and cannot starve remaining eligible threads.
          const tomb = {excluded: true};
          const savedTomb = store.upsertThreadReadCache(project.id, {
            threadId: thread.threadId,
            threadUpdatedAt: String(thread.updatedAt ?? ''),
            excerpt: tomb,
            failCount: 0
          }, {expectedGeneration, expectedPolicyHash});
          if (savedTomb.saved) {
            cacheMap.set(thread.threadId, {
              thread_id: thread.threadId,
              thread_updated_at: String(thread.updatedAt ?? ''),
              policy_hash: expectedPolicyHash,
              excerpt: tomb,
              cached_at: nowMs,
              last_attempt_at: nowMs,
              fail_count: 0
            });
          }
          return;
        }

        const liveState = extractLiveThreadState(liveT);
        const excerpt = {...extractThreadReadExcerpt(readResp), live_thread: liveState};
        const saved = store.upsertThreadReadCache(project.id, {
          threadId: thread.threadId,
          threadUpdatedAt: String(thread.updatedAt ?? ''),
          excerpt,
          failCount: 0
        }, {expectedGeneration, expectedPolicyHash});
        if (saved.saved) {
          cacheMap.set(thread.threadId, {
            thread_id: thread.threadId,
            thread_updated_at: String(thread.updatedAt ?? ''),
            policy_hash: expectedPolicyHash,
            excerpt,
            cached_at: nowMs,
            last_attempt_at: nowMs,
            fail_count: 0
          });
        }
      } catch {
        store.recordThreadReadFailure(project.id, thread.threadId, {expectedGeneration, expectedPolicyHash});
      }
    });

    // 6) Classify every candidate thread with live-read reconciliation & fail-closed confidential withholding!
    const latestActions = store.getLatestWaitingActionsMap(project.id);
    const items = [];
    const safeContinuationRawThreads = {};
    let unverifiedWithheldCount = 0;

    for (const thread of candidateThreads) {
      if (confidentialDropIds.has(thread.threadId)) continue;
      const cached = cacheMap.get(thread.threadId);
      const up = String(thread.updatedAt ?? '');
      const readVerified = hasCurrentEvidence(cached, up);
      const excerpt = readVerified ? cached.excerpt : null;

      if (excerpt?.excluded === true) {
        confidentialDropIds.add(thread.threadId);
        continue;
      }

      if (excludeIds.length > 0) {
        if (!readVerified) {
          // Cold-cache fail-closed: NEVER emit or persist unverified thread when confidential exclusions are configured!
          unverifiedWithheldCount++;
          continue;
        }
        if (matchesExcludeIds({thread, excerpt}, excludeIds)) {
          confidentialDropIds.add(thread.threadId);
          continue;
        }
      }

      // A fresh list can change monitors without changing updatedAt. Only
      // let this scan's live read override those fields, never an old cache.
      const effectiveThread = excerpt?.live_thread
        ? reconcileThreadWithLive(thread, excerpt.live_thread)
        : thread;
      if (excerpt?.live_thread && fetchedById.has(thread.threadId) && !pickedIds.has(thread.threadId)) {
        effectiveThread.pendingBackgroundTasks = thread.pendingBackgroundTasks;
        effectiveThread.pullRequests = thread.pullRequests;
      }
      const liveElig = isBusinessThreadEligible(effectiveThread, effectivePolicy, project);
      if (!liveElig.eligible) continue;
      const effSt = String(effectiveThread.status ?? '').toLowerCase();
      if (ACTIVE_RUN_STATES.has(effSt) && effectiveThread.waitingForInput !== true) continue;

      const evidence = {
        project,
        excerpt,
        readVerified,
        schedulesAvailable: schedRes.available,
        activeTimers: schedRes.byThread.get(thread.threadId) ?? [],
        inboxDecisions: inboxGuard.protectedByThread.get(thread.threadId) ?? [],
        latestAction: latestActions.get(thread.threadId) ?? null,
        nowMs
      };
      const item = classifyWaitingThread(effectiveThread, evidence);
      if (item.category === 'stuck_dead_wait' && !item.batch_nudge_blocked_reason) {
        // Dispatch requires BOTH list and read to agree, including live
        // watches present on only one of the two responses.
        const fromList = classifyWaitingThread(thread, evidence);
        item.batch_nudge_blocked_reason = fromList.batch_nudge_blocked_reason;
      }

      if (excludeIds.length > 0 && matchesExcludeIds(item, excludeIds)) {
        confidentialDropIds.add(thread.threadId);
        continue;
      }
      items.push(item);
      if (nextContinuationCursor !== null) {
        // Persist ONLY eligible, non-excluded (and when excludeIds configured, read-verified clean!) threads in continuation state
        safeContinuationRawThreads[thread.threadId] = effectiveThread;
      }
    }

    items.sort(compareWaitingItems);
    const summary = computeWaitingSummary(items, {
      partialCoverage,
      unverifiedWithheldCount,
      schedulesAvailable: schedRes.available
    });

    const payload = {
      schema_version: 1,
      project_id: project.id,
      project_name: project.name,
      synced_at: new Date(nowMs).toISOString(),
      partial_coverage: partialCoverage,
      unverified_withheld_count: unverifiedWithheldCount,
      schedules_available: schedRes.available,
      items,
      ...(nextContinuationCursor !== null ? {
        raw_threads: safeContinuationRawThreads,
        settled_during_continuation: [...settledDuringCont]
      } : {})
    };

    const saveRes = store.saveWaitingSnapshot(project.id, {
      expectedGeneration,
      expectedPolicyHash,
      continuationCursor: nextContinuationCursor,
      payload,
      summary,
      syncError: null
    });

    if (fullSweepCompleted && saveRes.saved) {
      // Keep opaque tombstones for still-present confidential threads so they aren't re-read next sweep!
      const activeIds = new Set(candidateThreads.map(t => t.threadId));
      store.pruneThreadReadCache(project.id, activeIds, {expectedGeneration, expectedPolicyHash});
    }

    return {
      project_id: project.id,
      ok: saveRes.saved,
      stale_skipped: !saveRes.saved,
      reason: saveRes.reason ?? null,
      count: items.length,
      stuck_count: summary.stuck_count,
      partial_coverage: partialCoverage,
      unverified_withheld_count: unverifiedWithheldCount
    };
  })().finally(() => {
    inFlightProjectSyncs.delete(project.id);
  });

  inFlightProjectSyncs.set(project.id, runPromise);
  return await runPromise;
}

export async function syncAllWaitingThreads(projects, store, transport, opts = {}) {
  const globalConcurrency = Math.max(1, Number(opts.projectConcurrency ?? 2));
  const results = [];
  await runPool(projects, globalConcurrency, async p => {
    const res = await syncProjectWaitingThreads(p, store, transport, opts).catch(err => ({
      project_id: p.id,
      ok: false,
      error: err?.message || 'waiting_sync_error'
    }));
    results.push(res);
  });
  return results;
}

export function buildWaitingOverviewPayload(projects, store, {projectId = null} = {}) {
  const targetProjects = projectId && projectId !== 'all'
    ? projects.filter(p => p.id === projectId)
    : projects;
  const items = [];
  const projectStatuses = [];
  const aggCounts = {
    stuck_dead_wait: 0,
    waiting_user: 0,
    waiting_prerequisite: 0,
    waiting_external: 0,
    paused_hold: 0,
    healthy_async: 0
  };
  let partialCoverage = false;
  let unverifiedWithheldTotal = 0;

  for (const p of targetProjects) {
    const currentPolicy = resolveStoredPolicyOrFailClosed(p, store);
    const snap = store.getWaitingSnapshot(p.id);
    const policyInvalid = Boolean(currentPolicy?.policy_error) || Boolean(snap?.policy_error);
    const hashMismatch = Boolean(snap?.payload && currentPolicy?.policy_hash && snap.policy_hash !== currentPolicy.policy_hash);
    const latestActions = store.getLatestWaitingActionsMap(p.id, reviewBinding(p, currentPolicy));

    if (policyInvalid || hashMismatch) {
      projectStatuses.push({
        project_id: p.id,
        project_name: p.name,
        synced_at: null,
        sync_error: currentPolicy?.policy_error || snap?.policy_error || 'policy_changed_resync_required',
        count: 0,
        partial_coverage: false,
        unverified_withheld_count: 0
      });
      continue;
    }

    const pItems = Array.isArray(snap?.payload?.items) ? snap.payload.items : [];
    for (const it of pItems) {
      const merged = {...it, latest_action: latestActions.get(it.thread_id) ?? it.latest_action ?? null};
      if (!reviewBinding(p, currentPolicy)) merged.nudge_blocked_reason ||= 'nudge_hub_unavailable';
      items.push(merged);
      if (merged.category in aggCounts) aggCounts[merged.category]++;
    }
    if (snap?.payload?.partial_coverage) partialCoverage = true;
    const withheld = Number(snap?.payload?.unverified_withheld_count ?? 0) || 0;
    unverifiedWithheldTotal += withheld;

    projectStatuses.push({
      project_id: p.id,
      project_name: p.name,
      synced_at: snap?.synced_at ?? null,
      sync_error: snap?.sync_error ?? null,
      count: pItems.length,
      partial_coverage: Boolean(snap?.payload?.partial_coverage),
      unverified_withheld_count: withheld,
      schedules_available: snap?.payload?.schedules_available !== false
    });
  }

  items.sort(compareWaitingItems);
  const summary = computeWaitingSummary(items, {
    partialCoverage,
    unverifiedWithheldCount: unverifiedWithheldTotal
  });

  return {
    categories: WAITING_CATEGORIES,
    summary,
    projects: projectStatuses,
    items
  };
}

export function buildCompactWaitingSummary(projects, store) {
  let stuck_count = 0;
  let attention_count = 0;
  let total_count = 0;
  const by_project = {};

  for (const p of projects) {
    const currentPolicy = resolveStoredPolicyOrFailClosed(p, store);
    const row = store.getWaitingSummaryRow(p.id);
    const valid = Boolean(
      row &&
      !row.policy_error &&
      !currentPolicy?.policy_error &&
      row.summary &&
      (!currentPolicy?.policy_hash || row.policy_hash === currentPolicy.policy_hash)
    );
    const s = valid ? row.summary : null;
    const pStuck = s?.stuck_count ?? 0;
    const pAttn = s?.attention_count ?? 0;
    const pTotal = s?.business_total ?? 0;
    stuck_count += pStuck;
    attention_count += pAttn;
    total_count += pTotal;
    by_project[p.id] = {
      stuck_count: pStuck,
      attention_count: pAttn,
      total_count: pTotal,
      synced_at: valid ? row.synced_at : null,
      sync_error: currentPolicy?.policy_error || row?.policy_error || row?.sync_error || null
    };
  }
  return {stuck_count, attention_count, total_count, by_project};
}

// A timer or PR watch can change without changing a thread's updatedAt.
// Read both list-only fields and current schedules for each independent nudge.
async function readWakeEvidence(project, transport, client, tid, now) {
  let cursor;
  for (let page = 0; page < 25; page++) {
    const result = await transport.listThreads(project, {cursor, limit: 100, settled: false, client});
    const listed = result.threads.find(t => t.threadId === tid);
    if (listed) {
      const tasks = await transport.listScheduledTasks(project, {client});
      const schedules = indexActiveSchedulesByThread(tasks, now());
      if (!schedules.available || schedules.byThread.has(tid)) return null;
      return listed;
    }
    cursor = normalizeCursorValue(result.nextCursor);
    if (cursor === null) break;
  }
  return null;
}

function stillStuck(project, store, policy, listed, read, excerpt, expected, nowMs) {
  const tid = read.thread.threadId;
  const snap = store.getWaitingSnapshot(project.id);
  if (!snap?.synced_at || snap.sync_error || snap.policy_error || snap.policy_hash !== policy.policy_hash) return false;
  const seen = snap.payload?.items?.find(it => it.thread_id === tid);
  if (seen?.category !== 'stuck_dead_wait' || seen.updated_at !== expected ||
      seen.snoozed || seen.direct_send_blocked || seen.evidence_incomplete || seen.batch_nudge_blocked_reason) return false;
  if (!listed || read.thread.updatedAt !== expected || !Array.isArray(read.items) || !isBusinessThreadEligible(listed, policy, project).eligible ||
      matchesExcludeIds(listed, policy.exclude_ids)) return false;
  const reconciled = reconcileThreadWithLive(listed, extractLiveThreadState(read.thread));
  for (const t of [listed, reconciled]) {
    if (t.projectId !== project.project_id || t.updatedAt !== expected || t.status !== seen.status ||
        t.snoozed || t.waitingForInput || t.pendingRequestCount > 0 || t.blockedOnThreadWait ||
        !Array.isArray(t.pendingBackgroundTasks) || !Array.isArray(t.pullRequests)) return false;
    const current = classifyWaitingThread(t, {project, excerpt, readVerified: true, schedulesAvailable: true, nowMs});
    if (current.category !== 'stuck_dead_wait' || current.batch_nudge_blocked_reason) return false;
  }
  return true;
}

function reviewBinding(project, policy) {
  if (!project.hub_thread_id || project.hub_thread_id !== policy?.review_hub_id) return null;
  return JSON.stringify([project.project_id, policy.native_environment_id, project.hub_thread_id, policy.policy_hash]);
}

const reviewTag = id => '[CC_HUB_CHECK:' + id + ']';
const outcomes = new Set(['resumed','watching','dependency','decision','hold','done','unresolved']);

function formatHubCheck(project, threadId, actionId) {
  return [
    reviewTag(actionId),
    'Yang 在 Command Center 请求本项目 Hub 独立核查停滞任务。不要让 Owner 自查后原地等待。',
    '目标（仅作标识） ' + JSON.stringify({project_id:project.project_id,thread_id:threadId}),
    '先用 t3_thread_read 和实时任务状态核实归属、最近进展、前置条件、审批、hold、PR、CI、watch 和定时器。只处理该任务。',
    '能推进且已有授权时，给原 Owner 明确下一步并核实已接续，或恢复确实缺失的跟进。真实等待说明依赖、负责人和下一次检查。需要 Yang 决策走本项目待决流程。',
    '遵守保密和原有权限。不得绕过 hold、审批或待决，不重复派工、不因本次核查直接结案、交易、发布或外发。无法核实就说明缺口。',
    '最终回复用一句话说明证据、处理和下一步。最后单独一行返回 [CC_HUB_RESULT:' + actionId + ':CODE]。',
    '将 CODE 替换为真实结果之一：resumed 已接续，watching 已核实跟进，dependency 等依赖，decision 待决，hold 暂停，done 已完成，unresolved 未解决。'
  ].join('\n');
}

// Inspect only the exact Hub run. Expose a closed vocabulary, never Hub text.
export async function collectHubReviews(project, store, policy, transport, client, nowMs) {
  const binding = reviewBinding(project, policy);
  if (!binding) return;
  const rows = store.pendingHubReviews(project.id, binding, nowMs - 24 * 3600_000);
  if (!rows.length) return;
  const hub = project.hub_thread_id;
  const read = await transport.readThread(project, hub, {client, limit:100, runLimit:50, maxCharsPerItem:4000});
  if (read?.thread?.threadId !== hub || read.thread.projectId !== project.project_id ||
      !Array.isArray(read.items) || !Array.isArray(read.recentRuns)) return;
  const items = read.items.filter(i => i.sourceThreadId === hub && i.visibility === 'local' && !i.subagentId);
  const complete = i => i?.status === 'completed' && i.textTruncated === false && typeof i.text === 'string';
  for (const row of rows) {
    const receipt = JSON.parse(row.receipt_json || 'null');
    const request = items.find(i => i.type === 'user_message' && i.runId && complete(i) &&
      i.text.startsWith(reviewTag(row.action_id) + '\n') &&
      (!receipt?.messageId || receipt.messageId === i.messageId));
    if (!request || !read.recentRuns.some(run => run.runId === request.runId && run.status === 'completed')) continue;
    const reply = items.filter(i => i.type === 'assistant_message' && i.runId === request.runId &&
      i.position > request.position).sort((a,b) => b.position-a.position)[0];
    // A truncated or unfinished final correction invalidates earlier markers.
    if (!complete(reply)) continue;
    const tag = reply.text.trim().split(/\r?\n/).at(-1);
    const prefix = '[CC_HUB_RESULT:' + row.action_id + ':';
    const code = tag?.startsWith(prefix) && tag.endsWith(']') && tag.slice(prefix.length,-1);
    if (outcomes.has(code)) store.finishHubReview(row.action_id, binding, code);
  }
}

/**
 * Executes a single authenticated 1-click intervention with:
 * - Live fresh inbox + policy check (for nudge/message)
 * - Conservative Hub-decision guard (409 on protected/unresolved threads, zero sends)
 * - Live pre-mutation `readThread` authorization (409 on stale/running/settled/standing/confidential)
 * - Durable `waiting_actions` reservation + idempotent `client_action_id` replay
 * - Native readback verification for `settle`/`snooze`/`unsnooze` (including `snoozedUntil` tolerance!)
 */
export async function executeWaitingAction(project, store, transport, {
  threadId,
  action,
  note = null,
  snoozeHours = 24,
  clientActionId = null,
  expectedStuckAt = null,
  runSsh,
  now = () => Date.now()
}) {
  const tid = typeof threadId === 'string' ? threadId.trim() : '';
  if (!tid) return {status: 400, body: {error: 'missing_thread_id'}};
  if (!['nudge', 'message', 'settle', 'snooze', 'unsnooze'].includes(action)) {
    return {status: 400, body: {error: 'invalid_action'}};
  }
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;
  if (cleanNote && cleanNote.length > 4000) {
    return {status: 400, body: {error: 'note_too_long'}};
  }
  if (action === 'message' && !cleanNote) {
    return {status: 400, body: {error: 'message_requires_note'}};
  }
  let snoozedUntil = null;
  let normalizedSnoozeHours = null;
  if (action === 'snooze') {
    const hrs = Number(snoozeHours);
    if (!Number.isFinite(hrs) || hrs < 1 || hrs > 720) {
      return {status: 400, body: {error: 'invalid_snooze_hours'}};
    }
    normalizedSnoozeHours = hrs;
    snoozedUntil = new Date(now() + hrs * 3_600_000).toISOString();
  }
  if (!transport || !transport.isConfigured(project)) {
    return {status: 503, body: {error: 'transport_not_configured'}};
  }

  if (action === 'nudge' && cleanNote) return {status:400, body:{error:'nudge_note_not_supported'}};
  const stuckOnly = expectedStuckAt !== null;
  if (stuckOnly) {
    if (action !== 'nudge' || cleanNote || parseIsoMs(expectedStuckAt) === null) {
      return {status: 400, body: {error: 'invalid_stuck_version'}};
    }
    // The receipt is already scoped by project and thread. Share it across
    // browser tabs, interrupted batches and retries of this exact version.
    clientActionId = 'hub-stuck:' + parseIsoMs(expectedStuckAt);
  }
  const effectiveClientActionId = typeof clientActionId === 'string' && clientActionId.trim()
    ? clientActionId.trim().slice(0, 128)
    : randomUUID();

  const formatReplayResponse = rec => {
    const samePayload = rec.action === action &&
      (rec.note ?? null) === (cleanNote ?? null) &&
      (rec.snooze_hours ?? null) === (normalizedSnoozeHours ?? null);
    if (!samePayload) {
      return {status: 409, body: {ok: false, error: 'client_action_id_payload_mismatch'}};
    }
    if (rec.status === 'completed' && action === 'nudge' && !rec.review_binding) {
      return {status:409,body:{error:'action_already_reconciled_new_id_required'}};
    }
    if (rec.status === 'completed') {
      return {
        status: 200,
        body: {
          ok: true,
          replayed: true,
          action_id: rec.action_id,
          status: rec.status,
          action: rec.action,
          thread_id: tid,
          error_code: null
        }
      };
    }
    if (rec.status === 'reserved' || rec.status === 'sending') {
      return {
        status: 202,
        body: {
          ok: false,
          replayed: true,
          in_flight: true,
          action_id: rec.action_id,
          status: rec.status,
          action: rec.action,
          thread_id: tid,
          error_code: rec.error_code
        }
      };
    }
    const errCode = rec.status === 'reconciled_manual'
      ? 'action_already_reconciled_new_id_required'
      : (rec.status === 'unknown' ? 'action_outcome_unknown_ack_required' : (rec.error_code || rec.status));
    return {
      status: 409,
      body: {
        ok: false,
        replayed: true,
        action_id: rec.action_id,
        status: rec.status,
        action: rec.action,
        thread_id: tid,
        error: errCode,
        error_code: rec.error_code
      }
    };
  };

  // Resolve existing client_action_id receipts BEFORE live thread status checks (e.g. thread_currently_running)
  // so retrying a lost-response completed send NEVER turns into a spurious 409 that rotates the ID and duplicates delivery!
  if (typeof clientActionId === 'string' && clientActionId.trim()) {
    const existingRec = store.getWaitingActionByClientId(project.id, tid, effectiveClientActionId);
    if (existingRec) {
      return formatReplayResponse(existingRec);
    }
  }

  // Shared fail-closed verification + monotonic syncSeq snapshot persistence!
  const isSendAction = action === 'nudge' || action === 'message';
  const verifySyncResultAndPersist = (syncRes, syncSeq) => {
    if (!syncRes.policy) {
      return {ok: false, status: 503, body: {error: 'policy_unavailable'}};
    }
    const policy = syncRes.policy;
    // Atomically persist snapshot/policy fenced by syncSeq so out-of-order delayed responses NEVER overwrite newer
    // inbox/policy state, and so restrictive/unavailable policy updates are ALWAYS persisted even when inbox is unreadable!
    const saveRes = syncRes.ok && syncRes.inbox
      ? store.saveProjectSnapshot(project.id, {...syncRes, policy, syncSeq})
      : store.saveProjectSnapshot(project.id, {syncError: syncRes.errorCode || 'sync_failed', policy, syncSeq});
    if (saveRes?.superseded) {
      return {ok: false, status: 409, body: {error: 'sync_superseded_retry'}};
    }
    store.reconcileWaitingPolicy(project.id, policy);
    if (policy.policy_error) {
      return {ok: false, status: 503, body: {error: policy.policy_error}};
    }
    let inbox = null;
    if (isSendAction) {
      if (!syncRes.ok || !syncRes.inbox) {
        return {
          ok: false,
          status: 503,
          body: {error: syncRes.errorCode === 'invalid_inbox_structure' ? 'invalid_inbox_structure' : 'fresh_inbox_unavailable'}
        };
      }
      inbox = syncRes.inbox;
      const guard = collectOpenInboxProtectedThreads(inbox);
      if (!guard.ok) {
        return {ok: false, status: 503, body: {error: 'invalid_inbox_structure'}};
      }
      if (guard.protectedByThread.has(tid)) {
        return {
          ok: false,
          status: 409,
          body: {
            error: 'pending_hub_decision_use_inbox',
            decisions: guard.protectedByThread.get(tid)
          }
        };
      }
      if (guard.hasUnscopedUnresolved || guard.unresolvedCards.some(c => c.raw_json.includes(tid))) {
        return {
          ok: false,
          status: 409,
          body: {
            error: 'pending_hub_decision_unresolved',
            unresolved_count: guard.unresolvedCards.length
          }
        };
      }
    }
    return {ok: true, policy, inbox, appliedSyncSeq: saveRes?.applied_sync_seq ?? syncSeq};
  };

  // Synchronous local auth (ZERO awaits -> strictly atomic with validateLiveNativeRead + reserveWaitingAction!)
  const runLocalAuthSync = () => {
    const syncSeq = store.beginProjectSync(project.id);
    let syncRes;
    try {
      syncRes = syncLocalProject(project);
    } catch {
      syncRes = {
        ok: false,
        errorCode: 'local_read_failed',
        policy: buildProjectPolicy(project, {dashCfgRes: {present: true, err: 'local_read_failed'}, workflowCfgRes: {present: false}})
      };
    }
    return verifySyncResultAndPersist(syncRes, syncSeq);
  };

  // Serialized SSH auth per `(store, project.id)` so overlapping background syncs & action refreshes never invert causality!
  const fetchSshAuth = async () => withProjectSyncLocks(store, [project.id], async () => {
    const syncSeq = store.beginProjectSync(project.id);
    const syncRes = await syncSingleProject(project, {runSsh});
    return verifySyncResultAndPersist(syncRes, syncSeq);
  });

  let listed;
  const validateLiveNativeRead = (liveRead, policy, extraReadForExcl = null) => {
    const liveThread = liveRead?.thread;
    if (!liveThread || liveThread.threadId !== tid) {
      return {status: 409, body: {error: 'thread_not_found_or_mismatch'}};
    }
    const expectedProjectId = typeof project?.project_id === 'string' ? project.project_id.trim() : '';
    const liveProjectId = typeof liveThread.projectId === 'string' ? liveThread.projectId.trim() : '';
    if (!expectedProjectId || !liveProjectId || liveProjectId !== expectedProjectId) {
      return {status: 409, body: {error: 'thread_project_mismatch'}};
    }
    const elig = isBusinessThreadEligible(liveThread, policy, project);
    if (!elig.eligible) {
      return {status: 409, body: {error: `thread_not_eligible:${elig.reason}`}};
    }
    const liveStatus = String(liveThread.status ?? '').toLowerCase();
    if (ACTIVE_RUN_STATES.has(liveStatus) && liveThread.waitingForInput !== true) {
      return {status: 409, body: {error: 'thread_currently_running'}};
    }
    // Defense-in-depth: check BOTH any cached confidential tombstone under policy AND the FULL fetched liveRead(s)!
    if (policy.exclude_ids.length > 0) {
      const cachedRow = store.getThreadReadCacheMap(project.id, policy.policy_hash).get(tid);
      if (
        cachedRow?.excerpt?.excluded === true ||
        matchesExcludeIds(liveRead, policy.exclude_ids) ||
        (extraReadForExcl && matchesExcludeIds(extraReadForExcl, policy.exclude_ids))
      ) {
        return {status: 409, body: {error: 'thread_confidential_excluded'}};
      }
    }
    if (action === 'nudge') {
      if (!Array.isArray(liveRead.items)) return {status: 409, body: {error: 'nudge_missing_evidence'}};
      const excerpt = extractThreadReadExcerpt(liveRead);
      const blocked = nudgeBlocker(excerpt.wait_signals);
      if (blocked) return {status: 409, body: {error: blocked}};
      if (stuckOnly && !stillStuck(project, store, policy, listed, liveRead, excerpt, expectedStuckAt, now())) {
        return {status: 409, body: {error: 'stuck_evidence_changed'}};
      }
    }
    return null;
  };

  const client = transport.createClient(project, {allowWrites: true});
  const actionId = randomUUID();
  const prepareNudge = async () => {
    listed = await readWakeEvidence(project, transport, client, tid, now).catch(() => null);
    return listed && listed.updatedAt === expectedStuckAt;
  };
  const reserve = (auth) => {
    const binding = action === 'nudge' ? reviewBinding(project, auth.policy) : null;
    if (action === 'nudge' && !binding) return {ok:false, reason:'nudge_hub_unavailable'};
    return store.reserveWaitingAction({
      actionId, clientActionId: effectiveClientActionId, projectId: project.id,
      threadId: tid, action, note: cleanNote, snoozedUntil, snoozeHours: normalizedSnoozeHours,
      expectedPolicyHash: auth.policy.policy_hash, reviewBinding: binding,
      rejectActionsSince: stuckOnly ? parseIsoMs(expectedStuckAt) : null,
      expectedSyncSeq: auth.appliedSyncSeq
    });
  };
  let resv;

  if (project.host !== 'ssh') {
    // LOCAL PROJECT PATH:
    // 1) Fast-fail synchronous local policy + Hub guard BEFORE touching T3 MCP
    const auth1 = runLocalAuthSync();
    if (!auth1.ok) return {status: auth1.status, body: auth1.body};
    if (stuckOnly && !await prepareNudge()) return {status: 409, body: {error: 'stuck_evidence_changed'}};

    // 2) Single live native thread read (3-message window)
    let liveRead;
    try {
      liveRead = await transport.readThread(project, tid, {
        limit: THREAD_READ_LIMIT,
        maxCharsPerItem: THREAD_READ_MAX_CHARS,
        client
      });
    } catch {
      return {status: 502, body: {error: 'live_thread_read_failed'}};
    }

    // 3) Uninterrupted synchronous critical section (ZERO awaits between liveRead returning and SQLite reservation!):
    //    Re-reads live disk inbox/policy -> validates native thread state -> commits atomic reservation!
    const auth2 = runLocalAuthSync();
    if (!auth2.ok) return {status: auth2.status, body: auth2.body};
    const err = validateLiveNativeRead(liveRead, auth2.policy);
    if (err) return err;

    resv = reserve(auth2);
  } else {
    // SSH PROJECT PATH:
    // 1) Initial live remote policy + Hub Decision Guard check BEFORE native read
    const auth1 = await fetchSshAuth();
    if (!auth1.ok) return {status: auth1.status, body: auth1.body};
    if (stuckOnly && !await prepareNudge()) return {status: 409, body: {error: 'stuck_evidence_changed'}};

    // 2) Live pre-mutation native `readThread` verification (3-message window)
    let liveRead1;
    try {
      liveRead1 = await transport.readThread(project, tid, {
        limit: THREAD_READ_LIMIT,
        maxCharsPerItem: THREAD_READ_MAX_CHARS,
        client
      });
    } catch {
      return {status: 502, body: {error: 'live_thread_read_failed'}};
    }
    const err1 = validateLiveNativeRead(liveRead1, auth1.policy);
    if (err1) return err1;

    // 3) Re-verify live remote policy + live inbox IMMEDIATELY after awaited native read
    const auth2 = await fetchSshAuth();
    if (!auth2.ok) return {status: auth2.status, body: auth2.body};
    const freshPolicy = auth2.policy;

    if (isSendAction) {
      // For SSH send actions (`nudge`/`message`, which use T3's safe `mode: 'queue'`),
      // Hub Decision Authority + Confidentiality Policy (`auth2`) MUST be the final pre-reservation
      // barrier so a remote Hub decision written during `liveRead1` can NEVER be bypassed!
      const errAfterAuth2 = validateLiveNativeRead(liveRead1, freshPolicy);
      if (errAfterAuth2) return errAfterAuth2;
    } else {
      // For SSH organize actions (`settle`/`snooze`/`unsnooze`, which do NOT send messages or bypass Hub decisions),
      // re-validate live native thread state IMMEDIATELY after `auth2` SSH so a thread that resumed running
      // during SSH is NEVER prematurely settled or snoozed!
      let liveRead2;
      try {
        liveRead2 = await transport.readThread(project, tid, {
          limit: THREAD_READ_LIMIT,
          maxCharsPerItem: THREAD_READ_MAX_CHARS,
          client
        });
      } catch {
        return {status: 502, body: {error: 'live_thread_read_failed'}};
      }
      const err2 = validateLiveNativeRead(liveRead2, freshPolicy, liveRead1);
      if (err2) return err2;
    }

    // 4) Durable atomic reservation fenced by BOTH expectedPolicyHash AND expectedSyncSeq inside BEGIN IMMEDIATE!
    resv = reserve(auth2);
  }

  if (!resv.ok) {
    return {status: 409, body: {error: resv.reason, active_action: resv.active_action}};
  }
  if (resv.replayed) {
    return formatReplayResponse(resv.record);
  }

  // 5) Dispatch with crash-safe transitions + readback verification for organize actions
  store.markWaitingActionSending(actionId);
  try {
    let receipt;
    if (action === 'nudge' || action === 'message') {
      const msg = action === 'nudge' ? formatHubCheck(project, tid, actionId) : cleanNote;
      const destination = action === 'nudge' ? project.hub_thread_id : tid;
      receipt = await transport.sendThreadMessage(project, {
        threadId: destination,
        message: msg,
        clientRequestId: resv.record.client_request_id,
        client
      });
      if (receipt?.threadId && receipt.threadId !== destination) throw Error('delivery_mismatch');
    } else {
      receipt = await transport.organizeThread(project, {
        threadId: tid,
        action,
        snoozedUntil,
        client
      });
      // Native readback verification!
      const verifyRead = await transport.readThread(project, tid, {limit: 1, maxCharsPerItem: 200, client});
      const vt = verifyRead?.thread;
      if (!vt || vt.threadId !== tid) {
        throw Object.assign(new Error('organize_readback_missing'), {code: 'organize_readback_unverified'});
      }
      if (action === 'settle' && vt.settled !== true) {
        throw Object.assign(new Error('settle_readback_mismatch'), {code: 'organize_readback_unverified'});
      }
      if (action === 'unsnooze' && vt.snoozed === true) {
        throw Object.assign(new Error('unsnooze_readback_mismatch'), {code: 'organize_readback_unverified'});
      }
      if (action === 'snooze') {
        const reqMs = parseIsoMs(snoozedUntil);
        const gotMs = parseIsoMs(vt.snoozedUntil);
        if (vt.snoozed !== true || gotMs === null || Math.abs(gotMs - reqMs) > 60_000) {
          throw Object.assign(new Error('snooze_readback_mismatch'), {code: 'organize_readback_unverified'});
        }
      }
    }

    store.markWaitingActionCompleted(actionId, receipt);

    // 6) Atomically bump generation & update cached snapshot + continuation state so older scans/continuations CANNOT resurrect settled threads!
    store.applyWaitingActionMutation(project.id, tid, prevPayload => {
      const prevItems = Array.isArray(prevPayload?.items) ? prevPayload.items : [];
      let nextItems;
      const nextRawThreads = isPlainObject(prevPayload?.raw_threads) ? {...prevPayload.raw_threads} : undefined;
      const nextSettledCont = Array.isArray(prevPayload?.settled_during_continuation)
        ? [...prevPayload.settled_during_continuation]
        : [];
      if (action === 'settle') {
        nextItems = prevItems.filter(it => it.thread_id !== tid);
        if (nextRawThreads) delete nextRawThreads[tid];
        if (!nextSettledCont.includes(tid)) nextSettledCont.push(tid);
      } else {
        nextItems = prevItems.map(it => {
          if (it.thread_id !== tid) return it;
          const patched = {
            ...it,
            latest_action: {
              action_id: actionId,
              action,
              status: 'completed',
              error_code: null,
              updated_at: now()
            }
          };
          if (action === 'snooze') {
            patched.snoozed = true;
            patched.snoozed_until = snoozedUntil;
          } else if (action === 'unsnooze') {
            patched.snoozed = false;
            patched.snoozed_until = null;
          }
          return patched;
        });
        if (nextRawThreads && nextRawThreads[tid]) {
          nextRawThreads[tid] = {
            ...nextRawThreads[tid],
            ...(action === 'snooze' ? {snoozed: true, snoozedUntil} : {}),
            ...(action === 'unsnooze' ? {snoozed: false, snoozedUntil: null} : {})
          };
        }
      }
      const nextPayload = {
        ...prevPayload,
        items: nextItems,
        ...(nextRawThreads ? {raw_threads: nextRawThreads, settled_during_continuation: nextSettledCont} : {})
      };
      const nextSummary = computeWaitingSummary(nextItems, {
        partialCoverage: Boolean(prevPayload?.partial_coverage),
        unverifiedWithheldCount: Number(prevPayload?.unverified_withheld_count ?? 0) || 0,
        schedulesAvailable: prevPayload?.schedules_available !== false
      });
      return {payload: nextPayload, summary: nextSummary};
    });

    return {
      status: 200,
      body: {
        ok: true,
        action_id: actionId,
        status: 'completed',
        action,
        thread_id: tid,
        snoozed_until: snoozedUntil
      }
    };
  } catch (err) {
    if (err?.code === 'transport_not_configured') {
      store.markWaitingActionFailedBeforeSend(actionId, 'transport_not_configured');
      return {status: 503, body: {error: 'transport_not_configured', action_id: actionId}};
    }
    const errCode = err?.code || 'action_dispatch_outcome_unknown';
    store.markWaitingActionUnknown(actionId, errCode);
    return {
      status: 502,
      body: {
        ok: false,
        status: 'unknown',
        action_id: actionId,
        error: errCode
      }
    };
  }
}
