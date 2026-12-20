const state = {
  csrfToken: null,
  selectedProject: 'all', // 'all' or project.id
  activeTab: 'decisions', // 'decisions' | 'dashboard' | 'submissions'
  decisionFilter: 'all', // 'all' | 'submittable' | 'read_only' | 'in_flight'
  search: '',
  projects: [],
  allDecisions: [],
  dashboards: new Map(),
  submissions: [],
  activeDashViewIdx: 0,
  kanbanFilters: {},
  tableFilters: {},
  tableGroupBy: {},
  // Map of `${project_id}::${event_key}` -> { project_id, event_key, presentation_digest, choice_num, note, edited_draft }
  selections: new Map(),
  // Preserves user draft edits and note edits made before clicking an option pill.
  draftEdits: new Map(),
  noteEdits: new Map(),
  pendingRenderMain: false,
  expandedCards: new Set(),
  oauthConfigured: false,
  serverTime: null
};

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

function cardKey(c) {
  return `${c.project_id}::${c.event_key}`;
}

function readOnlyLabel(reason) {
  const map = {
    service_signal_v1_use_hub: '服务信号卡 · 请前往 Hub 处理',
    signal_or_cross_thread_use_hub: '跨线程/公司信号卡 · 请前往 Hub 处理',
    bundled_routing_targets_use_hub: '维护聚合卡 · 请前往 Hub 处理',
    native_upgrade_proof_required: '工作流升级卡 · 需在 T3 原生回复授权',
    upgrade_missing_target_commit: '升级卡缺少目标版本 commit · 仅预览',
    missing_owner: '缺少规范 owner · 仅预览',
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

function showAuthGate() {
  $('app-shell').classList.add('hidden');
  $('auth-gate').classList.remove('hidden');
  $('login-password').focus();
}

function showAppShell() {
  $('auth-gate').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
}

async function loadOverview() {
  const data = await api('/api/overview');
  state.projects = data.projects || [];
  state.allDecisions = data.all_decisions || [];
  state.oauthConfigured = Boolean(data.oauth_configured);
  state.serverTime = data.server_time;
  const anyTransportMissing = state.projects.some(p => !p.transport_ready);
  const connectBtn = $('btn-connect-t3');
  if (connectBtn) {
    if (anyTransportMissing && state.oauthConfigured) connectBtn.classList.remove('hidden');
    else connectBtn.classList.add('hidden');
  }
  // Prune selections and draft edits whose card vanished, lost draft, or changed digest.
  const liveByKey = new Map(state.allDecisions.map(c => [cardKey(c), c]));
  for (const [k, sel] of [...state.selections.entries()]) {
    const live = liveByKey.get(k);
    if (!live || live.read_only || live.presentation_digest !== sel.presentation_digest ||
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
  if (isTypingInContent) {
    state.pendingRenderMain = true;
  } else {
    state.pendingRenderMain = false;
    renderMain();
  }
  renderSubmitBar();
  $('sync-status').textContent = `最近同步 ${fmtTime(Date.now())}`;
  // Warm all project dashboards quietly in the background so switching to「项目看板」is instant!
  preloadDashboards();
}

const dashInFlight = new Map();

async function loadDashboard(projectId) {
  if (!projectId || projectId === 'all') return null;
  if (dashInFlight.has(projectId)) return await dashInFlight.get(projectId);
  const p = api(`/api/projects/${encodeURIComponent(projectId)}/dashboard`)
    .then(data => {
      const hadPrev = state.dashboards.has(projectId);
      const prev = state.dashboards.get(projectId);
      const next = data.dashboard ?? null;
      state.dashboards.set(projectId, next);
      if (state.activeTab === 'dashboard' && state.selectedProject === projectId &&
          (!hadPrev || prev?.updated_at !== next?.updated_at)) {
        renderMain();
      }
      return next;
    })
    .finally(() => { dashInFlight.delete(projectId); });
  dashInFlight.set(projectId, p);
  return await p;
}

function preloadDashboards() {
  for (const p of state.projects) {
    if (p.has_dashboard && !state.dashboards.has(p.id) && !dashInFlight.has(p.id)) {
      loadDashboard(p.id).catch(() => {});
    }
  }
}

async function loadSubmissions() {
  const data = await api('/api/submissions');
  state.submissions = data.submissions || [];
}

function renderNav() {
  const nav = $('project-nav');
  nav.innerHTML = '';
  const totalPending = state.allDecisions.length;
  nav.appendChild(el('button', {
    type: 'button',
    class: `nav-item ${state.selectedProject === 'all' ? 'active' : ''}`,
    onclick: () => {
      state.selectedProject = 'all';
      state.search = '';
      if (state.activeTab === 'dashboard') state.activeTab = 'decisions';
      renderNav();
      renderMain();
    }
  }, [
    el('span', {class: 'nav-left'}, [el('span', {class: 'dot'}), el('span', {class: 'nav-name', text: '全部待决'})]),
    el('span', {class: `count-pill ${totalPending > 0 ? 'hot' : ''}`, text: totalPending})
  ]));
  nav.appendChild(el('div', {class: 'nav-sep'}));

  for (const p of state.projects) {
    const dotClass = p.sync_error ? 'dot err' : (p.stale ? 'dot stale' : 'dot');
    nav.appendChild(el('button', {
      type: 'button',
      class: `nav-item ${state.selectedProject === p.id ? 'active' : ''}`,
      onclick: () => {
        state.selectedProject = p.id;
        state.search = '';
        state.activeDashViewIdx = 0;
        state.kanbanFilters = {};
        state.tableFilters = {};
        state.tableGroupBy = {};
        renderNav();
        renderMain();
        if (state.activeTab === 'dashboard') {
          loadDashboard(p.id).catch(() => {});
        }
      }
    }, [
      el('span', {class: 'nav-left'}, [el('span', {class: dotClass}), el('span', {class: 'nav-name', text: p.name})]),
      el('span', {class: `count-pill ${p.pending_count > 0 ? 'hot' : ''}`, text: p.pending_count})
    ]));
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
    const colors = ['#3b82f6', '#22c55e', '#f59e0b', '#a855f7'];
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
  const table = el('table', {class: 'data-table'});
  if (Array.isArray(tbl.headers) && tbl.headers.length > 0) {
    table.appendChild(el('thead', {}, [el('tr', {}, tbl.headers.map(h => el('th', {text: h})))]));
  }
  const tbody = el('tbody');
  for (const r of Array.isArray(tbl.rows) ? tbl.rows : []) {
    const cells = Array.isArray(r) ? r : [r];
    tbody.appendChild(el('tr', {}, cells.map(c => el('td', {text: String(c ?? '')}))));
  }
  table.appendChild(tbody);
  tWrap.appendChild(table);
  wrap.appendChild(tWrap);
  return wrap;
}

function renderDecisionCard(card) {
  const key = cardKey(card);
  const rawSel = state.selections.get(key) ?? null;
  const sel = (rawSel && rawSel.presentation_digest === card.presentation_digest) ? rawSel : null;
  const sub = card.submission;
  const isLocked = sub && ['reserved', 'sending', 'dispatched', 'unknown'].includes(sub.status);
  const isConflict = sub && sub.status === 'conflict';
  const canPick = !card.read_only && !isLocked;
  const isExpanded = state.expandedCards.has(key);

  const badges = [];
  if (state.selectedProject === 'all') {
    badges.push(el('span', {class: 'badge tone-accent', text: card.project_name}));
  }
  if (card.slot) badges.push(el('span', {class: 'badge tone-info', text: `槽位 ${card.slot}`}));
  if (card.badge) badges.push(el('span', {class: `badge tone-${card.badge_tone || 'neutral'}`, text: card.badge}));
  if (card.read_only) badges.push(el('span', {class: 'badge tone-warning', text: readOnlyLabel(card.read_only_reason)}));
  if (isLocked) {
    badges.push(el('span', {
      class: `badge tone-${sub.status === 'unknown' ? 'warning' : 'success'}`,
      text: sub.status === 'unknown' ? '状态未知 · 待核对' : '已提交 · 等待回执'
    }));
  } else if (isConflict) {
    badges.push(el('span', {class: 'badge tone-danger', text: `提交冲突 · 已解锁 (${sub.outcome_reason || 'stale'})`}));
  }

  let submittedBanner = null;
  if (isLocked) {
    const isUnknown = sub.status === 'unknown';
    const choiceDesc = String(sub.choice_num) === 'custom'
      ? '自定义备注指令'
      : `选项 ${sub.choice_num}（${sub.choice_label}）`;
    const bannerText = isUnknown
      ? `状态未知：曾提交${choiceDesc}，请核对 Hub 是否已收到 (${sub.outcome_reason || 'timeout'})`
      : `已提交${choiceDesc} · 正在等待 Hub 回执确认，确认后自动消失`;
    submittedBanner = el('div', {class: `submitted-banner ${isUnknown ? 'tone-warning' : ''}`}, [
      el('div', {class: 'submitted-banner-main'}, [
        el('span', {class: 'pulse-dot'}),
        el('span', {text: bannerText})
      ]),
      sub.note ? el('div', {class: 'submitted-note', text: `附带备注：${sub.note}`}) : null
    ]);
  } else if (isConflict) {
    submittedBanner = el('div', {class: 'submitted-banner tone-danger'}, [
      el('div', {class: 'submitted-banner-main'}, [
        el('span', {text: `上次提交选项 ${sub.choice_num} 未生效（${sub.outcome_reason || '内容已变动'}），已解锁可重新选择`})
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
        const curSel = state.selections.get(key);
        const validSel = (curSel && curSel.presentation_digest === card.presentation_digest) ? curSel : null;
        if (picked) {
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
            edited_draft: validSel?.edited_draft ?? matchingDraft
          });
        }
        renderMain();
        renderSubmitBar();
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
    links.push(el('a', {href: l.url, target: '_blank', rel: 'noopener noreferrer', text: l.label}));
  }

  const toggleExpand = () => {
    if (state.expandedCards.has(key)) state.expandedCards.delete(key);
    else state.expandedCards.add(key);
    renderMain();
  };

  const controlsRight = [
    el('button', {
      type: 'button',
      class: 'btn ghost small',
      text: isExpanded ? '收起详情 ▴' : '展开详情 / 图表 / 草稿 ▾',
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
  const cardNode = el('article', {
    class: `card ${sel ? 'selected' : ''} ${cardStatusCls}`,
    onclick: e => {
      if (e.target.closest('button, a, input, textarea, select, label, .card-details')) return;
      if (window.getSelection?.()?.toString().trim()) return;
      toggleExpand();
    }
  }, [
    submittedBanner,
    el('div', {class: 'card-head'}, [
      el('div', {style: 'flex:1;min-width:0'}, [
        el('div', {class: 'card-badges'}, badges),
        el('h3', {class: 'card-title', text: card.title}),
        card.meta ? el('div', {style: 'font-size:12px;color:var(--muted);margin-bottom:6px', text: card.meta}) : null
      ])
    ]),
    card.tldr ? el('p', {class: 'card-tldr', text: card.tldr}) : null,
    el('div', {class: 'card-options'}, optNodes),
    canPick ? (() => {
      const savedNote = state.noteEdits.get(key);
      const currentNote = sel?.note ?? (savedNote && savedNote.digest === card.presentation_digest ? savedNote.text : '');
      const noteInput = el('input', {
        class: 'card-note-input',
        type: 'text',
        placeholder: sel && sel.choice_num !== 'custom'
          ? '可选：补充一句备注或限制条件（随所选选项一起发给 Hub）'
          : '可选：补充备注；或直接在此输入自定义指令（不点选项也可提交）',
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
          if (val.trim()) {
            state.noteEdits.set(key, {digest: card.presentation_digest, text: val});
          } else {
            state.noteEdits.delete(key);
          }
          const rawCur = state.selections.get(key);
          const cur = (rawCur && rawCur.presentation_digest === card.presentation_digest) ? rawCur : null;
          if (cur) {
            cur.note = val;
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
              edited_draft: matchingDraft
            });
            cardNode.classList.add('selected');
          }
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
      return el('div', {class: 'card-note-row'}, [noteInput]);
    })() : null,
    el('div', {class: 'card-controls', style: 'margin-top:10px'}, [
      el('div', {class: 'card-links'}, links),
      el('div', {style: 'display:flex;gap:8px'}, controlsRight)
    ])
  ]);

  if (isExpanded) {
    const details = el('div', {class: 'card-details'});
    for (const sec of card.sections || []) {
      const sBox = el('div');
      const secTitle = sec.label ?? sec.title ?? '';
      if (secTitle) sBox.appendChild(el('div', {class: 'sec-label', text: secTitle}));
      const secText = sec.text ?? sec.body ?? '';
      if (secText) sBox.appendChild(el('div', {class: 'sec-text', text: secText}));
      if (Array.isArray(sec.bullets) && sec.bullets.length > 0) {
        sBox.appendChild(el('ul', {class: 'sec-list'}, sec.bullets.map(b => el('li', {text: String(b)}))));
      }
      details.appendChild(sBox);
    }
    for (const ch of card.charts || []) details.appendChild(renderChart(ch));
    for (const tbl of card.tables || []) details.appendChild(renderTable(tbl));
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
          if (cur && cur.presentation_digest === card.presentation_digest) cur.edited_draft = e.target.value;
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
  $('drawer-title').textContent = title || '详情';
  const body = $('drawer-body');
  body.innerHTML = '';
  if (metaText) body.appendChild(el('div', {class: 'badge tone-info', text: metaText}));
  if (detailsText) body.appendChild(el('div', {class: 'sec-text', text: detailsText}));
  if (links.length > 0) {
    body.appendChild(el('div', {class: 'sec-label', text: '相关链接'}));
    body.appendChild(el('div', {class: 'card-links'}, links.map(l => el('a', {href: l.url, target: '_blank', rel: 'noopener noreferrer', text: l.label}))));
  }
  $('drawer-backdrop').classList.remove('hidden');
  $('detail-drawer').classList.remove('hidden');
}

function closeDrawer() {
  $('drawer-backdrop').classList.add('hidden');
  $('detail-drawer').classList.add('hidden');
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

function renderDashboardBlock(block, blockKey = 'b0') {
  if (block.type === 'kpi_strip') {
    return el('div', {}, [
      block.title ? el('div', {class: 'sec-label', style: 'margin-bottom:8px', text: block.title}) : null,
      el('div', {class: 'kpi-strip'}, (block.items || []).map(it => el('div', {class: `kpi-card tone-${it.tone || 'neutral'}`}, [
        el('div', {class: 'kpi-label', text: it.label}),
        el('div', {class: 'kpi-val', text: it.value}),
        it.sub ? el('div', {class: 'kpi-sub', text: it.sub}) : null
      ])))
    ]);
  }

  if (block.type === 'kanban') {
    const wrap = el('div', {style: 'display:flex;flex-direction:column;gap:10px'});
    if (block.title) wrap.appendChild(el('div', {class: 'sec-label', text: block.title}));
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

    const allItems = (block.columns || []).flatMap(col => col.items || []);
    for (const f of block.filters || []) {
      const fKey = `${blockKey}::${f.key}`;
      const curVal = activeFilters[f.key];
      const opts = f.include_all === false ? [...(f.values || [])] : ['all', ...(f.values || [])];
      const pills = opts.map(v => {
        const cnt = allItems.filter(it => matchesOtherFilters(it, f.key) && tagMatches(it.tags, f.key, v)).length;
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

    const board = el('div', {class: 'kanban-board'});
    for (const col of block.columns || []) {
      const visibleItems = (col.items || []).filter(it => matchesOtherFilters(it));
      const itemsNode = visibleItems.length === 0
        ? el('div', {class: 'kanban-empty', text: '当前筛选下无条目'})
        : el('div', {class: 'kanban-items'}, visibleItems.map(it => el('div', {
            class: 'kanban-item',
            onclick: () => openDrawer(it.title, it.details || it.subtitle, it.links || [], it.meta || it.badge || '')
          }, [
            (it.badge || it.meta) ? el('div', {class: 'kanban-item-top'}, [
              it.badge ? el('span', {class: `badge tone-${it.tone}`, text: it.badge}) : null,
              it.meta ? el('span', {class: 'kanban-item-meta', text: it.meta}) : null
            ]) : null,
            el('div', {class: 'kanban-item-title', text: it.title}),
            it.subtitle ? el('div', {class: 'kanban-item-sub', text: it.subtitle}) : null,
            it.metrics?.length ? el('div', {class: 'kanban-metrics'}, it.metrics.map(m => el('span', {class: 'metric-chip', text: `${m.label}: ${m.value}`}))) : null,
            it.links?.length ? el('div', {class: 'kanban-links'}, it.links.slice(0, 2).map(l => el('a', {
              class: 'direct-link',
              href: l.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: `${l.label} ↗`,
              onclick: e => e.stopPropagation()
            }))) : null
          ])));
      board.appendChild(el('div', {class: `kanban-col tone-${col.tone || 'neutral'}`}, [
        el('div', {class: 'kanban-col-head'}, [
          el('span', {text: col.title}),
          el('span', {class: 'count-pill', text: visibleItems.length})
        ]),
        itemsNode
      ]));
    }
    wrap.appendChild(board);
    return wrap;
  }

  if (block.type === 'grouped_table') {
    const wrap = el('div', {class: 'visual-box'});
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

    wrap.appendChild(el('div', {class: 'table-header-row'}, [
      block.title ? el('div', {class: 'chart-title', text: block.title}) : el('div'),
      el('div', {class: 'table-count-note', text: `当前显示 ${rows.length} / 共 ${allRows.length} 条`})
    ]));

    if ((block.filters && block.filters.length > 0) || groupOpts.length > 1) {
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

      if (selectFilters.length > 0 || hasNonDefaultFilter) {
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
        if (hasNonDefaultFilter) {
          selRow.appendChild(el('button', {
            type: 'button',
            class: 'btn ghost small',
            text: '重置筛选',
            onclick: () => {
              for (const f of block.filters || []) {
                const fKey = `${blockKey}::${f.key}`;
                state.tableFilters[fKey] = f.default ?? (f.include_all === false ? (f.values?.[0] ?? 'all') : 'all');
              }
              renderMain();
            }
          }));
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
    const table = el('table', {class: 'data-table'});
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
        if (gName) {
          tbody.appendChild(el('tr', {class: 'group-row'}, [el('td', {colspan: block.columns.length, text: `${gName} (${gRows.length})`})]));
        }
        for (const r of gRows) {
          tbody.appendChild(el('tr', {
            class: 'clickable',
            onclick: () => openDrawer(r.title, r.details, r.links || [], curGroupKey ? rowGroupValue(r, curGroupKey, activeFilters) : (r.group || ''))
          }, (block.columns || []).map((c, idx) => {
            const val = r.cells?.[c.key] ?? '';
            if (idx === 0 && r.links?.length > 0) {
              return el('td', {}, [el('div', {class: 'cell-with-link'}, [
                el('span', {text: val}),
                el('a', {
                  class: 'row-link-chip',
                  href: r.links[0].url,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  text: '↗',
                  title: r.links[0].label,
                  onclick: e => e.stopPropagation()
                })
              ])]);
            }
            if (c.key === 'state' || c.key === 'status' || c.key === 'disposition') {
              return el('td', {}, [el('span', {class: `badge tone-${r.tone || 'neutral'}`, text: val})]);
            }
            return el('td', {text: val});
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

function renderMain() {
  const proj = state.projects.find(p => p.id === state.selectedProject) ?? null;
  $('view-title').textContent = proj ? proj.name : '全部待决（跨项目）';

  const meta = $('view-meta');
  meta.innerHTML = '';
  if (proj) {
    meta.appendChild(el('span', {text: `同步: ${fmtTime(proj.synced_at)}`}));
    if (proj.sync_error) meta.appendChild(el('span', {class: 'badge tone-danger', text: `同步异常 (${proj.sync_error}) · 显示上次缓存`}));
    if (!proj.transport_ready) meta.appendChild(el('span', {class: 'badge tone-warning', text: 'T3 MCP 未配置 · 仅只读预览'}));
    if (proj.hub_link) meta.appendChild(el('a', {href: proj.hub_link, text: '打开 Hub ↗'}));
    if (proj.side_chat_link) meta.appendChild(el('a', {href: proj.side_chat_link, text: `${proj.side_chat_name} ↗`}));
  } else {
    meta.appendChild(el('span', {text: `共 ${state.projects.length} 个项目 · ${state.allDecisions.length} 项待决`}));
  }

  for (const btn of $('main-tabs').querySelectorAll('.tab')) {
    const tabName = btn.getAttribute('data-tab');
    btn.classList.toggle('active', tabName === state.activeTab);
    if (tabName === 'dashboard') btn.classList.toggle('hidden', !proj);
  }

  const toolbar = $('toolbar');
  const content = $('content');
  const prevSearchFocused = document.activeElement && toolbar.contains(document.activeElement) && document.activeElement.classList.contains('search-input');
  const prevSelStart = prevSearchFocused ? document.activeElement.selectionStart : null;
  const prevSelEnd = prevSearchFocused ? document.activeElement.selectionEnd : null;
  toolbar.innerHTML = '';
  content.innerHTML = '';
  const restoreSearchFocus = () => {
    if (!prevSearchFocused) return;
    const inp = toolbar.querySelector('.search-input');
    if (inp) {
      inp.focus();
      try { if (prevSelStart !== null) inp.setSelectionRange(prevSelStart, prevSelEnd ?? prevSelStart); } catch {}
    }
  };

  if (state.activeTab === 'decisions') {
    let list = proj ? state.allDecisions.filter(c => c.project_id === proj.id) : state.allDecisions;
    const filters = [
      ['all', `全部 (${list.length})`],
      ['submittable', `可提交 (${list.filter(c => !c.read_only && (!c.submission || c.submission.status === 'conflict')).length})`],
      ['read_only', `仅预览 (${list.filter(c => c.read_only).length})`],
      ['in_flight', `已投递 (${list.filter(c => c.submission && ['reserved', 'sending', 'dispatched', 'unknown'].includes(c.submission.status)).length})`]
    ];
    toolbar.appendChild(el('div', {class: 'filter-pills'}, filters.map(([id, label]) => el('button', {
      type: 'button',
      class: `pill ${state.decisionFilter === id ? 'active' : ''}`,
      text: label,
      onclick: () => { state.decisionFilter = id; renderMain(); }
    }))));
    toolbar.appendChild(el('input', {
      class: 'search-input',
      type: 'search',
      value: state.search,
      placeholder: '搜索标题 / 工单号 / 摘要...',
      oninput: e => { state.search = e.target.value; renderMain(); }
    }));

    if (state.decisionFilter === 'submittable') list = list.filter(c => !c.read_only && (!c.submission || c.submission.status === 'conflict'));
    else if (state.decisionFilter === 'read_only') list = list.filter(c => c.read_only);
    else if (state.decisionFilter === 'in_flight') list = list.filter(c => c.submission && ['reserved', 'sending', 'dispatched', 'unknown'].includes(c.submission.status));
    if (state.search.trim()) {
      const q = state.search.trim().toLowerCase();
      list = list.filter(c => `${c.title} ${c.tldr} ${c.task_id ?? ''} ${c.event_key}`.toLowerCase().includes(q));
    }

    if (list.length === 0) {
      content.appendChild(el('div', {class: 'empty-state', text: '当前筛选下没有待决卡片。'}));
    } else {
      for (const c of list) content.appendChild(renderDecisionCard(c));
    }
    restoreSearchFocus();
    return;
  }

  if (state.activeTab === 'dashboard' && proj) {
    const hasEntry = state.dashboards.has(proj.id);
    const dash = state.dashboards.get(proj.id);
    if (!hasEntry && proj.has_dashboard) {
      content.appendChild(el('div', {class: 'empty-state', text: '正在加载项目看板...'}));
      return;
    }
    if (!dash || !Array.isArray(dash.views) || dash.views.length === 0) {
      content.appendChild(el('div', {class: 'empty-state', text: '该项目暂无 dashboard.json 看板数据。'}));
      return;
    }
    toolbar.appendChild(el('div', {class: 'filter-pills'}, dash.views.map((v, idx) => el('button', {
      type: 'button',
      class: `pill ${state.activeDashViewIdx === idx ? 'active' : ''}`,
      text: v.title,
      onclick: () => { state.activeDashViewIdx = idx; state.search = ''; renderMain(); }
    }))));
    toolbar.appendChild(el('input', {
      class: 'search-input',
      type: 'search',
      value: state.search,
      placeholder: '搜索表格/卡片/PR/工单...',
      oninput: e => { state.search = e.target.value; renderMain(); }
    }));
    if (dash.summary) {
      content.appendChild(el('div', {style: 'font-size:13px;color:var(--muted)', text: `${dash.summary}（更新于 ${fmtTime(dash.updated_at)}）`}));
    }
    const activeView = dash.views[state.activeDashViewIdx] ?? dash.views[0];
    (activeView.blocks || []).forEach((block, bIdx) => {
      const node = renderDashboardBlock(block, `${proj.id}::${activeView.id}::${bIdx}`);
      if (node) content.appendChild(node);
    });
    restoreSearchFocus();
    return;
  }

  if (state.activeTab === 'submissions') {
    const subs = proj ? state.submissions.filter(s => s.project_id === proj.id) : state.submissions;
    if (subs.length === 0) {
      content.appendChild(el('div', {class: 'empty-state', text: '暂无提交记录。'}));
      return;
    }
    for (const s of subs) {
      content.appendChild(el('div', {class: 'card'}, [
        el('div', {class: 'card-badges'}, [
          el('span', {class: 'badge tone-accent', text: s.project_id}),
          el('span', {class: `badge tone-${s.status === 'settled' ? 'success' : s.status === 'unknown' ? 'warning' : 'info'}`, text: s.status}),
          el('span', {style: 'font-size:12px;color:var(--muted)', text: fmtTime(s.created_at)})
        ]),
        el('ul', {class: 'sec-list'}, (s.items || []).map(it => el('li', {
          text: `[${it.status}] ${it.event_key} → 选项 ${it.choice_num}: ${it.choice_label}${it.outcome_reason ? ` (${it.outcome_reason})` : ''}`
        })))
      ]));
    }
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
      else if (r === 'presentation_digest_mismatch') text = '卡片内容已更新，已自动刷新请核对后再提交';
      else if (r === 'card_not_in_open_queues') text = '卡片已不在待决队列中（可能已在 Hub 处理）';
      else if (r === 'note_too_long') text = '备注超出 4000 字上限';
      else if (r === 'edited_draft_too_long') text = '草稿超出 20000 字上限';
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
  const btns = [$('btn-connect-t3'), $('btn-connect-t3-bar')].filter(Boolean);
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

function renderSubmitBar() {
  const bar = $('submit-bar');
  const count = state.selections.size;
  if (count === 0) {
    bar.classList.add('hidden');
    return;
  }
  const selectedPids = new Set([...state.selections.values()].map(s => s.project_id));
  const missingTransport = [...selectedPids].some(pid => {
    const p = state.projects.find(x => x.id === pid);
    return p && !p.transport_ready;
  });
  const submitBtn = $('btn-submit-sel');
  const connectBarBtn = $('btn-connect-t3-bar');
  if (missingTransport && state.oauthConfigured) {
    $('submit-summary').textContent = `已选 ${count} 项决策（覆盖 ${selectedPids.size} 个项目）· 需先完成一次 T3 OAuth 授权才能投递给 Hub`;
    submitBtn.classList.add('hidden');
    connectBarBtn.classList.remove('hidden');
  } else {
    $('submit-summary').textContent = `已选 ${count} 项决策（覆盖 ${selectedPids.size} 个项目）· 未选卡片保持待决不提交`;
    submitBtn.classList.remove('hidden');
    connectBarBtn.classList.add('hidden');
  }
  bar.classList.remove('hidden');
}

async function submitSelections() {
  const selections = [...state.selections.values()];
  if (selections.length === 0) return;
  const btn = $('btn-submit-sel');
  btn.disabled = true;
  btn.textContent = '提交中...';
  try {
    const res = await api('/api/submissions', {method: 'POST', body: {selections}});
    const results = res.results || [];
    const dispatchedPids = new Set(results.filter(r => r.status === 'dispatched' || r.status === 'unknown').map(r => r.project_id));
    for (const [k, s] of [...state.selections.entries()]) {
      if (dispatchedPids.has(s.project_id)) {
        state.selections.delete(k);
        state.draftEdits.delete(k);
        state.noteEdits.delete(k);
      }
    }
    const dispatched = results.filter(r => r.status === 'dispatched').length;
    const unknown = results.filter(r => r.status === 'unknown').length;
    const conflicts = results.filter(r => r.status === 'conflict').length;
    const failed = results.filter(r => r.status === 'failed_before_send').length;
    const parts = [];
    if (dispatched) parts.push(`${dispatched} 个项目已送达 Hub`);
    if (conflicts) parts.push(`${conflicts} 个项目冲突未提交（已保留勾选）`);
    if (failed) parts.push(`${failed} 个项目发送前失败（已保留勾选）`);
    if (unknown) parts.push(`${unknown} 个项目状态未知请核对`);
    showToast(`提交结果：${parts.join('，') || '无变更'}`, conflicts || failed || unknown ? 5000 : 3200);
    await loadOverview();
    // Poll quickly after dispatch so cards disappear promptly once Hub writes its receipt.
    if (dispatched > 0) {
      for (const delayMs of [5000, 12000, 22000]) {
        setTimeout(() => {
          api('/api/sync', {method: 'POST'}).then(() => loadOverview()).catch(() => {});
        }, delayMs);
      }
    }
  } catch (err) {
    const msg = humanizeSubmitError(err);
    showToast(`提交失败：${msg}`, 6000);
    const reasons = (err?.data?.details || []).map(d => String(d?.reason || ''));
    if (reasons.some(r => r === 'presentation_digest_mismatch' || r === 'card_not_in_open_queues' || r === 'choice_out_of_range' || r.startsWith('read_only_card:'))) {
      await loadOverview().catch(() => {});
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '提交已选决策';
  }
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
  } catch (err) {
    errEl.textContent = err.message === 'rate_limited'
      ? '尝试过多，请 15 分钟后重试'
      : (err.message === 'password_not_configured'
          ? '尚未配置访问密码，请在主机运行 cli.mjs set-password'
          : '密码错误，请重试');
    errEl.classList.remove('hidden');
  }
});

for (const btn of $('main-tabs').querySelectorAll('.tab')) {
  btn.addEventListener('click', async () => {
    state.activeTab = btn.getAttribute('data-tab');
    state.search = '';
    // Render immediately from preloaded cache (0ms), then refresh quietly in background!
    renderMain();
    if (state.activeTab === 'dashboard' && state.selectedProject !== 'all') {
      loadDashboard(state.selectedProject).catch(() => {});
    } else if (state.activeTab === 'submissions') {
      await loadSubmissions();
      renderMain();
    }
  });
}

$('btn-sync').addEventListener('click', async () => {
  try {
    await api('/api/sync', {method: 'POST'});
    if (state.activeTab === 'dashboard' && state.selectedProject !== 'all') await loadDashboard(state.selectedProject);
    if (state.activeTab === 'submissions') await loadSubmissions();
    await loadOverview();
    showToast('已刷新全部项目状态');
  } catch (err) {
    showToast(`刷新失败: ${err.message}`);
  }
});

$('btn-theme').addEventListener('click', () => {
  document.body.classList.toggle('light');
  localStorage.setItem('cc-theme', document.body.classList.contains('light') ? 'light' : 'dark');
});

$('btn-logout').addEventListener('click', async () => {
  await api('/api/auth/logout', {method: 'POST'}).catch(() => {});
  state.csrfToken = null;
  state.selections.clear();
  showAuthGate();
});

$('btn-clear-sel').addEventListener('click', () => {
  state.selections.clear();
  state.noteEdits.clear();
  renderMain();
  renderSubmitBar();
});

$('btn-submit-sel').addEventListener('click', submitSelections);
$('btn-connect-t3').addEventListener('click', startT3OAuth);
$('btn-connect-t3-bar').addEventListener('click', startT3OAuth);
$('drawer-close').addEventListener('click', closeDrawer);
$('drawer-backdrop').addEventListener('click', closeDrawer);

// --- Boot ---
if (localStorage.getItem('cc-theme') === 'light') document.body.classList.add('light');
(async () => {
  try {
    const me = await api('/api/auth/me');
    if (me.authenticated) {
      state.csrfToken = me.csrf_token;
      // Restore selections preserved across OAuth redirect (loadOverview will prune any stale digest).
      try {
        const saved = sessionStorage.getItem('cc-pending-selections');
        if (saved) {
          sessionStorage.removeItem('cc-pending-selections');
          for (const [k, v] of JSON.parse(saved)) state.selections.set(k, v);
        }
      } catch {}
      showAppShell();
      await loadOverview();
      const qs = new URLSearchParams(window.location.search);
      if (qs.get('oauth') === 'connected') {
        window.history.replaceState({}, '', '/');
        showToast('T3 OAuth 授权成功，现在可以直接一键提交决策！', 4500);
      }
      setInterval(() => { loadOverview().catch(() => {}); }, 25_000);
    } else {
      showAuthGate();
    }
  } catch {
    showAuthGate();
  }
})();
