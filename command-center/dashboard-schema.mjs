const ALLOWED_URL_SCHEMES = new Set(['http:', 'https:', 't3-thread:']);
const ALLOWED_TONES = new Set(['accent', 'success', 'warning', 'danger', 'destructive', 'info', 'neutral']);
const ALLOWED_BLOCK_TYPES = new Set(['kpi_strip', 'kanban', 'grouped_table', 'chart_panel']);

export const MAX_DASHBOARD_BYTES = 1024 * 1024; // 1 MiB
export const MAX_TABLE_ROWS = 500;
export const MAX_KANBAN_ITEMS_PER_COL = 80;

const record = v => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function sanitizeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    return ALLOWED_URL_SCHEMES.has(u.protocol.toLowerCase()) ? trimmed : null;
  } catch {
    return null;
  }
}

export function sanitizeTone(raw) {
  const t = str(raw, 32).toLowerCase();
  if (t === 'destructive') return 'danger';
  return ALLOWED_TONES.has(t) ? t : 'neutral';
}

function sanitizeLinks(links) {
  if (!Array.isArray(links)) return [];
  const out = [];
  for (const item of links.slice(0, 12)) {
    if (typeof item === 'string') {
      const url = sanitizeUrl(item);
      if (url) out.push({label: url.slice(0, 80), url});
    } else if (record(item)) {
      const url = sanitizeUrl(item.url ?? item.href);
      if (url) out.push({label: str(item.label ?? item.title ?? url, 100) || url.slice(0, 80), url});
    }
  }
  return out;
}

function sanitizeChart(chart) {
  if (!record(chart)) return null;
  const type = str(chart.type, 16).toLowerCase();
  if (type !== 'bar' && type !== 'line') return null;
  const title = str(chart.title, 160);
  const unit = str(chart.unit, 24);
  if (type === 'bar' && Array.isArray(chart.items)) {
    const items = chart.items.slice(0, 30).filter(record).map(it => ({
      label: str(it.label, 80),
      value: Number.isFinite(Number(it.value)) ? Number(it.value) : 0,
      note: str(it.note, 60)
    }));
    return {type: 'bar', title, unit, items};
  }
  if (type === 'bar' && Array.isArray(chart.categories) && Array.isArray(chart.series)) {
    const categories = chart.categories.slice(0, 20).map(c => str(String(c ?? ''), 60));
    const series = chart.series.slice(0, 6).filter(record).map(s => ({
      name: str(s.name, 60),
      values: (Array.isArray(s.values) ? s.values : []).slice(0, categories.length).map(n => (Number.isFinite(Number(n)) ? Number(n) : 0))
    }));
    const deltas = Array.isArray(chart.deltas) ? chart.deltas.slice(0, categories.length).map(d => str(String(d ?? ''), 40)) : [];
    return {type: 'bar', title, unit, categories, series, deltas};
  }
  if (type === 'line' && Array.isArray(chart.x_labels) && Array.isArray(chart.series)) {
    const x_labels = chart.x_labels.slice(0, 30).map(x => str(String(x ?? ''), 40));
    const series = chart.series.slice(0, 6).filter(record).map(s => ({
      name: str(s.name, 60),
      values: (Array.isArray(s.values) ? s.values : []).slice(0, x_labels.length).map(n => (Number.isFinite(Number(n)) ? Number(n) : 0))
    }));
    return {type: 'line', title, unit, x_labels, series};
  }
  return null;
}

function sanitizeTags(rawTags) {
  if (!record(rawTags)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawTags).slice(0, 10)) {
    const key = str(k, 40);
    if (!key) continue;
    if (Array.isArray(v)) {
      out[key] = v.slice(0, 20).map(x => str(String(x ?? ''), 80)).filter(Boolean);
    } else {
      out[key] = str(String(v ?? ''), 80);
    }
  }
  return out;
}

function sanitizeFilters(rawFilters, {maxFilters = 6, maxValues = 80} = {}) {
  return (Array.isArray(rawFilters) ? rawFilters : []).slice(0, maxFilters).filter(record).map(f => {
    const mode = str(f.mode, 16).toLowerCase() === 'select' ? 'select' : 'pills';
    const values = Array.isArray(f.values)
      ? f.values.slice(0, mode === 'select' ? maxValues : 24).map(v => str(String(v ?? ''), 80)).filter(Boolean)
      : [];
    const includeAll = f.include_all !== false;
    const defRaw = str(f.default ?? 'all', 80);
    const defVal = (defRaw === 'all' && includeAll) || values.includes(defRaw)
      ? defRaw
      : (includeAll ? 'all' : (values[0] ?? 'all'));
    return {
      key: str(f.key, 40),
      label: str(f.label, 60),
      mode,
      include_all: includeAll,
      default: defVal,
      values
    };
  }).filter(f => f.key);
}

