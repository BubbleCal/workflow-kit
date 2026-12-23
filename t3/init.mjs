import {linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {decisionGates, domainProfile, roleBindings} from './domain-profile.mjs';
import {taskPrefix} from './task-number.mjs';
import {T3NativeLedger} from './ledger.mjs';

export const VERIFICATION_MODES = ['local_and_ci', 'ci_only', 'ci_and_managed_vm', 'not_applicable'];
export const REVIEW_GATE_MODES = ['gate1_and_gate2', 'gate2_only', 'off'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateVerificationPolicy(policy) {
  if (policy === undefined) return;
  if (!isPlainObject(policy) || !VERIFICATION_MODES.includes(policy.mode)) {
    throw Error(`verification_policy.mode must be one of: ${VERIFICATION_MODES.join(', ')}`);
  }
}

function validateApprovalBoundaries(boundaries) {
  if (boundaries === undefined) return;
  if (!isPlainObject(boundaries) || !Array.isArray(boundaries.categories) ||
      !boundaries.categories.every(c => typeof c === 'string' && c.trim())) {
    throw Error('approval_boundaries requires a categories array of non-empty strings');
  }
}

function validateFeatures(features, roles) {
  if (features === undefined) return;
  if (!isPlainObject(features)) throw Error('features must be an object');

  if (features.repair_check !== undefined &&
      (!isPlainObject(features.repair_check) || typeof features.repair_check.enabled !== 'boolean')) {
    throw Error('features.repair_check.enabled must be a boolean');
  }

  if (features.decision_recheck !== undefined &&
      (!isPlainObject(features.decision_recheck) || typeof features.decision_recheck.enabled !== 'boolean')) {
    throw Error('features.decision_recheck.enabled must be a boolean');
  }

  if (features.quality_challenge !== undefined &&
      (!isPlainObject(features.quality_challenge) || typeof features.quality_challenge.enabled !== 'boolean')) {
    throw Error('features.quality_challenge.enabled must be a boolean');
  }

  if (features.quality_playbook !== undefined &&
      (!isPlainObject(features.quality_playbook) || typeof features.quality_playbook.enabled !== 'boolean')) {
    throw Error('features.quality_playbook.enabled must be a boolean');
  }

  if (features.review_gate !== undefined) {
    if (!isPlainObject(features.review_gate) || !REVIEW_GATE_MODES.includes(features.review_gate.mode)) {
      throw Error(`features.review_gate.mode must be one of: ${REVIEW_GATE_MODES.join(', ')}`);
    }
  }

  for (const role of ['discovery', 'maintenance', 'hub_inbox_clarity', 'hub_inbox_batch_cards']) {
    const entry = features[role];
    if (entry === undefined) continue;
    if (!isPlainObject(entry) || typeof entry.enabled !== 'boolean') {
      throw Error(`features.${role} must be an object with a boolean enabled flag`);
    }
    if (role === 'hub_inbox_batch_cards') {
      if (entry.batch_size !== undefined &&
          (!Number.isInteger(entry.batch_size) || entry.batch_size < 1 || entry.batch_size > 5)) {
        throw Error('features.hub_inbox_batch_cards.batch_size must be an integer between 1 and 5');
      }
      if (entry.auto_top_up !== undefined && typeof entry.auto_top_up !== 'boolean') {
        throw Error('features.hub_inbox_batch_cards.auto_top_up must be a boolean');
      }
    }
    if (!['hub_inbox_clarity', 'hub_inbox_batch_cards'].includes(role) && entry.enabled && !roles[role]) {
      throw Error(`Enabled features.${role} requires roles.${role} thread binding`);
    }
  }

  if (features.side_chat_group !== undefined) {
    const g = features.side_chat_group;
    if (!isPlainObject(g) || typeof g.id !== 'string' || !g.id.trim() ||
        typeof g.name !== 'string' || !g.name.trim()) {
      throw Error('features.side_chat_group requires non-empty string id and name (e.g. "<Project> Chats")');
    }
    if (g.pinned !== undefined && typeof g.pinned !== 'boolean') {
      throw Error('features.side_chat_group.pinned must be a boolean');
    }
  }

  if (features.hub_group !== undefined) {
    const g = features.hub_group;
    if (!isPlainObject(g) || typeof g.id !== 'string' || !g.id.trim() ||
        typeof g.name !== 'string' || !g.name.trim()) {
      throw Error('features.hub_group requires non-empty string id and name (e.g. "Hubs")');
    }
    if (g.pinned !== undefined && typeof g.pinned !== 'boolean') {
      throw Error('features.hub_group.pinned must be a boolean');
    }
  }

  if (features.standing_services !== undefined) {
    if (!isPlainObject(features.standing_services)) {
      throw Error('features.standing_services must be an object');
    }
    for (const [service, entry] of Object.entries(features.standing_services)) {
      if (!isPlainObject(entry) || typeof entry.enabled !== 'boolean') {
        throw Error(`features.standing_services.${service} must be an object with a boolean enabled flag`);
      }
      // daily_standup can run directly on the unified hub without a separate thread binding.
      if (entry.enabled && service !== 'daily_standup' && !roles[service]) {
        throw Error(`Enabled standing service "${service}" requires roles.${service} thread binding`);
      }
    }
  }
}

function validateSetupInterview(interview) {
  if (interview === undefined) return;
  if (!isPlainObject(interview) || typeof interview.completed !== 'boolean') {
    throw Error('setup_interview must be an object with a boolean completed flag');
  }
  if (interview.preset !== undefined && (typeof interview.preset !== 'string' || !interview.preset.trim())) {
    throw Error('setup_interview.preset must be a non-empty string when provided');
  }
}

export function initInstance(root, spec, {requiredProfile = null} = {}) {
  if (!isPlainObject(spec)) throw Error('Instance spec must be a JSON object');
  const config = {
    backend: 't3-native',
    domain_profile: requiredProfile ?? 'code',
    control_plane: {execution: 't3_native'},
    attention: {decision_location: 'decision_report_inbox'},
    ...spec
  };
  config.task_prefix=taskPrefix(config);
  config.task_number_cutover=new Date().toISOString();
  const profile = domainProfile(config);
  if (requiredProfile && profile !== requiredProfile) {
    throw Error(`init-${requiredProfile} requires a ${requiredProfile} T3-native configuration`);
  }
  if (config.backend !== 't3-native' || config.control_plane?.execution !== 't3_native') {
    throw Error('T3-native initialization requires backend "t3-native" and control_plane.execution "t3_native"');
  }
  const roles = roleBindings(config);
  if (Object.values(roles).some(id => typeof id !== 'string' || !id.trim()) ||
      !roles.main || roles.main !== roles.decision_report_inbox) {
    throw Error('Bind service thread IDs and a unified main / decision_report_inbox hub');
  }
  validateVerificationPolicy(config.verification_policy);
  validateApprovalBoundaries(config.approval_boundaries);
  validateFeatures(config.features, roles);
  config.features = {
    repair_check: {enabled: true},
    decision_recheck: {enabled: true},
    quality_playbook: {enabled: true},
    hub_inbox_clarity: {enabled: true},
    hub_inbox_batch_cards: {enabled: true, batch_size: 3, auto_top_up: true},
    ...config.features
  };
  config.features.quality_challenge = config.features.quality_playbook.enabled &&
    config.features.quality_challenge?.enabled !== false
    ? {enabled:true, enabled_at:new Date().toISOString()} : {enabled:false};
  validateSetupInterview(config.setup_interview);

  const db = 't3-workflow.sqlite', inbox = 'decision-inbox.json', manifest = 't3-workflow.json';
  mkdirSync(root, {recursive: true, mode: 0o700});
  for (const name of [manifest, inbox, db, db + '-journal', db + '-wal', db + '-shm']) {
    if (lstatSync(join(root, name), {throwIfNoEntry: false})) {
      throw Error(`Refusing to overwrite existing ${name}`);
    }
  }

  const stage = mkdtempSync(join(root, '.init-t3-'));
  const write = (name, data) => writeFileSync(join(stage, name), JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
  const published = [];
  try {
    decisionGates(config);
    write(manifest, config);
    write(inbox, {
      schema_version: 2,
      updated_at: null,
      active_item: null,
      open_decisions: [],
      pending_completions: [],
      recent_forwarded: [],
      recent_settled: []
    });
    new T3NativeLedger(stage).close();
    // Publish the configuration last. Exclusive links also protect concurrent installs.
    for (const name of [db, inbox, manifest]) {
      const path = join(root, name);
      linkSync(join(stage, name), path);
      published.push(path);
    }
    const enabled_services = [
      ...(config.features?.discovery?.enabled ? ['discovery'] : []),
      ...(config.features?.maintenance?.enabled ? ['maintenance'] : []),
      ...Object.entries(config.features?.standing_services ?? {})
        .filter(([, v]) => v?.enabled)
        .map(([k]) => k)
    ];
    return {
      initialized: true,
      instance: root,
      domain_profile: profile,
      role_topology: 'unified_hub',
      enabled_services,
      setup_interview_completed: config.setup_interview?.completed === true
    };
  } catch (error) {
    for (const path of published.reverse()) rmSync(path, {force: true});
    throw error;
  } finally {
    rmSync(stage, {recursive: true, force: true});
  }
}
