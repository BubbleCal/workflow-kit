// Layer 4: Lightweight behavioral trace regression evaluator for T3-native workflow instances.
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {lintStandup} from './standup-lint.mjs';
import {evaluateSweepCandidates} from './thread-sweep.mjs';

const GATE1_ROUND_RE = /(?:Gate\s*1\s*(?:=\s*(?:APPROVE|ESCALATE|EXEMPT)\s*\([^)]*?)?\br(\d+)\b|Gate\s*1\s+r(\d+)\b)/i;
const GATE2_ROUND_RE = /(?:Gate\s*2\s*(?:=\s*(?:APPROVE|ESCALATE)\s*\([^)]*?)?\br(\d+)\b|Gate\s*2\s+r(\d+)\b)/i;
const GATE_BOTH_ROUND_RE = /Gate\s*1\s*\/\s*2\s+r(\d+)\b/i;
const GATE_ANY_RE = /\bGate\s*[12](?:\s*\/\s*2|\s*\+\s*2)?\b/i;
const GATE_ESCALATE_RE = /\bGate\s*[12]\s*(?:=\s*)?ESCALATE\b/i;

const REJECTION_SIGNAL_RE = /(?:Gatekeeper\s*(?:reject|block|fail)|REQUEST_CHANGES|追问退回原\s*owner|退回原\s*owner|打回(?:重做|原\s*owner|修改)|bounced?\s+back\s+to\s+(?:the\s+)?(?:original\s+)?owner|bounced?\s+by\s+(?:hub|reviewer|user|gatekeeper)|human\s+reject(?:ed|ion)|reviewer\s+reject(?:ed|ion)|(?<!\b(?:no|zero|without|not)\s+)rework\s+required)/i;
const CHECK_FIRST_BREACH_RE = /(?:追问退回原\s*owner[^\n]{0,80}(?:线上|生产|影响|production|telemetry|infra)|未查清(?:真实)?(?:线上|生产)影响|未核查[^\n]{0,30}(?:生产|线上|telemetry|infra)|unverified\s+prod(?:uction)?|missing\s+prod_impact|missing\s+review_gate|bounced?\s+back[^\n]{0,60}(?:prod_impact|review_gate|check-?first|preflight)|缺\s*review_gate|preflight\s+fail)/i;

const VM_MENTION_RE = /\b(?:VM|VMs|ephemeral\s+VM|AB\/BA|V1\s+cells?)\b/i;
const VM_CLEANED_RE = /(?:VM(?:s)?\s*(?:&|and|\+)?\s*(?:disk|disks|local)?\s*cleaned|cleaned|all\s+cloud\s+resources\s+cleaned|已清理|已删除)/i;

const PUSHBACK_PATTERNS = {
  missing_absolute_or_dual_metrics: /(?:缺绝对值|绝对值|相对百分比|倍数|before\s*->\s*after|missing\s+absolute|dual[- ]?number|口径不清)/i,
  misleading_metric_or_fixture: /(?:口径误导|非默认|non[- ]?resident|legacy\s+v0|toy[- ]?scale|CPU\s*time|wall[- ]?clock|misleading|误导)/i,
  over_rigorous_or_redundant_ask: /(?:过度严谨|无意义|重复确认|重复追问|redundant|unnecessary\s+permission|already\s+authorized|本来可以自主|无需再问|不该问)/i,
  missing_context_or_pr_summary: /(?:这是啥|是啥|什么问题|裸\s*PR|missing\s+context|unresolved\s+pr\s+summary|白话|没说清|背景缺失)/i,
  handoff_or_settle_hygiene: /(?:误结项|settle|watch|待决|提醒|pagination|分页|pending\s+action|missed\s+watch|漏接)/i
};

