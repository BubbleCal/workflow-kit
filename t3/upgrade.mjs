// Cross-project workflow upgrade planner & decision recorder (Maintenance -> Unified Hub -> Maintenance loop).
// Supports default automatic read-only upstream checks (reading target-commit manifest via git show when available),
// notify-first Hub handoffs (no silent local mutations before approval), native human-authority proof & choice binding,
// approval-time applicability snapshots, pure no-op idempotent replays, and locked atomic state writes.
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {domainProfile, roleBindings} from './domain-profile.mjs';
import {commitMatches, normalizeCommitSha, verifyWebBatchEnvelope} from './web-decision-batch.mjs';
import {preflightHandoff} from '../guards/handoff-preflight.mjs';

const KIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_MIGRATIONS_PATH = join(KIT_ROOT, 'UPGRADE_MIGRATIONS.json');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readJsonObject(path, label) {
  if (!existsSync(path)) throw new Error(`Missing required ${label} file: ${path}`);
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!isPlainObject(data)) throw new Error(`Invalid ${label} JSON in ${path}: expected a JSON object`);
  return data;
}

function validateMigrationsManifest(manifest) {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.migrations)) {
    throw new Error('UPGRADE_MIGRATIONS.json must be a JSON object containing a migrations array');
  }
  const seen = new Set();
  for (const m of manifest.migrations) {
    if (!isPlainObject(m) || typeof m.id !== 'string' || !m.id.trim()) {
      throw new Error('Each migration requires a non-empty string id');
    }
    if (seen.has(m.id)) throw new Error(`Duplicate migration id: ${m.id}`);
    seen.add(m.id);
    if (!['auto_apply', 'decision_required'].includes(m.mode)) {
      throw new Error(`Migration ${m.id} mode must be "auto_apply" or "decision_required"`);
    }
    if (typeof m.title !== 'string' || !m.title.trim() || typeof m.summary !== 'string' || !m.summary.trim()) {
      throw new Error(`Migration ${m.id} requires non-empty title and summary`);
    }
    if (m.mode === 'decision_required') {
      if (!Array.isArray(m.options) || m.options.length < 2) {
        throw new Error(`decision_required migration ${m.id} must define at least 2 options`);
      }
      for (const opt of m.options) {
        if (!isPlainObject(opt) || typeof opt.id !== 'string' || !opt.id.trim() || typeof opt.label !== 'string' || !opt.label.trim()) {
          throw new Error(`Migration ${m.id} options require non-empty string id and label`);
        }
      }
    }
  }
  return manifest;
}

export function loadUpgradeMigrations(migrationsPath = DEFAULT_MIGRATIONS_PATH, {targetCommit = null, kitRoot = KIT_ROOT} = {}) {
  // When checking a real local git commit and no explicit --migrations override was given,
  // inspect that exact commit's tree strictly: never silently fall back to another version's manifest
  // if the target commit lacks UPGRADE_MIGRATIONS.json or contains invalid JSON.
  if (migrationsPath === DEFAULT_MIGRATIONS_PATH && typeof targetCommit === 'string' && /^[a-f0-9]{7,40}$/i.test(targetCommit.trim())) {
    const sha = targetCommit.trim();
    let isCommit = false;
    try {
      execFileSync('git', ['-C', kitRoot, 'cat-file', '-e', `${sha}^{commit}`], {stdio: 'ignore'});
      isCommit = true;
    } catch {
      isCommit = false;
    }
    if (isCommit) {
      let hasManifestInTree = false;
      try {
        execFileSync('git', ['-C', kitRoot, 'cat-file', '-e', `${sha}:UPGRADE_MIGRATIONS.json`], {stdio: 'ignore'});
        hasManifestInTree = true;
      } catch {
        hasManifestInTree = false;
      }
      if (!hasManifestInTree) {
        return {schema_version: 1, migrations: [], manifest_source: `${sha}:missing`};
      }
      const raw = execFileSync('git', ['-C', kitRoot, 'show', `${sha}:UPGRADE_MIGRATIONS.json`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      });
      return validateMigrationsManifest(JSON.parse(raw));
    }
  }
  return validateMigrationsManifest(readJsonObject(migrationsPath, 'upgrade-migrations'));
}

function nativeRead(proof) {
  if (!isPlainObject(proof) || proof.source !== 't3code.mcp.t3_thread_read' || typeof proof.evidence_ref !== 'string' || !proof.evidence_ref.trim()) {
    throw new Error('Original T3 thread read proof (source: "t3code.mcp.t3_thread_read", evidence_ref) is required');
  }
  const saved = JSON.parse(readFileSync(proof.evidence_ref, 'utf8'));
  const envelope = saved.response ?? saved.readback ?? saved;
  if (envelope?.isError) throw new Error('Native tool returned an error');
  if (envelope?.thread) return envelope;
  if (envelope?.structuredContent?.thread) return envelope.structuredContent;
  for (const c of envelope?.content ?? []) {
    if (c?.type === 'text') {
      try {
        const parsed = JSON.parse(c.text);
        if (parsed?.thread) return parsed;
      } catch {
        // Ignore non-JSON text chunks.
      }
    }
  }
  throw new Error('No native T3 thread readback found in proof');
}