function sanitizeBlock(block) {
  if (!record(block)) return null;
  const type = str(block.type, 32);
  if (!ALLOWED_BLOCK_TYPES.has(type)) return null;

  if (type === 'kpi_strip') {
    const items = (Array.isArray(block.items) ? block.items : []).slice(0, 8).filter(record).map(it => ({
      label: str(it.label, 80),
      value: str(String(it.value ?? ''), 60),
      sub: str(it.sub, 120),
      tone: sanitizeTone(it.tone)
    }));
    return {type, title: str(block.title, 120), items};
  }

  if (type === 'kanban') {
    const filters = sanitizeFilters(block.filters, {maxFilters: 4, maxValues: 40});
    const columns = (Array.isArray(block.columns) ? block.columns : []).slice(0, 8).filter(record).map(col => ({
      id: str(col.id, 60) || 'col',
      title: str(col.title, 80) || 'Column',
      tone: sanitizeTone(col.tone),
      items: (Array.isArray(col.items) ? col.items : []).slice(0, MAX_KANBAN_ITEMS_PER_COL).filter(record).map(it => ({
        id: str(it.id, 120),
        title: str(it.title, 200),
        subtitle: str(it.subtitle, 280),
        badge: str(it.badge, 60),
        tone: sanitizeTone(it.tone),
        meta: str(it.meta, 160),
        tags: sanitizeTags(it.tags),
        metrics: Array.isArray(it.metrics)
          ? it.metrics.slice(0, 6).filter(record).map(m => ({label: str(m.label, 40), value: str(String(m.value ?? ''), 60)}))
          : [],
        details: str(it.details, 4000),
        links: sanitizeLinks(it.links)
      }))
    }));
    return {type, title: str(block.title, 120), filters, columns};
  }

  if (type === 'grouped_table') {
    const columns = (Array.isArray(block.columns) ? block.columns : []).slice(0, 12).filter(record).map(c => ({
      key: str(c.key, 48),
      label: str(c.label, 60)
    })).filter(c => c.key);
    const colKeys = new Set(columns.map(c => c.key));
    const groupBy = str(block.group_by, 48);
    const filters = sanitizeFilters(block.filters, {maxFilters: 6, maxValues: 80});
    const groupByOptions = (Array.isArray(block.group_by_options) ? block.group_by_options : [])
      .slice(0, 6)
      .filter(record)
      .map(g => ({key: str(g.key, 48), label: str(g.label, 48)}))
      .filter(g => g.key && g.label);
    const rows = (Array.isArray(block.rows) ? block.rows : []).slice(0, MAX_TABLE_ROWS).filter(record).map(r => {
      // Idempotent across both flat generator rows and already-sanitized `{cells}` rows!
      const srcCells = record(r.cells) ? r.cells : r;
      const cells = {};
      for (const k of colKeys) {
        cells[k] = str(String(srcCells[k] ?? r[k] ?? ''), 240);
      }
      return {
        id: str(r.id, 120),
        group: str(String(r.group ?? (groupBy ? (r[groupBy] ?? srcCells[groupBy] ?? '其他') : '')), 80),
        tone: sanitizeTone(r.tone),
        badge: str(r.badge, 60),
        tags: sanitizeTags(r.tags),
        cells,
        title: str(r.title ?? srcCells[columns[0]?.key] ?? r[columns[0]?.key] ?? '', 200),
        details: str(r.details, 4000),
        links: sanitizeLinks(r.links)
      };
    });
    return {
      type,
      title: str(block.title, 120),
      group_by: groupBy || null,
      group_by_options: groupByOptions,
      filters,
      searchable: block.searchable !== false,
      columns,
      rows
    };
  }

  if (type === 'chart_panel') {
    const chart = sanitizeChart(block.chart);
    if (!chart) return null;
    return {type, title: str(block.title, 120), chart};
  }

  return null;
}

export function validateAndSanitizeDashboard(raw) {
  if (!record(raw)) return {ok: false, reason: 'dashboard must be a JSON object', dashboard: null};
  const serialized = JSON.stringify(raw);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_DASHBOARD_BYTES) {
    return {ok: false, reason: 'dashboard exceeds 1 MiB limit', dashboard: null};
  }
  if (raw.schema_version !== 1) {
    return {ok: false, reason: 'unsupported dashboard schema_version', dashboard: null};
  }
  const views = (Array.isArray(raw.views) ? raw.views : []).slice(0, 8).filter(record).map((v, idx) => ({
    id: str(v.id, 60) || `view-${idx + 1}`,
    title: str(v.title, 80) || `View ${idx + 1}`,
    blocks: (Array.isArray(v.blocks) ? v.blocks : []).slice(0, 12).map(sanitizeBlock).filter(Boolean)
  }));
  const dashboard = {
    schema_version: 1,
    project_id: str(raw.project_id, 120),
    project_name: str(raw.project_name, 100),
    updated_at: str(raw.updated_at, 64) || null,
    summary: str(raw.summary, 300),
    views
  };
  if (Buffer.byteLength(JSON.stringify(dashboard), 'utf8') > MAX_DASHBOARD_BYTES) {
    return {ok: false, reason: 'sanitized dashboard exceeds 1 MiB limit', dashboard: null};
  }
  return {
    ok: true,
    reason: null,
    dashboard
  };
}
