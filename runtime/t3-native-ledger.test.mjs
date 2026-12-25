import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {T3NativeLedger,runT3Ledger} from './t3-native-ledger.mjs';
import {t3Main} from './t3-preparation.mjs';

function fixture(t,attention={}){
  const root=mkdtempSync(join(tmpdir(),'workflow-t3-native-'));
  writeFileSync(join(root,'t3-workflow.json'),JSON.stringify({backend:'t3-native',project_id:'project',environment_id:'environment',roles:{main:{thread_id:'main'},discovery:{thread_id:'discovery'},maintenance:{thread_id:'maintenance'}},authority:{agent_authored_message_ids:['install-relay']},attention}));
  const ledger=new T3NativeLedger(root);t.after(()=>{ledger.close();rmSync(root,{recursive:true,force:true});});
  let sequence=0;
  const proof=(thread='main',items=[],extra={})=>{
    const body={thread:{threadId:thread,projectId:'project',createdBy:'agent',creationSource:'mcp',providerInstanceId:'codex',model:'selected-model',runtimeMode:'full-access',...extra},items};
    const evidence_ref=join(root,`native-${++sequence}.json`);
    writeFileSync(evidence_ref,JSON.stringify({call:{tool:'t3_thread_read',args:{environmentId:'environment'}},response:{content:[{type:'text',text:JSON.stringify(body)}],isError:false}}));
    return {source:'t3code.mcp.t3_thread_read',evidence_ref};
  };
  const human=(messageId='human-request',text='Implement the accepted scope',thread='main',extra={})=>proof(thread,[{type:'user_message',messageId,text,createdBy:'user',creationSource:'web',textTruncated:false,...extra}]);
  const request={canonical_key:'repo:accepted-scope',objective:'Implement accepted scope',requirements:['A verified outcome'],workspace:root,project_id:'project',source_message_id:'human-request',verbatim_text:'Implement the accepted scope'};
  const register=()=>ledger.register({...request,native_proof:human()}).task;
  const bind=(id)=>ledger.bind({task_id:id,thread_id:'owner',environment_id:'environment',native_proof:proof('owner')});
  const decision=(id,extra={})=>ledger.decision({task_id:id,case_id:'case',question:'Which approach?',recommendation:'A',options:[{id:'A'},{id:'B'}],scope:'current task only',evidence_refs:['report'],discussion_thread_id:'discussion',independent_steps:['Continue profiling'],...extra});
  const answer=()=>ledger.answer({case_id:'case',expected_revision:1,option_id:'A',source_message_id:'human-choice',verbatim_text:'Choose A',native_proof:human('human-choice','Choose A','discussion')});
  return {root,ledger,proof,human,request,register,bind,decision,answer};
}

test('native control leaves actual attention to T3 and records owner answers without a local relay or status change',t=>{
  const f=fixture(t),task=f.register();f.bind(task.task_id);
  f.ledger.nativeControl=true;
  f.ledger.config.control_plane={execution:'t3_native',decision_relay:false};
  f.decision(task.task_id,{discussion_thread_id:'owner'});
  const before=f.ledger.db.prepare('SELECT * FROM decisions WHERE case_id=?').get('case');
  assert.equal(before.attention,'Native');
  assert.throws(()=>f.ledger.attention({case_id:'case',state:'Settled'}),/Attention belongs to T3/);
  assert.throws(()=>f.ledger.answer({case_id:'case',expected_revision:1,option_id:'A',source_message_id:'choice',verbatim_text:'Choose A',native_proof:f.human('choice','Choose A','main')}),/different workflow conversation/);
  const result=f.ledger.answer({case_id:'case',expected_revision:1,option_id:'A',source_message_id:'choice',verbatim_text:'Choose A',native_proof:f.human('choice','Choose A','owner')});
  assert.equal(result.native,null);assert.equal(result.delivery,'in_thread');
  assert.equal(f.ledger.db.prepare('SELECT attention FROM decisions WHERE case_id=?').get('case').attention,'Native');
  const pending=f.ledger.pending();assert.equal(pending.authority.execution,'t3_native');
  assert.equal(pending.tasks[0].native_execution_status,null);assert.equal(pending.tasks[0].state,undefined);
  assert.deepEqual(pending.deliveries,[]);
});

