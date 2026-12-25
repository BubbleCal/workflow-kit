// Read-only. The Hub independently verifies native source messages; this
// checks the version binding before publication or durable storage afterward.
import {readFileSync,existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {syncLocalProject} from './sync.mjs';
import {checkPairs,MAX_QA_BYTES,pairId} from './card-qa.mjs';
import {reportScope} from './material-reports.mjs';
import {matchesExcludeIds} from './waiting-monitor.mjs';

const args=process.argv.slice(2);
const opt=k=>args.includes(k)?args[args.indexOf(k)+1]:undefined;
const read=f=>JSON.parse(readFileSync(f,'utf8'));
function verify() {
  const root=opt('--instance'), projectId=opt('--stored'), file=opt('--file');
  if (!file || Boolean(root)===Boolean(projectId) || statSync(file).size>MAX_QA_BYTES) throw Error('invalid_arguments_or_size');
  const source=read(file);
  if (root) {
    const config=read(join(root,'t3-workflow.json'));
    const hub=config.roles.main;
    const {ok,policy,inbox}=syncLocalProject({id:'check',instance_dir:root,environment_id:config.environment_id,
      project_id:config.project_id,
      hub_thread_id:typeof hub==='string'?hub:hub.thread_id});
    if (!ok || policy.policy_error || !policy.review_hub_id) throw Error('qa_policy_unavailable');
    const prevFile=join(root,'web-card-qa.json');
    const prior=existsSync(prevFile)?read(prevFile):null;
    const pairs=checkPairs(source,policy,{inbox,prior});
    if (prior && !prior.web_card_qa.every(old=>pairs.some(r=>isDeepStrictEqual(r,old)))) throw Error('qa_removal');
    return pairs.length;
  }
  const dir=opt('--data-dir')||join(homedir(),'.workflow-command-center');
  const p=read(join(dir,'config.json')).projects.find(p=>p.id===projectId);
  const db=new DatabaseSync(join(dir,'state.sqlite'),{readOnly:true});
  try {
    const snap=db.prepare('SELECT policy_json,inbox_json,sync_error FROM project_snapshots WHERE project_id=?').get(projectId);
    const policy=JSON.parse(snap.policy_json);
    const scope=reportScope(projectId,policy);
    if (!scope || snap.sync_error || JSON.parse(snap.inbox_json)?.qa_error || p.hub_thread_id!==policy.review_hub_id ||
        p.project_id!==policy.native_project_id || (p.remote_environment_id??p.environment_id)!==policy.native_environment_id)
      throw Error('qa_policy_unavailable');
    const pairs=checkPairs(source,policy);
    const find=db.prepare('SELECT source_json FROM hub_card_qa WHERE id=? AND scope=?');
    for (const r of pairs) {
      const stored=find.get(pairId(scope,r),scope);
      if (!stored || matchesExcludeIds(r,[...policy.exclude_ids,...(p.exclude_ids??[])]) ||
          !isDeepStrictEqual(JSON.parse(stored.source_json),r)) throw Error('qa_not_verified');
    }
    return pairs.length;
  } finally {db.close();}
}
try { console.log(JSON.stringify({ok:true,pairs:verify()})); }
catch (e) {
  console.log(JSON.stringify({ok:false,error:/^[a-z_]+$/.test(e.message)?e.message:'qa_check_failed'}));
  process.exitCode=1;
}
