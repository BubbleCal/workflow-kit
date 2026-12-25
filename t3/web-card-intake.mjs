// The Hub is the only inbox writer. Validate a proposed inbox against the live
// one, returning a separate prepared candidate. Never edit the supplied objects.
import {hasReportDraft, reportContext, validHistoryOnlyFlag, validPreserveReadRevision,
  validReportSource, validWithdrawalSource} from './card-copy.mjs';
import {isDeepStrictEqual as equal} from 'node:util';
import {DRAFT_ALIASES, EFFECTIVE_DISPLAY_FIELDS, VERSION_FIELDS, classifyWebCard,
  normalizeRichOptions, webCardSourceId} from './web-decision-batch.mjs';

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.trim() !== '';
const length = s => Array.from(s.trim()).length;
const queues = ['open_decisions', 'pending_completions'];
const prose = new Set(['title', 'tldr', 'sections', 'tables', 'charts', 'options']);
const sourceKeys = [...VERSION_FIELDS, ...EFFECTIVE_DISPLAY_FIELDS, 'owner_thread_id', 'latest_revision_ids'];

function frozen(item, inbox) {
  return item.presented_at != null || item.presented_snapshot != null ||
    Object.keys(item).some(k => k.startsWith('presented_') && item[k] != null) ||
    [inbox.active_item, ...(inbox.active_batch || [])].some(r => (r?.event_key ?? r) === item.event_key);
}

function labels(options) {
  const normalized = normalizeRichOptions(options);
  return normalized.ok ? normalized.options : null;
}

export function checkCardCopy(card) {
  const issues = [];
  if (!text(card?.title)) issues.push('missing_title');
  if (!text(card?.tldr)) issues.push('missing_tldr');
  else if (length(card.tldr) > 95 || /[\r\n]/.test(card.tldr.trim())) issues.push('tldr_not_one_short_line');
  if (!Array.isArray(card?.sections) || !card.sections.length) issues.push('missing_sections');
  else for (const [i, section] of card.sections.entries()) {
    const body = section?.text ?? section?.body;
    const bullets = section?.bullets ?? [];
    if (!text(section?.label ?? section?.title) || !Array.isArray(bullets) ||
        (!text(body) && !bullets.length && !section?.table && !section?.chart)) {
      issues.push(`invalid_section:${i}`);
      continue;
    }
    if (text(body) && body.split(/\r?\n/).some(line => length(line) > 120)) issues.push(`long_paragraph:${i}`);
    if (bullets.some(b => !text(b) || length(b) > 90)) issues.push(`invalid_bullet:${i}`);
  }
  for (const option of labels(card?.options) || []) {
    if (length(option.label) > 95) issues.push(`long_option:${option.num}`);
  }
  return issues;
}