test('actual human admission deduplicates and rejects relay, truncated and wrong-source authority',t=>{
  const f=fixture(t),task=f.register();
  assert.equal(f.register().task_id,task.task_id);
  assert.equal(task.task_id,'T3-001');
  for(const native_proof of [f.human('human-request',f.request.verbatim_text,'other'),f.human('human-request',f.request.verbatim_text,'main',{createdBy:'agent',creationSource:'mcp'}),f.human('human-request',f.request.verbatim_text,'main',{textTruncated:true})])
    assert.throws(()=>f.ledger.register({...f.request,native_proof}),/Human source|Actual complete human/);
  assert.throws(()=>f.ledger.register({...f.request,source_message_id:'install-relay',native_proof:f.human('install-relay')}),/Installation relay/);
  assert.throws(()=>f.ledger.register({...f.request,objective:'Broader scope',native_proof:f.human()}),/immutable/);
  assert.throws(()=>f.ledger.register({...f.request,project_id:'other',native_proof:f.human()}),/workflow project/);
});

test('binding preserves one original owner across fresh readback paths and rejects service or wrong project/mode',t=>{
  const f=fixture(t),task=f.register();f.bind(task.task_id);
  assert.equal(f.bind(task.task_id).owner.thread_id,'owner');
  assert.throws(()=>f.ledger.bind({task_id:task.task_id,thread_id:'discovery',environment_id:'environment',native_proof:f.proof('discovery')}),/service role/);
  for(const extra of [{projectId:'other'},{runtimeMode:'approval-required'}])assert.throws(()=>f.ledger.bind({task_id:task.task_id,thread_id:'owner',environment_id:'environment',native_proof:f.proof('owner',[],extra)}),/project proof|Full access/);
});

test('a direct human in a bound original owner can admit an independent followup through the public ledger',async t=>{
  const f=fixture(t),parent=f.register();f.bind(parent.task_id);
  const before=f.ledger.task(parent.task_id);
  const input={op:'register',...f.request,canonical_key:'repo:independent-followup',source_task_id:parent.task_id,source_message_id:'followup',verbatim_text:'Create another task to investigate this direction',native_proof:f.human('followup','Create another task to investigate this direction','owner')};
  const file=join(f.root,'followup-operation.json');writeFileSync(file,JSON.stringify(input));let result;
  await t3Main(['ledger','--instance',f.root,'--file',file],{output:v=>result=v});
  assert.equal(result.created,true);assert.equal(result.task.task_id,'T3-002');
  assert.equal(result.task.data.source_task_id,parent.task_id);
  assert.equal(result.task.data.source.thread_id,'owner');
  assert.equal(result.task.data.source.message_id,'followup');assert.equal(result.task.owner,null);
  assert.equal(f.ledger.register({...input,native_proof:f.human('followup',input.verbatim_text,'owner')}).created,false);
  assert.deepEqual(f.ledger.task(parent.task_id),before);
  assert.equal(runT3Ledger(f.root,{op:'get',task_id:result.task.task_id}).data.source_task_id,parent.task_id);
  assert.deepEqual(f.ledger.pending().deliveries,[]);
});

