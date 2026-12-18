import {spawn} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {validateAndSanitizeDashboard} from './dashboard-schema.mjs';

const MAX_SSH_BUFFER_BYTES = 4 * 1024 * 1024;
const SSH_TIMEOUT_MS = 15_000;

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

function readOptionalJson(filePath) {
  if (!filePath || !existsSync(filePath)) return {present: false, data: null};
  return {present: true, data: JSON.parse(readFileSync(filePath, 'utf8'))};
}

function trimInboxForSnapshot(inbox) {
  if (!inbox || typeof inbox !== 'object') return inbox;
  return {
    schema_version: inbox.schema_version ?? 2,
    updated_at: inbox.updated_at ?? null,
    active_item: inbox.active_item ?? null,
    active_batch: Array.isArray(inbox.active_batch) ? inbox.active_batch : [],
    open_decisions: Array.isArray(inbox.open_decisions) ? inbox.open_decisions : [],
    pending_completions: Array.isArray(inbox.pending_completions) ? inbox.pending_completions : []
  };
}

export function syncLocalProject(project) {
  const inboxPath = join(project.instance_dir, 'decision-inbox.json');
  const statePath = join(project.instance_dir, 'web-submission-state.json');
  const dashPath = project.dashboard_path ?? join(project.instance_dir, 'dashboard.json');

  const inboxRes = readOptionalJson(inboxPath);
  if (!inboxRes.present) {
    return {ok: false, errorCode: 'inbox_missing'};
  }
  const stateRes = readOptionalJson(statePath);
  const dashRes = readOptionalJson(dashPath);
  let dashboard = null;
  if (dashRes.present) {
    const val = validateAndSanitizeDashboard(dashRes.data);
    if (val.ok) dashboard = val.dashboard;
  }
  return {
    ok: true,
    inbox: trimInboxForSnapshot(inboxRes.data),
    webState: stateRes.present ? stateRes.data : {schema_version: 1, claims: {}, receipts: {}, seen_submissions: {}},
    webStateSynced: true,
    dashboard
  };
}

/**
 * Fetches allowlisted JSON snapshots for all projects sharing an SSH host in a
 * single hardened, non-interactive SSH call (`StrictHostKeyChecking=yes`,
 * `IdentitiesOnly=yes`, fixed Python reader, bounded timeout & output).
 */
export async function syncSshHostProjects(sshHost, projects, {runSsh = defaultRunSsh} = {}) {
  const requestSpecs = projects.map(p => ({
    id: p.id,
    inbox: join(p.instance_dir, 'decision-inbox.json'),
    web_state: join(p.instance_dir, 'web-submission-state.json'),
    dashboard: p.dashboard_path ?? join(p.instance_dir, 'dashboard.json')
  }));

  // Fixed script reads JSON file specs from stdin; trims historical inbox arrays
  // before transferring so multi-MB resolved_history never bloats SSH or SQLite.
  const remotePy = [
    'import json, os, sys',
    'MAX_BYTES = 8 * 1024 * 1024',
    'INBOX_KEYS = ("schema_version", "updated_at", "active_item", "active_batch", "open_decisions", "pending_completions")',
    'specs = json.load(sys.stdin)',
    'out = {}',
    'for s in specs:',
    '  rec = {"ok": True}',
    '  for k in ("inbox", "web_state", "dashboard"):',
    '    p = s.get(k)',
    '    if p and os.path.isfile(p) and os.path.getsize(p) <= MAX_BYTES:',
    '      try:',
    '        with open(p, "r", encoding="utf-8") as f: data = json.load(f)',
    '        if k == "inbox" and isinstance(data, dict):',
    '          data = {ik: data.get(ik) for ik in INBOX_KEYS if ik in data}',
    '        rec[k] = data',
    '      except Exception:',
    '        rec[k] = None; rec[k + "_err"] = True',
    '    else:',
    '      rec[k] = None',
    '  out[s["id"]] = rec',
    'sys.stdout.write(json.dumps(out))'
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

  const results = new Map();
  try {
    const {stdout} = await runSsh(args, JSON.stringify(requestSpecs));
    const parsed = JSON.parse(stdout);
    for (const p of projects) {
      const rec = parsed[p.id];
      if (!rec || !rec.inbox || rec.inbox_err) {
        results.set(p.id, {ok: false, errorCode: 'remote_inbox_read_failed'});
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
        webState: rec.web_state && !rec.web_state_err
          ? rec.web_state
          : {schema_version: 1, claims: {}, receipts: {}, seen_submissions: {}},
        webStateSynced: !rec.web_state_err,
        dashboard
      });
    }
  } catch {
    for (const p of projects) {
      results.set(p.id, {ok: false, errorCode: 'ssh_unreachable'});
    }
  }
  return results;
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
    try {
      const res = syncLocalProject(p);
      if (res.ok) {
        store.saveProjectSnapshot(p.id, res);
        summary.push({project_id: p.id, ok: true});
      } else {
        store.saveProjectSnapshot(p.id, {syncError: res.errorCode});
        summary.push({project_id: p.id, ok: false, error: res.errorCode});
      }
    } catch {
      store.saveProjectSnapshot(p.id, {syncError: 'local_read_failed'});
      summary.push({project_id: p.id, ok: false, error: 'local_read_failed'});
    }
  }

  await Promise.all([...sshGroups.entries()].map(async ([sshHost, list]) => {
    const map = await syncSshHostProjects(sshHost, list, {runSsh});
    for (const p of list) {
      const res = map.get(p.id) ?? {ok: false, errorCode: 'ssh_unreachable'};
      if (res.ok) {
        store.saveProjectSnapshot(p.id, res);
        summary.push({project_id: p.id, ok: true});
      } else {
        store.saveProjectSnapshot(p.id, {syncError: res.errorCode});
        summary.push({project_id: p.id, ok: false, error: res.errorCode});
      }
    }
  }));

  return summary;
}
