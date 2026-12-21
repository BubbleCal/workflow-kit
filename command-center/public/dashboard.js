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