test('followup admission requires the named original binding and complete direct human provenance',t=>{
  const f=fixture(t),parent=f.register();
  const input={...f.request,canonical_key:'repo:independent-followup',source_task_id:parent.task_id,source_message_id:'followup',verbatim_text:'Create another task',native_proof:f.human('followup','Create another task','owner')};
  assert.throws(()=>f.ledger.register(input),/bound original owner/);
  f.bind(parent.task_id);
  assert.throws(()=>f.ledger.register({...input,source_task_id:'missing'}),/bound original owner/);
  assert.throws(()=>f.ledger.register({...input,source_task_id:undefined}),/different workflow conversation/);
  const invalid=[
    f.human('followup',input.verbatim_text,'another-owner'),
    f.human('followup',input.verbatim_text,'main'),
    f.human('followup',input.verbatim_text,'owner',{createdBy:'agent',creationSource:'mcp'}),
    f.human('followup',input.verbatim_text,'owner',{textTruncated:true}),
    f.human('followup',input.verbatim_text,'owner',{visibility:'inherited',sourceThreadId:'main'}),
    f.proof('owner',[{type:'user_message',messageId:'followup',text:input.verbatim_text,createdBy:'user',creationSource:'web',textTruncated:false}],{projectId:'other'})
  ];
  for(const native_proof of invalid)assert.throws(()=>f.ledger.register({...input,native_proof}),/Human source|Actual complete human/);
  assert.equal(f.ledger.pending().tasks.length,1);
});

test('decision result is queued once without interrupting owner; unknown is reconciled by actual exact run',t=>{
  const f=fixture(t),task=f.register();f.bind(task.task_id);f.decision(task.task_id);
  const result=f.answer(),p=result.native.arguments;
  assert.equal(p.mode,'queue');assert.equal(p.threadId,'owner');assert.equal(result.execution_verified,false);
  assert.equal(f.answer().already_answered,true);
  assert.equal(f.ledger.pending().deliveries.length,1);
  const receipt={threadId:'owner',messageId:'accepted-message',runId:'accepted-run',delivery:'started'};
  f.ledger.settle({delivery_key:result.delivery_key,outcome:'unknown',native_result:{failure:'transport closed'}});
  assert.throws(()=>f.ledger.settle({delivery_key:result.delivery_key,outcome:'sent',native_result:receipt}),/receipt required/);
  const native_proof=f.proof('owner',[{type:'user_message',messageId:receipt.messageId,runId:receipt.runId,text:p.message,createdBy:'agent',creationSource:'mcp',textTruncated:false}]);
  const saved=JSON.parse(readFileSync(native_proof.evidence_ref,'utf8')),body=JSON.parse(saved.response.content[0].text);
  body.recentRuns=[{runId:receipt.runId,providerInstanceId:'codex',model:'selected-model',status:'completed',startedAt:'2026-11-12T01:00:00Z',completedAt:'2026-11-12T01:01:00Z'}];
  saved.response.content[0].text=JSON.stringify(body);writeFileSync(native_proof.evidence_ref,JSON.stringify(saved));
  assert.equal(f.ledger.observe({delivery_key:result.delivery_key,receipt,native_proof}).execution_started,true);
  assert.equal(f.ledger.pending().deliveries.length,0);
  assert.equal(f.ledger.task(task.task_id).state,'assigned');
});

test('owner-thread decisions accept a direct human answer without sending it back to the owner',t=>{
  const f=fixture(t,{decision_location:'owner_thread'}),task=f.register();f.bind(task.task_id);
  const decision=f.decision(task.task_id,{discussion_thread_id:undefined});
  assert.equal(JSON.parse(decision.data).discussion_thread_id,'owner');
  const input={case_id:'case',expected_revision:1,option_id:'A',source_message_id:'owner-choice',verbatim_text:'Choose A',native_proof:f.human('owner-choice','Choose A','owner',{runId:'human-run'})};
  const result=f.ledger.answer(input);
  assert.equal(result.delivery,'in_thread');assert.equal(result.native,null);
  assert.equal(result.execution_verified,false);
  assert.deepEqual(f.ledger.pending().deliveries,[]);
  assert.deepEqual(f.ledger.pending().decisions,[]);
  assert.equal(f.ledger.answer(input).already_answered,true);
  const stored=JSON.parse(f.ledger.db.prepare('SELECT answer FROM decisions WHERE case_id=?').get('case').answer);
  assert.equal(stored.source.thread_id,'owner');assert.equal(stored.source.run_id,'human-run');
  assert.throws(()=>f.ledger.answer({...input,option_id:'B'}),/replace an applied/);
  f.decision(task.task_id,{discussion_thread_id:undefined,question:'A changed choice?'});
  assert.throws(()=>f.ledger.answer(input),/revision changed/);
});

