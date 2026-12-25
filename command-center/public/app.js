import {restoreDecisionSelection, decisionVersion, reconcileRows, inDecisionStatus, ossRepository, ossQueue, nudgeBlockLabel, noteIsQuestion, nudgeErrorStatus, nudgeSkipReason, mobileColumns, projectSnapshot, queueScope, queueTotal, initialSession, textRenderer, cardKey, releasePosting, submissionUncertain} from './dashboard.js';

// Upgrade only visible message text when Markdown arrives after the first render.
let {blocks, markdown, plainMarkdown, replySections} = textRenderer;
import('./markdown.js').then(renderer => {
  ({blocks, markdown, plainMarkdown, replySections} = renderer);
  for (const node of document.querySelectorAll('.md-plain')) {
    const classes = [...node.classList].filter(c => c !== 'md' && c !== 'md-plain');
    node.replaceWith(markdown(node.textContent, classes.join(' ')));
  }
}).catch(() => { /* Remain in plain text mode. */ });

const state = {
  csrfToken: null,
  selectedProject: 'all', // 'all' or project.id
  activeTab: 'decisions', // 'decisions' | 'dashboard' | 'submissions'
  ossRepo: '',
  decisionFilter: 'all', // 'all' | 'submittable' | 'read_only' | 'in_flight'
  search: '',
  projects: [],
  allDecisions: [],
  answers: [],
  reports: [],
  answerHistory: null,
  answerScope: null,
  replyDisclosure: new Map(),
  progress: null,
  asking: new Set(),
  openChats: new Set(),
  chatLists: new Set(),
  foldedChats: new Set(),
  dashboards: new Map(),
  dashboardSearchOpen: false,
  dashboardErrors: new Set(),
  dashboardSync: new Map(),
  dashboardViews: new Map(),
  expandedFilters: new Set(),
  collapsedGroups: new Set(),
  boardLayouts: new Map(),
  boardStages: new Map(),
  submissions: [],
  activeDashViewIdx: 0,
  kanbanFilters: {},
  tableFilters: {},
  tableGroupBy: {},
  // Map of `${project_id}::${event_key}` -> { project_id, event_key, presentation_digest, choice_num, note, edited_draft }
  selections: new Map(),
  posting: new Map(),
  // Preserves user draft edits and note edits made before clicking an option pill.
  draftEdits: new Map(),
  noteEdits: new Map(),
  pendingRenderMain: false,
  expandedCards: new Set(),
  openSources: new Set(),
  oauthConfigured: false,
  serverTime: null,
  // Cross-Project Blocking & Waiting Monitor state
  waitingSummary: null,
  waitingData: null,
  waitingDataScope: null,
  waitingError: null,
  waitingFilter: 'attention', // 'attention' | category | 'all'
  waitingHideReadonly: true,
  waitingSort: 'urgency', // 'urgency' | 'oldest' | 'recent'
  waitingExpanded: new Set(),
  waitingComposerOpen: new Set(),
  waitingDrafts: new Map(),
  waitingActionIds: new Map(),
  waitingConfirmSettle: new Set(),
  waitingBusy: new Set(),
  batch: null,
  foldedLanes: new Set(),
  expandedRows: new Set(),
  waitingRequestSeq: 0,
  waitingLoading: false,
  waitingRefreshing: false,
  refreshTimer: null,
  lastStripProject: null,
  lastRenderScope: null
};

function safeHref(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('t3-thread://v2/')) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString();
  } catch {}
  return null;
}

function waitingKey(item) {
  return `${item.project_id}::${item.thread_id}`;
}

function genClientActionId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `act-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function fmtAgeHours(hours) {
  if (hours === null || hours === undefined || !Number.isFinite(Number(hours))) return '未知';
  const h = Number(hours);
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} 分钟`;
  if (h < 48) return `${h.toFixed(1).replace(/\.0$/, '')} 小时`;
  const days = h / 24;
  return `${days.toFixed(1).replace(/\.0$/, '')} 天`;
}

const $ = id => document.getElementById(id);

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, String(v));
  }
  for (const c of Array.isArray(children) ? children : [children]) {
    if (c === null || c === undefined || c === false) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

function showToast(msg, ms = 3200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), ms);
}

