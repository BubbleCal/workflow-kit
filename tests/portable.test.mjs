import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {queueHostFingerprint} from '../runtime/native-queue.mjs';
import {fixture,NOW,OWNER,compatibilityFixture,nativeProof} from '../runtime/test-fixtures/reactive.mjs';

const source=resolve(dirname(fileURLToPath(import.meta.url)),'..');
function setup() {
  const root=mkdtempSync(join(tmpdir(),'workflow-instances-'));
  for(const name of ['one','two']) {
    const dir=join(root,name);mkdirSync(dir);cpSync(join(source,'runtime'),join(dir,'runtime'),{recursive:true});
  for(const folder of ['t3','guards'])cpSync(join(source,folder),join(dir,folder),{recursive:true});
    cpSync(join(source,'templates'),join(dir,'templates'),{recursive:true});cpSync(join(source,'workflow.mjs'),join(dir,'workflow.mjs'));
    mkdirSync(join(root,'project '+name));
  }
  return root;
}
function run(dir,file,args=[],input) {
  const p=spawnSync(process.execPath,[join(dir,file),...args],{cwd:dir,input:input===undefined?undefined:JSON.stringify(input),encoding:'utf8'});
  return {status:p.status,json:p.stdout.trim()?JSON.parse(p.stdout):null,stderr:p.stderr};
}
function init(root,name) {const dir=join(root,name);assert.equal(run(dir,'workflow.mjs',['init','--legacy','--name',name,'--project-root',join(root,'project '+name)]).status,0);return dir;}
function bind(dir,name) {
  const value={project_id:'project-'+name,threads:Object.fromEntries(['coordinator','inbox','maintenance','dispatcher'].map(role=>[role,name+'-'+role])),native_verified:true,evidence_ref:'isolated-native-fixture'};
  writeFileSync(join(dir,'bindings.json'),JSON.stringify(value));assert.equal(run(dir,'workflow.mjs',['bind','--file','bindings.json']).status,0);return value;
}

test('unbound installation cannot operate a mailbox or accidentally use another instance',()=>{
  const root=setup(),dir=join(root,'one');try {const p=run(dir,'runtime/mailbox.mjs',[],{op:'status'});assert.notEqual(p.status,0);assert.equal(existsSync(join(dir,'mailbox.sqlite')),false);}finally{rmSync(root,{recursive:true,force:true});}
});