test('owner-thread policy preserves the original owner and rejects separate discussion routing',t=>{
  const f=fixture(t,{decision_location:'owner_thread'}),task=f.register();
  assert.throws(()=>f.decision(task.task_id,{discussion_thread_id:undefined}),/bound.*owner/);
  f.bind(task.task_id);
  assert.throws(()=>f.decision(task.task_id),/original owner thread/);
  f.decision(task.task_id,{discussion_thread_id:'owner'});
  assert.throws(f.answer,/different workflow conversation/);
  assert.throws(()=>f.ledger.answer({case_id:'case',expected_revision:1,option_id:'A',source_message_id:'choice',verbatim_text:'Choose A',native_proof:f.human('choice','Choose A','main')}),/different workflow conversation/);
  assert.equal(f.ledger.task(task.task_id).owner.thread_id,'owner');
  assert.equal(f.ledger.pending().decisions.length,1);
});

test('owner answers reject inherited, agent-authored, wrong-project and truncated human proof',t=>{
  const f=fixture(t,{decision_location:'owner_thread'}),task=f.register();f.bind(task.task_id);
  f.decision(task.task_id,{discussion_thread_id:undefined});
  const input={case_id:'case',expected_revision:1,option_id:'A',source_message_id:'choice',verbatim_text:'Choose A'};
  const invalid=[
    f.human('choice','Choose A','other-owner'),
    f.human('choice','Choose A','owner',{createdBy:'agent',creationSource:'mcp'}),
    f.human('choice','Choose A','owner',{textTruncated:true}),
    f.human('choice','Choose A','owner',{visibility:'inherited',sourceThreadId:'main'}),
    f.proof('owner',[{type:'user_message',messageId:'choice',text:'Choose A',createdBy:'user',creationSource:'web',textTruncated:false}],{projectId:'other'})
  ];
  for(const native_proof of invalid)assert.throws(()=>f.ledger.answer({...input,native_proof}),/Human source|Actual complete human/);
  assert.equal(f.ledger.pending().decisions.length,1);
  assert.deepEqual(f.ledger.pending().deliveries,[]);
});

test('an in-thread answer survives reopening the ledger without preparing another execution',t=>{
  const f=fixture(t,{decision_location:'owner_thread'}),task=f.register();f.bind(task.task_id);
  f.decision(task.task_id,{discussion_thread_id:undefined});
  const input={op:'answer',case_id:'case',expected_revision:1,option_id:'B',source_message_id:'choice',verbatim_text:'Choose B',native_proof:f.human('choice','Choose B','owner')};
  assert.equal(runT3Ledger(f.root,input).delivery,'in_thread');
  assert.equal(runT3Ledger(f.root,input).already_answered,true);
  assert.deepEqual(runT3Ledger(f.root,{op:'pending'}).deliveries,[]);
});

test('changed decisions preserve prior answers and deliveries and reject stale answers',t=>{
  const f=fixture(t),task=f.register();f.bind(task.task_id);f.decision(task.task_id);f.answer();
  assert.equal(f.decision(task.task_id).revision,1);
  assert.equal(f.decision(task.task_id,{question:'A different scoped choice?'}).revision,2);
  assert.throws(f.answer,/revision changed/);
  const prior=JSON.parse(f.ledger.db.prepare('SELECT snapshot FROM decision_history WHERE case_id=? AND revision=1').get('case').snapshot);
  assert.equal(JSON.parse(prior.answer).option_id,'A');assert.equal(f.ledger.pending().deliveries.length,1);
});

test('snooze and settle affect attention only and never invent an answer or pause task',t=>{
  const f=fixture(t),task=f.register();f.bind(task.task_id);f.decision(task.task_id);
  const original=f.ledger.task(task.task_id);
  for(const state of ['Snoozed','Settled']){
    const r=f.ledger.attention({case_id:'case',state,until:new Date(Date.now()+3600000).toISOString()});
    assert.equal(r.owner_paused,false);assert.equal(r.human_answer_granted,false);
    assert.deepEqual(f.ledger.task(task.task_id),original);
    assert.equal(f.ledger.pending().decisions.length,1);
  }
  assert.throws(()=>f.ledger.attention({case_id:'case',state:'Snoozed',until:'yesterday'}),/future time/);
});