async function api(path, {method = 'GET', body = null} = {}) {
  const headers = {};
  if (body !== null) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && state.csrfToken) headers['X-CC-CSRF'] = state.csrfToken;
  const resp = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body !== null ? JSON.stringify(body) : undefined
  });
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401) {
    showAuthGate();
    throw new Error('unauthorized');
  }
  if (!resp.ok) {
    const err = new Error(data.error || `HTTP ${resp.status}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

function fmtTime(ts) {
  if (!ts) return '未同步';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? String(ts) : d.toLocaleTimeString('zh-CN', {hour12: false});
}

function readOnlyLabel(reason) {
  const map = {
    service_signal_v1_use_hub: '服务信号卡 · 请前往 Hub 处理',
    signal_or_cross_thread_use_hub: '跨线程/公司信号卡 · 请前往 Hub 处理',
    bundled_routing_targets_use_hub: '维护聚合卡 · 请前往 Hub 处理',
    native_upgrade_proof_required: '工作流升级卡 · 需在 T3 原生回复授权',
    upgrade_missing_target_commit: '升级卡缺少目标版本 commit · 仅预览',
    missing_owner: '缺少规范 owner · 仅预览',
    stale_web_card: '来源已更新，等待 Hub 重新整理后再提交',
    invalid_card: '卡片格式不完整 · 仅预览',
    not_in_open_queues: '卡片已不在待决队列 · 仅预览'
  };
  if (typeof reason === 'string' && reason.startsWith('conflicting_active_presentation:')) {
    return '卡片与 Hub 当前展示版本冲突 · 请刷新核对';
  }
  if (typeof reason === 'string' && reason.startsWith('invalid_presentation:')) {
    return '卡片展示结构不完整 · 仅预览';
  }
  return map[reason] || `仅预览 (${reason || 'read_only'})`;
}

function syncThemeColor() {
  const meta = $('meta-theme-color');
  if (!meta) return;
  meta.setAttribute('content', document.body.classList.contains('light') ? '#f5f5fa' : '#090a0f');
}

function toggleTheme() {
  document.body.classList.toggle('light');
  try {
    localStorage.setItem('cc-theme', document.body.classList.contains('light') ? 'light' : 'dark');
  } catch { /* Storage is optional. */ }
  syncThemeColor();
}

function isMobileViewport() {
  return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 900px)').matches;
}

function syncMobileScrollLock() {
  const sidebarOpen = Boolean($('sidebar')?.classList.contains('open'));
  const drawerOpen = Boolean($('detail-drawer') && !$('detail-drawer').classList.contains('hidden'));
  const locked = sidebarOpen || drawerOpen;
  document.documentElement.classList.toggle('mobile-scroll-lock', locked);
  document.body.classList.toggle('mobile-scroll-lock', locked);
}

function openMobileSidebar() {
  const sb = $('sidebar');
  const bd = $('sidebar-backdrop');
  const btn = $('btn-mobile-menu');
  if (sb) sb.classList.add('open');
  if (bd) {
    bd.classList.remove('hidden');
    bd.setAttribute('aria-hidden', 'false');
  }
  if (btn) btn.setAttribute('aria-expanded', 'true');
  syncMobileScrollLock();
}

function closeMobileSidebar() {
  const sb = $('sidebar');
  const bd = $('sidebar-backdrop');
  const btn = $('btn-mobile-menu');
  if (sb) sb.classList.remove('open');
  if (bd) {
    bd.classList.add('hidden');
    bd.setAttribute('aria-hidden', 'true');
  }
  if (btn) btn.setAttribute('aria-expanded', 'false');
  syncMobileScrollLock();
}

function showAuthGate() {
  $('boot-status').classList.add('hidden');
  // Never reuse controls or their captured selections across logins.
  state.posting.clear();
  state.selections.clear();
  state.noteEdits.clear();
  state.draftEdits.clear();
  state.openSources.clear();
  state.expandedCards.clear();
  state.allDecisions = [];
  state.pendingRenderMain = false;
  $('content').replaceChildren();
  $('content').style.marginBlock = '';
  $('submit-bar').classList.add('hidden');
  overviewSeq++;
  clearProgress();
  stopNudges();
  state.batch = null;
  state.answers = [];
  state.ossRepo = '';
  state.answerHistory = null;
  state.answerScope = null;
  state.replyDisclosure.clear();
  closeMobileSidebar();
  closeDrawer();
  document.body.classList.remove('has-submit-bar');
  $('app-shell').classList.add('hidden');
  $('auth-gate').classList.remove('hidden');
  $('login-password').focus();
}

function showAppShell() {
  $('boot-status').classList.add('hidden');
  $('auth-gate').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
}

const isUnreadReport = r => r.read_at == null && !r.history_only;

let overviewSeq = 0;
async function loadOverview({forceDashboards = false} = {}) {
  const seq = ++overviewSeq;
  const history = state.activeTab === 'decisions' && state.decisionFilter === 'answers';
  const reportHistory = state.decisionFilter === 'reports';
  let data;
  try {
    data = await api(history ? '/api/overview?progress_history=1' :
      reportHistory ? '/api/overview?report_history=1&report_archive=1' : '/api/overview');
  } catch (err) {
    if (seq === overviewSeq) {
      const anchors = captureDecisionView();
      clearProgress();
      // An unsuccessful refresh also invalidates cached native data off-tab.
      state.answers = state.answers.filter(r=>r.source!=='hub');
      state.answerHistory = null;
      for (const card of state.allDecisions) {
        card.replies = (card.replies || []).filter(r=>r.source!=='hub');
        delete card.prior_reply_count;
      }
      updateDecisionsBadge();
      if (anchors && !$('app-shell').classList.contains('hidden')) {
        renderMain(anchors);
      }
    }
    throw err;
  }
  if (seq !== overviewSeq) return;
  const anchors = captureDecisionView();
  // In the pending view the new authorized feed replaces the old one in a
  // single render, including while editing. Never cache private report nodes.
  if (!anchors || document.activeElement?.dataset?.composing) clearProgress();
  state.progress = data.progress ?? null;
  state.projects = data.projects || [];
  for (const id of state.dashboards.keys()) {
    if (!state.projects.some(p => p.id === id && p.has_dashboard)) {
      state.dashboards.delete(id);
      state.dashboardSync.delete(id);
    }
  }
  state.allDecisions = data.all_decisions || [];
  state.answers = data.answers || [];
  state.answerHistory = data.answer_history ?? null;
  state.reports = data.reports || [];
  state.waitingSummary = data.waiting_summary ?? null;
  state.oauthConfigured = Boolean(data.oauth_configured);
  state.serverTime = data.server_time;
  updateDecisionsBadge();
  updateWaitingBadge();
  const anyTransportMissing = state.projects.some(p => !p.transport_ready);
  for (const connectBtn of [$('btn-connect-t3'), $('btn-mobile-connect-t3')]) {
    if (!connectBtn) continue;
    if (anyTransportMissing && state.oauthConfigured) connectBtn.classList.remove('hidden');
    else connectBtn.classList.add('hidden');
  }
  // Prune selections and draft edits whose card vanished, lost draft, or changed digest.
  const liveByKey = new Map(state.allDecisions.map(c => [cardKey(c), c]));
  for (const [k, sel] of [...state.selections.entries()]) {
    const live = liveByKey.get(k);
    if (!live || live.read_only || live.presentation_digest !== sel.presentation_digest ||
        (sel.recheck_id && sel.recheck_id!==live.recheck_id) ||
        (live.submission && ['reserved', 'sending', 'dispatched', 'unknown'].includes(live.submission.status))) {
      state.selections.delete(k);
    }
  }
  for (const [k, draftEntry] of [...state.draftEdits.entries()]) {
    const live = liveByKey.get(k);
    if (!live || live.read_only || !live.draft || live.presentation_digest !== draftEntry.digest) {
      state.draftEdits.delete(k);
    }
  }
  // Recover the exact server-side edit after a pre-send failure or reload.
  // Never select a choice, or overwrite newer typing in this tab.
  for (const [key, card] of liveByKey) {
    const draft = card.submission?.recoverable_draft;
    if (typeof draft === 'string' && card.draft && !card.read_only && !state.draftEdits.has(key)) {
      state.draftEdits.set(key, {digest: card.presentation_digest, text: draft});
    }
  }
  for (const [k, noteEntry] of [...state.noteEdits.entries()]) {
    const live = liveByKey.get(k);
    if (!live || live.read_only || live.presentation_digest !== noteEntry.digest ||
        (live.submission && ['reserved', 'sending', 'dispatched', 'unknown'].includes(live.submission.status))) {
      state.noteEdits.delete(k);
    }
  }
  renderNav();
  // Never destroy DOM / steal keyboard focus while user is actively typing a note or editing a draft!
  const activeEl = document.activeElement;
  const isTypingInContent = activeEl && $('content')?.contains(activeEl) &&
    (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA');
  if (isTypingInContent && !anchors) {
    state.pendingRenderMain = true;
    renderSubmitBar();
  } else {
    state.pendingRenderMain = false;
    renderMain(anchors);
  }
  $('sync-status').textContent = `最近同步 ${fmtTime(Date.now())}`;
  // Warm all project dashboards quietly in the background so switching to「项目看板」is instant!
  const loads = preloadDashboards(forceDashboards);
  if (forceDashboards) await loads;
}

const dashInFlight = new Map();

async function loadDashboard(projectId, force = false) {
  if (!projectId || projectId === 'all') return null;
  const sync = state.projects.find(project => project.id === projectId)?.synced_at;
  const current = dashInFlight.get(projectId);
  if (!force && current && current.sync === sync) return current.promise;
  // A manual sync or a new snapshot supersedes any older request, even on failure.
  const request = {sync};
  const p = api(`/api/projects/${encodeURIComponent(projectId)}/dashboard`)
    .then(data => {
      if (dashInFlight.get(projectId) !== request) return null;
      if (data.project_id !== projectId) throw new Error('dashboard_project_mismatch');
      if (!state.projects.some(x => x.id === projectId && x.has_dashboard)) return null;
      state.dashboardErrors.delete(projectId);
      state.dashboardSync.set(projectId, data.synced_at);
      state.dashboards.set(projectId, data.dashboard ?? null);
      return data.dashboard;
    })
    .catch(err => {
      if (dashInFlight.get(projectId) !== request) return null;
      state.dashboardErrors.add(projectId);
      state.dashboards.delete(projectId);
      throw err;
    })
    .finally(() => {
      if (dashInFlight.get(projectId) !== request) return;
      dashInFlight.delete(projectId);
      if (state.activeTab === 'dashboard' && ['all', projectId].includes(state.selectedProject)) renderMain();
    });
  request.promise = p;
  dashInFlight.set(projectId, request);
  return await p;
}

function preloadDashboards(force = false) {
  const loads = [];
  for (const p of state.projects) {
    const visible = state.activeTab === 'dashboard' && ['all', p.id].includes(state.selectedProject);
    const stale = state.dashboardSync.get(p.id) !== p.synced_at;
    if (p.has_dashboard && (!state.dashboards.has(p.id) || (visible && (force || stale)))) {
      loads.push(loadDashboard(p.id, force && visible));
    }
  }
  return Promise.allSettled(loads);
}

function formatBadgeCount(n) {
  return n > 99 ? '99+' : String(n);
}

function updateDecisionsBadge() {
  const mBadge = $('mobile-decisions-badge');
  if (!mBadge) return;
  const count = state.selectedProject === 'all'
    ? state.allDecisions.length
    : state.allDecisions.filter(c => c.project_id === state.selectedProject).length;
  const unread = state.reports.filter(isUnreadReport).length + state.answers.length + (state.progress?.answers.filter(r => !r.read_at).length || 0);
  const tab = $('answers-count');
  if (tab) {
    tab.classList.toggle('hidden', !unread);
    tab.textContent = unread ? `${formatBadgeCount(unread)} 未读` : '';
  }
  // A pending event already occupies one place in the feed. Only count
  // additional, closed conversations once, regardless of the number of turns.
  const pending = new Set(state.allDecisions.map(cardKey));
  const closed = new Set(state.answers.map(cardKey).filter(key=>!pending.has(key)));
  const extra = unread - state.answers.length + closed.size;
  if (count > 0 || extra) {
    mBadge.textContent = formatBadgeCount(count + extra);
    mBadge.className = 'mobile-tab-badge';
  } else {
    mBadge.className = 'mobile-tab-badge hidden';
  }
}

function updateWaitingBadge() {
  const badge = $('waiting-tab-badge');
  const mBadge = $('mobile-waiting-badge');
  const ws = state.waitingSummary;
  if (!ws) {
    if (badge) badge.classList.add('hidden');
    if (mBadge) mBadge.className = 'mobile-tab-badge hidden';
    return;
  }
  const scoped = state.selectedProject !== 'all' && ws.by_project?.[state.selectedProject]
    ? ws.by_project[state.selectedProject]
    : ws;
  const stuck = Number(scoped?.stuck_count ?? 0);
  const attn = Number(scoped?.attention_count ?? 0);
  if (stuck > 0) {
    if (badge) {
      badge.textContent = String(stuck);
      badge.className = 'tab-badge hot';
      badge.title = `${stuck} 个任务疑似死等 / 异常停滞`;
    }
    if (mBadge) {
      mBadge.textContent = formatBadgeCount(stuck);
      mBadge.className = 'mobile-tab-badge hot';
    }
  } else if (attn > 0) {
    if (badge) {
      badge.textContent = String(attn);
      badge.className = 'tab-badge';
      badge.title = `${attn} 个任务处于等待/阻塞状态`;
    }
    if (mBadge) {
      mBadge.textContent = formatBadgeCount(attn);
      mBadge.className = 'mobile-tab-badge';
    }
  } else {
    if (badge) badge.classList.add('hidden');
    if (mBadge) mBadge.className = 'mobile-tab-badge hidden';
  }
}

async function loadWaiting({refresh = false} = {}) {
  const reqId = ++state.waitingRequestSeq;
  const pid = state.selectedProject;
  if (refresh) state.waitingRefreshing = true;
  else state.waitingLoading = true;
  if (state.activeTab === 'waiting' && (state.waitingDataScope !== pid || !state.waitingData || refresh)) {
    const activeEl = document.activeElement;
    const typing = activeEl && $('content')?.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA');
    if (!typing) renderMain();
  }
  try {
    const data = refresh
      ? await api('/api/waiting/refresh', {method: 'POST', body: pid === 'all' ? {} : {project_id: pid}})
      : await api(pid === 'all' ? '/api/waiting' : `/api/waiting?project_id=${encodeURIComponent(pid)}`);
    // A scan also syncs the inbox. Refresh both queues from the server's
    // compact per-project summaries, even if the user left while scanning.
    const changed = data.projects?.some(p => {
      const prev = state.waitingSummary?.by_project?.[p.project_id];
      return p.synced_at !== prev?.synced_at || p.sync_error !== prev?.sync_error;
    });
    if (refresh || changed) await loadOverview().catch(() => {});
    if (reqId !== state.waitingRequestSeq) return null; // Drop stale response after project switch
    state.waitingData = data;
    state.waitingDataScope = pid;
    state.waitingError = null;
    const activeEl = document.activeElement;
    const isTypingInContent = activeEl && $('content')?.contains(activeEl) &&
      (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA');
    if (state.activeTab === 'waiting') {
      if (isTypingInContent) state.pendingRenderMain = true;
      else {
        state.pendingRenderMain = false;
        renderMain();
      }
    }
    return data;
  } catch (err) {
    if (reqId !== state.waitingRequestSeq) return null;
    // Never keep cards belonging to another project if the current scope fails to load!
    if (state.waitingDataScope !== pid) {
      state.waitingData = null;
    }
    state.waitingDataScope = pid;
    state.waitingError = err.message || 'waiting_load_failed';
    if (refresh) showToast(`扫描等待任务失败: ${err.message}`, 4500);
    return null;
  } finally {
    if (reqId === state.waitingRequestSeq) {
      state.waitingLoading = false;
      state.waitingRefreshing = false;
      if (state.activeTab === 'waiting') {
        const activeEl = document.activeElement;
        const typing = activeEl && $('content')?.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA');
        if (!typing) renderMain();
      }
    }
  }
}

function stopNudges() {
  if (state.batch) state.batch.stop = true;
}

function paintNudges() {
  if (state.activeTab !== 'waiting') return;
  if ($('content').contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA') {
    state.pendingRenderMain = true;
    return;
  }
  renderMain();
}

async function nudgeVisible(targets, scope) {
  if (!targets.length || state.batch?.running || state.waitingRefreshing || state.waitingError) return;
  const batch = {running: true, scope, total: targets.length, results: new Map(), stop: false};
  state.batch = batch;
  // Reserve all targets locally before the first await. No later filter change,
  // scan or navigation can add a target to this click.
  for (const item of targets) state.waitingBusy.add(waitingKey(item));
  paintNudges();
  try {
    for (const item of targets) {
      if (batch.stop || state.batch !== batch) break;
      let status, reason;
      try {
        const result = await api('/api/waiting/nudge-stuck', {
          method: 'POST',
          body: {project_id: item.project_id, thread_id: item.thread_id, expected_stuck_at: item.updated_at}
        });
        if (result.ok === true && result.status === 'completed') {
          status = result.replayed ? 'skipped' : 'sent';
          reason = result.replayed ? '此前已交 Hub' : '已交 Hub 核查';
        } else {
          status = 'check';
          reason = '投递中，请核对';
        }
      } catch (err) {
        status = nudgeErrorStatus(err);
        reason = status === 'check' ? '结果不确定，请核对线程' : humanizeWaitingActionError(err);
        if (err.status === 401 || err.status === 403 || !err.status) batch.stop = true;
      }
      batch.results.set(waitingKey(item), {status, reason, version: item.updated_at});
      paintNudges();
    }
  } finally {
    for (const item of targets) state.waitingBusy.delete(waitingKey(item));
    batch.running = false;
    if (state.batch === batch) {
      paintNudges();
      if (state.activeTab === 'waiting') await loadWaiting();
      await loadOverview().catch(() => {});
    }
  }
}

function renderNudgeBar(visible, projects) {
  const batch = state.batch;
  const candidates = visible.filter(it => it.category === 'stuck_dead_wait' &&
    (state.selectedProject === 'all' || it.project_id === state.selectedProject));
  const byProject = new Map(projects.map(p => [p.project_id, p]));
  const targets = [];
  const skips = new Map();
  for (const item of candidates) {
    const key = waitingKey(item);
    const result = batch?.results.get(key);
    const handled = result?.version === item.updated_at && result.status === 'sent';
    const reason = handled ? '已交 Hub' : nudgeSkipReason(item, byProject.get(item.project_id), state.waitingBusy.has(key));
    if (reason) skips.set(reason, (skips.get(reason) || 0) + 1);
    else targets.push(item);
  }
  const scope = state.projects.find(p => p.id === state.selectedProject)?.name || '全部项目';
  const label = [scope, state.waitingHideReadonly ? '不含只读审查' : '含只读审查',
    state.search.trim() ? '当前搜索结果' : null].filter(Boolean).join(' · ');
  const bar = el('section', {class: 'wake-desk' + (batch?.running ? ' running' : ''), 'aria-label': '批量交给 Hub 核查'}, [ribbon()]);
  if (batch) {
    const n = status => [...batch.results.values()].filter(r => r.status === status).length;
    const done = batch.results.size;
    const stopped = !batch.running && done < batch.total;
    const summary = [`已发 ${n('sent')}`, `跳过 ${n('skipped')}`, `失败 ${n('failed')}`, `待核对 ${n('check')}`];
    if (stopped) summary.push(`未发 ${batch.total - done}`);
    bar.appendChild(el('div', {class: 'wake-run'}, [
      el('div', {'aria-live': 'polite'}, [
        el('strong', {text: `${batch.running ? '逐项提交 Hub' : stopped ? '已停止' : '提交结束'}  ${done} / ${batch.total}`}),
        el('small', {text: batch.scope}),
        el('span', {text: summary.join(' · ')})
      ]),
      el('button', {class: 'btn ghost', type: 'button', disabled: batch.running && batch.stop,
        text: batch.running ? batch.stop ? '停止中…' : '停止后续' : '收起结果',
        onclick: () => {
          if (batch.running) stopNudges();
          else state.batch = null;
          paintNudges();
        }}),
      el('progress', {max: batch.total, value: done, 'aria-label': '提交进度'})
    ]));
    if (batch.running || (candidates.length && !targets.length)) return bar;
  }
  if (!candidates.length) return batch ? bar : null;
  const disabled = !targets.length || state.waitingRefreshing || Boolean(state.waitingError);
  const skipped = [...skips].map(([why, count]) => `${why} ${count}`).join(' · ');
  bar.appendChild(el('div', {class: 'wake-start'}, [
    el('div', {}, [
      el('strong', {text: `${candidates.length} 项疑似死等`}),
      el('small', {text: label}),
      skipped ? el('small', {text: skipped}) : null
    ]),
    targets.length ? el('button', {class: 'btn primary wake-all', type: 'button', disabled,
      text: `全部交给 Hub 核查 · ${targets.length}`, title: '逐条验证后交给各项目 Hub，仅限当前筛选中的疑似死等',
      onclick: () => nudgeVisible(targets, label)}) : null
  ]));
  return bar;
}

function humanizeWaitingActionError(err) {
  if (err.message?.startsWith('nudge_')) return nudgeBlockLabel(err.message);
  if (err.message === 'stuck_evidence_changed') return '状态或唤醒源已变化，或证据不全，已跳过';
  if (err.message === 'stuck_already_handled') return '已处理，未重复发送';
  const code = String(err?.message || '');
  if (code === 'pending_hub_decision_use_inbox') return '该线程有待你拍板的 Hub 决策卡，请点击「去待决中心」走签名决策通道';
  if (code === 'pending_hub_decision_unresolved') return '该项目存在未解析的 Hub 待决卡，为避免越过 Hub 授权已拒绝直发，请先在待决中心或 Hub 核对';
  if (code === 'invalid_inbox_structure' || code === 'fresh_inbox_unavailable') return '实时同步项目待决队列失败，已安全中止直发，请稍后重试';
  if (code === 'thread_currently_running') return '该线程刚刚已重新开始运行，无需重复唤醒';
  if (code === 'action_already_in_flight') return '该线程已有正在执行中的操作，请稍候';
  if (code === 'action_outcome_unknown_ack_required') return '该线程上次操作结果不确定，请先核对线程后点击「确认已人工核对」再继续';
  if (code === 'action_already_reconciled_new_id_required') return '上次人工核对的请求已归档，请重新点击发送以使用新请求编号';
  if (code === 'client_action_id_payload_mismatch') return '指令内容已修改，已切换新请求编号，请重新点击发送';
  if (code === 'sync_superseded_retry') return '检测到项目状态刚被更新，已安全中止本次发送，请核对后再重试';
  if (code === 'policy_changed_retry') return '项目策略刚发生变更，已安全拦截并刷新，请核对后再重试';
  if (code === 'transport_not_configured') return '尚未连接 T3 OAuth 授权，请先点击左下角「连接 T3」';
  if (code === 'message_requires_note') return '请输入要发送给 Owner 的指令内容';
  if (code === 'live_thread_read_failed') return '实时读取线程状态失败，请稍后重试';
  if (code.startsWith('thread_not_eligible:')) return `该线程当前不可操作 (${code.slice('thread_not_eligible:'.length)})`;
  if (code === 'action_dispatch_outcome_unknown' || code === 'organize_readback_unverified') {
    return '操作投递或回读结果不确定，已锁定防止重复发送；请打开线程核对后点击「确认已人工核对」';
  }
  return code || '操作失败';
}

async function runWaitingAction(item, action, {note = null, snoozeHours = 24} = {}) {
  const key = waitingKey(item);
  // Bind retry identity to immutable request payload `(item, action, note, snoozeHours)` so editing note or snooze duration NEVER reuses an old receipt!
  const actKey = `${key}::${action}::${note ?? ''}::${action === 'snooze' ? String(snoozeHours) : ''}`;
  if (state.waitingBusy.has(key)) return;
  let clientActionId = state.waitingActionIds.get(actKey);
  if (!clientActionId) {
    clientActionId = genClientActionId();
    state.waitingActionIds.set(actKey, clientActionId);
  }
  state.waitingBusy.add(key);
  renderMain();
  try {
    const res = await api('/api/waiting/action', {
      method: 'POST',
      body: {
        project_id: item.project_id,
        thread_id: item.thread_id,
        action,
        note,
        snooze_hours: snoozeHours,
        client_action_id: clientActionId
      }
    });
    // Require confirmed `ok === true && status === 'completed'` BEFORE showing success or clearing draft!
    if (res && res.ok === true && res.status === 'completed') {
      state.waitingActionIds.delete(actKey);
      state.waitingConfirmSettle.delete(key);
      if (action === 'message') {
        state.waitingDrafts.delete(key);
        state.waitingComposerOpen.delete(key);
      }
      const labels = {
        nudge: '已交项目 Hub 核查，收到结果后会更新此卡',
        message: '已将你的指令发给该线程 Owner',
        settle: '已将该线程标记为结案 (Settled)',
        snooze: `已静音 ${snoozeHours} 小时`,
        unsnooze: '已取消静音'
      };
      showToast(res.replayed ? `${labels[action] || '操作完成'}（已复用上次请求防重）` : (labels[action] || '操作完成'), 3600);
    } else {
      // e.g. 202 in_flight: preserve clientActionId AND draft!
      showToast('上次同名操作仍在执行中，请稍候刷新查看结果（已保留草稿）', 4200);
    }
    await Promise.all([loadWaiting({refresh: false}), loadOverview()]);
  } catch (err) {
    const status = Number(err?.status ?? 0);
    const code = String(err?.message || '');
    // Preserve clientActionId across uncertain network errors (!status), 5xx errors, and transient 409s
    // (`action_outcome_unknown_ack_required`, `thread_currently_running`, `sync_superseded_retry`) so retries stay idempotent!
    const preserveOn409 = code === 'action_outcome_unknown_ack_required' ||
      code === 'thread_currently_running' ||
      code === 'sync_superseded_retry';
    if (status >= 400 && status < 500 && !preserveOn409) {
      state.waitingActionIds.delete(actKey);
    }
    showToast(humanizeWaitingActionError(err), 5200);
    await loadWaiting({refresh: false}).catch(() => {});
  } finally {
    state.waitingBusy.delete(key);
    renderMain();
  }
}

async function ackUnknownWaitingAction(actionId, itemKey = null) {
  try {
    await api(`/api/waiting/actions/${encodeURIComponent(actionId)}/ack-unknown`, {method: 'POST'});
    // Rotate any cached retry IDs for this thread after explicit manual reconciliation so a fresh attempt gets a new ID
    if (itemKey) {
      for (const k of [...state.waitingActionIds.keys()]) {
        if (k.startsWith(`${itemKey}::`)) state.waitingActionIds.delete(k);
      }
    }
    showToast('已确认人工核对，解锁该线程操作');
    await loadWaiting({refresh: false});
  } catch (err) {
    showToast(`确认失败: ${err.message}`, 4000);
  }
}

async function loadSubmissions() {
  const data = await api('/api/submissions');
  state.submissions = data.submissions || [];
}

function selectProject(projectId, {scrollTop = true, skipIfSame = false} = {}) {
  if (skipIfSame && projectId === state.selectedProject) {
    closeMobileSidebar();
    return;
  }
  const reselect = state.selectedProject === projectId;
  if (!reselect) state.ossRepo = '';
  state.answerScope = null;
  state.selectedProject = projectId;
  state.waitingRequestSeq++;
  state.waitingLoading = state.waitingRefreshing = false;
  state.search = '';
  state.dashboardSearchOpen = false;
  state.waitingData = null;
  state.waitingDataScope = null;
  state.waitingError = null;
  if (reselect && projectId !== 'all' && state.activeTab === 'dashboard') {
    for (const key of state.foldedLanes) {
      if (JSON.parse(key)[0].startsWith(projectId + '::')) state.foldedLanes.delete(key);
    }
    for (const key of state.expandedRows) {
      if (JSON.parse(key)[0].startsWith(projectId + '::')) state.expandedRows.delete(key);
    }
    state.dashboardViews.delete(projectId);
    for (const map of [state.boardStages, state.boardLayouts, state.expandedFilters]) {
      for (const key of map.keys()) if (key.startsWith(projectId + '::')) map.delete(key);
    }
    for (const key of state.collapsedGroups) {
      if (JSON.parse(key)[0].startsWith(projectId + '::')) state.collapsedGroups.delete(key);
    }
    for (const filters of [state.kanbanFilters, state.tableFilters, state.tableGroupBy]) {
      for (const key of Object.keys(filters)) if (key.startsWith(projectId + '::')) delete filters[key];
    }
  }
  state.activeDashViewIdx = state.dashboardViews.get(projectId) ?? 0;
  closeMobileSidebar();
  updateDecisionsBadge();
  updateWaitingBadge();
  renderNav();
  renderMain();
  if (scrollTop) {
    window.scrollTo({top: 0, behavior: 'instant'});
  }
  if (state.activeTab === 'dashboard') {
    preloadDashboards(true);
  } else if (state.activeTab === 'waiting') {
    loadWaiting({refresh: false}).catch(() => {});
  }
}

async function switchTab(tabName) {
  state.activeTab = tabName;
  state.dashboardSearchOpen = false;
  state.search = '';
  closeMobileSidebar();
  // Render immediately from preloaded cache (0ms), then refresh quietly in background!
  renderMain();
  if (state.selectedProject === 'all') {
    $('mobile-project-strip').scrollLeft = 0;
  }
  window.scrollTo({top: 0, behavior: 'instant'});
  if (state.activeTab === 'decisions' && state.decisionFilter === 'answers') {
    loadOverview().catch(()=>{});
  } else if (state.activeTab === 'waiting') {
    loadWaiting({refresh: false}).catch(() => {});
  } else if (state.activeTab === 'dashboard') {
    preloadDashboards(true);
  } else if (state.activeTab === 'submissions') {
    await loadSubmissions();
    renderMain();
  }
}

function renderNav() {
  const nav = $('project-nav');
  nav.innerHTML = '';
  const reports = state.reports.filter(isUnreadReport);
  const totalPending = state.allDecisions.length + reports.length;
  const countFor = p => p.pending_count + reports.filter(r=>r.project_id===p.id).length;
  nav.appendChild(el('button', {
    type: 'button',
    class: `nav-item ${state.selectedProject === 'all' ? 'active' : ''}`,
    onclick: () => selectProject('all')
  }, [
    el('span', {class: 'nav-left'}, [el('span', {class: 'dot'}), el('span', {class: 'nav-name', text: '全部项目'})]),
    el('span', {class: `count-pill ${totalPending > 0 ? 'hot' : ''}`, text: totalPending})
  ]));
  nav.appendChild(el('div', {class: 'nav-sep'}));

  for (const p of state.projects) {
    const dotClass = p.sync_error ? 'dot err' : (p.stale ? 'dot stale' : 'dot');
    nav.appendChild(el('button', {
      type: 'button',
      class: `nav-item ${state.selectedProject === p.id ? 'active' : ''}`,
      onclick: () => selectProject(p.id)
    }, [
      el('span', {class: 'nav-left'}, [el('span', {class: dotClass}), el('span', {class: 'nav-name', text: p.name})]),
      el('span', {class: `count-pill ${countFor(p) > 0 ? 'hot' : ''}`, text: countFor(p)})
    ]));
  }

  // Mobile Topbar active project indicator
  const activeProj = state.projects.find(p => p.id === state.selectedProject) ?? null;
  const mLabel = $('mobile-project-label');
  const mDot = $('mobile-project-dot');
  if (mLabel) mLabel.textContent = activeProj ? activeProj.name : '全部项目';
  if (mDot) {
    mDot.className = activeProj
      ? (activeProj.sync_error ? 'dot err' : (activeProj.stale ? 'dot stale' : 'dot'))
      : 'dot';
  }

  // Mobile 1-tap horizontal project quick-switcher strip
  const strip = $('mobile-project-strip');
  if (strip) {
    const prevStripScrollLeft = strip.scrollLeft;
    strip.innerHTML = '';
    const mkChip = (id, label, count, dotCls) => {
      const isActive = state.selectedProject === id;
      return el('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': isActive ? 'true' : 'false',
        class: `proj-chip ${isActive ? 'active' : ''}`,
        onclick: () => selectProject(id, {skipIfSame: true})
      }, [
        dotCls ? el('span', {class: dotCls}) : null,
        el('span', {text: label}),
        count > 0 ? el('span', {class: `chip-cnt ${isActive ? '' : 'hot'}`, text: formatBadgeCount(count)}) : null
      ]);
    };
    strip.appendChild(mkChip('all', '全部', totalPending, null));
    for (const p of state.projects) {
      const dotCls = p.sync_error ? 'dot err' : (p.stale ? 'dot stale' : 'dot');
      strip.appendChild(mkChip(p.id, p.name, countFor(p), dotCls));
    }
    if (state.lastStripProject !== state.selectedProject) {
      state.lastStripProject = state.selectedProject;
      const activeChip = strip.querySelector('.proj-chip.active');
      if (activeChip && strip.scrollWidth > strip.clientWidth) {
        const targetLeft = Math.max(0, activeChip.offsetLeft - (strip.clientWidth - activeChip.offsetWidth) / 2);
        strip.scrollLeft = targetLeft;
      }
    } else {
      strip.scrollLeft = prevStripScrollLeft;
    }
  }
}

function renderChart(chart) {
  const box = el('div', {class: 'visual-box'});
  if (chart.title) box.appendChild(el('div', {class: 'chart-title', text: chart.title}));

  if ((chart.type === 'bar' || chart.type === 'grouped_bar') && Array.isArray(chart.items) && chart.items.length > 0) {
    const maxVal = Math.max(...chart.items.map(i => Math.abs(Number(i.value) || 0)), 1);
    for (const it of chart.items) {
      const pct = Math.max(2, Math.round((Math.abs(Number(it.value) || 0) / maxVal) * 100));
      box.appendChild(el('div', {class: 'bar-row'}, [
        el('div', {text: it.label || ''}),
        el('div', {class: 'bar-track'}, [el('div', {class: 'bar-fill', style: `width:${pct}%`})]),
        el('div', {text: `${it.value}${chart.unit ? ' ' + chart.unit : ''}${it.note ? ' ' + it.note : ''}`})
      ]));
    }
    return box;
  }

  if ((chart.type === 'bar' || chart.type === 'grouped_bar') && Array.isArray(chart.categories) && Array.isArray(chart.series)) {
    const allVals = chart.series.flatMap(s => s.values || []).map(Number).filter(Number.isFinite);
    const maxVal = Math.max(...allVals.map(Math.abs), 1);
    chart.categories.forEach((cat, idx) => {
      const delta = chart.deltas?.[idx] ? ` (${chart.deltas[idx]})` : '';
      box.appendChild(el('div', {style: 'font-size:12px;font-weight:600;margin:6px 0 3px;', text: cat + delta}));
      chart.series.forEach(s => {
        const val = Number(s.values?.[idx] ?? 0);
        const pct = Math.max(2, Math.round((Math.abs(val) / maxVal) * 100));
        box.appendChild(el('div', {class: 'bar-row'}, [
          el('div', {text: s.name || ''}),
          el('div', {class: 'bar-track'}, [el('div', {class: 'bar-fill', style: `width:${pct}%`})]),
          el('div', {text: `${val}${chart.unit ? ' ' + chart.unit : ''}`})
        ]));
      });
    });
    return box;
  }

  if (chart.type === 'line' && Array.isArray(chart.x_labels) && Array.isArray(chart.series) && chart.x_labels.length > 0) {
    const w = 520, h = 150, pad = 26;
    const vals = chart.series.flatMap(s => s.values || []).map(Number).filter(Number.isFinite);
    const minV = Math.min(...vals, 0), maxV = Math.max(...vals, 1);
    const span = maxV - minV || 1;
    const colors = ['var(--accent)', 'var(--success)', 'var(--warning)', 'var(--danger)'];
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.style.width = '100%';
    svg.style.height = '150px';
    chart.series.forEach((s, si) => {
      const pts = chart.x_labels.map((_, xi) => {
        const x = pad + (chart.x_labels.length === 1 ? 0 : (xi / (chart.x_labels.length - 1)) * (w - pad * 2));
        const v = Number(s.values?.[xi] ?? 0);
        const y = h - pad - ((v - minV) / span) * (h - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' ');
      const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', colors[si % colors.length]);
      poly.setAttribute('stroke-width', '2.5');
      poly.setAttribute('points', pts);
      svg.appendChild(poly);
    });
    box.appendChild(svg);
    return box;
  }

  return box;
}

function renderTable(tbl) {
  const wrap = el('div', {class: 'visual-box'});
  if (tbl.title) wrap.appendChild(el('div', {class: 'chart-title', text: tbl.title}));
  const tWrap = el('div', {class: 'table-wrap'});
  const table = el('table', {class: 'data-table mobile-cards'});
  const headers = Array.isArray(tbl.headers) ? tbl.headers : [];
  if (headers.length > 0) {
    table.appendChild(el('thead', {}, [el('tr', {}, headers.map(h => el('th', {text: h})))]));
  }
  const tbody = el('tbody');
  for (const r of Array.isArray(tbl.rows) ? tbl.rows : []) {
    const cells = Array.isArray(r) ? r : [r];
    tbody.appendChild(el('tr', {}, cells.map((c, idx) => el('td', {
      'data-label': headers[idx] ?? '',
      text: String(c ?? '')
    }))));
  }
  table.appendChild(tbody);
  tWrap.appendChild(table);
  wrap.appendChild(tWrap);
  return wrap;
}

function decisionSection(sec) {
  const lines = sec.lines || [sec.text ?? sec.body].filter(Boolean);
  return el('section', {class: 'decision-section'}, [
    sec.label || sec.title ? el('h4', {text: sec.label || sec.title}) : null,
    ...lines.map(line => el('p', {class: 'sec-text', text: line})),
    Array.isArray(sec.bullets) && sec.bullets.length
      ? el('ul', {class: 'sec-list'}, sec.bullets.map(b => el('li', {text: String(b)}))) : null,
    sec.table ? renderTable(sec.table) : null,
    sec.chart ? renderChart(sec.chart) : null
  ]);
}

// Unlike ordinary answer history, chat content must be replaced with every
// policy-checked overview. Never carry a private excerpt across auth changes.
function clearProgress() {
  state.reports = [];
  document.querySelectorAll('[data-report]').forEach(node => node.remove());
  state.progress = null;
  document.querySelectorAll('[data-chat-content]').forEach(node => node.remove());
}

function showProgressReplies() {
  state.answerScope = null;
  state.decisionFilter = 'answers';
  state.search = '';
  switchTab('decisions');
}

async function askProgress(chat) {
  const id = chat.token;
  if (state.asking.has(id)) return;
  state.asking.add(id);
  renderMain();
  try {
    const result = await api('/api/chat-progress', {method: 'POST', body: {
      project_id: chat.project_id, thread_id: chat.thread_id, token: id, previous_id: chat.request_id
    }});
    showToast(result.status === 'pending' ? '已向原对话询问，回复会出现在待决中心' : '投递结果待核对，请勿重复发送');
  } catch (err) {
    const messages = {
      already_requested: '这个对话已收到请求，请等待回复',
      chat_needs_input: '对话已静音或等待输入，请先查看原对话',
      refresh_required: '对话或分组有变化，请刷新后再试',
      chat_check_failed: '无法核对原对话，未发送请求'
    };
    showToast(messages[err.message] || '暂时无法确认结果，请先查看原对话');
  } finally {
    state.asking.delete(id);
    await loadOverview().catch(() => {});
  }
}

function progressReplyCard(reply) {
  const project = state.projects.find(p => p.id === reply.project_id);
  return el('article', {'data-answer-id':reply.item_id, class: 'card answer-card progress-reply', 'data-chat-content': 'reply'}, [
    el('div', {class: 'card-badges'}, [
      el('span', {class: 'badge tone-accent', text: reply.read_at ? '进展回复' : '新进展'}),
      el('span', {text: project?.name || reply.project_id}),
      el('time', {text: dashboardTime(reply.answered_at)})
    ]),
    el('h3', {class: 'card-title', text: reply.answer.title}),
    markdown(reply.answer.markdown || [reply.answer.tldr, reply.answer.details].filter(Boolean).join('\n\n'), 'progress-copy'),
    el('div', {class: 'answer-actions'}, [
      el('a', {href: safeHref(reply.chat_link), text: '打开原对话 ↗'}),
      !reply.read_at ? el('button', {
        type: 'button', class: 'btn ghost', text: '标为已读',
        onclick: async () => {
          try {
            await api(`/api/chat-progress/${encodeURIComponent(reply.item_id)}/read`, {method: 'POST'});
            await loadOverview();
          } catch { showToast('未能更新已读状态，请刷新'); }
        }
      }) : null
    ])
  ]);
}

function chatTracker(projectId = 'all') {
  if (!state.progress) return null;
  const global = projectId === 'all';
  const chats = state.progress.chats.filter(c => global || projectId === c.project_id);
  const missing = state.progress.unavailable.filter(id => global || id === projectId);
  const expanded = state.chatLists.has(projectId);
  const limit = global ? 3 : 2;
  const wrap = el('section', {class: 'chat-tracker', 'data-chat-content': 'board'});
  const head = sectionLabel('关注进展', chats.length);
  const fresh = chats.filter(c => c.unread).length;
  if (fresh) head.appendChild(el('button', {class: 'chat-new', type: 'button',
    text: `${fresh} 个对话有新进展 ↗`, onclick: showProgressReplies}));
  const folded = state.foldedChats.has(projectId);
  head.appendChild(el('button', {type: 'button', class: 'chat-fold', 'aria-expanded': String(!folded),
    text: folded ? '展开 ↓' : '收起 ↑',
    onclick: () => {
      if (folded) state.foldedChats.delete(projectId);
      else state.foldedChats.add(projectId);
      renderMain();
    }
  }));
  wrap.appendChild(head);
  if (folded) return wrap;
  if (missing.length) wrap.appendChild(el('div', {class: 'chat-notice',
    text: global ? `${missing.length} 个项目的对话同步未完成` : '对话同步未完成，请稍后刷新'}));
  if (!chats.length && !missing.length) wrap.appendChild(el('div', {
    class: 'chat-notice', text: '当前 Chats 分组暂无活跃对话。'
  }));
  const sorted = [...chats].sort((a,b) => Number(b.unread) - Number(a.unread));
  for (const c of sorted.slice(0, expanded ? undefined : limit)) {
    const project = state.projects.find(p => p.id === c.project_id);
    const pending = c.state === 'pending' || c.state === 'unknown' || state.asking.has(c.token);
    const newer = c.preview && (!c.progress || new Date(c.preview_at).getTime() > c.progress_at);
    const body = newer ? c.preview : c.progress;
    const time = newer ? c.preview_at : c.progress_at;
    const content = body ? blocks(body) : [];
    const status = c.blocked ? '需查看原对话' : c.state === 'unknown' ? '投递待核对' :
      pending ? '等待回复' : c.state === 'failed' ? '未收到完整回复' : '';
    const details = el('details', {class: 'chat-summary', open: state.openChats.has(c.token)}, [
      el('summary', {title: '展开或收起最近内容'}, [
        el('span', {class: 'chat-byline'}, [
          global ? el('b', {text: project?.name}) : null,
          el('span', {text: body ? (newer ? '最近回复' : '进展报告') : '尚无回复'}),
          time ? el('time', {text: dashboardTime(time)}) : null,
          status ? el('strong', {text: status}) : null
        ]),
        el('span', {class: 'chat-title', text: c.title}),
        body ? el('span', {class: 'chat-preview', text: plainMarkdown(content)}) : null
      ]),
      el('div', {class: 'chat-more'}, [
        body ? markdown(content) : null,
        newer && c.preview_truncated ? el('small', {class: 'chat-notice', text: '这条回复较长，剩余内容请在原对话查看。'}) : null,
        newer && c.progress ? el('div', {class: 'previous-progress'}, [
          el('strong', {text: `上次进展 · ${dashboardTime(c.progress_at)}`}), markdown(c.progress)
        ]) : null,
        el('a', {href: safeHref(c.link), text: '打开原对话 ↗'}),
        c.can_release ? el('button', {type: 'button', class: 'chat-release', text: '核对后结束等待',
          onclick: async () => {
            if (!window.confirm('已查看原对话？结束等待后将不再收取这次回卡，不会取消原对话或重新发送。')) return;
            try {
              await api(`/api/chat-progress/${encodeURIComponent(c.request_id)}/release`, {method:'POST'});
            } catch { showToast('请求状态已变化，请核对最新回复'); }
            await loadOverview().catch(() => {});
          }
        }) : null
      ])
    ]);
    details.ontoggle = () => {
      if (!details.isConnected) return;
      if (details.open) state.openChats.add(c.token);
      else state.openChats.delete(c.token);
    };
    wrap.appendChild(el('div', {class: `chat-row${c.unread ? ' unread' : ''}`}, [
      details,
      el('button', {
        class: 'chat-ask', type: 'button', disabled: pending || c.blocked,
        'aria-label': `向「${c.title}」问进展`, text: c.state === 'unknown' ? '待核对' : pending ? '核查中' : '问进展',
        title: '向原对话发送一次只读进展请求，答复会显示在待决中心',
        onclick: () => askProgress(c)
      })
    ]));
  }
  if (chats.length > limit) wrap.appendChild(el('button', {
    type: 'button', class: 'chat-more-toggle', 'aria-expanded': String(expanded),
    text: expanded ? '收起对话 ↑' : `查看全部 ${chats.length} 个对话 ↓`,
    onclick: () => {
      if (expanded) state.chatLists.delete(projectId);
      else state.chatLists.add(projectId);
      renderMain();
      if (expanded) document.querySelector('.chat-tracker')?.scrollIntoView({block: 'start'});
    }
  }));
  return wrap;
}

function searchText(value) {
  return String(value ?? '').toLowerCase().replaceAll('其它', '其他');
}

function replyMatches(reply, query) {
  const {answer} = reply;
  return [reply.event_key, reply.presentation_digest, reply.question, answer.title, answer.tldr, answer.details, answer.about_choice?.label]
    .some(value => searchText(value).includes(query));
}

function replyDisclosure(id, summary, children, initiallyOpen = false) {
  const node = el('details', {class: 'reply-disclosure',
    open: state.replyDisclosure.get(id) ?? initiallyOpen}, [summary, ...children]);
  node.ontoggle = () => {
    if (node.isConnected) state.replyDisclosure.set(id, node.open);
  };
  return node;
}

// Split on real Markdown headings only. A heading in a fenced code block
// stays in the example, and tables/lists remain intact across lines.
function answerBody(reply, location) {
  if (!reply.answer.details) return null;
  const parts = replySections(reply.answer.details);
  const query = searchText(state.search.trim());
  return el('div', {class: 'reply-body'}, parts.map(({heading, body}, index) => {
    if (!heading) return markdown(body);
    if (!body.length) return markdown([heading]);
    return replyDisclosure(`${location}:${reply.item_id}:${index}:${query}`,
      el('summary', {text: plainMarkdown([heading])}), [markdown(body)],
      parts.length === 1 || Boolean(query && searchText(plainMarkdown([heading, ...body])).includes(query)));
  }));
}

function concernBody(reply) {
  const a = reply.answer;
  const choice = a.about_choice;
  return el('div', {class:'concern-body'}, [
    el('strong', {text:a.tldr}),
    el('div', {class:'concern-choice', text:'上次选择 · ' + (choice.num === 'custom' ? '自定义指令' : choice.label)}),
    ...[['核实到',a.evidence],['影响',a.impact],['建议',a.recommendation]].map(([label,value]) =>
      el('p', {}, [el('b', {text:label}), el('span', {text:value})])),
    el('p', {class:'concern-question',text:a.question}),
    reply.question || reply.prior_draft != null ? el('details', {}, [
      el('summary',{text:'查看上次的备注和草稿'}),
      reply.question ? el('div',{class:'sec-text',text:reply.question}) : null,
      reply.prior_draft != null ? el('div',{class:'sec-text',text:reply.prior_draft}) : null
    ]) : null
  ]);
}

function matchesDecision(c) {
  const q = searchText(state.search.trim());
  return !q || [c.title, c.tldr, c.task_id, c.event_key, c.sections, c.tables, c.source, c.options]
    .some(field => searchText(JSON.stringify(field ?? '')).includes(q)) ||
    (c.recheck && replyMatches(c.recheck,q)) || c.replies?.some(r => replyMatches(r, q));
}

function repoSelectionKeys() {
  if (!state.ossRepo || state.selectedProject !== 'oss') return null;
  if (state.activeTab !== 'decisions') return new Set();
  const cards = state.allDecisions.filter(c=>c.project_id === 'oss');
  return new Set(ossQueue(cards,state.ossRepo,state.decisionFilter,matchesDecision).visible.map(cardKey));
}

function repoSelector({counts,total}) {
  const options = [['', '全部仓库', total], ...[...counts.keys()].sort((a,b)=>a.localeCompare(b,'en'))
    .map(name=>[name,name,counts.get(name)])];
  return el('select', {
    class:'filter-select repo-select' + (state.ossRepo ? ' active' : ''),
    'aria-label':'按仓库筛选待决', onchange:e=>{
      state.ossRepo = e.target.value;
      renderMain();
      window.scrollTo({top:0,behavior:'instant'});
      $('toolbar').querySelector('.repo-select')?.focus({preventScroll:true});
    }
  }, options.map(([value,label,n]) => el('option',{value, selected:value===state.ossRepo, text:label+' ('+n+')'})));
}

// A new selection must explicitly acknowledge this exact concern. Questions
// never spend or confer authority, including when an option provides context.
function eligibleSelections() {
  const live = new Map(state.allDecisions.map(c => [cardKey(c),c]));
  const active = [], held = [];
  const keys = repoSelectionKeys();
  let hidden = 0;
  for (const [key,s] of state.selections) {
    if (state.posting.has(key)) continue;
    if (keys && !keys.has(key)) { hidden++; continue; }
    const card = live.get(key);
    if (!card || card.read_only || card.presentation_digest !== s.presentation_digest ||
        (!noteIsQuestion(s.note,s.note_mode) &&
          ((card.recheck_id ?? null) !== (s.recheck_id ?? null) || (card.recheck_id && !card.recheck)))) held.push(s);
    else active.push(s);
  }
  return {active,held,hidden};
}

function currentAnswerCard(reply) {
  const card = state.allDecisions.find(c=>cardKey(c)===cardKey(reply));
  if (!card || !card.presentation_digest || card.presentation_digest!==reply.presentation_digest ||
      (reply.owner_thread_id && reply.owner_thread_id!==card.owner_thread_id)) return null;
  if (reply.answer.kind==='decision_recheck' && card.recheck_id!==reply.submission_id+':'+reply.item_id) return null;
  return card;
}

function markReplyButton(reply) {
  if (reply.read_at != null) return null;
  return el('button',{type:'button',class:'btn ghost reply-read',text:'标为已读',onclick:async e=>{
    const button=e.currentTarget;
    button.disabled=true;
    try {
      await api('/api/answers/'+encodeURIComponent(reply.item_id)+'/read',{method:'POST'});
      await loadOverview();
    } catch {
      button.disabled=false;
      showToast('无法确认已读状态，请刷新');
    }
  }});
}

function openAnswerSource(reply, ask) {
  const source=currentAnswerCard(reply);
  if (!source) return showToast('原卡已变化，请查看历史问答');
  const key=cardKey(source);
  if (ask) {
    if (state.selections.has(key) || state.noteEdits.get(key)?.text || state.posting.has(key)) {
      return showToast('原卡已有选择或备注，请先核对后再追问');
    }
    state.noteEdits.set(key,{digest:source.presentation_digest,mode:'question',text:'',parent:reply.item_id});
  }
  state.answerScope=null;
  // An inline follow-up must keep the exact visible submission scope.
  if (state.decisionFilter==='answers') {
    state.decisionFilter='all';
    state.search='';
    if (state.ossRepo && state.selectedProject==='oss') state.ossRepo=ossRepository(source);
  }
  renderMain();
  const node=[...$('content').querySelectorAll('.decision-card')].find(n=>n.dataset.key===key);
  if (!node) return;
  const target=ask ? node.querySelector('.card-note-input') : node.querySelector('.reply-slot');
  (target || node).scrollIntoView({block:'center'});
  if (ask) target?.focus({preventScroll:true});
}

function replyActions(reply) {
  const source=currentAnswerCard(reply);
  const canAsk=source && !source.read_only && !state.posting.has(cardKey(source)) &&
    (!source.submission || ['conflict','failed_before_send'].includes(source.submission.status));
  if (!canAsk && reply.read_at != null) return null;
  return el('div',{class:'answer-actions'},[
    canAsk ? el('button',{class:'btn ghost reply-ask',type:'button',text:'继续追问',
      onclick:()=>openAnswerSource(reply,true)}) : null,
    markReplyButton(reply)
  ]);
}

function exchange(reply, family, location) {
  const check=reply.answer.kind==='decision_recheck';
  const parent=family.find(r=>r.item_id===reply.parent_answer_id);
  return el('section',{class:'reply-exchange','data-turn':reply.item_id},[
    el('div',{class:'qa-meta'},[
      el('strong',{text:check ? '决策复核' : '你的提问'}),
      reply.read_at==null ? el('span',{class:'badge tone-accent',text:'未读'}) : null,
      el('time',{text:dashboardTime(reply.answered_at)})
    ]),
    parent ? el('small',{class:'qa-parent',text:'接着上次回复 · '+parent.answer.tldr}) : null,
    !check ? el('blockquote',{text:reply.question}) : null,
    !check && reply.answer.about_choice ? el('small',{text:'关于选项 '+reply.answer.about_choice.num+' · '+reply.answer.about_choice.label}) : null,
    check ? concernBody(reply) : markdown(reply.answer.tldr,'answer-lead'),
    !check ? answerBody(reply,location) : null,
    replyActions(reply)
  ]);
}

function decisionReplies(card) {
  const replies=card.replies || [];
  const slot=el('div',{class:'reply-slot','data-version':card.presentation_digest});
  if (replies.length) {
    const [latest,...older]=replies;
    const unread=replies.filter(r=>r.read_at==null).length;
    const query=searchText(state.search.trim());
    const id=JSON.stringify([card.project_id,card.event_key,card.presentation_digest,latest.item_id,query]);
    const label=unread ? ' · '+unread+' 条未读' : '';
    slot.appendChild(replyDisclosure(id,el('summary',{},[
      el('span',{class:'reply-count',text:'原卡问答 · '+replies.length+' 轮'+label}),
      el('span',{class:'reply-toggle'}),
      el('span',{class:'reply-preview',text:plainMarkdown(latest.answer.tldr)})
    ]),[
      exchange(latest,replies,'inline'),
      older.length ? replyDisclosure('older:'+id,el('summary',{text:'此前 '+older.length+' 轮问答'}),
        older.map(r=>exchange(r,replies,'inline')),older.some(r=>r.read_at==null || (query && replyMatches(r,query)))) : null
    ],true));
  }
  if (card.prior_reply_count) slot.appendChild(el('button',{class:'btn ghost qa-prior',type:'button',
    text:'查看旧版问答 ('+card.prior_reply_count+')',onclick:()=>{
      state.decisionFilter='answers';
      state.answerScope=cardKey(card);
      state.search='';
      renderMain();
      loadOverview().catch(()=>showToast('历史问答暂时无法加载'));
      window.scrollTo({top:0,behavior:'instant'});
    }}));
  return slot;
}

function answerGroup(family) {
  const latest=family[0];
  const source=state.allDecisions.find(c=>cardKey(c)===cardKey(latest));
  const current=family.find(currentAnswerCard);
  const version=latest.presentation_digest?.split(':').pop()?.slice(0,8);
  const title=latest.answer.title || latest.event_key;
  const project=state.projects.find(p=>p.id===latest.project_id);
  return el('article',{'data-answer-id':latest.item_id,'data-source-version':latest.presentation_digest,class:'card answer-card qa-history'},[
    el('div',{class:'card-badges'},[
      el('span',{class:'badge tone-accent',text:current?'当前版本':source?'旧版问答':'已离开待决'}),
      el('span',{text:project?.name || latest.project_id}),
      el('small',{text:(version?'版本 '+version+' · ':'')+family.length+' 轮'})
    ]),
    el('h3',{class:'card-title',text:title}),
    current ? el('button',{class:'btn ghost',type:'button',text:'查看原卡',onclick:()=>openAnswerSource(current,false)}) : null,
    ...family.map(r=>exchange(r,family,'history'))
  ]);
}


function reportChart(chart) {
  const plot = el('figure', {class:'report-chart'});
  plot.appendChild(el('figcaption', {text:chart.title}));
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 340 138');
  svg.setAttribute('aria-hidden','true');
  const add = (tag,attrs,label) => {
    const n = document.createElementNS(ns,tag);
    for (const [k,v] of Object.entries(attrs)) n.setAttribute(k,v);
    if (label != null) n.textContent = label;
    svg.appendChild(n);
  };
  const values = chart.series.flatMap(s=>s.values);
  const lo = Math.floor(Math.min(...values)), hi = Math.max(lo+1,Math.ceil(Math.max(...values)));
  const x = i => 50 + 260*i/(chart.x_labels.length-1);
  const y = v => 107 - (v-lo)*95/(hi-lo);
  for (const v of [lo,(hi+lo)/2,hi]) {
    add('line',{x1:46,y1:y(v),x2:316,y2:y(v),stroke:'var(--border)'});
    add('text',{x:41,y:y(v)+4,'text-anchor':'end'},v+chart.unit);
  }
  chart.x_labels.forEach((label,i)=>{
    if (chart.x_labels.length<=4 || [0,Math.floor(chart.x_labels.length/2),chart.x_labels.length-1].includes(i))
      add('text',{x:x(i),y:128,'text-anchor':'middle'},label);
  });
  const colors=['var(--accent)','var(--warning)','var(--success)','var(--danger)'];
  const legend=el('div',{class:'report-legend'});
  chart.series.forEach((s,i)=>{
    const color=colors[i];
    add('polyline',{points:s.values.map((v,j)=>[x(j),y(v)].join(',')).join(' '),
      stroke:color,'stroke-width':2,fill:'none','stroke-dasharray':i%2?'5 3':'none'});
    s.values.forEach((v,j)=>add('circle',{cx:x(j),cy:y(v),r:2.6,fill:color}));
    legend.appendChild(el('span',{style:'color:'+color,text:s.name}));
  });
  plot.append(svg,legend,el('details',{},[
    el('summary',{text:'查看数据'}),
    renderTable({headers:['Panel',...chart.series.map(s=>s.name)],rows:chart.x_labels.map((label,i)=>
      [label,...chart.series.map(s=>s.values[i]+chart.unit)])})
  ]));
  return plot;
}

function reportCard(r) {
  const project = state.projects.find(p=>p.id===r.project_id);
  const context = r.report_context;
  // Keep references searchable without making a task ID the headline.
  const refs = [...new Set((r.title+' '+r.task_id).match(/\b[A-Z]{2,8}-\d+\b|#\d+/g) || [])];
  const details = [];
  const original = context && context.subject !== r.title;
  if (original) details.push(el('p',{class:'report-original', text:r.title}));
  const evidence = r.summary && r.summary !== r.tldr ? r.summary : '';
  // Legacy content is already authorized. Never fetch a private owner summary
  // or invent background from an ID. Keep the full source available.
  // Resolve references and fenced blocks across the entire document first.
  const tokens = blocks(evidence);
  const lead = !context && Array.isArray(tokens) && tokens[0]?.type === 'paragraph'
    ? tokens.slice(0,1) : null;
  const rest = lead ? tokens.slice(1) : tokens;
  if (rest.length) details.push(markdown(rest));
  for (const chart of r.charts) details.push(reportChart(chart));
  const unreadReport = isUnreadReport(r);
  const reportBadgeText = unreadReport ? '未读汇报' : (r.read_at != null ? '已读汇报' : '历史归档');
  return el('article',{class:'card report-item','data-report-id':r.id},[
    el('div',{class:'card-badges report-meta'},[
      el('span',{class:unreadReport ? 'badge tone-accent' : '',text:reportBadgeText}),
      el('span',{text:project?.name || r.project_id}),
      context && refs.length ? el('span',{class:'report-refs',text:refs.join(' · ')}) : null,
      el('time',{text:dashboardTime(r.received_at)})
    ]),
    el('h3',{class:'card-title',text:context?.subject || r.title}),
    context ? el('p',{class:'report-context',text:context.background}) : null,
    r.tldr ? el('p',{class:'card-tldr',text:r.tldr}) : null,
    lead ? markdown(lead,'report-context') : null,
    !context && !lead ? el('p',{class:'report-context',text:evidence ? '旧汇报未单列背景，原文见详情。' : '原汇报未提供更多背景。'}) : null,
    r.next_action ? el('div',{class:'report-next'},[
      el('strong',{text:'下一步'}), markdown(r.next_action)
    ]) : null,
    details.length ? replyDisclosure('report:'+r.id,el('summary',{text:r.charts.length ?
      '查看详情 · '+r.charts.length+' 张图' : '查看详情'}),details,Boolean(state.search.trim())) : null,
    unreadReport ? el('button',{type:'button',class:'btn ghost report-read',text:'标为已读',onclick:async e=>{
      const button=e.currentTarget;
      button.disabled=true;
      try {
        await api('/api/reports/'+r.id+'/read',{method:'POST'});
        await loadOverview();
      } catch {
        button.disabled=false;
        showToast('未能确认已读状态，正在刷新汇报');
        await loadOverview().catch(()=>{});
      }
    }}) : null
  ]);
}

function showReports(allProjects=false) {
  state.decisionFilter='reports';
  state.search='';
  if (allProjects) selectProject('all');
  else renderMain();
  loadOverview().catch(()=>showToast('汇报加载失败，请刷新'));
}

function renderReports(content, scoped) {
  const history=state.decisionFilter==='reports';
  const query=searchText(state.search.trim());
  const matching=scoped.filter(r=>(history || isUnreadReport(r)) &&
    (!query || [r.report_context?.subject,r.report_context?.background,r.title,r.task_id,r.tldr,r.summary,r.next_action,...r.charts.map(c=>c.title)]
      .some(s=>searchText(s).includes(query))));
  const globalUnread=state.reports.filter(isUnreadReport).length;
  if (globalUnread>scoped.filter(isUnreadReport).length ||
      (globalUnread && !history && state.decisionFilter!=='all')) {
    content.appendChild(el('button',{class:'btn answer-notice',type:'button','data-report':'notice',
      text:'全部项目有 '+globalUnread+' 条未读汇报 · 查看',onclick:()=>showReports(true)}));
  }
  if (!history && state.decisionFilter!=='all') return;
  if (!matching.length) {
    if (history) content.appendChild(el('div',{class:'empty-state',text:'暂无匹配的汇报。'}));
    return;
  }
  const box=el('section',{class:'report-list','data-report':'list'});
  if (!history) box.appendChild(el('button',{class:'report-index',type:'button',onclick:()=>showReports()},[
    el('span',{text:'重要汇报 · '+matching.length+' 条未读'}),el('span',{text:'查看全部 →'})
  ]));
  for (const r of history || query ? matching : matching.slice(0,1)) box.appendChild(reportCard(r));
  content.appendChild(box);
}

function renderDecisionCard(card) {
  const key = cardKey(card);
  const currentSelection = () => {
    const item = state.selections.get(key);
    return item && item.presentation_digest === card.presentation_digest ? item : null;
  };
  const legacy = card.original_lines?.length > 0;
  const sourceKey = key + '::' + card.presentation_digest;
  const sel = currentSelection();
  const posting = state.posting.get(key);
  const sub = posting ? {...posting, status: 'saving'} : card.submission;
  const isLocked = sub && ['saving', 'reserved', 'sending', 'dispatched', 'unknown'].includes(sub.status);
  const isConflict = sub && sub.status === 'conflict';
  const queueLabel = ({saving:'正在入队',reserved:'排队中',sending:'投递中'})[sub?.status];
  const canPick = !card.read_only && !isLocked;
  const isExpanded = state.expandedCards.has(key);
  const asking = sub?.choice_num === 'question';
  const expiredBeforeClaim = isConflict && sub.outcome_reason === 'submission_expired_before_claim';

  const badges = [];
  if (state.selectedProject === 'all') {
    badges.push(el('span', {class: 'badge tone-accent', text: card.project_name}));
  }
  badges.push(el('span', {class:'badge tone-info slot-badge'+(card.slot ? '' : ' hidden'), text:card.slot ? `槽位 ${card.slot}` : ''}));
  if (card.badge) badges.push(el('span', {class: `badge tone-${card.badge_tone || 'neutral'}`, text: card.badge}));
  if (card.read_only) badges.push(el('span', {class: 'badge tone-warning', text: readOnlyLabel(card.read_only_reason)}));
  if (isLocked) {
    badges.push(el('span', {
      class: `badge tone-${sub.status === 'unknown' ? 'warning' : 'success'}`,
      text: queueLabel || (sub.status === 'unknown' ? '状态未知 · 待核对' : asking ? '等待回复' : '已送达 Hub · 等待回执')
    }));
  } else if (expiredBeforeClaim) {
    badges.push(el('span', {class: 'badge tone-warning', text: canPick ? '提交过期 · 已解锁' : '提交过期'}));
  } else if (isConflict) {
    badges.push(el('span', {class: 'badge tone-danger', text: `提交冲突 · 已解锁 (${sub.outcome_reason || 'stale'})`}));
  }

  let submittedBanner = null;
  if (isLocked) {
    const isUnknown = sub.status === 'unknown';
    const choiceDesc = asking ? '提问' : String(sub.choice_num) === 'custom'
      ? '自定义备注指令'
      : `选项 ${sub.choice_num}（${sub.choice_label}）`;
    const bannerText = queueLabel ? queueLabel + ' · 可以继续处理其他卡片' : isUnknown
      ? `状态未知：曾提交${choiceDesc}，请核对 Hub 是否已收到 (${sub.outcome_reason || 'timeout'})`
      : asking ? '问题已提交，回复将显示在待决中心。原决定保留。'
      : `已提交${choiceDesc} · 正在等待 Hub 回执确认，确认后自动消失`;
    submittedBanner = el('div', {class: `submitted-banner ${isUnknown ? 'tone-warning' : ''}`}, [
      el('div', {class: 'submitted-banner-main'}, [
        el('span', {class: 'pulse-dot'}),
        el('span', {text: bannerText})
      ]),
      sub.note ? el('div', {class: 'submitted-note', text: asking ? sub.note : `附带备注：${sub.note}`}) : null
    ]);
  } else if (sub?.status === 'failed_before_send') {
    submittedBanner = el('div', {class: 'submitted-banner tone-warning'}, [
      el('span', {text: (sub.outcome_reason === 'queue_expired' ? '排队超时' : '投递前失败') +
        (typeof sub.recoverable_draft === 'string' ? '，未发送。草稿已保留，请展开核对。' : '，未发送。请核对后重新提交。')}),
      sub.note ? el('div', {class:'submitted-note', text:sub.note}) : null
    ]);
  } else if (expiredBeforeClaim) {
    submittedBanner = el('div', {class: 'submitted-banner tone-warning'}, [
      el('span', {text: (asking ? '上次提问未处理。' : '上次提交过期，操作未执行。') +
        (!canPick ? '当前卡片只读。' : asking ? '请核对原问题后重新提问。' : '请核对当前内容后重新选择。')}),
      sub.note ? el('div', {class: 'submitted-note', text: (asking ? '原问题：' : '原备注：') + sub.note}) : null
    ]);
  } else if (isConflict) {
    submittedBanner = el('div', {class: 'submitted-banner tone-danger'}, [
      el('div', {class: 'submitted-banner-main'}, [
        el('span', {text: `上次提交选项 ${sub.choice_num} 未生效（${sub.outcome_reason || '内容已变动'}），已解锁可重新选择`})
      ])
    ]);
  }

  const toggleExpand = () => {
    if (state.expandedCards.has(key)) state.expandedCards.delete(key);
    else state.expandedCards.add(key);
    renderMain();
  };

  // A waiting receipt should not push the next decision off a phone screen.
  // Unknown outcomes and cards with replies always retain their full controls.
  if (isLocked && sub.status !== 'unknown' && !isExpanded && !card.replies?.length && !card.recheck && !card.prior_reply_count) {
    return el('article', {class: 'card decision-card queued-row', 'data-key': key}, [
      el('button', {type:'button', class:'queued-toggle', 'aria-expanded':'false', onclick:toggleExpand}, [
        el('span', {class:'badge tone-info', text:queueLabel || (asking ? '等待回复' : '等待回执')}),
        el('span', {class:'queued-title', text:card.title}),
        el('span', {class:'queued-open', text:'展开'})
      ])
    ]);
  }

  const optNodes = card.options.map(opt => {
    const picked = sel && sel.choice_num === opt.num;
    const isSubmittedPick = isLocked && String(sub.choice_num) === String(opt.num);
    const optCls = isSubmittedPick
      ? 'opt-btn submitted-pick'
      : (isLocked ? 'opt-btn submitted-other' : `opt-btn ${picked ? 'picked' : ''}`);
    return el('button', {
      type: 'button',
      class: optCls,
      'aria-pressed': String(Boolean(picked || isSubmittedPick)),
      disabled: !canPick,
      onclick: () => {
        if (!canPick) return;
        const liveCard = state.allDecisions.find(c => cardKey(c) === key);
        if (!liveCard || liveCard.read_only || liveCard.presentation_digest !== card.presentation_digest) {
          state.selections.delete(key);
          state.noteEdits.delete(key);
          state.draftEdits.delete(key);
          state.pendingRenderMain = false;
          showToast('该卡片内容已更新，已刷新请重新核对', 4000);
          renderMain();
          renderSubmitBar();
          return;
        }
        const validSel = currentSelection();
        const wasPicked = validSel?.choice_num === opt.num;
        if (wasPicked) {
          const savedNote = state.noteEdits.get(key);
          const matchingNote = (savedNote && savedNote.digest === card.presentation_digest && savedNote.text.trim())
            ? savedNote.text
            : '';
          if (matchingNote) {
            // Keep custom note-only selection if user already typed a note.
            state.selections.set(key, {
              project_id: card.project_id,
              event_key: card.event_key,
              presentation_digest: card.presentation_digest,
              choice_num: 'custom',
              note: matchingNote,
              note_mode: validSel?.note_mode ?? savedNote.mode,
              parent_answer_id: savedNote.parent,
              edited_draft: validSel?.edited_draft ?? null
            });
          } else {
            state.selections.delete(key);
          }
        } else {
          const savedDraft = state.draftEdits.get(key);
          const matchingDraft = (card.draft && savedDraft && savedDraft.digest === card.presentation_digest)
            ? savedDraft.text
            : null;
          const savedNote = state.noteEdits.get(key);
          const matchingNote = (savedNote && savedNote.digest === card.presentation_digest)
            ? savedNote.text
            : '';
          state.selections.set(key, {
            project_id: card.project_id,
            event_key: card.event_key,
            presentation_digest: card.presentation_digest,
            choice_num: opt.num,
            note: validSel?.note ?? matchingNote,
            note_mode: validSel?.note_mode ?? savedNote?.mode,
            parent_answer_id: savedNote?.parent,
            edited_draft: validSel?.edited_draft ?? matchingDraft
          });
        }
        // Keep the pressed button, editor and every other card connected.
        // A full render here can collapse the page and clamp scrollY to zero.
        const selected = currentSelection();
        cardNode.classList.toggle('selected', Boolean(selected));
        optNodes.forEach((node,i) => {
          const active = selected?.choice_num === card.options[i].num;
          node.classList.toggle('picked', active);
          node.setAttribute('aria-pressed', String(active));
        });
        describeNote?.();
        renderSubmitBar();
        if (!wasPicked && card.recheck) requestAnimationFrame(() => {
          const node = [...$('content').querySelectorAll('.decision-card')].find(n => n.dataset.key === key);
          const ack = node?.querySelector('.concern-ack:not([hidden])');
          if (!ack) return;
          const bottom = Math.min(window.innerHeight, $('submit-bar').getBoundingClientRect().top);
          const offset = ack.getBoundingClientRect().bottom + 16 - bottom;
          if (offset > 0) window.scrollBy(0, offset);
        });
      }
    }, [
      el('span', {class: 'opt-num', text: opt.num}),
      el('span', {text: opt.label}),
      isSubmittedPick ? el('span', {class: 'submitted-tag', text: '✓ 已提交'}) : null,
      !isSubmittedPick && opt.recommended ? el('span', {class: 'rec-tag', text: '推荐'}) : null
    ]);
  });

  const links = [];
  if (card.hub_link) links.push(el('a', {href: card.hub_link, text: '打开 Hub ↗'}));
  if (card.owner_link) links.push(el('a', {href: card.owner_link, text: '原任务线程 ↗'}));
  if (card.side_chat_link) links.push(el('a', {href: card.side_chat_link, text: '自由对话讨论 ↗'}));
  for (const l of card.links || []) {
    links.push(el('a', {href: l.url, title: l.url, target: '_blank', rel: 'noopener noreferrer', text: l.label}));
  }

  const controlsRight = [
    el('button', {
      type: 'button',
      class: 'btn ghost small',
      'aria-expanded': String(isExpanded),
      text: isExpanded ? '收起详情 ↑' : ['查看详情', card.tables?.length ? `${card.tables.length} 张表` : '',
        card.charts?.length ? `${card.charts.length} 张图` : '', card.draft || card.draft_preview ? '草稿' : ''].filter(Boolean).join(' · ') + ' ↓',
      onclick: e => {
        e.stopPropagation();
        toggleExpand();
      }
    })
  ];
  if (sub && sub.status === 'unknown') {
    controlsRight.push(el('button', {
      type: 'button',
      class: 'btn small',
      text: '已核对 Hub · 解锁',
      onclick: async () => {
        await api(`/api/submissions/${encodeURIComponent(sub.item_id)}/ack-unknown`, {method: 'POST'});
        showToast('已标记人工核对完成');
        await loadOverview();
      }
    }));
  }

  const cardStatusCls = isLocked
    ? (sub.status === 'unknown' ? 'submitted-unknown' : 'submitted')
    : (isConflict ? 'submitted-conflict' : '');
  let describeNote;
  const cardNode = el('article', {
    'data-key': key,
    class: `card decision-card ${sel ? 'selected' : ''} ${cardStatusCls}`,
    onclick: e => {
      if (e.target.closest('button, a, input, textarea, select, label, .card-details, .reply-slot')) return;
      if (window.getSelection?.()?.toString().trim()) return;
      toggleExpand();
    }
  }, [
    submittedBanner,
    el('div', {class: 'card-head'}, [
      el('div', {style: 'flex:1;min-width:0'}, [
        el('div', {class: 'card-badges'}, badges),
        el('h3', {class: 'card-title', text: card.title}),
        card.meta && !card.title?.includes(card.meta) ? el('div', {style: 'font-size:12px;color:var(--muted);margin-bottom:6px', text: card.meta}) : null
      ])
    ]),
    legacy ? el('div', {class: 'legacy-brief'}, [
      el('span', {class: 'source-caption', text: '原始说明 · 请核对完整条件'}),
      ...card.original_lines.map(line => el('p', {class: 'sec-text', text: line}))
    ]) : card.tldr ? el('p', {class: 'card-tldr', text: card.tldr}) : null,
    decisionReplies(card),
    card.recheck_id ? el('section',{class:'decision-concern'},[
      el('span',{class:'badge tone-warning',text:isLocked ? '复核中的事项' : '请再确认 · 上次选择未执行'}),
      card.recheck && card.recheck.read_at==null ? el('span',{class:'badge tone-accent',text:'未读'}) : null,
      card.recheck ? concernBody(card.recheck) : el('p',{text:'正在同步复核依据，请稍后刷新。'}),
      card.recheck ? replyActions(card.recheck) : null
    ]) : null,
    el('div', {class: 'card-options'}, optNodes),
    canPick && card.recheck ? el('label',{class:'concern-ack',hidden:!sel || noteIsQuestion(sel.note,sel.note_mode)},[
      el('input',{type:'checkbox',checked:sel?.recheck_id===card.recheck_id,onchange:e=>{
        const current = state.selections.get(key);
        const live = state.allDecisions.find(c=>cardKey(c)===key);
        if (!current || !live || live.recheck_id!==card.recheck_id ||
            current.presentation_digest!==card.presentation_digest || noteIsQuestion(current.note,current.note_mode)) {
          e.target.checked=false;
          showToast('请核对最新提示和选项');
          return;
        }
        if (e.target.checked) current.recheck_id=card.recheck_id;
        else delete current.recheck_id;
        renderSubmitBar();
      }}),
      el('span',{text:'已了解上述影响，按本次选择提交'})
    ]) : null,
    canPick ? (() => {
      const savedNote = state.noteEdits.get(key);
      const currentNote = sel?.note ?? (savedNote && savedNote.digest === card.presentation_digest ? savedNote.text : '');
      const mode = el('select', {class: 'note-mode', 'aria-label': '备注用途'}, [
        el('option', {value: 'auto', text: '自动识别'}),
        el('option', {value: 'question', text: '仅提问'}),
        el('option', {value: 'instruction', text: '按指令'})
      ]);
      mode.value = sel?.note_mode || savedNote?.mode || 'auto';
      if (savedNote?.parent) {
        mode.value='question';
        mode.disabled=true;
      }
      const hint = el('small', {class: 'note-hint', 'aria-live': 'polite'});
      const describe = () => {
        const question = noteIsQuestion(noteInput.value, mode.value);
        const choice = currentSelection()?.choice_num;
        const number = choice === 'custom' ? null : choice;
        hint.textContent = question
          ? (number ? `仅提问，选项 ${number} 不执行。回复会在这里显示。` : '仅提问，保留原卡。回复会在这里显示。')
          : noteInput.value.trim() ? (number ? `备注将随选项 ${number} 一起执行` : '将作为自定义指令提交') : '';
        hint.classList.toggle('question', question);
        cardNode.classList.toggle('asking', question);
      };
      const noteInput = el('textarea', {
        rows: 2,
        class: 'card-note-input',
        type: 'text',
        'aria-label': '备注或提问',
        onfocus: revealFocusedNote,
        placeholder: savedNote?.parent ? '继续追问，不执行选项' : '写下问题、指令或限制条件',
        oninput: e => {
          const liveCard = state.allDecisions.find(c => cardKey(c) === key);
          if (!liveCard || liveCard.read_only || liveCard.presentation_digest !== card.presentation_digest) {
            state.selections.delete(key);
            state.noteEdits.delete(key);
            state.draftEdits.delete(key);
            state.pendingRenderMain = false;
            showToast('该卡片内容已更新，已刷新请重新输入备注', 4000);
            renderMain();
            renderSubmitBar();
            return;
          }
          const val = e.target.value;
          if (val.trim() || mode.value !== 'auto') {
            state.noteEdits.set(key, {digest: card.presentation_digest, text: val,
              mode: mode.value, parent: savedNote?.parent});
          } else {
            state.noteEdits.delete(key);
          }
          const rawCur = state.selections.get(key);
          const cur = (rawCur && rawCur.presentation_digest === card.presentation_digest) ? rawCur : null;
          if (cur) {
            delete cur.recheck_id;
            cur.note = val;
            cur.note_mode = mode.value;
            if (cur.choice_num === 'custom' && !val.trim()) {
              state.selections.delete(key);
              cardNode.classList.remove('selected');
            }
          } else if (val.trim()) {
            const savedDraft = state.draftEdits.get(key);
            const matchingDraft = (card.draft && savedDraft && savedDraft.digest === card.presentation_digest)
              ? savedDraft.text
              : null;
            state.selections.set(key, {
              project_id: card.project_id,
              event_key: card.event_key,
              presentation_digest: card.presentation_digest,
              choice_num: 'custom',
              note: val,
              note_mode: mode.value,
              parent_answer_id: savedNote?.parent,
              edited_draft: matchingDraft
            });
            cardNode.classList.add('selected');
          }
          describe();
          renderSubmitBar();
        },
        onblur: () => {
          if (state.pendingRenderMain) {
            state.pendingRenderMain = false;
            renderMain();
          }
        }
      });
      noteInput.value = currentNote;
      mode.onchange = () => {
        noteInput.dispatchEvent(new Event('input'));
        noteInput.focus({preventScroll: true});
      };
      // Include hint height in the very first layout measurement.
      describeNote = describe;
      return el('div', {class: 'card-note-row'}, [mode, noteInput, hint,
        savedNote?.parent ? el('button',{type:'button',class:'btn ghost qa-cancel',text:'退出追问',onclick:()=>{
          if (noteInput.value.trim()) return showToast('请先清空追问内容');
          state.noteEdits.delete(key);
          if (state.selections.get(key)?.parent_answer_id) state.selections.delete(key);
          renderMain();
        }}) : null
      ]);
    })() : null,
    el('div', {class: 'card-controls', style: 'margin-top:10px'}, [
      el('div', {class: 'card-links'}, links),
      el('div', {style: 'display:flex;gap:8px'}, controlsRight)
    ])
  ]);

  describeNote?.();
  if (isExpanded) {
    const details = el('div', {class: 'card-details'});
    for (const sec of card.sections || []) details.appendChild(decisionSection(sec));
    for (const ch of card.charts || []) details.appendChild(renderChart(ch));
    for (const tbl of card.tables || []) details.appendChild(renderTable(tbl));
    if (card.draft_preview) {
      details.appendChild(decisionSection({label: card.draft_preview.label || '草稿原文', text: card.draft_preview.text}));
    }
    if (card.source?.length) {
      const original = el('details', {class: 'decision-source', open: state.openSources.has(sourceKey)}, [
        el('summary', {text: '核对原始材料'}),
        ...card.source.map(decisionSection)
      ]);
      original.addEventListener('toggle', () => {
        if (!original.isConnected) return;
        if (original.open) state.openSources.add(sourceKey);
        else state.openSources.delete(sourceKey);
      });
      details.appendChild(original);
    }
    if (card.draft) {
      const draftWrap = el('div');
      draftWrap.appendChild(el('div', {class: 'sec-label', text: canPick ? '拟发草稿（可直接编辑后提交）' : '拟发草稿（只读）'}));
      const ta = el('textarea', {
        class: 'draft-box',
        disabled: !canPick,
        oninput: e => {
          const liveCard = state.allDecisions.find(c => cardKey(c) === key);
          if (!liveCard || liveCard.read_only || !liveCard.draft || liveCard.presentation_digest !== card.presentation_digest) {
            state.selections.delete(key);
            state.draftEdits.delete(key);
            state.pendingRenderMain = false;
            showToast('该卡片草稿已更新，已刷新请重新核对', 4000);
            renderMain();
            renderSubmitBar();
            return;
          }
          state.draftEdits.set(key, {digest: card.presentation_digest, text: e.target.value});
          const cur = state.selections.get(key);
          if (cur && cur.presentation_digest === card.presentation_digest) {
            cur.edited_draft = e.target.value;
            delete cur.recheck_id;
            renderSubmitBar();
          }
        },
        onblur: () => {
          if (state.pendingRenderMain) {
            state.pendingRenderMain = false;
            renderMain();
          }
        }
      });
      const savedDraft = state.draftEdits.get(key);
      const matchingDraft = (savedDraft && savedDraft.digest === card.presentation_digest) ? savedDraft.text : null;
      ta.value = sel?.edited_draft ?? matchingDraft ?? card.draft;
      draftWrap.appendChild(ta);
      details.appendChild(draftWrap);
    }
    cardNode.appendChild(details);
  }
  return cardNode;
}

function openDrawer(title, detailsText, links = [], metaText = '') {
  closeMobileSidebar();
  $('drawer-title').textContent = title || '详情';
  const body = $('drawer-body');
  body.innerHTML = '';
  body.scrollTop = 0;
  if (metaText) body.appendChild(el('div', {class: 'badge tone-info', text: metaText}));
  if (detailsText) body.appendChild(markdown(detailsText, 'sec-text'));
  if (links.length > 0) {
    body.appendChild(el('div', {class: 'sec-label', text: '相关链接'}));
    body.appendChild(el('div', {class: 'card-links'}, links.map(l => el('a', {href: l.url, target: '_blank', rel: 'noopener noreferrer', text: l.label}))));
  }
  $('drawer-backdrop').classList.remove('hidden');
  const drawer = $('detail-drawer');
  drawer.classList.remove('hidden');
  drawer.setAttribute('aria-hidden', 'false');
  $('drawer-close').focus({preventScroll: true});
  syncMobileScrollLock();
}

function closeDrawer() {
  $('drawer-backdrop').classList.add('hidden');
  const drawer = $('detail-drawer');
  drawer.classList.add('hidden');
  drawer.setAttribute('aria-hidden', 'true');
  syncMobileScrollLock();
}

function tagMatches(tags, key, wanted) {
  if (!wanted || wanted === 'all') return true;
  const val = tags?.[key];
  if (Array.isArray(val)) return val.includes(wanted);
  return String(val ?? '') === wanted;
}

function rowGroupValue(row, groupKey, activeFilters) {
  if (!groupKey) return row.group || '';
  const filteredVal = activeFilters?.[groupKey];
  const tagVal = row.tags?.[groupKey];
  if (Array.isArray(tagVal)) {
    if (filteredVal && filteredVal !== 'all' && tagVal.includes(filteredVal)) return filteredVal;
    return tagVal[0] || row.cells?.[groupKey] || '其他';
  }
  if (typeof tagVal === 'string' && tagVal) return tagVal;
  return row.cells?.[groupKey] || row.group || '其他';
}

function dashboardTime(ts) {
  if (!ts || !Number.isFinite(new Date(ts).getTime())) return '时间未知';
  const d = new Date(ts);
  const date = d.toDateString() === new Date().toDateString() ? '' :
    d.toLocaleDateString('zh-CN', {month: 'numeric', day: 'numeric'}) + ' ';
  return date + fmtTime(ts).slice(0, 5);
}

function openQueue(id, kind) {
  state.ossRepo = '';
  Object.assign(state, queueScope(kind));
  selectProject(id);
}

const queues = [
  ['pending', '待决', 'accent'],
  ['stuck', '疑似死等', 'danger'],
  ['attention', '需关注', 'warning']
];

function dashboardIcon(kind) {
  const paths = {
    pending: 'M4 5h16v14H4z M4 14h5l1.5 2h3L15 14h5 M9 9h6',
    stuck: 'M12 3 2 20h20L12 3Z M12 9v5 M12 17v.1',
    attention: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15l6 6',
    close: 'M6 6l12 12 M18 6 6 18'
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'queue-icon');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', paths[kind]);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.7');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('stroke-linecap', 'round');
  svg.appendChild(path);
  return svg;
}

function queueLinks(snapshots, project = null) {
  return el('div', {class: project ? 'queue-links' : 'queue-totals'}, queues.map(([kind, label, tone]) => {
    const {count, covered} = queueTotal(snapshots, kind);
    const n = count ?? '—';
    const coverage = !project && covered < snapshots.length ? `覆盖 ${covered}/${snapshots.length}` : '';
    return el('button', {
      type: 'button', class: `queue-link tone-${n > 0 ? tone : 'neutral'}`,
      'aria-label': `${project?.name || '全部项目'} · ${label} ${n} ${coverage}`,
      onclick: () => openQueue(project?.id || 'all', kind)
    }, [
      el('span', {text: label}), el('strong', {text: n}),
      project ? null : dashboardIcon(kind),
      coverage ? el('small', {text: coverage}) : null
    ]);
  }));
}

// A folded ribbon drawn in the header only. No network assets or animation.
function ribbon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 480 180');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ribbon');
  for (let i = 0; i < 38; i++) {
    const path = document.createElementNS(ns, 'path');
    const t = i / 37;
    path.setAttribute('d', `M -20 ${185 - t * 96} C 150 ${190 - t * 48} 175 ${-83 + t * 340} 300 ${36 + t * 80} S 462 ${270 - t * 380} 524 ${55 - t * 110}`);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', i < 17 ? '#aabcff' : '#f1c8ff');
    path.setAttribute('stroke-width', i % 7 ? '0.8' : '1.5');
    svg.appendChild(path);
  }
  return svg;
}

function sectionLabel(name, count) {
  return el('div', {class: 'section-label'}, [
    el('h2', {text: name}), el('span', {text: String(count).padStart(2, '0')})
  ]);
}

function renderPortfolio(content) {
  const snapshots = state.projects.map(p => projectSnapshot(p, state.waitingSummary));
  if (!snapshots.length) {
    content.appendChild(el('div', {class: 'empty-state', text: '暂无项目'}));
    return;
  }
  const total = queueTotal(snapshots, 'stuck');
  content.appendChild(el('section', {class: 'overview-cover'}, [
    ribbon(),
    el('div', {class: 'cover-top'}, [
      el('strong', {text: '项目总览'}),
      el('span', {text: `${snapshots.length} PROJECTS  /  ${dashboardTime(state.serverTime || Date.now())}`})
    ]),
    queueLinks(snapshots)
  ]));
  content.appendChild(el('div', {class: 'portfolio-caption', text: '疑似死等含只读审查，需关注仅统计业务任务'}));
  const tracker = chatTracker();
  if (tracker) content.appendChild(tracker);
  const projectHead = sectionLabel('我的项目', snapshots.length);
  if (total.count > 0) projectHead.appendChild(el('button', {
    type: 'button', class: 'stuck-link', text: `处理 ${total.count} 项疑似死等 ↗`,
    onclick: () => openQueue('all', 'stuck')
  }));
  content.appendChild(projectHead);
  const grid = el('div', {class: 'portfolio-grid'});
  for (const snapshot of snapshots) {
    const {project: p, scannedAt} = snapshot;
    const waitingTime = scannedAt ? dashboardTime(scannedAt) : '未同步';
    const dashboard = p.has_dashboard && state.dashboards.get(p.id);
    const metrics = dashboard?.views?.[0]?.blocks.find(b => b.type === 'kpi_strip')?.items || [];
    const error = state.dashboardErrors.has(p.id);
    const note = !p.has_dashboard ? '暂无看板' : error ? '读取失败，点击重试' :
      dashboard ? `看板更新 ${dashboardTime(dashboard.updated_at)}` :
      state.dashboards.has(p.id) ? '看板暂无数据' : '加载看板中…';
    const warnings = [
      p.sync_error ? '同步异常 · 缓存数据' : !p.synced_at ? '项目未同步' : '',
      snapshot.stuck == null ? '等待数据不可用' : ''
    ].filter(Boolean);
    const canOpen = p.has_dashboard || state.progress?.chats.some(c => c.project_id === p.id);
    const name = el('button', {
      type: 'button', class: 'project-open', disabled: !canOpen,
      onclick: () => selectProject(p.id)
    }, [
      el('span', {class: 'project-monogram', 'aria-hidden': 'true', text: Array.from(p.name)[0]?.toUpperCase()}),
      el('span', {class: 'project-heading'}, [
        el('strong', {text: p.name}),
        el('small', {text: note})
      ]),
      canOpen ? el('span', {class: 'project-arrow', 'aria-hidden': 'true', text: '→'}) : null
    ]);
    grid.appendChild(el('article', {
      class: 'project-panel',
      onclick: e => { if (canOpen && !e.target.closest('button')) selectProject(p.id); }
    }, [
      name,
      warnings.length ? el('div', {class: 'dashboard-alert', text: warnings.join(' · ')}) : null,
      metrics.length ? el('div', {class: 'project-metrics'}, metrics.slice(0, 3).map(m =>
        el('div', {}, [el('span', {text: m.label}), el('strong', {text: m.value})]))) : null,
      queueLinks([snapshot], p),
      el('div', {class: 'project-times', text: `待决同步 ${dashboardTime(p.synced_at)} · 等待扫描 ${waitingTime}`})
    ]));
  }
  content.appendChild(grid);
}

function renderDashboardBlock(block, blockKey = 'b0') {
  if (block.type === 'kpi_strip') {
    return el('div', {class: 'dashboard-kpis'}, [
      block.title ? el('div', {class: 'sec-label', style: 'margin-bottom:8px', text: block.title}) : null,
      el('div', {class: 'kpi-strip' + (block.items.length <= 4 ? ' fits' : ''), 'data-scroll-key': blockKey}, (block.items || []).map(it => el('button', {
        type: 'button', class: `kpi-card tone-${it.tone || 'neutral'}`,
        onclick: () => openDrawer(it.label, it.sub || '', [], String(it.value))
      }, [
        el('div', {class: 'kpi-label', text: it.label}),
        el('div', {class: 'kpi-val', text: it.value}),
        el('div', {class: 'kpi-sub', text: it.sub || ''})
      ])))
    ]);
  }

  if (block.type === 'kanban') {
    const wrap = el('div', {class: 'board-section'});
    const activeFilters = {};
    for (const f of block.filters || []) {
      const fKey = `${blockKey}::${f.key}`;
      const validVals = f.include_all === false ? [...(f.values || [])] : ['all', ...(f.values || [])];
      const defVal = f.default ?? (f.include_all === false ? (f.values?.[0] ?? 'all') : 'all');
      if (state.kanbanFilters[fKey] === undefined || !validVals.includes(state.kanbanFilters[fKey])) {
        state.kanbanFilters[fKey] = defVal;
      }
      activeFilters[f.key] = state.kanbanFilters[fKey];
    }

    const q = state.search.trim().toLowerCase();
    const matchesSearch = it => {
      if (!q) return true;
      return `${it.title} ${it.subtitle} ${it.badge} ${it.meta} ${it.details} ${JSON.stringify(it.tags || {})}`.toLowerCase().includes(q);
    };
    const matchesOtherFilters = (it, skipKey = null) => {
      if (!matchesSearch(it)) return false;
      for (const [fk, fv] of Object.entries(activeFilters)) {
        if (fk === skipKey) continue;
        if (!tagMatches(it.tags, fk, fv)) return false;
      }
      return true;
    };

    const lanes = block.columns.map(col => ({...col, items: col.items.filter(it => matchesOtherFilters(it))}));
    const count = lanes.reduce((n, col) => n + col.items.length, 0);
    const stage = state.boardStages.get(blockKey);
    const selected = lanes.findIndex((col, idx) => col.id === stage?.id && idx === stage.index);
    const candidates = selected < 0 ? block.columns.flatMap(col => col.items) : block.columns[selected].items;
    const list = state.boardLayouts.get(blockKey) ?? isMobileViewport();
    const picker = el('select', {
      class: 'filter-select stage-select', 'aria-label': '查看阶段',
      onchange: e => {
        const column = lanes[Number(e.target.value)];
        if (column) {
          state.boardStages.set(blockKey, {id: column.id, index: Number(e.target.value)});
          state.foldedLanes.delete(JSON.stringify([blockKey, column.id, Number(e.target.value)]));
        }
        else state.boardStages.delete(blockKey);
        renderMain();
      }
    }, [
      el('option', {value: '-1', text: `全部阶段 (${count})`, selected: selected < 0}),
      ...lanes.map((col, idx) => el('option', {value: idx, text: `${col.title} (${col.items.length})`, selected: selected === idx}))
    ]);
    wrap.appendChild(el('div', {class: 'board-tools'}, [
      picker,
      el('div', {class: 'layout-switch'}, ['分栏', '列表'].map((label, idx) => el('button', {
        type: 'button', text: label, 'aria-pressed': String(list === Boolean(idx)),
        onclick: () => { state.boardLayouts.set(blockKey, Boolean(idx)); renderMain(); }
      }))),
      block.title ? el('button', {type: 'button', class: 'dash-info', text: '说明',
        onclick: () => openDrawer('看板说明', block.title)}) : null
    ]));
    for (const f of block.filters || []) {
      const fKey = `${blockKey}::${f.key}`;
      const curVal = activeFilters[f.key];
      const opts = f.include_all === false ? [...(f.values || [])] : ['all', ...(f.values || [])];
      const pills = opts.map(v => {
        const cnt = candidates.filter(it => matchesOtherFilters(it, f.key) && tagMatches(it.tags, f.key, v)).length;
        const label = v === 'all' ? `${f.label}: 全部 (${cnt})` : `${v} (${cnt})`;
        return el('button', {
          type: 'button',
          class: `pill ${curVal === v ? 'active' : ''}`,
          text: label,
          onclick: () => { state.kanbanFilters[fKey] = v; renderMain(); }
        });
      });
      wrap.appendChild(el('div', {class: 'filter-pills'}, pills));
    }

    const asList = list || selected >= 0;
    const board = el('div', {class: `kanban-board${asList ? ' as-list' : ''}`, 'data-scroll-key': `${blockKey}::kanban-board`});
    const lanesOnScreen = [];
    const foldAll = el('button', {type: 'button', class: 'fold-all'});
    function syncFoldAll() {
      const folded = lanesOnScreen.every(lane => lane.folded());
      foldAll.textContent = folded ? '全部展开' : '全部折叠';
      foldAll.onclick = () => {
        for (const lane of lanesOnScreen) lane.setFolded(!folded);
        syncFoldAll();
      };
    }
    lanes.forEach((col, colIdx) => {
      if (selected >= 0 && selected !== colIdx) return;
      const laneKey = JSON.stringify([blockKey, col.id, colIdx]);
      const visibleItems = col.items;
      const itemsNode = el('div', {class: 'kanban-items', 'data-scroll-key': laneKey});
      const head = el('button', {type: 'button', class: 'kanban-col-head'}, [
        el('span', {class: 'lane-index', text: String(colIdx + 1).padStart(2, '0')}),
        el('span', {text: col.title}),
        el('span', {class: 'count-pill', text: visibleItems.length}),
        el('span', {class: 'fold-indicator', 'aria-hidden': 'true'})
      ]);
      const section = el('section', {class: `kanban-col tone-${col.tone || 'neutral'}`}, [head, itemsNode]);
      const folded = () => itemsNode.classList.contains('hidden');
      const setFolded = (closed, save = true) => {
        if (save) {
          if (closed) state.foldedLanes.add(laneKey);
          else state.foldedLanes.delete(laneKey);
        }
        itemsNode.classList.toggle('hidden', closed);
        head.setAttribute('aria-expanded', String(!closed));
      };
      head.onclick = () => {
        const pinned = section.getBoundingClientRect().top < head.getBoundingClientRect().top - 5;
        setFolded(!folded());
        syncFoldAll();
        if (pinned) section.scrollIntoView({block: 'start'});
      };
      setFolded(!q && state.foldedLanes.has(laneKey), false);
      lanesOnScreen.push({folded, setFolded});
      if (!visibleItems.length) itemsNode.appendChild(el('div', {class: 'kanban-empty', text: '暂无匹配项'}));
      for (const it of visibleItems) {
        const rowKey = JSON.stringify([blockKey, col.id, colIdx, it.id || it.title, it.badge]);
        const showDetails = () => openDrawer(it.title, it.details || it.subtitle, it.links || [], it.meta || it.badge || '');
        const row = el('article', {class: 'kanban-item'}, [
          (it.badge || it.meta) ? el('div', {class: 'kanban-item-top'}, [
            it.badge ? el('span', {class: `badge tone-${it.tone}`, text: it.badge}) : null,
            it.meta ? el('span', {class: 'kanban-item-meta', text: it.meta}) : null
          ]) : null,
          el('button', {type: 'button', class: 'kanban-item-title', text: it.title || '查看详情', onclick: showDetails}),
          it.subtitle ? el('div', {class: 'kanban-item-sub', text: plainMarkdown(it.subtitle)}) : null,
          it.metrics?.length ? el('div', {class: 'kanban-metrics'}, it.metrics.map(m =>
            el('span', {class: 'metric-chip', text: `${m.label}: ${m.value}`}))) : null,
          it.links?.length ? el('div', {class: 'kanban-links'}, it.links.slice(0, 2).map(l =>
            el('a', {class: 'direct-link', href: l.url, target: '_blank', rel: 'noopener noreferrer', text: `${l.label} ↗`}))) : null
        ]);
        row.onclick = e => {
          if (!e.target.closest('a, button') && !window.getSelection()?.toString().trim()) showDetails();
        };
        if (asList && (it.subtitle || it.metrics?.length || it.title?.length > 36)) {
          const toggle = el('button', {type: 'button', class: 'row-fold',
            'aria-label': `展开或收起 ${it.title}`}, [el('span', {class: 'fold-indicator', 'aria-hidden': 'true'})]);
          const update = () => {
            const expanded = state.expandedRows.has(rowKey);
            row.classList.toggle('compact', !expanded);
            toggle.setAttribute('aria-expanded', String(expanded));
          };
          toggle.onclick = () => {
            if (state.expandedRows.has(rowKey)) state.expandedRows.delete(rowKey);
            else state.expandedRows.add(rowKey);
            update();
          };
          row.prepend(toggle);
          update();
        }
        itemsNode.appendChild(row);
      }
      board.appendChild(section);
    });
    if (lanesOnScreen.length > 1) {
      syncFoldAll();
      wrap.querySelector('.board-tools').appendChild(foldAll);
    }
    wrap.appendChild(board);
    return wrap;
  }

  if (block.type === 'grouped_table') {
    const wrap = el('div', {class: 'visual-box ledger'});
    const allRows = block.rows || [];
    const activeFilters = {};
    let hasNonDefaultFilter = false;
    for (const f of block.filters || []) {
      const fKey = `${blockKey}::${f.key}`;
      const validVals = f.include_all === false ? [...(f.values || [])] : ['all', ...(f.values || [])];
      const defVal = f.default ?? (f.include_all === false ? (f.values?.[0] ?? 'all') : 'all');
      if (state.tableFilters[fKey] === undefined || !validVals.includes(state.tableFilters[fKey])) {
        state.tableFilters[fKey] = defVal;
      }
      activeFilters[f.key] = state.tableFilters[fKey];
      if (state.tableFilters[fKey] !== defVal) hasNonDefaultFilter = true;
    }

    const groupOpts = Array.isArray(block.group_by_options) ? block.group_by_options : [];
    const validGroupKeys = new Set([block.group_by, ...groupOpts.map(g => g.key)].filter(Boolean));
    const savedGroup = state.tableGroupBy[blockKey];
    const curGroupKey = (savedGroup && validGroupKeys.has(savedGroup)) ? savedGroup : (block.group_by ?? groupOpts[0]?.key ?? null);

    const q = state.search.trim().toLowerCase();
    const matchesSearch = r => {
      if (!q) return true;
      return JSON.stringify(r.cells).toLowerCase().includes(q) ||
        (r.group || '').toLowerCase().includes(q) ||
        (r.title || '').toLowerCase().includes(q) ||
        JSON.stringify(r.tags || {}).toLowerCase().includes(q);
    };
    const matchesFilters = (r, skipKey = null) => {
      if (!matchesSearch(r)) return false;
      for (const [fk, fv] of Object.entries(activeFilters)) {
        if (fk === skipKey) continue;
        if (!tagMatches(r.tags, fk, fv)) return false;
      }
      return true;
    };

    const rows = allRows.filter(r => matchesFilters(r));
    const cellClasses = mobileColumns(block.columns);

    const hasControls = block.filters?.length || groupOpts.length > 1;
    const expanded = state.expandedFilters.has(blockKey);
    const groupLabel = groupOpts.find(g => g.key === curGroupKey)?.label;
    const filters = Object.values(activeFilters).filter(v => v !== 'all');
    const description = [...filters, groupLabel].filter(Boolean).join(' · ');
    const reset = () => {
      state.search = '';
      for (const f of block.filters || []) delete state.tableFilters[`${blockKey}::${f.key}`];
      delete state.tableGroupBy[blockKey];
      renderMain();
    };
    const title = block.title || '明细';
    const heading = title.split('（')[0] || title;
    wrap.appendChild(el('div', {class: 'table-header-row'}, [
      heading === title ? el('strong', {text: title}) :
        el('button', {type: 'button', class: 'table-help', text: heading + ' ⓘ',
          onclick: () => openDrawer(heading, title)}),
      el('span', {class: 'table-count-note', text: `${rows.length} / ${allRows.length} 条`}),
      hasControls ? el('button', {
        type: 'button', class: 'filters-toggle', 'aria-expanded': String(expanded),
        text: expanded ? '收起筛选 ⌃' : '筛选与分组 ⌄',
        onclick: () => {
          if (expanded) state.expandedFilters.delete(blockKey);
          else state.expandedFilters.add(blockKey);
          renderMain();
        }
      }) : null
    ]));
    if (hasControls && (description || hasNonDefaultFilter || q)) {
      wrap.appendChild(el('div', {class: 'filter-summary'}, [
        el('span', {text: description || '全部'}),
        hasNonDefaultFilter || q || curGroupKey !== (block.group_by ?? groupOpts[0]?.key ?? null)
          ? el('button', {type: 'button', text: '重置', onclick: reset}) : null
      ]));
    }
    if (hasControls && expanded) {
      const controls = el('div', {class: 'table-controls'});
      const selectFilters = (block.filters || []).filter(f => f.mode === 'select');
      const pillFilters = (block.filters || []).filter(f => f.mode !== 'select');

      for (const f of pillFilters) {
        const fKey = `${blockKey}::${f.key}`;
        const curVal = activeFilters[f.key];
        const opts = f.include_all === false ? [...(f.values || [])] : ['all', ...(f.values || [])];
        controls.appendChild(el('div', {class: 'table-filter-row'}, [
          el('span', {class: 'filter-label', text: `${f.label}:`}),
          el('div', {class: 'filter-pills'}, opts.map(v => {
            const cnt = allRows.filter(r => matchesFilters(r, f.key) && tagMatches(r.tags, f.key, v)).length;
            return el('button', {
              type: 'button',
              class: `pill ${curVal === v ? 'active' : ''}`,
              text: v === 'all' ? `全部 (${cnt})` : `${v} (${cnt})`,
              onclick: () => { state.tableFilters[fKey] = v; renderMain(); }
            });
          }))
        ]));
      }

      if (selectFilters.length > 0) {
        const selRow = el('div', {class: 'table-filter-row'});
        for (const f of selectFilters) {
          const fKey = `${blockKey}::${f.key}`;
          const curVal = activeFilters[f.key];
          const allCnt = allRows.filter(r => matchesFilters(r, f.key)).length;
          const sel = el('select', {
            class: `filter-select ${curVal !== 'all' ? 'active' : ''}`,
            'aria-label': f.label,
            onchange: e => { state.tableFilters[fKey] = e.target.value; renderMain(); }
          });
          if (f.include_all !== false) {
            sel.appendChild(el('option', {value: 'all', text: `全部${f.label} (${allCnt})`, selected: curVal === 'all'}));
          }
          for (const v of f.values || []) {
            const cnt = allRows.filter(r => matchesFilters(r, f.key) && tagMatches(r.tags, f.key, v)).length;
            if (cnt === 0 && curVal !== v) continue;
            sel.appendChild(el('option', {value: v, text: `${v} (${cnt})`, selected: curVal === v}));
          }
          selRow.appendChild(el('span', {class: 'filter-label', text: `${f.label}:`}));
          selRow.appendChild(sel);
        }
        controls.appendChild(selRow);
      }

      if (groupOpts.length > 1) {
        controls.appendChild(el('div', {class: 'table-filter-row'}, [
          el('span', {class: 'filter-label', text: '分组方式:'}),
          el('div', {class: 'filter-pills'}, groupOpts.map(g => el('button', {
            type: 'button',
            class: `pill ${curGroupKey === g.key ? 'active' : ''}`,
            text: g.label,
            onclick: () => { state.tableGroupBy[blockKey] = g.key; renderMain(); }
          })))
        ]));
      }
      wrap.appendChild(controls);
    }

    const groups = new Map();
    for (const r of rows) {
      const g = curGroupKey ? rowGroupValue(r, curGroupKey, activeFilters) : '';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(r);
    }
    const tWrap = el('div', {class: 'table-wrap'});
    const table = el('table', {class: 'data-table mobile-cards'});
    table.appendChild(el('thead', {}, [el('tr', {}, (block.columns || []).map(c => el('th', {text: c.label})))]));
    const tbody = el('tbody');
    if (rows.length === 0) {
      tbody.appendChild(el('tr', {}, [el('td', {
        colspan: Math.max(1, (block.columns || []).length),
        style: 'text-align:center;color:var(--muted);padding:24px',
        text: '当前筛选条件下没有匹配的记录。'
      })]));
    } else {
      for (const [gName, gRows] of groups.entries()) {
        const groupId = JSON.stringify([blockKey, curGroupKey, gName]);
        if (gName) {
          const folded = !q && state.collapsedGroups.has(groupId);
          tbody.appendChild(el('tr', {class: 'group-row'}, [el('td', {colspan: block.columns.length}, [
            el('button', {
              type: 'button', class: 'group-toggle', 'aria-expanded': String(!folded), disabled: Boolean(q),
              onclick: () => {
                if (folded) state.collapsedGroups.delete(groupId);
                else state.collapsedGroups.add(groupId);
                renderMain();
              }
            }, [
              el('span', {'aria-hidden': 'true', text: q ? '' : folded ? '›' : '⌄'}),
              el('span', {text: gName}), el('small', {text: gRows.length})
            ])
          ])]));
          if (folded) continue;
        }
        for (const r of gRows) {
          const showRow = () => {
            openDrawer(r.title, r.details, r.links || [], gName || r.group);
            const fields = el('dl', {class: 'row-fields'});
            for (const c of block.columns) {
              const value = r.cells[c.key];
              if (value) fields.append(el('dt', {text: c.label}), el('dd', {text: value}));
            }
            $('drawer-body').prepend(fields);
          };
          tbody.appendChild(el('tr', {
            class: 'clickable', onclick: showRow
          }, (block.columns || []).map((c, idx) => {
            const rawVal = r.cells?.[c.key];
            const val = rawVal === null || rawVal === undefined ? '' : String(rawVal);
            if (idx === 0) {
              return el('td', {'data-label': c.label}, [el('div', {class: 'cell-with-link'}, [
                el('button', {type: 'button', class: 'row-name', text: val || r.title || '查看详情'}),
                r.links?.length ? el('a', {
                  class: 'row-link-chip', href: r.links[0].url, target: '_blank', rel: 'noopener noreferrer',
                  text: '↗', title: r.links[0].label, 'aria-label': r.links[0].label, onclick: e => e.stopPropagation()
                }) : null
              ])]);
            }
            if (cellClasses[idx] === 'row-status') {
              if (!val.trim()) return el('td', {'data-label': c.label});
              return el('td', {class: 'row-status', 'data-label': c.label}, [el('span', {class: `badge tone-${r.tone || 'neutral'}`, text: val})]);
            }
            return el('td', {class: cellClasses[idx], 'data-label': c.label, text: val});
          })));
        }
      }
    }
    table.appendChild(tbody);
    tWrap.appendChild(table);
    wrap.appendChild(tWrap);
    return wrap;
  }

  if (block.type === 'chart_panel' && block.chart) {
    return renderChart(block.chart);
  }
  return null;
}

function renderWaitingCard(item) {
  const key = waitingKey(item);
  const isExpanded = state.waitingExpanded.has(key);
  const isComposerOpen = state.waitingComposerOpen.has(key);
  const isBusy = state.waitingBusy.has(key);
  const outcome = state.batch?.results.get(key);
  const confirmSettle = state.waitingConfirmSettle.has(key);
  const la = item.latest_action;
  const isUnknownLock = la && la.status === 'unknown';
  const hasHubDecisions = Boolean(item.direct_send_blocked || (Array.isArray(item.inbox_decisions) && item.inbox_decisions.length > 0));

  const badges = [];
  badges.push(el('span', {class: `badge tone-${item.tone || 'neutral'}`, text: item.category_label}));
  if (state.selectedProject === 'all') {
    badges.push(el('span', {class: 'badge tone-accent', text: item.project_name}));
  }
  if (item.group) {
    badges.push(el('span', {class: 'badge tone-neutral', text: item.group}));
  }
  if (item.is_readonly_review) {
    badges.push(el('span', {class: 'badge tone-info', text: '只读审查'}));
  }
  if (item.snoozed) {
    badges.push(el('span', {
      class: 'badge tone-neutral',
      text: item.snoozed_until ? `已静音至 ${fmtTime(item.snoozed_until)}` : '已静音 (Snoozed)'
    }));
  }
  if (item.stalled_warning) {
    badges.push(el('span', {class: 'badge tone-danger', text: `滞留 ${fmtAgeHours(item.age_hours)}`}));
  } else if (item.age_hours !== null && item.age_hours !== undefined) {
    badges.push(el('span', {class: 'badge tone-neutral', text: `等待 ${fmtAgeHours(item.age_hours)}`}));
  }
  if (item.evidence_incomplete) {
    badges.push(el('span', {class: 'badge tone-warning', text: '证据待补齐'}));
  }

  let actionBanner = null;
  const hubLink = state.projects.find(p => p.id === item.project_id)?.hub_link;
  const olderReview = la?.hub_review && la.updated_at < Date.parse(item.updated_at);
  const reviewPending = !olderReview && la?.hub_review === 'pending' && la.status === 'completed' &&
    Date.now() - la.updated_at < 10 * 60_000;
  if (isUnknownLock) {
    actionBanner = el('div', {class: 'waiting-action-banner'}, [
      el('span', {text: `上次操作 (${la.action}) 投递或回读结果不确定 (${la.error_code || 'unknown'})，已锁定防重，请打开线程核对`}),
      el('button', {
        type: 'button',
        class: 'btn small warning',
        text: '确认已人工核对',
        onclick: e => {
          e.stopPropagation();
          ackUnknownWaitingAction(la.action_id, key);
        }
      })
    ]);
  } else if (la?.hub_review && la.status === 'completed') {
    const result = {
      pending: reviewPending ? '等待 Hub 核查' : '尚未收到核查结果，请查看 Hub',
      resumed: 'Hub 已确认接续，等待下一次扫描',
      watching: 'Hub 已核实跟进安排，等待触发',
      dependency: 'Hub 确认仍有前置依赖，等待解阻',
      decision: 'Hub 确认需要你拍板，请查看待决',
      hold: 'Hub 确认暂停，保留原安排',
      done: 'Hub 确认已完成，等待状态同步',
      unresolved: 'Hub 尚未解决，请查看具体阻塞'
    }[la.hub_review];
    actionBanner = el('div', {class: 'waiting-action-banner'}, [
      el('span', {text: (olderReview ? '上次核查 · ' : '') + result + ' · ' + fmtTime(la.updated_at)}),
      hubLink ? el('a', {href: safeHref(hubLink), text: '查看 Hub ↗'}) : null
    ]);
  } else if (la && la.status === 'completed' && la.updated_at && (Date.now() - la.updated_at) < 30 * 60 * 1000) {
    const actMap = {nudge: '此前已提醒 Owner', message: '已发指令', settle: '已结案', snooze: '已静音', unsnooze: '已取消静音'};
    actionBanner = el('div', {class: 'waiting-action-banner tone-success'}, [
      el('span', {text: `${actMap[la.action] || la.action} · ${fmtTime(la.updated_at)}`})
    ]);
  }

  // Wake source chips
  const wakeChips = [];
  for (const ws of item.wake_sources || []) {
    wakeChips.push(el('span', {class: `wake-chip tone-${ws.tone || 'neutral'}`, text: ws.label}));
  }
  if (wakeChips.length === 0) {
    wakeChips.push(el('span', {
      class: `wake-chip tone-${item.evidence_incomplete ? 'warning' : 'danger'}`,
      text: item.evidence_incomplete ? '待补齐定时/上下文证据' : '无自动唤醒源'
    }));
  }

  const links = [];
  const t3Href = safeHref(item.link);
  if (t3Href) links.push(el('a', {href: t3Href, text: '打开 T3 线程 ↗'}));
  for (const pr of (item.prs || []).slice(0, 3)) {
    const prHref = safeHref(pr.url);
    const prLabel = `${pr.label || pr.key} (${pr.state})`;
    if (prHref) {
      links.push(el('a', {href: prHref, target: '_blank', rel: 'noopener noreferrer', text: `${prLabel} ↗`}));
    } else {
      links.push(el('span', {class: 'wake-chip', text: prLabel}));
    }
  }

  // 1-click intervention buttons
  const actionBtns = [];
  if (hasHubDecisions) {
    actionBtns.push(el('button', {
      type: 'button',
      class: 'btn primary small',
      text: `去待决中心 (${item.inbox_decisions?.length || 1})`,
      onclick: e => {
        e.stopPropagation();
        state.ossRepo = '';
        state.selectedProject = item.project_id;
        state.activeDashViewIdx = state.dashboardViews.get(item.project_id) ?? 0;
        state.activeTab = 'decisions';
        state.decisionFilter = 'all';
        state.search = '';
        closeMobileSidebar();
        updateDecisionsBadge();
        updateWaitingBadge();
        renderNav();
        renderMain();
        if (isMobileViewport()) {
          window.scrollTo({top: 0, behavior: 'instant'});
        }
      }
    }));
  } else {
    if (!item.nudge_blocked_reason && item.category !== 'paused_hold') actionBtns.push(el('button', {
      type: 'button',
      class: `btn small ${item.category === 'stuck_dead_wait' ? 'primary' : ''}`,
      disabled: isBusy || isUnknownLock || reviewPending,
      text: reviewPending ? '等待 Hub 核查' : isBusy ? '处理中...' : la?.hub_review ? '请 Hub 复查' : '请 Hub 核查',
      title: '请项目 Hub 独立核实状态、阻塞原因和接续安排',
      onclick: e => {
        e.stopPropagation();
        runWaitingAction(item, 'nudge');
      }
    }));
    actionBtns.push(el('button', {
      type: 'button',
      class: `btn ghost small ${isComposerOpen ? 'active' : ''}`,
      disabled: isBusy || isUnknownLock,
      text: isComposerOpen ? '收起指令框' : '给 Owner 留言',
      onclick: e => {
        e.stopPropagation();
        if (state.waitingComposerOpen.has(key)) state.waitingComposerOpen.delete(key);
        else state.waitingComposerOpen.add(key);
        renderMain();
      }
    }));
  }

  if (confirmSettle) {
    actionBtns.push(el('button', {
      type: 'button',
      class: 'btn danger small',
      disabled: isBusy || isUnknownLock,
      text: '确认结案 (Settle)?',
      onclick: e => {
        e.stopPropagation();
        runWaitingAction(item, 'settle');
      }
    }));
    actionBtns.push(el('button', {
      type: 'button',
      class: 'btn ghost small',
      text: '取消',
      onclick: e => {
        e.stopPropagation();
        state.waitingConfirmSettle.delete(key);
        renderMain();
      }
    }));
  } else {
    actionBtns.push(el('button', {
      type: 'button',
      class: 'btn ghost small',
      disabled: isBusy || isUnknownLock,
      text: '结案',
      title: '将该线程标记为 Settled（已收尾）',
      onclick: e => {
        e.stopPropagation();
        state.waitingConfirmSettle.add(key);
        renderMain();
      }
    }));
  }

  actionBtns.push(el('button', {
    type: 'button',
    class: 'btn ghost small',
    disabled: isBusy || isUnknownLock,
    text: item.snoozed ? '取消静音' : '静音 24h',
    title: item.snoozed ? '取消线程静音提醒' : '将该线程静音 24 小时（仅静音提醒，不会暂停后台执行）',
    onclick: e => {
      e.stopPropagation();
      runWaitingAction(item, item.snoozed ? 'unsnooze' : 'snooze', {snoozeHours: 24});
    }
  }));

  actionBtns.push(el('button', {
    type: 'button',
    class: 'btn ghost small',
    text: isExpanded ? '收起 ↑' : '详情与操作 ↓',
    onclick: e => {
      e.stopPropagation();
      if (state.waitingExpanded.has(key)) state.waitingExpanded.delete(key);
      else state.waitingExpanded.add(key);
      renderMain();
    }
  }));

  // Optional inline message composer (preserves draft & focus!)
  let composerNode = null;
  if (isComposerOpen && !hasHubDecisions) {
    const ta = el('textarea', {
      placeholder: '输入发给该线程 Owner 的具体指令（如：先 rebase 最新 main 并重跑 CI；或：暂缓推进等 #1234 合入后再续）...',
      oninput: e => {
        state.waitingDrafts.set(key, e.target.value);
      },
      onblur: () => {
        if (state.pendingRenderMain) {
          state.pendingRenderMain = false;
          renderMain();
        }
      }
    });
    ta.value = state.waitingDrafts.get(key) ?? '';
    composerNode = el('div', {
      class: 'waiting-composer',
      onclick: e => e.stopPropagation()
    }, [
      ta,
      el('div', {class: 'waiting-composer-footer'}, [
        el('span', {style: 'font-size:12px;color:var(--muted)', text: '直接发给 Owner。需要独立核查时请使用「请 Hub 核查」。'}),
        el('div', {style: 'display:flex;gap:6px'}, [
          el('button', {
            type: 'button',
            class: 'btn ghost small',
            text: '取消',
            onclick: () => {
              state.waitingComposerOpen.delete(key);
              renderMain();
            }
          }),
          el('button', {
            type: 'button',
            class: 'btn primary small',
            disabled: isBusy || isUnknownLock,
            text: isBusy ? '发送中...' : '发送指令',
            onclick: () => {
              const txt = (state.waitingDrafts.get(key) ?? '').trim();
              if (!txt) {
                showToast('请先输入指令内容');
                return;
              }
              runWaitingAction(item, 'message', {note: txt});
            }
          })
        ])
      ])
    ]);
  }

  let detailsNode = null;
  if (isExpanded) {
    const dChildren = [];
    if (item.suggested_action) {
      dChildren.push(el('div', {}, [
        el('div', {class: 'sec-label', text: '建议下一步'}),
        markdown(item.suggested_action, 'sec-text')
      ]));
    }
    if (item.last_message_full || item.last_message_excerpt) {
      dChildren.push(el('div', {}, [
        el('div', {class: 'sec-label', text: `Owner 最新发言 (${item.last_message_role || 'assistant'})`}),
        markdown(item.last_message_full || item.last_message_excerpt, 'sec-text')
      ]));
    }
    const metaBits = [
      `状态: ${item.status || 'unknown'}`,
      item.branch ? `分支: ${item.branch}` : null,
      item.updated_at ? `最后活跃: ${fmtTime(item.updated_at)}` : null,
      item.evidence_incomplete ? '注: 尚未完成完整上下文或定时任务回读，分类保守处理' : null
    ].filter(Boolean);
    dChildren.push(el('div', {style: 'font-size:12px;color:var(--muted)', text: metaBits.join(' · ')}));
    detailsNode = el('div', {class: 'card-details'}, dChildren);
  }

  return el('article', {
    class: `card waiting-card cat-${item.category}`,
    onclick: e => {
      if (e.target.closest('button, a, input, textarea, select, label, .card-details, .waiting-composer')) return;
      if (window.getSelection?.()?.toString().trim()) return;
      if (state.waitingExpanded.has(key)) state.waitingExpanded.delete(key);
      else state.waitingExpanded.add(key);
      renderMain();
    }
  }, [
    outcome && outcome.version === item.updated_at && !(outcome.status === 'sent' && la?.hub_review)
      ? el('div', {class: 'wake-outcome ' + outcome.status, text: outcome.reason}) : null,
    actionBanner,
    el('div', {class: 'card-badges'}, badges),
    el('h3', {class: 'card-title', text: item.title}),
    el('div', {class: 'waiting-reason-box'}, [
      el('div', {class: 'waiting-reason-text', text: (la?.hub_review ? '扫描依据 · ' : '') + item.waiting_for}),
      item.nudge_blocked_reason === 'nudge_hub_unavailable'
        ? el('small', {class:'wake-chip tone-warning', text:nudgeBlockLabel(item.nudge_blocked_reason)}) : null,
      item.category === 'stuck_dead_wait' && item.batch_nudge_blocked_reason
        ? el('small', {class: 'wake-chip tone-warning', text: nudgeBlockLabel(item.batch_nudge_blocked_reason)}) : null,
      isExpanded ? el('div', {class: 'waiting-wake-row'}, wakeChips) : null
    ]),

    el('div', {class: 'card-controls'}, [
      el('div', {class: 'card-links'}, links),
      el('div', {class: 'waiting-actions'}, isExpanded || confirmSettle || isComposerOpen
        ? actionBtns : [actionBtns[0], actionBtns.at(-1)])
    ]),
    composerNode,
    detailsNode
  ]);
}

// Preserve a real reading target, not a document offset. Prefer the control
// being pressed or edited; otherwise use a visible option near the reading line.
let pressedControl = null;
document.addEventListener('pointerdown', e => {
  pressedControl = e.target.closest('.decision-card button, .decision-card input, .decision-card textarea, .decision-card select');
}, true);
document.addEventListener('pointercancel', () => { pressedControl = null; }, true);
document.addEventListener('pointerup', () => {
  const target = pressedControl;
  if (!target) return;
  setTimeout(() => { if (pressedControl === target) pressedControl = null; }, 500);
}, true);
document.addEventListener('click', e => {
  // A touch ending over a replacement must never activate its new choice.
  if (e.detail && pressedControl && (!pressedControl.isConnected || !pressedControl.contains(e.target))) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  pressedControl = null;
}, true);

function captureDecisionView() {
  if (state.activeTab !== 'decisions') return null;
  const content = $('content');
  const top = document.querySelector('.topbar').getBoundingClientRect().bottom;
  const bottom = $('submit-bar').classList.contains('hidden') ? innerHeight : $('submit-bar').getBoundingClientRect().top;
  const line = top + (bottom-top)*0.4;
  const anchors = [];
  for (const row of content.querySelectorAll('.decision-card, .report-item, .answer-card')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= top || rect.top >= bottom) continue;
    const controls = row.querySelectorAll('button, textarea, select, input, .card-title, .card-tldr, .sec-text, summary');
    for (const node of [row, ...controls]) {
      const bounds = node.getBoundingClientRect();
      if (!bounds.height || bounds.bottom <= top || bounds.top >= bottom) continue;
      let score = Math.abs((bounds.top+ bounds.bottom)/2-line);
      if (node===pressedControl) score = -Infinity;
      else if (node===document.activeElement) score = -innerHeight;
      else if (node.matches('.opt-btn')) score -= 50;
      else if (node===row) score += innerHeight;
      anchors.push({node,y:bounds.top,score});
    }
  }
  return anchors.sort((a,b)=>a.score-b.score);
}

function restoreDecisionView(anchors) {
  const anchor = anchors?.find(a=>a.node.isConnected && a.node.getClientRects().length);
  if (!anchors) return;
  const content = $('content');
  if (!anchor) {
    if (!content.querySelector('.decision-card')) content.style.marginBlock = '';
    return;
  }
  const dy = () => anchor.node.getBoundingClientRect().top - anchor.y;
  if (dy() === 0) return;
  // A short list can no longer scroll far enough after rows disappear.
  // Keep only the space needed at the edge until navigation or the next update.
  content.style.marginBlock = '';
  window.scrollBy({top:Math.round(dy()),behavior:'instant'});
  const rest = dy();
  if (rest >= 1) {
    content.style.marginBlockEnd = Math.ceil(rest)+'px';
    window.scrollBy({top:Math.round(rest),behavior:'instant'});
  }
  // Fractional line heights and whole-pixel scroll positions must not
  // accumulate a one-pixel drift on each alternating update.
  const residual = dy();
  if (residual) content.style.marginBlockStart = -residual+'px';
}

const decisionVersions = new WeakMap();
function decisionRow(card, previous) {
  const {replies} = card;
  const key = cardKey(card);
  const version = decisionVersion(card,state.posting.get(key),state.expandedCards.has(key));
  const replyVersion = JSON.stringify(replies);
  const saved = previous && decisionVersions.get(previous);
  if (saved?.version === version) {
    const badge = previous.querySelector('.slot-badge');
    if (badge) {
      badge.classList.toggle('hidden', !card.slot);
      badge.textContent = card.slot ? '槽位 '+card.slot : '';
    }
    if (saved.replyVersion === replyVersion) return previous;
    const slot = previous.querySelector('.reply-slot');
    if (slot && (!card.submission || replies?.length)) {
      slot.replaceWith(decisionReplies(card));
      saved.replyVersion = replyVersion;
      return previous;
    }
  }
  const node = renderDecisionCard(card);
  decisionVersions.set(node,{version,replyVersion});
  return node;
}

function renderMain(anchors = null) {
  if (document.activeElement?.dataset?.composing) return;
  const proj = state.projects.find(p => p.id === state.selectedProject) ?? null;
  const dashboardTab = state.activeTab === 'dashboard';
  const portfolio = dashboardTab && state.selectedProject === 'all';
  $('app-shell').classList.toggle('waiting-active', state.activeTab === 'waiting');
  $('app-shell').classList.toggle('dashboard-active', dashboardTab);
  $('app-shell').classList.toggle('portfolio-active', portfolio);
  $('view-title').textContent = proj ? proj.name : '全部项目';

  const meta = $('view-meta');
  const toolbar = $('toolbar');
  const feed = $('content');
  const content = state.activeTab === 'decisions' ? document.createDocumentFragment() : feed;
  const decisions = [];
  const live = anchors && content !== feed;
  const previous = new Map();
  if (live) {
    for (const node of feed.querySelectorAll('.decision-card')) previous.set(node.dataset.key,node);
  }
  const renderScope = `${state.selectedProject}::${state.activeTab}::${state.activeDashViewIdx}`;
  const sameScope = state.lastRenderScope === renderScope;
  const filterScope = JSON.stringify([renderScope,state.decisionFilter,state.ossRepo,state.search]);
  if (state.lastFilterScope !== filterScope) feed.style.marginBlock = '';
  state.lastFilterScope = filterScope;
  const savedMetaScrollLeft = sameScope ? meta.scrollLeft : 0;
  const savedKeyedScrolls = new Map();
  const savedToolbarPillScrolls = [];
  const savedContentPillScrolls = [];
  if (sameScope) {
    for (const node of feed.querySelectorAll('[data-scroll-key]')) {
      const k = node.getAttribute('data-scroll-key');
      if (k) savedKeyedScrolls.set(k, {left: node.scrollLeft, top: node.scrollTop});
    }
    for (const node of toolbar.querySelectorAll('.filter-pills')) {
      savedToolbarPillScrolls.push(node.scrollLeft);
    }
    for (const node of feed.querySelectorAll('.filter-pills')) {
      savedContentPillScrolls.push(node.scrollLeft);
    }
  }
  state.lastRenderScope = renderScope;

  meta.innerHTML = '';
  if (proj) {
    meta.appendChild(el('span', {text: `同步: ${fmtTime(proj.synced_at)}`}));
    if (proj.sync_error) meta.appendChild(el('span', {class: 'badge tone-danger', text: `同步异常 (${proj.sync_error}) · 显示上次缓存`}));
    if (!proj.transport_ready) meta.appendChild(el('span', {class: 'badge tone-warning', text: 'T3 MCP 未配置 · 仅只读预览'}));
    if (proj.hub_link) meta.appendChild(el('a', {href: proj.hub_link, text: '打开 Hub ↗'}));
    if (proj.side_chat_link) meta.appendChild(el('a', {href: proj.side_chat_link, text: `${proj.side_chat_name} ↗`}));
  } else {
    const reportCount=state.reports.filter(isUnreadReport).length;
    meta.appendChild(el('span', {text: `共 ${state.projects.length} 个项目 · ${state.allDecisions.length} 项待决`+
      (reportCount ? ` · ${reportCount} 条未读汇报` : '')}));
  }

  for (const btn of $('main-tabs').querySelectorAll('.tab')) {
    const tabName = btn.getAttribute('data-tab');
    btn.classList.toggle('active', tabName === state.activeTab);
    btn.setAttribute('aria-pressed', String(tabName === state.activeTab));
  }
  const mTabbar = $('mobile-tabbar');
  if (mTabbar) {
    for (const btn of mTabbar.querySelectorAll('.mobile-tab')) {
      const tabName = btn.getAttribute('data-tab');
      const isAct = tabName === state.activeTab;
      btn.classList.toggle('active', isAct);
      if (isAct) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
  }

  const prevSearchFocused = document.activeElement && toolbar.contains(document.activeElement) && document.activeElement.classList.contains('search-input');
  const prevSelStart = prevSearchFocused ? document.activeElement.selectionStart : null;
  const prevSelEnd = prevSearchFocused ? document.activeElement.selectionEnd : null;
  toolbar.innerHTML = '';
  if (content === feed) feed.innerHTML = '';
  const restoreViewState = () => {
    if (sameScope) {
      meta.scrollLeft = savedMetaScrollLeft;
      for (const node of feed.querySelectorAll('[data-scroll-key]')) {
        const saved = savedKeyedScrolls.get(node.getAttribute('data-scroll-key'));
        if (saved) {
          node.scrollLeft = saved.left;
          node.scrollTop = saved.top;
        }
      }
      toolbar.querySelectorAll('.filter-pills').forEach((node, idx) => {
        if (idx < savedToolbarPillScrolls.length) node.scrollLeft = savedToolbarPillScrolls[idx];
      });
      feed.querySelectorAll('.filter-pills').forEach((node, idx) => {
        if (idx < savedContentPillScrolls.length) node.scrollLeft = savedContentPillScrolls[idx];
      });
    }
    if (!prevSearchFocused) return;
    const inp = toolbar.querySelector('.search-input');
    if (inp) {
      inp.focus({preventScroll: true});
      try { if (prevSelStart !== null) inp.setSelectionRange(prevSelStart, prevSelEnd ?? prevSelStart); } catch {}
    }
  };

  try {

  if (state.activeTab === 'decisions') {
    let list = proj ? state.allDecisions.filter(c => c.project_id === proj.id) : state.allDecisions;
    const isHistory = ['reports','answers'].includes(state.decisionFilter);
    const byRepo = proj?.id === 'oss'
      ? ossQueue(list,state.ossRepo,state.decisionFilter,isHistory ? ()=>true : matchesDecision) : null;
    if (byRepo) list = byRepo.scoped;
    const reports=state.reports.filter(r=>!proj || r.project_id===proj.id);
    const reportCount=reports.filter(isUnreadReport).length;
    const allReplies = [...state.answers, ...(state.progress?.answers || [])];
    const unread = allReplies.filter(r => !r.read_at && (!proj || r.project_id === proj.id));
    const progressUnread = unread.filter(r=>r.chat_link);
    const archivedUnread = unread.filter(r=>!r.chat_link && !currentAnswerCard(r));
    const filters = [
      ['all', `全部 (${list.length+(state.ossRepo ? 0 : reportCount+progressUnread.length)})`],
      ['reports', reportCount ? `汇报 · ${reportCount} 未读` : '汇报'],
      ['answers', unread.length ? `问答 · ${unread.length} 未读` : '问答历史'],
      ...[['submittable','可提交'], ['read_only','仅预览'], ['in_flight','处理中']].map(([id,label])=>
        [id, label+' ('+list.filter(c=>inDecisionStatus(c,id)).length+')'])
    ];
    toolbar.appendChild(el('div', {class: 'filter-pills'}, filters.map(([id, label]) => el('button', {
      type: 'button',
      class: `pill ${state.decisionFilter === id ? 'active' : ''}`,
      text: label,
      onclick: () => {
        if (id==='reports') return showReports();
        state.answerScope=null;
        state.decisionFilter = id;
        renderMain();
        if (id === 'answers') { loadOverview().catch(() => {}); }
      }
    }))));
    const search = el('input', {
      class: 'search-input',
      type: 'search',
      value: state.search,
      placeholder: byRepo && !isHistory ? '搜索待决' : '搜索工单、决定、汇报或回复',
      oninput: e => { state.search = e.target.value; renderMain(); }
    });
    toolbar.appendChild(byRepo && !isHistory ? el('div',{class:'repo-tools'},[repoSelector(byRepo),search]) : search);

    if (byRepo && state.ossRepo && !isHistory) {
      toolbar.appendChild(el('div',{id:'repo-held',class:'repo-notice',hidden:true}));
    }
    const unavailable=state.projects.filter(p=>(p.report_error || p.sync_error) && (!proj || p.id===proj.id));
    if (unavailable.length) content.appendChild(el('div',{class:'card tone-warning',role:'status',
      text:unavailable.map(p=>p.name).join('、')+' 的汇报同步异常，可能缺少最新消息。'}));
    const repoFiltered = byRepo && !isHistory && state.ossRepo;
    if (!repoFiltered) renderReports(content,reports);
    else if (reportCount || unread.length) content.appendChild(el('div',{class:'repo-notice',
      text:'仓库仅筛选待决，其他未读消息请查看「汇报」和「问答」。'}));
    if (state.decisionFilter==='reports') return;
    const qaGaps=state.projects.filter(p=>p.qa_error && (!proj || p.id===proj.id));
    if (qaGaps.length) content.appendChild(el('p',{class:'answer-status',role:'status',
      text:qaGaps.map(p=>p.name).join('、')+' 的原卡问答暂未同步，已有待决仍可查看。'}));
    const history = state.decisionFilter === 'answers';
    const unreadCount = allReplies.filter(r => !r.read_at).length;
    if (unreadCount > unread.length || (unread.length && !history && state.decisionFilter !== 'all')) {
      content.appendChild(el('button', {class:'btn answer-notice',type:'button',
        text:`全部项目有 ${unreadCount} 条未读问答 · 查看`,
        onclick:()=>{state.decisionFilter='answers';selectProject('all');loadOverview().catch(()=>{});}}));
    } else if (!history && archivedUnread.length) {
      content.appendChild(el('button',{class:'btn answer-notice',type:'button',
        text:'历史版本有 '+archivedUnread.length+' 条未读 · 查看问答',onclick:showProgressReplies}));
    }
    if (history) {
      const query=searchText(state.search.trim());
      if (state.answerScope) content.appendChild(el('button',{type:'button',class:'btn ghost',
        text:'仅看此卡的问答 · 查看全部',onclick:()=>{state.answerScope=null;renderMain();}}));
      const groups=new Map();
      for (const r of [...(state.answerHistory ?? state.answers), ...(state.progress?.answers || [])]) {
        if (proj && r.project_id!==proj.id) continue;
        if (state.answerScope && (r.chat_link || cardKey(r)!==state.answerScope)) continue;
        const key=JSON.stringify(r.chat_link ? ['chat',r.item_id] :
          [r.project_id,r.event_key,r.presentation_digest,r.owner_thread_id]);
        if (!groups.has(key)) groups.set(key,[]);
        groups.get(key).push(r);
      }
      const matching=[...groups.values()].filter(group=>!query || group.some(r=>replyMatches(r,query)));
      const hasUnread = turns=>turns.some(r=>r.read_at==null);
      matching.sort((a,b)=>Number(hasUnread(b))-Number(hasUnread(a)) || b[0].answered_at-a[0].answered_at);
      for (const group of matching) content.appendChild(group[0].chat_link ? progressReplyCard(group[0]) : answerGroup(group));
      if (!matching.length) content.appendChild(el('div',{class:'empty-state',text:'暂无匹配的问答。'}));
      return;
    }
    if (state.decisionFilter==='all' && !repoFiltered) {
      const query=searchText(state.search.trim());
      for (const r of progressUnread) if (!query || replyMatches(r,query)) content.appendChild(progressReplyCard(r));
    }
    list = byRepo ? byRepo.visible : list.filter(c=>inDecisionStatus(c,state.decisionFilter) && matchesDecision(c));
    if (list.length === 0 && byRepo && state.ossRepo) {
      content.appendChild(el('div', {class:'empty-state', text:'当前仓库没有匹配的待决卡片。'}));
      return;
    }
    if (list.length === 0) {
      if (!content.childElementCount) content.appendChild(el('div', {class: 'empty-state', text: '当前筛选下没有待决卡片。'}));
    } else {
      for (const c of list) decisions.push(decisionRow(c, previous.get(cardKey(c))));
    }
    return;
  }

  if (state.activeTab === 'waiting') {
    const wd = state.waitingDataScope === state.selectedProject ? state.waitingData : null;
    const allItems = Array.isArray(wd?.items) ? wd.items : [];
    const scopedItems = state.waitingHideReadonly
      ? allItems.filter(it => !it.is_readonly_review)
      : allItems;
    const hiddenReadonlyCount = allItems.length - allItems.filter(it => !it.is_readonly_review).length;

    const countByCat = {
      stuck_dead_wait: 0,
      waiting_user: 0,
      waiting_prerequisite: 0,
      waiting_external: 0,
      paused_hold: 0,
      healthy_async: 0
    };
    for (const it of scopedItems) {
      if (it.category in countByCat) countByCat[it.category]++;
    }
    const attentionCount = scopedItems.filter(it => it.category !== 'healthy_async').length;

    const filterOpts = [
      ['attention', '需关注', attentionCount], ['stuck_dead_wait', '疑似死等', countByCat.stuck_dead_wait],
      ['waiting_user', '等你拍板', countByCat.waiting_user], ['waiting_prerequisite', '等前置', countByCat.waiting_prerequisite],
      ['waiting_external', '等外部', countByCat.waiting_external], ['paused_hold', '已暂停', countByCat.paused_hold],
      ['healthy_async', '正常异步', countByCat.healthy_async], ['all', '全部', scopedItems.length]
    ];
    toolbar.appendChild(el('div', {class: 'triage-rail'}, filterOpts.map(([id, label, count]) => el('button', {
      type: 'button', class: 'triage-filter ' + id,
      'aria-pressed': String(state.waitingFilter === id),
      onclick: () => { state.waitingFilter = id; renderMain(); }
    }, [el('strong', {text: wd ? count : '–'}), el('span', {text: label})]))));

    const toggleCb = el('input', {
      type: 'checkbox',
      onchange: e => {
        state.waitingHideReadonly = Boolean(e.target.checked);
        renderMain();
      }
    });
    toggleCb.checked = state.waitingHideReadonly;

    const sortSel = el('select', {
      class: 'filter-select',
      'aria-label': '排序方式',
      onchange: e => { state.waitingSort = e.target.value; renderMain(); }
    }, [
      el('option', {value: 'urgency', text: '按紧急度', selected: state.waitingSort === 'urgency'}),
      el('option', {value: 'oldest', text: '等待最久', selected: state.waitingSort === 'oldest'}),
      el('option', {value: 'recent', text: '最近活跃', selected: state.waitingSort === 'recent'})
    ]);

    toolbar.appendChild(el('div', {class: 'waiting-toolbar-right'}, [
      el('label', {class: 'waiting-toggle', title: '隐藏日常只读 PR/PMC 审查观察线程，聚焦你主导的业务任务'}, [
        toggleCb,
        el('span', {text: `隐藏只读审查${hiddenReadonlyCount > 0 ? ` (${hiddenReadonlyCount})` : ''}`})
      ]),
      sortSel,
      el('input', {
        class: 'search-input',
        type: 'search',
        value: state.search,
        placeholder: '搜索任务、PR、原因',
        'aria-label': '筛选等待任务',
        oninput: e => {
          state.search = e.target.value;
          if (!e.isComposing) renderMain();
        },
        oncompositionstart: e => { e.target.dataset.composing = 'true'; },
        oncompositionend: e => { delete e.target.dataset.composing; state.search = e.target.value; renderMain(); }
      }),
      el('button', {
        type: 'button',
        class: 'btn ghost small',
        disabled: state.waitingRefreshing,
        text: state.waitingRefreshing ? '扫描中...' : '立即扫描',
        onclick: () => loadWaiting({refresh: true})
      })
    ]));

    if (!wd && state.batch?.running) content.appendChild(renderNudgeBar([], []));
    if (!wd && state.waitingLoading) {
      content.appendChild(el('div', {class: 'empty-state', text: '正在加载各项目等待与阻塞任务...'}));
      return;
    }
    if (!wd && state.waitingError) {
      content.appendChild(el('div', {class: 'waiting-banner tone-danger'}, [
        el('span', {text: `加载当前项目等待列表失败：${state.waitingError}`}),
        el('button', {
          type: 'button',
          class: 'btn ghost small',
          text: '重试加载',
          onclick: () => loadWaiting({refresh: false})
        })
      ]));
      return;
    }

    if (state.waitingError) content.appendChild(el('div', {class: 'waiting-banner tone-warning',
      text: '列表刷新失败，当前显示缓存。请重新扫描后再批量提交 Hub。'}));

    // Diagnostic banners (partial coverage, confidential withheld, schedules unavailable, project sync errors)
    const pStatuses = Array.isArray(wd?.projects) ? wd.projects : [];
    const errProjects = pStatuses.filter(ps => ps.sync_error);
    if (errProjects.length > 0) {
      content.appendChild(el('div', {class: 'waiting-banner tone-danger'}, [
        el('span', {text: `部分项目等待扫描异常：${errProjects.map(ps => `${ps.project_name} (${ps.sync_error})`).join('，')}`}),
        el('button', {
          type: 'button',
          class: 'btn ghost small',
          disabled: state.waitingRefreshing,
          text: '重新扫描',
          onclick: () => loadWaiting({refresh: true})
        })
      ]));
    }
    const notices = [];
    if (wd?.summary?.partial_coverage) notices.push('存在超大规模项目分批扫描中（将在后续轮次自动补全覆盖）');
    if ((wd?.summary?.unverified_withheld_count ?? 0) > 0) {
      notices.push(`为严格保护保密策略，暂隐 ${wd.summary.unverified_withheld_count} 条待回读核验的冷缓存线程（随扫描自动补齐）`);
    }
    if (pStatuses.some(ps => ps.schedules_available === false)) {
      notices.push('部分项目暂无法拉取定时任务清单，相关线程已保守标记为「证据待补齐」而非误报死等');
    }
    if (notices.length > 0) {
      content.appendChild(el('div', {class: 'waiting-banner tone-warning'}, [
        el('span', {text: notices.join('；')})
      ]));
    }

    // Filter + search + sort
    let visible = scopedItems;
    if (state.waitingFilter === 'attention') {
      visible = visible.filter(it => it.category !== 'healthy_async');
    } else if (state.waitingFilter !== 'all') {
      visible = visible.filter(it => it.category === state.waitingFilter);
    }
    if (state.search.trim()) {
      const q = state.search.trim().toLowerCase();
      visible = visible.filter(it => `${it.title} ${it.project_name} ${it.group || ''} ${it.waiting_for} ${it.last_message_excerpt || ''} ${it.branch || ''} ${(it.prs || []).map(p => `${p.label} ${p.key}`).join(' ')}`.toLowerCase().includes(q));
    }
    visible = [...visible].sort((a, b) => {
      if (state.waitingSort === 'oldest') return (b.age_hours ?? 0) - (a.age_hours ?? 0);
      if (state.waitingSort === 'recent') return String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''));
      if (a.category_rank !== b.category_rank) return a.category_rank - b.category_rank;
      if (a.stalled_warning !== b.stalled_warning) return a.stalled_warning ? -1 : 1;
      return (b.age_hours ?? 0) - (a.age_hours ?? 0);
    });

    const nudgeBar = renderNudgeBar(visible, pStatuses);
    if (nudgeBar && (wd || !state.batch?.running)) content.appendChild(nudgeBar);
    if (visible.length > 0 && (!nudgeBar || state.waitingFilter !== 'stuck_dead_wait')) {
      content.appendChild(sectionLabel(filterOpts.find(([id]) => id === state.waitingFilter)?.[1] || '等待', visible.length));
    }
    if (visible.length === 0) {
      const emptyMsg = allItems.length === 0
        ? '当前范围下暂无等待或阻塞中的业务线程（若刚启动服务，点击右上角「立即扫描」即可拉取最新状态）。'
        : '当前筛选条件下没有匹配的等待任务。';
      content.appendChild(el('div', {class: 'empty-state', text: emptyMsg}));
    } else {
      for (const it of visible) content.appendChild(renderWaitingCard(it));
    }
    return;
  }

  if (portfolio) {
    renderPortfolio(content);
    return;
  }

  if (dashboardTab && proj) {
    const tracker = chatTracker(proj.id);
    if (tracker) content.appendChild(tracker);
    const hasEntry = state.dashboards.has(proj.id);
    const dash = state.dashboards.get(proj.id);
    if (proj.has_dashboard && state.dashboardErrors.has(proj.id)) {
      content.appendChild(el('button', {type: 'button', class: 'btn ghost', text: '看板读取失败 · 重试',
        onclick: () => loadDashboard(proj.id).catch(() => {})}));
      return;
    }
    if (!hasEntry && proj.has_dashboard) {
      content.appendChild(el('div', {class: 'empty-state', text: '正在加载项目看板...'}));
      return;
    }
    if (!dash || !Array.isArray(dash.views) || dash.views.length === 0) {
      content.appendChild(el('div', {class: 'empty-state', text: '该项目暂无看板数据。'}));
      return;
    }
    if (!dash.views[state.activeDashViewIdx]) state.activeDashViewIdx = 0;
    toolbar.appendChild(el('div', {class: 'dashboard-heading'}, [
      el('button', {type: 'button', class: 'back-projects', text: '‹ 项目总览', onclick: () => selectProject('all')}),
      el('button', {type: 'button', class: 'dash-info', text: `更新 ${dashboardTime(dash.updated_at)} · 详情`,
        onclick: () => openDrawer(proj.name, dash.summary || '暂无摘要', [], `看板更新 ${dashboardTime(dash.updated_at)}`)})
    ]));
    toolbar.appendChild(el('div', {class: 'filter-pills dash-views'}, dash.views.map((v, idx) => el('button', {
      type: 'button',
      class: `pill ${state.activeDashViewIdx === idx ? 'active' : ''}`,
      'aria-pressed': String(state.activeDashViewIdx === idx), title: v.title,
      text: v.title.replace(/（项目\/客户筛选）$/, ''),
      onclick: () => {
        state.activeDashViewIdx = idx;
        state.dashboardViews.set(proj.id, idx);
        state.search = '';
        renderMain();
      }
    }))));
    const searching = state.dashboardSearchOpen || Boolean(state.search);
    toolbar.appendChild(el('div', {class: `dashboard-search${searching ? ' search-open' : ''}`}, [
      el('input', {
        class: 'search-input', type: 'search', value: state.search,
        'aria-label': '搜索当前视图', placeholder: '搜索工单、PR 或关键词',
        oninput: e => {
          state.search = e.target.value;
          if (!e.isComposing) renderMain();
        },
        oncompositionstart: e => { e.target.dataset.composing = 'true'; },
        oncompositionend: e => { delete e.target.dataset.composing; state.search = e.target.value; renderMain(); }
      }),
      el('button', {type: 'button', 'aria-label': searching ? '关闭并清空搜索' : '搜索',
        onclick: () => {
          state.dashboardSearchOpen = !searching;
          state.search = '';
          renderMain();
          if (!searching) toolbar.querySelector('.search-input').focus();
        }
      }, [dashboardIcon(searching ? 'close' : 'search')])
    ]));
    if (!sameScope) {
      const rail = toolbar.querySelector('.dash-views');
      const active = rail.querySelector('.active');
      rail.scrollLeft = active.offsetLeft - rail.offsetLeft - 8;
    }
    const activeView = dash.views[state.activeDashViewIdx] ?? dash.views[0];
    const jump = el('nav', {class: 'block-jump', 'data-scroll-key': 'block-jump', 'aria-label': '跳转到看板区块'});
    const blocks = activeView.blocks.filter(b => ['kanban', 'grouped_table', 'chart_panel'].includes(b.type));
    let jumpAdded = false;
    (activeView.blocks || []).forEach((block, bIdx) => {
      const node = renderDashboardBlock(block, `${proj.id}::${activeView.id}::${bIdx}`);
      if (!node) return;
      if (blocks.length > 1 && blocks.includes(block)) {
        if (!jumpAdded) {
          content.appendChild(jump);
          jumpAdded = true;
        }
        const title = (block.title || block.chart?.title || '明细').split('（')[0];
        const focus = () => {
          node.scrollIntoView({block: 'start'});
          node.focus({preventScroll: true});
        };
        node.setAttribute('tabindex', '-1');
        node.classList.add('jump-target');
        jump.appendChild(el('button', {type: 'button', text: title, onclick: focus}));
      }
      content.appendChild(node);
    });
    return;
  }

  if (state.activeTab === 'submissions') {
    const subs = proj ? state.submissions.filter(s => s.project_id === proj.id) : state.submissions;
    if (subs.length === 0) {
      content.appendChild(el('div', {class: 'empty-state', text: '暂无提交记录。'}));
      return;
    }
    const phase = status => ({queued:'排队中', reserved:'排队中', sending:'投递中', dispatched:'已送达 Hub', unknown:'待核对',
      failed_before_send:'未发出', settled:'已处理', conflict:'冲突', partial_or_conflict:'部分冲突',
      resolved_externally:'已在其他入口处理', reconciled_manual:'已人工核对'})[status] || status;
    for (const s of subs) {
      content.appendChild(el('div', {class: 'card'}, [
        el('div', {class: 'card-badges'}, [
          el('span', {class: 'badge tone-accent', text: s.project_id}),
          el('span', {class: `badge tone-${s.status === 'settled' ? 'success' : s.status === 'unknown' ? 'warning' : 'info'}`, text: s.items?.some(i=>i.outcome_reason==='decision_recheck') ? '含复核项' : phase(s.status)}),
          el('span', {style: 'font-size:12px;color:var(--muted)', text: fmtTime(s.created_at)})
        ]),
        el('ul', {class: 'sec-list'}, (s.items || []).map(it => el('li', {
          text: it.outcome_reason==='decision_recheck' ? '[已退回复核 · 未执行] ' + it.choice_label : it.choice_num === 'question'
            ? `[${it.outcome_reason === 'answered' ? '已回复' : phase(it.status)}] 提问 · ${it.note}`
            : `[${phase(it.status)}] ${it.event_key} → 选项 ${it.choice_num}: ${it.choice_label}${it.outcome_reason ? ` (${it.outcome_reason})` : ''}`
        })))
      ]));
    }
  }
  } finally {
    if (content !== feed) {
      const focus = document.activeElement?.closest('.decision-card');
      const prefix = [...content.children];
      if (live) {
        // Only retain notices present in the fresh, policy-checked response.
        const old = new Map([...feed.querySelectorAll('.answer-card, .report-list')]
          .map(n=>[n.dataset.answerId || 'reports',n]));
        for (const [i,node] of prefix.entries()) {
          const prev = old.get(node.dataset.answerId || 'reports');
          if (prev?.isEqualNode(node)) prefix[i] = prev;
        }
      }
      reconcileRows(feed,[...prefix,...decisions],focus);
    }
    restoreViewState();
    renderSubmitBar(!live);
    restoreDecisionView(anchors);
  }
}

function humanizeSubmitError(err) {
  const details = Array.isArray(err?.data?.details) ? err.data.details : [];
  const reasons = details.map(d => d?.reason).filter(Boolean);
  if (reasons.length > 0) {
    if (reasons.every(r => r === 'transport_not_configured')) {
      return '尚未完成 T3 OAuth 授权，请点击左下角「连接 T3（开启一键提交）」批准一次即可';
    }
    const labels = details.map(d => {
      const r = d?.reason;
      const card = state.allDecisions.find(c => c.project_id === d?.project_id && c.event_key === d?.event_key);
      const tag = card?.title ? `「${card.title.slice(0, 28)}」` : (d?.event_key ? `「${String(d.event_key).slice(0, 24)}」` : '');
      let text = r || 'validation_failed';
      if (r === 'transport_not_configured') text = '尚未连接 T3 OAuth 授权';
      else if (r === 'decision_recheck_required') text = '请查看最新复核提示，确认本次选择';
      else if (r === 'presentation_digest_mismatch') text = '卡片内容已更新，已自动刷新请核对后再提交';
      else if (r === 'card_not_in_open_queues') text = '卡片已不在待决队列中（可能已在 Hub 处理）';
      else if (r === 'note_too_long') text = '备注超出 4000 字上限';
      else if (r === 'edited_draft_too_long') text = '草稿超出 20000 字上限';
      else if (r === 'invalid_question_context') text = '原回复已变化，请重新选择';
      else if (r === 'invalid_question') text = '请填写问题并核对原选项';
      else if (r === 'custom_choice_requires_note') text = '自定义指令必须填写备注';
      else if (r === 'choice_out_of_range' || r === 'invalid_choice_num') text = '所选选项已失效，请刷新重选';
      else if (r === 'duplicate_selection') text = '存在重复勾选';
      else if (r === 'unknown_project') text = '项目配置已变更，请刷新页面';
      else if (typeof r === 'string' && r.startsWith('invalid_bundle_reply:')) text = `维护聚合卡指令格式有误（如 A2+B1）：${r.slice('invalid_bundle_reply:'.length)}`;
      else if (typeof r === 'string' && r.startsWith('read_only_card:')) text = readOnlyLabel(r.slice('read_only_card:'.length));
      return tag ? `${tag}${text}` : text;
    });
    return [...new Set(labels)].join('；');
  }
  return err?.message || '未知错误';
}

async function startT3OAuth() {
  const btns = [$('btn-connect-t3'), $('btn-mobile-connect-t3'), $('btn-connect-t3-bar')].filter(Boolean);
  for (const b of btns) {
    b.disabled = true;
    b.dataset.origText = b.textContent;
    b.textContent = '正在连接 T3...';
  }
  try {
    // Preserve current selections across the short OAuth approval redirect.
    if (state.selections.size > 0) {
      sessionStorage.setItem('cc-pending-selections', JSON.stringify([...state.selections.entries()]));
    }
    const res = await api('/api/oauth/t3/start', {method: 'POST', body: {}});
    if (res.authorize_url) {
      window.location.href = res.authorize_url;
    }
  } catch (err) {
    for (const b of btns) {
      b.disabled = false;
      if (b.dataset.origText) b.textContent = b.dataset.origText;
    }
    showToast(`发起 T3 授权失败: ${err.message}`, 5000);
  }
}

function renderSubmitBar(reveal = true) {
  const bar = $('submit-bar');
  const {active,held,hidden} = eligibleSelections();
  const heldNotice = $('repo-held');
  if (heldNotice) {
    heldNotice.hidden = !hidden;
    heldNotice.textContent = hidden ? `已保留筛选外的 ${hidden} 项选择，本次不会提交` : '';
  }
  for (const node of document.querySelectorAll('.decision-card .concern-ack')) {
    const sel = state.selections.get(node.closest('.decision-card').dataset.key);
    node.hidden = !sel || noteIsQuestion(sel.note,sel.note_mode);
    node.querySelector('input').checked = Boolean(sel?.recheck_id);
  }
  const count = active.length;
  document.body.classList.toggle('has-submit-bar', count + held.length > 0);
  if (count + held.length === 0) {
    bar.classList.add('hidden');
    return;
  }
  const selectedPids = new Set(active.map(s => s.project_id));
  const questions = active.filter(s => noteIsQuestion(s.note, s.note_mode)).length;
  const missingTransport = [...selectedPids].some(pid => {
    const p = state.projects.find(x => x.id === pid);
    return p && !p.transport_ready;
  });
  const submitBtn = $('btn-submit-sel');
  const connectBarBtn = $('btn-connect-t3-bar');
  submitBtn.disabled = count === 0;
  if (!count) submitBtn.textContent = '请先确认影响';
  if (!submitBtn.disabled) submitBtn.textContent = questions === count ? '发送提问' : questions ? '提交所选' : '提交已选决策';
  if (missingTransport && state.oauthConfigured) {
    $('submit-summary').textContent = `已选 ${count} 项决策（覆盖 ${selectedPids.size} 个项目）· 需先完成一次 T3 OAuth 授权才能投递给 Hub`;
    submitBtn.classList.add('hidden');
    connectBarBtn.classList.remove('hidden');
  } else {
    $('submit-summary').textContent = questions
      ? (questions === count ? `${questions} 个问题 · 不执行任何选项` : `${questions} 个问题 · 另有 ${count - questions} 项决策将执行`)
      : `已选 ${count} 项决策（覆盖 ${selectedPids.size} 个项目）· 未选卡片保持待决不提交`;
    submitBtn.classList.remove('hidden');
    connectBarBtn.classList.add('hidden');
  }
  if (held.length) {
    $('submit-summary').textContent = held.length + ' 项待复核' + (count ? ' · 仅提交其他 ' + count + ' 项' : ' · 尚未执行');
    if (count) submitBtn.textContent = '仅提交其他 ' + count + ' 项';
  }
  if (hidden) $('submit-summary').textContent += ' · 另有 '+hidden+' 项已隐藏，不提交';
  $('btn-clear-sel').textContent = state.ossRepo ? '清空当前' : '清空选择';
  bar.classList.remove('hidden');
  if (reveal) revealFocusedNote();
}

function revealFocusedNote() {
  const note = document.activeElement;
  if (!note?.classList.contains('card-note-input')) return;
  requestAnimationFrame(() => {
    if (document.activeElement !== note) return;
    const viewport = window.visualViewport;
    const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
    const bar = $('submit-bar');
    const available = bar.classList.contains('hidden') ? bottom : Math.min(bottom, bar.getBoundingClientRect().top);
    const overlap = note.closest('.card-note-row').getBoundingClientRect().bottom + 12 - available;
    if (overlap > 0) window.scrollBy(0, overlap);
  });
}

window.visualViewport?.addEventListener('resize', revealFocusedNote);

// Persist only the unresolved click ID and a fingerprint, never draft text.
const pendingRequests = new Map();
async function submissionIdentity(selections) {
  const text = JSON.stringify(selections);
  let key = text;
  let storage;
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    key = 'cc-request-' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    storage = window.sessionStorage;
  } catch {}
  let id = pendingRequests.get(key);
  try { id ||= storage?.getItem(key); } catch {}
  id ||= genClientActionId();
  pendingRequests.set(key, id);
  try { storage?.setItem(key, id); } catch {}
  return {id, clear() {
    pendingRequests.delete(key);
    try { storage?.removeItem(key); } catch {}
  }};
}

function updateAfterPost() {
  if (state.activeTab === 'decisions') {
    renderMain(captureDecisionView());
    return;
  }
  if ($('content').contains(document.activeElement) && document.activeElement.matches('textarea,input,select')) {
    state.pendingRenderMain = true;
  } else renderMain();
  renderSubmitBar();
}

let queueTimer;
function refreshQueueSoon() {
  if (queueTimer) return;
  queueTimer = setTimeout(async () => {
    queueTimer = null;
    if ($('app-shell').classList.contains('hidden')) return;
    if (state.activeTab === 'submissions') await loadSubmissions().catch(() => {});
    await loadOverview().catch(() => {});
    if (state.allDecisions.some(c => ['reserved','sending'].includes(c.submission?.status))) refreshQueueSoon();
  }, 2200);
}

async function submitSelections() {
  // Touch browsers can keep the note focused when the submit button is tapped.
  if (document.activeElement?.classList.contains('card-note-input')) document.activeElement.blur();
  const selections = eligibleSelections().active.map(s => noteIsQuestion(s.note, s.note_mode)
    ? {...s, choice_num: 'question', about_choice_num: s.choice_num === 'custom' ? null : s.choice_num, edited_draft: null}
    : s);
  if (selections.some(s => s.choice_num === 'question' && !s.note?.trim())) {
    showToast('请填写问题，或切换为按指令执行');
    return;
  }
  if (selections.length === 0) return;
  // Isolate this click synchronously. A second selection in the same project
  // belongs to the next round, even if its response arrives first.
  for (const selection of selections) state.posting.set(cardKey(selection), selection);
  updateAfterPost();
  let request, uncertain = false;
  try {
    request = await submissionIdentity(selections);
    if (state.posting.get(cardKey(selections[0])) !== selections[0]) return;
    const res = await api('/api/submissions', {method: 'POST', body: {request_id:request.id, selections}});
    if (state.posting.get(cardKey(selections[0])) !== selections[0]) return;
    if (!Array.isArray(res.results) || !res.results.length) throw Error('missing_acceptance');
    const results = res.results;
    const accepted = new Map(results.filter(r => ['queued','dispatched','unknown'].includes(r.status)).map(r => [r.project_id,r]));
    let count = 0;
    for (const sel of selections) {
      const k = cardKey(sel), result = accepted.get(sel.project_id);
      if (!result || state.posting.get(k) !== sel) continue;
      count++;
      state.selections.delete(k);
      if (sel.choice_num !== 'question') state.draftEdits.delete(k);
      state.noteEdits.delete(k);
      const card = state.allDecisions.find(c => cardKey(c) === k);
      if (card && !res.replayed && sel.presentation_digest === card.presentation_digest) {
        card.submission = {...sel, submission_id: result.submission_id,
          status: result.status === 'queued' ? 'reserved' : result.status};
      }
    }
    request.clear();
    const failed = selections.length - count;
    showToast((res.replayed ? '已核对上次提交，未重复发送' : count + ' 项已入队，可继续提交') +
      (failed ? ' · ' + failed + ' 项有冲突，请核对' : ''), failed ? 5000 : 2400);
  } catch (err) {
    uncertain = submissionUncertain(err);
    if (!uncertain) request?.clear();
    showToast(uncertain ? '入队结果待核对，请查看提交记录。原样重试会复用请求编号。' : '提交失败：' + humanizeSubmitError(err), 5000);
  } finally {
    releasePosting(state, selections, uncertain);
    if ($('app-shell').classList.contains('hidden')) return;
    // Invalidate reads started before acceptance. Never await transport or
    // sync here. Background reads preserve the next card's editing focus.
    overviewSeq++;
    updateAfterPost();
    loadOverview().catch(() => {});
    refreshQueueSoon();
  }
}

function ensureRefreshTimer() {
  if (state.refreshTimer) return;
  state.refreshTimer = setInterval(() => {
    loadOverview().catch(() => {});
    if (state.activeTab === 'waiting' && !state.waitingRefreshing) {
      loadWaiting({refresh: false}).catch(() => {});
    }
  }, 25_000);
}

function stopRefreshTimer() {
  if (state.refreshTimer) {
    clearInterval(state.refreshTimer);
    state.refreshTimer = null;
  }
}

// Sticky section headers follow the actual top bar, including safe areas.
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(([entry]) => {
    document.documentElement.style.setProperty('--top-height', entry.target.offsetHeight + 'px');
  }).observe(document.querySelector('.topbar'));
}

// --- Event Wiring ---
$('login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const errEl = $('login-error');
  errEl.classList.add('hidden');
  try {
    const res = await api('/api/auth/login', {method: 'POST', body: {password: $('login-password').value}});
    state.csrfToken = res.csrf_token;
    $('login-password').value = '';
    showAppShell();
    await loadOverview();
    ensureRefreshTimer();
  } catch (err) {
    errEl.textContent = err.message === 'rate_limited'
      ? '尝试过多，请 15 分钟后重试'
      : (err.message === 'password_not_configured'
          ? '尚未配置访问密码，请在主机运行 cli.mjs set-password'
          : '密码错误，请重试');
    errEl.classList.remove('hidden');
  }
});

async function runManualSync() {
  const syncBtn = $('btn-sync');
  const mSyncBtn = $('btn-mobile-sync');
  if (syncBtn?.disabled || mSyncBtn?.disabled) return;
  closeMobileSidebar();
  if (syncBtn) syncBtn.disabled = true;
  if (mSyncBtn) {
    mSyncBtn.disabled = true;
    mSyncBtn.classList.add('spinning');
  }
  try {
    await api('/api/sync', {method: 'POST'});
    if (state.activeTab === 'waiting') await loadWaiting({refresh: true});
    if (state.activeTab === 'submissions') await loadSubmissions();
    await loadOverview({forceDashboards: true});
    showToast('已刷新全部项目状态');
  } catch (err) {
    showToast(`刷新失败: ${err.message}`);
  } finally {
    if (syncBtn) syncBtn.disabled = false;
    if (mSyncBtn) {
      mSyncBtn.disabled = false;
      mSyncBtn.classList.remove('spinning');
    }
  }
}

for (const btn of $('main-tabs').querySelectorAll('.tab')) {
  btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
}
if ($('mobile-tabbar')) {
  for (const btn of $('mobile-tabbar').querySelectorAll('.mobile-tab')) {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  }
}

$('btn-sync').addEventListener('click', runManualSync);
$('btn-mobile-sync')?.addEventListener('click', runManualSync);

$('btn-theme').addEventListener('click', () => {
  toggleTheme();
  closeMobileSidebar();
});
$('btn-mobile-theme')?.addEventListener('click', toggleTheme);

$('btn-mobile-menu')?.addEventListener('click', () => {
  if ($('sidebar')?.classList.contains('open')) closeMobileSidebar();
  else openMobileSidebar();
});
$('btn-sidebar-close')?.addEventListener('click', closeMobileSidebar);
$('sidebar-backdrop')?.addEventListener('click', closeMobileSidebar);

$('btn-logout').addEventListener('click', async () => {
  closeMobileSidebar();
  stopNudges();
  stopRefreshTimer();
  await api('/api/auth/logout', {method: 'POST'}).catch(() => {});
  state.csrfToken = null;
  state.waitingData = null;
  state.waitingDataScope = null;
  showAuthGate();
});

$('btn-clear-sel').addEventListener('click', () => {
  const keys = repoSelectionKeys();
  for (const map of [state.selections, state.noteEdits]) {
    if (keys) for (const key of keys) map.delete(key);
    else map.clear();
  }
  renderMain();
  renderSubmitBar();
});

$('btn-submit-sel').addEventListener('click', submitSelections);
$('btn-connect-t3').addEventListener('click', startT3OAuth);
$('btn-mobile-connect-t3')?.addEventListener('click', startT3OAuth);
$('btn-connect-t3-bar').addEventListener('click', startT3OAuth);
$('drawer-close').addEventListener('click', closeDrawer);
$('drawer-backdrop').addEventListener('click', closeDrawer);

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    closeDrawer();
    closeMobileSidebar();
  }
});
if (typeof window !== 'undefined' && window.matchMedia) {
  const desktopMq = window.matchMedia('(min-width: 901px)');
  const onDesktopChange = e => { if (e.matches) closeMobileSidebar(); };
  if (typeof desktopMq.addEventListener === 'function') desktopMq.addEventListener('change', onDesktopChange);
}

// --- Boot ---
try {
  if (localStorage.getItem('cc-theme') === 'light') document.body.classList.add('light');
} catch { /* Some mobile browsing contexts deny access to storage. */ }
syncThemeColor();
(async () => {
  $('boot-stage').textContent = '正在检查登录状态';
  let me;
  try {
    me = await initialSession(window.fetch.bind(window));
  } catch (error) {
    $('boot-stage').textContent = error.message === 'session_timeout' ? '登录状态检查超时' : '无法检查登录状态';
    $('boot-help').textContent = '请确认手机和 Mac mini 在同一局域网，再试一次。';
    return;
  }
  try {
    if (me.authenticated) {
      state.csrfToken = me.csrf_token;
      // Restore selections preserved across OAuth redirect (loadOverview will prune any stale digest).
      try {
        const saved = sessionStorage.getItem('cc-pending-selections');
        if (saved) {
          sessionStorage.removeItem('cc-pending-selections');
          for (const [k, v] of JSON.parse(saved)) restoreDecisionSelection(state, k, v);
        }
      } catch {}
      showAppShell();
      await loadOverview();
      const qs = new URLSearchParams(window.location.search);
      if (qs.get('oauth') === 'connected') {
        window.history.replaceState({}, '', '/');
        showToast('T3 OAuth 授权成功，现在可以直接一键提交决策！', 4500);
      }
      ensureRefreshTimer();
    } else {
      showAuthGate();
    }
  } catch {
    showAuthGate();
  }
})();
