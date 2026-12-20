import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {validateAndSanitizeDashboard} from '../dashboard-schema.mjs';

const readJsonSafe = p => {
  if (!p || !existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
};

const readTextSafe = (p, maxBytes = 64 * 1024) => {
  if (!p || !existsSync(p)) return '';
  try { return readFileSync(p, 'utf8').slice(0, maxBytes); } catch { return ''; }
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

function fmtIsoDate(raw) {
  if (!raw) return '-';
  if (typeof raw === 'number') {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? '-' : d.toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  if (!s) return '-';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s.slice(0, 10) : d.toISOString().slice(0, 10);
}

function fmtIsoDateTime(raw) {
  if (!raw) return '-';
  const d = new Date(typeof raw === 'number' ? raw : String(raw));
  if (Number.isNaN(d.getTime())) return String(raw).slice(0, 16);
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

function cleanTextLine(s, max = 180) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function fitDashboardWithinBudget(buildRaw) {
  const scales = [1, 0.75, 0.55, 0.38, 0.25, 0.15, 0.08, 0.03, 0];
  for (const scale of scales) {
    const res = validateAndSanitizeDashboard(buildRaw(scale));
    if (res.ok && res.dashboard) return res.dashboard;
  }
  return validateAndSanitizeDashboard(buildRaw(0)).dashboard;
}

const sliceByScale = (arr, scale, max = arr.length) => {
  const cap = Math.min(arr.length, max);
  if (scale >= 1) return arr.slice(0, cap);
  if (scale <= 0) return [];
  return arr.slice(0, Math.max(1, Math.floor(cap * scale)));
};

function atomicWriteJson(filePath, obj) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', {mode: 0o600});
  renameSync(tmp, filePath);
}

// ============================================================================
// 1. Engineering Tracker Dashboard (LanceDB / Linear)
//    - Defaults to Owner-focused active view ("仅看我负责 + 活跃推进")
//    - Interactive multi-axis filtering by Owner / Lifecycle / Project / Customer
//    - Dedicated Project Rollup and Customer Rollup views
//    - Fail-closed private dashboard-config.json exclusions
// ============================================================================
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
    if (parsed.pr_repo_urls !== undefined) {
      if (!parsed.pr_repo_urls || typeof parsed.pr_repo_urls !== 'object' || Array.isArray(parsed.pr_repo_urls)) {
        throw new Error('Invalid dashboard-config.json: pr_repo_urls must be a JSON object');
      }
      for (const [k, v] of Object.entries(parsed.pr_repo_urls)) {
        if (!k.trim() || typeof v !== 'string' || !v.startsWith('https://')) {
          throw new Error('Invalid dashboard-config.json: pr_repo_urls values must be https:// URL prefixes');
        }
      }
    }
    if (parsed.linear_issue_base_url !== undefined) {
      if (typeof parsed.linear_issue_base_url !== 'string' || !parsed.linear_issue_base_url.startsWith('https://')) {
        throw new Error('Invalid dashboard-config.json: linear_issue_base_url must be an https:// URL prefix');
      }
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
  const prRepoUrls = dashCfg.pr_repo_urls && typeof dashCfg.pr_repo_urls === 'object' ? dashCfg.pr_repo_urls : {};
  const linearBaseUrl = dashCfg.linear_issue_base_url || 'https://linear.app/lancedb/issue/';

  const IN_PROGRESS_STATES = new Set(['in progress', 'in review', 'started']);
  const ACTIVE_NO_BACKLOG_STATES = new Set(['in progress', 'in review', 'started', 'blocked', 'todo', 'next', 'triage']);
  const BACKLOG_STATES = new Set(['backlog']);
  const DONE_STATES = new Set(['done', 'completed']);
  const TERMINAL_SKIP_STATES = new Set(['canceled', 'cancelled', 'duplicate']);

  const expandPrLinks = prs => {
    const out = [];
    for (const ref of prs.slice(0, 6)) {
      const m = String(ref ?? '').trim().match(/^([a-z0-9._-]+)#(\d+)$/i);
      if (!m) continue;
      const prefix = prRepoUrls[m[1].toLowerCase()] ?? prRepoUrls[m[1]];
      if (prefix) out.push({label: `PR ${m[1]}#${m[2]}`, url: `${prefix}${m[2]}`});
    }
    return out;
  };

  const stateRank = stLower => {
    if (stLower === 'in progress' || stLower === 'started') return 0;
    if (stLower === 'in review') return 1;
    if (stLower === 'blocked') return 2;
    if (stLower === 'next' || stLower === 'todo' || stLower === 'triage') return 3;
    if (stLower === 'backlog') return 4;
    if (stLower === 'done' || stLower === 'completed') return 5;
    return 6;
  };

  const stateTone = stLower => {
    if (stLower === 'in progress' || stLower === 'started') return 'accent';
    if (stLower === 'in review') return 'info';
    if (stLower === 'blocked') return 'danger';
    if (stLower === 'todo' || stLower === 'next' || stLower === 'triage') return 'warning';
    if (stLower === 'done' || stLower === 'completed') return 'success';
    return 'neutral';
  };

  const NO_PROJECT = '(无归属项目)';
  const NO_CUSTOMER = '(无关联客户)';
  const parsed = [];
  const projectStats = new Map();
  const customerStats = new Map();

  const ensureStat = (map, name) => {
    if (!map.has(name)) {
      map.set(name, {
        name,
        myInProgress: 0,
        myTodo: 0,
        myBacklog: 0,
        myDone: 0,
        teamActive: 0,
        teamBacklog: 0,
        customers: new Set(),
        projects: new Set(),
        latestUpdated: '',
        myActiveItems: [],
        myRecentDoneItems: [],
        teamActiveItems: []
      });
    }
    return map.get(name);
  };

  const nowMs = Date.now();
  const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;

  const issueMatchesExcluded = iss => {
    if (excludeSet.size === 0) return false;
    try {
      return matchesExcludedId(JSON.stringify(iss), excludeSet);
    } catch {
      return true;
    }
  };

  for (const iss of rawIssues) {
    if (!iss || typeof iss !== 'object') continue;
    const id = String(iss.identifier ?? iss.id ?? '').trim();
    const title = String(iss.title ?? '').trim();
    if (!id || issueMatchesExcluded(iss)) {
      continue;
    }

    const st = String(iss.status ?? iss.state?.name ?? iss.state ?? '').trim() || 'Unknown';
    const stLower = st.toLowerCase();
    if (TERMINAL_SKIP_STATES.has(stLower)) continue;

    const rawProjs = Array.isArray(iss.projects)
      ? iss.projects
      : (iss.project ? [iss.project] : []);
    const projects = [...new Set(rawProjs
      .map(p => cleanTextLine(typeof p === 'string' ? p : p?.name, 80))
      .filter(Boolean))];
    const rawCusts = Array.isArray(iss.customers) ? iss.customers : [];
    const customers = [...new Set(rawCusts
      .map(c => cleanTextLine(typeof c === 'string' ? c : c?.name, 80))
      .filter(Boolean))];
    const assignee = cleanTextLine(typeof iss.assignee === 'string' ? iss.assignee : (iss.assignee?.name ?? ''), 80);
    const prs = (Array.isArray(iss.prs) ? iss.prs : [])
      .map(p => cleanTextLine(p, 60))
      .filter(p => p && !matchesExcludedId(p, excludeSet));
    const updatedAt = String(iss.updatedAt ?? iss.updated_at ?? '').trim();
    const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
    const isMine = ownerRegex ? ownerRegex.test(assignee) : false;
    const isInProgress = IN_PROGRESS_STATES.has(stLower);
    const isActiveNoBacklog = ACTIVE_NO_BACKLOG_STATES.has(stLower);
    const isBacklog = BACKLOG_STATES.has(stLower);
    const isDone = DONE_STATES.has(stLower);
    const isRecentDone = isDone && (!Number.isFinite(updatedMs) || (nowMs - updatedMs) <= SIXTY_DAYS_MS);
    const linearUrl = iss.url || (/^[A-Z]+-\d+$/.test(id) ? `${linearBaseUrl}${id}` : null);
    const links = [
      ...(linearUrl ? [{label: `Linear ${id}`, url: linearUrl}] : []),
      ...expandPrLinks(prs)
    ];

    const rec = {
      id, title, st, stLower, projects, customers, assignee, prs, updatedAt, updatedMs,
      isMine, isInProgress, isActiveNoBacklog, isBacklog, isDone, isRecentDone, linearUrl, links
    };
    parsed.push(rec);

    // Update Project Rollup stats
    for (const projName of (projects.length > 0 ? projects : [NO_PROJECT])) {
      const s = ensureStat(projectStats, projName);
      if (updatedAt && updatedAt > s.latestUpdated) s.latestUpdated = updatedAt;
      for (const c of customers) s.customers.add(c);
      if (isActiveNoBacklog) {
        s.teamActive++;
        if (isMine) {
          if (isInProgress) s.myInProgress++;
          else s.myTodo++;
          s.myActiveItems.push(rec);
        } else {
          s.teamActiveItems.push(rec);
        }
      } else if (isBacklog) {
        s.teamBacklog++;
        if (isMine) s.myBacklog++;
      } else if (isDone && isMine) {
        s.myDone++;
        s.myRecentDoneItems.push(rec);
      }
    }

    // Update Customer Rollup stats
    for (const custName of customers) {
      const s = ensureStat(customerStats, custName);
      if (updatedAt && updatedAt > s.latestUpdated) s.latestUpdated = updatedAt;
      for (const p of projects) s.projects.add(p);
      if (isActiveNoBacklog) {
        s.teamActive++;
        if (isMine) {
          if (isInProgress) s.myInProgress++;
          else s.myTodo++;
          s.myActiveItems.push(rec);
        } else {
          s.teamActiveItems.push(rec);
        }
      } else if (isBacklog) {
        s.teamBacklog++;
        if (isMine) s.myBacklog++;
      } else if (isDone && isMine) {
        s.myDone++;
        s.myRecentDoneItems.push(rec);
      }
    }
  }

  // KPI metrics (focused on configured owner when owner_match is set, otherwise active team)
  const myActive = parsed.filter(r => r.isMine && r.isActiveNoBacklog);
  const myInProg = myActive.filter(r => r.stLower === 'in progress' || r.stLower === 'started');
  const myInReview = myActive.filter(r => r.stLower === 'in review');
  const myTodoBlocked = myActive.filter(r => !r.isInProgress);
  const myBacklog = parsed.filter(r => r.isMine && r.isBacklog);
  const myActiveProjects = new Set(myActive.flatMap(r => r.projects));
  const myActiveCustomerTickets = myActive.filter(r => r.customers.length > 0);
  const myActiveCustomers = new Set(myActiveCustomerTickets.flatMap(r => r.customers));

  // Build rows for View 1 (multi-axis filterable tickets table)
  // Include: ALL owner non-terminal + recent done tickets, PLUS all team active (non-backlog) tickets,
  // PLUS recent team customer tickets up to 500 cap so owner + project + customer drilldowns never lose data.
  const myProjectsSet = new Set(parsed.filter(r => r.isMine && !r.isDone).flatMap(r => r.projects));
  const candidates = parsed.filter(r => {
    if (r.isMine && (r.isActiveNoBacklog || r.isBacklog || r.isRecentDone)) return true;
    if (r.isActiveNoBacklog) return true;
    if (r.isBacklog && (r.projects.some(p => myProjectsSet.has(p)) || r.customers.length > 0)) return true;
    return false;
  });

  candidates.sort((a, b) => {
    if (a.isMine !== b.isMine) return a.isMine ? -1 : 1;
    const ra = stateRank(a.stLower), rb = stateRank(b.stLower);
    if (ra !== rb) return ra - rb;
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  });

  const selectedTickets = candidates.slice(0, 500);
  const ticketRows = selectedTickets.map(r => {
    const lifecycleTags = [];
    if (r.isInProgress) lifecycleTags.push('进行中 / Review', '活跃推进', '含 Backlog');
    else if (r.isActiveNoBacklog) lifecycleTags.push('活跃推进', '含 Backlog');
    else if (r.isBacklog) lifecycleTags.push('含 Backlog');
    else if (r.isRecentDone) lifecycleTags.push('近期已完成');

    const projTags = r.projects.length > 0 ? r.projects : [NO_PROJECT];
    const custTags = r.customers.length > 0 ? r.customers : [NO_CUSTOMER];
    const ownerScopeTags = r.isMine ? ['仅看我负责', '全部成员'] : ['全部成员'];
    const ownerDisplay = r.assignee ? r.assignee.replace(/@.*$/, '') : '未分配';

    return {
      id: r.id,
      group: projTags[0],
      tone: stateTone(r.stLower),
      tags: {
        owner_scope: ownerScopeTags,
        lifecycle: lifecycleTags,
        project: projTags,
        customer: custTags,
        state: r.st,
        owner: ownerDisplay
      },
      ticket: r.id,
      title: r.title.slice(0, 140),
      state: r.st,
      project: r.projects.join(', ') || '-',
      customer: r.customers.join(', ') || '-',
      prs: r.prs.slice(0, 3).join(', ') || '-',
      owner: ownerDisplay,
      updated: fmtIsoDate(r.updatedAt),
      details: [
        `工单: ${r.id}`,
        `标题: ${r.title}`,
        `状态: ${r.st}`,
        `负责人: ${r.assignee || '未分配'}`,
        `所属项目: ${r.projects.join(', ') || '无'}`,
        `关联客户: ${r.customers.join(', ') || '无'}`,
        `关联 PR: ${r.prs.join(', ') || '无'}`,
        `更新时间: ${fmtIsoDateTime(r.updatedAt)}`
      ].join('\n'),
      links: r.links
    };
  });

  // Sort dropdown values: items with owner active tickets first, then team active count
  const sortedProjectValues = [...projectStats.values()]
    .filter(s => s.myInProgress + s.myTodo + s.myBacklog + s.teamActive + s.myDone > 0)
    .sort((a, b) => {
      if (a.name === NO_PROJECT) return 1;
      if (b.name === NO_PROJECT) return -1;
      const myA = a.myInProgress * 3 + a.myTodo * 2 + a.myBacklog;
      const myB = b.myInProgress * 3 + b.myTodo * 2 + b.myBacklog;
      if (myA !== myB) return myB - myA;
      return b.teamActive - a.teamActive;
    })
    .map(s => s.name)
    .slice(0, 75);

  const sortedCustomerValues = [...customerStats.values()]
    .filter(s => s.myInProgress + s.myTodo + s.myBacklog + s.teamActive + s.myDone > 0)
    .sort((a, b) => {
      const myA = a.myInProgress * 3 + a.myTodo * 2 + a.myBacklog + a.myDone;
      const myB = b.myInProgress * 3 + b.myTodo * 2 + b.myBacklog + b.myDone;
      if (myA !== myB) return myB - myA;
      return b.teamActive - a.teamActive;
    })
    .map(s => s.name)
    .slice(0, 75);

  // Build View 2: Project Rollup rows
  const projectRollupRows = [...projectStats.values()]
    .filter(s => s.name !== NO_PROJECT && (s.myInProgress + s.myTodo + s.myBacklog + s.myDone + s.teamActive > 0))
    .sort((a, b) => {
      const myActiveA = a.myInProgress + a.myTodo;
      const myActiveB = b.myInProgress + b.myTodo;
      if (myActiveA !== myActiveB) return myActiveB - myActiveA;
      if (a.myBacklog !== b.myBacklog) return b.myBacklog - a.myBacklog;
      return b.teamActive - a.teamActive;
    })
    .slice(0, 120)
    .map(s => {
      const myActiveTotal = s.myInProgress + s.myTodo;
      const hasMine = myActiveTotal + s.myBacklog + s.myDone > 0;
      const groupLabel = myActiveTotal > 0 ? '我负责活跃推进中' : (s.myBacklog > 0 ? '我负责待排期 (Backlog)' : (s.myDone > 0 ? '我参与过（当前无活跃单）' : '团队其他活跃项目'));
      const myLines = s.myActiveItems.slice(0, 15).map(it =>
        `• [${it.st}] ${it.id} · ${it.title}${it.prs.length ? ` (PR: ${it.prs.join(', ')})` : ''}`
      );
      const teamLines = s.teamActiveItems.slice(0, 10).map(it =>
        `• [${it.st}] ${it.id} (${it.assignee ? it.assignee.replace(/@.*$/, '') : '未分配'}) · ${it.title}`
      );
      const links = [...s.myActiveItems, ...s.teamActiveItems]
        .filter(it => it.linearUrl)
        .slice(0, 8)
        .map(it => ({label: `${it.id} (${it.st})`, url: it.linearUrl}));
      return {
        id: `proj:${s.name}`,
        group: groupLabel,
        tone: s.myInProgress > 0 ? 'accent' : (myActiveTotal > 0 ? 'warning' : (s.myDone > 0 ? 'success' : 'neutral')),
        tags: {
          scope: hasMine ? ['仅看我参与的项目', '全部活跃项目'] : ['全部活跃项目']
        },
        project: s.name,
        my_in_progress: String(s.myInProgress),
        my_todo: `${s.myTodo}${s.myBacklog > 0 ? ` (+${s.myBacklog} BL)` : ''}`,
        my_done: String(s.myDone),
        team_active: String(s.teamActive),
        customers: [...s.customers].slice(0, 4).join(', ') || '-',
        updated: fmtIsoDate(s.latestUpdated),
        title: `项目进度 · ${s.name}`,
        details: [
          `项目: ${s.name}`,
          `我负责: 进行中/Review ${s.myInProgress} · 待办 ${s.myTodo} · Backlog ${s.myBacklog} · 已完成 ${s.myDone}`,
          `团队活跃总数: ${s.teamActive} · 关联客户: ${[...s.customers].join(', ') || '无'}`,
          '',
          myLines.length > 0 ? `--- 我负责的活跃工单 (${s.myActiveItems.length}) ---\n${myLines.join('\n')}` : '--- 当前无我负责的活跃工单 ---',
          teamLines.length > 0 ? `\n--- 团队其他活跃工单 (${s.teamActiveItems.length}) ---\n${teamLines.join('\n')}` : ''
        ].filter(Boolean).join('\n'),
        links
      };
    });

  // Build View 3: Customer Rollup rows
  const customerRollupRows = [...customerStats.values()]
    .filter(s => s.myInProgress + s.myTodo + s.myBacklog + s.myDone + s.teamActive > 0)
    .sort((a, b) => {
      const myActiveA = a.myInProgress + a.myTodo;
      const myActiveB = b.myInProgress + b.myTodo;
      if (myActiveA !== myActiveB) return myActiveB - myActiveA;
      if (a.myDone !== b.myDone) return b.myDone - a.myDone;
      return b.teamActive - a.teamActive;
    })
    .slice(0, 120)
    .map(s => {
      const myActiveTotal = s.myInProgress + s.myTodo;
      const hasMine = myActiveTotal + s.myBacklog + s.myDone > 0;
      const groupLabel = myActiveTotal > 0 ? '我有活跃工单的客户' : (s.myDone > 0 ? '我交付过的客户' : '团队活跃客户');
      const myLines = s.myActiveItems.slice(0, 12).map(it =>
        `• [${it.st}] ${it.id} · ${it.title}${it.prs.length ? ` (PR: ${it.prs.join(', ')})` : ''}`
      );
      const myDoneLines = s.myRecentDoneItems.slice(0, 6).map(it =>
        `• [Done] ${it.id} · ${it.title} (${fmtIsoDate(it.updatedAt)})`
      );
      const teamLines = s.teamActiveItems.slice(0, 10).map(it =>
        `• [${it.st}] ${it.id} (${it.assignee ? it.assignee.replace(/@.*$/, '') : '未分配'}) · ${it.title}`
      );
      const links = [...s.myActiveItems, ...s.teamActiveItems]
        .filter(it => it.linearUrl)
        .slice(0, 8)
        .map(it => ({label: `${it.id} (${it.st})`, url: it.linearUrl}));
      return {
        id: `cust:${s.name}`,
        group: groupLabel,
        tone: myActiveTotal > 0 ? 'accent' : (s.myDone > 0 ? 'success' : 'neutral'),
        tags: {
          scope: hasMine ? ['我负责/参与过的客户', '全部活跃客户'] : ['全部活跃客户']
        },
        customer: s.name,
        my_active: `${myActiveTotal}${s.myBacklog > 0 ? ` (+${s.myBacklog} BL)` : ''}`,
        my_done: String(s.myDone),
        team_active: String(s.teamActive),
        projects: [...s.projects].slice(0, 3).join(', ') || '-',
        updated: fmtIsoDate(s.latestUpdated),
        title: `客户进展 · ${s.name}`,
        details: [
          `客户: ${s.name}`,
          `我负责: 活跃 ${myActiveTotal} (进行中/Review ${s.myInProgress}) · Backlog ${s.myBacklog} · 已完成 ${s.myDone}`,
          `团队活跃总数: ${s.teamActive} · 涉及项目: ${[...s.projects].join(', ') || '无'}`,
          '',
          myLines.length > 0 ? `--- 我负责的活跃工单 (${s.myActiveItems.length}) ---\n${myLines.join('\n')}` : '--- 当前无我负责的活跃工单 ---',
          myDoneLines.length > 0 ? `\n--- 我近期交付 (${s.myDone}) ---\n${myDoneLines.join('\n')}` : '',
          teamLines.length > 0 ? `\n--- 团队其他活跃工单 (${s.teamActiveItems.length}) ---\n${teamLines.join('\n')}` : ''
        ].filter(Boolean).join('\n'),
        links
      };
    });

  const openDecisions = (Array.isArray(inbox.open_decisions) ? inbox.open_decisions : []).filter(d => {
    if (!d || typeof d !== 'object') return false;
    if (excludeSet.size === 0) return true;
    try { return !matchesExcludedId(JSON.stringify(d), excludeSet); } catch { return false; }
  });
  const defaultOwnerScope = ownerRegex && selectedTickets.some(r => r.isMine) ? '仅看我负责' : '全部成员';
  const defaultProjScope = ownerRegex && projectRollupRows.some(r => r.tags.scope.includes('仅看我参与的项目')) ? '仅看我参与的项目' : '全部活跃项目';
  const defaultCustScope = ownerRegex && customerRollupRows.some(r => r.tags.scope.includes('我负责/参与过的客户')) ? '我负责/参与过的客户' : '全部活跃客户';

  const myProjChart = [...projectStats.values()]
    .filter(s => s.name !== NO_PROJECT && (s.myInProgress + s.myTodo) > 0)
    .sort((a, b) => (b.myInProgress + b.myTodo) - (a.myInProgress + a.myTodo))
    .slice(0, 12)
    .map(s => ({label: s.name.slice(0, 32), value: s.myInProgress + s.myTodo, note: `(${s.myInProgress} 进行中)`}));

  const custChart = [...customerStats.values()]
    .filter(s => s.teamActive > 0)
    .sort((a, b) => b.teamActive - a.teamActive)
    .slice(0, 12)
    .map(s => ({label: s.name.slice(0, 28), value: s.teamActive, note: (s.myInProgress + s.myTodo) > 0 ? `(我 ${s.myInProgress + s.myTodo})` : ''}));

  const buildRaw = (scale) => ({
    schema_version: 1,
    project_id: projectId,
    project_name: 'LanceDB',
    updated_at: new Date().toISOString(),
    summary: `我负责活跃 ${myActive.length} 条（进行中/Review ${myInProg.length + myInReview.length}）· 覆盖 ${myActiveProjects.size} 个项目 / ${myActiveCustomers.size} 个客户 · 待决 ${openDecisions.length} 项（已自动过滤保密工单）`,
    views: [
      {
        id: 'my-work',
        title: '我的工单（项目/客户筛选）',
        blocks: [
          {
            type: 'kpi_strip',
            items: [
              {label: '我负责 · 进行中/Review', value: String(myInProg.length + myInReview.length), sub: `In Progress ${myInProg.length} · In Review ${myInReview.length}`, tone: 'accent'},
              {label: '我负责 · 待办/阻塞', value: String(myTodoBlocked.length), sub: `另有 ${myBacklog.length} 条 Backlog`, tone: myTodoBlocked.length > 0 ? 'warning' : 'neutral'},
              {label: '我负责的活跃项目', value: String(myActiveProjects.size), sub: `全部项目 ${projectRollupRows.length} 个`, tone: 'info'},
              {label: '我负责的活跃客户单', value: String(myActiveCustomerTickets.length), sub: `涉及 ${myActiveCustomers.size} 个客户`, tone: 'accent'},
              {label: '待决卡片', value: String(openDecisions.length), tone: openDecisions.length > 0 ? 'warning' : 'success'}
            ]
          },
          {
            type: 'grouped_table',
            title: '工单明细（默认仅看我负责的活跃推进项；可随时切换项目 / 客户 / 全部成员）',
            group_by: 'project',
            group_by_options: [
              {key: 'project', label: '按项目'},
              {key: 'customer', label: '按客户'},
              {key: 'state', label: '按状态'},
              {key: 'owner', label: '按负责人'}
            ],
            filters: [
              {key: 'owner_scope', label: '负责人范围', mode: 'pills', include_all: false, default: defaultOwnerScope, values: ['仅看我负责', '全部成员']},
              {key: 'lifecycle', label: '进度范围', mode: 'pills', include_all: false, default: '活跃推进', values: ['进行中 / Review', '活跃推进', '含 Backlog', '近期已完成']},
              {key: 'project', label: '项目', mode: 'select', include_all: true, default: 'all', values: sortedProjectValues},
              {key: 'customer', label: '客户', mode: 'select', include_all: true, default: 'all', values: sortedCustomerValues}
            ],
            searchable: true,
            columns: [
              {key: 'ticket', label: '工单'},
              {key: 'title', label: '标题'},
              {key: 'state', label: '状态'},
              {key: 'project', label: '所属项目'},
              {key: 'customer', label: '客户'},
              {key: 'prs', label: '关联 PR'},
              {key: 'owner', label: '负责人'},
              {key: 'updated', label: '更新'}
            ],
            rows: sliceByScale(ticketRows, scale)
          }
        ]
      },
      {
        id: 'by-project',
        title: '按项目总览',
        blocks: [
          ...(myProjChart.length > 0 ? [{
            type: 'chart_panel',
            chart: {type: 'bar', title: '我负责的各项目活跃工单分布', items: myProjChart}
          }] : []),
          {
            type: 'grouped_table',
            title: '项目进度汇总（点击行查看该项目的工单明细与 Linear 链接）',
            group_by: 'group',
            filters: [
              {key: 'scope', label: '显示范围', mode: 'pills', include_all: false, default: defaultProjScope, values: ['仅看我参与的项目', '全部活跃项目']}
            ],
            searchable: true,
            columns: [
              {key: 'project', label: '项目名称'},
              {key: 'my_in_progress', label: '我进行中'},
              {key: 'my_todo', label: '我待办'},
              {key: 'my_done', label: '我已完成'},
              {key: 'team_active', label: '项目总活跃'},
              {key: 'customers', label: '关联客户'},
              {key: 'updated', label: '最近更新'}
            ],
            rows: sliceByScale(projectRollupRows, scale)
          }
        ]
      },
      {
        id: 'by-customer',
        title: '按客户总览',
        blocks: [
          ...(custChart.length > 0 ? [{
            type: 'chart_panel',
            chart: {type: 'bar', title: '客户活跃工单分布（前 12）', items: custChart}
          }] : []),
          {
            type: 'grouped_table',
            title: '客户交付汇总（点击行查看该客户的工单与进度）',
            group_by: 'group',
            filters: [
              {key: 'scope', label: '显示范围', mode: 'pills', include_all: false, default: defaultCustScope, values: ['我负责/参与过的客户', '全部活跃客户']}
            ],
            searchable: true,
            columns: [
              {key: 'customer', label: '客户'},
              {key: 'my_active', label: '我负责活跃'},
              {key: 'my_done', label: '我已完成'},
              {key: 'team_active', label: '团队总活跃'},
              {key: 'projects', label: '涉及项目'},
              {key: 'updated', label: '最近更新'}
            ],
            rows: sliceByScale(customerRollupRows, scale)
          }
        ]
      }
    ]
  });

  // Fit ALL growing tables strictly within the 1 MiB schema budget (guaranteed to pass re-validation in sync.mjs!)
  return fitDashboardWithinBudget(buildRaw);
}

// ============================================================================
// 2. OSS Contributions Dashboard
//    - Real upstream GitHub PR tracking: Open PRs (Draft / Review / Changes Requested)
//      and Merged PRs (with merge date & maintainer info), plus direct 1-click links
//    - Cleanly separates Open PRs, Merged PRs, Ready-to-Open PRs, Local Dev, Candidates
//    - Drops noisy raw recent_forwarded internal event_key logs
// ============================================================================
const defaultExecGh = args => execFileSync('gh', args, {
  encoding: 'utf8',
  timeout: 8000,
  stdio: ['ignore', 'pipe', 'pipe']
});

function fetchOssGitHubPrs({instanceRoot, repos, author, fetchGitHub = true, execGh = defaultExecGh}) {
  const cachePath = join(instanceRoot, 'oss-prs-cache.json');
  const cached = readJsonSafe(cachePath);
  const validRepos = (Array.isArray(repos) ? repos : [])
    .filter(r => typeof r === 'string' && /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(r));
  const repoSet = new Set(validRepos.map(r => r.toLowerCase()));

  const scopedCachedPrs = (targetAuthor, excludedRepos = new Set()) => {
    if (!targetAuthor || !cached || !Array.isArray(cached.prs)) return [];
    if (String(cached.author ?? '').toLowerCase() !== String(targetAuthor).toLowerCase()) {
      return [];
    }
    return cached.prs.filter(p => {
      const r = String(p?.repo ?? '').toLowerCase();
      return r && repoSet.has(r) && !excludedRepos.has(r);
    });
  };

  if (!fetchGitHub) {
    return scopedCachedPrs(author);
  }

  let resolvedAuthor = author && /^[a-z0-9-]+$/i.test(author) ? author : null;
  if (!resolvedAuthor) {
    try {
      const login = String(execGh(['api', 'user', '--jq', '.login']) ?? '').trim();
      if (/^[a-z0-9-]+$/i.test(login)) resolvedAuthor = login;
    } catch {}
  }

  if (!resolvedAuthor || validRepos.length === 0) {
    return scopedCachedPrs(resolvedAuthor);
  }

  const fields = 'number,title,state,isDraft,url,createdAt,updatedAt,mergedAt,closedAt,reviewDecision,headRefName,labels';
  const livePrs = [];
  const succeededRepos = new Set();
  for (const repo of validRepos) {
    try {
      const out = execGh(
        ['pr', 'list', '--repo', repo, '--author', resolvedAuthor, '--state', 'all', '--limit', '50', '--json', fields]
      );
      const list = JSON.parse(out);
      if (Array.isArray(list)) {
        succeededRepos.add(repo.toLowerCase());
        for (const pr of list) {
          if (pr && typeof pr === 'object') livePrs.push({...pr, repo});
        }
      }
    } catch {}
  }

  if (succeededRepos.size > 0) {
    // Only reuse cached PRs from the SAME author for repos whose live query actually failed!
    const fallbackPrs = scopedCachedPrs(resolvedAuthor, succeededRepos);
    const combined = [...livePrs, ...fallbackPrs];
    try {
      atomicWriteJson(cachePath, {updated_at: new Date().toISOString(), author: resolvedAuthor, repos: validRepos, prs: combined});
    } catch {}
    return combined;
  }

  return scopedCachedPrs(resolvedAuthor);
}

function readOssReportSummary(reportDir) {
  for (const fn of ['design.md', 'pr-body.md', 'PR-DRAFT.md', 'HUB-HANDOFF.txt']) {
    const txt = readTextSafe(join(reportDir, fn), 8192);
    if (!txt) continue;
    const lines = txt.split('\n').map(l => l.trim()).filter(Boolean);
    const titleLine = lines.find(l => l.startsWith('# '))?.replace(/^#+\s*/, '') ?? '';
    const rationaleIdx = lines.findIndex(l => /^#+\s*rationale/i.test(l) || /^title:/i.test(l));
    let summary = '';
    if (rationaleIdx >= 0) {
      summary = lines.slice(rationaleIdx + 1).find(l => !l.startsWith('#') && !l.startsWith('[')) ?? '';
    }
    if (!summary) {
      summary = lines.find(l => !l.startsWith('#') && !l.startsWith('[') && !/^(kind|event_key|task_id|owner_thread_id):/i.test(l)) ?? '';
    }
    return {
      title: cleanTextLine(titleLine, 120),
      summary: cleanTextLine(summary, 200),
      raw: txt.slice(0, 1500)
    };
  }
  return {title: '', summary: '', raw: ''};
}

export function generateOssDashboard({instanceRoot, projectId = 'oss', prs = null, fetchGitHub = true, execGh = defaultExecGh}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const dashCfgPath = join(instanceRoot, 'dashboard-config.json');
  let dashCfg = {};
  if (existsSync(dashCfgPath)) {
    const parsed = JSON.parse(readFileSync(dashCfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid OSS dashboard-config.json: expected JSON object');
    }
    if (parsed.github_author !== undefined && parsed.github_author !== null) {
      if (typeof parsed.github_author !== 'string' || !/^[a-z0-9-]+$/i.test(parsed.github_author.trim())) {
        throw new Error('Invalid OSS dashboard-config.json: github_author must be a valid GitHub handle');
      }
    }
    if (parsed.repos !== undefined) {
      if (!Array.isArray(parsed.repos) || parsed.repos.some(r => typeof r !== 'string' || !/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(r.trim()))) {
        throw new Error('Invalid OSS dashboard-config.json: repos must be an array of owner/repo strings');
      }
    }
    dashCfg = parsed;
  }
  const openDecisions = Array.isArray(inbox.open_decisions) ? inbox.open_decisions : [];
  const recentSettled = Array.isArray(inbox.recent_settled) ? inbox.recent_settled : [];

  const detectRepo = text => {
    const s = String(text ?? '').toLowerCase();
    // 1) Explicit owner/repo or GitHub URL takes strict precedence over free-text keywords
    if (/apache\/opendal|github\.com\/[^/\s]+\/opendal\b/.test(s)) return 'opendal';
    if (/apache\/arrow-rs|github\.com\/[^/\s]+\/arrow-rs\b/.test(s)) return 'arrow-rs';
    if (/apache\/datafusion|github\.com\/[^/\s]+\/datafusion\b/.test(s)) return 'datafusion';
    // 2) Leading slug/prefix (e.g. report dir names like datafusion-arrow-cast-12345)
    if (/^\s*opendal\b/.test(s)) return 'opendal';
    if (/^\s*datafusion\b/.test(s)) return 'datafusion';
    if (/^\s*arrow(?:-rs)?\b/.test(s)) return 'arrow-rs';
    // 3) Free-text fallback (datafusion before bare arrow)
    if (/\bopendal\b/.test(s)) return 'opendal';
    if (/\bdatafusion\b/.test(s)) return 'datafusion';
    if (/\barrow-rs\b|\barrow\b/.test(s)) return 'arrow-rs';
    return 'other';
  };
  const isOssOpsNoise = text => /workflow-upgrade|maintenance-blocked-tasks|blocked-tasks|运维\s*·|(?:^|[\s:])upgrade:/i.test(String(text ?? ''));

  // Discover target repos from private config or inbox task_ids/links
  const inferredRepos = new Set(Array.isArray(dashCfg.repos) ? dashCfg.repos.map(r => r.trim()) : []);
  if (inferredRepos.size === 0) {
    for (const item of [...openDecisions, ...recentSettled]) {
      const tid = String(item?.task_id ?? '');
      const m = tid.match(/^([a-z0-9._-]+\/[a-z0-9._-]+)[#:]/i);
      if (m) inferredRepos.add(m[1]);
      for (const l of (Array.isArray(item?.links) ? item.links : [])) {
        const lm = String(l?.url ?? '').match(/github\.com\/([a-z0-9._-]+\/[a-z0-9._-]+)\/(?:issues|pull)\//i);
        if (lm) inferredRepos.add(lm[1]);
      }
    }
  }

  const allPrs = Array.isArray(prs)
    ? prs
    : fetchOssGitHubPrs({
        instanceRoot,
        repos: [...inferredRepos],
        author: typeof dashCfg.github_author === 'string' ? dashCfg.github_author.trim() : null,
        fetchGitHub,
        execGh
      });

  // Index recent_settled by PR URL and repo#number so merged PRs show maintainer & issue status
  const settledByPr = new Map();
  for (const s of recentSettled) {
    if (!s || typeof s !== 'object') continue;
    if (s.pr_url) settledByPr.set(String(s.pr_url).trim(), s);
    if (s.task_id) settledByPr.set(String(s.task_id).trim().toLowerCase(), s);
  }

  const humanizeReview = (pr) => {
    const st = String(pr.state ?? '').toUpperCase();
    if (st === 'MERGED') return {label: '已合并', tone: 'success'};
    if (st === 'CLOSED') return {label: '已关闭未合', tone: 'neutral'};
    if (pr.isDraft) return {label: 'Draft 草稿', tone: 'info'};
    const rd = String(pr.reviewDecision ?? '').toUpperCase();
    if (rd === 'CHANGES_REQUESTED') return {label: '需按 Review 修改', tone: 'warning'};
    if (rd === 'APPROVED') return {label: '已 Approve 待合', tone: 'success'};
    return {label: '等待 Maintainer Review', tone: 'accent'};
  };

  const cols = {open_pr: [], merged_pr: [], ready_pr: [], in_progress: [], candidate: []};
  const prTableRows = [];
  const prMatchTokens = new Set();

  const sortedPrs = [...allPrs].sort((a, b) => {
    const ta = a.mergedAt || a.updatedAt || a.createdAt || '';
    const tb = b.mergedAt || b.updatedAt || b.createdAt || '';
    return String(tb).localeCompare(String(ta));
  });

  for (const pr of sortedPrs) {
    if (!pr || typeof pr !== 'object') continue;
    const repoFull = String(pr.repo ?? '').trim() || (String(pr.url ?? '').match(/github\.com\/([^/]+\/[^/]+)\/pull\//i)?.[1] ?? '');
    const repoShort = detectRepo(`${repoFull} ${pr.url ?? ''}`);
    const num = pr.number != null ? String(pr.number) : '';
    const stateUpper = String(pr.state ?? '').toUpperCase();
    const rev = humanizeReview(pr);
    const settled = settledByPr.get(String(pr.url ?? '').trim()) ||
      (repoFull && num ? settledByPr.get(`${repoFull}#${num}`.toLowerCase()) : null);
    const labels = (Array.isArray(pr.labels) ? pr.labels : [])
      .map(l => (typeof l === 'string' ? l : l?.name ?? ''))
      .filter(Boolean);

    if (num) prMatchTokens.add(num);
    if (pr.headRefName) {
      for (const tok of String(pr.headRefName).toLowerCase().split(/[^a-z0-9]+/)) {
        if (tok.length >= 5) prMatchTokens.add(tok);
      }
    }

    const prBadge = `${repoShort} #${num}`;
    const dateText = stateUpper === 'MERGED'
      ? `合并于 ${fmtIsoDate(pr.mergedAt)}`
      : (stateUpper === 'OPEN' ? `更新于 ${fmtIsoDate(pr.updatedAt)}` : `关闭于 ${fmtIsoDate(pr.closedAt)}`);
    const mergedByText = settled?.merged_by ? ` · by ${settled.merged_by}` : '';
    const links = pr.url ? [{label: `GitHub #${num}`, url: pr.url}] : [];

    const details = [
      `仓库: ${repoFull || repoShort}`,
      `PR: #${num} (${stateUpper}${pr.isDraft ? ' · Draft' : ''})`,
      `标题: ${pr.title ?? ''}`,
      `评审状态: ${rev.label}${pr.reviewDecision ? ` (${pr.reviewDecision})` : ''}`,
      `分支: ${pr.headRefName ?? '-'}`,
      `创建: ${fmtIsoDateTime(pr.createdAt)} · 更新: ${fmtIsoDateTime(pr.updatedAt)}`,
      pr.mergedAt ? `合并: ${fmtIsoDateTime(pr.mergedAt)}${settled?.merged_by ? ` (by ${settled.merged_by})` : ''}` : null,
      settled?.issue_status ? `关联 Issue: ${settled.issue_status}` : null,
      labels.length ? `标签: ${labels.join(', ')}` : null
    ].filter(Boolean).join('\n');

    const card = {
      id: `pr:${repoFull || repoShort}#${num}`,
      title: cleanTextLine(pr.title || `#${num}`, 160),
      subtitle: `${rev.label} · ${dateText}${mergedByText}`,
      badge: prBadge,
      tone: rev.tone,
      meta: pr.headRefName ? cleanTextLine(pr.headRefName, 40) : '',
      tags: {repo: repoShort},
      metrics: [
        {label: '状态', value: rev.label},
        ...(settled?.merged_by ? [{label: '合入', value: settled.merged_by}] : []),
        ...(labels.slice(0, 1).map(l => ({label: '模块', value: l})))
      ],
      details,
      links
    };

    if (stateUpper === 'OPEN') cols.open_pr.push(card);
    else if (stateUpper === 'MERGED') cols.merged_pr.push(card);

    const statusGroup = stateUpper === 'OPEN' ? '已开 PR (Open)' : (stateUpper === 'MERGED' ? '已合并 PR (Merged)' : '已关闭未合 (Closed)');
    prTableRows.push({
      id: `row:${repoFull || repoShort}#${num}`,
      group: statusGroup,
      tone: rev.tone,
      tags: {
        pr_state: statusGroup,
        repo: repoShort
      },
      pr: `#${num}`,
      repo: repoShort,
      title: cleanTextLine(pr.title || `#${num}`, 160),
      status: rev.label,
      date: fmtIsoDate(pr.mergedAt || pr.updatedAt || pr.createdAt),
      branch: cleanTextLine(pr.headRefName || '-', 42),
      details,
      links
    });
  }

  // Classify open_decisions into Ready-to-Open PR vs Candidate Discovery (excluding non-OSS ops cards!)
  const seenKeys = new Set();
  for (const card of openDecisions) {
    if (!card || typeof card !== 'object') continue;
    const ek = String(card.event_key ?? '');
    if (!ek || seenKeys.has(ek)) continue;
    seenKeys.add(ek);
    const linkUrls = Array.isArray(card.links)
      ? card.links.map(l => (typeof l === 'string' ? l : l?.url ?? '')).filter(Boolean).join(' ')
      : '';
    const metaBlob = `${card.task_id ?? ''} ${linkUrls} ${card.badge ?? ''} ${card.title ?? ''} ${ek}`;
    // Skip workflow-upgrade / maintenance ops cards in OSS repo kanban
    if (isOssOpsNoise(metaBlob)) continue;

    const repo = detectRepo(metaBlob);
    const isPrApproval = /PR\s*审批|upstream-pr|mark-ready|draft\s*pr|提交.*pr|审批.*pr/i.test(metaBlob);
    const targetCol = isPrApproval ? 'ready_pr' : 'candidate';
    cols[targetCol].push({
      id: ek,
      title: cleanTextLine(card.title ?? ek, 150),
      subtitle: cleanTextLine(card.tldr ?? card.summary ?? '', 200),
      badge: repo,
      tone: targetCol === 'ready_pr' ? 'warning' : 'neutral',
      meta: cleanTextLine(card.task_id ?? '', 40),
      tags: {repo},
      details: [
        `标题: ${card.title ?? ek}`,
        card.task_id ? `关联任务: ${card.task_id}` : null,
        card.badge ? `类型: ${card.badge}` : null,
        '',
        String(card.tldr ?? card.summary ?? '')
      ].filter(Boolean).join('\n'),
      links: Array.isArray(card.links) ? card.links : []
    });
  }

  // Local development reports: ONLY include reports that don't already have an Open/Merged PR or Ready-to-PR card (strictly repo-scoped)!
  const extractNumbers = text => new Set([...String(text ?? '').matchAll(/\b(\d{3,6})\b/g)].map(m => m[1]));
  const slugTokens = text => String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 4 && !['opendal', 'arrow', 'datafusion', 'apache', 'report', 'pull', 'issue', 'upstream', 'draft', 'main', 'core'].includes(t));

  const reportsDir = join(instanceRoot, 'reports');
  if (existsSync(reportsDir)) {
    for (const entry of readdirSync(reportsDir)) {
      if (isOssOpsNoise(entry)) continue;
      const fullPath = join(reportsDir, entry);
      let isDir = false;
      try { isDir = statSync(fullPath).isDirectory(); } catch {}
      if (!isDir) continue;
      const repo = detectRepo(entry);
      const dirFiles = (() => { try { return readdirSync(fullPath); } catch { return []; } })();
      const rep = readOssReportSummary(fullPath);
      const entryNums = extractNumbers(`${entry} ${dirFiles.join(' ')}`);
      const entryToks = slugTokens(entry);

      const hasUpstreamPrArtifact = dirFiles.some(f => /upstream-pr-\d+|handoff-merged|revision-step2b-pr-state/i.test(f));
      const matchedSettled = recentSettled.some(s => {
        const sRepo = detectRepo(`${s?.task_id ?? ''} ${s?.pr_url ?? ''} ${s?.event_key ?? ''}`);
        if (sRepo !== repo) return false;
        const sBlob = `${s?.event_key ?? ''} ${s?.task_id ?? ''} ${s?.pr_url ?? ''} ${s?.issue_status ?? ''}`;
        const sNums = extractNumbers(sBlob);
        if ([...entryNums].some(n => sNums.has(n))) return true;
        const sLower = sBlob.toLowerCase();
        return entryToks.length >= 2 && entryToks.filter(t => sLower.includes(t)).length >= 2;
      });
      const matchedPr = hasUpstreamPrArtifact || matchedSettled || sortedPrs.some(pr => {
        const prRepo = detectRepo(`${pr.repo ?? ''} ${pr.url ?? ''}`);
        if (prRepo !== repo) return false;
        const prNums = extractNumbers(`${pr.number ?? ''} ${pr.title ?? ''} ${pr.headRefName ?? ''}`);
        if ([...entryNums].some(n => prNums.has(n))) return true;
        const prBlob = `${pr.headRefName ?? ''} ${pr.title ?? ''}`.toLowerCase();
        return entryToks.length >= 2 && entryToks.filter(t => prBlob.includes(t)).length >= 2;
      });
      if (matchedPr) continue;

      const alreadyReady = [...cols.ready_pr, ...cols.candidate].some(it => {
        if ((it.tags?.repo || 'other') !== repo) return false;
        const itBlob = `${it.id} ${it.meta} ${it.title}`;
        const itNums = extractNumbers(itBlob);
        if ([...entryNums].some(n => itNums.has(n))) return true;
        const itLower = itBlob.toLowerCase();
        return entryToks.length >= 2 && entryToks.filter(t => itLower.includes(t)).length >= 2;
      });
      if (alreadyReady) continue;

      cols.in_progress.push({
        id: `report:${entry}`,
        title: rep.title || entry,
        subtitle: rep.summary || '本地补丁/验证已产出，等待推进到上游 PR',
        badge: repo,
        tone: 'info',
        meta: entry,
        tags: {repo},
        details: rep.raw ? `本地目录: ${entry}\n\n${rep.raw}` : `本地报告目录: ${entry}`,
        links: []
      });
    }
  }

  const openDraftCount = allPrs.filter(p => String(p.state ?? '').toUpperCase() === 'OPEN' && p.isDraft).length;
  const openReadyCount = cols.open_pr.length - openDraftCount;
  const mergedByRepo = new Map();
  for (const m of cols.merged_pr) {
    const r = m.tags?.repo || 'other';
    mergedByRepo.set(r, (mergedByRepo.get(r) ?? 0) + 1);
  }
  const mergedSub = [...mergedByRepo.entries()].map(([r, n]) => `${r} ${n}`).join(' · ') || '暂无';

  const buildOssRaw = (scale) => ({
    schema_version: 1,
    project_id: projectId,
    project_name: 'OSS Contributions',
    updated_at: new Date().toISOString(),
    summary: `已开 PR ${cols.open_pr.length}（Ready ${openReadyCount} / Draft ${openDraftCount}）· 已合并 PR ${cols.merged_pr.length}（${mergedSub}）· 待审批提 PR ${cols.ready_pr.length} · 候选 ${cols.candidate.length}`,
    views: [
      {
        id: 'oss-pipeline',
        title: 'PR 与贡献流水线',
        blocks: [
          {
            type: 'kpi_strip',
            items: [
              {label: '已开 PR (Open)', value: String(cols.open_pr.length), sub: `Ready ${openReadyCount} · Draft ${openDraftCount}`, tone: 'accent'},
              {label: '已合并 PR (Merged)', value: String(cols.merged_pr.length), sub: mergedSub, tone: 'success'},
              {label: '待审批提 PR', value: String(cols.ready_pr.length), sub: '等待批准推上游', tone: cols.ready_pr.length > 0 ? 'warning' : 'neutral'},
              {label: '本地开发中', value: String(cols.in_progress.length), sub: '尚未提 PR 的本地改动', tone: 'info'},
              {label: '选题候选池', value: String(cols.candidate.length), sub: '待挑选开工', tone: 'neutral'}
            ]
          },
          {
            type: 'kanban',
            title: '按仓库筛选（OpenDAL · Arrow-RS · DataFusion）· 点击卡片右下角直达 GitHub PR',
            filters: [{key: 'repo', label: '仓库', values: ['opendal', 'arrow-rs', 'datafusion']}],
            columns: [
              {id: 'open_pr', title: '已开 PR（Open）', tone: 'accent', items: sliceByScale(cols.open_pr, scale, 80)},
              {id: 'merged_pr', title: '已合并 PR（Merged）', tone: 'success', items: sliceByScale(cols.merged_pr, scale, 80)},
              {id: 'ready_pr', title: '待审批提 PR', tone: 'warning', items: sliceByScale(cols.ready_pr, scale, 80)},
              {id: 'in_progress', title: '本地开发中', tone: 'info', items: sliceByScale(cols.in_progress, scale, 80)},
              {id: 'candidate', title: '选题候选池', tone: 'neutral', items: sliceByScale(cols.candidate, scale, 80)}
            ]
          }
        ]
      },
      {
        id: 'oss-prs-table',
        title: '全部 PR 台账',
        blocks: [
          {
            type: 'grouped_table',
            title: '全部上游 PR 记录（点击 PR 右侧 ↗ 直达 GitHub）',
            group_by: 'pr_state',
            group_by_options: [
              {key: 'pr_state', label: '按状态'},
              {key: 'repo', label: '按仓库'}
            ],
            filters: [
              {key: 'pr_state', label: 'PR 状态', mode: 'pills', values: ['已开 PR (Open)', '已合并 PR (Merged)', '已关闭未合 (Closed)']},
              {key: 'repo', label: '仓库', mode: 'pills', values: ['opendal', 'arrow-rs', 'datafusion']}
            ],
            searchable: true,
            columns: [
              {key: 'pr', label: 'PR'},
              {key: 'repo', label: '仓库'},
              {key: 'title', label: '标题'},
              {key: 'status', label: '评审/状态'},
              {key: 'date', label: '合并/更新'},
              {key: 'branch', label: '分支'}
            ],
            rows: sliceByScale(prTableRows, scale, 500)
          }
        ]
      }
    ]
  });
  return fitDashboardWithinBudget(buildOssRaw);
}

// ============================================================================
// 3. Polymarket Dashboard
//    - Strictly separates Adopted/Live ("已采用 / 实盘生效") from Eliminated ("已淘汰 / 否决")
//    - Enriches Stage-0 / Follow-up candidates by joining source_tasks to bilingual SQLite titles
//      and surfacing research_status, signal_and_limit, action, and unlock conditions
//    - Separates strategy research funnel from non-live engineering/CI chores
// ============================================================================
function parsePolymarketImpossibleMd(filePath) {
  const txt = readTextSafe(filePath, 256 * 1024);
  if (!txt) return new Map();
  const byTask = new Map();
  const sections = txt.split(/^###\s+/m).slice(1);
  for (const sec of sections) {
    const lines = sec.split('\n');
    const heading = cleanTextLine(lines[0], 200);
    const idMatch = heading.match(/\b(T3-\d+[A-Z0-9_-]*)\b/i);
    if (!idMatch) continue;
    const taskId = idMatch[1].toUpperCase();
    const extractField = re => {
      const line = lines.find(l => re.test(l));
      return line ? cleanTextLine(line.replace(re, ''), 300) : '';
    };
    const blocker = extractField(/^[-*]\s*\*\*Failed Check\s*\/?\s*Blocker\*\*:?\s*/i) ||
      extractField(/^[-*]\s*Failed Check.*?:?\s*/i);
    const unlock = extractField(/^[-*]\s*\*\*Unlock Condition\*\*:?\s*/i) ||
      extractField(/^[-*]\s*Unlock Condition.*?:?\s*/i);
    const lastChecked = extractField(/^[-*]\s*\*\*Last Checked\*\*:?\s*/i);
    const isClosed = /NO_PROMOTION|CLOSED|SHELV|NO[-_ ]?GO|GATE_A_FAILED|HALTED|STOP-LOSS|FAIL|REJECT|DATA_OR_LIQUIDITY_BLOCKED|STOPPED_|SOURCE_BLOCKED|INPUT_BLOCKED|INSUFFICIENT_EVIDENCE/i.test(`${heading} ${blocker}`);
    if (!byTask.has(taskId)) {
      byTask.set(taskId, {taskId, heading, blocker, unlock, lastChecked, isClosed});
    }
  }
  return byTask;
}

function prettifyKey(key) {
  return String(key ?? '')
    .replace(/\.json$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b(nba|nfl|mlb|nhl|ncaab|cwbb|fomc|btc|eth|sol|fok|l2|ws|clob|ai)\b/gi, m => m.toUpperCase())
    .trim();
}

function humanizeResearchStatus(raw) {
  const s = String(raw ?? '').toUpperCase();
  if (s === 'QUALIFIED') return {label: '达标 (QUALIFIED)', short: '达标', tone: 'success', tier: '高潜力候选', rank: 0};
  if (s === 'PROMISING_SHORT') return {label: '有潜力 (PROMISING)', short: '有潜力', tone: 'accent', tier: '高潜力候选', rank: 1};
  if (s === 'MIXED') return {label: '信号混合 (MIXED)', short: '信号混合', tone: 'warning', tier: '高潜力候选', rank: 2};
  if (s === 'INPUT_BLOCKED') return {label: '缺数据待解锁', short: '缺数据', tone: 'neutral', tier: '缺数据待解锁', rank: 3};
  if (s === 'WEAK') return {label: '弱信号 (WEAK)', short: '弱信号', tone: 'danger', tier: '弱信号', rank: 4};
  return {label: raw || '研究中', short: raw || '研究中', tone: 'info', tier: '高潜力候选', rank: 2};
}

function humanizeGamedayStatus(monitorState) {
  if (!monitorState || typeof monitorState !== 'object') return {value: '未知', sub: '无状态文件', tone: 'neutral'};
  const raw = String(monitorState.overall_status ?? monitorState.status ?? '').trim();
  const lastCheck = monitorState.last_check_at_cst || monitorState.last_check_at_utc || '';
  const sub = lastCheck ? `最近检查 ${String(lastCheck).slice(5, 16).replace('T', ' ')}` : '';
  if (/^GREEN/i.test(raw)) return {value: '绿灯正常', sub: sub || raw.slice(0, 40), tone: 'success'};
  if (/YELLOW|AMBER|WARN|DEGRADED/i.test(raw)) return {value: '注意告警', sub: sub || raw.slice(0, 40), tone: 'warning'};
  if (/RED|FAIL|ERROR|HALT/i.test(raw)) return {value: '异常停机', sub: sub || raw.slice(0, 40), tone: 'danger'};
  return {value: raw ? raw.slice(0, 24) : '未知', sub, tone: 'info'};
}

export function generatePolymarketDashboard({instanceRoot, projectId = 'polymarket'}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const monitorState = readJsonSafe(join(instanceRoot, 'operations', 'gameday-monitor-state.json'));
  const impossibleMap = parsePolymarketImpossibleMd(join(instanceRoot, 'IMPOSSIBLE.md'));

  // 1) Read ALL tasks + structured task_reports from SQLite (read-only)
  const dbSnapshot = openReadOnlyDb(join(instanceRoot, 't3-workflow.sqlite'), db => {
    let tasks = [];
    let reportsByTask = new Map();
    try {
      const colsInfo = db.prepare('PRAGMA table_info(tasks)').all();
      const colNames = new Set(colsInfo.map(c => c.name));
      const statusCol = colNames.has('state') ? 'state' : (colNames.has('status') ? 'status' : "''");
      const timeCol = colNames.has('updated_at') ? 'updated_at' : (colNames.has('created_at') ? 'created_at' : 'NULL');
      const dataCol = colNames.has('data') ? 'data' : (colNames.has('payload') ? 'payload' : "'{}'");
      const keyCol = colNames.has('canonical_key') ? 'canonical_key' : (colNames.has('title') ? 'title' : 'task_id');
      tasks = db.prepare(
        `SELECT task_id, ${keyCol} AS canonical_key, ${statusCol} AS status, ${dataCol} AS data, ${timeCol} AS updated_at FROM tasks ORDER BY ${timeCol} DESC`
      ).all();
    } catch {}
    try {
      const reps = db.prepare('SELECT report_key, task_id, data FROM task_reports').all();
      for (const r of reps) {
        let parsed = {};
        try { parsed = JSON.parse(r.data ?? '{}'); } catch {}
        if (parsed.summary || parsed.outcome) {
          reportsByTask.set(String(r.task_id), parsed);
        }
      }
    } catch {}
    return {tasks, reportsByTask};
  }) ?? {tasks: [], reportsByTask: new Map()};

  const tasksById = new Map();
  const parsedTasks = [];
  for (const row of dbSnapshot.tasks) {
    let data = {};
    try { data = JSON.parse(row.data ?? '{}'); } catch {}
    const taskId = String(row.task_id);
    // Prefer bilingual data.title over verbose Autonomous Discovery boilerplate in objective!
    const rawTitle = cleanTextLine(data.title || data.objective || row.canonical_key || taskId, 160);
    const objective = cleanTextLine(data.objective || '', 260);
    const status = String(row.status ?? '').toLowerCase();
    const rec = {
      taskId,
      canonicalKey: String(row.canonical_key ?? ''),
      title: rawTitle,
      objective,
      status,
      updatedAt: row.updated_at,
      report: dbSnapshot.reportsByTask.get(taskId) ?? null
    };
    tasksById.set(taskId, rec);
    parsedTasks.push(rec);
  }

  // 2) Scan tasks/<task_id>/ JSON evidence files (adoption-record, owner-acceptance, stage1-verdict, result)
  const taskEvidence = new Map();
  const tasksDir = join(instanceRoot, 'tasks');
  if (existsSync(tasksDir)) {
    let entries = [];
    try { entries = readdirSync(tasksDir); } catch {}
    for (const dirName of entries) {
      if (!/^T3-\d+[A-Z0-9_-]*$/i.test(dirName)) continue;
      const tDir = join(tasksDir, dirName);
      const adoption = readJsonSafe(join(tDir, 'adoption-record.json'));
      const ownerAcc = readJsonSafe(join(tDir, 'owner-acceptance.json'));
      const stage1Verdict = readJsonSafe(join(tDir, 'stage1-verdict.json'));
      const result = readJsonSafe(join(tDir, 'result.json'));
      if (adoption || ownerAcc || stage1Verdict || result) {
        taskEvidence.set(dirName.toUpperCase(), {adoption, ownerAcc, stage1Verdict, result});
      }
    }
  }

  // 3) Read operations/research-followup/candidates/*.json and join source_tasks to bilingual titles
  const candidateRecords = [];
  const candidateTaskIds = new Set();
  const candDir = join(instanceRoot, 'operations', 'research-followup', 'candidates');
  if (existsSync(candDir)) {
    for (const f of readdirSync(candDir).filter(x => x.endsWith('.json'))) {
      const c = readJsonSafe(join(candDir, f));
      if (!c || typeof c !== 'object') continue;
      const sourceTasks = Array.isArray(c.source_tasks) ? c.source_tasks.map(x => String(x).toUpperCase()) : [];
      for (const stId of sourceTasks) candidateTaskIds.add(stId);
      candidateRecords.push({file: f, raw: c, sourceTasks});
    }
  }

  const isEngineeringChore = (rec, ev) => {
    const blob = `${rec.title} ${rec.canonicalKey} ${rec.objective}`.toLowerCase();
    const resStatus = String(ev?.result?.status ?? '').toLowerCase();
    const liveImpactVal = String(ev?.result?.live_impact ?? '').trim().toUpperCase();
    const hasStrategyFields = Boolean(
      ev?.adoption || ev?.stage1Verdict ||
      ev?.result?.verdict || ev?.result?.hypothesis || ev?.result?.hypothesis_id ||
      ev?.result?.stage_1_status || ev?.result?.stage_2_forward_paper ||
      ev?.result?.economic_result ||
      (liveImpactVal && liveImpactVal !== 'NONE') ||
      ev?.result?.incremental_net_cash_usd !== undefined || ev?.result?.gate_a
    );
    if (hasStrategyFields) return false;
    if (/ci reliability|release-controller|alert-triage|retire.*paper|paper[.\s_-]+service|hotfix-driven|missing-check|non-live.*observability|non-live.*engineering|ci engineering|release_incident|worktree|lint|schema drift/.test(blob)) {
      return true;
    }
    if (/merged_offline_no_standalone_deploy/.test(resStatus)) return true;
    return false;
  };

  const isResearchTask = (rec, ev) => {
    if (isEngineeringChore(rec, ev)) return false;
    if (ev?.adoption || ev?.stage1Verdict || candidateTaskIds.has(rec.taskId) || impossibleMap.has(rec.taskId)) return true;
    const liveImpactVal = String(ev?.result?.live_impact ?? '').trim().toUpperCase();
    if (ev?.result && (ev.result.verdict || ev.result.hypothesis || ev.result.hypothesis_id ||
        ev.result.stage_1_status || ev.result.stage_2_forward_paper || ev.result.economic_result ||
        (liveImpactVal && liveImpactVal !== 'NONE') || ev.result.gate_a || ev.result.disposition)) {
      return true;
    }
    const blob = `${rec.title} ${rec.canonicalKey}`.toLowerCase();
    return /stage-?[012]|paper|纸盘|实盘|盈利探索|direction\s*\d|nba|nfl|mlb|nhl|ncaab|cwbb|crypto|maker|taker|fok|sizing|kelly|replay|套利|策略|仓位|回放|feasibility|deribit|temperature|fomc|tennis|soccer/.test(blob);
  };

  const classifyVerdict = (rec, ev) => {
    const adoption = ev?.adoption;
    const result = ev?.result;
    const s1 = ev?.stage1Verdict;
    const imp = impossibleMap.get(rec.taskId);

    // 1) Evaluate explicit negative evidence FIRST so conflicting receipts (e.g. adopted:true alongside NO_PROMOTION / live_impact:NONE / INPUT_BLOCKED) NEVER falsely appear as live!
    const verdictStr = [
      s1?.verdict,
      result?.verdict,
      result?.status,
      result?.stage_1_status,
      typeof result?.disposition === 'string' ? result.disposition : '',
      imp ? `${imp.heading} ${imp.blocker}` : ''
    ].filter(Boolean).join(' | ');

    const isNegative = Boolean(imp?.isClosed) ||
      /NO_PROMOTION|FAIL|GATE_A_FAILED|REJECT|SHELV|NO[-_ ]?GO|HALTED|CLOSED|STOP[-_ ]?LOSS|DATA_OR_LIQUIDITY_BLOCKED|STOPPED_|SOURCE_BLOCKED|INPUT_BLOCKED|INSUFFICIENT_EVIDENCE/i.test(verdictStr);
    const liveImpactNone = String(result?.live_impact ?? '').trim().toUpperCase() === 'NONE';

    if (isNegative || (liveImpactNone && (result?.verdict || adoption?.lifecycle_flags?.adopted === true))) {
      let shortBadge = '已淘汰 · NO_PROMOTION';
      if (/GATE_A_FAILED/i.test(verdictStr)) shortBadge = '已淘汰 · Gate A 未过';
      else if (/SHELV|CLOSED/i.test(verdictStr)) shortBadge = '已封存 · 淘汰';
      else if (/DATA_OR_LIQUIDITY_BLOCKED|SOURCE_BLOCKED|INPUT_BLOCKED/i.test(verdictStr)) shortBadge = '淘汰 · 数据/流动性受阻';
      else if (/HALTED/i.test(verdictStr)) shortBadge = '已中止 · 未通过';

      const stopReasons = Array.isArray(result?.stop_reasons) ? result.stop_reasons.join('; ') : '';
      const econ = typeof result?.economic_result === 'string'
        ? result.economic_result
        : (result?.incremental_net_cash_usd != null ? `净收益增量 $${result.incremental_net_cash_usd}` : '');
      const reason = cleanTextLine(
        s1?.mechanism_summary ||
        (typeof result?.stage_1_summary === 'string' ? result.stage_1_summary : '') ||
        imp?.blocker ||
        stopReasons ||
        econ ||
        rec.report?.summary ||
        verdictStr,
        200
      );
      return {
        bucket: 'eliminated',
        label: '已淘汰 / 否决',
        badge: shortBadge,
        tone: 'danger',
        reason,
        unlock: imp?.unlock || ''
      };
    }

    // 2) Ground-truth adoption receipt (only when no conflicting negative verdict / live_impact:NONE)
    if (adoption?.lifecycle_flags?.adopted === true) {
      const scope = cleanTextLine(
        typeof adoption.applicable_scope === 'string'
          ? adoption.applicable_scope
          : JSON.stringify(adoption.applicable_scope ?? ''),
        160
      );
      const delta = cleanTextLine(
        typeof adoption.observed_delta_and_risk === 'string'
          ? adoption.observed_delta_and_risk
          : JSON.stringify(adoption.observed_delta_and_risk ?? ''),
        180
      );
      return {
        bucket: 'adopted',
        label: '已采用 / 实盘生效',
        badge: '已采用 · 实盘',
        tone: 'success',
        reason: delta || scope || '已通过 adoption-record 实盘采用核验',
        unlock: ''
      };
    }

    // 3) Strict anchored positive live strategy adoption via result (never unanchored substrings like NOT_LIVE_ADOPTED)
    const statusStr = String(result?.status ?? '').trim().toUpperCase();
    const primaryVerdict = String(result?.verdict ?? '').trim().toUpperCase();
    if (!liveImpactNone && (
      /^(ADOPTED|PROMOTED|LIVE_DEPLOYED|LIVE_ADOPTED)$/.test(primaryVerdict) ||
      (/^(PRODUCTION_DEPLOYED_VERIFIED|LIVE_ADOPTED)$/.test(statusStr) && isResearchTask(rec, ev))
    )) {
      return {
        bucket: 'adopted',
        label: '已采用 / 实盘生效',
        badge: '已采用 · 生产验证',
        tone: 'success',
        reason: cleanTextLine(rec.report?.summary || result?.conclusion || statusStr, 180),
        unlock: ''
      };
    }

    // 4) Active tasks (assigned / in-progress): check engineering chores BEFORE Stage-2 paper patterns!
    const isActive = !['settled', 'completed', 'done', 'cancelled', 'rejected'].includes(rec.status);
    if (isActive) {
      if (isEngineeringChore(rec, ev)) {
        return {bucket: 'eng', label: '工程与运维', badge: '工程进行中', tone: 'neutral', reason: rec.objective, unlock: ''};
      }
      const blob = `${rec.title} ${rec.canonicalKey}`.toLowerCase();
      if (/stage-?2|paper|纸盘|forward/.test(blob) && !/retire.*paper/.test(blob)) {
        return {bucket: 'stage2', label: 'Stage-2 隔离纸盘', badge: 'Stage-2 纸盘中', tone: 'accent', reason: rec.objective, unlock: ''};
      }
      return {bucket: 'stage1', label: 'Stage-1 离线探索', badge: 'Stage-1 进行中', tone: 'info', reason: rec.objective, unlock: ''};
    }

    // 5) Remaining settled items
    if (isEngineeringChore(rec, ev)) {
      return {bucket: 'eng', label: '工程与运维', badge: '工程已结案', tone: 'neutral', reason: cleanTextLine(rec.report?.summary || result?.status || rec.objective, 160), unlock: ''};
    }
    if (imp) {
      return {
        bucket: 'eliminated',
        label: '已淘汰 / 否决',
        badge: '前沿受阻 / 暂停',
        tone: 'danger',
        reason: cleanTextLine(imp.blocker || imp.heading, 200),
        unlock: imp.unlock || ''
      };
    }
    return {
      bucket: 'other_settled',
      label: '其他研究结案',
      badge: '已结案',
      tone: 'neutral',
      reason: cleanTextLine(rec.report?.summary || result?.status || rec.objective, 160),
      unlock: ''
    };
  };

  const cols = {stage0: [], stage1: [], stage2: [], adopted: [], eliminated: []};
  const activeOrAdoptedTaskIds = new Set();
  const eliminatedTaskIds = new Set();
  const allTaskRows = [];

  for (const rec of parsedTasks) {
    const ev = taskEvidence.get(rec.taskId) ?? null;
    const cls = classifyVerdict(rec, ev);
    const prUrl = ev?.result?.pr_url || (typeof ev?.result?.pr === 'string' && ev.result.pr.startsWith('http') ? ev.result.pr : null);
    const links = prUrl ? [{label: 'PR 链接', url: prUrl}] : [];

    if (cls.bucket === 'adopted' || cls.bucket === 'stage2' || cls.bucket === 'stage1') {
      activeOrAdoptedTaskIds.add(rec.taskId);
    }
    if (cls.bucket === 'eliminated') {
      eliminatedTaskIds.add(rec.taskId);
    }

    const details = [
      `任务: ${rec.taskId}`,
      `标题: ${rec.title}`,
      `归类: ${cls.label} (${cls.badge})`,
      `状态: ${rec.status} · 日期: ${fmtIsoDate(rec.updatedAt)}`,
      cls.reason ? `\n核心结论 / 指标:\n${cls.reason}` : null,
      cls.unlock ? `\n重开 / 解锁条件:\n${cls.unlock}` : null,
      rec.objective && rec.objective !== rec.title ? `\n任务目标:\n${rec.objective}` : null
    ].filter(Boolean).join('\n');

    const card = {
      id: rec.taskId,
      title: rec.title,
      subtitle: cls.reason || `状态: ${rec.status} · ${fmtIsoDate(rec.updatedAt)}`,
      badge: `${rec.taskId} · ${cls.badge}`,
      tone: cls.tone,
      meta: fmtIsoDate(rec.updatedAt),
      tags: {focus: ['精简聚焦', '全部含缺数据']},
      metrics: [
        ...(cls.unlock ? [{label: '可重开', value: '有解锁条件'}] : [])
      ],
      details,
      links
    };

    if (cls.bucket === 'adopted') cols.adopted.push(card);
    else if (cls.bucket === 'stage2') cols.stage2.push(card);
    else if (cls.bucket === 'stage1') cols.stage1.push(card);
    else if (cls.bucket === 'eliminated') cols.eliminated.push(card);

    if (allTaskRows.length < 260) {
      const catLabel = cls.bucket === 'adopted' ? '已采用 / 实盘'
        : cls.bucket === 'stage2' ? 'Stage-2 纸盘'
        : cls.bucket === 'stage1' ? 'Stage-1 进行中'
        : cls.bucket === 'eliminated' ? '已淘汰 / 否决'
        : cls.bucket === 'eng' ? '工程与运维'
        : '其他研究结案';
      const stateZh = ['settled', 'completed', 'done'].includes(rec.status) ? '已结案' : '进行中';
      allTaskRows.push({
        id: `task:${rec.taskId}`,
        group: catLabel,
        tone: cls.tone,
        tags: {category: catLabel, state_zh: stateZh},
        task_id: rec.taskId,
        title: rec.title,
        disposition: cls.badge,
        summary: cleanTextLine(cls.reason || '-', 140),
        date: fmtIsoDate(rec.updatedAt),
        details,
        links
      });
    }
  }

  // 4) Build high-information Stage-0 / Research Follow-up Candidate cards & table rows!
  const candidateTableRows = [];
  const stage0Items = [];

  for (const {file, raw: c, sourceTasks} of candidateRecords) {
    if (String(c.category ?? '').toLowerCase() === 'nonlive-engineering-reliability') continue;
    const key = String(c.key ?? file.replace(/\.json$/i, ''));
    const statusInfo = humanizeResearchStatus(c.research_status);
    // Join against SQLite tasks for readable bilingual title!
    const matchedTask = sourceTasks.map(id => tasksById.get(id)).find(Boolean);
    const displayTitle = matchedTask?.title || prettifyKey(key);
    const signal = cleanTextLine(c.signal_and_limit || '', 260);
    const action = cleanTextLine(c.action || c.next_step || '', 200);
    const unlock = cleanTextLine(c.target_or_unlock || '', 200);
    const stopOrRedirect = cleanTextLine(c.stop_or_redirect || '', 200);
    const frozenVerdict = cleanTextLine(c.frozen_verdict || '', 120);
    const verifiedDate = fmtIsoDate(c.last_verified_utc || c.as_of);
    const links = c.pr_url ? [{label: '关联 PR', url: String(c.pr_url)}] : [];

    const details = [
      `策略方向: ${displayTitle}`,
      `Key: ${key}`,
      `研究状态: ${statusInfo.label}`,
      sourceTasks.length ? `来源任务: ${sourceTasks.join(', ')}` : null,
      frozenVerdict ? `阶段裁定: ${frozenVerdict}` : null,
      signal ? `\n关键发现与限制:\n${c.signal_and_limit}` : null,
      action ? `\n下一步动作:\n${c.action || c.next_step}` : null,
      unlock ? `\n解锁 / 晋级条件:\n${c.target_or_unlock}` : null,
      stopOrRedirect ? `\n止损 / 转向边界:\n${c.stop_or_redirect}` : null,
      `最近核验: ${verifiedDate}`
    ].filter(Boolean).join('\n');

    candidateTableRows.push({
      id: `cand-row:${key}`,
      group: statusInfo.label,
      tone: statusInfo.tone,
      tags: {
        research_status: statusInfo.label,
        tier: statusInfo.tier
      },
      _rank: statusInfo.rank,
      _date: verifiedDate,
      name: displayTitle.slice(0, 110),
      status: statusInfo.short,
      source: sourceTasks.slice(0, 3).join(', ') || '-',
      signal: cleanTextLine(signal || action || frozenVerdict || '-', 140),
      next_step: cleanTextLine(unlock || action || '-', 120),
      verified: verifiedDate,
      title: displayTitle,
      details,
      links
    });

    // Skip adding to Stage-0 kanban if already actively running in Stage-1 / Stage-2 / Adopted
    const alreadyActive = sourceTasks.some(id => activeOrAdoptedTaskIds.has(id));
    if (alreadyActive) continue;

    // Pure WEAK + NO_PROMOTION candidates belong in Eliminated (if not already represented there)
    if (String(c.research_status ?? '').toUpperCase() === 'WEAK') {
      const alreadyElim = sourceTasks.some(id => eliminatedTaskIds.has(id));
      if (!alreadyElim) {
        cols.eliminated.push({
          id: `cand-elim:${key}`,
          title: displayTitle,
          subtitle: cleanTextLine(signal || action || frozenVerdict || '弱信号，无晋级依据', 180),
          badge: `${sourceTasks[0] || key.slice(0, 16)} · 弱信号淘汰`,
          tone: 'danger',
          meta: verifiedDate,
          tags: {focus: ['精简聚焦', '全部含缺数据']},
          metrics: [{label: '状态', value: 'WEAK'}],
          details,
          links
        });
      }
      continue;
    }

    const isHighSignal = statusInfo.rank <= 2; // QUALIFIED / PROMISING_SHORT / MIXED
    stage0Items.push({
      _rank: statusInfo.rank,
      _date: verifiedDate,
      card: {
        id: `cand:${key}`,
        title: displayTitle,
        subtitle: cleanTextLine(signal || action || unlock || frozenVerdict || '等待数据/触发条件核验', 180),
        badge: statusInfo.label,
        tone: statusInfo.tone,
        meta: sourceTasks[0] ? `${sourceTasks[0]} · ${verifiedDate}` : verifiedDate,
        tags: {focus: isHighSignal ? ['精简聚焦', '全部含缺数据'] : ['全部含缺数据']},
        metrics: [
          ...(sourceTasks.length ? [{label: '来源', value: sourceTasks.slice(0, 2).join('/')}] : []),
          ...(unlock ? [{label: '解锁', value: unlock.slice(0, 32)}] : [])
        ],
        details,
        links
      }
    });
  }

  stage0Items.sort((a, b) => (a._rank !== b._rank ? a._rank - b._rank : b._date.localeCompare(a._date)));
  cols.stage0 = stage0Items.map(x => x.card);

  candidateTableRows.sort((a, b) => (a._rank !== b._rank ? a._rank - b._rank : b._date.localeCompare(a._date)));
  const cleanCandidateRows = candidateTableRows.map(({_rank, _date, ...rest}) => rest);

  const highSignalCandCount = stage0Items.filter(x => x._rank <= 2).length;
  const blockedCandCount = stage0Items.filter(x => x._rank === 3).length;
  const gameday = humanizeGamedayStatus(monitorState);
  const openCount = (inbox.open_decisions?.length ?? 0) + (inbox.pending_completions?.length ?? 0);

  const buildPolyRaw = (scale) => ({
    schema_version: 1,
    project_id: projectId,
    project_name: 'Polymarket',
    updated_at: new Date().toISOString(),
    summary: `已采用/实盘 ${cols.adopted.length} · Stage-2 纸盘 ${cols.stage2.length} · Stage-1 进行中 ${cols.stage1.length} · 高潜力候选 ${highSignalCandCount}（缺数据 ${blockedCandCount}）· 已淘汰 ${cols.eliminated.length}`,
    views: [
      {
        id: 'poly-stages',
        title: '策略研究漏斗看板',
        blocks: [
          {
            type: 'kpi_strip',
            items: [
              {label: '已采用 / 实盘', value: String(cols.adopted.length), sub: '经采用核验生效', tone: 'success'},
              {label: 'Stage-2 隔离纸盘', value: String(cols.stage2.length), sub: '前向零资金验证中', tone: 'accent'},
              {label: 'Stage-1 进行中', value: String(cols.stage1.length), sub: '离线探索 / 仓位验证', tone: 'info'},
              {label: '高潜力候选', value: String(highSignalCandCount), sub: `另有 ${blockedCandCount} 条缺数据待解锁`, tone: 'warning'},
              {label: '已淘汰 / 否决', value: String(cols.eliminated.length), sub: '已与采用策略完全分离', tone: 'danger'},
              {label: '赛中值守', value: gameday.value, sub: gameday.sub || `待决 ${openCount} 项`, tone: gameday.tone}
            ]
          },
          {
            type: 'kanban',
            title: '各阶段策略研究（默认「精简聚焦」隐藏缺数据阻塞候选，切换「全部含缺数据」可看全量）',
            filters: [
              {key: 'focus', label: '候选范围', mode: 'pills', include_all: false, default: '精简聚焦', values: ['精简聚焦', '全部含缺数据']}
            ],
            columns: [
              {id: 'stage0', title: '候选与待解锁 (Stage-0)', tone: 'warning', items: sliceByScale(cols.stage0, scale, 75)},
              {id: 'stage1', title: 'Stage-1 离线探索', tone: 'info', items: sliceByScale(cols.stage1, scale, 50)},
              {id: 'stage2', title: 'Stage-2 隔离纸盘', tone: 'accent', items: sliceByScale(cols.stage2, scale, 50)},
              {id: 'adopted', title: '已采用 / 实盘生效', tone: 'success', items: sliceByScale(cols.adopted, scale, 50)},
              {id: 'eliminated', title: '已淘汰 / 否决', tone: 'danger', items: sliceByScale(cols.eliminated, scale, 50)}
            ]
          }
        ]
      },
      {
        id: 'poly-candidates',
        title: `研究候选池明细 (${cleanCandidateRows.length})`,
        blocks: [
          {
            type: 'grouped_table',
            title: '研究跟进候选池（已关联双语标题、信号指标、下一步与解锁条件）',
            group_by: 'research_status',
            filters: [
              {
                key: 'research_status',
                label: '研究状态',
                mode: 'pills',
                values: ['达标 (QUALIFIED)', '有潜力 (PROMISING)', '信号混合 (MIXED)', '缺数据待解锁', '弱信号 (WEAK)']
              }
            ],
            searchable: true,
            columns: [
              {key: 'name', label: '策略 / 研究方向'},
              {key: 'status', label: '状态'},
              {key: 'source', label: '来源任务'},
              {key: 'signal', label: '关键发现与限制'},
              {key: 'next_step', label: '下一步 / 解锁条件'},
              {key: 'verified', label: '核验日期'}
            ],
            rows: sliceByScale(cleanCandidateRows, scale, 500)
          }
        ]
      },
      {
        id: 'poly-table',
        title: '全量任务与工程台账',
        blocks: [
          {
            type: 'grouped_table',
            title: '策略实验与工程运维全量台账（按归类筛选）',
            group_by: 'category',
            filters: [
              {key: 'category', label: '归类', mode: 'pills', values: ['已采用 / 实盘', 'Stage-2 纸盘', 'Stage-1 进行中', '已淘汰 / 否决', '工程与运维', '其他研究结案']},
              {key: 'state_zh', label: '任务状态', mode: 'pills', values: ['进行中', '已结案']}
            ],
            searchable: true,
            columns: [
              {key: 'task_id', label: '任务'},
              {key: 'title', label: '标题 / 策略'},
              {key: 'disposition', label: '裁定 / 状态'},
              {key: 'summary', label: '核心结论'},
              {key: 'date', label: '日期'}
            ],
            rows: sliceByScale(allTaskRows, scale, 500)
          }
        ]
      }
    ]
  });

  return fitDashboardWithinBudget(buildPolyRaw);
}

// ============================================================================
// 4. Invest Dashboard (Allowlisted Portfolio + Opportunities Backlog)
// ============================================================================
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

// ============================================================================
// 5. Personal Apps Dashboard (Structured Markdown Table & List Parser for APPS.md)
// ============================================================================
function stripInlineMarkdown(s) {
  return String(s ?? '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMarkdownLinks(s) {
  const out = [];
  const seen = new Set();
  const str = String(s ?? '');
  for (const m of str.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g)) {
    const url = m[2];
    if (!seen.has(url)) {
      seen.add(url);
      out.push({label: stripInlineMarkdown(m[1]).slice(0, 48) || '链接', url});
    }
  }
  for (const m of str.matchAll(/(?<![(\w])https?:\/\/[^\s|)`>]+/g)) {
    const url = m[0].replace(/[.,;]+$/, '');
    if (!seen.has(url)) {
      seen.add(url);
      out.push({label: url.replace(/^https?:\/\//, '').slice(0, 48), url});
    }
  }
  return out.slice(0, 4);
}

function splitMdTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += s[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function stripFencedCodeBlocks(mdText) {
  const out = [];
  let inFence = false;
  for (const line of String(mdText ?? '').split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

function isMdTableSeparator(line) {
  const cells = splitMdTableRow(line);
  return cells.length >= 2 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

function cleanSectionTitle(raw) {
  return stripInlineMarkdown(raw)
    .replace(/^\d+\.\s*/, '')
    .replace(/[（(][^）)]*初稿[^）)]*[）)]/g, '')
    .trim();
}

export function generatePersonalAppsDashboard({projectRoot, instanceRoot, projectId = 'personal-apps'}) {
  const inbox = readJsonSafe(join(instanceRoot, 'decision-inbox.json')) ?? {};
  const appsMdPath = join(projectRoot, 'APPS.md');
  const rows = [];
  const categoryCounts = new Map();

  if (existsSync(appsMdPath)) {
    // Strip fenced code blocks BEFORE splitting sections so a `##` heading inside ```bash never creates a bogus section!
    const cleanMd = stripFencedCodeBlocks(readFileSync(appsMdPath, 'utf8'));
    const sections = cleanMd.split(/^##\s+/m).slice(1);
    let idx = 0;
    for (const sec of sections) {
      const lines = sec.split('\n');
      const rawSecName = (lines[0] ?? '').trim();
      const category = cleanSectionTitle(rawSecName) || '其他应用';
      const cleanLines = lines.slice(1);
      const consumedLineIdx = new Set();

      // 1) Parse Markdown tables inside this section
      for (let i = 0; i < cleanLines.length; i++) {
        const line = cleanLines[i].trim();
        if (!line.includes('|') || i + 1 >= cleanLines.length || !isMdTableSeparator(cleanLines[i + 1])) continue;
        const headers = splitMdTableRow(line).map(h => stripInlineMarkdown(h).toLowerCase());
        const findCol = patterns => headers.findIndex(h => patterns.some(p => h.includes(p)));
        const appCol = Math.max(0, findCol(['app', '应用', '软件', 'name', '工具']));
        const purposeCol = findCol(['purpose', '用途', '功能', 'description', '说明']);
        const sourceCol = findCol(['source', 'remote', 'install', 'path', '来源', '路径', '仓库']);
        const notesCol = findCol(['maintenance', 'backup', 'notes', '维护', '备份', '备注']);

        consumedLineIdx.add(i);
        consumedLineIdx.add(i + 1);
        i += 2; // skip header + separator
        while (i < cleanLines.length && cleanLines[i].trim().includes('|')) {
          consumedLineIdx.add(i);
          const rowLine = cleanLines[i].trim();
          if (!rowLine || isMdTableSeparator(rowLine)) { i++; continue; }
          const rawCells = splitMdTableRow(rowLine);
          const appName = stripInlineMarkdown(rawCells[appCol] ?? '');
          if (appName && appName !== '-') {
            const purpose = purposeCol >= 0 ? stripInlineMarkdown(rawCells[purposeCol] ?? '') : '';
            const sourceParts = [];
            for (let c = 0; c < rawCells.length; c++) {
              if (c === appCol || c === purposeCol || c === notesCol) continue;
              const val = stripInlineMarkdown(rawCells[c] ?? '');
              if (val && val !== '-') sourceParts.push(val);
            }
            const source = sourceCol >= 0
              ? (sourceParts.length > 0 ? sourceParts.join(' · ') : stripInlineMarkdown(rawCells[sourceCol] ?? ''))
              : sourceParts.join(' · ');
            const notes = notesCol >= 0 ? stripInlineMarkdown(rawCells[notesCol] ?? '') : '';
            const details = headers
              .map((h, ci) => {
                const v = stripInlineMarkdown(rawCells[ci] ?? '');
                return v ? `${h}: ${v}` : null;
              })
              .filter(Boolean)
              .join('\n');
            const links = extractMarkdownLinks(rowLine);
            rows.push({
              id: `app-${++idx}`,
              group: category,
              category,
              tags: {category: [category]},
              cells: {
                app: appName.slice(0, 80),
                purpose: (purpose || '-').slice(0, 140),
                source: (source || '-').slice(0, 120),
                notes: (notes || '-').slice(0, 140)
              },
              details: details.slice(0, 2000),
              links
            });
            categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
          }
          i++;
        }
        i--; // outer loop increments
      }

      // 2) Parse categorized bullets (`- **分组**: App1、App2` or plain `- App: desc`) on all remaining non-table lines
      for (let li = 0; li < cleanLines.length; li++) {
        if (consumedLineIdx.has(li)) continue;
        const trimmed = cleanLines[li].trim();
        if (!trimmed || /^#+\s/.test(trimmed) || trimmed.startsWith('>')) continue;
        const mBold = trimmed.match(/^(?:[-*]\s+)?\*\*([^*]+)\*\*\s*[:：]\s*(.+)$/);
        if (mBold) {
          const subLabel = stripInlineMarkdown(mBold[1]);
          const rawList = mBold[2];
          const cleanList = stripInlineMarkdown(rawList);
          if (!cleanList) continue;
          const itemCount = cleanList.split(/[、,，/]/).map(s => s.trim()).filter(Boolean).length;
          rows.push({
            id: `app-${++idx}`,
            group: category,
            category,
            tags: {category: [category]},
            cells: {
              app: subLabel.slice(0, 80),
              purpose: cleanList.slice(0, 180),
              source: `${itemCount} 款应用`,
              notes: '-'
            },
            details: `${category} · ${subLabel}\n${cleanList}`.slice(0, 2000),
            links: extractMarkdownLinks(rawList)
          });
          categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
          continue;
        }
        const mBullet = trimmed.match(/^[-*]\s+(.+)$/);
        if (mBullet) {
          const clean = stripInlineMarkdown(mBullet[1]);
          if (!clean) continue;
          const parts = clean.split(/\s*[:：—–-]\s+/);
          const appName = parts[0] || clean;
          const purpose = parts.slice(1).join(' — ') || '-';
          rows.push({
            id: `app-${++idx}`,
            group: category,
            category,
            tags: {category: [category]},
            cells: {
              app: appName.slice(0, 80),
              purpose: purpose.slice(0, 160),
              source: '-',
              notes: '-'
            },
            details: clean.slice(0, 2000),
            links: extractMarkdownLinks(mBullet[1])
          });
          categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
        }
      }
      // Note: pure fenced-code reference sections (e.g. Homebrew Cask install snippet) are intentionally skipped from app rows!
    }
  }

  const categories = [...categoryCounts.keys()];
  const kpiItems = [
    {label: '清单条目', value: String(rows.length), sub: `${categories.length} 个分组`, tone: 'accent'},
    ...categories.slice(0, 3).map((cat, i) => ({
      label: cat.slice(0, 14),
      value: String(categoryCounts.get(cat) ?? 0),
      tone: i === 0 ? 'success' : (i === 1 ? 'info' : 'neutral')
    })),
    {label: '待决卡片', value: String(inbox.open_decisions?.length ?? 0), tone: (inbox.open_decisions?.length ?? 0) > 0 ? 'warning' : 'neutral'}
  ];

  const raw = {
    schema_version: 1,
    project_id: projectId,
    project_name: 'Personal Apps',
    updated_at: new Date().toISOString(),
    summary: `APPS.md 已解析 ${rows.length} 条（${categories.length} 个分组）· 待决 ${inbox.open_decisions?.length ?? 0} 项`,
    views: [{
      id: 'apps-list',
      title: '应用维护一览',
      blocks: [
        {type: 'kpi_strip', items: kpiItems},
        {
          type: 'grouped_table',
          title: 'APPS.md 应用清单',
          group_by: 'category',
          searchable: true,
          filters: categories.length > 1 ? [{
            key: 'category',
            label: '分类',
            mode: 'pills',
            include_all: true,
            values: categories
          }] : [],
          columns: [
            {key: 'app', label: '应用 / 类别'},
            {key: 'purpose', label: '用途 / 清单'},
            {key: 'source', label: '来源 / 安装路径'},
            {key: 'notes', label: '维护与备注'}
          ],
          rows
        }
      ]
    }]
  };
  return validateAndSanitizeDashboard(raw).dashboard;
}

// ============================================================================
// 6. House Dashboard (collector-state.json + short-lived read-only house.db)
// ============================================================================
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