function checkOverlay(row, prior) {
  const web = row.web_card;
  if (!record(web)) return ['missing_web_card'];
  const issues = checkCardCopy({...web, options: web.options ?? row.options});
  const evidence = [row.summary, row.tldr, web.tldr].filter(text);
  const numeric = evidence.some(s => (s.match(/\d[\d,.]*\s*(?:ms|s|MiB|GiB|MB|GB|%)?\s*(?:→|->)\s*\d/g) || []).length >= 2 ||
    (s.match(/\d%/g) || []).length >= 3);
  const tables = web.tables ?? row.tables ?? [];
  const charts = web.charts ?? row.charts ?? [];
  const table = t => Array.isArray(t?.headers) && t.headers.length >= 2 &&
    Array.isArray(t.rows) && t.rows.length && t.rows.every(r => Array.isArray(r) && r.length === t.headers.length);
  const finite = value => (typeof value === 'number' || text(value)) && Number.isFinite(Number(value));
  const chart = c => {
    const bar = c?.type === 'bar' || c?.type === 'grouped_bar';
    if (!bar && c?.type !== 'line') return false;
    if (bar && Array.isArray(c.items) && c.items.length) return c.items.every(i => finite(i?.value));
    const axis = bar ? c.categories : c.x_labels;
    return Array.isArray(axis) && axis.length >= (bar ? 1 : 2) &&
      Array.isArray(c.series) && c.series.length && c.series.every(s =>
        Array.isArray(s?.values) && s.values.length === axis.length && s.values.every(finite));
  };
  const sections = Array.isArray(web.sections) ? web.sections : [];
  const inlineTables = sections.map(s => s?.table).filter(t => t != null);
  const inlineCharts = sections.map(s => s?.chart).filter(c => c != null);
  if (!Array.isArray(tables) || !tables.every(table) || !inlineTables.every(table) ||
      !Array.isArray(charts) || !charts.every(chart) || !inlineCharts.every(chart)) {
    issues.push('invalid_visual');
  } else if (numeric && !tables.length && !charts.length && !inlineTables.length && !inlineCharts.length) {
    issues.push('missing_comparison_visual');
  }
  const before = labels(row.options);
  const after = labels(web.options ?? row.options);
  // Translating the words is permitted. No change to order, choice numbers,
  // action, recommendation or other per-option routing metadata is permitted.
  const metadata = list => list?.map(({label, ...rest}) => rest);
  const noOptions = v => v == null || (Array.isArray(v) && v.length === 0);
  if (!noOptions(row.options) || !noOptions(web.options)) {
    if (!before || !after || !equal(metadata(before), metadata(after))) issues.push('option_binding_changed');
  }
  for (const k of sourceKeys) {
    if (prose.has(k) || DRAFT_ALIASES.includes(k)) continue;
    if (k in web && !equal(web[k], row[k])) issues.push(`source_override:${k}`);
  }
  for (const k of DRAFT_ALIASES) {
    if (!(k in web) || equal(web[k], row[k]) || (web[k] == null && row[k] == null)) continue;
    // A legacy draft may live only in the overlay. Never convert or drop it
    // as a side effect of a prose-only backfill.
    if (DRAFT_ALIASES.every(alias => row[alias] == null) && prior?.web_card?.[k] != null &&
        equal(web[k], prior.web_card[k])) continue;
    issues.push(`draft_override:${k}`);
  }
  if (prior) {
    for (const k of DRAFT_ALIASES) {
      if (prior.web_card?.[k] != null && prior[k] == null && row[k] == null &&
          !equal(prior.web_card[k], web[k])) issues.push(`legacy_draft_changed:${k}`);
    }
    const rawChanged = webCardSourceId(prior) !== webCardSourceId(row);
    const stale = prior.web_card_source != null && prior.web_card_source !== webCardSourceId(prior);
    if ((rawChanged || stale) && equal(web, prior.web_card)) issues.push('regenerate_web_card');
    // After untracked drift we cannot tell which field changed. Inherit
    // the current choices rather than re-stamping possibly obsolete labels.
    if ((stale || !equal(prior.options, row.options)) && !equal(before, after)) {
      issues.push('regenerate_options');
    }
  }
  return issues;
}

function rows(inbox) {
  if (!record(inbox) || !queues.every(q => Array.isArray(inbox[q])) ||
      !Array.isArray(inbox.active_batch ?? [])) throw Error('Invalid inbox queues');
  const map = new Map();
  for (const q of queues) for (const item of inbox[q]) {
    if (!text(item?.event_key) || map.has(item.event_key)) throw Error('Missing or duplicate inbox event key');
    map.set(item.event_key, item);
  }
  return map;
}