function verifyHumanAuthority(
  config,
  roles,
  {source_message_id: msgId, verbatim_text: text, native_proof: proof},
  {instanceRoot = null, existing = null, requestedCommit = null, nowMs = Date.now()} = {}
) {
  if (typeof msgId !== 'string' || !msgId.trim()) {
    throw new Error('Human-authorized upgrade record requires non-empty source_message_id');
  }
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Human-authorized upgrade record requires non-empty verbatim_text matching the native message');
  }
  // Authenticated Ed25519 Workflow Command Center web proof path (cryptographically bound
  // to registered authority.web_command_center public key, real wall-clock expiry / active claim,
  // upgrade event scope, target commit, and complete choice + note verbatim_text).
  if (proof && typeof proof === 'object' && proof.source === 'workflow_command_center.ed25519') {
    const authCfg = config.authority?.web_command_center ?? null;
    const envelope = proof.envelope ?? (typeof proof.evidence_ref === 'string' && proof.evidence_ref.trim()
      ? JSON.parse(readFileSync(proof.evidence_ref, 'utf8'))
      : null);
    const expectedHub = roles.decision_report_inbox ?? roles.main ?? null;
    const ver = verifyWebBatchEnvelope(envelope, authCfg, {
      expectedProjectId: config.project_id ?? null,
      expectedHubThreadId: expectedHub,
      nowMs
    });
    if (!ver.authentic || (ver.reason && !ver.expired)) {
      throw new Error(`Invalid Command Center Ed25519 upgrade proof: ${ver.reason || 'unverified'}`);
    }
    const items = Array.isArray(envelope?.payload?.items) ? envelope.payload.items : [];
    const matched = items.find(it => it && it.item_id === msgId);
    if (!matched) {
      throw new Error(`Command Center upgrade proof does not contain item_id "${msgId}"`);
    }
    if (String(matched.choice_num).trim() === 'question') throw new Error('A question is not upgrade authorization');
    const ek = String(matched.event_key ?? '').trim();
    if (!ek || !(/workflow-upgrade/i.test(ek) || /^upgrade:/i.test(ek))) {
      throw new Error(`Command Center proof event_key "${ek}" is not an upgrade migration event`);
    }
    const expectedEventKey = typeof existing?.last_notified_event_key === 'string' && existing.last_notified_event_key.trim()
      ? existing.last_notified_event_key.trim()
      : null;
    if (!expectedEventKey || ek !== expectedEventKey) {
      throw new Error(`Command Center upgrade proof event_key "${ek}" does not match persisted last_notified_event_key "${expectedEventKey ?? ''}"`);
    }
    const expectedNotifiedCommit = normalizeCommitSha(existing?.last_notified_commit);
    if (!expectedNotifiedCommit) {
      throw new Error('Command Center upgrade proof requires persisted last_notified_commit in upgrade state');
    }
    const signedCommit = normalizeCommitSha(matched.expected_head_sha ?? matched.target_commit);
    if (!signedCommit) {
      throw new Error('Command Center upgrade proof item must bind a valid target commit SHA in expected_head_sha');
    }
    if (!commitMatches(signedCommit, expectedNotifiedCommit)) {
      throw new Error(`Command Center upgrade proof commit "${signedCommit}" does not match persisted last_notified_commit "${expectedNotifiedCommit}"`);
    }
    if (requestedCommit) {
      if (!commitMatches(requestedCommit, expectedNotifiedCommit) || !commitMatches(signedCommit, requestedCommit)) {
        throw new Error(`Command Center upgrade proof cannot authorize commit "${requestedCommit}" (signed "${signedCommit}", last_notified_commit "${expectedNotifiedCommit}")`);
      }
    }
    // Verify active Hub claim or verified terminal forwarded/settled receipt in web-submission-state.json.
    if (!instanceRoot) {
      throw new Error('Command Center upgrade proof requires instanceRoot to verify active Hub claim');
    }
    const statePath = join(instanceRoot, 'web-submission-state.json');
    if (!existsSync(statePath)) {
      throw new Error('Command Center upgrade proof requires verified web-submission-state.json claim');
    }
    const ws = JSON.parse(readFileSync(statePath, 'utf8'));
    const subId = envelope.payload.submission_id;
    const rk = `${subId}:${msgId}`;
    const claim = ws?.claims?.[ek];
    const hasClaim = Boolean(claim && claim.submission_id === subId && claim.item_id === msgId);
    const rec = ws?.receipts?.[rk] ?? ws?.acked_items?.[rk] ?? null;
    const hasVerifiedReceipt = Boolean(rec && (rec.outcome === 'forwarded' || rec.outcome === 'settled'));
    if (ver.expired) {
      // Post-expiry allowed ONLY for crash recovery of an already-sending claim or already-verified receipt.
      if (!(hasClaim && claim.status === 'sending') && !hasVerifiedReceipt) {
        throw new Error('Command Center upgrade proof is expired without verified sending recovery or receipt');
      }
    } else if (!hasClaim && !hasVerifiedReceipt) {
      throw new Error('Command Center upgrade proof has no active Hub claim or verified receipt');
    }
    if (hasClaim && claim.requires_sending && claim.status !== 'sending') {
      throw Error('Record sending before applying a web upgrade');
    }
    const stateRecord = hasClaim ? claim : rec;
    const stateCommit = normalizeCommitSha(stateRecord?.expected_head_sha ?? stateRecord?.target_commit);
    if (!stateCommit || !commitMatches(stateCommit, expectedNotifiedCommit) || !commitMatches(stateCommit, signedCommit)) {
      throw new Error(`Command Center upgrade claim/receipt commit "${stateCommit ?? ''}" does not match notified commit "${expectedNotifiedCommit}"`);
    }
    if (typeof matched.presentation_digest !== 'string' || !matched.presentation_digest.trim() ||
        typeof stateRecord?.presentation_digest !== 'string' || !stateRecord.presentation_digest.trim() ||
        stateRecord.presentation_digest !== matched.presentation_digest) {
      throw new Error('Command Center upgrade claim/receipt presentation_digest missing or mismatch');
    }
    // Require exact COMPLETE authorization text — never silently drop an attached note/restriction!
    const noteTrim = typeof matched.note === 'string' && matched.note.trim() ? matched.note.trim() : '';
    const choiceStr = String(matched.choice_num ?? '').trim();
    const expectedCanonical = choiceStr === 'custom'
      ? noteTrim
      : (noteTrim ? `${choiceStr} ${noteTrim}` : choiceStr);
    if (!expectedCanonical || text.trim() !== expectedCanonical) {
      throw new Error('Command Center upgrade verbatim_text must match exact complete signed choice and note');
    }
    return {
      thread_id: envelope.payload.hub_thread_id,
      message_id: msgId,
      verbatim_text: text,
      evidence_ref: proof.evidence_ref ?? `web-batch:${subId}:${msgId}`,
      source: 'workflow_command_center.ed25519'
    };
  }
  const excluded = Array.isArray(config.authority?.agent_authored_message_ids)
    ? config.authority.agent_authored_message_ids
    : [];
  if (excluded.includes(msgId) || /^(?:message:mcp:|scheduled-task-message:)/.test(msgId)) {
    throw new Error(`Message "${msgId}" is agent-authored or scheduled and cannot grant human upgrade authority`);
  }
  const readback = nativeRead(proof);
  const allowedThreads = [roles.main, roles.decision_report_inbox, roles.maintenance].filter(Boolean);
  if (!allowedThreads.includes(readback.thread?.threadId) || readback.thread?.projectId !== config.project_id) {
    throw new Error('Human upgrade authorization belongs to a different workflow conversation or project');
  }
  const item = (readback.items ?? []).find(i => i?.messageId === msgId && i?.type === 'user_message');
  const valid = Boolean(
    item &&
    item.createdBy === 'user' &&
    !['mcp', 'provider'].includes(item.creationSource) &&
    item.visibility !== 'inherited' &&
    (!item.sourceThreadId || item.sourceThreadId === readback.thread.threadId) &&
    !item.textTruncated &&
    item.text === text
  );
  if (!valid) {
    throw new Error('Actual complete human message and exact verbatim_text provenance required for upgrade decision');
  }
  return {
    thread_id: readback.thread.threadId,
    message_id: msgId,
    verbatim_text: text,
    evidence_ref: proof.evidence_ref
  };
}