test('native content-envelope receipt is accepted but wrong target and error envelope are rejected',t=>{
  const f=fixture(t),task=f.register();f.bind(task.task_id);f.decision(task.task_id);const r=f.answer();
  const receipt={threadId:'owner',messageId:'message',runId:'run',delivery:'queued'};
  assert.throws(()=>f.ledger.settle({delivery_key:r.delivery_key,native_result:{...receipt,threadId:'other'}}),/receipt required/);
  assert.throws(()=>f.ledger.settle({delivery_key:r.delivery_key,native_result:{isError:true,structuredContent:receipt}}),/send failed/);
  assert.equal(f.ledger.settle({delivery_key:r.delivery_key,native_result:{content:[{type:'text',text:JSON.stringify(receipt)}]}}).accepted,true);
  assert.equal(f.ledger.settle({delivery_key:r.delivery_key,native_result:receipt}).already_accepted,true);
});

test('public CLI persists native instance data across reopen without starting an execution',async t=>{
  const f=fixture(t);const task=f.register();const file=join(f.root,'operation.json');writeFileSync(file,JSON.stringify({op:'pending'}));let result;
  await t3Main(['ledger','--instance',f.root,'--file',file],{output:v=>result=v});
  assert.equal(result.tasks[0].task_id,task.task_id);assert.deepEqual(result.deliveries,[]);
  assert.equal(runT3Ledger(f.root,{op:'get',task_id:task.task_id}).data.objective,task.data.objective);
});

test('original owner reports preserve real wait and completion evidence without claiming acceptance or replaying stale state',t=>{
  const f=fixture(t),task=f.register();f.bind(task.task_id);
  function report(outcome,extra={}){
    const summary=outcome==='waiting'?'Waiting for a released dependency':'Scoped result verified';
    const native_proof=f.proof('owner',[{type:'assistant_message',messageId:outcome,runId:'run:'+outcome,text:summary,textTruncated:false}]);
    const saved=JSON.parse(readFileSync(native_proof.evidence_ref,'utf8')),body=JSON.parse(saved.response.content[0].text);
    body.recentRuns=[{runId:'run:'+outcome,status:'completed'}];saved.response.content[0].text=JSON.stringify(body);writeFileSync(native_proof.evidence_ref,JSON.stringify(saved));
    return {task_id:task.task_id,expected_version:1,report_key:outcome,message_id:outcome,outcome,summary,evidence_refs:['actual-report'],native_proof,...extra};
  }
  const wait=report('waiting',{wait_condition:'Dependency release'});
  assert.equal(f.ledger.report(wait).task.state,'waiting');
  const done=report('complete');assert.equal(f.ledger.report(done).business_acceptance,false);
  f.ledger.config.features={repair_check:{enabled:true}};
  const outcomes=[{id:'same-task',status:'failed'}];
  assert.throws(()=>f.ledger.report({...done,repair_outcomes:'[]',outcomes}),/Conflicting outcome/);
  assert.throws(()=>f.ledger.report({...done,outcomes}),/Repair check/);
  assert.throws(()=>f.ledger.report({...done,outcomes:[{id:'different',status:'passed'}]}),/immutable/);
  assert.equal(f.ledger.report(report('complete')).recorded,false);
  assert.equal(f.ledger.report(wait).task.state,'reported_complete');
  assert.throws(()=>f.ledger.report({...done,expected_version:2}),/task version/);
  assert.throws(()=>f.ledger.report({...done,summary:'Different result'}),/completed native owner/);
  assert.throws(()=>f.ledger.report({...done,native_proof:f.proof('other')}),/original owner/);
});

