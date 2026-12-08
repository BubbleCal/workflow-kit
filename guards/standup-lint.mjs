// Deterministic standup / report draft linter for dual-number (relative %/x + same-metric absolute before -> after)
// completeness and non-default / extreme (>10x) fixture caveats.

const PERF_CONTEXT_RE = /(?:\bp(?:50|90|95|99)\b|\blatency\b|\bEOF\b|\bQPS\b|\bthroughput\b|\bRSS\b|\bmemory\b|\bfaster\b|\bslower\b|\bspeedup\b|\bregressions?\b|\bscan\b|\bquery\b|\btake\b|\bms\b|\bMiB\b|\bGiB\b|\bMB\b|\bGB\b|\breq\/s\b|延迟|吞吐|内存|提速|加速|下降|回退)/i;

const STATIC_PCT_NOUN_SUFFIX_RE = /^\s*(?:selectivity|recall|precision|coverage|hit\s*rate|cache\s*hit|nulls?|rows?|percentile|filter|match|utilization|load|capacity)\b/i;

// Relative percentage CHANGE (signed +/-% or coupled with an explicit change verb/adjective; excludes static params like "grouped by 95% selectivity").
const SIGNED_PCT_RE = /[+-]\d+(?:,\d{3})*(?:\.\d+)?\s*%/g;
const CHANGE_VERB_BEFORE_PCT_RE = /(?:\b(?:drop(?:ped)?|fell|rose|grew|shrank|jumped|spiked|slashed|cut|cuts|reduc(?:ed|es|ing)|improv(?:ed|es|ing)|increas(?:ed|es|ing)|decreas(?:ed|es|ing)|sav(?:ed|es|ing)|gain(?:ed|s)?|down|up)(?:\s+by)?\s+|(?:下降|降低|减少|提升|加速|提速|缩短|快了?|慢了?|节省)\s*)(\d+(?:,\d{3})*(?:\.\d+)?)\s*%/gi;
const CHANGE_ADJ_AFTER_PCT_RE = /\b(\d+(?:,\d{3})*(?:\.\d+)?)\s*%\s*(?:faster|slower|lower|higher|less|more|better|worse|reduction|speedup|improvement|gain|drop)\b/gi;
const RELATIVE_MULT_RE = /(?<!\w)(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:×|[xX](?!\w))/g;

const METRIC_FAMILIES = {
  time: '(?:ns|us|µs|μs|ms|s)',
  memory_size: '(?:KiB|MiB|GiB|KB|MB|GB|B/row)',
  throughput: '(?:QPS|req/s|ops/s|rows/s|MB/s|GB/s)'
};
const HARDWARE_SPEC_SUFFIX_RE = /^\s*(?:VM|VMs|RAM|host|disk|EBS|gp3|instance|box|memory\s+VM)\b/i;
const HARDWARE_SPEC_PREFIX_RE = /\b(?:VM|VMs|RAM|host|disk|EBS|gp3|instance|box|machine|node)\s+(?:(?:upgraded|resized|scaled|with|on)\s+)*(?:from\s+\d+(?:\.\d+)?\s*(?:KiB|MiB|GiB|KB|MB|GB)\s+to\s+|from\s+)?$/i;

const FAMILY_ARROW_RES = Object.fromEntries(
  Object.entries(METRIC_FAMILIES).map(([family, pattern]) => [
    family,
    new RegExp(
      `\\b\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*(?:${pattern})?\\s*(?:->|→|=>)\\s*\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*${pattern}\\b` +
      `|\\b\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*${pattern}\\s*(?:->|→|=>)\\s*\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*(?:${pattern})?\\b` +
      `|\\bfrom\\s+\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*${pattern}\\s+to\\s+\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*${pattern}\\b`,
      'gi'
    )
  ])
);

const FAMILY_VALUE_RES = Object.fromEntries(
  Object.entries(METRIC_FAMILIES).map(([family, pattern]) => [
    family,
    new RegExp(`\\b\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*${pattern}\\b`, 'gi')
  ])
);

