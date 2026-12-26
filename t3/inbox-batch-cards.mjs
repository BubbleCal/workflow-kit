import {existsSync, readFileSync, statSync} from 'node:fs';
import {extname, isAbsolute} from 'node:path';
import {briefCopy, paragraphs} from './card-copy.mjs';
import {hasZeroChoice} from '../guards/handoff-preflight.mjs';

export const DEFAULT_BATCH_SIZE = 3;
export const MAX_BATCH_SIZE = 5;
export const DEFAULT_SLOTS = ['A', 'B', 'C', 'D', 'E'];

const QUEUE_SILENTLY_CONTRACT = Object.freeze({
  chat_output: 'silent',
  allowed_final_text: '\u200b',
  forbid_pre_tool_commentary: true,
  forbid_mid_turn_commentary: true,
  forbid_queue_ack: true,
  forbid_visible_html_render: true,
  preserve_frozen_slots: true,
  preserve_internal_receipts: true,
  interruption_exceptions: Object.freeze([
    'p0_urgent_alert',
    'p1_non_decision_material_alert',
    'imminent_meeting_prep_within_2h',
    'user_requested_adhoc_completion',
    'cc_hub_check_result',
    'web_batch_visible_reply_or_correction',
    'scheduled_digest_delivery',
    'human_initiated_or_steered',
    'human_request_continuation'
  ])
});

function buildSilenceContract() {
  return {
    ...QUEUE_SILENTLY_CONTRACT,
    interruption_exceptions: [...QUEUE_SILENTLY_CONTRACT.interruption_exceptions]
  };
}

const ALLOWED_URL_SCHEMES = new Set(['http:', 'https:', 't3-thread:']);
const ALLOWED_IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const CHART_COLORS = [
  'var(--chart-1, #2563eb)',
  'var(--chart-2, #16a34a)',
  'var(--chart-3, #d97706)',
  'var(--chart-4, #9333ea)',
  'var(--chart-5, #dc2626)',
  'var(--chart-6, #0891b2)'
];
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
    hasChart: '含图表',
    hasTable: '含对比表',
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
    hasChart: 'Chart',
    hasTable: 'Table',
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

function formatMetricValue(val, unit = '') {
  const n = Number(val);
  if (!Number.isFinite(n)) return esc(val);
  const abs = Math.abs(n);
  const formatted = Number.isInteger(n)
    ? String(n)
    : abs >= 100 ? n.toFixed(1) : abs >= 10 ? n.toFixed(2).replace(/\.?0+$/, '') : n.toFixed(3).replace(/\.?0+$/, '');
  const u = unit ? ` ${unit}` : '';
  return esc(formatted + u);
}