test('sync_terminal reconciles settled/completed/cancelled tasks idempotently with evidence proof without altering native attention',t=>{
  const f=fixture(t);
  const t1=f.ledger.register({...f.request,canonical_key:'canon:sync:1',native_proof:f.human()}).task;f.bind(t1.task_id);
  const t2=f.ledger.register({...f.request,canonical_key:'canon:sync:2',native_proof:f.human()}).task;f.ledger.bind({task_id:t2.task_id,thread_id:'owner-2',environment_id:'environment',native_proof:f.proof('owner-2')});
  const ev=join(f.root,'native-settled-proof.json');
  writeFileSync(ev,JSON.stringify({settled:[t1.task_id,t2.task_id]}));

  const res=runT3Ledger(f.root,{
    op:'sync_terminal',
    evidence_ref:ev,
    entries:[
      {task_id:t1.task_id,state:'settled',reason:'Confirmed in inbox'},
      {task_id:t2.task_id,state:'cancelled',reason:'Superseded'}
    ]
  });
  assert.equal(res.synced_count,2);
  assert.equal(res.skipped_count,0);
  assert.equal(res.native_attention_unchanged,true);
  assert.equal(runT3Ledger(f.root,{op:'get',task_id:t1.task_id}).state,'settled');
  assert.equal(runT3Ledger(f.root,{op:'get',task_id:t2.task_id}).state,'cancelled');

  // Idempotent second run
  const res2=runT3Ledger(f.root,{op:'sync_terminal',task_id:t1.task_id,state:'settled',evidence_ref:ev});
  assert.equal(res2.synced_count,0);
  assert.equal(res2.skipped_count,1);

  // Rejects non-terminal state and missing evidence file
  assert.throws(()=>runT3Ledger(f.root,{op:'sync_terminal',task_id:t1.task_id,state:'assigned',evidence_ref:ev}),/Terminal sync state/);
  assert.throws(()=>runT3Ledger(f.root,{op:'sync_terminal',task_id:t1.task_id,state:'settled',evidence_ref:join(f.root,'missing.json')}),/existing nonempty file/);
});

test('enrolled ledger tasks preserve assigned tier and block incomplete reports without affecting progress or earlier work',async t=>{
  const {qualityStep}=await import('../t3/quality-challenge.mjs');
  const f=fixture(t);
  const features={quality_playbook:{enabled:true},quality_challenge:{enabled:true,enabled_at:'2026-01-01T00:00:00Z'}};
  f.ledger.config.features=features;
  assert.throws(()=>f.register(),/quality_tier/);
  const task=f.ledger.register({...f.request,quality_tier:'standard',native_proof:f.human()}).task;
  assert.equal(task.data.quality_tier,'standard');
  assert.throws(()=>f.ledger.register({...f.request,quality_tier:'routine',native_proof:f.human()}),/immutable/);
  f.bind(task.task_id);
  const runId='reviewed';
  const message={type:'assistant_message',messageId:'result',runId,text:'Reviewed the change',textTruncated:false};
  const payload={task_id:task.task_id,expected_version:task.version,report_key:'report-1',outcome:'complete',
    summary:message.text,evidence_refs:['report-file'],message_id:message.messageId,
    native_proof:f.proof('owner',[message])};
  writeFileSync(payload.native_proof.evidence_ref,JSON.stringify({thread:{projectId:'project',threadId:'owner'},
    items:[message],recentRuns:[{runId,status:'completed'}]}));
  assert.throws(()=>f.ledger.report(payload),/quality_start_required/);
  assert.equal(f.ledger.report({...payload,report_key:'progress',outcome:'progress'}).recorded,true);
  const doc={owner_thread_id:'owner',task_id:task.task_id,tier:'standard',domain:'code',problem:'Reduce duplication',
    floor:'Keep behavior',priorities:['fewer states'],target:'Delete a shared flag'};
  for(const changes of [{tier:'routine'},{owner_thread_id:'different'},{task_id:task.canonical_key}]){
    assert.equal(qualityStep(f.root,f.ledger.config,{...doc,...changes},{stage:'start'}).ok,false);
  }
  assert(qualityStep(f.root,f.ledger.config,doc,{stage:'start'}).ok);
  assert.throws(()=>f.ledger.report({...payload,quality_tier:'routine'}),/quality_tier_mismatch/);
  assert.throws(()=>f.ledger.report(payload),/quality_result_required/);
  const done={...payload,quality_result:'Use one guarded transition to prevent a double wake.'};
  assert.equal(f.ledger.report(done).recorded,true);
  assert.equal(f.ledger.report(done).recorded,false);
});