export function checkWebCards(live, proposed = null, {backfill = false} = {}) {
  const prior = rows(live);
  const candidate = structuredClone(proposed ?? live);
  const pending = rows(candidate);
  const blockers = [], warnings = [];
  if (backfill) {
    // Backfills can only add presentation metadata to unpresented rows.
    const original = structuredClone(candidate);
    for (const [key, item] of rows(original)) {
      const old = prior.get(key);
      if (!old || frozen(old, live)) continue;
      for (const field of ['web_card', 'web_card_source']) {
        if (field in old) item[field] = old[field];
        else delete item[field];
      }
    }
    if (!equal(original, live)) throw Error('Backfill must preserve all other inbox content, order and frozen records');
  }
  // Apply publication checks only to the Hub's explicit reports. A legacy
  // report must never prevent a decision elsewhere in the inbox from arriving.
  const reports = value => Array.isArray(value?.web_reports) ? value.web_reports : [];
  const reportBatchChanged = proposed !== null && !equal(candidate.web_reports,live.web_reports);
  const batchIssues = reportBatchChanged ? blockers : warnings;
  if (candidate.web_reports !== undefined && !Array.isArray(candidate.web_reports))
    batchIssues.push({event_key:'web_reports',issues:['invalid_report_list']});
  const priorReports = new Map(reports(live).map(r=>[r?.event_key,r]));
  const seenReports = new Set();
  for (const row of reports(candidate)) {
    if (!text(row?.event_key) || typeof row.web_report !== 'boolean' || seenReports.has(row.event_key) ||
        !validHistoryOnlyFlag(row) || !validPreserveReadRevision(row)) {
      batchIssues.push({event_key:row?.event_key ?? 'web_reports',issues:['invalid_or_duplicate_report']});
      continue;
    }
    seenReports.add(row.event_key);
    if (!row.web_report) {
      if (!validWithdrawalSource(row)) {
        batchIssues.push({event_key:row.event_key,issues:['invalid_or_duplicate_report']});
      }
      continue;
    }
    const old = priorReports.get(row.event_key);
    const issues = [];
    const archiveWarnings = [];
    const context = reportContext(row);
    if (!context) {
      if (row.history_only === true) archiveWarnings.push('report_needs_subject_and_background');
      else issues.push('report_needs_subject_and_background');
    } else {
      issues.push(...checkCardCopy({title:context.subject,tldr:row.tldr,
        sections:[{label:'Background',text:context.background}]}));
    }
    const valid = validReportSource(row,true);
    if (!valid) issues.push('invalid_report_source');
    if (hasReportDraft(row)) issues.push('report_must_be_read_only');
    if (archiveWarnings.length) warnings.push({event_key:row.event_key,issues:archiveWarnings});
    if (issues.length) {
      const target = valid && equal(old,row) ? warnings : batchIssues;
      target.push({event_key:row.event_key,issues});
    }
  }
  let prepared = 0, frozenCount = 0;
  for (const [key, row] of pending) {
    const old = prior.get(key);
    const wasFrozen = old && frozen(old, live);
    const isFrozen = frozen(row, candidate);
    const frozenEdit = wasFrozen && (!equal(old.presented_snapshot, row.presented_snapshot) ||
      !equal(classifyWebCard(old, {inbox: live}).effective_display, classifyWebCard(row, {inbox: candidate}).effective_display));
    const changed = proposed !== null && (!old || frozenEdit || (backfill && !wasFrozen) || !equal(old.web_card, row.web_card) ||
      !equal(old.web_card_source, row.web_card_source) || webCardSourceId(old) !== webCardSourceId(row) ||
      isFrozen !== wasFrozen);
    const issues = [];
    if (wasFrozen && changed) issues.push('frozen_card_changed');
    if (isFrozen) {
      frozenCount++;
      const resolved = classifyWebCard(row, {inbox: candidate});
      const display = resolved.effective_display;
      if (resolved.read_only_reason?.startsWith('conflicting_active_presentation:')) issues.push('conflicting_presentation');
      issues.push(...checkCardCopy(display));
      if (!wasFrozen && display) {
        const choices = labels(row.web_card?.options ?? row.options) ?? [];
        if (!equal(display.options, choices)) issues.push('frozen_options_changed');
        for (const field of ['audience', 'scope', 'menu', 'numbered_items', 'bundled_members',
          'routing_targets', 'action_deadline', 'impacted_threads']) {
          const original = row[field] ?? (field === 'impacted_threads' ? [] : null);
          if (!equal(display[field], original)) issues.push(`frozen_scope_changed:${field}`);
        }
        const draft = DRAFT_ALIASES.map(k => row.web_card?.[k] ?? row[k])
          .map(v => typeof v === 'string' ? v : v?.text).find(text);
        if ((display.primary_draft ?? null) !== (draft ?? null)) issues.push('frozen_draft_changed');
        if (row.web_card && (row.web_card.tldr !== display.tldr || row.web_card.title !== display.title)) {
          issues.push('frozen_brief_changed');
        }
      }
      if (!wasFrozen && !row.presented_snapshot && !row.presented_options &&
          !candidate.active_batch?.some(entry => entry?.event_key === key && (entry.presented_snapshot || entry.presented_options))) {
        issues.push('missing_first_presentation');
      }
    }
    if (!wasFrozen) {
      issues.push(...checkOverlay(row, old));
      if (changed && !issues.length) {
        row.web_card_source = webCardSourceId(row);
        prepared++;
      } else if (!changed && row.web_card_source !== webCardSourceId(row)) {
        issues.push('source_not_current');
      }
    }
    if (issues.length) {
      const report = {event_key: key, issues: [...new Set(issues)]};
      if (changed || (!proposed && !wasFrozen)) blockers.push(report);
      else warnings.push(report);
    }
  }
  return {report: {ok: !blockers.length, pending: pending.size, frozen: frozenCount, prepared, blockers, warnings}, candidate};
}