function renderTable(tbl) {
  if (!tbl || typeof tbl !== 'object' || Array.isArray(tbl)) return '';
  const headers = Array.isArray(tbl.headers) ? tbl.headers : [];
  const rows = Array.isArray(tbl.rows) ? tbl.rows : [];
  if (headers.length === 0 && rows.length === 0) return '';
  const titleHtml = tbl.title ? `<div class="chart-title">${esc(tbl.title)}</div>` : '';
  const theadHtml = headers.length
    ? `<thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead>`
    : '';
  const tbodyHtml = rows.length
    ? `<tbody>${rows.map(r => `<tr>${(Array.isArray(r) ? r : [r]).map(cell => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')}</tbody>`
    : '';
  return `<div class="visual-box">${titleHtml}<div class="table-wrap"><table class="data-table">${theadHtml}${tbodyHtml}</table></div></div>`;
}

function renderBarChart(chart) {
  const titleHtml = chart.title ? `<div class="chart-title">${esc(chart.title)}</div>` : '';
  const unit = typeof chart.unit === 'string' ? chart.unit.trim() : '';

  // Single-series shorthand: items: [{ label, value, note?, color? }]
  if (Array.isArray(chart.items) && chart.items.length > 0) {
    const items = chart.items
      .filter(it => it && typeof it === 'object')
      .map(it => ({
        label: String(it.label ?? ''),
        value: Number(it.value),
        note: it.note ? String(it.note) : '',
        color: it.color ? String(it.color) : null
      }))
      .filter(it => Number.isFinite(it.value));
    if (items.length === 0) return '';
    const maxVal = Math.max(...items.map(it => Math.max(0, it.value)), 0);
    const rowsHtml = items.map((it, i) => {
      const pct = maxVal > 0 ? Math.max(it.value > 0 ? 2 : 0, (Math.max(0, it.value) / maxVal) * 100) : 0;
      const color = it.color && /^var\(--[a-z0-9-]+\)|^#[0-9a-f]{3,8}$/i.test(it.color)
        ? it.color
        : CHART_COLORS[i % CHART_COLORS.length];
      const noteHtml = it.note ? `<span class="bar-delta">${esc(it.note)}</span>` : '';
      return `<div class="bar-row">
        <div class="bar-label">${esc(it.label)}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%;background:${color}"></div></div>
        <div class="bar-val">${formatMetricValue(it.value, unit)}${noteHtml}</div>
      </div>`;
    }).join('');
    return `<div class="visual-box">${titleHtml}<div class="bar-list">${rowsHtml}</div></div>`;
  }

  // Multi-series grouped bar: categories + series
  const categories = Array.isArray(chart.categories) ? chart.categories.map(String) : [];
  const series = Array.isArray(chart.series)
    ? chart.series.filter(s => s && typeof s === 'object' && Array.isArray(s.values))
    : [];
  if (categories.length === 0 || series.length === 0) return '';

  const allVals = series.flatMap(s => s.values.map(v => Math.max(0, Number(v) || 0)));
  const maxVal = Math.max(...allVals, 0);
  const deltas = Array.isArray(chart.deltas) ? chart.deltas : [];

  const legendHtml = `<div class="chart-legend">${series.map((s, si) => {
    const color = CHART_COLORS[si % CHART_COLORS.length];
    return `<span class="legend-item"><span class="legend-dot" style="background:${color}"></span>${esc(s.name ?? `Series ${si + 1}`)}</span>`;
  }).join('')}</div>`;

  const groupsHtml = categories.map((cat, ci) => {
    const deltaHtml = deltas[ci] ? `<span class="bar-delta">${esc(deltas[ci])}</span>` : '';
    const subBars = series.map((s, si) => {
      const val = Number(s.values[ci]);
      if (!Number.isFinite(val)) return '';
      const pct = maxVal > 0 ? Math.max(val > 0 ? 2 : 0, (Math.max(0, val) / maxVal) * 100) : 0;
      const color = CHART_COLORS[si % CHART_COLORS.length];
      return `<div class="bar-subrow">
        <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%;background:${color}"></div></div>
        <div class="bar-val">${formatMetricValue(val, unit)}</div>
      </div>`;
    }).join('');
    return `<div class="bar-group">
      <div class="bar-group-head"><span>${esc(cat)}</span>${deltaHtml}</div>
      ${subBars}
    </div>`;
  }).join('');

  return `<div class="visual-box">${titleHtml}${legendHtml}<div class="bar-groups">${groupsHtml}</div></div>`;
}

function renderLineChart(chart) {
  const xLabels = Array.isArray(chart.x_labels) ? chart.x_labels.map(String) : [];
  const series = Array.isArray(chart.series)
    ? chart.series.filter(s => s && typeof s === 'object' && Array.isArray(s.values) && s.values.length > 0)
    : [];
  if (series.length === 0) return '';
  const pointCount = Math.max(xLabels.length, ...series.map(s => s.values.length));
  if (pointCount === 0) return '';

  const unit = typeof chart.unit === 'string' ? chart.unit.trim() : '';
  const titleHtml = chart.title ? `<div class="chart-title">${esc(chart.title)}</div>` : '';
  const allVals = series.flatMap(s => s.values.map(Number)).filter(Number.isFinite);
  if (allVals.length === 0) return '';

  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(...allVals, minVal + 1);
  const span = maxVal - minVal || 1;

  const W = 640, H = 205, padL = 58, padR = 22, padT = 18, padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xAt = idx => pointCount === 1 ? padL + plotW / 2 : padL + (idx / (pointCount - 1)) * plotW;
  const yAt = val => padT + plotH - ((val - minVal) / span) * plotH;

  const gridLines = [];
  for (let i = 0; i <= 3; i++) {
    const v = minVal + (span * i) / 3;
    const y = yAt(v).toFixed(1);
    gridLines.push(`<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border, rgba(127,127,127,0.28))" stroke-dasharray="3 3" />`);
    gridLines.push(`<text x="${padL - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground, #71717a)" font-size="11" font-family="var(--font-mono, monospace)">${formatMetricValue(v, unit)}</text>`);
  }

  const xTicks = [];
  for (let i = 0; i < pointCount; i++) {
    const lbl = xLabels[i] ?? String(i + 1);
    xTicks.push(`<text x="${xAt(i).toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="var(--muted-foreground, #71717a)" font-size="11">${esc(lbl)}</text>`);
  }

  const showPointLabels = pointCount <= 8 && series.length <= 3;
  const seriesSvg = series.map((s, si) => {
    const color = CHART_COLORS[si % CHART_COLORS.length];
    const pts = [];
    const dots = [];
    for (let i = 0; i < s.values.length; i++) {
      const v = Number(s.values[i]);
      if (!Number.isFinite(v)) continue;
      const x = xAt(i).toFixed(1);
      const y = yAt(v).toFixed(1);
      pts.push(`${x},${y}`);
      dots.push(`<circle cx="${x}" cy="${y}" r="3.6" fill="${color}" stroke="var(--card, #ffffff)" stroke-width="1.5" />`);
      if (showPointLabels) {
        const dy = si % 2 === 0 ? -8 : 14;
        dots.push(`<text x="${x}" y="${(Number(y) + dy).toFixed(1)}" text-anchor="middle" fill="${color}" font-size="10.5" font-weight="600" font-family="var(--font-mono, monospace)">${formatMetricValue(v)}</text>`);
      }
    }
    const line = pts.length > 1
      ? `<polyline fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(' ')}" />`
      : '';
    return line + dots.join('');
  }).join('');

  const legendHtml = `<div class="chart-legend">${series.map((s, si) => {
    const color = CHART_COLORS[si % CHART_COLORS.length];
    return `<span class="legend-item"><span class="legend-dot" style="background:${color}"></span>${esc(s.name ?? `Series ${si + 1}`)}</span>`;
  }).join('')}</div>`;

  return `<div class="visual-box">${titleHtml}${legendHtml}<div class="svg-wrap"><svg class="line-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(chart.title || 'Line chart')}">${gridLines.join('')}${xTicks.join('')}${seriesSvg}</svg></div></div>`;
}

function renderImageChart(chart) {
  let src = null;
  if (typeof chart.path === 'string' && chart.path.trim()) {
    const p = chart.path.trim();
    if (!isAbsolute(p)) {
      throw Error(`Chart image path must be absolute: ${p}`);
    }
    const ext = extname(p).toLowerCase();
    const mime = ALLOWED_IMAGE_MIMES[ext];
    if (!mime) {
      throw Error(`Unsupported chart image extension "${ext}" (allowed: ${Object.keys(ALLOWED_IMAGE_MIMES).join(', ')})`);
    }
    if (!existsSync(p)) {
      throw Error(`Chart image file not found: ${p}`);
    }
    const st = statSync(p);
    if (!st.isFile() || st.size > MAX_INLINE_IMAGE_BYTES) {
      throw Error(`Chart image must be a regular file <= ${MAX_INLINE_IMAGE_BYTES} bytes: ${p}`);
    }
    const b64 = readFileSync(p).toString('base64');
    src = `data:${mime};base64,${b64}`;
  } else if (typeof chart.url === 'string' && chart.url.trim()) {
    const u = safeUrl(chart.url);
    if (!u || !/^https?:/i.test(u)) {
      throw Error(`Unsupported chart image URL: ${chart.url}`);
    }
    src = u;
  } else {
    return '';
  }

  const titleHtml = chart.title ? `<div class="chart-title">${esc(chart.title)}</div>` : '';
  const alt = esc(chart.alt || chart.caption || chart.title || 'Chart image');
  const captionHtml = chart.caption ? `<figcaption class="img-caption">${esc(chart.caption)}</figcaption>` : '';
  return `<figure class="visual-box img-figure">${titleHtml}<img class="chart-img" src="${esc(src)}" alt="${alt}" loading="lazy" />${captionHtml}</figure>`;
}

function renderChart(chart) {
  if (!chart || typeof chart !== 'object' || Array.isArray(chart)) return '';
  const type = String(chart.type ?? (chart.path || chart.url ? 'image' : chart.x_labels ? 'line' : 'bar')).trim().toLowerCase();
  if (type === 'bar' || type === 'grouped_bar') return renderBarChart(chart);
  if (type === 'line') return renderLineChart(chart);
  if (type === 'image') return renderImageChart(chart);
  throw Error(`Unsupported chart type "${type}"; expected bar, line, or image`);
}

function renderSection(sec) {
  if (!sec || typeof sec !== 'object' || Array.isArray(sec)) return {html: '', hasChart: false, hasTable: false};
  const parts = [];
  let hasChart = false;
  let hasTable = false;
  const label = esc(sec.label ?? sec.title ?? '');
  if (label) parts.push(`<div class="sec-label">${label}</div>`);
  const bodyText = sec.text ?? sec.body;
  if (bodyText) for (const line of paragraphs(String(bodyText))) {
    parts.push(`<div class="sec-text">${esc(line)}</div>`);
  }
  if (Array.isArray(sec.bullets) && sec.bullets.length > 0) {
    const items = sec.bullets
      .map(b => String(b ?? '').trim())
      .filter(Boolean)
      .map(b => `<li>${esc(b)}</li>`)
      .join('');
    if (items) parts.push(`<ul class="sec-list">${items}</ul>`);
  }
  if (sec.table) {
    const tblHtml = renderTable(sec.table);
    if (tblHtml) { parts.push(tblHtml); hasTable = true; }
  }
  if (sec.chart) {
    const chHtml = renderChart(sec.chart);
    if (chHtml) { parts.push(chHtml); hasChart = true; }
  }
  return {html: parts.length ? `<div class="sec">${parts.join('')}</div>` : '', hasChart, hasTable};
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
  const copy = briefCopy(card.tldr || card.summary || card.question);
  const tldr = copy.original_lines.length
    ? copy.original_lines.map(line => `<div class="source-line">${esc(line)}</div>`).join('')
    : esc(copy.tldr);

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

  const sectionResults = (Array.isArray(card.sections) ? card.sections : []).map(renderSection);
  const sectionsHtml = sectionResults.map(r => r.html).join('');
  let hasChart = sectionResults.some(r => r.hasChart);
  let hasTable = sectionResults.some(r => r.hasTable);

  const tablesHtml = (Array.isArray(card.tables) ? card.tables : []).map(tbl => {
    const h = renderTable(tbl);
    if (h) hasTable = true;
    return h;
  }).join('');

  const chartList = [
    ...(Array.isArray(card.charts) ? card.charts : []),
    ...(Array.isArray(card.images) ? card.images.map(img => (
      typeof img === 'string'
        ? (isAbsolute(img) ? {type: 'image', path: img} : {type: 'image', url: img})
        : {type: 'image', ...img}
    )) : [])
  ];
  const chartsHtml = chartList.map(ch => {
    const h = renderChart(ch);
    if (h) hasChart = true;
    return h;
  }).join('');

  const visualBadgeHtml = hasChart
    ? `<span class="visual-chip">${esc(t.hasChart)}</span>`
    : (hasTable ? `<span class="visual-chip">${esc(t.hasTable)}</span>` : '');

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
          <div class="head-right">
            ${visualBadgeHtml}
            <span class="expand-chip" data-expand-label="${slotRaw}">${esc(t.details)}</span>
          </div>
        </div>
        <div class="card-title">${title}</div>
        <div class="card-tldr">${tldr}</div>
      </div>
      <div class="card-details" data-details="${slotRaw}" hidden>
        ${sectionsHtml}
        ${chartsHtml}
        ${tablesHtml}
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
  .head-right { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
  .visual-chip { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: var(--accent-surface, rgba(99,102,241,0.14)); color: var(--accent, #4f46e5); white-space: nowrap; }
  .visual-box { padding: 12px 14px; border-radius: var(--radius, 8px); background: var(--background, rgba(127,127,127,0.04)); border: 1px solid var(--border, rgba(127,127,127,0.22)); display: flex; flex-direction: column; gap: 8px; }
  .chart-title { font-size: 12.5px; font-weight: 650; color: var(--foreground, #18181b); }
  .chart-legend { display: flex; flex-wrap: wrap; gap: 10px; font-size: 11.5px; color: var(--muted-foreground, #71717a); }
  .legend-item { display: inline-flex; align-items: center; gap: 5px; }
  .legend-dot { width: 9px; height: 9px; border-radius: 3px; display: inline-block; flex-shrink: 0; }
  .bar-list, .bar-groups { display: flex; flex-direction: column; gap: 8px; }
  .bar-row { display: grid; grid-template-columns: minmax(80px, 140px) 1fr auto; align-items: center; gap: 8px; }
  .bar-label { font-size: 12px; color: var(--foreground, #18181b); overflow-wrap: anywhere; }
  .bar-group { display: flex; flex-direction: column; gap: 4px; }
  .bar-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 600; }
  .bar-subrow { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 8px; }
  .bar-track { height: 11px; border-radius: 6px; background: var(--secondary, rgba(127,127,127,0.16)); overflow: hidden; min-width: 40px; }
  .bar-fill { height: 100%; border-radius: 6px; }
  .bar-val { font-size: 11.5px; font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--foreground, #18181b); display: inline-flex; align-items: center; gap: 5px; }
  .bar-delta { font-size: 11px; font-weight: 600; padding: 1px 6px; border-radius: 999px; background: var(--secondary, rgba(127,127,127,0.16)); color: var(--foreground, #18181b); font-family: var(--font-mono, monospace); }
  .svg-wrap { width: 100%; overflow-x: auto; }
  .line-svg { width: 100%; height: 205px; display: block; min-width: 320px; }
  .img-figure { margin: 0; }
  .chart-img { max-width: 100%; height: auto; border-radius: calc(var(--radius, 8px) - 2px); display: block; border: 1px solid var(--border, rgba(127,127,127,0.18)); }
  .img-caption { font-size: 11.5px; color: var(--muted-foreground, #71717a); }
  .table-wrap { width: 100%; overflow-x: auto; }
  .data-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
  .data-table th, .data-table td { padding: 6px 9px; text-align: left; border-bottom: 1px solid var(--border, rgba(127,127,127,0.2)); white-space: nowrap; }
  .data-table th { font-weight: 650; color: var(--muted-foreground, #71717a); background: var(--secondary, rgba(127,127,127,0.08)); }
  .data-table tr:last-child td { border-bottom: none; }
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
  .source-line { max-width: 72ch; white-space: pre-wrap; margin-block: 6px; }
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
    .bar-row { grid-template-columns: 1fr; gap: 4px; }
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

export function planBatchTopUp(inbox, {enabled = true, batchSize = DEFAULT_BATCH_SIZE, autoTopUp = true} = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw Error(`batchSize must be an integer between 1 and ${MAX_BATCH_SIZE}`);
  }
  const openDecisions = Array.isArray(inbox?.open_decisions) ? inbox.open_decisions : [];
  const pendingCompletions = Array.isArray(inbox?.pending_completions) ? inbox.pending_completions : [];

  const pending = [];
  const pendingByKey = new Map();
  for (const [queue, list] of [['open_decisions', openDecisions], ['pending_completions', pendingCompletions]]) {
    for (const item of list) {
      const key = typeof item?.event_key === 'string' ? item.event_key.trim() : '';
      if (!key || pendingByKey.has(key)) continue;
      const entry = {queue, event_key: key, item};
      pending.push(entry);
      pendingByKey.set(key, entry);
    }
  }

  const preserved_slots = [];
  const stale_slots = [];
  const usedSlots = new Set();
  const usedKeys = new Set();

  if (Array.isArray(inbox?.active_batch) && inbox.active_batch.length > 0) {
    for (const raw of inbox.active_batch) {
      const slot = String(raw?.slot ?? '').trim().toUpperCase();
      const key = typeof raw?.event_key === 'string' ? raw.event_key.trim() : '';
      if (!DEFAULT_SLOTS.includes(slot) || !key || usedSlots.has(slot) || usedKeys.has(key)) {
        stale_slots.push({slot: slot || null, event_key: key || null, reason: 'invalid_or_duplicate'});
        continue;
      }
      const match = pendingByKey.get(key);
      if (!match) {
        stale_slots.push({slot, event_key: key, reason: 'not_in_pending_queues'});
        continue;
      }
      usedSlots.add(slot);
      usedKeys.add(key);
      preserved_slots.push({
        slot,
        event_key: key,
        queue: match.queue,
        title: typeof match.item.title === 'string' ? match.item.title : null,
        owner_thread_id: typeof match.item.owner_thread_id === 'string' ? match.item.owner_thread_id : null
      });
    }
  } else if (inbox?.active_item) {
    const activeKey = typeof inbox.active_item === 'string'
      ? inbox.active_item.trim()
      : (typeof inbox.active_item?.event_key === 'string' ? inbox.active_item.event_key.trim() : '');
    if (activeKey) {
      const match = pendingByKey.get(activeKey);
      if (match) {
        usedSlots.add('A');
        usedKeys.add(activeKey);
        preserved_slots.push({
          slot: 'A',
          event_key: activeKey,
          queue: match.queue,
          title: typeof match.item.title === 'string' ? match.item.title : null,
          owner_thread_id: typeof match.item.owner_thread_id === 'string' ? match.item.owner_thread_id : null
        });
      } else {
        stale_slots.push({slot: 'A', event_key: activeKey, reason: 'not_in_pending_queues'});
      }
    }
  }

  const base = {
    batch_size: batchSize,
    auto_top_up: Boolean(autoTopUp),
    current_count: preserved_slots.length,
    total_pending: pending.length,
    preserved_slots,
    stale_slots
  };

  if (!enabled) {
    return {action: 'disabled', reason: 'hub_inbox_batch_cards_disabled', ...base, added_slots: [], next_batch_slots: preserved_slots};
  }

  if (preserved_slots.length >= batchSize) {
    return {
      action: 'queue_silently',
      reason: 'batch_full',
      ...base,
      added_slots: [],
      next_batch_slots: preserved_slots,
      silence_contract: buildSilenceContract()
    };
  }

  const candidates = pending.filter(p => !usedKeys.has(p.event_key));
  if (candidates.length === 0) {
    return {
      action: 'no_change',
      reason: preserved_slots.length === 0 ? 'queue_empty' : 'no_unpresented_items',
      ...base,
      added_slots: [],
      next_batch_slots: preserved_slots
    };
  }

  if (preserved_slots.length > 0 && !autoTopUp) {
    return {
      action: 'queue_silently',
      reason: 'auto_top_up_disabled',
      ...base,
      added_slots: [],
      next_batch_slots: preserved_slots,
      silence_contract: buildSilenceContract()
    };
  }

  const openCount = batchSize - preserved_slots.length;
  const freeSlots = DEFAULT_SLOTS.filter(s => !usedSlots.has(s));
  const added_slots = [];
  for (let i = 0; i < Math.min(openCount, candidates.length, freeSlots.length); i++) {
    const cand = candidates[i];
    added_slots.push({
      slot: freeSlots[i],
      event_key: cand.event_key,
      queue: cand.queue,
      title: typeof cand.item.title === 'string' ? cand.item.title : null,
      owner_thread_id: typeof cand.item.owner_thread_id === 'string' ? cand.item.owner_thread_id : null
    });
  }

  const next_batch_slots = [...preserved_slots, ...added_slots];
  return {
    action: 'top_up_and_rerender',
    reason: preserved_slots.length === 0 ? 'empty_batch_initial_render' : 'partial_batch_topped_up',
    ...base,
    next_count: next_batch_slots.length,
    added_slots,
    next_batch_slots
  };
}
