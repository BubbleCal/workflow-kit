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