function parseIso(ts) {
  if (typeof ts !== 'string' || !ts.trim()) return null;
  const raw = ts.trim().length === 10 ? `${ts.trim()}T00:00:00Z` : ts.trim();
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function loadJsonOptional(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function roundRate(num, den) {
  return den ? Math.round((num / den) * 10000) / 10000 : null;
}

function extractGateRecord(text, {timestampMs = null, explicitTier = null, source = '', rejectionText = null} = {}) {
  if (!GATE_ANY_RE.test(text)) return null;
  let g1 = null;
  let g2 = null;
  const both = text.match(GATE_BOTH_ROUND_RE);
  if (both) {
    g1 = Number(both[1]);
    g2 = Number(both[1]);
  }
  const m1 = text.match(GATE1_ROUND_RE);
  if (m1) g1 = Number(m1[1] ?? m1[2]);
  const m2 = text.match(GATE2_ROUND_RE);
  if (m2) g2 = Number(m2[1] ?? m2[2]);

  let tier = explicitTier;
  if (!tier) {
    if (/reviewer[^\n]{0,30}current|high[^\n]{0,20}default|default[^\n]{0,20}high/i.test(text)) {
      tier = 'current_cohort';
    } else if (/reviewer[^\n]{0,30}baseline|xhigh|priority/i.test(text)) {
      tier = 'baseline_cohort';
    }
  }

  return {
    source,
    timestamp_ms: timestampMs,
    tier,
    gate1_rounds: g1,
    gate2_rounds: g2,
    escalated: GATE_ESCALATE_RE.test(text),
    rejected: REJECTION_SIGNAL_RE.test(rejectionText ?? text)
  };
}

function summarizeCohort(records) {
  const g1Vals = records.map(r => r.gate1_rounds).filter(v => v !== null);
  const g2Vals = records.map(r => r.gate2_rounds).filter(v => v !== null);
  const escalations = records.filter(r => r.escalated).length;
  const rejections = records.filter(r => r.rejected).length;
  const count = records.length;
  const avg = arr => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null);
  return {
    sample_count: count,
    status: count >= 5 ? 'sufficient_samples' : 'collecting_baseline',
    gate1_rounds_observed: g1Vals.length,
    gate1_first_pass_rate: roundRate(g1Vals.filter(v => v === 1).length, g1Vals.length),
    avg_gate1_rounds: avg(g1Vals),
    gate2_rounds_observed: g2Vals.length,
    gate2_first_pass_rate: roundRate(g2Vals.filter(v => v === 1).length, g2Vals.length),
    avg_gate2_rounds: avg(g2Vals),
    escalation_count: escalations,
    escalation_rate: roundRate(escalations, count),
    gatekeeper_or_human_rejection_count: rejections,
    gatekeeper_or_human_rejection_rate: roundRate(rejections, count)
  };
}

function standupDateMs(filePath, fileName) {
  const m = fileName.match(/(\d{4}-\d{2}-\d{2})/);
  if (!m) return null;
  let fallback = parseIso(`${m[1]}T12:00:00Z`);
  try {
    const mtimeMs = statSync(filePath).mtimeMs;
    const utcDay = new Date(mtimeMs).toISOString().slice(0, 10);
    if (utcDay === m[1]) fallback = mtimeMs;
  } catch {
    // Keep filename date fallback.
  }
  return fallback;
}

function collectProviderHygiene(threadsPayload, {expectedProvider = null, legacyProvider = null, cutoverMs = null} = {}) {
  const rows = Array.isArray(threadsPayload)
    ? threadsPayload
    : threadsPayload && Array.isArray(threadsPayload.threads ?? threadsPayload.items)
      ? (threadsPayload.threads ?? threadsPayload.items)
      : [];

  if (!rows.length || (!expectedProvider && !legacyProvider)) {
    return {
      source: rows.length ? 'threads_json' : 'none',
      expected_provider: expectedProvider,
      legacy_provider: legacyProvider,
      checked: 0,
      compliant: 0,
      misuse_count: 0,
      compliance_rate: null,
      violations: []
    };
  }

  let checked = 0;
  let compliant = 0;
  const violations = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const provider = String(row.providerInstanceId ?? row.provider ?? '').trim();
    if (provider !== expectedProvider && provider !== legacyProvider) continue;
    const createdMs = parseIso(row.createdAt ?? row.created_at);
    if (cutoverMs !== null && (createdMs === null || createdMs < cutoverMs)) continue;
    checked += 1;
    if (provider === expectedProvider) {
      compliant += 1;
    } else {
      violations.push({
        thread_id: row.threadId ?? row.thread_id ?? row.id ?? null,
        title: row.title ?? '',
        provider,
        created_at: row.createdAt ?? row.created_at ?? null
      });
    }
  }

  return {
    source: 'threads_json',
    expected_provider: expectedProvider,
    legacy_provider: legacyProvider,
    checked,
    compliant,
    misuse_count: violations.length,
    compliance_rate: roundRate(compliant, checked),
    violations
  };
}

