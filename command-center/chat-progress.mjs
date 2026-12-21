// Project Chats are discussions, not engineering workers or Hub decisions.
// Only an explicit click may enqueue a fixed, read-only status request.
import {randomUUID} from 'node:crypto';
import {plainMarkdown} from './public/markdown.js';
import {syncSingleProject} from './sync.mjs';
import {matchesExcludeIds, resolveStoredPolicyOrFailClosed} from './waiting-monitor.mjs';

const active = r => r?.status === 'pending' || r?.status === 'unknown';
const text = s => typeof s === 'string' && !!s.trim();
const terminal = new Set(['failed', 'interrupted', 'cancelled', 'rolled_back']);
const byPosition = (a, b) => a.position - b.position;
const requestTag = id => `[CC_PROGRESS_REQUEST:${id}]`;
const replyTag = id => `[CC_PROGRESS_REPLY:${id}]`;
const MAX_AGE = 180_000;
const CHECK_AFTER = 30 * 60_000;

function prompt(id) {
  return [
    requestTag(id),
    'Yang 在 Command Center 点击了本对话的「问进展」。请像他在这里问“现在进展如何？”一样，结合本对话上下文，只读核实所关注项目的最新进展。',
    '只汇报，不做实现、派活、唤醒、审批、发布、交易或外发，不修改项目、工单、收件箱或任务状态。不清楚主题时说明缺少什么信息。不要泄露保密内容。',
    '请用中文直接回答。第一行用一句话说明最重要进展（不超过 95 字）。接着简述已完成、仍在等什么、下一步和是否需要 Yang 介入。注明核实范围，区分事实与估计。全文不超过 1200 字。',
    'Command Center 将把最终回复自动显示为待决中心的新卡片。不需要联系 Hub。请在最终回复末尾单独一行原样附上以下回卡标记，不要在中间消息中使用：',
    replyTag(id)
  ].join('\n');
}

function binding(project, policy) {
  return JSON.stringify([project.id, policy.native_environment_id, policy.native_project_id, policy.chat_group_id]);
}

function eligible(project, policy, t) {
  return text(t?.threadId) && t.projectId === project.project_id && t.group?.id === policy.chat_group_id &&
    !t.archived && !t.settled && !t.parentThreadId && !t.relationshipToParent &&
    t.threadId !== project.hub_thread_id && !policy.chat_service_ids.includes(t.threadId) &&
    !matchesExcludeIds(t, policy.exclude_ids);
}

function publicMessage(it, threadId) {
  return it.sourceThreadId === threadId && it.visibility === 'local' && !it.subagentId &&
    it.status === 'completed' && text(it.text);
}

function messageMarkdown(s) {
  return s.replace(/\[CC_PROGRESS_REPLY:[\da-f-]+\]/gi, '')
    .replace(/\[([^\]]+)\]\((?:file:|\/)[^)]*\)/gi, '$1').trim();
}

// Retain the original plain projection for old clients and exclusion checks.
function cleanMessage(s) {
  return s.replace(/\[CC_PROGRESS_REPLY:[\da-f-]+\]/gi, '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:|t3-thread:|\/)[^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1').trim();
}

function preview(read, tid) {
  const last = read.items.filter(it => publicMessage(it, tid) && it.type === 'assistant_message' &&
    cleanMessage(it.text)).sort(byPosition).at(-1);
  if (!last) return null;
  return {text: messageMarkdown(last.text), truncated: Boolean(last.textTruncated), at: last.updatedAt};
}

// Pagination is anchored at the last visible message before the click. A busy
// chat can finish its previous run before the queued request is delivered.
async function collectReply(project, policy, transport, client, request) {
  const tid = request.thread_id;
  const messages = [];
  let cursor = request.start_position;
  let runs = [];
  for (let n = 0; n < 6; n++) {
    const page = await transport.readThread(project, tid, {
      afterPosition: cursor, client, limit: 40, maxCharsPerItem: 6000, runLimit: 50
    });
    if (!eligible(project, policy, page?.thread) || page.thread.threadId !== tid ||
        !Array.isArray(page.items) || matchesExcludeIds(page, policy.exclude_ids)) throw Error('chat_unavailable');
    runs = page.recentRuns ?? [];
    messages.push(...page.items.filter(it => it.position > cursor && publicMessage(it, tid)));
    if (!page.hasMore || !page.items.length) break;
    if (!(page.nextPosition > cursor) || n === 5) return null;
    cursor = page.nextPosition;
  }
  messages.sort(byPosition);
  const anchor = messages.find(it => it.type === 'user_message' && it.runId &&
    it.text.includes(requestTag(request.request_id)) && (!request.message_id || it.messageId === request.message_id));
  if (!anchor) return null;
  const run = runs.find(r => r.runId === anchor.runId);
  if (!run || !['completed', ...terminal].includes(run.status)) return null;
  if (terminal.has(run.status)) return {failed: true};
  const sameRun = messages.filter(it => it.runId === anchor.runId && it.position > anchor.position);
  const reply = sameRun.filter(it => it.type === 'assistant_message').at(-1);
  if (!reply || reply.textTruncated || sameRun.some(it => it.type === 'user_message')) return {failed: true};
  const tag = replyTag(request.request_id);
  // Do not accept another request's tag. Without a tag require the exact
  // transport receipt and a completed run containing only this request.
  if (!reply.text.includes(tag) && (!request.message_id || reply.text.includes('[CC_PROGRESS_REPLY:'))) return {failed: true};
  // Keep the original reply for future exclusion checks, including URLs.
  // Strip markup only when projecting the currently permitted display.
  return text(cleanMessage(reply.text)) ? {answer: reply.text} : {failed: true};
}