test('one-task owners cannot substitute a new ID and late-bound legacy owners keep the task creation date',async t=>{
  const {qualityStep,qualityAcceptance}=await import('../t3/quality-challenge.mjs');
  const f=fixture(t);
  const old=f.register();
  const config=f.ledger.config;
  config.task_admission={independent_task_threads:true};
  config.features={quality_challenge:{enabled:true,enabled_at:new Date(old.created_at+1).toISOString()}};
  f.bind(old.task_id);
  const oldFields={task_id:old.task_id,owner_thread_id:'owner'};
  const unexpected=()=>{throw Error('The ledger must be authoritative for a bound task');};
  assert.equal(qualityAcceptance(f.root,config,oldFields,{lookupOwner:unexpected}).mode,'existing_task');
  const current=f.ledger.register({...f.request,canonical_key:'new-scope',quality_tier:'product',native_proof:f.human()}).task;
  f.ledger.bind({task_id:current.task_id,thread_id:'new-owner',environment_id:'environment',native_proof:f.proof('new-owner')});
  const unrelated={task_id:'PR-002',owner_thread_id:'new-owner',tier:'routine',domain:'code',problem:'Small change',floor:'Preserve behavior'};
  assert.equal(qualityStep(f.root,config,unrelated,{stage:'start'}).ok,false);
  assert.equal(qualityAcceptance(f.root,config,unrelated,{lookupOwner:unexpected}).ok,false);
  assert.equal(qualityAcceptance(f.root,config,{...oldFields,owner_thread_id:'new-owner'}).ok,false);
});

test('original failed outcome cannot silently wait or complete while an incident can still be reported',t=>{
  const f=fixture(t),task=f.register();f.bind(task.task_id);
  f.ledger.config.features={repair_check:{enabled:true}};
  const summary='The required capture failed. Waiting for another sample.';
  const native_proof=f.proof('owner',[{type:'assistant_message',messageId:'m',runId:'r',text:summary,textTruncated:false}]);
  const saved=JSON.parse(readFileSync(native_proof.evidence_ref,'utf8')),body=JSON.parse(saved.response.content[0].text);
  body.recentRuns=[{runId:'r',status:'completed'}];
  writeFileSync(native_proof.evidence_ref,JSON.stringify(body));
  const req={task_id:task.task_id,expected_version:1,report_key:'capture',message_id:'m',
    summary,evidence_refs:['actual-report'],native_proof};
  for(const outcome of ['waiting','complete'])
    assert.throws(()=>f.ledger.report({...req,outcome}),/Repair check required/);
  assert.equal(f.ledger.report({...req,outcome:'blocked'}).recorded,true);
});

test('registration returns the permanent number and the unchanged callback key',t=>{
  const f=fixture(t);f.ledger.config.task_prefix='LD';
  const task=f.register();
  assert.equal(task.task_number,'LD-1');assert.equal(task.task_id,'T3-001');
  const bound=f.bind(task.task_id);
  assert.equal(bound.task_number,'LD-1');
  assert.equal(f.register().task_number,'LD-1');
  assert.equal(f.ledger.task('T3-001').owner.thread_id,'owner');
});

test('ledger registration rejects public task number canonical keys before commit',t=>{
  const f=fixture(t);f.ledger.config.task_prefix='AB';
  assert.throws(()=>f.ledger.register({...f.request,canonical_key:'AB-1',native_proof:f.human()}),
    /Public task number AB-1 is not a canonical task key/);
  assert.equal(f.ledger.pending().tasks.length,0);
  assert.equal(existsSync(join(f.root,'task-numbers.sqlite')),false);
});