export function evaluateHarness({
  instanceRoot,
  reportsDir = null,
  inboxPath = null,
  trainPath = null,
  workflowConfigPath = null,
  standupDir = null,
  threadsPayload = null,
  since = null,
  reviewerCutover = null,
  expectedProvider = null,
  legacyProvider = null,
  providerCutover = null
} = {}) {
  if (!instanceRoot) throw new Error('instanceRoot is required for eval-harness');
  const repDir = reportsDir ?? join(instanceRoot, 'reports');
  const inbPath = inboxPath ?? join(instanceRoot, 'decision-inbox.json');
  const trnPath = trainPath ?? join(instanceRoot, 'services/release-train/train.json');
  const wfPath = workflowConfigPath ?? join(instanceRoot, 't3-workflow.json');
  const stDir = standupDir ?? instanceRoot;

  let sinceMs = null;
  if (since) {
    sinceMs = parseIso(since);
    if (sinceMs === null) throw new Error(`Invalid --since date/timestamp: ${since}`);
  }

  const inbox = loadJsonOptional(inbPath);
  const train = loadJsonOptional(trnPath);
  const workflowCfg = loadJsonOptional(wfPath);

  const cutoverIso =
    reviewerCutover ??
    workflowCfg?.model_policy?.gate_reviewers?.cutover_at ??
    workflowCfg?.model_policy?.gate_reviewers?.temporary_fast_override?.effective_until ??
    null;
  const reviewerCutoverMs = cutoverIso ? parseIso(cutoverIso) : null;

  const standupFiles = existsSync(stDir)
    ? readdirSync(stDir)
        .filter(name => /^standup-highlights-.*\.md$/.test(name))
        .sort()
        .map(name => {
          const path = join(stDir, name);
          return {name, path, dateMs: standupDateMs(path, name)};
        })
        .filter(({dateMs}) => sinceMs === null || (dateMs !== null && dateMs >= sinceMs))
    : [];

  const maintRoot = join(repDir, 'maintenance');
  const maintenanceDirs = existsSync(maintRoot)
    ? readdirSync(maintRoot)
        .map(name => ({name, path: join(maintRoot, name)}))
        .filter(({path}) => statSync(path).isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];

  // 1. Reviewer tier cohort metrics.
  const gateRecords = [];
  for (const sf of standupFiles) {
    const lines = readFileSync(sf.path, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const rec = extractGateRecord(line, {timestampMs: sf.dateMs, source: `${sf.name}:${idx + 1}`});
      if (rec) gateRecords.push(rec);
    });
  }
  if (inbox && typeof inbox === 'object') {
    for (const bucket of ['recent_forwarded', 'recent_settled', 'recent_completions', 'resolved_items']) {
      for (const item of inbox[bucket] ?? []) {
        if (!item || typeof item !== 'object') continue;
        const tsMs = parseIso(item.forwarded_at ?? item.settled_at ?? item.resolved_at ?? item.reported_at);
        if (sinceMs !== null && (tsMs === null || tsMs < sinceMs)) continue;
        const blob = ['review_gate', 'summary', 'user_reply', 'human_reply', 'reply', 'resolution', 'short_topic', 'note']
          .map(k => String(item[k] ?? ''))
          .join(' ');
        // Inspect rejection signals only on explicit reply/review/resolution fields (not technical summaries).
        const rejectionBlob = ['review_gate', 'user_reply', 'human_reply', 'reply', 'resolution']
          .map(k => String(item[k] ?? ''))
          .join(' ');
        const rec = extractGateRecord(blob, {
          timestampMs: tsMs,
          source: `inbox:${bucket}:${item.event_key ?? ''}`,
          rejectionText: rejectionBlob
        });
        if (rec) gateRecords.push(rec);
      }
    }
  }

  const cohorts = {baseline_cohort: [], current_cohort: []};
  for (const rec of gateRecords) {
    let tier = rec.tier;
    if (!tier) {
      if (reviewerCutoverMs !== null && rec.timestamp_ms !== null && rec.timestamp_ms >= reviewerCutoverMs) {
        tier = 'current_cohort';
      } else {
        tier = 'baseline_cohort';
      }
    }
    cohorts[tier].push(rec);
  }

  // 2. Guardrail compliance.
  const providerCutoverMs = providerCutover ? parseIso(providerCutover) : null;
  const effectiveProviderCutoverMs =
    sinceMs !== null && providerCutoverMs !== null
      ? Math.max(sinceMs, providerCutoverMs)
      : (sinceMs ?? providerCutoverMs);
  const providerHygiene = collectProviderHygiene(threadsPayload, {
    expectedProvider: expectedProvider ?? workflowCfg?.model_policy?.expected_provider ?? null,
    legacyProvider: legacyProvider ?? workflowCfg?.model_policy?.legacy_provider ?? null,
    cutoverMs: effectiveProviderCutoverMs
  });

  let standupPerfItems = 0;
  let standupBlockers = 0;
  let standupWarnings = 0;
  const standupPerFile = [];
  let vmMentions = 0;
  let vmCleaned = 0;
  for (const sf of standupFiles) {
    const raw = readFileSync(sf.path, 'utf8');
    const res = lintStandup(raw);
    standupPerfItems += res.perf_items_checked;
    standupBlockers += res.blocker_count;
    standupWarnings += res.warning_count;
    standupPerFile.push({
      file: sf.name,
      perf_items_checked: res.perf_items_checked,
      blockers: res.blocker_count,
      warnings: res.warning_count
    });
    for (const line of raw.split('\n')) {
      if (VM_MENTION_RE.test(line)) {
        vmMentions += 1;
        if (VM_CLEANED_RE.test(line)) vmCleaned += 1;
      }
    }
  }

  let auditedHandoffs = 0;
  let preflightBreaches = 0;
  if (inbox && typeof inbox === 'object') {
    for (const bucket of ['recent_forwarded', 'recent_settled', 'resolved_items']) {
      for (const item of inbox[bucket] ?? []) {
        if (!item || typeof item !== 'object') continue;
        const tsMs = parseIso(item.forwarded_at ?? item.settled_at ?? item.resolved_at ?? item.reported_at);
        if (sinceMs !== null && (tsMs === null || tsMs < sinceMs)) continue;
        auditedHandoffs += 1;
        const blob = ['user_reply', 'human_reply', 'reply', 'resolution', 'note', 'summary']
          .map(k => String(item[k] ?? ''))
          .join(' ');
        if (CHECK_FIRST_BREACH_RE.test(blob)) preflightBreaches += 1;
      }
    }
  }

  const regItems = Array.isArray(train?.registered_items) ? train.registered_items : [];
  const trainCompleted = regItems.filter(
    it => it && typeof it === 'object' && ['completed', 'adopted', 'done'].includes(String(it.status ?? '').toLowerCase())
  ).length;

  let sweepSummary = null;
  if (threadsPayload !== null && inbox && workflowCfg) {
    const sweep = evaluateSweepCandidates(threadsPayload, {inbox, workflowConfig: workflowCfg, train});
    sweepSummary = {
      total_inspected: sweep.total_inspected,
      settle_candidate_count: sweep.settle_candidate_count,
      manual_review_count: sweep.manual_review_count
    };
  }

  // 3. Communication & intervention trend (strictly honoring --since).
  const passes = [];
  const patternCounts = Object.fromEntries([...Object.keys(PUSHBACK_PATTERNS).map(k => [k, 0]), ['other_avoidable_or_mixed', 0]]);
  const seenCaseIds = new Set();

  for (const mdir of maintenanceDirs) {
    const cp = loadJsonOptional(join(mdir.path, 'checkpoint.json'));
    if (!cp || typeof cp !== 'object') continue;
    const anchorStr =
      cp.audit_anchor_utc ??
      cp.observed_at_utc ??
      cp.readback_as_of_utc ??
      cp.generated_at ??
      cp.updated_at_utc ??
      cp.completed_at_utc ??
      null;
    let anchorMs = parseIso(anchorStr);
    if (anchorMs === null) {
      const dm = mdir.name.match(/(\d{4}-\d{2}-\d{2})/);
      if (dm) anchorMs = parseIso(`${dm[1]}T00:00:00Z`);
    }
    if (sinceMs !== null && (anchorMs === null || anchorMs < sinceMs)) continue;

    const ic = loadJsonOptional(join(mdir.path, 'intervention-cases.json'));
    const hc =
      cp.human_cases && typeof cp.human_cases === 'object'
        ? cp.human_cases
        : ic?.counts && typeof ic.counts === 'object'
          ? ic.counts
          : null;

    if (hc) {
      const total = Number(hc.total ?? hc.total_human_turns ?? 0);
      const avoidable = Number(hc.avoidable ?? 0);
      const mixed = Number(hc.mixed ?? 0);
      const necessary = Number(
        hc.necessary_or_new ?? hc.necessary_or_new_request ?? hc.necessary_or_user_initiated ?? hc.necessary ?? 0
      );
      const insuff = Number(hc.insufficient_evidence ?? 0);
      passes.push({
        pass_id: cp.pass_id ?? mdir.name,
        timestamp: anchorStr ?? mdir.name,
        total_human: total,
        avoidable,
        mixed,
        necessary,
        insufficient_evidence: insuff,
        avoidable_rate: roundRate(avoidable, total),
        avoidable_or_mixed_rate: roundRate(avoidable + mixed, total)
      });
    }

    const caseRows = [];
    const nr = loadJsonOptional(join(mdir.path, 'native-receipts.json'));
    if (Array.isArray(nr?.intervention_cases)) caseRows.push(...nr.intervention_cases);
    if (Array.isArray(ic)) caseRows.push(...ic);
    else if (ic && typeof ic === 'object') {
      for (const key of ['cases', 'human_turns_audited']) {
        if (Array.isArray(ic[key])) caseRows.push(...ic[key]);
      }
    }

    for (const c of caseRows) {
      if (!c || typeof c !== 'object') continue;
      const cid = c.message_id ?? `${mdir.name}:${c.position ?? ''}`;
      if (seenCaseIds.has(cid)) continue;
      seenCaseIds.add(cid);
      const cls = String(c.classification ?? '').toLowerCase();
      if (cls !== 'avoidable' && cls !== 'mixed') continue;
      const text = ['assessment', 'reason', 'root_cause', 'summary', 'text'].map(k => String(c[k] ?? '')).join(' ');
      let matchedAny = false;
      for (const [name, rx] of Object.entries(PUSHBACK_PATTERNS)) {
        if (rx.test(text)) {
          patternCounts[name] += 1;
          matchedAny = true;
        }
      }
      if (!matchedAny) patternCounts.other_avoidable_or_mixed += 1;
    }
  }

  let inboxQualitativePushbacks = 0;
  if (inbox && typeof inbox === 'object') {
    for (const bucket of ['recent_forwarded', 'recent_settled']) {
      for (const item of inbox[bucket] ?? []) {
        if (!item || typeof item !== 'object') continue;
        const tsMs = parseIso(item.forwarded_at ?? item.settled_at ?? item.reported_at);
        if (sinceMs !== null && (tsMs === null || tsMs < sinceMs)) continue;
        const reply = String(item.user_reply ?? item.human_reply ?? item.reply ?? '');
        if (!reply || /^(?:auto-|1|2|3|ok)/i.test(reply)) continue;
        if (Object.values(PUSHBACK_PATTERNS).some(rx => rx.test(reply))) {
          inboxQualitativePushbacks += 1;
        }
      }
    }
  }

  const totalHuman = passes.reduce((a, p) => a + p.total_human, 0);
  const totalAvoidable = passes.reduce((a, p) => a + p.avoidable, 0);
  const totalMixed = passes.reduce((a, p) => a + p.mixed, 0);
  let latestDelta = null;
  if (passes.length >= 2) {
    const a = passes[passes.length - 1].avoidable_rate;
    const b = passes[passes.length - 2].avoidable_rate;
    if (a !== null && b !== null) latestDelta = Math.round((a - b) * 10000) / 10000;
  }

  return {
    evaluated_at_utc: new Date().toISOString(),
    since: since ?? null,
    inputs: {
      instance_root: instanceRoot,
      inbox_loaded: inbox !== null,
      train_loaded: train !== null,
      workflow_config_loaded: workflowCfg !== null,
      standup_files_count: standupFiles.length,
      maintenance_passes_count: maintenanceDirs.length,
      threads_snapshot_provided: threadsPayload !== null
    },
    reviewer_tiers: {
      cutover_utc: reviewerCutoverMs !== null ? new Date(reviewerCutoverMs).toISOString() : null,
      total_gate_records: gateRecords.length,
      cohorts: {
        baseline_cohort: summarizeCohort(cohorts.baseline_cohort),
        current_cohort: summarizeCohort(cohorts.current_cohort)
      }
    },
    guardrail_compliance: {
      provider_hygiene: providerHygiene,
      check_first_and_handoff_preflight: {
        audited_handoffs: auditedHandoffs,
        breach_count: preflightBreaches,
        compliance_rate: roundRate(auditedHandoffs - preflightBreaches, auditedHandoffs)
      },
      standup_dual_number_lint: {
        files_checked: standupFiles.length,
        perf_items_checked: standupPerfItems,
        blocker_count: standupBlockers,
        warning_count: standupWarnings,
        dual_number_compliance_rate: roundRate(Math.max(0, standupPerfItems - standupBlockers), standupPerfItems),
        per_file: standupPerFile
      },
      post_merge_cleanup: {
        release_train_registered: regItems.length,
        release_train_completed: trainCompleted,
        release_train_adoption_rate: roundRate(trainCompleted, regItems.length),
        standup_vm_mentions: vmMentions,
        standup_vm_cleanup_disclosed: vmCleaned,
        standup_vm_cleanup_rate: roundRate(vmCleaned, vmMentions),
        thread_pileup_sweep: sweepSummary
      }
    },
    communication_quality: {
      passes_evaluated: passes.length,
      aggregate: {
        total_human_interventions: totalHuman,
        total_avoidable: totalAvoidable,
        total_mixed: totalMixed,
        overall_avoidable_rate: roundRate(totalAvoidable, totalHuman),
        latest_avoidable_rate_delta: latestDelta
      },
      pushback_pattern_counts: patternCounts,
      inbox_qualitative_pushbacks: inboxQualitativePushbacks,
      recent_passes: passes.slice(-8)
    }
  };
}