function describeMenu({decisionRequired, autoApply}) {
  const decisionIds = decisionRequired.map(m => m.id);
  if (decisionRequired.length > 0 && autoApply.length > 0) {
    return {kind: 'mixed', skip_option: '3', low_risk_only_option: '2', combo_option: '4', decision_ids: decisionIds};
  }
  if (decisionRequired.length === 1) {
    return {
      kind: 'single_decision',
      skip_option: String(decisionRequired[0].options.length + 1),
      low_risk_only_option: null,
      combo_option: null,
      decision_ids: decisionIds
    };
  }
  if (decisionRequired.length > 1) {
    return {kind: 'multi_decision', skip_option: '2', low_risk_only_option: null, combo_option: '3', decision_ids: decisionIds};
  }
  return {kind: 'auto_only', skip_option: '2', low_risk_only_option: null, combo_option: null, decision_ids: []};
}

function verifyChoiceMatchesReply(
  verbatimText,
  {appliedDecisions, declinedDecisions, hasAutoApply, advancingCommit, hasSkippedCommit, byId, menu = null}
) {
  const trimmed = verbatimText.trim();
  const inferredMenu = menu ?? (
    appliedDecisions.length + declinedDecisions.length === 1 && !hasAutoApply
      ? {
          kind: 'single_decision',
          skip_option: String(byId.get((appliedDecisions[0] ?? declinedDecisions[0]).id).options.length + 1),
          low_risk_only_option: null,
          combo_option: null,
          decision_ids: [(appliedDecisions[0] ?? declinedDecisions[0]).id]
        }
      : hasAutoApply && (appliedDecisions.length + declinedDecisions.length > 0)
        ? {kind: 'mixed', skip_option: '3', low_risk_only_option: '2', combo_option: '4', decision_ids: []}
        : hasAutoApply || (appliedDecisions.length + declinedDecisions.length === 0)
          ? {kind: 'auto_only', skip_option: '2', low_risk_only_option: null, combo_option: null, decision_ids: []}
          : {kind: 'multi_decision', skip_option: '2', low_risk_only_option: null, combo_option: '3', decision_ids: []}
  );
  const comboOption = inferredMenu.combo_option ?? (
    inferredMenu.kind === 'mixed' ? '4' : (inferredMenu.kind === 'multi_decision' ? '3' : null)
  );

  // 1. Check strict whole-string per-item combo replies (e.g. "A2+B1+C1" or "A2, B1, C1",
  //    or "<combo_option> A2+B1+C1" when the user clicked the menu's per-item selector option
  //    and entered the combo in the Command Center note box; never freeform prose or other "<num> <text>").
  let comboCandidate = trimmed;
  if (comboOption) {
    const prefixed = trimmed.match(new RegExp(`^${comboOption}\\s+([A-Z]\\d+(?:\\s*[+,，、\\s]\\s*[A-Z]\\d+)*)$`));
    if (prefixed) comboCandidate = prefixed[1];
  }
  if (/^[A-Z]\d+(?:\s*[+,，、\s]\s*[A-Z]\d+)*$/.test(comboCandidate)) {
    const comboMatches = [...comboCandidate.matchAll(/([A-Z])(\d+)/g)];
    if (!Array.isArray(inferredMenu.decision_ids) || inferredMenu.decision_ids.length === 0) {
      throw new Error(`Combo reply "${trimmed}" is not valid for menu kind "${inferredMenu.kind}"`);
    }
    if (hasSkippedCommit) {
      throw new Error(`Per-item selection "${trimmed}" cannot be recorded as skipped_commit`);
    }
    const expectedById = new Map();
    for (const [, letter, optId] of comboMatches) {
      const idx = letter.charCodeAt(0) - 65;
      const targetId = inferredMenu.decision_ids[idx];
      if (!targetId) throw new Error(`Combo token "${letter}${optId}" references unknown migration index`);
      const targetSpec = byId.get(targetId);
      if (!targetSpec || !targetSpec.options.some(o => o.id === optId)) {
        throw new Error(`Combo token "${letter}${optId}" references unknown option "${optId}" for ${targetId}`);
      }
      if (expectedById.has(targetId) && expectedById.get(targetId) !== optId) {
        throw new Error(`Conflicting combo selections for ${letter}: "${expectedById.get(targetId)}" vs "${optId}"`);
      }
      expectedById.set(targetId, optId);
    }
    for (const entry of appliedDecisions) {
      const optId = expectedById.get(entry.id);
      const spec = byId.get(entry.id);
      const opt = optId ? spec?.options?.find(o => o.id === optId) : null;
      if (!opt || opt.effect?.decline === true || entry.chosen_option !== opt.id) {
        throw new Error(`Combo reply "${trimmed}" does not authorize applied option "${entry.chosen_option}" for ${entry.id}`);
      }
    }
    for (const entry of declinedDecisions) {
      const optId = expectedById.get(entry.id);
      const spec = byId.get(entry.id);
      const opt = optId ? spec?.options?.find(o => o.id === optId) : null;
      if (!opt || opt.effect?.decline !== true || (entry.chosen_option && entry.chosen_option !== opt.id)) {
        throw new Error(`Combo reply "${trimmed}" does not authorize declining ${entry.id} (option "${optId ?? 'missing'}" is not a decline option)`);
      }
    }
    return;
  }

  // 2. Pure single-number reply ("1", "2", "3", "4") must strictly match the menu semantics.
  if (/^\d+$/.test(trimmed)) {
    if (trimmed === inferredMenu.skip_option) {
      if (advancingCommit || hasAutoApply || appliedDecisions.length > 0 || declinedDecisions.length > 0) {
        throw new Error(`Verbatim reply "${trimmed}" (skip this version) cannot apply migrations or advance last_applied_commit`);
      }
      return;
    }
    if (hasSkippedCommit) {
      throw new Error(`Verbatim reply "${trimmed}" does not match skip option "${inferredMenu.skip_option}"`);
    }
    if (trimmed === '1') {
      if (declinedDecisions.length > 0) {
        throw new Error('Verbatim reply "1" cannot be used to record declined migrations');
      }
      for (const entry of appliedDecisions) {
        const spec = byId.get(entry.id);
        const expected = spec.default_option ?? '1';
        if (entry.chosen_option !== expected) {
          throw new Error(`Verbatim reply "1" authorizes default option "${expected}" for ${spec.id}, not "${entry.chosen_option}"`);
        }
      }
      return;
    }
    if (inferredMenu.low_risk_only_option && trimmed === inferredMenu.low_risk_only_option) {
      if (appliedDecisions.length > 0) {
        throw new Error(`Verbatim reply "${trimmed}" (low-risk only) cannot enable decision_required migrations`);
      }
      return;
    }
    if (inferredMenu.kind === 'single_decision' && appliedDecisions.length + declinedDecisions.length === 1) {
      const only = appliedDecisions[0] ?? declinedDecisions[0];
      if (only.chosen_option !== trimmed) {
        throw new Error(`Verbatim reply "${trimmed}" does not match recorded chosen_option "${only.chosen_option}" for ${only.id}`);
      }
      return;
    }
    throw new Error(`Verbatim numeric reply "${trimmed}" is not a valid direct choice for menu kind "${inferredMenu.kind}"`);
  }

  throw new Error(`Unrecognized upgrade decision reply "${trimmed}"; expected a menu option number or per-item combo (e.g. A1+B2)`);
}

