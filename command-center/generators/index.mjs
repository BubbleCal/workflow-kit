import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {validateAndSanitizeDashboard} from '../dashboard-schema.mjs';

const readJsonSafe = p => {
  if (!p || !existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
};

function openReadOnlyDb(dbPath, fn) {
  if (!dbPath || !existsSync(dbPath)) return null;
  try {
    if (statSync(dbPath).size === 0) return null;
  } catch { return null; }
  const db = new DatabaseSync(dbPath, {readOnly: true, timeout: 3000});
  try {
    return fn(db);
  } finally {
    try { db.close(); } catch {}
  }
}

function matchesExcludedId(text, excludeSet) {
  if (!excludeSet || excludeSet.size === 0) return false;
  const s = String(text ?? '').toUpperCase();
  for (const id of excludeSet) {
    if (id && s.includes(id)) return true;
  }
  return false;
}

// 1. Engineering Tracker Dashboard (reads local Linear issue export; supports private dashboard-config.json exclusions)
export function generateLanceDbDashboard({instanceRoot, projectId = 'lancedb', excludeIds = [], ownerMatch = null}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const dashCfgPath = join(instanceRoot, 'dashboard-config.json');
  let dashCfg = {};
  let rawDashCfg = null;
  try {
    rawDashCfg = readFileSync(dashCfgPath, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (rawDashCfg !== null) {
    // Fail closed if private exclusion config exists but is unreadable or malformed!
    const parsed = JSON.parse(rawDashCfg);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid dashboard-config.json: expected JSON object');
    }
    if (parsed.exclude_ids !== undefined) {
      if (!Array.isArray(parsed.exclude_ids) || parsed.exclude_ids.some(x => typeof x !== 'string' || !x.trim())) {
        throw new Error('Invalid dashboard-config.json: exclude_ids must be an array of nonempty strings');
      }
    }
    if (parsed.customer_keywords !== undefined) {
      if (!Array.isArray(parsed.customer_keywords) || parsed.customer_keywords.some(x => typeof x !== 'string' || !x.trim())) {
        throw new Error('Invalid dashboard-config.json: customer_keywords must be an array of nonempty strings');
      }
    }
    if (parsed.owner_match !== undefined && parsed.owner_match !== null && (typeof parsed.owner_match !== 'string' || !parsed.owner_match.trim())) {
      throw new Error('Invalid dashboard-config.json: owner_match must be a nonempty string');
    }
    dashCfg = parsed;
  }
  const linearRaw = readJsonSafe(join(instanceRoot, 'exports', 'linear', 'issues.json'));
  const rawIssues = Array.isArray(linearRaw) ? linearRaw : (Array.isArray(linearRaw?.issues) ? linearRaw.issues : []);
  if (!Array.isArray(excludeIds) || excludeIds.some(x => typeof x !== 'string' || !x.trim())) {
    throw new Error('Invalid excludeIds: must be an array of nonempty strings');
  }
  const excludeSet = new Set([
    ...excludeIds,
    ...(Array.isArray(dashCfg.exclude_ids) ? dashCfg.exclude_ids : [])
  ].map(x => x.trim().toUpperCase()));
  const ownerRegex = ownerMatch || dashCfg.owner_match
    ? new RegExp(String(ownerMatch ?? dashCfg.owner_match).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    : null;
  const customerKeywords = Array.isArray(dashCfg.customer_keywords)
    ? dashCfg.customer_keywords.map(k => String(k ?? '').trim().toLowerCase()).filter(Boolean)
    : [];

  const categorize = item => {
    const customers = Array.isArray(item.customers) ? item.customers : [];
    const labels = (Array.isArray(item.labels) ? item.labels : []).map(l => String(typeof l === 'string' ? l : l?.name ?? '')).join(' ');
    const projs = Array.isArray(item.projects) ? item.projects.join(' ') : String(item.project ?? '');
    const blob = `${item.identifier ?? item.id ?? ''} ${item.title ?? ''} ${projs} ${labels}`.toLowerCase();
    if (customers.length > 0 || blob.includes('customer') || customerKeywords.some(kw => blob.includes(kw))) return '客户交付';
    if (/oom|memory|cgroup|rss|spill/.test(blob)) return 'OOM Zero';
    if (/srid|stable.?row|lineage|fri/.test(blob)) return 'SRID GA';
    if (/function|udf|pipeline|refresh/.test(blob)) return 'Functions';
    if (/vector|ivf|hnsw|fts|btree|snvs|pq|rq|search|index/.test(blob)) return '向量与检索';
    if (/wal|rte|memwal|manifest|compaction/.test(blob)) return 'RTE / WAL';
    return '其他工程';
  };

  const activeStates = new Set(['in progress', 'in review', 'started', 'todo', 'triage', 'backlog']);
  const rows = [];
  const catCounts = new Map();

  for (const iss of rawIssues) {
    if (!iss || typeof iss !== 'object') continue;
    const id = String(iss.identifier ?? iss.id ?? '').trim();
    const title = String(iss.title ?? '').trim();
    if (!id || matchesExcludedId(id, excludeSet) || matchesExcludedId(title, excludeSet)) continue;
    const st = String(iss.status ?? iss.state?.name ?? iss.state ?? '').trim();
    const stLower = st.toLowerCase();
    if (!activeStates.has(stLower)) continue;
    const cat = categorize(iss);
    const customers = Array.isArray(iss.customers) ? iss.customers.map(c => (typeof c === 'string' ? c : c?.name ?? '')).filter(Boolean) : [];
    const assignee = typeof iss.assignee === 'string' ? iss.assignee : (iss.assignee?.name ?? '');
    const prs = Array.isArray(iss.prs) ? iss.prs : [];
    // Focus on active In Progress/In Review items, configured owner items, or active customer issues.
    const isRelevant = stLower === 'in progress' || stLower === 'in review' ||
      (ownerRegex ? ownerRegex.test(assignee) : false) ||
      (customers.length > 0 && stLower !== 'backlog');
    if (!isRelevant) continue;
    catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1);
    const linearUrl = iss.url || (/^[A-Z]+-\d+$/.test(id) ? `https://linear.app/lancedb/issue/${id}` : null);
    rows.push({
      id,
      category: cat,
      ticket: id,
      title: title.slice(0, 140),
      state: st,
      owner: assignee || '未分配',
      customer: customers.join(', ') || '-',
      tone: stLower === 'in progress' ? 'accent' : (stLower === 'in review' ? 'info' : 'neutral'),
      details: `工单: ${id}\n状态: ${st}\n分类: ${cat}\n客户: ${customers.join(', ') || '无'}\n负责人: ${assignee || '未分配'}\n关联 PR: ${prs.join(', ') || '无'}`,
      links: linearUrl ? [{label: `Linear ${id}`, url: linearUrl}] : []
    });
  }

  // Sort customer delivery & In Progress first, cap to 160 rows.
  rows.sort((a, b) => {
    const prio = c => (c === '客户交付' ? 0 : c === 'OOM Zero' ? 1 : c === 'Functions' ? 2 : c === 'SRID GA' ? 3 : 4);
    if (prio(a.category) !== prio(b.category)) return prio(a.category) - prio(b.category);
    return a.ticket.localeCompare(b.ticket);
  });

  const openDecisions = Array.isArray(inbox.open_decisions) ? inbox.open_decisions : [];
  const customerCount = catCounts.get('客户交付') ?? 0;
  const chartItems = [...catCounts.entries()].sort((a, b) => b[1] - a[1]).map(([label, value]) => ({label, value}));

  const raw = {
    schema_version: 1,
    project_id: projectId,
    project_name: 'LanceDB',
    updated_at: new Date().toISOString(),
    summary: `待决 ${openDecisions.length} 项 · 活跃工单视图 ${rows.length} 条（独立数据源，已自动过滤保密工单）`,
    views: [{
      id: 'progress',
      title: '分类进度总览',
      blocks: [
        {
          type: 'kpi_strip',
          items: [
            {label: '待决卡片', value: String(openDecisions.length), tone: openDecisions.length > 0 ? 'warning' : 'success'},
            {label: '客户交付活跃', value: String(customerCount), tone: 'accent'},
            {label: '总活跃追踪项', value: String(rows.length), tone: 'info'},
            {label: '覆盖分类', value: String(catCounts.size), tone: 'neutral'}
          ]
        },
        ...(chartItems.length > 0 ? [{
          type: 'chart_panel',
          chart: {type: 'bar', title: '各分类活跃工单分布', items: chartItems}
        }] : []),
        {
          type: 'grouped_table',
          title: '分类进度明细（点击行查看详情与 Linear 链接）',
          group_by: 'category',
          searchable: true,
          columns: [
            {key: 'ticket', label: '工单'},
            {key: 'title', label: '标题'},
            {key: 'state', label: '状态'},
            {key: 'customer', label: '客户'},
            {key: 'owner', label: '负责人'}
          ],
          rows: rows.slice(0, 160)
        }
      ]
    }]
  };
  return validateAndSanitizeDashboard(raw).dashboard;
}

// 2. OSS Contributions Dashboard (3-repo filterable 4-column Kanban: opendal / arrow-rs / datafusion)
export function generateOssDashboard({instanceRoot, projectId = 'oss'}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const openDecisions = Array.isArray(inbox.open_decisions) ? inbox.open_decisions : [];
  const shippedList = [
    ...(Array.isArray(inbox.recent_forwarded) ? inbox.recent_forwarded : []),
    ...(Array.isArray(inbox.recent_settled) ? inbox.recent_settled : [])
  ];

  const detectRepo = text => {
    const s = String(text ?? '').toLowerCase();
    if (s.includes('opendal')) return 'opendal';
    if (s.includes('arrow')) return 'arrow-rs';
    if (s.includes('datafusion')) return 'datafusion';
    return 'other';
  };

  const cols = {candidate: [], in_progress: [], ready_pr: [], shipped: []};
  const seenKeys = new Set();

  for (const card of openDecisions) {
    if (!card || typeof card !== 'object') continue;
    const ek = String(card.event_key ?? '');
    if (!ek || seenKeys.has(ek)) continue;
    seenKeys.add(ek);
    const repo = detectRepo(`${card.task_id ?? ''} ${card.title ?? ''} ${ek}`);
    const isCandidate = /audit|discovery|candidate|挖掘|选题/i.test(`${card.title ?? ''} ${card.badge ?? ''} ${ek}`);
    const targetCol = isCandidate ? 'candidate' : 'ready_pr';
    cols[targetCol].push({
      id: ek,
      title: String(card.title ?? ek).slice(0, 140),
      subtitle: String(card.tldr ?? card.summary ?? '').slice(0, 200),
      badge: repo,
      tone: targetCol === 'ready_pr' ? 'warning' : 'info',
      meta: String(card.meta ?? card.task_id ?? ''),
      tags: {repo},
      details: String(card.tldr ?? card.summary ?? ''),
      links: Array.isArray(card.links) ? card.links : []
    });
  }

  // Reports directory represents active or recently built local patches.
  const reportsDir = join(instanceRoot, 'reports');
  if (existsSync(reportsDir)) {
    for (const entry of readdirSync(reportsDir)) {
      if (seenKeys.has(entry)) continue;
      const repo = detectRepo(entry);
      const alreadyReady = [...cols.ready_pr, ...cols.candidate].some(it => it.id.toLowerCase().includes(entry.toLowerCase()));
      if (alreadyReady) continue;
      cols.in_progress.push({
        id: `report:${entry}`,
        title: entry,
        subtitle: '本地实验/补丁报告已产出，进行中或等待推进',
        badge: repo,
        tone: 'accent',
        tags: {repo},
        details: `本地报告目录: ${entry}`,
        links: []
      });
    }
  }

  for (const item of shippedList.slice(-30).reverse()) {
    if (!item || typeof item !== 'object') continue;
    const ek = String(item.event_key ?? item.task_id ?? '');
    if (!ek || seenKeys.has(`ship:${ek}`)) continue;
    seenKeys.add(`ship:${ek}`);
    const repo = detectRepo(`${item.task_id ?? ''} ${item.title ?? ''} ${ek}`);
    cols.shipped.push({
      id: `ship:${ek}`,
      title: String(item.title ?? ek).slice(0, 140),
      subtitle: String(item.user_reply ?? item.resolution ?? '已决策转发/结案').slice(0, 160),
      badge: repo,
      tone: 'success',
      tags: {repo},
      details: `event_key: ${ek}\n状态: ${item.resolution ?? item.user_reply ?? '已处理'}`,
      links: Array.isArray(item.links) ? item.links : []
    });
  }

  const raw = {
    schema_version: 1,
    project_id: projectId,
    project_name: 'OSS Contributions',
    updated_at: new Date().toISOString(),
    summary: `三仓贡献看板：可做 ${cols.candidate.length} · 进行中 ${cols.in_progress.length} · 待提 PR ${cols.ready_pr.length} · 已处理 ${cols.shipped.length}`,
    views: [{
      id: 'oss-kanban',
      title: '三仓贡献看板',
      blocks: [
        {
          type: 'kpi_strip',
          items: [
            {label: '可做候选', value: String(cols.candidate.length), tone: 'info'},
            {label: '进行中', value: String(cols.in_progress.length), tone: 'accent'},
            {label: '待审批提 PR', value: String(cols.ready_pr.length), tone: 'warning'},
            {label: '已转发 / 已做', value: String(cols.shipped.length), tone: 'success'}
          ]
        },
        {
          type: 'kanban',
          title: '按仓库筛选（OpenDAL · Arrow-RS · DataFusion）',
          filters: [{key: 'repo', label: '仓库', values: ['opendal', 'arrow-rs', 'datafusion']}],
          columns: [
            {id: 'candidate', title: '可做候选', tone: 'info', items: cols.candidate},
            {id: 'in_progress', title: '进行中', tone: 'accent', items: cols.in_progress},
            {id: 'ready_pr', title: '待审批提 PR', tone: 'warning', items: cols.ready_pr},
            {id: 'shipped', title: '已处理 / 已提交', tone: 'success', items: cols.shipped}
          ]
        }
      ]
    }]
  };
  return validateAndSanitizeDashboard(raw).dashboard;
}

// 3. Polymarket Dashboard (Stage Kanban + Experiment Table from read-only SQLite & candidate files)
export function generatePolymarketDashboard({instanceRoot, projectId = 'polymarket'}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const monitorState = readJsonSafe(join(instanceRoot, 'operations', 'gameday-monitor-state.json'));

  const tasks = openReadOnlyDb(join(instanceRoot, 't3-workflow.sqlite'), db => {
    try {
      const colsInfo = db.prepare('PRAGMA table_info(tasks)').all();
      const colNames = new Set(colsInfo.map(c => c.name));
      const statusCol = colNames.has('state') ? 'state' : (colNames.has('status') ? 'status' : "''");
      const timeCol = colNames.has('updated_at') ? 'updated_at' : (colNames.has('created_at') ? 'created_at' : 'NULL');
      const dataCol = colNames.has('data') ? 'data' : (colNames.has('payload') ? 'payload' : "'{}'");
      const keyCol = colNames.has('canonical_key') ? 'canonical_key' : (colNames.has('title') ? 'title' : 'task_id');
      return db.prepare(
        `SELECT task_id, ${keyCol} AS canonical_key, ${statusCol} AS status, ${dataCol} AS data, ${timeCol} AS updated_at FROM tasks ORDER BY ${timeCol} DESC LIMIT 80`
      ).all();
    } catch { return []; }
  }) ?? [];

  const cols = {stage0: [], stage1: [], stage2: [], live: [], done: []};
  const tableRows = [];

  for (const row of tasks) {
    let data = {};
    try { data = JSON.parse(row.data ?? '{}'); } catch {}
    const title = String(data.objective ?? data.title ?? row.canonical_key ?? row.task_id).slice(0, 140);
    const status = String(row.status ?? '').toLowerCase();
    const blob = `${title} ${row.canonical_key ?? ''} ${status}`.toLowerCase();
    let stageKey = 'stage1';
    let stageLabel = 'Stage-1 离线探索';
    if (['completed', 'done', 'cancelled', 'settled', 'rejected'].includes(status)) {
      stageKey = 'done'; stageLabel = '已完成 / 已淘汰';
    } else if (/实盘|live|production/.test(blob)) {
      stageKey = 'live'; stageLabel = '实盘验证';
    } else if (/stage-?2|paper|纸盘|forward/.test(blob)) {
      stageKey = 'stage2'; stageLabel = 'Stage-2 隔离纸盘';
    } else if (/stage-?0|candidate|候选|快筛/.test(blob)) {
      stageKey = 'stage0'; stageLabel = 'Stage-0 候选';
    }

    const item = {
      id: String(row.task_id),
      title,
      subtitle: `状态: ${row.status ?? '-'} · 更新: ${row.updated_at ? new Date(Number(row.updated_at)).toISOString().slice(0, 16) : '-'}`,
      badge: String(row.task_id),
      tone: stageKey === 'live' ? 'success' : (stageKey === 'stage2' ? 'accent' : 'info'),
      details: `Task: ${row.task_id}\nKey: ${row.canonical_key ?? '-'}\nStatus: ${row.status ?? '-'}\nObjective: ${title}`,
      links: []
    };
    cols[stageKey].push(item);
    tableRows.push({
      id: String(row.task_id),
      stage: stageLabel,
      task_id: String(row.task_id),
      title,
      status: String(row.status ?? '-'),
      details: item.details,
      links: []
    });
  }

  // Also include Stage-0 candidates directory.
  const candDir = join(instanceRoot, 'operations', 'research-followup', 'candidates');
  if (existsSync(candDir)) {
    for (const f of readdirSync(candDir).filter(x => x.endsWith('.json')).slice(0, 30)) {
      const c = readJsonSafe(join(candDir, f));
      if (!c) continue;
      cols.stage0.push({
        id: `cand:${f}`,
        title: String(c.title ?? c.hypothesis ?? f).slice(0, 140),
        subtitle: String(c.summary ?? c.status ?? '研究候选').slice(0, 180),
        badge: 'Candidate',
        tone: 'neutral',
        details: String(c.summary ?? c.rationale ?? f),
        links: []
      });
    }
  }

  const raw = {
    schema_version: 1,
    project_id: projectId,
    project_name: 'Polymarket',
    updated_at: new Date().toISOString(),
    summary: `实验追踪：Stage-0 ${cols.stage0.length} · Stage-1 ${cols.stage1.length} · Stage-2 纸盘 ${cols.stage2.length} · 实盘 ${cols.live.length}`,
    views: [
      {
        id: 'poly-stages',
        title: '实验阶段看板',
        blocks: [
          {
            type: 'kpi_strip',
            items: [
              {label: '待决卡片', value: String((inbox.open_decisions?.length ?? 0) + (inbox.pending_completions?.length ?? 0)), tone: 'warning'},
              {label: 'Stage-2 纸盘', value: String(cols.stage2.length), tone: 'accent'},
              {label: '实盘验证', value: String(cols.live.length), tone: 'success'},
              {label: '赛中值守', value: monitorState ? String(monitorState.status ?? '正常') : '未知', tone: 'info'}
            ]
          },
          {
            type: 'kanban',
            title: '各策略实验阶段',
            columns: [
              {id: 'stage0', title: 'Stage-0 候选', tone: 'neutral', items: cols.stage0},
              {id: 'stage1', title: 'Stage-1 离线探索', tone: 'info', items: cols.stage1},
              {id: 'stage2', title: 'Stage-2 隔离纸盘', tone: 'accent', items: cols.stage2},
              {id: 'live', title: '实盘验证', tone: 'success', items: cols.live},
              {id: 'done', title: '已完成 / 淘汰', tone: 'neutral', items: cols.done.slice(0, 20)}
            ]
          }
        ]
      },
      {
        id: 'poly-table',
        title: '实验明细表',
        blocks: [{
          type: 'grouped_table',
          title: '全部实验记录',
          group_by: 'stage',
          searchable: true,
          columns: [
            {key: 'task_id', label: '任务'},
            {key: 'title', label: '目标 / 策略'},
            {key: 'status', label: '状态'}
          ],
          rows: tableRows
        }]
      }
    ]
  };
  return validateAndSanitizeDashboard(raw).dashboard;
}

// 4. Invest Dashboard (Allowlisted Portfolio + Opportunities Backlog)
export function generateInvestDashboard({projectRoot, instanceRoot, projectId = 'invest'}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const portfolio = readJsonSafe(join(projectRoot, 'workspace', 'portfolio.json')) ?? {};
  const backlog = readJsonSafe(join(projectRoot, 'workspace', 'opportunities', 'backlog.json')) ?? {};
  const positions = Array.isArray(portfolio.positions) ? portfolio.positions : [];
  const opps = Array.isArray(backlog.opportunities) ? backlog.opportunities : [];

  const posRows = positions.slice(0, 120).map((pos, idx) => ({
    id: `pos-${idx}`,
    asset_type: String(pos.asset_type ?? '其他'),
    symbol: String(pos.symbol ?? '-'),
    name: String(pos.name ?? '-'),
    quantity: String(pos.quantity ?? '-'),
    avg_cost: pos.avg_cost != null ? `${pos.avg_cost} ${pos.cost_currency ?? pos.currency ?? ''}`.trim() : '-',
    notes: String(pos.notes ?? '').slice(0, 120),
    details: `标的: ${pos.symbol ?? '-'} (${pos.name ?? '-'})\n类别: ${pos.asset_type ?? '-'}\n数量: ${pos.quantity ?? '-'}\n成本: ${pos.avg_cost ?? '-'}\n备注: ${pos.notes ?? ''}`,
    links: []
  }));

  const oppCols = {active: [], watch: [], closed: []};
  for (const o of opps.slice(0, 80)) {
    if (!o || typeof o !== 'object') continue;
    const st = String(o.status ?? 'watch').toLowerCase();
    const bucket = /active|open|buy|action|ready|in_progress/.test(st) ? 'active' : (/closed|done|dismiss|rejected/.test(st) ? 'closed' : 'watch');
    oppCols[bucket].push({
      id: String(o.id ?? o.symbol ?? o.title ?? Math.random()),
      title: String(o.title ?? o.symbol ?? '机会').slice(0, 140),
      subtitle: String(o.thesis ?? o.summary ?? o.catalyst ?? '').slice(0, 200),
      badge: String(o.symbol ?? o.status ?? ''),
      tone: bucket === 'active' ? 'accent' : (bucket === 'closed' ? 'neutral' : 'info'),
      details: String(o.thesis ?? o.summary ?? o.notes ?? ''),
      links: []
    });
  }

  const raw = {
    schema_version: 1,
    project_id: projectId,
    project_name: 'Invest',
    updated_at: new Date().toISOString(),
    summary: `持仓 ${positions.length} 项 · 跟踪机会 ${opps.length} 项 · 待决 ${(inbox.open_decisions?.length ?? 0)} 项`,
    views: [
      {
        id: 'invest-opps',
        title: '机会与持仓',
        blocks: [
          {
            type: 'kpi_strip',
            items: [
              {label: '待决卡片', value: String(inbox.open_decisions?.length ?? 0), tone: 'warning'},
              {label: '持仓标的', value: String(positions.length), tone: 'accent'},
              {label: '活跃机会', value: String(oppCols.active.length), tone: 'success'},
              {label: '观察池', value: String(oppCols.watch.length), tone: 'info'}
            ]
          },
          {
            type: 'kanban',
            title: '机会 Backlog',
            columns: [
              {id: 'active', title: '重点跟踪 / 可行动', tone: 'accent', items: oppCols.active},
              {id: 'watch', title: '观察池', tone: 'info', items: oppCols.watch},
              {id: 'closed', title: '已关闭 / 归档', tone: 'neutral', items: oppCols.closed.slice(0, 20)}
            ]
          },
          {
            type: 'grouped_table',
            title: '当前持仓（字段白名单视图）',
            group_by: 'asset_type',
            searchable: true,
            columns: [
              {key: 'symbol', label: '代码'},
              {key: 'name', label: '名称'},
              {key: 'quantity', label: '数量'},
              {key: 'avg_cost', label: '均价'},
              {key: 'notes', label: '备注'}
            ],
            rows: posRows
          }
        ]
      }
    ]
  };
  return validateAndSanitizeDashboard(raw).dashboard;
}

// 5. Personal Apps Dashboard (Parsed from APPS.md)
export function generatePersonalAppsDashboard({projectRoot, instanceRoot, projectId = 'personal-apps'}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const appsMdPath = join(projectRoot, 'APPS.md');
  const rows = [];
  if (existsSync(appsMdPath)) {
    const md = readFileSync(appsMdPath, 'utf8');
    const sections = md.split(/^##\s+/m).slice(1);
    for (const sec of sections) {
      const lines = sec.split('\n');
      const name = lines[0].trim();
      const body = lines.slice(1).join('\n').trim();
      const summaryLine = lines.slice(1).find(l => l.trim().length > 0)?.replace(/^[-*]\s*/, '').trim() ?? '';
      rows.push({
        id: name,
        category: '受管应用',
        app: name,
        summary: summaryLine.slice(0, 140),
        details: body.slice(0, 2000),
        links: []
      });
    }
  }
  const raw = {
    schema_version: 1,
    project_id: projectId,
    project_name: 'Personal Apps',
    updated_at: new Date().toISOString(),
    summary: `受管个人应用 ${rows.length} 个 · 待决 ${inbox.open_decisions?.length ?? 0} 项`,
    views: [{
      id: 'apps-list',
      title: '应用维护一览',
      blocks: [
        {
          type: 'kpi_strip',
          items: [
            {label: '受管应用', value: String(rows.length), tone: 'accent'},
            {label: '待决卡片', value: String(inbox.open_decisions?.length ?? 0), tone: 'warning'}
          ]
        },
        {
          type: 'grouped_table',
          title: 'APPS.md 应用清单',
          group_by: 'category',
          searchable: true,
          columns: [
            {key: 'app', label: '应用'},
            {key: 'summary', label: '用途与维护说明'}
          ],
          rows
        }
      ]
    }]
  };
  return validateAndSanitizeDashboard(raw).dashboard;
}

// 6. House Dashboard (collector-state.json + short-lived read-only house.db)
export function generateHouseDashboard({projectRoot, instanceRoot, projectId = 'house'}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const collector = readJsonSafe(join(projectRoot, 'data', 'collector-state.json')) ?? {};

  const dbData = openReadOnlyDb(join(projectRoot, 'data', 'house.db'), db => {
    const countOf = tbl => {
      try { return db.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get()?.c ?? 0; } catch { return 0; }
    };
    const totalListings = countOf('listings');
    const totalFavorites = countOf('favorites');
    let listings = [];
    try {
      const colsInfo = db.prepare('PRAGMA table_info(listings)').all().map(c => c.name);
      const want = ['id', 'title', 'community', 'district', 'price', 'area', 'layout', 'source', 'url', 'updated_at', 'created_at']
        .filter(c => colsInfo.includes(c));
      if (want.length > 0) {
        const orderCol = colsInfo.includes('updated_at') ? 'updated_at' : (colsInfo.includes('created_at') ? 'created_at' : want[0]);
        listings = db.prepare(`SELECT ${want.join(', ')} FROM listings ORDER BY ${orderCol} DESC LIMIT 60`).all();
      }
    } catch {}
    return {totalListings, totalFavorites, listings};
  }) ?? {totalListings: 0, totalFavorites: 0, listings: []};

  const rows = dbData.listings.map((r, i) => ({
    id: String(r.id ?? i),
    district: String(r.district ?? r.source ?? '房源'),
    title: String(r.title ?? r.community ?? `房源 #${i + 1}`).slice(0, 120),
    price: r.price != null ? String(r.price) : '-',
    area: r.area != null ? String(r.area) : '-',
    layout: String(r.layout ?? '-'),
    details: Object.entries(r).filter(([k]) => k !== 'url').map(([k, v]) => `${k}: ${v}`).join('\n'),
    links: r.url ? [{label: '房源链接', url: String(r.url)}] : []
  }));

  const raw = {
    schema_version: 1,
    project_id: projectId,
    project_name: 'House',
    updated_at: new Date().toISOString(),
    summary: `房源库 ${dbData.totalListings} 套 · 收藏 ${dbData.totalFavorites} 套 · 采集状态: ${collector.status ?? '未知'}`,
    views: [{
      id: 'house-overview',
      title: '房源与采集状态',
      blocks: [
        {
          type: 'kpi_strip',
          items: [
            {label: '总房源', value: String(dbData.totalListings), tone: 'accent'},
            {label: '已收藏', value: String(dbData.totalFavorites), tone: 'success'},
            {label: '采集状态', value: String(collector.status ?? '未知'), tone: 'info'},
            {label: '待决卡片', value: String(inbox.open_decisions?.length ?? 0), tone: 'warning'}
          ]
        },
        {
          type: 'grouped_table',
          title: '最新房源（前 60 条）',
          group_by: 'district',
          searchable: true,
          columns: [
            {key: 'title', label: '标题 / 小区'},
            {key: 'price', label: '价格'},
            {key: 'area', label: '面积'},
            {key: 'layout', label: '户型'}
          ],
          rows
        }
      ]
    }]
  };
  return validateAndSanitizeDashboard(raw).dashboard;
}
