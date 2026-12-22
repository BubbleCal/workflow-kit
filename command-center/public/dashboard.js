// Dashboard counts are snapshots, not mutually exclusive buckets.
// Stuck includes read-only reviews. Attention is business work only.
export function projectSnapshot(project, summary) {
  const scan = summary?.by_project?.[project.id];
  const hasWait = scan?.synced_at && !scan.sync_error;
  return {
    project,
    pending: project.synced_at && !project.sync_error ? project.pending_count : null,
    stuck: hasWait ? scan.stuck_count : null,
    attention: hasWait ? scan.attention_count : null,
    scannedAt: hasWait ? scan.synced_at : null
  };
}

export function queueTotal(snapshots, kind) {
  const known = snapshots.filter(s => Number.isFinite(s[kind]));
  return {
    count: known.length ? known.reduce((sum, s) => sum + s[kind], 0) : null,
    covered: known.length
  };
}

export function queueScope(kind) {
  if (kind === 'pending') return {activeTab: 'decisions', decisionFilter: 'all'};
  return {
    activeTab: 'waiting',
    waitingFilter: kind === 'stuck' ? 'stuck_dead_wait' : 'attention',
    waitingHideReadonly: kind !== 'stuck',
    waitingSort: 'urgency'
  };
}

export function mobileColumns(columns) {
  // Keep the identifier, title and status on work items. For rollups,
  // keep labels alongside numbers so a count has meaning outside a table.
  const statusKeys = ['state', 'status', 'disposition'];
  const hasStatus = columns.some(c => statusKeys.includes(c.key));
  return columns.map(({key}, i) => {
    if (!i) return 'identifier';
    if (statusKeys.includes(key)) return 'row-status';
    if (['title', 'purpose', 'name'].includes(key)) return 'row-headline';
    return !hasStatus && i <= 3 ? 'row-stat' : 'row-field';
  });
}

export function nudgeBlockLabel(reason) {
  return ({
    nudge_hub_unavailable: '项目 Hub 绑定未核实',
    nudge_on_hold: '已明确暂停',
    nudge_waiting_pin: '等待统一升级',
    nudge_design_watch: '按计划保留 Draft',
    nudge_pr_watch: 'PR 监听中，仅可单条核查',
    nudge_async: '有活动任务或定时器',
    nudge_waiting: '等待前置或人工处理',
    nudge_missing_evidence: '需补齐证据'
  })[reason] || '请先核对线程';
}

// Only consider the rows in the user's current search and project scope.
// The server independently revalidates every candidate before dispatch.
export function nudgeSkipReason(item, project, busy) {
  if (item.category !== 'stuck_dead_wait') return '非疑似死等';
  if (!project?.synced_at || project.sync_error || item.evidence_incomplete ||
      !Number.isFinite(Date.parse(item.updated_at))) return '需重新扫描';
  if (item.snoozed) return '已静音';
  if (item.direct_send_blocked || item.inbox_decisions?.length ||
      item.wake_sources?.some(s => s.kind === 'waiting_input')) return '等待你处理';
  if (item.nudge_blocked_reason) return nudgeBlockLabel(item.nudge_blocked_reason);
  if (item.batch_nudge_blocked_reason) return nudgeBlockLabel(item.batch_nudge_blocked_reason);
  // Snapshots from before the first upgraded scan have no reason codes.
  if (item.wake_sources?.some(s => s.kind === 'pr_watch') ||
      item.prs?.some(p => p.state === 'open' && p.watching)) return nudgeBlockLabel('nudge_pr_watch');
  if (busy || ['sending','reserved'].includes(item.latest_action?.status)) return '操作中';
  if (item.latest_action?.status === 'unknown') return '需人工核对';
  if (item.latest_action?.action === 'nudge' && item.latest_action.status === 'completed') {
    if (!item.latest_action.hub_review || item.latest_action.updated_at < Date.parse(item.updated_at)) return '';
    return item.latest_action.hub_review === 'pending' ? '已交 Hub' : 'Hub 已回复';
  }
  if (['completed','reconciled_manual'].includes(item.latest_action?.status) &&
      item.latest_action.updated_at >= Date.parse(item.updated_at)) return '已处理';
  return '';
}

// Transport error codes may be numeric. The dispatch receipt, when present,
// determines whether a send could already have reached the owner.
export function nudgeErrorStatus(err) {
  if (!err.status || err.data?.status === 'unknown' ||
      ['action_outcome_unknown_ack_required', 'action_dispatch_outcome_unknown'].includes(err.message)) {
    return 'check';
  }
  return err.status === 409 ? 'skipped' : 'failed';
}

// Shared by note previews and HTTP intake (including older browser tabs).
// Explicit mode wins. Natural-language questions never imply approval.
export function noteIsQuestion(note, mode) {
  if (mode === 'question') return true;
  if (mode === 'instruction') return false;
  if (typeof note !== 'string') return false;
  const value = note.trim().replace(/https?:\/\/[^\s？]+/g, '');
  return /[?？]|为什么|为何|为啥|啥意思|有啥|能不能|可不可以|想问|问一下|告诉我|怎么|怎样|如何|是否|能否|可否|有没有|是不是|什么|多少|哪[个些里种一]|谁|请问|我想知道|想了解|解释一下|说[明清]一下|没看懂|[吗么呢][。！!\s]*$/u.test(value) ||
    /^(?:why|how|what|which|when|where|who|is|are|does|did|should|could|would|can you explain|could you clarify|please explain)\b/i.test(value);
}

// Authentication and decision controls must work even when the optional
// Markdown module or its dependencies cannot load. Never interpret raw HTML.
export const textRenderer = {
  blocks: source => String(source ?? ''),
  plainMarkdown: source => String(source ?? ''),
  replySections: source => [{body: source}],
  markdown(source, className = '') {
    const node = document.createElement('div');
    node.className = ('md md-plain ' + className).trim();
    node.textContent = String(source ?? '');
    return node;
  }
};

// Keep session discovery independent of login, polling and mutations. Bound
// both the request and reading its body. A late response has no side effects.
export async function initialSession(request, timeoutMs = 10000) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('session_timeout'));
      controller.abort();
    }, timeoutMs);
  });
  async function read() {
    const response = await request('/api/auth/me', {method: 'GET', credentials: 'same-origin', signal: controller.signal});
    if (!response.ok) throw new Error('session_unavailable');
    const me = await response.json();
    if (typeof me?.authenticated !== 'boolean') throw new Error('session_unavailable');
    return me;
  }
  try {
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Keep uncertain clicks out of subsequent submissions. The unresolved
// request ID and the user's editable text are held separately.
export function releasePosting({posting, selections}, round, uncertain) {
  for (const selection of round) {
    const key = cardKey(selection);
    if (posting.get(key) !== selection) continue;
    if (uncertain) selections.delete(key);
    posting.delete(key);
  }
}

export function cardKey(c) {
  return `${c.project_id}::${c.event_key}`;
}

// A proxy timeout can follow a successful commit. Only explicit application
// rejections establish that a 5xx response did not accept this click.
export function submissionUncertain(err) {
  if (err.status === 503 && ['validation_failed','signing_key_not_configured','queue_write_failed'].includes(err.data?.error)) return false;
  return !err.status || err.status === 408 || err.status >= 500;
}
