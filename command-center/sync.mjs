import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {extractStandingServiceIds} from '../guards/blocked-tasks.mjs';
import {validateAndSanitizeDashboard} from './dashboard-schema.mjs';

const MAX_SSH_BUFFER_BYTES = 6 * 1024 * 1024;
const MAX_LOCAL_JSON_BYTES = 8 * 1024 * 1024;
const MAX_POLICY_JSON_BYTES = 2 * 1024 * 1024;
const SSH_TIMEOUT_MS = 15_000;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sha256Hex(v) {
  return createHash('sha256').update(String(v)).digest('hex');
}

function defaultRunSsh(args, stdinText) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('ssh', args, {stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '';
    let bytes = 0;
    let settled = false;
    const finish = (err, out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise({stdout: out});
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(new Error('ssh_timeout'));
    }, SSH_TIMEOUT_MS);

    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_SSH_BUFFER_BYTES) {
        try { child.kill('SIGKILL'); } catch {}
        finish(new Error('ssh_output_exceeded'));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', () => {});
    child.on('error', err => finish(err));
    child.on('close', code => {
      if (code === 0) finish(null, stdout);
      else finish(new Error(`ssh_exit_${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText, 'utf8');
  });
}

function readOptionalJsonStrict(filePath, maxBytes = MAX_LOCAL_JSON_BYTES) {
  if (!filePath || !existsSync(filePath)) return {present: false, err: null, data: null};
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return {present: true, err: 'not_a_file', data: null};
    if (st.size > maxBytes) return {present: true, err: 'oversized', data: null};
    return {present: true, err: null, data: JSON.parse(readFileSync(filePath, 'utf8'))};
  } catch {
    return {present: true, err: 'parse_error', data: null};
  }
}

export function validateRawInboxStructure(raw) {
  if (!isPlainObject(raw)) return {ok: false, reason: 'inbox_not_object'};
  for (const key of ['open_decisions', 'pending_completions']) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      if (!Array.isArray(raw[key])) return {ok: false, reason: `${key}_not_array`};
      for (const item of raw[key]) {
        if (!isPlainObject(item)) return {ok: false, reason: `${key}_item_not_object`};
      }
    }
  }
  if (raw.active_batch !== undefined && raw.active_batch !== null && !Array.isArray(raw.active_batch)) {
    return {ok: false, reason: 'active_batch_not_array'};
  }
  if (raw.active_item !== undefined && raw.active_item !== null) {
    const validItem = (typeof raw.active_item === 'string' && raw.active_item.trim().length > 0) || isPlainObject(raw.active_item);
    if (!validItem) return {ok: false, reason: 'active_item_invalid'};
  }
  return {ok: true, reason: null};
}

function validateExcludeIdsList(rawList) {
  if (rawList === undefined) return {ok: true, ids: []};
  if (!Array.isArray(rawList)) return {ok: false, ids: []};
  const ids = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string' || !entry.trim()) return {ok: false, ids: []};
    ids.push(entry.trim().toUpperCase());
  }
  return {ok: true, ids};
}

export function buildProjectPolicy(project, {dashCfgRes = {present: false}, workflowCfgRes = {present: false}} = {}) {
  const excludeSet = new Set();
  const standingSet = new Set();
  let policyError = null;

  const cfgExcl = validateExcludeIdsList(project?.exclude_ids);
  if (!cfgExcl.ok) {
    policyError = 'invalid_project_exclude_ids';
  } else {
    for (const id of cfgExcl.ids) excludeSet.add(id);
  }

  if (dashCfgRes?.present) {
    if (dashCfgRes.err || !isPlainObject(dashCfgRes.data)) {
      policyError = policyError ?? 'invalid_dashboard_config';
    } else {
      const fileExcl = validateExcludeIdsList(dashCfgRes.data.exclude_ids);
      if (!fileExcl.ok) {
        policyError = policyError ?? 'invalid_dashboard_config';
      } else {
        for (const id of fileExcl.ids) excludeSet.add(id);
      }
    }
  }

  if (typeof project?.hub_thread_id === 'string' && project.hub_thread_id.trim()) {
    standingSet.add(project.hub_thread_id.trim());
  }
  if (Array.isArray(project?.standing_thread_ids)) {
    for (const tid of project.standing_thread_ids) {
      if (typeof tid === 'string' && tid.trim()) standingSet.add(tid.trim());
    }
  }

  if (workflowCfgRes?.present) {
    if (workflowCfgRes.err || !isPlainObject(workflowCfgRes.data)) {
      policyError = policyError ?? 'invalid_workflow_config';
    } else {
      for (const tid of extractStandingServiceIds(workflowCfgRes.data)) {
        standingSet.add(tid);
      }
    }
  }

  // The default freeform chat is excluded from worker sweeps but may
  // participate in progress tracking if it really belongs to Chats.
  const chat_service_ids = [...standingSet].sort();
  const rawGroup = workflowCfgRes?.data?.features?.side_chat_group ?? workflowCfgRes?.data?.side_chat_group;
  const chat_group_id = typeof rawGroup?.id === 'string' ? rawGroup.id.trim() : '';
  if (typeof project?.side_chat_thread_id === 'string' && project.side_chat_thread_id.trim()) {
    standingSet.add(project.side_chat_thread_id.trim());
  }
  const exclude_ids = [...excludeSet].sort();
  const standing_thread_ids = [...standingSet].sort();
  const native_project_id = typeof project?.project_id === 'string' ? project.project_id.trim() : '';
  const rawEnvId = project?.remote_environment_id ?? project?.environment_id;
  const native_environment_id = typeof rawEnvId === 'string' ? rawEnvId.trim() : '';
  // Only the Hub bound to this native project can receive an investigation.
  const config = workflowCfgRes?.data;
  const roleId = r => typeof r === 'string' ? r : r?.thread_id;
  const hub = project?.hub_thread_id;
  const review_hub_id = hub && native_project_id && config?.project_id === native_project_id &&
    roleId(config.roles?.main) === hub && roleId(config.roles?.decision_report_inbox) === hub ? hub : null;
  const policy_hash = sha256Hex(JSON.stringify({
    review_hub_id,
    native_project_id,
    native_environment_id,
    exclude_ids,
    standing_thread_ids,
    policy_error: policyError
  }));
  return {
    review_hub_id,
    native_project_id,
    native_environment_id,
    exclude_ids,
    standing_thread_ids,
    policy_hash,
    chat_group_id,
    chat_service_ids,
    policy_error: policyError
  };
}

function trimInboxForSnapshot(inbox) {
  if (!isPlainObject(inbox)) return inbox;
  return {
    schema_version: inbox.schema_version ?? 2,
    ...(inbox.web_reports !== undefined ? {web_reports: inbox.web_reports} : {}),
    ...(Array.isArray(inbox.recent_completions) ? {
      recent_completions: inbox.recent_completions.filter(r => r?.authenticated_intake === true)
    } : {}),
    updated_at: inbox.updated_at ?? null,
    active_item: inbox.active_item ?? null,
    active_batch: Array.isArray(inbox.active_batch) ? inbox.active_batch : [],
    open_decisions: Array.isArray(inbox.open_decisions) ? inbox.open_decisions : [],
    pending_completions: Array.isArray(inbox.pending_completions) ? inbox.pending_completions : []
  };
}

export function validateProjectConfigPolicy(project) {
  const nativeProjId = typeof project?.project_id === 'string' ? project.project_id.trim() : '';
  if (!nativeProjId) {
    return {
      ok: false,
      errorCode: 'missing_project_id',
      policy: buildProjectPolicy(project, {
        dashCfgRes: {present: true, err: 'missing_project_id'},
        workflowCfgRes: {present: false}
      })
    };
  }
  const instDir = typeof project?.instance_dir === 'string' ? project.instance_dir.trim() : '';
  if (!instDir) {
    return {
      ok: false,
      errorCode: 'instance_dir_missing',
      policy: buildProjectPolicy(project, {
        dashCfgRes: {present: true, err: 'instance_dir_missing'},
        workflowCfgRes: {present: false}
      })
    };
  }
  if (project?.host === 'ssh' && !(typeof project?.ssh_host === 'string' && project.ssh_host.trim())) {
    return {
      ok: false,
      errorCode: 'ssh_host_missing',
      policy: buildProjectPolicy(project, {
        dashCfgRes: {present: true, err: 'ssh_host_missing'},
        workflowCfgRes: {present: false}
      })
    };
  }
  const cfgExcl = validateExcludeIdsList(project?.exclude_ids);
  if (!cfgExcl.ok) {
    return {
      ok: false,
      errorCode: 'invalid_project_exclude_ids',
      policy: buildProjectPolicy(project)
    };
  }
  return {ok: true, errorCode: null, exclude_ids: cfgExcl.ids};
}

export function reconcileInvalidProjectConfigs(projects, store) {
  const invalidated = [];
  for (const p of projects || []) {
    const check = validateProjectConfigPolicy(p);
    if (!check.ok) {
      const syncSeq = typeof store.beginProjectSync === 'function' ? store.beginProjectSync(p.id) : null;
      store.saveProjectSnapshot(p.id, {syncError: check.errorCode, policy: check.policy, syncSeq});
      if (typeof store.reconcileWaitingPolicy === 'function') {
        store.reconcileWaitingPolicy(p.id, check.policy);
      }
      invalidated.push({project_id: p.id, error: check.errorCode});
    }
  }
  return invalidated;
}

export function syncLocalProject(project) {
  const cfgCheck = validateProjectConfigPolicy(project);
  if (!cfgCheck.ok) {
    return {ok: false, errorCode: cfgCheck.errorCode, policy: cfgCheck.policy};
  }
  const instDir = project.instance_dir.trim();
  if (!existsSync(instDir) || !statSync(instDir).isDirectory()) {
    return {
      ok: false,
      errorCode: 'instance_dir_missing',
      policy: buildProjectPolicy(project, {
        dashCfgRes: {present: true, err: 'instance_dir_missing'},
        workflowCfgRes: {present: false}
      })
    };
  }
  const inboxPath = join(instDir, 'decision-inbox.json');
  const statePath = join(instDir, 'web-submission-state.json');
  const dashPath = project.dashboard_path ?? join(instDir, 'dashboard.json');
  const dashCfgPath = join(instDir, 'dashboard-config.json');
  const workflowCfgPath = join(instDir, 't3-workflow.json');

  const dashCfgRes = readOptionalJsonStrict(dashCfgPath, MAX_POLICY_JSON_BYTES);
  const workflowCfgRes = readOptionalJsonStrict(workflowCfgPath, MAX_POLICY_JSON_BYTES);
  const policy = buildProjectPolicy(project, {dashCfgRes, workflowCfgRes});

  const inboxRes = readOptionalJsonStrict(inboxPath, MAX_LOCAL_JSON_BYTES);
  if (!inboxRes.present) {
    return {ok: false, errorCode: 'inbox_missing', policy};
  }
  if (inboxRes.err) {
    return {ok: false, errorCode: `inbox_${inboxRes.err}`, policy};
  }
  const structCheck = validateRawInboxStructure(inboxRes.data);
  if (!structCheck.ok) {
    return {ok: false, errorCode: 'invalid_inbox_structure', policy};
  }

  const qa = readOptionalJsonStrict(join(instDir,'web-card-qa.json'),256 * 1024);
  const stateRes = readOptionalJsonStrict(statePath, MAX_LOCAL_JSON_BYTES);
  const dashRes = readOptionalJsonStrict(dashPath, MAX_LOCAL_JSON_BYTES);
  let dashboard = null;
  if (dashRes.present && !dashRes.err) {
    const val = validateAndSanitizeDashboard(dashRes.data);
    if (val.ok) dashboard = val.dashboard;
  }
  return {
    ok: true,
    inbox: trimInboxForSnapshot(inboxRes.data),
    cardQA: qa.data, qaError: qa.err || (qa.present && !qa.data ? 'invalid_qa_file' : null),
    webState: stateRes.present && !stateRes.err
      ? stateRes.data
      : {schema_version: 1, claims: {}, receipts: {}, seen_submissions: {}},
    webStateSynced: !stateRes.err,
    dashboard,
    policy
  };
}

const PROJECT_SYNC_LOCKS = new WeakMap();
const FALLBACK_SYNC_LOCKS = new Map();

/**
 * Serializes overlapping remote/local read + commit cycles per `(store, projectId)`
 * using lexicographical lock acquisition order (deadlock-free for multi-project SSH
 * batches) so an earlier-issued sync can NEVER observe newer state than a later-issued
 * sync and get overwritten by it.
 */
export async function withProjectSyncLocks(store, projectIds, fn) {
  const ids = [...new Set((projectIds || []).filter(Boolean))].sort();
  if (ids.length === 0) return fn();
  let lockMap;
  if (store && typeof store === 'object') {
    lockMap = PROJECT_SYNC_LOCKS.get(store);
    if (!lockMap) {
      lockMap = new Map();
      PROJECT_SYNC_LOCKS.set(store, lockMap);
    }
  } else {
    lockMap = FALLBACK_SYNC_LOCKS;
  }
  const acquireNext = async idx => {
    if (idx >= ids.length) return fn();
    const id = ids[idx];
    const prev = lockMap.get(id) ?? Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const chain = prev.catch(() => {}).then(() => gate);
    lockMap.set(id, chain);
    await prev.catch(() => {});
    try {
      return await acquireNext(idx + 1);
    } finally {
      release();
      if (lockMap.get(id) === chain) lockMap.delete(id);
    }
  };
  return acquireNext(0);
}

/**
 * Fetches allowlisted JSON snapshots and policy files for all projects sharing
 * an SSH host in a single hardened, non-interactive SSH call
 * (`StrictHostKeyChecking=yes`, `IdentitiesOnly=yes`, fixed Python reader,
 * bounded timeout & output, distinguishing missing vs oversized/malformed files).
 */
export async function syncSshHostProjects(sshHost, projects, {runSsh = defaultRunSsh} = {}) {
  const results = new Map();
  const validHost = typeof sshHost === 'string' && sshHost.trim().length > 0;
  const validProjects = [];
  for (const p of projects) {
    const cfgCheck = validateProjectConfigPolicy(p);
    if (!cfgCheck.ok) {
      results.set(p.id, {ok: false, errorCode: cfgCheck.errorCode, policy: cfgCheck.policy});
      continue;
    }
    if (!validHost) {
      results.set(p.id, {
        ok: false,
        errorCode: 'ssh_host_missing',
        policy: buildProjectPolicy(p, {
          dashCfgRes: {present: true, err: 'ssh_host_missing'},
          workflowCfgRes: {present: false}
        })
      });
      continue;
    }
    validProjects.push({...p, instance_dir: p.instance_dir.trim()});
  }
  if (validProjects.length === 0) return results;

  const requestSpecs = validProjects.map(p => ({
    id: p.id,
    instance_dir: p.instance_dir,
    inbox: join(p.instance_dir, 'decision-inbox.json'),
    card_qa: join(p.instance_dir,'web-card-qa.json'),
    web_state: join(p.instance_dir, 'web-submission-state.json'),
    dashboard: p.dashboard_path ?? join(p.instance_dir, 'dashboard.json'),
    dashboard_config: join(p.instance_dir, 'dashboard-config.json'),
    workflow_config: join(p.instance_dir, 't3-workflow.json')
  }));

  // Fixed script reads JSON file specs from stdin; explicitly reports present vs
  // missing vs oversized/parse_error so policy files NEVER silently degrade on error,
  // and validates raw inbox queue shapes before trimming historical arrays.
  const remotePy = [
    'import json, os, sys',
    'MAX_BYTES = 8 * 1024 * 1024',
    'MAX_POLICY_BYTES = 2 * 1024 * 1024',
    'INBOX_KEYS = ("schema_version", "updated_at", "active_item", "active_batch", "open_decisions", "pending_completions", "web_reports")',
    'specs = json.load(sys.stdin)',
    'out = {}',
    'for s in specs:',
    '  inst = s.get("instance_dir")',
    '  if not inst or not os.path.isdir(inst):',
    '    out[s["id"]] = {"ok": False, "instance_dir_missing": True}',
    '    continue',
    '  rec = {"ok": True}',
    '  for k in ("inbox", "card_qa", "web_state", "dashboard", "dashboard_config", "workflow_config"):',
    '    p = s.get(k)',
    '    limit = MAX_POLICY_BYTES if k in ("dashboard_config", "workflow_config") else MAX_BYTES',
    '    if k == "card_qa": limit = 256 * 1024',
    '    if not p or not os.path.exists(p):',
    '      rec[k] = None; rec[k + "_present"] = False',
    '      continue',
    '    rec[k + "_present"] = True',
    '    if not os.path.isfile(p):',
    '      rec[k] = None; rec[k + "_err"] = "not_a_file"',
    '      continue',
    '    if os.path.getsize(p) > limit:',
    '      rec[k] = None; rec[k + "_err"] = "oversized"',
    '      continue',
    '    try:',
    '      with open(p, "r", encoding="utf-8") as f: data = json.load(f)',
    '      if k == "inbox":',
    '        if not isinstance(data, dict):',
    '          rec[k] = None; rec[k + "_err"] = "invalid_inbox_structure"; continue',
    '        bad = False',
    '        for qk in ("open_decisions", "pending_completions"):',
    '          if qk in data:',
    '            qv = data.get(qk)',
    '            if not isinstance(qv, list) or any(not isinstance(it, dict) for it in qv):',
    '              bad = True; break',
    '        if not bad and data.get("active_batch") is not None and not isinstance(data.get("active_batch"), list):',
    '          bad = True',
    '        if not bad and data.get("active_item") is not None:',
    '          ai = data.get("active_item")',
    '          if not (isinstance(ai, dict) or (isinstance(ai, str) and ai.strip())):',
    '            bad = True',
    '        if bad:',
    '          rec[k] = None; rec[k + "_err"] = "invalid_inbox_structure"; continue',
    '        recent = data.get("recent_completions")',
    '        data = {ik: data.get(ik) for ik in INBOX_KEYS if ik in data}',
    '        if isinstance(recent, list):',
    '          data["recent_completions"] = [r for r in recent if isinstance(r, dict) and r.get("authenticated_intake") is True]',
    '      elif k == "dashboard_config":',
    '        if not isinstance(data, dict):',
    '          rec[k] = None; rec[k + "_err"] = "not_object"; continue',
    '        data = {"exclude_ids": data["exclude_ids"]} if "exclude_ids" in data else {}',
    '      elif k == "workflow_config":',
    '        if not isinstance(data, dict):',
    '          rec[k] = None; rec[k + "_err"] = "not_object"; continue',
    '        wk = ("project_id", "roles", "services", "service_authorizations", "standing_services", "standing_service_thread_ids", "model_policy")',
    '        features = data.get("features")',
    '        group = features.get("side_chat_group") if isinstance(features, dict) else None',
    '        if group is None: group = data.get("side_chat_group")',
    '        data = {x: data.get(x) for x in wk if x in data}',
    '        if isinstance(group, dict): data["side_chat_group"] = {"id": group.get("id")}',
    '      rec[k] = data',
    '    except Exception:',
    '      rec[k] = None; rec[k + "_err"] = "parse_error"',
    '  out[s["id"]] = rec',
    // Protect the decision and receipt path from an oversized report backlog.
    'encoded = json.dumps(out, separators=(",", ":"))',
    'if len(encoded) > 6 * 1024 * 1024:',
    '  for rec in out.values():',
    '    if rec.pop("card_qa", None) is not None: rec["card_qa_err"] = "qa_backlog_oversized"',
    '  encoded = json.dumps(out, separators=(",", ":"))',
    'if len(encoded) > 6 * 1024 * 1024:',
    '  for rec in out.values():',
    '    inbox = rec.get("inbox")',
    '    if isinstance(inbox, dict) and (inbox.get("recent_completions") or inbox.get("web_reports")):',
    '      inbox.pop("recent_completions", None)',
    '      inbox.pop("web_reports", None)',
    '      inbox["report_error"] = "report_backlog_oversized"',
    '  encoded = json.dumps(out, separators=(",", ":"))',
    'sys.stdout.write(encoded)'
  ].join('\n');
  const remotePyB64 = Buffer.from(remotePy, 'utf8').toString('base64');
  const remoteCmd = `python3 -c "import base64;exec(base64.b64decode('${remotePyB64}'))"`;

  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'IdentitiesOnly=yes',
    '--',
    sshHost,
    remoteCmd
  ];

  try {
    const {stdout} = await runSsh(args, JSON.stringify(requestSpecs));
    const parsed = JSON.parse(stdout);
    for (const p of validProjects) {
      const rec = parsed[p.id];
      if (!rec) {
        results.set(p.id, {ok: false, errorCode: 'remote_inbox_read_failed', policy: buildProjectPolicy(p, {dashCfgRes: {present: true, err: 'ssh_missing_record'}, workflowCfgRes: {present: false}})});
        continue;
      }
      if (rec.instance_dir_missing) {
        results.set(p.id, {ok: false, errorCode: 'instance_dir_missing', policy: buildProjectPolicy(p, {dashCfgRes: {present: true, err: 'instance_dir_missing'}, workflowCfgRes: {present: false}})});
        continue;
      }
      const dashCfgRes = {
        present: Boolean(rec.dashboard_config_present),
        err: rec.dashboard_config_err ?? null,
        data: rec.dashboard_config ?? null
      };
      const workflowCfgRes = {
        present: Boolean(rec.workflow_config_present),
        err: rec.workflow_config_err ?? null,
        data: rec.workflow_config ?? null
      };
      const policy = buildProjectPolicy(p, {dashCfgRes, workflowCfgRes});

      if (!rec.inbox || rec.inbox_err) {
        const errCode = rec.inbox_err === 'invalid_inbox_structure'
          ? 'invalid_inbox_structure'
          : 'remote_inbox_read_failed';
        results.set(p.id, {ok: false, errorCode: errCode, policy});
        continue;
      }
      const structCheck = validateRawInboxStructure(rec.inbox);
      if (!structCheck.ok) {
        results.set(p.id, {ok: false, errorCode: 'invalid_inbox_structure', policy});
        continue;
      }
      let dashboard = null;
      if (rec.dashboard && !rec.dashboard_err) {
        const val = validateAndSanitizeDashboard(rec.dashboard);
        if (val.ok) dashboard = val.dashboard;
      }
      results.set(p.id, {
        ok: true,
        inbox: rec.inbox,
        cardQA: rec.card_qa, qaError: rec.card_qa_err || (rec.card_qa_present && !rec.card_qa ? 'invalid_qa_file' : null),
        webState: rec.web_state && !rec.web_state_err
          ? rec.web_state
          : {schema_version: 1, claims: {}, receipts: {}, seen_submissions: {}},
        webStateSynced: !rec.web_state_err,
        dashboard,
        policy
      });
    }
  } catch {
    for (const p of validProjects) {
      results.set(p.id, {
        ok: false,
        errorCode: 'ssh_unreachable',
        policy: buildProjectPolicy(p, {dashCfgRes: {present: true, err: 'ssh_unreachable'}, workflowCfgRes: {present: false}})
      });
    }
  }
  return results;
}

export async function syncSingleProject(project, {runSsh = defaultRunSsh} = {}) {
  if (project.host === 'ssh') {
    const map = await syncSshHostProjects(project.ssh_host, [project], {runSsh});
    return map.get(project.id) ?? {
      ok: false,
      errorCode: 'ssh_unreachable',
      policy: buildProjectPolicy(project, {dashCfgRes: {present: true, err: 'ssh_unreachable'}, workflowCfgRes: {present: false}})
    };
  }
  try {
    return syncLocalProject(project);
  } catch {
    return {
      ok: false,
      errorCode: 'local_read_failed',
      policy: buildProjectPolicy(project, {dashCfgRes: {present: true, err: 'local_read_failed'}, workflowCfgRes: {present: false}})
    };
  }
}

export async function syncAllProjects(projects, store, {runSsh = defaultRunSsh} = {}) {
  const localProjects = projects.filter(p => p.host !== 'ssh');
  const sshGroups = new Map();
  for (const p of projects.filter(p => p.host === 'ssh')) {
    const list = sshGroups.get(p.ssh_host) ?? [];
    list.push(p);
    sshGroups.set(p.ssh_host, list);
  }

  const summary = [];
  for (const p of localProjects) {
    // Synchronous critical section (zero awaits): strictly atomic on single-threaded JS!
    const syncSeq = typeof store.beginProjectSync === 'function' ? store.beginProjectSync(p.id) : null;
    try {
      const res = syncLocalProject(p);
      const saveRes = res.ok
        ? store.saveProjectSnapshot(p.id, {...res, syncSeq})
        : store.saveProjectSnapshot(p.id, {syncError: res.errorCode, policy: res.policy, syncSeq});
      if (saveRes?.superseded) {
        summary.push({project_id: p.id, ok: false, error: 'sync_superseded'});
        continue;
      }
      if (res.policy && typeof store.reconcileWaitingPolicy === 'function') {
        store.reconcileWaitingPolicy(p.id, res.policy);
      }
      summary.push(res.ok ? {project_id: p.id, ok: true} : {project_id: p.id, ok: false, error: res.errorCode});
    } catch {
      const failPolicy = buildProjectPolicy(p, {dashCfgRes: {present: true, err: 'local_read_failed'}, workflowCfgRes: {present: false}});
      const saveRes = store.saveProjectSnapshot(p.id, {syncError: 'local_read_failed', policy: failPolicy, syncSeq});
      if (!saveRes?.superseded && typeof store.reconcileWaitingPolicy === 'function') {
        store.reconcileWaitingPolicy(p.id, failPolicy);
      }
      summary.push({project_id: p.id, ok: false, error: 'local_read_failed'});
    }
  }

  await Promise.all([...sshGroups.entries()].map(async ([sshHost, list]) => {
    // Immediately invalidate any misconfigured SSH projects BEFORE awaiting remote SSH for sibling projects!
    const validList = [];
    for (const p of list) {
      const cfgCheck = validateProjectConfigPolicy(p);
      if (!cfgCheck.ok) {
        const syncSeq = typeof store.beginProjectSync === 'function' ? store.beginProjectSync(p.id) : null;
        const saveRes = store.saveProjectSnapshot(p.id, {syncError: cfgCheck.errorCode, policy: cfgCheck.policy, syncSeq});
        if (!saveRes?.superseded && typeof store.reconcileWaitingPolicy === 'function') {
          store.reconcileWaitingPolicy(p.id, cfgCheck.policy);
        }
        summary.push({project_id: p.id, ok: false, error: cfgCheck.errorCode});
      } else {
        validList.push(p);
      }
    }
    if (validList.length === 0) return;

    await withProjectSyncLocks(store, validList.map(p => p.id), async () => {
      const seqById = new Map(validList.map(p => [p.id, typeof store.beginProjectSync === 'function' ? store.beginProjectSync(p.id) : null]));
      let map;
      try {
        map = await syncSshHostProjects(sshHost, validList, {runSsh});
      } catch {
        map = new Map();
      }
      for (const p of validList) {
        const syncSeq = seqById.get(p.id) ?? null;
        const res = map.get(p.id) ?? {
          ok: false,
          errorCode: 'ssh_unreachable',
          policy: buildProjectPolicy(p, {dashCfgRes: {present: true, err: 'ssh_unreachable'}, workflowCfgRes: {present: false}})
        };
        const saveRes = res.ok
          ? store.saveProjectSnapshot(p.id, {...res, syncSeq})
          : store.saveProjectSnapshot(p.id, {syncError: res.errorCode, policy: res.policy ?? undefined, syncSeq});
        if (saveRes?.superseded) {
          summary.push({project_id: p.id, ok: false, error: 'sync_superseded'});
          continue;
        }
        if (res.policy && typeof store.reconcileWaitingPolicy === 'function') {
          store.reconcileWaitingPolicy(p.id, res.policy);
        }
        summary.push(res.ok ? {project_id: p.id, ok: true} : {project_id: p.id, ok: false, error: res.errorCode});
      }
    });
  }));

  return summary;
}
