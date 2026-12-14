import {hasZeroChoice} from '../guards/handoff-preflight.mjs';

export const DEFAULT_BATCH_SIZE = 3;
export const MAX_BATCH_SIZE = 5;
export const DEFAULT_SLOTS = ['A', 'B', 'C', 'D', 'E'];

const ALLOWED_URL_SCHEMES = new Set(['http:', 'https:', 't3-thread:']);
const ALLOWED_TONES = new Set(['destructive', 'warning', 'accent', 'info', 'success', 'neutral']);
const CJK_RE = /[\u4e00-\u9fff]/u;

const I18N = {
  zh: {
    pageTitle: '工作中心 · 批量待决卡片',
    batchCount: (n, total) => `本批 ${n} 项 · 总待决 ${total} 项`,
    hint: '点击卡片展开详情 · 勾选后复制或在下方直接输入短码（如 A1 B2 C1）',
    expandAll: '全部展开',
    collapseAll: '全部收起',
    details: '详情 ▾',
    hide: '收起 ▴',
    recommended: '推荐',
    draft: '拟发草稿',
    notePlaceholder: slot => `可选：给 ${slot} 补一句要求或追问（留空则仅按选项执行）`,
    notePrefix: slot => `${slot}备注: `,
    selectedCaption: (count, total) =>
      `已选 ${count} / ${total} 项` +
      (count < total ? '（未选中的卡片将保留待决）' : '（本批已全选，复制粘贴回车即可）'),
    outputPlaceholder: '勾选上方选项自动生成回复短码，如 A1 B2 C1',
    clear: '清空',
    copy: '复制回复',
    copied: '已复制 ✓',
    selectHint: '已全选，按 ⌘C',
    untitled: '未命名待决'
  },
  en: {
    pageTitle: 'Work Hub · Batch Decision Cards',
    batchCount: (n, total) => `Batch ${n} · ${total} pending`,
    hint: 'Click a card to expand details · pick choices and copy or type short code (e.g. A1 B2 C1)',
    expandAll: 'Expand all',
    collapseAll: 'Collapse all',
    details: 'Details ▾',
    hide: 'Hide ▴',
    recommended: 'Recommended',
    draft: 'Draft',
    notePlaceholder: slot => `Optional note or follow-up for ${slot} (leave blank to apply choice only)`,
    notePrefix: slot => `${slot} note: `,
    selectedCaption: (count, total) =>
      `Selected ${count} / ${total}` +
      (count < total ? ' (unselected cards stay pending)' : ' (all selected — copy, paste and send)'),
    outputPlaceholder: 'Pick choices above to build reply code, e.g. A1 B2 C1',
    clear: 'Clear',
    copy: 'Copy reply',
    copied: 'Copied ✓',
    selectHint: 'Selected — press ⌘C',
    untitled: 'Untitled decision'
  }
};

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_URL_SCHEMES.has(parsed.protocol.toLowerCase()) ? trimmed : null;
  } catch {
    return null;
  }
}

function toneClass(tone) {
  const normalized = String(tone ?? 'neutral').trim().toLowerCase();
  return ALLOWED_TONES.has(normalized) ? `tone-${normalized}` : 'tone-neutral';
}