const FAMILY_CLUE_RES = {
  time: /(?:\blatency\b|\bEOF\b|\bp(?:50|90|95|99)\b|\btake\b|\bscan\b|延迟|耗时)/i,
  memory_size: /(?:\bRSS\b|\bmemory\b|\bheap\b|\bmanifest\b|内存)/i,
  throughput: /(?:\bQPS\b|\bthroughput\b|\breq\/s\b|\bops\/s\b|\brows\/s\b|吞吐)/i
};

const DEGENERATE_FIXTURE_RE = /(\bnon[- ]?resident\b|\blegacy\s+v0\b|\btoy[- ]?scale\b|\b(?:10k|50k|100k)\s*(?:rows|vecs|vectors)\b|\bsynthetic\s+(?:only|micro|fixture|dataset)\b|\bcache[- ]?disabled\s+legacy\b|\bempty\s+table\b)/i;
const DEGENERATE_CAVEAT_RE = /(?:非默认|仅针对|特定场景|基线对照|对比基线|non-default|baseline\s+comparison|caveat|both\s+v0\s+and\s+v1|degenerate|regression|slower)/i;
const EXTREME_SCOPE_QUALIFIER_RE = /(?:empty\s+prefilter|zero[- ]?hit|0[- ]?row|f16|deep[- ]?page|high[- ]?tie|post[- ]?compaction|cold\s+vs\s+warm|warm\s+p\d+|slower|regression|degenerate|worst[- ]?case|edge[- ]?case|narrow|scoped|仅在|特定场景|空预过滤|深翻页|冷热对比)/i;
const CPU_TIME_RE = /(?:CPU\s*(?:time|ms|时间)|进程\s*CPU)/i;
const CPU_QUALIFIED_RE = /(?:非端到端|not\s+wall-?clock|wall-?clock|EOF)/i;
const NEUTRAL_CONTROL_RE = /\b(?:control|unchanged|flat|parity|baseline\s+check)\b|对照|持平/i;
const REGRESSION_ONLY_RE = /\b(?:slower|regressions?|blockers?)\b|回退|变慢/i;

function matchNonStaticPct(text, rx) {
  rx.lastIndex = 0;
  let match;
  while ((match = rx.exec(text)) !== null) {
    const tail = text.slice(match.index + match[0].length, match.index + match[0].length + 28);
    if (!STATIC_PCT_NOUN_SUFFIX_RE.test(tail)) return true;
  }
  return false;
}

function hasRelativeChange(text) {
  RELATIVE_MULT_RE.lastIndex = 0;
  return (
    matchNonStaticPct(text, SIGNED_PCT_RE) ||
    matchNonStaticPct(text, CHANGE_VERB_BEFORE_PCT_RE) ||
    matchNonStaticPct(text, CHANGE_ADJ_AFTER_PCT_RE) ||
    RELATIVE_MULT_RE.test(text)
  );
}

const HARDWARE_SPEC_CLAUSE_RE = /\b(?:on\s+(?:a|an|the)\s+)?(?:VM|VMs|host|disk|EBS|gp3|instance|box|machine|node)\s+(?:with\s+)?(?:(?:memory|RAM|disk|storage)\s+)?(?:upgraded|resized|scaled)\s+from\s+\d+(?:\.\d+)?\s*(?:KiB|MiB|GiB|KB|MB|GB)\s+to\s+\d+(?:\.\d+)?\s*(?:KiB|MiB|GiB|KB|MB|GB)\b|\b\d+(?:\.\d+)?\s*(?:KiB|MiB|GiB|KB|MB|GB)\s+(?:VM|VMs|RAM|host|disk|EBS|gp3|instance|box|memory\s+VM)\b/gi;

function stripHardwareSpecs(line) {
  return line.replace(HARDWARE_SPEC_CLAUSE_RE, ' ');
}

