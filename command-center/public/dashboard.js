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

// Only consider the rows in the user's current search and project scope.
// The server independently revalidates every candidate before dispatch.
export function nudgeSkipReason(item, project, busy) {
  if (item.category !== 'stuck_dead_wait') return '非疑似死等';
  if (!project?.synced_at || project.sync_error || item.evidence_incomplete ||
      !Number.isFinite(Date.parse(item.updated_at))) return '需重新扫描';
  if (item.snoozed) return '已静音';
  if (item.direct_send_blocked || item.inbox_decisions?.length ||
      item.wake_sources?.some(s => s.kind === 'waiting_input')) return '等待你处理';
  if (busy || ['sending','reserved'].includes(item.latest_action?.status)) return '操作中';
  if (item.latest_action?.status === 'unknown') return '需人工核对';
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