export function normalizeOptions(rawOptions, {reserveReplay = true} = {}) {
  if (reserveReplay && hasZeroChoice(rawOptions)) {
    throw Error('Batch card options cannot include reserved replay choice 0');
  }
  let list = [];
  if (typeof rawOptions === 'string') {
    list = rawOptions.split('/').map(s => s.trim()).filter(Boolean);
  } else if (Array.isArray(rawOptions)) {
    list = rawOptions;
  }
  const normalized = [];
  const seenNums = new Set();
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    let num, label, recommended = false;
    if (typeof entry === 'string') {
      const m = entry.trim().match(/^(\d+)\s*[.)、:：]?\s*(.+)$/u);
      if (m) {
        num = m[1];
        label = m[2].trim();
      } else {
        num = String(i + 1);
        label = entry.trim();
      }
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rawNum = entry.num ?? entry.index ?? entry.id ?? (i + 1);
      num = String(rawNum).trim();
      label = String(entry.label ?? entry.text ?? '').trim();
      recommended = Boolean(entry.recommended);
    } else {
      continue;
    }
    if (!label) continue;
    if (!/^[1-9]\d*$/.test(num)) {
      if (reserveReplay && /^0+$/.test(num)) {
        throw Error('Batch card options cannot include reserved replay choice 0');
      }
      throw Error(`Invalid option number "${num}"; positive integers required`);
    }
    if (seenNums.has(num)) {
      throw Error(`Duplicate option number "${num}" in card`);
    }
    seenNums.add(num);
    normalized.push({num, label, recommended});
  }
  if (normalized.length === 0) {
    throw Error('Each batch card must include at least one positive option');
  }
  return normalized;
}

function detectLang(payload, explicitLang) {
  if (explicitLang === 'zh' || explicitLang === 'en') return explicitLang;
  if (payload?.lang === 'zh' || payload?.lang === 'en') return payload.lang;
  const sample = JSON.stringify(payload?.cards ?? []);
  return CJK_RE.test(sample) ? 'zh' : 'en';
}

function renderSection(sec) {
  if (!sec || typeof sec !== 'object' || Array.isArray(sec)) return '';
  const parts = [];
  const label = esc(sec.label ?? '');
  if (label) parts.push(`<div class="sec-label">${label}</div>`);
  if (sec.text) parts.push(`<div class="sec-text">${esc(sec.text)}</div>`);
  if (Array.isArray(sec.bullets) && sec.bullets.length > 0) {
    const items = sec.bullets
      .map(b => String(b ?? '').trim())
      .filter(Boolean)
      .map(b => `<li>${esc(b)}</li>`)
      .join('');
    if (items) parts.push(`<ul class="sec-list">${items}</ul>`);
  }
  return parts.length ? `<div class="sec">${parts.join('')}</div>` : '';
}

function renderCard(card, idx, t, {reserveReplay}) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    throw Error(`Card at index ${idx} must be an object`);
  }
  const slotRaw = String(card.slot ?? DEFAULT_SLOTS[idx] ?? '').trim().toUpperCase();
  if (!/^[A-Z]$/.test(slotRaw)) {
    throw Error(`Invalid card slot "${slotRaw}"; expected a single letter A-Z`);
  }
  const options = normalizeOptions(card.options, {reserveReplay});
  const badge = esc(card.badge ?? '');
  const badgeHtml = badge ? `<span class="badge ${toneClass(card.badge_tone)}">${badge}</span>` : '';
  const meta = esc(card.meta ?? '');
  const metaHtml = meta ? `<span class="meta-text">${meta}</span>` : '';
  const title = esc(card.title || t.untitled);
  const tldr = esc(card.tldr ?? card.summary ?? '');

  const optButtons = options.map(opt => {
    const recTag = opt.recommended ? `<span class="rec-tag">${esc(t.recommended)}</span>` : '';
    return (
      `<button type="button" class="opt-btn" data-slot="${slotRaw}" data-num="${esc(opt.num)}" aria-pressed="false">` +
      `<span class="opt-num">${esc(opt.num)}</span>` +
      `<span class="opt-label">${esc(opt.label)}</span>` +
      recTag +
      `</button>`
    );
  }).join('');

  const sectionsHtml = (Array.isArray(card.sections) ? card.sections : []).map(renderSection).join('');
  const draftText = typeof card.draft === 'string' ? card.draft.trim() : '';
  const draftHtml = draftText
    ? `<div class="sec"><div class="sec-label">${esc(t.draft)}</div><pre class="draft-box">${esc(draftText)}</pre></div>`
    : '';

  const validLinks = [];
  for (const lnk of Array.isArray(card.links) ? card.links : []) {
    if (typeof lnk === 'string') {
      const u = safeUrl(lnk);
      if (u) validLinks.push(`<a class="link-chip" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`);
    } else if (lnk && typeof lnk === 'object') {
      const u = safeUrl(lnk.url);
      if (u) {
        const lbl = esc(lnk.label || u);
        validLinks.push(`<a class="link-chip" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${lbl}</a>`);
      }
    }
  }
  const linksHtml = validLinks.length ? `<div class="links-row">${validLinks.join('')}</div>` : '';

  return {
    slot: slotRaw,
    html: `<article class="card" data-slot="${slotRaw}" data-expanded="false">
      <div class="card-head" role="button" tabindex="0" aria-expanded="false" data-toggle="${slotRaw}">
        <div class="head-top">
          <div class="head-left">
            <span class="slot-pill" data-slot-pill="${slotRaw}">${slotRaw}</span>
            ${badgeHtml}
            ${metaHtml}
          </div>
          <span class="expand-chip" data-expand-label="${slotRaw}">${esc(t.details)}</span>
        </div>
        <div class="card-title">${title}</div>
        <div class="card-tldr">${tldr}</div>
      </div>
      <div class="card-details" data-details="${slotRaw}" hidden>
        ${sectionsHtml}
        ${draftHtml}
        ${linksHtml}
        <div class="note-row">
          <input type="text" class="note-input" data-note="${slotRaw}" placeholder="${esc(t.notePlaceholder(slotRaw))}" autocomplete="off" />
        </div>
      </div>
      <div class="opts-row">${optButtons}</div>
    </article>`
  };
}

