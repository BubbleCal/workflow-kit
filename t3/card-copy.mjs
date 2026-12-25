// Layout only. Never paraphrase a decision, split a metric from its unit,
// or use a truncated prefix as if it were a complete recommendation.
export function paragraphs(value) {
  if (typeof value !== 'string' || !value) return [];
  const result = [];
  let pending = '';
  for (const part of value.split(/(?<=[。！？；;，\n])|(?<=\.)(?=\s)|(?=[(（]\d{1,2}[)）]\s)/u)) {
    if (pending && (pending.endsWith('\n') || /^(?:[(（]\d{1,2}[)）])/.test(part) ||
        Array.from(pending + part).length > 120)) {
      result.push(pending);
      pending = '';
    }
    pending += part;
  }
  if (pending) result.push(pending);
  return result;
}

export function briefCopy(value) {
  const source = typeof value === 'string' ? value : '';
  if (Array.from(source.trim()).length <= 95 && !/[\r\n]/.test(source.trim())) {
    return {tldr: source, original_lines: []};
  }
  return {tldr: '', original_lines: paragraphs(source)};
}

// Older queued cards sometimes kept a draft only in web_card as {label,text}.
// The first frozen presentation needs the actual, unmodified draft as text.
// Never fill in a missing frozen draft from a subsequently edited live card.
export function overlayDraftMatches(item, frozen, aliases) {
  const body = value => typeof value === 'string' ? value : value?.text;
  const expected = aliases.map(k => body(item.web_card?.[k])).find(s => typeof s === 'string' && s.trim());
  if (!expected) return true;
  return aliases.map(k => frozen[k]).find(s => typeof s === 'string' && s.trim()) === expected;
}

// An ID is useful for lookup, but the reader must also be able to name the work.
// This catches structural placeholders. The Hub still checks the actual meaning.
function descriptive(value, limit) {
  if (typeof value !== 'string' || /[\r\n]/.test(value) || Array.from(value.trim()).length > limit) return false;
  const remainder = value.normalize('NFKC')
    .replace(/\b[A-Z][A-Z0-9]*-\d+\b|(?:[\w./-]+\s+)?#\d+|\b(?:PR|issue|task)\s*\d+\b/gi,'')
    .replace(/(?:已|仍|待)?(?:合入|合并|完成|发布|结束|修复|暂停|验证|通过|关闭|结案|更新|处理|阻塞|审核|检查|汇报|成功|失败|上线)|\b(?:merged|done|completed|closed|pending|blocked|updated|released|status|report)\b/gi,'')
    .replace(/[^\p{L}]/gu,'');
  return remainder.length >= 2;
}

export function reportContext(row) {
  const context = row?.report_context;
  if (!context || typeof context !== 'object' || Array.isArray(context) ||
      Object.keys(context).some(k=>k!=='subject' && k!=='background')) return null;
  const {subject,background} = context;
  if (!descriptive(subject,95) || !descriptive(background,120)) return null;
  const copy = [subject,background,row.tldr].filter(s=>typeof s==='string').map(s=>s.trim().toLowerCase());
  if (new Set(copy).size !== copy.length) return null;
  return {subject:subject.trim(),background:background.trim()};
}

export const DRAFT_ALIASES = Object.freeze(['draft', 'draft_reply', 'comment_draft', 'suggested_comment']);

export function hasReportDraft(row) {
  return DRAFT_ALIASES.some(k => row?.[k] != null || row?.web_card?.[k] != null);
}

export function validHistoryOnlyFlag(row) {
  return row?.history_only === undefined || typeof row.history_only === 'boolean';
}

export function validPreserveReadRevision(row) {
  return row?.preserve_read_revision === undefined ||
    (typeof row.preserve_read_revision === 'string' && /^[0-9a-f]{64}$/.test(row.preserve_read_revision));
}

export function validWithdrawalSource(row) {
  const text = value => typeof value === 'string' && value.trim().length > 0;
  return Boolean(row) && typeof row === 'object' && !Array.isArray(row) &&
    text(row.event_key) && row.web_report === false &&
    row.history_only !== true && validHistoryOnlyFlag(row) &&
    row.preserve_read_revision === undefined && !hasReportDraft(row);
}

// Shared by intake and snapshot ingestion. A bad publication can invalidate
// a whole report batch. Missing editorial context alone must never do that.
export function validReportSource(row, explicit) {
  const text = value => typeof value === 'string' && value.trim().length > 0;
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  if (!text(row.event_key) || row.kind !== 'completion' || row.requires_yang_action !== false ||
      !text(row.title) || (!text(row.tldr) && !text(row.summary)) || !Number.isFinite(Date.parse(row.received_at)) ||
      (row.options != null && (!Array.isArray(row.options) || row.options.length)) ||
      row.web_card?.options?.length || row.quiet || row.silent || row.web_report === false ||
      !validHistoryOnlyFlag(row) || !validPreserveReadRevision(row)) return false;
  return !explicit || (row.web_report === true && !hasReportDraft(row) &&
    Array.isArray(row.source_refs) && row.source_refs.length > 0 && row.source_refs.every(text));
}