function isHardwareSpecMatch(line, family, matchIndex, matchEnd) {
  if (family !== 'memory_size') return false;
  const tail = line.slice(matchEnd, matchEnd + 24);
  const head = line.slice(Math.max(0, matchIndex - 32), matchIndex);
  return HARDWARE_SPEC_SUFFIX_RE.test(tail) || HARDWARE_SPEC_PREFIX_RE.test(head);
}

function arrowFamilies(line) {
  const cleaned = stripHardwareSpecs(line);
  const found = new Set();
  for (const [family, rx] of Object.entries(FAMILY_ARROW_RES)) {
    rx.lastIndex = 0;
    let match;
    while ((match = rx.exec(cleaned)) !== null) {
      if (isHardwareSpecMatch(cleaned, family, match.index, match.index + match[0].length)) continue;
      found.add(family);
      break;
    }
  }
  return found;
}

function valuePairFamilies(line) {
  const cleaned = stripHardwareSpecs(line);
  const found = arrowFamilies(cleaned);
  for (const [family, rx] of Object.entries(FAMILY_VALUE_RES)) {
    if (found.has(family)) continue;
    rx.lastIndex = 0;
    let validMatches = 0;
    let match;
    while ((match = rx.exec(cleaned)) !== null) {
      if (isHardwareSpecMatch(cleaned, family, match.index, match.index + match[0].length)) continue;
      validMatches += 1;
    }
    if (validMatches >= 2) found.add(family);
  }
  return found;
}

function inferredClaimFamilies(line) {
  const cleaned = stripHardwareSpecs(line);
  const families = new Set();
  for (const [family, rx] of Object.entries(FAMILY_CLUE_RES)) {
    if (rx.test(cleaned)) families.add(family);
  }
  return families;
}

function hasMatchingAbsolutePair(line) {
  const absFamilies = valuePairFamilies(line);
  if (absFamilies.size === 0) return false;
  const claimFamilies = inferredClaimFamilies(line);
  if (claimFamilies.size === 0) return true;
  for (const f of claimFamilies) {
    if (absFamilies.has(f)) return true;
  }
  return false;
}

function hasClaimSignal(text) {
  return hasRelativeChange(text) || arrowFamilies(text).size > 0;
}

function maxMultiplier(text) {
  RELATIVE_MULT_RE.lastIndex = 0;
  let best = 0;
  let match;
  while ((match = RELATIVE_MULT_RE.exec(text)) !== null) {
    const val = Number(match[1].replaceAll(',', ''));
    if (Number.isFinite(val) && val > best) best = val;
  }
  return best;
}

function splitTopLevelClauses(line) {
  const parts = [];
  let buf = '';
  let depth = 0;
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (ch === '(' || ch === '[' || ch === '（') {
      depth += 1;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '）') {
      depth = Math.max(0, depth - 1);
      buf += ch;
      i += 1;
      continue;
    }
    if (depth === 0) {
      if (ch === ';' || ch === '；') {
        if (buf.trim()) parts.push(buf.trim());
        buf = '';
        i += 1;
        continue;
      }
      if (ch === '.' && i + 1 < n && line[i + 1] === ' ' && (i === 0 || !/\d/.test(line[i - 1]))) {
        if (buf.trim()) parts.push(buf.trim());
        buf = '';
        i += 2;
        continue;
      }
      if (ch === ',') {
        const rest = line.slice(i + 1);
        const conj = rest.match(/^\s+(?:and|alongside|while|but)\s+/i);
        if (conj) {
          if (buf.trim()) parts.push(buf.trim());
          buf = '';
          i += 1 + conj[0].length;
          continue;
        }
        // Only split on bare top-level comma when the left side has a claim signal AND the right side
        // starts an independent claim (NOT an inline absolute continuation like ", from 12 ms to 6 ms").
        const trimmedRest = rest.trimStart();
        const isInlineAbsContinuation = /^(?:from\s+\d|\d+(?:,\d{3})*(?:\.\d+)?\s*(?:ns|us|ms|s|KiB|MiB|GiB|KB|MB|GB|QPS|req\/s)?\s*(?:->|→|=>))/i.test(trimmedRest);
        if (hasClaimSignal(buf) && !isInlineAbsContinuation && (hasRelativeChange(trimmedRest) || PERF_CONTEXT_RE.test(trimmedRest))) {
          if (buf.trim()) parts.push(buf.trim());
          buf = '';
          i += 1;
          continue;
        }
      }
      if (/\s/.test(ch)) {
        const conjBare = line.slice(i).match(/^\s+(?:and|alongside|while|but)\s+/i);
        if (conjBare) {
          const rightRest = line.slice(i + conjBare[0].length);
          if (hasClaimSignal(buf) && hasClaimSignal(rightRest)) {
            if (buf.trim()) parts.push(buf.trim());
            buf = '';
            i += conjBare[0].length;
            continue;
          }
        }
      }
    }
    buf += ch;
    i += 1;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts.length ? parts : [line];
}