export function renderBatchCardsHtml(payload, {lang = 'auto', reserveReplay = true} = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Error('Batch card payload must be a JSON object');
  }
  const cards = payload.cards;
  if (!Array.isArray(cards) || cards.length === 0) {
    throw Error('payload.cards must be a non-empty array');
  }
  if (cards.length > MAX_BATCH_SIZE) {
    throw Error(`Batch size must be <= ${MAX_BATCH_SIZE} cards for clean inline readability`);
  }
  const resolvedLang = detectLang(payload, lang);
  const t = I18N[resolvedLang] ?? I18N.en;

  const rendered = [];
  const seenSlots = new Set();
  for (let i = 0; i < cards.length; i++) {
    const item = renderCard(cards[i], i, t, {reserveReplay});
    if (seenSlots.has(item.slot)) {
      throw Error(`Duplicate card slot "${item.slot}"`);
    }
    seenSlots.add(item.slot);
    rendered.push(item);
  }

  const slots = rendered.map(r => r.slot);
  const totalPending = Number.isInteger(payload.total_pending) && payload.total_pending >= cards.length
    ? payload.total_pending
    : cards.length;
  const recommendedHeight = Math.min(2000, Math.max(240, 160 * cards.length + 140));
  const scriptStrings = JSON.stringify({
    slots,
    details: t.details,
    hide: t.hide,
    expandAll: t.expandAll,
    collapseAll: t.collapseAll,
    copy: t.copy,
    copied: t.copied,
    selectHint: t.selectHint,
    noteSuffix: resolvedLang === 'zh' ? '备注: ' : ' note: ',
    selectedPrefix: resolvedLang === 'zh' ? '已选 ' : 'Selected ',
    selectedMid: resolvedLang === 'zh' ? ' / ' : ' / ',
    selectedUnit: resolvedLang === 'zh' ? ' 项' : '',
    partialHint: resolvedLang === 'zh' ? '（未选中的卡片将保留待决）' : ' (unselected cards stay pending)',
    allHint: resolvedLang === 'zh' ? '（本批已全选，复制粘贴回车即可）' : ' (all selected — copy, paste and send)'
  });

  const html = `<!DOCTYPE html>
<html lang="${resolvedLang === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(t.pageTitle)}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: var(--foreground, #18181b);
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
    font-size: 13.5px;
    line-height: 1.5;
  }
  .wrap { display: flex; flex-direction: column; gap: 10px; width: 100%; }
  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 2px 2px 0; }
  .topbar-info { font-size: 12px; color: var(--muted-foreground, #71717a); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .count-pill { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; background: var(--secondary, rgba(127,127,127,0.14)); color: var(--secondary-foreground, var(--foreground, #18181b)); font-weight: 600; font-size: 11.5px; }
  .ghost-btn { border: 1px solid var(--border, rgba(127,127,127,0.28)); background: transparent; color: var(--muted-foreground, #71717a); border-radius: var(--radius, 8px); padding: 4px 10px; font-size: 12px; cursor: pointer; font-family: inherit; transition: border-color 0.15s ease, color 0.15s ease; }
  .ghost-btn:hover { color: var(--foreground, #18181b); border-color: var(--ring, #6366f1); }
  .card { background: var(--card, rgba(127,127,127,0.06)); color: var(--card-foreground, var(--foreground, #18181b)); border: 1px solid var(--border, rgba(127,127,127,0.24)); border-radius: var(--radius, 10px); padding: 14px 16px; transition: border-color 0.15s ease, box-shadow 0.15s ease; }
  .card.selected { border-color: var(--primary, #2563eb); box-shadow: 0 0 0 1px var(--primary, #2563eb); }
  .card-head { cursor: pointer; user-select: none; outline: none; }
  .card-head:focus-visible { outline: 2px solid var(--ring, #2563eb); outline-offset: 3px; border-radius: 6px; }
  .head-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
  .head-left { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
  .slot-pill { display: inline-flex; align-items: center; justify-content: center; min-width: 24px; height: 22px; padding: 0 7px; border-radius: 6px; background: var(--secondary, rgba(127,127,127,0.16)); color: var(--secondary-foreground, var(--foreground, #18181b)); font-weight: 700; font-size: 12px; font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
  .card.selected .slot-pill { background: var(--primary, #2563eb); color: var(--primary-foreground, #ffffff); }
  .badge { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; white-space: nowrap; }
  .tone-destructive { background: var(--destructive-surface, rgba(239,68,68,0.14)); color: var(--destructive, #dc2626); }
  .tone-warning { background: var(--warning-surface, rgba(245,158,11,0.16)); color: var(--warning, #d97706); }
  .tone-accent { background: var(--accent-surface, rgba(99,102,241,0.14)); color: var(--accent, #4f46e5); }
  .tone-info { background: var(--secondary, rgba(59,130,246,0.14)); color: var(--info, #2563eb); }
  .tone-success { background: var(--secondary, rgba(34,197,94,0.14)); color: var(--success, #16a34a); }
  .tone-neutral { background: var(--secondary, rgba(127,127,127,0.14)); color: var(--muted-foreground, #71717a); }
  .meta-text { font-size: 11.5px; color: var(--muted-foreground, #71717a); font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); overflow-wrap: anywhere; }
  .expand-chip { font-size: 11.5px; color: var(--muted-foreground, #71717a); white-space: nowrap; padding: 2px 6px; border-radius: 6px; background: var(--secondary, rgba(127,127,127,0.1)); }
  .card-title { font-size: 14.5px; font-weight: 650; line-height: 1.4; margin-bottom: 4px; overflow-wrap: anywhere; }
  .card-tldr { font-size: 13px; color: var(--muted-foreground, #52525b); line-height: 1.5; overflow-wrap: anywhere; }
  .card-details { margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border, rgba(127,127,127,0.25)); display: flex; flex-direction: column; gap: 10px; }
  .card-details[hidden] { display: none; }
  .sec-label { font-size: 11.5px; font-weight: 700; color: var(--muted-foreground, #71717a); margin-bottom: 3px; letter-spacing: 0.02em; }
  .sec-text { font-size: 13px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
  .sec-list { margin: 2px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 13px; line-height: 1.5; }
  .draft-box { margin: 4px 0 0; padding: 10px 12px; border-radius: var(--radius, 8px); background: var(--code-background, rgba(127,127,127,0.1)); border: 1px solid var(--border, rgba(127,127,127,0.2)); font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-x: auto; overflow-wrap: anywhere; }
  .links-row { display: flex; flex-wrap: wrap; gap: 6px; }
  .link-chip { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 6px; border: 1px solid var(--border, rgba(127,127,127,0.25)); color: var(--primary, #2563eb); text-decoration: none; font-size: 12px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .link-chip:hover { text-decoration: underline; border-color: var(--primary, #2563eb); }
  .note-row { display: flex; width: 100%; }
  .note-input { width: 100%; padding: 7px 10px; border-radius: var(--radius, 8px); border: 1px solid var(--border, rgba(127,127,127,0.28)); background: var(--background, transparent); color: var(--foreground, #18181b); font-size: 12.5px; font-family: inherit; outline: none; }
  .note-input:focus { border-color: var(--ring, #2563eb); }
  .opts-row { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 11px; }
  .opt-btn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; border-radius: var(--radius, 8px); border: 1px solid var(--border, rgba(127,127,127,0.28)); background: var(--background, transparent); color: var(--foreground, #18181b); font-size: 12.5px; font-family: inherit; line-height: 1.3; cursor: pointer; text-align: left; }
  .opt-btn:hover { border-color: var(--primary, #2563eb); }
  .opt-btn.active { background: var(--primary, #2563eb); border-color: var(--primary, #2563eb); color: var(--primary-foreground, #ffffff); }
  .opt-num { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 5px; background: var(--secondary, rgba(127,127,127,0.16)); color: var(--secondary-foreground, var(--foreground, #18181b)); font-size: 11px; font-weight: 700; font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); flex-shrink: 0; }
  .opt-btn.active .opt-num { background: rgba(255,255,255,0.22); color: var(--primary-foreground, #ffffff); }
  .rec-tag { font-size: 10.5px; padding: 1px 5px; border-radius: 4px; background: var(--accent-surface, rgba(99,102,241,0.15)); color: var(--accent, #4f46e5); font-weight: 600; flex-shrink: 0; }
  .opt-btn.active .rec-tag { background: rgba(255,255,255,0.22); color: var(--primary-foreground, #ffffff); }
  .submit-bar { background: var(--card, rgba(127,127,127,0.06)); border: 1px solid var(--border, rgba(127,127,127,0.24)); border-radius: var(--radius, 10px); padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .reply-box { flex: 1 1 240px; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .reply-caption { font-size: 11.5px; color: var(--muted-foreground, #71717a); }
  .reply-output { width: 100%; padding: 6px 9px; border-radius: 7px; border: 1px solid var(--border, rgba(127,127,127,0.22)); background: var(--code-background, rgba(127,127,127,0.08)); color: var(--foreground, #18181b); font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 13px; font-weight: 600; outline: none; }
  .bar-actions { display: flex; align-items: center; gap: 7px; flex-shrink: 0; }
  .copy-btn { border: none; background: var(--primary, #2563eb); color: var(--primary-foreground, #ffffff); border-radius: var(--radius, 8px); padding: 8px 14px; font-size: 12.5px; font-weight: 600; font-family: inherit; cursor: pointer; }
  .copy-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  @media (max-width: 480px) {
    .card { padding: 12px 13px; }
    .submit-bar { padding: 11px 13px; }
    .opt-btn { width: 100%; }
    .bar-actions { width: 100%; justify-content: flex-end; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="topbar-info">
        <span class="count-pill">${esc(t.batchCount(cards.length, totalPending))}</span>
        <span>${esc(t.hint)}</span>
      </div>
      <button type="button" class="ghost-btn" id="toggleAllBtn">${esc(t.expandAll)}</button>
    </div>
    ${rendered.map(r => r.html).join('\n    ')}
    <div class="submit-bar">
      <div class="reply-box">
        <div class="reply-caption" id="replyCaption">${esc(t.selectedCaption(0, cards.length))}</div>
        <input type="text" readonly class="reply-output" id="replyOutput" value="" placeholder="${esc(t.outputPlaceholder)}" />
      </div>
      <div class="bar-actions">
        <button type="button" class="ghost-btn" id="clearBtn">${esc(t.clear)}</button>
        <button type="button" class="copy-btn" id="copyBtn" disabled>${esc(t.copy)}</button>
      </div>
    </div>
  </div>
<script>
(function() {
  const CFG = ${scriptStrings};
  const SLOTS = CFG.slots;
  const selected = Object.create(null);
  const notes = Object.create(null);
  let allExpanded = false;
  const replyOutput = document.getElementById("replyOutput");
  const replyCaption = document.getElementById("replyCaption");
  const copyBtn = document.getElementById("copyBtn");
  const clearBtn = document.getElementById("clearBtn");
  const toggleAllBtn = document.getElementById("toggleAllBtn");

  function setExpanded(slot, expanded) {
    const card = document.querySelector('.card[data-slot="' + slot + '"]');
    const head = document.querySelector('.card-head[data-toggle="' + slot + '"]');
    const details = document.querySelector('.card-details[data-details="' + slot + '"]');
    const label = document.querySelector('[data-expand-label="' + slot + '"]');
    if (!card || !details) return;
    card.dataset.expanded = expanded ? "true" : "false";
    if (head) head.setAttribute("aria-expanded", expanded ? "true" : "false");
    details.hidden = !expanded;
    if (label) label.textContent = expanded ? CFG.hide : CFG.details;
  }

  function syncToggleAllLabel() {
    const anyCollapsed = SLOTS.some(function(s) {
      const card = document.querySelector('.card[data-slot="' + s + '"]');
      return card && card.dataset.expanded !== "true";
    });
    allExpanded = !anyCollapsed;
    toggleAllBtn.textContent = allExpanded ? CFG.collapseAll : CFG.expandAll;
  }

  function updateSummary() {
    const parts = [];
    const noteParts = [];
    let count = 0;
    SLOTS.forEach(function(slot) {
      const num = selected[slot];
      const note = (notes[slot] || "").trim();
      const card = document.querySelector('.card[data-slot="' + slot + '"]');
      const pill = document.querySelector('[data-slot-pill="' + slot + '"]');
      if (num) {
        count += 1;
        parts.push(slot + num);
        if (card) card.classList.add("selected");
        if (pill) pill.textContent = slot + "·" + num;
      } else {
        if (card) card.classList.remove("selected");
        if (pill) pill.textContent = slot;
      }
      if (note) noteParts.push(slot + CFG.noteSuffix + note);
    });
    let text = parts.join(" ");
    if (noteParts.length > 0) text = text ? (text + " | " + noteParts.join(" ; ")) : noteParts.join(" ; ");
    replyOutput.value = text;
    copyBtn.disabled = text.length === 0;
    copyBtn.textContent = CFG.copy;
    replyCaption.textContent =
      CFG.selectedPrefix + count + CFG.selectedMid + SLOTS.length + CFG.selectedUnit +
      (count < SLOTS.length ? CFG.partialHint : CFG.allHint);
  }

  document.querySelectorAll(".card-head[data-toggle]").forEach(function(head) {
    const slot = head.getAttribute("data-toggle");
    function toggle() {
      const card = document.querySelector('.card[data-slot="' + slot + '"]');
      setExpanded(slot, !(card && card.dataset.expanded === "true"));
      syncToggleAllLabel();
    }
    head.addEventListener("click", toggle);
    head.addEventListener("keydown", function(ev) {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); }
    });
  });

  document.querySelectorAll(".opt-btn").forEach(function(btn) {
    btn.addEventListener("click", function(ev) {
      ev.stopPropagation();
      const slot = btn.getAttribute("data-slot");
      const num = btn.getAttribute("data-num");
      if (selected[slot] === num) delete selected[slot]; else selected[slot] = num;
      document.querySelectorAll('.opt-btn[data-slot="' + slot + '"]').forEach(function(b) {
        const isOn = selected[slot] === b.getAttribute("data-num");
        b.classList.toggle("active", isOn);
        b.setAttribute("aria-pressed", isOn ? "true" : "false");
      });
      updateSummary();
    });
  });

  document.querySelectorAll(".note-input").forEach(function(inp) {
    inp.addEventListener("input", function() {
      notes[inp.getAttribute("data-note")] = inp.value;
      updateSummary();
    });
  });

  toggleAllBtn.addEventListener("click", function() {
    const target = !allExpanded;
    SLOTS.forEach(function(s) { setExpanded(s, target); });
    syncToggleAllLabel();
  });

  clearBtn.addEventListener("click", function() {
    SLOTS.forEach(function(s) { delete selected[s]; delete notes[s]; });
    document.querySelectorAll(".opt-btn").forEach(function(b) { b.classList.remove("active"); b.setAttribute("aria-pressed", "false"); });
    document.querySelectorAll(".note-input").forEach(function(inp) { inp.value = ""; });
    updateSummary();
  });

  replyOutput.addEventListener("click", function() { if (replyOutput.value) replyOutput.select(); });
  copyBtn.addEventListener("click", function() {
    const text = replyOutput.value;
    if (!text) return;
    function markCopied() {
      copyBtn.textContent = CFG.copied;
      setTimeout(function() { copyBtn.textContent = CFG.copy; }, 1800);
    }
    function fallbackCopy() {
      replyOutput.focus();
      replyOutput.select();
      try { if (document.execCommand("copy")) { markCopied(); return; } } catch (_e) {}
      copyBtn.textContent = CFG.selectHint;
      setTimeout(function() { copyBtn.textContent = CFG.copy; }, 2200);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(markCopied, fallbackCopy);
    } else {
      fallbackCopy();
    }
  });
})();
</script>
</body>
</html>
`;

  return {
    ok: true,
    lang: resolvedLang,
    card_count: cards.length,
    slots,
    recommended_height: recommendedHeight,
    html
  };
}