test('independent instances keep identical event keys separate and route only to their bound project chats',()=>{
  const root=setup();try {
    const one=init(root,'one'),two=init(root,'two'),a=bind(one,'one');bind(two,'two');
    const first=JSON.parse(readFileSync(join(one,'instance.json'))),second=JSON.parse(readFileSync(join(two,'instance.json')));
    assert.notEqual(first.instance_id,second.instance_id);assert.equal(first.delivery.slack_enabled,false);assert.equal(first.models.default,'inherit');
    const event={op:'enqueue',key:'T-001:result',lane:'coordinator',kind:'event',payload:{text:'Local instance result'}};
    assert.equal(run(one,'runtime/mailbox.mjs',[],event).json.queued,true);
    assert.equal(run(one,'runtime/mailbox.mjs',[],event).json.queued,false);
    assert.equal(run(two,'runtime/mailbox.mjs',[],event).json.queued,true);
    const snapshot={checked_at:new Date().toISOString(),thread:{id:a.threads.coordinator,status:{type:'idle'}},latestTurn:{id:'old',status:'completed'}};
    const planned=run(one,'runtime/mailbox.mjs',[],{op:'plan',snapshots:[snapshot]});assert.equal(planned.status,0);
    assert.equal(planned.json.deliveries.length,1);assert.equal(planned.json.deliveries[0].thread_id,'one-coordinator');
    assert.ok(planned.json.deliveries[0].prompt.includes(realpathSync(one)));assert.ok(!planned.json.deliveries[0].prompt.includes(realpathSync(two)));
    assert.equal(run(two,'runtime/mailbox.mjs',[],{op:'status'}).json.active_batches.length,0);
    const before=readFileSync(join(one,'registry.json'),'utf8');assert.notEqual(run(one,'workflow.mjs',['init','--name','replace','--project-root',join(root,'project one')]).status,0);assert.equal(readFileSync(join(one,'registry.json'),'utf8'),before);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('default instance refuses external delivery and enforces native project evidence',()=>{
  const root=setup();try {
    const dir=init(root,'one');bind(dir,'one');
    const input={op:'prepare',key:'foreign-review',kind:'slack_pr',task_id:'T-001',payload:{message:'https://github.com/example/foreign/pull/1',channel_id:'foreign-channel',expected_head_sha:'a'.repeat(40)},evidence:{verified_at:new Date().toISOString(),scope_authorized:true,authorization_ref:'fixture',policy_version:'v',current_policy_version:'v',stopped:false,pr_owner:'someone',pr_open:true,pr_draft:false,ordinary_change:true,material_findings_open:false,validation_current:true,technical_review_current:true,current_head_sha:'a'.repeat(40),pr_url:'https://github.com/example/foreign/pull/1',already_announced:false}};
    const blocked=run(dir,'runtime/control.mjs',[],input);assert.equal(blocked.json.prepared,false);assert.ok(blocked.json.reasons.includes('delivery_not_enabled_for_this_instance'));assert.ok(blocked.json.reasons.includes('repository_outside_instance_scope'));
    const script="import {instancePolicyReasons} from './runtime/instance.mjs'; const own={operation_project_verified:true,operation_project_id:'project-one'}; console.log(JSON.stringify({other:instancePolicyReasons('dispatch',{}, {operation_project_verified:true,operation_project_id:'project-two'}),own:instancePolicyReasons('dispatch',{}, own),wrongCreate:instancePolicyReasons('create_thread',{placement:{project_id:'project-two'}},own),wrongQuestion:instancePolicyReasons('human_input',{thread_id:'foreign-worker'},{operation_project_verified:true,operation_project_id:'project-two'})}));";
    const p=spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:dir,encoding:'utf8'});assert.equal(p.status,0);const result=JSON.parse(p.stdout);assert.deepEqual(result.other,['operation_outside_verified_instance_project']);assert.deepEqual(result.own,[]);
    assert.deepEqual(result.wrongCreate,['native_target_outside_instance_project']);assert.deepEqual(result.wrongQuestion,['operation_outside_verified_instance_project']);
    const doctor=run(dir,'workflow.mjs',['doctor']);assert.equal(doctor.json.local_ready,true);assert.equal(doctor.json.native_setup_recorded,false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('reactive CLI requires desktop queue evidence, submits once and preserves native settings',()=>{
  const root=setup();try{
    const dir=init(root,'one');bind(dir,'one');
    const before=readFileSync(join(dir,'instance.json'),'utf8'),registry=JSON.parse(readFileSync(join(dir,'registry.json'),'utf8'));
    registry.task_registry.items['T-001']={owner_thread_id:OWNER,canonical_key:'test-contract'};
    writeFileSync(join(dir,'registry.json'),JSON.stringify(registry));
    assert.equal(run(dir,'workflow.mjs',['runtime','init']).status,0);
    const configuration=JSON.parse(readFileSync(join(dir,'runtime.json'),'utf8'));
    const workspace=realpathSync(join(root,'project one'));
    configuration.queue.binary=join(dir,'runtime/test-fixtures/native-queue-cli.mjs');
    writeFileSync(join(dir,'runtime.json'),JSON.stringify(configuration));
    const adopted=run(dir,'workflow.mjs',['runtime','op'],{op:'adopt',task_id:'T-001',owner_thread_id:OWNER,source_message_id:'fixture-user',actual_human_verified:true,
      contract:{objective:'Complete the fixture task',canonical_key:'test-contract',project_id:'project-one',workspace,
        authorization_ref:'fixture-original',requirements:[{id:'r1',text:'Verify the result'}],constraints:[],job_sources:['native'],pull_requests:[]}});
    assert.equal(adopted.status,0,adopted.stderr);assert.equal(adopted.json.task.mode,'shadow');
    assert.equal(run(dir,'workflow.mjs',['runtime','probe']).json.desktop_consumption_verified,false);
    const activation={op:'mode',task_id:'T-001',mode:'active',source_message_id:'fixture-activate',actual_human_verified:true,
      native_binding:nativeProof({workspace,status:'completed',now:Date.now()})};
    assert.notEqual(run(dir,'workflow.mjs',['runtime','op'],activation).status,0);
    writeFileSync(join(dir,'observations/queue-proof.json'),JSON.stringify(compatibilityFixture({host:queueHostFingerprint()})));
    const verified=run(dir,'workflow.mjs',['runtime','queue-verify','--file','observations/queue-proof.json']);assert.equal(verified.status,0,JSON.stringify(verified));
    const activated=run(dir,'workflow.mjs',['runtime','op'],activation);
    assert.equal(activated.status,0,JSON.stringify(activated));
    const once=spawnSync(process.execPath,[join(dir,'workflow.mjs'),'runtime','run','--once'],{cwd:dir,encoding:'utf8'});
    assert.equal(once.status,0,once.stderr);
    const status=run(dir,'workflow.mjs',['runtime','status']);assert.equal(status.json.wakes.length,1);assert.equal(status.json.wakes[0].state,'queued');assert.equal(status.json.wakes[0].turn_id,null);
    const again=spawnSync(process.execPath,[join(dir,'workflow.mjs'),'runtime','run','--once'],{cwd:dir,encoding:'utf8'});assert.equal(again.status,0,again.stderr);
    const requests=readFileSync(join(dir,'native-queue-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(requests.filter(args=>args.includes('--thread')).length,1);
    assert.ok(requests.every(args=>!args.includes('--resume')&&!args.includes('app-server')&&!args.includes('--remote')));
    assert.equal(readFileSync(join(dir,'instance.json'),'utf8'),before);
    assert.equal(run(dir,'workflow.mjs',['runtime','op'],{op:'mode',task_id:'T-001',mode:'paused',source_message_id:'fixture-pause',actual_human_verified:true}).json.mode,'paused');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('migration refuses a live old process and preserves uncertain receipts while disabling the old transport',()=>{
  const root=setup();let db;try{
    const dir=init(root,'one');bind(dir,'one');assert.equal(run(dir,'workflow.mjs',['runtime','init']).status,0);
    const legacy={schema_version:1,adapter:{command:['codex','app-server','proxy']},tick_ms:1000,poll_min_ms:30000,poll_max_ms:300000};
    writeFileSync(join(dir,'runtime.json'),JSON.stringify(legacy));
    db=new DatabaseSync(join(dir,'control.sqlite'));
    db.prepare("INSERT INTO rt_tasks(task_id,owner_id,mode,contract,authorization_ref,mode_source,updated_at) VALUES ('T-old',?,'active','{}','user:original','user:enable',0)").run(OWNER);
    db.exec("INSERT INTO rt_wakes(id,task_id,context_rev,plan_rev,event_ids,state,prompt,created_at) VALUES ('old-wake','T-old',0,0,'[]','uncertain','old prompt',0)");
    db.exec('CREATE TABLE rt_process (id INTEGER PRIMARY KEY,pid INTEGER NOT NULL,instance_id TEXT NOT NULL)');
    db.prepare("INSERT INTO rt_process VALUES (1,?,'fixture')").run(process.pid);
    const blocked=run(dir,'workflow.mjs',['runtime','init']);assert.notEqual(blocked.status,0);assert.match(blocked.json.error,/Stop the existing/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir,'runtime.json'))),legacy);
    db.exec('DELETE FROM rt_process');const migrated=run(dir,'workflow.mjs',['runtime','init']);assert.equal(migrated.status,0);
    assert.equal(migrated.json.paused_tasks,1);assert.deepEqual(JSON.parse(readFileSync(migrated.json.backup)),legacy);
    const config=JSON.parse(readFileSync(join(dir,'runtime.json')));assert.equal(config.schema_version,2);assert.equal(config.adapter,undefined);assert.equal(config.transport,'native_queue');
    assert.equal(db.prepare("SELECT state FROM rt_wakes WHERE id='old-wake'").get().state,'uncertain');
    assert.equal(db.prepare("SELECT mode FROM rt_tasks WHERE task_id='T-old'").get().mode,'paused');
    assert.equal(existsSync(join(dir,'native-queue-calls.jsonl')),false);
  }finally{db?.close();rmSync(root,{recursive:true,force:true});}
});

const MAIN='44444444-4444-4444-8444-444444444444',DISCOVERY='55555555-5555-4555-8555-555555555555';
function nativeSetup(root,{discovery=false}={}){
  const dir=join(root,'one'),workspace=realpathSync(join(root,'project one'));
  const installed=run(dir,'workflow.mjs',['init','--name','native','--project-root',workspace]);assert.equal(installed.status,0,installed.stderr);
  writeFileSync(join(dir,'bindings.json'),JSON.stringify({project_id:'project-one',threads:{main:MAIN,...(discovery?{discovery:DISCOVERY}:{})},
    thread_workspaces:{main:workspace,...(discovery?{discovery:workspace}:{})},native_verified:true,evidence_ref:'native-fixture'}));
  assert.equal(run(dir,'workflow.mjs',['bind','--file','bindings.json']).status,0);
  assert.equal(run(dir,'workflow.mjs',['runtime','init']).status,0);
  const config=JSON.parse(readFileSync(join(dir,'runtime.json'),'utf8'));config.queue.binary=join(dir,'runtime/test-fixtures/native-queue-cli.mjs');
  writeFileSync(join(dir,'runtime.json'),JSON.stringify(config));
  writeFileSync(join(dir,'observations/queue-proof.json'),JSON.stringify(compatibilityFixture({host:queueHostFingerprint()})));
  assert.equal(run(dir,'workflow.mjs',['runtime','queue-verify','--file','observations/queue-proof.json']).status,0);
  return {dir,workspace,task:installed.json.builtin_exploration};
}
function op(dir,group,input){const r=run(dir,'workflow.mjs',[group,'op'],input);assert.equal(r.status,0,r.stderr);return r.json;}
function once(dir){const r=spawnSync(process.execPath,[join(dir,'workflow.mjs'),'runtime','run','--once'],{cwd:dir,encoding:'utf8'});assert.equal(r.status,0,r.stderr);}

test('native CLI delegates accepted ownerless work to discovery with sources disabled and refuses main setup',()=>{
 const root=setup();try{
  const {dir,workspace}=nativeSetup(root,{discovery:true});
  op(dir,'task',{op:'policy',key:'discovery_owns_creation',enabled:true,allowed_kinds:['work'],actual_human_verified:true,source_message_id:'human:roles',verbatim_text:'Main registers; discovery creates task owners',evidence_ref:'actual-roles'});
  const task=op(dir,'task',{op:'create',canonical_key:'human-work',title:'New accepted work',objective:'Deliver human scope',workspace,requirements:[{id:'done',text:'Verified result'}]}).task;
  op(dir,'task',{op:'accept',task_id:task.id,actual_human_verified:true,source_message_id:'human:start',evidence_ref:'actual-human-start',start_requested:true});
  const main={thread_id:MAIN,native_proof:nativeProof({thread:MAIN,workspace,now:Date.now()})};
  const denied=run(dir,'workflow.mjs',['task','op'],{op:'prepare_owner',task_id:task.id,creation_actor:main});assert.notEqual(denied.status,0);assert.match(JSON.stringify(denied.json),/discovery_actor_required/);
  assert.equal(op(dir,'task',{op:'creation_pending'}).owners.length,1);
  once(dir);once(dir);
  const db=new DatabaseSync(join(dir,'control.sqlite'));
  try{const batches=db.prepare("SELECT * FROM discovery_batches WHERE state='pending'").all();assert.equal(batches.length,1);assert(JSON.parse(batches[0].snapshot).creation_work.task_ids.includes(task.id));assert.equal(db.prepare('SELECT owner_thread_id FROM work_items WHERE id=?').get(task.id).owner_thread_id,null);assert.equal(db.prepare("SELECT COUNT(*) n FROM actions WHERE kind='create_thread'").get().n,0);}finally{db.close();}
  const calls=readFileSync(join(dir,'native-queue-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(args=>args[0]==='queue'&&args[1]==='--thread');assert.equal(calls.length,1);assert.equal(calls[0][2],DISCOVERY);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('fresh native install runs built-in exploration through the ordinary queue without old roles or external sources',()=>{
 const root=setup();try{const {dir,workspace,task}=nativeSetup(root);
  assert.equal(existsSync(join(dir,'registry.json')),false);assert.equal(existsSync(join(dir,'decisions.json')),false);
  assert.equal(run(dir,'workflow.mjs',['doctor']).json.local_ready,true);
  assert.ok(run(dir,'workflow.mjs',['sources','list']).json.sources.every(s=>!s.enabled));
  const id=task.task_id;op(dir,'task',{op:'accept',task_id:id,actual_human_verified:true,source_message_id:'user:explore',evidence_ref:'actual-scope'});
  op(dir,'task',{op:'bind_owner',task_id:id,owner_thread_id:OWNER,native_binding:nativeProof({workspace,status:'completed',now:Date.now()}),
   evidence_ref:'native-owner',existing_owner_authorized:true,actual_human_verified:true,source_message_id:'user:owner'});
  op(dir,'task',{op:'start',task_id:id});once(dir);once(dir);
  const rt=run(dir,'workflow.mjs',['runtime','status']).json,w=rt.wakes[0];assert.equal(w.state,'queued');
  op(dir,'runtime',{op:'begin',task_id:id,wake_id:w.id,native_proof:nativeProof({workspace,message:w.prompt,now:Date.now()})});
  op(dir,'task',{op:'report',task_id:id,owner_thread_id:OWNER,report_key:'bounded-report',outcome:'no_actionable_findings',summary:'No supported change in the inspected scope',evidence_refs:['saved-report']});
  const current=op(dir,'runtime',{op:'checkpoint',task_id:id});
  op(dir,'runtime',{op:'decide',task_id:id,owner_thread_id:OWNER,wake_id:w.id,expected_context_rev:current.task.context_rev,expected_plan_rev:0,
   disposition:'complete',reason:'Research scope delivered',evidence_refs:['bounded-report'],acceptance:[{requirement_id:'evidence',passed:true,evidence_ref:'bounded-report'},{requirement_id:'outcome',passed:true,evidence_ref:'bounded-report'}]});
  assert.equal(op(dir,'runtime',{op:'finish',task_id:id,wake_id:w.id,turn_id:'native-turn',evidence_ref:'bounded-report'}).task_complete,true);
  assert.equal(run(dir,'workflow.mjs',['discovery','status']).json.batches.length,0);
  const calls=readFileSync(join(dir,'native-queue-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(a=>a.includes('--thread'));
  assert.equal(calls.length,1);assert.ok(calls[0].includes(OWNER));assert.equal(run(dir,'workflow.mjs',['task','list']).json.length,1);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('source-only native discovery recovers a durable finish before mailbox acknowledgement and skips invalidated queued work',()=>{
 const root=setup();let db;try{const {dir,workspace}=nativeSetup(root,{discovery:true});
  const configure=()=>op(dir,'sources',{op:'configure',source_id:'linear',enabled:true,scope:{project:'project'},source_message_id:'user:source',actual_human_verified:true,evidence_ref:'source-scope'});
  configure();
  const reserveCode="import {ControlStore} from './runtime/control.mjs';import {Mailbox} from './runtime/mailbox.mjs';const c=new ControlStore('./control.sqlite'),m=new Mailbox('./mailbox.sqlite');const scan=c.discovery.enqueueDue(m,process.cwd());const reserved=m.reserveQueuedInbox(null,'discovery');m.setPrompt(reserved.batch.id,c.discovery.batch(scan.batch_id).prompt);m.close();c.close();";
  const reserved=spawnSync(process.execPath,['--input-type=module','-e',reserveCode],{cwd:dir,encoding:'utf8'});assert.equal(reserved.status,0,reserved.stderr);
  once(dir);db=new DatabaseSync(join(dir,'control.sqlite'));
  let b=db.prepare("SELECT * FROM discovery_batches WHERE state='pending'").get();
  const proof=()=>nativeProof({thread:DISCOVERY,workspace,message:b.prompt,now:Date.now()});
  configure();assert.equal(op(dir,'discovery',{op:'begin',batch_id:b.id,generation:b.generation,native_proof:proof()}).invalidated,true);
  once(dir);b=db.prepare("SELECT * FROM discovery_batches WHERE state='pending'").get();
  op(dir,'discovery',{op:'begin',batch_id:b.id,generation:b.generation,native_proof:proof()});
  op(dir,'discovery',{op:'ingest',batch_id:b.id,generation:b.generation,source_id:'linear',page_key:'all',observations:[],complete:true,evidence_ref:'real-fixture-page'});
  // Simulate process exit between the two independent durable database commits.
  const code="import {ControlStore} from './runtime/control.mjs';const c=new ControlStore('./control.sqlite');const b=c.discovery.status().batches.find(b=>b.state==='running');c.discovery.finish({batch_id:b.id,generation:1,source_results:[{source_id:'linear',complete:true,followups_complete:true}]});c.close();";
  const p=spawnSync(process.execPath,['--input-type=module','-e',code],{cwd:dir,encoding:'utf8'});assert.equal(p.status,0,p.stderr);
  once(dir);const mailbox=new DatabaseSync(join(dir,'mailbox.sqlite'));try{
   assert.equal(mailbox.prepare("SELECT COUNT(*) AS n FROM batches WHERE lane='discovery' AND state<>'finished'").get().n,0);
  }finally{mailbox.close();}
  assert.equal(db.prepare('SELECT last_success_at FROM discovery_sources WHERE source_id=?').get('linear').last_success_at,Date.parse(JSON.parse(b.snapshot).sources[0].window.to));
 }finally{db?.close();rmSync(root,{recursive:true,force:true});}
});

test('a scope-invalidated consumed discovery scan releases its old delivery without losing pages, queue receipts or coverage',()=>{
 const root=setup();let db,mailbox;try{
  const {dir,workspace}=nativeSetup(root,{discovery:true});
  const configure=()=>op(dir,'sources',{op:'configure',source_id:'linear',enabled:true,scope:{project:'project'},source_message_id:'user:source',actual_human_verified:true,evidence_ref:'source-scope'});
  configure();once(dir);db=new DatabaseSync(join(dir,'control.sqlite'));mailbox=new DatabaseSync(join(dir,'mailbox.sqlite'));
  const scan=db.prepare("SELECT * FROM discovery_batches WHERE state='pending'").get();
  op(dir,'discovery',{op:'begin',batch_id:scan.id,generation:scan.generation,native_proof:nativeProof({thread:DISCOVERY,workspace,message:scan.prompt,now:Date.now()})});
  op(dir,'discovery',{op:'ingest',batch_id:scan.id,generation:scan.generation,source_id:'linear',page_key:'original-partial',observations:[],complete:false,next_cursor:'saved-cursor',evidence_ref:'original-source-page'});
  const mail=mailbox.prepare('SELECT * FROM mail WHERE item_key=?').get(scan.mail_key),delivery=mailbox.prepare('SELECT * FROM batches WHERE id=?').get(mail.batch_id),page=db.prepare('SELECT * FROM discovery_pages WHERE batch_id=?').get(scan.id),sourcesBefore=db.prepare("SELECT last_success_at FROM discovery_sources WHERE source_id='linear'").get();
  assert.equal(delivery.state,'running');once(dir);assert.equal(JSON.parse(db.prepare("SELECT data FROM rt_diagnostics WHERE key='discovery-delivery'").get().data).reason,'batch_in_flight');assert.equal(mailbox.prepare('SELECT state FROM batches WHERE id=?').get(delivery.id).state,'running');configure();assert.equal(db.prepare('SELECT state FROM discovery_batches WHERE id=?').get(scan.id).state,'invalidated');
  once(dir);
  const after=mailbox.prepare('SELECT * FROM batches WHERE id=?').get(delivery.id);
  assert.equal(after.state,'finished');assert.deepEqual(JSON.parse(after.receipt).queue_receipt,JSON.parse(delivery.receipt).queue_receipt);
  assert.equal(JSON.parse(after.receipt).discovery_invalidation.queue_consumption_verified,true);
  assert.equal(mailbox.prepare('SELECT state FROM mail WHERE item_key=?').get(scan.mail_key).state,'superseded');
  assert.deepEqual(db.prepare('SELECT * FROM discovery_pages WHERE batch_id=?').get(scan.id),page);
  assert.deepEqual(db.prepare("SELECT last_success_at FROM discovery_sources WHERE source_id='linear'").get(),sourcesBefore);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM discovery_batches WHERE state='pending'").get().n,1);
  assert.equal(mailbox.prepare("SELECT COUNT(*) n FROM batches WHERE lane='discovery' AND state='sent'").get().n,1);
  const late=op(dir,'discovery',{op:'begin',batch_id:scan.id,generation:scan.generation,native_proof:nativeProof({thread:DISCOVERY,workspace,turn:'late-original-queued-turn',message:scan.prompt,now:Date.now()})});assert.equal(late.skipped,true);assert.equal(late.invalidated,true);
 }finally{db?.close();mailbox?.close();rmSync(root,{recursive:true,force:true});}
});

test('a direct human discovery correction reuses the same queued scan and preserves its unconsumed receipt',()=>{
 const root=setup();let db,mailbox;try{
  const {dir,workspace}=nativeSetup(root,{discovery:true});
  op(dir,'sources',{op:'configure',source_id:'linear',enabled:true,scope:{project:'project'},source_message_id:'user:source',actual_human_verified:true,evidence_ref:'source-scope'});once(dir);
  db=new DatabaseSync(join(dir,'control.sqlite'));mailbox=new DatabaseSync(join(dir,'mailbox.sqlite'));
  const scan=db.prepare("SELECT * FROM discovery_batches WHERE state='pending'").get(),mail=mailbox.prepare('SELECT * FROM mail WHERE item_key=?').get(scan.mail_key),delivery=mailbox.prepare('SELECT * FROM batches WHERE id=?').get(mail.batch_id);
  const text='Find the professional requests missed by intake',proof=nativeProof({thread:DISCOVERY,workspace,message:text,now:Date.now()});proof.readback.turns[0].items[0].id='actual-user-correction';
  const result=op(dir,'discovery',{op:'begin_interactive',batch_id:scan.id,generation:scan.generation,expected_mail_key:scan.mail_key,source_message_id:'actual-user-correction',verbatim_text:text,actual_human_verified:true,evidence_ref:'actual-user-proof',native_proof:proof});assert.equal(result.original_queue_consumed,false);
  assert.equal(db.prepare('SELECT snapshot FROM discovery_batches WHERE id=?').get(scan.id).snapshot,scan.snapshot);
  op(dir,'discovery',{op:'ingest',batch_id:scan.id,generation:scan.generation,source_id:'linear',page_key:'real-correction-page',observations:[],complete:true,evidence_ref:'actual-source-results'});
  const finish=op(dir,'discovery',{op:'finish',batch_id:scan.id,generation:scan.generation,source_results:[{source_id:'linear',complete:true,followups_complete:true}]});assert(finish.finished);assert.equal(finish.delivery.original_queue_consumed,false);
  const after=mailbox.prepare('SELECT * FROM batches WHERE id=?').get(delivery.id);assert.equal(after.state,'finished');assert.deepEqual(JSON.parse(after.receipt).queue_receipt,JSON.parse(delivery.receipt).queue_receipt);assert.equal(JSON.parse(after.receipt).discovery_alternate_execution.queue_consumption_verified,false);
  assert.equal(mailbox.prepare('SELECT state FROM mail WHERE item_key=?').get(scan.mail_key).state,'superseded');
  const late=op(dir,'discovery',{op:'begin',batch_id:scan.id,generation:scan.generation,native_proof:nativeProof({thread:DISCOVERY,workspace,turn:'late-original-queued-turn',message:scan.prompt,now:Date.now()})});assert.equal(late.skipped,true);
 }finally{db?.close();mailbox?.close();rmSync(root,{recursive:true,force:true});}
});

test('native layout migration preserves legacy records and imports existing task ownership without creating roles',()=>{
 const root=setup();let db;try{const dir=init(root,'one'),old=bind(dir,'one'),workspace=realpathSync(join(root,'project one'));
  assert.equal(run(dir,'workflow.mjs',['runtime','init']).status,0);
  const registry=readFileSync(join(dir,'registry.json'),'utf8');
  db=new DatabaseSync(join(dir,'control.sqlite'));
  const contract={canonical_key:'existing-goal',objective:'Existing authorized work',workspace,requirements:[{id:'r',text:'Deliver'}],constraints:[],job_sources:['native'],pull_requests:[]};
  db.prepare("INSERT INTO rt_tasks(task_id,owner_id,mode,contract,authorization_ref,mode_source,updated_at) VALUES ('T-existing',?,'paused',?,'actual-user-goal','actual-enable',0)").run(OWNER,JSON.stringify(contract));
  db.prepare("INSERT INTO rt_tasks(task_id,owner_id,mode,status,contract,authorization_ref,mode_source,updated_at) VALUES ('T-completed',?,'paused','complete',?,'actual-user-goal','actual-enable',0)").run(OWNER,JSON.stringify({...contract,canonical_key:'completed-history'}));
  const migration={actual_human_verified:true,source_message_id:'user:migrate',legacy_scheduler_paused:true,scheduler_evidence_ref:'scheduler-readback',
   native_verified:true,evidence_ref:'native-main',project_id:old.project_id,threads:{main:MAIN},thread_workspaces:{main:workspace}};
  writeFileSync(join(dir,'migration.json'),JSON.stringify(migration));
  const result=run(dir,'workflow.mjs',['migrate','--file','migration.json']);assert.equal(result.status,0,result.stderr);
  assert.deepEqual(result.json.imported_execution_tasks,['T-existing','T-completed']);assert.equal(result.json.native_chats_created,0);assert.equal(existsSync(result.json.backup),true);
  assert.equal(readFileSync(join(dir,'registry.json'),'utf8'),registry);
  const list=run(dir,'workflow.mjs',['task','list']).json;
  assert.equal(list.find(t=>t.id==='T-existing').owner_thread_id,OWNER);assert.equal(list.find(t=>t.id==='T-existing').execution.mode,'paused');
  assert.equal(list.filter(t=>t.kind==='exploration').length,1);
  assert.equal(list.find(t=>t.id==='T-completed').owner_thread_id,null);
  assert.equal(list.find(t=>t.id==='T-completed').state,'completed');
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(dir,'runtime.json'),'utf8')),'control_lanes'),false);
  assert.equal(run(dir,'workflow.mjs',['runtime','bind-controls']).status,1);
 }finally{db?.close();rmSync(root,{recursive:true,force:true});}
});

test('native CLI runs a scheduled exploration through the ordinary owner queue and records a separate accepted cycle',()=>{
 const root=setup();try{const {dir,workspace,task}=nativeSetup(root),id=task.task_id,schedule='runtime:bounded-exploration';
  op(dir,'task',{op:'configure',task_id:id,expected_revision:0,changes:{schedule_sources:[schedule],trigger_only:true},source_message_id:'user:recurring-research',actual_human_verified:true});
  op(dir,'task',{op:'accept',task_id:id,...{source_message_id:'user:research',evidence_ref:'bounded-recurring-scope',actual_human_verified:true}});
  op(dir,'task',{op:'bind_owner',task_id:id,owner_thread_id:OWNER,native_binding:nativeProof({workspace,status:'completed',now:Date.now()}),
   evidence_ref:'native-owner',existing_owner_authorized:true,actual_human_verified:true,source_message_id:'user:owner'});
  op(dir,'task',{op:'start',task_id:id});once(dir);
  assert.equal(run(dir,'workflow.mjs',['runtime','status']).json.wakes.length,0);
  const authority={source_message_id:'user:timer',evidence_ref:'actual-timer-request',actual_human_verified:true};
  op(dir,'schedule',{op:'create',id:schedule,task_id:id,kind:'interval',start_at:new Date(Date.now()-120000).toISOString(),interval_ms:60000,timezone:'Asia/Shanghai',...authority});
  once(dir);once(dir);const packet=op(dir,'schedule',{op:'get',id:schedule});assert.equal(packet.runs.length,1);assert.equal(packet.runs[0].occurrences,3);
  assert.equal(packet.runs[0].state,'admitted');
  const w=run(dir,'workflow.mjs',['runtime','status']).json.wakes[0];assert.equal(w.state,'queued');
  op(dir,'runtime',{op:'begin',task_id:id,wake_id:w.id,native_proof:nativeProof({workspace,message:w.prompt,now:Date.now()})});
  const checkpoint=op(dir,'runtime',{op:'checkpoint',task_id:id});assert.equal(checkpoint.schedule_runs[0].id,packet.runs[0].id);
  const report='report:'+packet.runs[0].id;
  op(dir,'task',{op:'report',task_id:id,owner_thread_id:OWNER,report_key:report,outcome:'no_actionable_findings',summary:'No supported improvement in this cycle',evidence_refs:['this-cycle-observations']});
  op(dir,'runtime',{op:'decide',task_id:id,owner_thread_id:OWNER,wake_id:w.id,expected_context_rev:checkpoint.task.context_rev,expected_plan_rev:0,
   disposition:'cycle_complete',reason:'Current bounded cycle completed',evidence_refs:[report],acceptance:[{requirement_id:'evidence',passed:true,evidence_ref:report},{requirement_id:'outcome',passed:true,evidence_ref:report}]});
  assert.equal(op(dir,'runtime',{op:'finish',task_id:id,wake_id:w.id,turn_id:'native-turn',evidence_ref:report}).task_complete,false);
  const completed=op(dir,'schedule',{op:'get',id:schedule});assert.equal(completed.runs[0].state,'completed');assert.equal(completed.schedule.status,'enabled');
  const db=new DatabaseSync(join(dir,'control.sqlite'));try{assert.equal(JSON.parse(db.prepare('SELECT data FROM work_reports WHERE report_key=?').get(report).data).run_id,packet.runs[0].id);}finally{db.close();}
  op(dir,'schedule',{op:'pause',id:schedule,expected_revision:1,...authority});op(dir,'schedule',{op:'cancel',id:schedule,expected_revision:2,...authority});once(dir);
  assert.equal(run(dir,'workflow.mjs',['schedule','list']).json[0].status,'cancelled');
  const calls=readFileSync(join(dir,'native-queue-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(a=>a.includes('--thread'));
  assert.equal(calls.length,1);assert.ok(calls[0].includes(OWNER));assert.equal(run(dir,'workflow.mjs',['discovery','status']).json.batches.length,0);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('runtime wait_observe refreshes a running job quietly and publishes its terminal result exactly once',()=>{
 const root=setup();try{
  const dir=init(root,'one');bind(dir,'one');
  assert.equal(run(dir,'workflow.mjs',['runtime','init']).status,0);
  const input=(state)=>({op:'wait_observe',fact_key:'build',kind:'job',subject:'build-job',data:{job_id:'native-build',state},
    observed_at:new Date().toISOString(),expires_at:new Date(Date.now()+60000).toISOString(),evidence_ref:`actual-build:${state}`});
  const initial=run(dir,'workflow.mjs',['runtime','op'],input('pending'));assert.equal(initial.status,0,JSON.stringify(initial));
  const f=fixture(join(dir,'control.sqlite'),dir);try{
    f.advance(Date.now()-NOW);f.event();f.decide();f.s.checkWait=()=>({valid:true});
    f.decide({disposition:'wait',plan:undefined,wait:{condition:{kind:'job',fact_key:'build',subject:'build-job',job_id:'native-build'},
      facts:f.s.checkpoint('T-1').facts.map(({subject,version})=>({subject,version})),expires_at:f.now()+60000,resume_condition:'Build has an actual result'}});
  }finally{f.c.close();}
  for(let i=0;i<3;i++)assert.equal(run(dir,'workflow.mjs',['runtime','op'],input('running')).status,0);
  const db=new DatabaseSync(join(dir,'control.sqlite'));try{
    assert.equal(db.prepare("SELECT COUNT(*) n FROM rt_events WHERE disposition IS NULL").get().n,0);
    assert.equal(db.prepare("SELECT wake_at FROM rt_tasks WHERE task_id='T-1'").get().wake_at,null);
    const done=input('complete');assert.equal(run(dir,'workflow.mjs',['runtime','op'],done).status,0);
    assert.equal(run(dir,'workflow.mjs',['runtime','op'],done).status,0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM rt_events WHERE disposition IS NULL AND type='wait_fact_changed'").get().n,1);
    assert.notEqual(db.prepare("SELECT wake_at FROM rt_tasks WHERE task_id='T-1'").get().wake_at,null);
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('public CLI discovery begin and finish accept actual trigger execution without inventing a native queue receipt',()=>{
 const root=setup();let db,mail;try{
  const {dir,workspace}=nativeSetup(root,{discovery:true}),TRIGGER='66666666-6666-4666-8666-666666666666',cfg=JSON.parse(readFileSync(join(dir,'runtime.json')));cfg.message_trigger={enabled:true,thread_id:TRIGGER,workspace,interval_ms:60000,authorization_ref:'actual-trigger-authority',source_message_id:'human:trigger'};writeFileSync(join(dir,'runtime.json'),JSON.stringify(cfg));
  op(dir,'sources',{op:'configure',source_id:'linear',enabled:true,scope:{project:'project'},source_message_id:'user:source',actual_human_verified:true,evidence_ref:'original-source-scope'});once(dir);db=new DatabaseSync(join(dir,'control.sqlite'));mail=new DatabaseSync(join(dir,'mailbox.sqlite'));
  const b=db.prepare("SELECT * FROM discovery_batches WHERE state='pending'").get(),actor=()=>nativeProof({thread:TRIGGER,workspace,turn:'actual-trigger-turn',now:Date.now()}),owner=()=>nativeProof({thread:DISCOVERY,workspace,turn:'prior-discovery',status:'completed',now:Date.now()});
  const trigger=input=>{const file=join(dir,`trigger-${input.op}.json`);writeFileSync(file,JSON.stringify(input));const r=run(dir,'workflow.mjs',['runtime','trigger','--file',file]);assert.equal(r.status,0,r.stderr+JSON.stringify(r.json));return r.json;};
  assert(trigger({op:'run',native_proof:actor()}).allowed);const pending=trigger({op:'pending',limit:4});assert.equal(pending.messages.length,1);const id=pending.messages[0].id,p=trigger({op:'prepare',id,actor_proof:actor(),native_proof:owner()}),claim=trigger({op:'claim',id,digest:p.digest,actor_proof:actor(),native_proof:owner()});assert(claim.send);
  const proof=nativeProof({thread:DISCOVERY,workspace,turn:'actual-triggered-source-turn',now:Date.now()});proof.readback.turns[0].items=[{type:'functionCallOutput',namespace:'codex_app',name:'send_message_to_thread',output:{truncated:false,text:`<codex_delegation>\n  <source_thread_id>${TRIGGER}</source_thread_id>\n  <input>${claim.arguments.prompt}</input>\n</codex_delegation>`}}];
  const begun=op(dir,'discovery',{op:'begin',batch_id:b.id,generation:b.generation,native_proof:proof});assert.equal(begun.delivery.transport,'native_trigger');assert.equal(begun.delivery.queue_consumed,false);
  trigger({op:'settle',id,attempt_id:claim.attempt_id,actor_proof:actor(),native_result:{structuredContent:{threadId:DISCOVERY}},evidence_ref:'actual-send-fixture'});
  op(dir,'discovery',{op:'ingest',batch_id:b.id,generation:b.generation,source_id:'linear',page_key:'complete',observations:[],complete:true,evidence_ref:'actual-scoped-source-page'});
  const finished=op(dir,'discovery',{op:'finish',batch_id:b.id,generation:b.generation,source_results:[{source_id:'linear',complete:true,followups_complete:true}]});assert(finished.finished);assert.equal(finished.delivery.transport,'native_trigger');assert.equal(mail.prepare('SELECT state FROM mail WHERE item_key=?').get(b.mail_key).state,'acknowledged');assert.equal(mail.prepare("SELECT count(*) n FROM batches WHERE lane='discovery'").get().n,0);assert.equal(db.prepare('SELECT state FROM rt_trigger_messages WHERE id=?').get(id).state,'finished');
  const calls=readFileSync(join(dir,'native-queue-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(a=>a[0]==='queue'&&a[1]==='--thread');assert.equal(calls.length,0);
 }finally{db?.close();mail?.close();rmSync(root,{recursive:true,force:true});}
});

test('public work entry advances and checkpoints engineering without queue configuration or manual revision plumbing',()=>{
 const root=setup();try{
  const dir=init(root,'one');bind(dir,'one');const f=fixture(join(dir,'control.sqlite'),dir);let wake;
  try{
   f.advance(Date.now()-NOW);
   for(const key of ['owner_autonomy','continuous_authorized_work'])f.c.work.setPolicy({key,enabled:true,allowed_kinds:['work'],actual_human_verified:true,source_message_id:'actual-user-autonomy',verbatim_text:'Let owners work toward goals and runtime handle bookkeeping',evidence_ref:'actual-user-source'});
   f.activate();f.event();wake=f.s.reserveQueuedWake('T-1').wake;
   f.c.db.prepare("UPDATE rt_wakes SET prompt='Actual portable work',state='queued',queue_id=? WHERE id=?").run('22222222-2222-4222-8222-222222222222',wake.id);
  }finally{f.c.close();}
  // Internal bookkeeping must remain available when transport config needs repair.
  writeFileSync(join(dir,'runtime.json'),JSON.stringify({schema_version:2,transport:'invalid-transport-for-this-test'}));
  const lease={task_id:'T-1',owner_thread_id:OWNER,wake_id:wake.id},work=input=>run(dir,'workflow.mjs',['runtime','work'],{...lease,...input});
  const started=work({op:'start',native_proof:nativeProof({workspace:dir,message:'Actual portable work',now:Date.now()})});assert.equal(started.status,0,JSON.stringify(started));assert.equal(started.json.started,true);
  const progress=work({op:'progress',next_action:'Investigate the observed bottleneck',evidence_ref:'actual-profile'});assert.equal(progress.status,0,JSON.stringify(progress));assert.equal(progress.json.finished,false);
  const q=work({op:'question',kind:'authority',question:'May the result be sent externally?',why_owner_cannot_decide:'Existing external hold needs human clearance',blocked_actions:['slack_pr'],next_action:'Complete the independent regression investigation',evidence_ref:'actual-human-hold'});assert.equal(q.status,0,JSON.stringify(q));assert.equal(q.json.question.scope,'action');
  const waited=work({op:'wait',next_action_at:new Date(Date.now()+60000).toISOString(),reason:'Known next useful checkpoint',evidence_ref:'actual-job-deadline'});assert.equal(waited.status,0,JSON.stringify(waited));assert.equal(waited.json.finished,true);
  assert.equal(existsSync(join(dir,'native-queue-calls.jsonl')),false);
  const db=new DatabaseSync(join(dir,'control.sqlite'));try{assert.equal(db.prepare("SELECT status FROM rt_tasks WHERE task_id='T-1'").get().status,'waiting');assert.equal(db.prepare('SELECT state FROM rt_wakes WHERE id=?').get(wake.id).state,'finished');}finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('public trigger CLI detects a failed human-followup and starts one verified checkpoint continuation',async()=>{
 const {MessageTrigger}=await import('../runtime/message-trigger.mjs');const root=setup();let f;try{
  const dir=init(root,'one');bind(dir,'one');const TRIGGER='66666666-6666-4666-8666-666666666666',cfg={schema_version:2,transport:'native_queue',queue:{binary:'unused-by-trigger'},message_trigger:{enabled:true,thread_id:TRIGGER,workspace:dir,interval_ms:60000,authorization_ref:'actual-trigger-authority',source_message_id:'human:trigger',recovery_authorization_ref:join(dir,'recovery-authority.json')}};
  const human=nativeProof({thread:'main',workspace:dir,turn:'human-turn',message:'Process all items and recover existing owners',now:Date.now()});human.readback.turns[0].items[0].id='human:recover';writeFileSync(cfg.message_trigger.recovery_authorization_ref,JSON.stringify({enabled:true,allow_existing_owner_recovery:true,source_message_id:'human:recover',source_thread_id:'main',source_turn_id:'human-turn',verbatim_text:'Process all items and recover existing owners',human_authorization:human}));writeFileSync(join(dir,'runtime.json'),JSON.stringify(cfg));
  f=fixture(join(dir,'control.sqlite'),dir);f.advance(Date.now()-NOW);f.activate();f.event();const old=f.s.reserveQueuedWake('T-1').wake,prompt='Original human correction',action='original-human-action';
  f.c.db.prepare("UPDATE rt_wakes SET state='running',transport='native_followup',prompt=?,turn_id='failed-original-turn',started_at=? WHERE id=?").run(prompt,f.now(),old.id);f.s.diagnostic('followup-binding:'+old.id,{action_key:action});
  const payload={intent:'correction',thread_id:OWNER,source_message_id:'human:prior',source_thread_id:'main',source_turn_id:'prior-human-turn',verbatim_text:'Continue original work',prompt};f.c.db.prepare("INSERT INTO actions(action_key,kind,task_id,scope_key,digest,payload,state,owner,receipt,due,created_at,updated_at) VALUES (?,'human_input','T-1','scope','digest',?,'sent','main',?,0,?,?)").run(action,JSON.stringify(payload),JSON.stringify({outcome:'sent',native_result:{structuredContent:{threadId:OWNER}}}),f.now(),f.now());
  const actor=()=>nativeProof({thread:TRIGGER,workspace:dir,turn:'trigger-turn',now:Date.now()}),failed=()=>{const p=nativeProof({workspace:dir,turn:'failed-original-turn',status:'failed',now:Date.now()});p.readback.thread.status.type='systemError';p.readback.turns[0].error={message:'{"type":"invalid_request_error","message":"Codex: Bad Request"}'};p.readback.turns[0].items=[{type:'functionCallOutput',namespace:'codex_app',name:'send_message_to_thread',output:{truncated:false,text:`<codex_delegation>\n  <source_thread_id>main</source_thread_id>\n  <input>${prompt}</input>\n</codex_delegation>`}}];return p;};
  const trigger=input=>{const file=join(dir,'trigger-input.json');writeFileSync(file,JSON.stringify(input));const r=run(dir,'workflow.mjs',['runtime','trigger','--file',file]);assert.equal(r.status,0,JSON.stringify(r));return r.json;};
  assert(trigger({op:'run',native_proof:actor()}).allowed);assert.equal(trigger({op:'pending',limit:1}).executions.length,1);assert(trigger({op:'watch',wake_id:old.id,native_proof:failed(),actor_proof:actor()}).resume);
  f.advance(Date.now()-f.now());const next=f.s.reserveQueuedWake('T-1').wake,q=new MessageTrigger(f.c,cfg);assert(q.registerTask(f.s.task('T-1'),next,'Current accepted goal').registered);
  const id=next.id,p=trigger({op:'prepare',id,native_proof:failed(),actor_proof:actor()}),claim=trigger({op:'claim',id,digest:p.digest,native_proof:failed(),actor_proof:actor()});assert(claim.send);
  trigger({op:'settle',id,attempt_id:claim.attempt_id,native_result:{structuredContent:{threadId:OWNER}},evidence_ref:'actual-native-send-fixture',actor_proof:actor()});
  const actual=nativeProof({workspace:dir,turn:'actual-resumed-turn',now:Date.now()});actual.readback.turns[0].items=[{type:'functionCallOutput',namespace:'codex_app',name:'send_message_to_thread',output:{truncated:false,text:`<codex_delegation>\n  <source_thread_id>${TRIGGER}</source_thread_id>\n  <input>${claim.arguments.prompt}</input>\n</codex_delegation>`}}];assert(trigger({op:'observe',id,native_proof:actual,actor_proof:actor()}).execution_observed);
  const begun=run(dir,'workflow.mjs',['runtime','op'],{op:'begin',task_id:'T-1',wake_id:id,native_proof:actual});assert.equal(begun.status,0,JSON.stringify(begun));assert.equal(f.s.openWake('T-1').turn_id,'actual-resumed-turn');assert.equal(f.c.db.prepare('SELECT state FROM rt_wakes WHERE id=?').get(old.id).state,'ended_unresolved');assert.equal(existsSync(join(dir,'native-queue-calls.jsonl')),false);
 }finally{f?.c.close();rmSync(root,{recursive:true,force:true});}
});

test('the shipped product example passes design and delivery checks without runtime', t => {
  const kit=mkdtempSync(join(tmpdir(),'wf-quality-example-'));
  t.after(()=>rmSync(kit,{recursive:true,force:true}));
  cpSync(join(source,'t3'),join(kit,'t3'),{recursive:true});
  cpSync(join(source,'guards'),join(kit,'guards'),{recursive:true});
  cpSync(join(source,'workflow.mjs'),join(kit,'workflow.mjs'));
  const example=readFileSync(join(source,'QUALITY_PLAYBOOK.md'),'utf8').split('```json\n')[1].split('\n```')[0];
  const file=join(kit,'sample.json');
  writeFileSync(file,example);
  for (const stage of ['brief','design','delivery']) {
    const args=['t3','quality-check','--file',file,'--stage',stage];
    if(stage==='delivery')args.push('--revision','demo-v2');
    const result=run(kit,'workflow.mjs',args);
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.json.ok,true);
    if(stage==='brief')assert.equal(result.json.brief.choice,undefined);
  }
});