function splitClaims(text) {
  const claims = [];
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const stripped = lines[idx].trim();
    if (!stripped || stripped.startsWith('#') || stripped.startsWith('```') || stripped.startsWith('---')) continue;
    for (const clause of splitTopLevelClauses(stripped)) {
      claims.push({line: idx + 1, text: clause});
    }
  }
  return claims;
}

export function lintStandup(text, {strict = false} = {}) {
  const blockers = [];
  const warnings = [];
  let perfItemsChecked = 0;

  for (const {line: lineNo, text: line} of splitClaims(text)) {
    if (!PERF_CONTEXT_RE.test(line)) continue;

    const hasRel = hasRelativeChange(line);
    const hasArrow = arrowFamilies(line).size > 0;
    const hasAbsPair = hasMatchingAbsolutePair(line);

    if (!hasRel && !hasArrow) continue;

    perfItemsChecked += 1;
    const snippet = line.length > 140 ? `${line.slice(0, 140)}...` : line;

    if (hasRel && !hasAbsPair) {
      blockers.push({
        code: 'missing_absolute_before_after',
        line: lineNo,
        snippet,
        detail: 'Performance claim reports relative %/x change without same-metric absolute before -> after numbers.'
      });
    }

    if (hasArrow && !hasRel && !NEUTRAL_CONTROL_RE.test(line)) {
      blockers.push({
        code: 'missing_relative_percent_or_multiplier',
        line: lineNo,
        snippet,
        detail: 'Performance comparison gives absolute before -> after values without relative % or x change.'
      });
    }

    if (CPU_TIME_RE.test(line) && !CPU_QUALIFIED_RE.test(line)) {
      blockers.push({
        code: 'unqualified_cpu_time_without_wall_clock_note',
        line: lineNo,
        snippet,
        detail: 'CPU time mentioned without explicit non-wall-clock / EOF latency qualification.'
      });
    }

    const fixtureMatch = line.match(DEGENERATE_FIXTURE_RE);
    if (fixtureMatch && !DEGENERATE_CAVEAT_RE.test(line)) {
      warnings.push({
        code: 'non_default_or_degenerate_fixture',
        line: lineNo,
        matched: fixtureMatch[1],
        snippet,
        detail: `Suspicious non-default or degenerate fixture (${fixtureMatch[1]}) without explicit scoping caveat.`
      });
    }

    const mult = maxMultiplier(line);
    if (mult > 10 && !REGRESSION_ONLY_RE.test(line) && !EXTREME_SCOPE_QUALIFIER_RE.test(line)) {
      warnings.push({
        code: 'extreme_multiplier_without_scope_caveat',
        line: lineNo,
        multiplier: mult,
        snippet,
        detail: `Headline speedup ${mult}x exceeds 10x without an explicit narrow-scope or workload qualifier.`
      });
    }
  }

  const ok = blockers.length === 0 && (!strict || warnings.length === 0);
  return {
    ok,
    strict: Boolean(strict),
    perf_items_checked: perfItemsChecked,
    blocker_count: blockers.length,
    warning_count: warnings.length,
    blockers,
    warnings
  };
}