function currentPolicy(project, store) {
  const policy = resolveStoredPolicyOrFailClosed(project, store);
  if (policy?.policy_error || !policy?.chat_group_id || !policy.native_environment_id ||
      !Array.isArray(policy.chat_service_ids) || store.getProjectOverviewRow(project.id)?.sync_error) return null;
  return policy;
}

function policyKey(project, policy) {
  return policy && JSON.stringify([binding(project, policy), policy.policy_hash, policy.chat_service_ids]);
}

export class ChatProgress {
  constructor({projects, store, transport, runSsh, now = Date.now}) {
    Object.assign(this, {projects, store, transport, runSsh, now});
    this.snapshots = new Map();
    this.inFlight = new Map();
    this.sending = new Set();
  }

  refresh() {
    return Promise.all(this.projects.map(project => {
      if (!this.inFlight.has(project.id)) {
        const task = this.scan(project)
          .catch(() => this.snapshots.delete(project.id))
          .finally(() => this.inFlight.delete(project.id));
        this.inFlight.set(project.id, task);
      }
      return this.inFlight.get(project.id);
    }));
  }

  async scan(project) {
    const {transport, store} = this;
    const policy = currentPolicy(project, store);
    if (!policy || !transport?.isConfigured(project)) {
      this.snapshots.delete(project.id);
      return;
    }
    const key = policyKey(project, policy);
    const client = transport.createClient(project, {allowWrites: false});
    const previous = this.snapshots.get(project.id);
    const requests = store.chatRequests(binding(project, policy));
    const threads = new Map();
    let cursor;
    const visited = new Set();
    do {
      const page = await transport.listThreads(project, {cursor, settled: false, client, limit: 100});
      if (!Array.isArray(page?.threads) || visited.has(cursor) || visited.size >= 100) throw Error('incomplete_chat_list');
      visited.add(cursor);
      for (const thread of page.threads) {
        if (eligible(project, policy, thread)) threads.set(thread.threadId, thread);
      }
      cursor = page.nextCursor;
    } while (cursor != null && cursor !== '');
    const rows = new Map();
    let partial = false;
    const pending = [...threads.values()];
    const worker = async () => {
      while (pending.length) {
        const t = pending.shift();
        const tid = t.threadId;
        const old = previous?.key === key ? previous.rows.get(tid) : null;
        const request = requests.find(r => r.thread_id === tid && active(r));
        try {
          const result = request ? await collectReply(project, policy, transport, client, request) : null;
          let last = old?.last;
          const refresh = request || !old || !t.updatedAt || t.updatedAt !== old.updatedAt || this.now() - old.checked >= 60_000;
          if (refresh) {
            const read = await transport.readThread(project, tid, {client, limit: 5, maxCharsPerItem: 20000});
            if (!eligible(project, policy, read?.thread) || read.thread.threadId !== tid ||
                !Array.isArray(read.items) || matchesExcludeIds(read, policy.exclude_ids)) continue;
            last = preview(read, tid);
            if (last && matchesExcludeIds([cleanMessage(last.text), plainMarkdown(last.text)], policy.exclude_ids)) continue;
          }
          if (result && key === policyKey(project, currentPolicy(project, store))) {
            store.finishChatRequest(request.request_id, result.answer ?? null);
          }
          rows.set(tid, {title: t.title || '未命名对话', status: t.status, updatedAt: t.updatedAt,
            blocked: Boolean(t.waitingForInput || t.pendingRequestCount > 0 || t.snoozed),
            checked: refresh ? this.now() : old.checked,
            last, token: old && old.title === t.title && old.updatedAt === t.updatedAt ? old.token : randomUUID()});
        } catch { partial = true; }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (key !== policyKey(project, currentPolicy(project, store)) || previous !== this.snapshots.get(project.id)) return;
    this.snapshots.set(project.id, {key, rows, partial, at: this.now()});
  }

  view({history: includeRead = false} = {}) {
    const chats = [], answers = [], unavailable = [];
    for (const p of this.projects) {
      const policy = currentPolicy(p, this.store);
      const snap = this.snapshots.get(p.id);
      if (!policy || !snap || snap.key !== policyKey(p, policy) || this.now() - snap.at > MAX_AGE) {
        unavailable.push(p.id);
        continue;
      }
      if (snap.partial) unavailable.push(p.id);
      const requests = this.store.chatRequests(binding(p, policy));
      for (const [tid, row] of snap.rows) {
        if (matchesExcludeIds(row, policy.exclude_ids)) continue;
        const link = `t3-thread://v2/${policy.native_environment_id}/${tid}`;
        const history = requests.filter(r => r.thread_id === tid);
        const latest = history[0];
        const visible = history
          .filter(r => r.status === 'answered' && !matchesExcludeIds(r.answer, policy.exclude_ids))
          .map(r => ({...r, markdown: messageMarkdown(r.answer), answer: cleanMessage(r.answer)}))
          .filter(r => !matchesExcludeIds(r.answer, policy.exclude_ids) &&
            (!policy.exclude_ids.length || !matchesExcludeIds(plainMarkdown(r.markdown), policy.exclude_ids)));
        for (const r of visible) {
          if (r.read_at && !includeRead) continue;
          const [tldr, ...rest] = r.answer.split('\n');
          answers.push({item_id: r.request_id, project_id: p.id, chat_link: link, thread_id: tid,
            answered_at: r.answered_at, read_at: r.read_at, answer: {title: row.title, markdown: r.markdown, tldr, details: rest.join('\n').trim()}});
        }
        chats.push({
          project_id: p.id, thread_id: tid, title: row.title, link, status: row.status, updated_at: row.updatedAt,
          token: row.token, state: latest?.status ?? 'idle', requested_at: latest?.requested_at,
          blocked: row.blocked,
          can_release: active(latest) && !this.sending.has(latest.request_id) && (latest.status === 'unknown' || this.now() - latest.requested_at >= CHECK_AFTER),
          request_id: latest?.request_id, preview: row.last?.text, preview_at: row.last?.at, preview_truncated: row.last?.truncated,
          progress: visible[0]?.markdown, progress_at: visible[0]?.answered_at,
          unread: visible.some(r => !r.read_at)
        });
      }
    }
    return {chats: chats.sort((a,b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)), answers, unavailable};
  }

  release(id) {
    // Local acknowledgement only. Never cancel a T3 run or automatically re-send.
    if (!this.view().chats.some(c => c.request_id === id && c.can_release)) return false;
    this.store.finishChatRequest(id, null);
    return true;
  }

  async ask(project, {thread_id: tid, token, previous_id: previousId}) {
    const {store, transport} = this;
    const snap = this.snapshots.get(project.id);
    const policy = currentPolicy(project, store);
    const shown = snap?.rows.get(tid);
    if (!policy || !shown || shown.token !== token || snap.key !== policyKey(project, policy) ||
        this.now() - snap.at > MAX_AGE) return {error: 'refresh_required'};
    const id = randomUUID();
    const client = transport.createClient(project, {allowWrites: true});
    const read = await transport.readThread(project, tid, {client, limit: 5, maxCharsPerItem: 6000});
    const fresh = await syncSingleProject(project, {runSsh: this.runSsh});
    if (!fresh.ok || this.snapshots.get(project.id)?.rows.get(tid)?.token !== token ||
        policyKey(project, fresh.policy) !== snap.key ||
        policyKey(project, currentPolicy(project, store)) !== snap.key ||
        read?.thread?.threadId !== tid || !eligible(project, fresh.policy, read.thread) ||
        read.thread.title !== shown.title || !Array.isArray(read.items) || matchesExcludeIds(read, fresh.policy.exclude_ids)) {
      this.snapshots.delete(project.id);
      return {error: 'refresh_required'};
    }
    const scope = binding(project, policy);
    const latest = store.chatRequests(scope).find(r => r.thread_id === tid);
    if (active(latest) || (latest?.request_id ?? null) !== (previousId ?? null)) return {error: 'already_requested'};
    if (read.thread.waitingForInput || read.thread.pendingRequestCount > 0 || read.thread.snoozed) {
      return {error: 'chat_needs_input'};
    }
    const position = Math.max(-1, ...read.items.map(it => it.position));
    if (!Number.isInteger(position) || !store.reserveChatRequest({id, binding: scope, thread: tid, position})) {
      return {error: 'already_requested'};
    }
    this.sending.add(id);
    try {
      const result = await transport.sendThreadMessage(project, {
        threadId: tid, message: prompt(id), clientRequestId: 'cc-progress:' + id, client
      });
      if (!text(result?.messageId)) return {status: 'unknown'};
      store.confirmChatSend(id, result.messageId);
      return {status: 'pending'};
    } catch { return {status: 'unknown'}; }
    finally { this.sending.delete(id); }
  }
}