function allowedOptionNums(entry) {
  if (!entry || entry.options == null) return null;
  try {
    const opts = normalizeOptions(entry.options, {reserveReplay: false});
    return new Set(opts.map(o => o.num));
  } catch {
    return null;
  }
}

export function parseBatchReply(replyText, activeBatch, {reserveReplay = true} = {}) {
  if (typeof replyText !== 'string') {
    return {action: 'invalid', reason: 'reply text must be a string'};
  }
  const trimmed = replyText.trim();
  if (!trimmed) {
    return {action: 'non_batch_message'};
  }
  if (reserveReplay && trimmed === '0') {
    return {action: 'replay'};
  }

  if (!Array.isArray(activeBatch) || activeBatch.length === 0) {
    return {action: 'non_batch_message', reason: 'no active_batch'};
  }

  const slotMap = new Map();
  const orderedSlots = [];
  for (const entry of activeBatch) {
    const slot = String(entry?.slot ?? '').trim().toUpperCase();
    if (!/^[A-Z]$/.test(slot) || slotMap.has(slot) || !entry?.event_key) {
      return {action: 'invalid', reason: 'corrupt active_batch metadata'};
    }
    slotMap.set(slot, entry);
    orderedSlots.push(slot);
  }

  // Reject reserved replay zero combinations before interpreting choices.
  if (reserveReplay && (/^0+$/u.test(trimmed) || /^(?:0\s*[+,，、]\s*\d|\d+\s*[+,，、]\s*0|0\s+\S+)/u.test(trimmed))) {
    return {action: 'invalid', reason: 'reserved replay command 0 cannot be combined with other tokens'};
  }

  const pipeIdx = trimmed.indexOf('|');
  const choicePart = (pipeIdx >= 0 ? trimmed.slice(0, pipeIdx) : trimmed).trim();
  const notePart = pipeIdx >= 0 ? trimmed.slice(pipeIdx + 1).trim() : '';

  if (!choicePart) {
    return {action: 'non_batch_message'};
  }

  // Parse optional per-slot notes after "|": e.g. "B备注: 只留第一条 ; C note: keep open"
  const slotNotes = new Map();
  if (notePart) {
    const segments = notePart.split(/[;；]+/u).map(s => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const m = seg.match(/^([A-Za-z])\s*(?:备注|note)?\s*[:：]\s*(.+)$/iu);
      if (!m) {
        return {action: 'invalid', reason: `unrecognized note segment: ${seg}`};
      }
      const slot = m[1].toUpperCase();
      if (!slotMap.has(slot)) {
        return {action: 'invalid', reason: `note references unknown slot ${slot}`};
      }
      slotNotes.set(slot, m[2].trim());
    }
  }

  // Case 1: single bare positive integer (e.g. "1")
  if (/^[1-9]\d*$/.test(choicePart)) {
    if (orderedSlots.length > 1) {
      return {
        action: 'clarify',
        reason: 'ambiguous bare number while multiple batch cards are active',
        active_slots: orderedSlots
      };
    }
    const slot = orderedSlots[0];
    const entry = slotMap.get(slot);
    const validNums = allowedOptionNums(entry);
    if (validNums && !validNums.has(choicePart)) {
      return {action: 'invalid', reason: `option ${choicePart} is not valid for slot ${slot}`};
    }
    return {
      action: 'resolve',
      decisions: [{slot, event_key: entry.event_key, option_num: choicePart, note: slotNotes.get(slot) ?? null}],
      remaining_slots: []
    };
  }

  // Case 2: slot-prefixed batch codes (e.g. "A1 B2 C1", "a1, b2", "A:1+B:2")
  const tokens = choicePart.split(/[\s,，、+]+/u).filter(Boolean);
  if (tokens.length === 0) return {action: 'non_batch_message'};

  const allLookLikeSlotChoices = tokens.every(tok => /^[A-Za-z][:=\-]?\d+$/.test(tok));
  if (!allLookLikeSlotChoices) {
    return {action: 'non_batch_message'};
  }

  const chosen = new Map();
  for (const tok of tokens) {
    const m = tok.match(/^([A-Za-z])[:=\-]?(\d+)$/);
    const slot = m[1].toUpperCase();
    const num = m[2];
    if (reserveReplay && /^0+$/.test(num)) {
      return {action: 'invalid', reason: `reserved replay choice 0 cannot be selected for slot ${slot}`};
    }
    if (!/^[1-9]\d*$/.test(num)) {
      return {action: 'invalid', reason: `invalid option number ${num} for slot ${slot}`};
    }
    if (!slotMap.has(slot)) {
      return {action: 'invalid', reason: `unknown batch slot ${slot}`};
    }
    if (chosen.has(slot)) {
      return {action: 'invalid', reason: `duplicate selection for slot ${slot}`};
    }
    const entry = slotMap.get(slot);
    const validNums = allowedOptionNums(entry);
    if (validNums && !validNums.has(num)) {
      return {action: 'invalid', reason: `option ${num} is not valid for slot ${slot}`};
    }
    chosen.set(slot, num);
  }

  const decisions = [];
  const followups = [];
  const remaining_slots = [];
  for (const slot of orderedSlots) {
    if (chosen.has(slot)) {
      decisions.push({
        slot,
        event_key: slotMap.get(slot).event_key,
        option_num: chosen.get(slot),
        note: slotNotes.get(slot) ?? null
      });
    } else {
      remaining_slots.push(slot);
      if (slotNotes.has(slot)) {
        followups.push({
          slot,
          event_key: slotMap.get(slot).event_key,
          note: slotNotes.get(slot)
        });
      }
    }
  }
  return {action: 'resolve', decisions, ...(followups.length ? {followups} : {}), remaining_slots};
}