function withUpgradeLock(root, fn) {
  const lockPath = join(root, '.t3-upgrade.lock');
  const deadline = Date.now() + 5000;
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) {
        throw new Error(`Timed out acquiring upgrade lock: ${lockPath}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch {}
    rmSync(lockPath, {force: true});
  }
}

function recordedMap(entries) {
  const map = new Map();
  for (const entry of entries ?? []) {
    if (typeof entry === 'string' && entry.trim()) map.set(entry.trim(), {id: entry.trim()});
    else if (isPlainObject(entry) && typeof entry.id === 'string' && entry.id.trim()) map.set(entry.id.trim(), entry);
  }
  return map;
}

function skippedEntryCommit(entry) {
  if (typeof entry === 'string' && entry.trim()) return entry.trim();
  if (isPlainObject(entry) && typeof entry.commit === 'string' && entry.commit.trim()) return entry.commit.trim();
  return null;
}

function skippedCommitSet(entries) {
  const set = new Set();
  for (const entry of entries ?? []) {
    const commit = skippedEntryCommit(entry);
    if (commit) set.add(commit);
  }
  return set;
}

function evaluateCondition(when, {config, profile, roles}) {
  if (!isPlainObject(when)) return {applicable: true, reason: null};

  if (Array.isArray(when.domain_profiles) && !when.domain_profiles.includes(profile)) {
    return {applicable: false, reason: `domain_profile_not_in:${when.domain_profiles.join(',')}`};
  }
  if (typeof when.requires_role === 'string' && !roles[when.requires_role]) {
    return {applicable: false, reason: `missing_role:${when.requires_role}`};
  }
  if (typeof when.not_feature_enabled === 'string') {
    if (config.features?.[when.not_feature_enabled]?.enabled === true) {
      return {applicable: false, reason: `feature_already_enabled:${when.not_feature_enabled}`};
    }
  }
  if (typeof when.agents_md_min_bytes === 'number') {
    const projectRoot = typeof config.project_root === 'string' ? config.project_root : null;
    const agentsPath = projectRoot ? join(projectRoot, 'AGENTS.md') : null;
    if (!agentsPath || !existsSync(agentsPath)) {
      return {applicable: false, reason: 'agents_md_missing'};
    }
    const size = statSync(agentsPath).size;
    if (size < when.agents_md_min_bytes) {
      return {applicable: false, reason: `agents_md_below_threshold:${size}<${when.agents_md_min_bytes}`};
    }
  }
  return {applicable: true, reason: null};
}

function computeEventKey({decisionRequired, autoApply, targetCommit}) {
  if (decisionRequired.length > 0) {
    const sortedIds = [...decisionRequired.map(m => m.id)].sort();
    const digest = createHash('sha256').update(sortedIds.join(',')).digest('hex').slice(0, 10);
    return `workflow-upgrade:migrations:${digest}`;
  }
  if (targetCommit) {
    return `workflow-upgrade:commit:${targetCommit.slice(0, 12)}`;
  }
  if (autoApply.length > 0) {
    const sortedIds = [...autoApply.map(m => m.id)].sort();
    const digest = createHash('sha256').update(sortedIds.join(',')).digest('hex').slice(0, 10);
    return `workflow-upgrade:auto:${digest}`;
  }
  return null;
}

function buildInboxHandoff({decisionRequired, autoApply, roles, targetCommit, commitSummary, migrationsPath, eventKey}) {
  const hubThreadId = roles.decision_report_inbox ?? roles.main ?? null;
  const ownerThreadId = roles.maintenance ?? roles.main ?? 'maintenance-owner';
  const commitTag = targetCommit ? targetCommit.slice(0, 12) : 'latest';

  const summaryParts = [];
  if (commitSummary && commitSummary.trim()) {
    summaryParts.push(`上游变更摘要（${commitTag}）：${commitSummary.trim()}。`);
  }
  if (autoApply.length) {
    summaryParts.push(`低风险更新（${autoApply.length} 项）：${autoApply.map(m => `${m.title} [${m.id}]`).join('；')}。`);
  }
  if (decisionRequired.length) {
    summaryParts.push(`需拍板的行为变更（${decisionRequired.length} 项）：`);
    decisionRequired.forEach((m, idx) => {
      const code = String.fromCharCode(65 + idx);
      const optList = m.options.map(o => `${code}${o.id}=${o.label}`).join('; ');
      summaryParts.push(`(${code}) ${m.title} [${m.id}] — ${m.summary} (${optList})`);
    });
  } else if (!autoApply.length) {
    summaryParts.push(`上游 workflow-kit 发现新提交 ${commitTag}（无新增行为开关），默认未经你确认不修改本地工作流文件。`);
  }

  const optionLines = [];
  if (decisionRequired.length > 0 && autoApply.length > 0) {
    const recCombo = decisionRequired.map((m, idx) => `${String.fromCharCode(65 + idx)}${m.default_option ?? '1'}`).join('+');
    optionLines.push(`1. 全部更新（含低风险项及推荐行为项 ${recCombo}）（推荐）`);
    optionLines.push('2. 仅更新低风险项（跳过上述行为变更项，记录为已拒绝）');
    optionLines.push('3. 暂不更新此版本（记录跳过，同版本不再提醒）');
    optionLines.push(`4. 逐项自选（直接回复组合编号，例如 ${recCombo}）`);
  } else if (decisionRequired.length === 1) {
    for (const opt of decisionRequired[0].options) {
      optionLines.push(`${opt.id}. ${opt.label}`);
    }
    optionLines.push(`${decisionRequired[0].options.length + 1}. 暂不更新此版本（记录跳过，同版本不再提醒）`);
  } else if (decisionRequired.length > 1) {
    const recCombo = decisionRequired.map((m, idx) => `${String.fromCharCode(65 + idx)}${m.default_option ?? '1'}`).join('+');
    optionLines.push(`1. 全部按推荐项启用（${recCombo}）（推荐）`);
    optionLines.push('2. 暂不更新此版本（记录跳过，同版本不再提醒）');
    optionLines.push(`3. 逐项自选（直接回复组合编号，例如 ${recCombo}）`);
  } else {
    optionLines.push(`1. 同意更新到 ${commitTag}（应用全部低风险更新并跑测试）（推荐）`);
    optionLines.push('2. 暂不更新此版本（记录跳过，同版本不再提醒）');
  }

  const payload = [
    '[INBOX_HANDOFF]',
    'kind: decision',
    `event_key: ${eventKey}`,
    'task_id: workflow-upgrade',
    `owner_thread_id: ${ownerThreadId}`,
    'owner_settleable: false',
    ...(targetCommit ? [`head_sha: ${targetCommit}`] : []),
    `title: 工作流上游有可用更新（${commitTag} · 低风险 ${autoApply.length} 项 / 需拍板 ${decisionRequired.length} 项）`,
    `background: 项目维护角色例行只读检查上游 workflow-kit，发现新版本（${commitTag}）。默认不擅自修改本地工作流文件，先向工作中心汇报并等待你的选择。`,
    `summary: ${summaryParts.join(' ')}`,
    `options: ${optionLines.join(' | ')}`,
    `links: ${migrationsPath}`
  ].join('\n');

  const preflight = preflightHandoff(payload, {taskType: 'exempt'});
  if (!preflight.ok) {
    throw new Error(`Generated upgrade handoff failed preflight: ${preflight.blockers.map(b => b.code).join(', ')}`);
  }

  const menu = describeMenu({decisionRequired, autoApply});
  return {
    target_hub_thread_id: hubThreadId,
    owner_thread_id: ownerThreadId,
    event_key: eventKey,
    migration_ids: [...autoApply.map(m => m.id), ...decisionRequired.map(m => m.id)],
    menu,
    preflight_ok: true,
    payload
  };
}

// Only one set of option numbers can be outstanding. A newer manifest
// cannot replace those meanings while the earlier answer is outstanding.
function pendingMenu(state) {
  const menu = state.notified_menu;
  const remaining = state.notified_applicable_ids;
  if (!state.last_notified_event_key) return false;
  if (!isPlainObject(menu)) return Array.isArray(remaining) && remaining.length > 0;

  // Older recorders retained the original menu after committing a partial
  // answer. Equal commits alone are insufficient: another menu can be sent
  // for the same head. Require evidence that the old menu was consumed.
  if (commitMatches(state.last_applied_commit, state.last_notified_commit) &&
      Array.isArray(menu.decision_ids) && Array.isArray(remaining) && remaining.length) {
    const applied = recordedMap(state.applied_migrations);
    const declined = recordedMap(state.declined_migrations);
    if (menu.decision_ids.some(id => applied.has(id) || declined.has(id))) return false;
    // A mixed menu starts with at least one low-risk item. Its disappearance
    // from the snapshot after applying the commit proves a partial answer.
    if (menu.kind === 'mixed' && remaining.every(id => menu.decision_ids.includes(id)) &&
        [...applied.values()].some(row => row.mode === 'auto_apply')) return false;
  }
  return true;
}

export function planUpgrade(
  instanceRoot,
  {migrationsPath = DEFAULT_MIGRATIONS_PATH, targetCommit = null, commitSummary = null, kitRoot = KIT_ROOT} = {}
) {
  const root = resolve(instanceRoot);
  const config = readJsonObject(join(root, 't3-workflow.json'), 't3-workflow.json');
  const manifest = loadUpgradeMigrations(migrationsPath, {targetCommit, kitRoot});
  const profile = domainProfile(config);
  const roles = roleBindings(config);

  const state = isPlainObject(config.workflow_upgrades) ? config.workflow_upgrades : {};
  const appliedMap = recordedMap(state.applied_migrations);
  const declinedMap = recordedMap(state.declined_migrations);
  const skippedCommits = skippedCommitSet(state.skipped_commits);
  const lastAppliedCommit = state.last_applied_commit ?? null;
  const lastNotifiedCommit = state.last_notified_commit ?? null;
  const lastNotifiedEventKey = state.last_notified_event_key ?? null;

  const autoApply = [];
  const decisionRequired = [];
  const skipped = [];

  for (const m of manifest.migrations) {
    if (appliedMap.has(m.id)) {
      skipped.push({id: m.id, reason: 'already_applied'});
      continue;
    }
    if (declinedMap.has(m.id)) {
      skipped.push({id: m.id, reason: 'already_declined'});
      continue;
    }
    const cond = evaluateCondition(m.when, {config, profile, roles});
    if (!cond.applicable) {
      skipped.push({id: m.id, reason: `condition_not_met:${cond.reason}`});
      continue;
    }
    if (m.mode === 'auto_apply') autoApply.push(m);
    else decisionRequired.push(m);
  }

  const commitIsSkipped = Boolean(targetCommit && skippedCommits.has(targetCommit));
  const commitIsNew = Boolean(targetCommit && targetCommit !== lastAppliedCommit && !commitIsSkipped);
  const updateAvailable = !commitIsSkipped && (commitIsNew || autoApply.length > 0 || decisionRequired.length > 0);

  const eventKey = updateAvailable ? computeEventKey({decisionRequired, autoApply, targetCommit}) : null;
  const alreadyNotified = Boolean(
    updateAvailable &&
    ((eventKey && eventKey === lastNotifiedEventKey) ||
      (targetCommit && targetCommit === lastNotifiedCommit && decisionRequired.length === 0))
  );
  const deferred = updateAvailable && !alreadyNotified && pendingMenu(state);
  const shouldNotify = updateAvailable && !alreadyNotified && !deferred;

  const inboxHandoff = shouldNotify
    ? buildInboxHandoff({decisionRequired, autoApply, roles, targetCommit, commitSummary, migrationsPath, eventKey})
    : null;

  return {
    instance: root,
    domain_profile: profile,
    last_applied_commit: lastAppliedCommit,
    last_notified_commit: lastNotifiedCommit,
    last_notified_event_key: lastNotifiedEventKey,
    target_commit: targetCommit,
    update_available: updateAvailable,
    commit_skipped: commitIsSkipped,
    already_notified: alreadyNotified,
    should_notify: shouldNotify,
    deferred_for_pending_menu: deferred,
    auto_apply_count: autoApply.length,
    decision_required_count: decisionRequired.length,
    skipped_count: skipped.length,
    applicable_ids: [...autoApply.map(m => m.id), ...decisionRequired.map(m => m.id)],
    auto_apply: autoApply,
    decision_required: decisionRequired,
    skipped,
    inbox_handoff: inboxHandoff,
    next_action: shouldNotify
      ? 'Do NOT modify local workflow files yet. Queue inbox_handoff.payload to the project Unified Hub, then record notified_commit/notified_event_key/notified_applicable_ids via t3 upgrade-record to prevent duplicate notices and preserve approval-time applicability.'
      : deferred
        ? 'Keep the pending Hub menu and its commit. Replan after its answer has been recorded.'
      : alreadyNotified
        ? 'Upstream update already notified to Unified Hub; wait silently for user decision without re-notifying.'
        : 'Instance is up to date (or target commit was explicitly skipped by the user).'
  };
}

function mergeFeatures(targetFeatures, patchFeatures) {
  const out = isPlainObject(targetFeatures) ? {...targetFeatures} : {};
  for (const [k, v] of Object.entries(patchFeatures ?? {})) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? {...out[k], ...v} : v;
  }
  return out;
}

function arrayEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

export function recordUpgrade(instanceRoot, record, {migrationsPath = DEFAULT_MIGRATIONS_PATH, kitRoot = KIT_ROOT} = {}) {
  if (!isPlainObject(record)) throw new Error('Upgrade record must be a JSON object');
  const root = resolve(instanceRoot);
  const targetCommitForManifest = record.last_applied_commit ?? record.notified_commit ?? null;
  const manifest = loadUpgradeMigrations(migrationsPath, {targetCommit: targetCommitForManifest, kitRoot});
  const byId = new Map(manifest.migrations.map(m => [m.id, m]));

  return withUpgradeLock(root, () => {
    const configPath = join(root, 't3-workflow.json');
    const config = readJsonObject(configPath, 't3-workflow.json');
    const profile = domainProfile(config);
    const roles = roleBindings(config);

    const existing = isPlainObject(config.workflow_upgrades) ? config.workflow_upgrades : {};
    // A plan produced before another notification was saved can race with
    // the current reply. Recheck under the existing per-instance lock.
    const pending = pendingMenu(existing);
    if (pending) {
      for (const [input, saved] of [['notified_commit', 'last_notified_commit'],
        ['notified_event_key', 'last_notified_event_key'], ['notified_menu', 'notified_menu'],
        ['notified_applicable_ids', 'notified_applicable_ids']]) {
        if (record[input] !== undefined && JSON.stringify(record[input]) !== JSON.stringify(existing[saved])) {
          throw Error('Cannot replace a pending upgrade menu. Record the existing reply first.');
        }
      }
    }
    const appliedList = Array.isArray(existing.applied_migrations) ? [...existing.applied_migrations] : [];
    const declinedList = Array.isArray(existing.declined_migrations) ? [...existing.declined_migrations] : [];
    const skippedList = Array.isArray(existing.skipped_commits) ? [...existing.skipped_commits] : [];
    const notifiedApplicableSet = new Set(Array.isArray(existing.notified_applicable_ids) ? existing.notified_applicable_ids : []);
    const appliedMap = recordedMap(appliedList);
    const declinedMap = recordedMap(declinedList);
    const skippedSet = skippedCommitSet(skippedList);

    const appliedInput = (record.applied ?? []).map(item => (typeof item === 'string' ? {id: item} : item));
    const declinedInput = (record.declined ?? []).map(item => (typeof item === 'string' ? {id: item} : item));

    const appliedInputIds = new Set();
    for (const entry of appliedInput) {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || !byId.has(entry.id)) {
        throw new Error(`Unknown applied migration id: ${entry?.id}`);
      }
      if (appliedInputIds.has(entry.id)) throw new Error(`Duplicate applied migration id in request: ${entry.id}`);
      appliedInputIds.add(entry.id);
    }
    const declinedInputIds = new Set();
    for (const entry of declinedInput) {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || !byId.has(entry.id)) {
        throw new Error(`Unknown declined migration id: ${entry?.id}`);
      }
      if (declinedInputIds.has(entry.id)) throw new Error(`Duplicate declined migration id in request: ${entry.id}`);
      if (appliedInputIds.has(entry.id)) {
        throw new Error(`Migration ${entry.id} cannot appear in both applied and declined`);
      }
      declinedInputIds.add(entry.id);
    }

    const now = new Date().toISOString();
    let features = isPlainObject(config.features) ? {...config.features} : {};
    const newlyApplied = [];
    const newlyDeclined = [];
    const newlySkippedCommits = [];

    // Collect newly decided items to verify choice-reply alignment against verbatim_text.
    const newAppliedDecisions = [];
    const newDeclinedDecisions = [];
    const newAutoApplyEntries = [];
    let hasNewAutoApply = false;

    for (const entry of appliedInput) {
      const spec = byId.get(entry.id);
      if (declinedMap.has(spec.id)) {
        throw new Error(`Conflicting upgrade decision for ${spec.id}: already declined`);
      }
      if (appliedMap.has(spec.id)) {
        const prev = appliedMap.get(spec.id);
        const prevOpt = prev.chosen_option ?? null;
        const nextOpt = entry.chosen_option ?? null;
        if (prevOpt !== nextOpt) {
          throw new Error(`Conflicting upgrade decision for ${spec.id}: already applied with option "${prevOpt}", cannot overwrite with "${nextOpt}"`);
        }
        continue;
      }

      const cond = evaluateCondition(spec.when, {config, profile, roles});
      if (!cond.applicable && !notifiedApplicableSet.has(spec.id)) {
        throw new Error(`Migration ${spec.id} is not applicable to this instance (${cond.reason})`);
      }

      if (spec.mode === 'decision_required') {
        const chosenOpt = spec.options.find(o => o.id === entry.chosen_option);
        if (!chosenOpt) {
          throw new Error(`decision_required migration ${spec.id} requires a valid chosen_option`);
        }
        if (chosenOpt.effect?.decline === true) {
          throw new Error(`Option ${chosenOpt.id} for ${spec.id} is a decline option; record it under "declined" instead`);
        }
        newAppliedDecisions.push({entry, spec, chosenOpt});
      } else {
        hasNewAutoApply = true;
        newAutoApplyEntries.push({entry, spec});
      }
    }

    for (const entry of declinedInput) {
      const spec = byId.get(entry.id);
      if (appliedMap.has(spec.id)) {
        throw new Error(`Conflicting upgrade decision for ${spec.id}: already applied`);
      }
      if (declinedMap.has(spec.id)) {
        const prev = declinedMap.get(spec.id);
        const prevOpt = prev.chosen_option ?? null;
        const nextOpt = entry.chosen_option ?? null;
        if (prevOpt !== nextOpt) {
          throw new Error(`Conflicting upgrade decision for ${spec.id}: already declined with option "${prevOpt}"`);
        }
        continue;
      }

      const cond = evaluateCondition(spec.when, {config, profile, roles});
      if (!cond.applicable && !notifiedApplicableSet.has(spec.id)) {
        throw new Error(`Migration ${spec.id} is not applicable to this instance (${cond.reason})`);
      }

      if (spec.mode === 'decision_required') {
        if (entry.chosen_option !== undefined && entry.chosen_option !== null) {
          const chosenOpt = spec.options.find(o => o.id === entry.chosen_option);
          if (!chosenOpt) {
            throw new Error(`Unknown chosen_option "${entry.chosen_option}" for declined migration ${spec.id}`);
          }
          if (chosenOpt.effect?.decline !== true) {
            throw new Error(`Option ${chosenOpt.id} for ${spec.id} is an accept option; cannot record under "declined"`);
          }
        }
        newDeclinedDecisions.push({entry, spec});
      }
    }

    const requestedLastApplied =
      typeof record.last_applied_commit === 'string' && record.last_applied_commit.trim()
        ? record.last_applied_commit.trim()
        : null;
    const advancingCommit = Boolean(requestedLastApplied && requestedLastApplied !== existing.last_applied_commit);
    const requestedSkippedCommit =
      typeof record.skipped_commit === 'string' && record.skipped_commit.trim()
        ? record.skipped_commit.trim()
        : null;
    const newSkippedCommit =
      requestedSkippedCommit && !skippedSet.has(requestedSkippedCommit)
        ? requestedSkippedCommit
        : null;

    if (
      requestedSkippedCommit &&
      (requestedLastApplied ||
        (Array.isArray(record.applied) && record.applied.length > 0) ||
        (Array.isArray(record.declined) && record.declined.length > 0))
    ) {
      throw new Error('Cannot combine skipped_commit with applied/declined migrations or last_applied_commit');
    }

    if (
      requestedSkippedCommit &&
      typeof existing.last_applied_commit === 'string' &&
      requestedSkippedCommit === existing.last_applied_commit.trim()
    ) {
      throw new Error(`Cannot mark already-applied commit "${requestedSkippedCommit}" as skipped`);
    }

    // Require verified human native proof whenever advancing last_applied_commit, skipping a commit,
    // or recording any new applied/declined migration (pure notification dedup needs no human proof).
    const requiresHumanAuth =
      advancingCommit ||
      Boolean(newSkippedCommit) ||
      hasNewAutoApply ||
      newAppliedDecisions.length > 0 ||
      newDeclinedDecisions.length > 0;

    const authCtx = {
      instanceRoot: root,
      existing,
      requestedCommit: requestedLastApplied ?? requestedSkippedCommit ?? null
    };
    let topAuth = null;
    if (requiresHumanAuth && (record.source_message_id || record.native_proof || advancingCommit || newSkippedCommit || hasNewAutoApply)) {
      topAuth = verifyHumanAuthority(config, roles, {
        source_message_id: record.source_message_id,
        verbatim_text: record.verbatim_text,
        native_proof: record.native_proof
      }, authCtx);
    }

    // Verify per-entry human proof (or shared top-level proof) and choice-reply alignment.
    const verifiedAppliedEntries = [];
    for (const {entry, spec, chosenOpt} of newAppliedDecisions) {
      const auth = entry.source_message_id || entry.native_proof
        ? verifyHumanAuthority(config, roles, {
            source_message_id: entry.source_message_id ?? record.source_message_id,
            verbatim_text: entry.verbatim_text ?? record.verbatim_text,
            native_proof: entry.native_proof ?? record.native_proof
          }, authCtx)
        : topAuth ?? verifyHumanAuthority(config, roles, {
            source_message_id: record.source_message_id,
            verbatim_text: record.verbatim_text,
            native_proof: record.native_proof
          }, authCtx);
      verifiedAppliedEntries.push({entry, spec, chosenOpt, auth});
    }

    const verifiedDeclinedEntries = [];
    for (const {entry, spec} of newDeclinedDecisions) {
      const auth = entry.source_message_id || entry.native_proof
        ? verifyHumanAuthority(config, roles, {
            source_message_id: entry.source_message_id ?? record.source_message_id,
            verbatim_text: entry.verbatim_text ?? record.verbatim_text,
            native_proof: entry.native_proof ?? record.native_proof
          }, authCtx)
        : topAuth ?? verifyHumanAuthority(config, roles, {
            source_message_id: record.source_message_id,
            verbatim_text: record.verbatim_text,
            native_proof: record.native_proof
          }, authCtx);
      verifiedDeclinedEntries.push({entry, spec, auth});
    }

    const verifiedAutoApplyEntries = [];
    for (const {entry, spec} of newAutoApplyEntries) {
      const hasOwnProof = Boolean(entry.source_message_id || entry.native_proof || entry.verbatim_text);
      const auth = hasOwnProof
        ? verifyHumanAuthority(config, roles, {
            source_message_id: entry.source_message_id ?? record.source_message_id,
            verbatim_text: entry.verbatim_text ?? record.verbatim_text,
            native_proof: entry.native_proof ?? record.native_proof
          }, authCtx)
        : topAuth;
      verifiedAutoApplyEntries.push({entry, spec, auth});
    }

    const storedMenu = isPlainObject(existing.notified_menu) ? existing.notified_menu : null;
    if (pending) {
      const allowed = storedMenu?.decision_ids ?? [...notifiedApplicableSet];
      for (const {spec} of [...verifiedAppliedEntries, ...verifiedDeclinedEntries]) {
        if (!Array.isArray(allowed) || !allowed.includes(spec.id)) {
          throw Error('Decision outside the pending upgrade menu: ' + spec.id);
        }
      }
      if (existing.last_notified_commit) {
        for (const commit of [advancingCommit && requestedLastApplied, newSkippedCommit]) {
          if (commit && commit !== existing.last_notified_commit && !commitMatches(commit, existing.last_notified_commit)) {
            throw Error('Commit outside the pending upgrade menu');
          }
        }
      }
    }
    if (topAuth) {
      verifyChoiceMatchesReply(topAuth.verbatim_text, {
        appliedDecisions: verifiedAppliedEntries.filter(x => x.auth === topAuth).map(x => x.entry),
        declinedDecisions: verifiedDeclinedEntries.filter(x => x.auth === topAuth).map(x => x.entry),
        hasAutoApply: verifiedAutoApplyEntries.some(x => x.auth === topAuth),
        advancingCommit,
        hasSkippedCommit: Boolean(newSkippedCommit),
        byId,
        menu: storedMenu
      });
    }
    // Always verify every entry that supplies its own proof against the exact proof written to disk.
    for (const {auth} of verifiedAutoApplyEntries) {
      if (!auth || auth === topAuth) continue;
      verifyChoiceMatchesReply(auth.verbatim_text, {
        appliedDecisions: [],
        declinedDecisions: [],
        hasAutoApply: true,
        advancingCommit: false,
        hasSkippedCommit: false,
        byId,
        menu: storedMenu
      });
    }
    for (const {entry, auth} of verifiedAppliedEntries) {
      if (auth === topAuth) continue;
      verifyChoiceMatchesReply(auth.verbatim_text, {
        appliedDecisions: [entry],
        declinedDecisions: [],
        hasAutoApply: false,
        advancingCommit: false,
        hasSkippedCommit: false,
        byId,
        menu: storedMenu
      });
    }
    for (const {entry, auth} of verifiedDeclinedEntries) {
      if (auth === topAuth) continue;
      verifyChoiceMatchesReply(auth.verbatim_text, {
        appliedDecisions: [],
        declinedDecisions: [entry],
        hasAutoApply: false,
        advancingCommit: false,
        hasSkippedCommit: false,
        byId,
        menu: storedMenu
      });
    }

    // Commit validated mutations into memory before writing atomically.
    for (const {spec, auth} of verifiedAutoApplyEntries) {
      if (appliedMap.has(spec.id)) continue;
      const row = {
        id: spec.id,
        mode: spec.mode,
        applied_at: now,
        chosen_option: null,
        source_message_id: auth?.message_id ?? null,
        ...(auth ? {evidence_ref: auth.evidence_ref, authority_thread_id: auth.thread_id} : {})
      };
      appliedMap.set(spec.id, row);
      appliedList.push(row);
      newlyApplied.push(spec.id);
    }

    for (const {entry, spec, chosenOpt, auth} of verifiedAppliedEntries) {
      if (isPlainObject(chosenOpt.effect?.features)) {
        features = mergeFeatures(features, chosenOpt.effect.features);
        if (chosenOpt.effect.features.quality_challenge?.enabled) {
          features.quality_challenge = {enabled:true, enabled_at:now};
        }
      }
      const row = {
        id: spec.id,
        mode: spec.mode,
        applied_at: now,
        chosen_option: entry.chosen_option,
        source_message_id: auth.message_id,
        evidence_ref: auth.evidence_ref,
        authority_thread_id: auth.thread_id
      };
      appliedMap.set(spec.id, row);
      appliedList.push(row);
      newlyApplied.push(spec.id);
    }

    for (const {entry, spec, auth} of verifiedDeclinedEntries) {
      const row = {
        id: spec.id,
        declined_at: now,
        chosen_option: entry.chosen_option ?? null,
        source_message_id: auth.message_id,
        evidence_ref: auth.evidence_ref,
        authority_thread_id: auth.thread_id
      };
      declinedMap.set(spec.id, row);
      declinedList.push(row);
      newlyDeclined.push(spec.id);
    }

    if (newSkippedCommit) {
      skippedSet.add(newSkippedCommit);
      skippedList.push({
        commit: newSkippedCommit,
        skipped_at: now,
        source_message_id: topAuth.message_id,
        evidence_ref: topAuth.evidence_ref,
        authority_thread_id: topAuth.thread_id
      });
      newlySkippedCommits.push(newSkippedCommit);
    }

    if (advancingCommit && skippedSet.has(requestedLastApplied)) {
      skippedSet.delete(requestedLastApplied);
      for (let i = skippedList.length - 1; i >= 0; i -= 1) {
        if (skippedEntryCommit(skippedList[i]) === requestedLastApplied) {
          skippedList.splice(i, 1);
        }
      }
    }

    const nextLastApplied = requestedLastApplied ?? existing.last_applied_commit ?? null;
    const nextLastNotifiedCommit =
      (typeof record.notified_commit === 'string' && record.notified_commit.trim() ? record.notified_commit.trim() : null) ??
      newSkippedCommit ??
      existing.last_notified_commit ??
      null;
    const prevApplicableIds = Array.isArray(existing.notified_applicable_ids) ? existing.notified_applicable_ids : [];
    const recordedNow = new Set([...newlyApplied, ...newlyDeclined]);
    // Advancing the notified commit on the final batch completes even a
    // partial upgrade. Unchosen migrations remain available for later plans.
    const finalized = pending && advancingCommit && Boolean(existing.last_notified_commit);
    const nextNotifiedApplicableIds = finalized ? [] : Array.isArray(record.notified_applicable_ids)
      ? [...new Set(record.notified_applicable_ids.filter(id => typeof id === 'string' && byId.has(id)))]
      : newlySkippedCommits.length > 0
        ? []
        : prevApplicableIds.filter(id => !recordedNow.has(id));
    const nextNotifiedMenu = finalized ? null : isPlainObject(record.notified_menu)
      ? record.notified_menu
      : newlySkippedCommits.length > 0 || (nextNotifiedApplicableIds.length === 0 && (newlyApplied.length > 0 || newlyDeclined.length > 0))
        ? null
        : isPlainObject(existing.notified_menu)
          ? existing.notified_menu
          : null;
    const resolvedAll = newlySkippedCommits.length > 0 || (nextNotifiedApplicableIds.length === 0 && (newlyApplied.length > 0 || newlyDeclined.length > 0 || advancingCommit));
    const nextLastNotifiedKey = finalized ? null :
      record.notified_event_key !== undefined
        ? record.notified_event_key
        : resolvedAll
          ? null
          : existing.last_notified_event_key ?? null;

    const changed =
      newlyApplied.length > 0 ||
      newlyDeclined.length > 0 ||
      newlySkippedCommits.length > 0 ||
      nextLastApplied !== (existing.last_applied_commit ?? null) ||
      nextLastNotifiedCommit !== (existing.last_notified_commit ?? null) ||
      nextLastNotifiedKey !== (existing.last_notified_event_key ?? null) ||
      !arrayEqual(nextNotifiedApplicableIds, prevApplicableIds) ||
      JSON.stringify(nextNotifiedMenu) !== JSON.stringify(isPlainObject(existing.notified_menu) ? existing.notified_menu : null);

    if (!changed) {
      return {
        recorded: false,
        unchanged: true,
        instance: root,
        last_applied_commit: existing.last_applied_commit ?? null,
        last_notified_commit: existing.last_notified_commit ?? null,
        newly_applied: [],
        newly_declined: [],
        newly_skipped_commits: [],
        total_applied: appliedList.length,
        total_declined: declinedList.length,
        total_skipped_commits: skippedList.length
      };
    }

    const nextConfig = {
      ...config,
      ...(Object.keys(features).length ? {features} : {}),
      workflow_upgrades: {
        ...existing,
        last_applied_commit: nextLastApplied,
        last_notified_commit: nextLastNotifiedCommit,
        last_notified_event_key: nextLastNotifiedKey,
        notified_applicable_ids: nextNotifiedApplicableIds,
        notified_menu: nextNotifiedMenu,
        updated_at: now,
        applied_migrations: appliedList,
        declined_migrations: declinedList,
        skipped_commits: skippedList
      }
    };

    const tmpPath = `${configPath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmpPath, JSON.stringify(nextConfig, null, 2) + '\n', {mode: 0o600});
    renameSync(tmpPath, configPath);

    return {
      recorded: true,
      unchanged: false,
      instance: root,
      last_applied_commit: nextLastApplied,
      last_notified_commit: nextLastNotifiedCommit,
      newly_applied: newlyApplied,
      newly_declined: newlyDeclined,
      newly_skipped_commits: newlySkippedCommits,
      total_applied: appliedList.length,
      total_declined: declinedList.length,
      total_skipped_commits: skippedList.length
    };
  });
}
