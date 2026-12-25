// On the Command Center host, compare one proposed compaction to the
// committed source. Never print its contents, modify state or mark as read.
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {reportScope, reportContent, reportExcluded} from './material-reports.mjs';

function verify() {
  const [, , projectId, dir=join(homedir(),'.workflow-command-center')] = process.argv;
  const project = JSON.parse(readFileSync(join(dir,'config.json'),'utf8')).projects.find(p=>p.id===projectId);
  const input = JSON.parse(readFileSync(0,'utf8'));
  if (!project || input?.web_report!==true || !reportContent(input,true)) return false;
  const db = new DatabaseSync(join(dir,'state.sqlite'),{readOnly:true});
  try {
    const snap = db.prepare('SELECT policy_json,sync_error,inbox_json FROM project_snapshots WHERE project_id=?').get(projectId);
    const policy = JSON.parse(snap.policy_json);
    const scope = reportScope(projectId,policy);
    if (!scope || snap.sync_error || JSON.parse(snap.inbox_json)?.report_error || project.hub_thread_id!==policy.review_hub_id ||
        project.project_id!==policy.native_project_id ||
        (project.remote_environment_id ?? project.environment_id)!==policy.native_environment_id ||
        reportExcluded(db,scope,input.event_key,[...policy.exclude_ids,...(project.exclude_ids ?? [])])) return false;
    const row = db.prepare('SELECT source_json FROM material_reports WHERE scope=? AND event_key=? AND explicit=1')
      .get(scope,input.event_key);
    return Boolean(row?.source_json && isDeepStrictEqual(JSON.parse(row.source_json),input));
  } finally { db.close(); }
}

let ok = false;
try { ok = verify(); } catch { /* Missing proof never permits compaction. */ }
console.log(JSON.stringify({ok}));
if (!ok) process.exitCode = 1;
