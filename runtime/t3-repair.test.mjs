import test from 'node:test';
import assert from 'node:assert/strict';
import {audit, check, checkReport} from '../t3/repair.mjs';

const wire = '首笔自然订单验收失败，返回 invalid_wire。明晚继续复核。';
const seq = 'order-2 发单瞬间盘口还原失败，错误 unsupported_sequence。今晚正式归档复核。';
const origin = {projectId:'example',threadId:'chat'};
const item = (text,position) => ({position,text,type:'assistant_message',status:'completed',
  sourceThreadId:'chat',visibility:'local',messageId:'m'+position,runId:'r'+position,textTruncated:false});
const page = (afterPosition,items,hasMore=false) => ({afterPosition,thread:origin,items,
  nextPosition:items.at(-1)?.position??null,hasMore});
const request = {threadId:'chat',afterPosition:-1,throughPosition:12,
  pages:[page(-1,[item(wire,3)],true),page(3,[item('服务已部署',6),item(seq,12)])]};
const verify = input => check('example',input);
test('missed failures in successful runs with an empty task list survive later deployment',()=>{
  const r=audit('example',request);
  assert.equal(r.complete,true);
  assert.deepEqual(r.candidates.map(x=>x.position),[3,12]);
  assert.equal(r.messages,3);
  assert.equal(r.safeCursor,-1);
  assert.equal(r.candidates[0].id,audit('example',request).candidates[0].id);
  assert.ok(!JSON.stringify(r).includes('invalid_wire'));
  for(const text of [wire,seq])assert.equal(verify({text}).ok,false);
});
test('a structured failure overrides a positive summary and an empty register',()=>{
  assert.equal(verify({text:'All good',outcomes:[{id:'capture-2',status:'failed'}]}).ok,false);
  assert.equal(verify({text:'Already recovered',outcomes:[{id:'a',status:'passed'}]}).ok,true);
  assert.equal(verify({text:'No change',outcomes:[{id:'a',status:'missing'}]}).ok,false);
});

import {repairCommand,sweep} from '../t3/repair.mjs';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {t3Main} from '../t3/cli.mjs';
const config={project_id:'example',features:{repair_check:{enabled:true}}};
const id=verify({text:seq}).issues[0].id;
const proof={id,status:'started',occurrence:'order-2',reason:'reproduced on archived frame',evidence:'fixture/2',owner:'fixer',runId:'run2',workItemId:'cmd',
  workExcerpt:'replay order-2',read:{
    thread:{threadId:'fixer',projectId:'example',latestRunId:'run2',activeRunId:'run2',settled:false,archived:false},
    recentRuns:[{runId:'run2',startedAt:'2026-01-01T00:00:00Z',status:'running'}],
    items:[{sourceThreadId:'fixer',runId:'run2',itemId:'cmd',type:'command_execution',text:'replay order-2',textTruncated:false,status:'completed',visibility:'local'}]
  }};
function tryProof(p){return verify({text:seq,dispositions:[p]});}
test('queue, unknown sends and claims cannot pass or cause a second dispatch',()=>{
  for(const status of ['queued','unknown','claimed']){
    const result=tryProof({...proof,status});
    assert.equal(result.ok,false);
    assert.equal(result.automatic_dispatch,false);
    assert.equal(result.issues[0].action,'reconcile_original_no_resend');
  }
  assert.equal(tryProof(proof).ok,true);
  for(const change of [
    x=>x.read.thread.projectId='other',x=>x.read.thread.latestRunId='next',
    x=>x.read.items[0].type='assistant_message',x=>x.read.items[0].textTruncated=true,
    x=>x.read.recentRuns[0].status='queued',x=>x.occurrence='order-1',
    x=>x.read.thread.settled=true,x=>x.read.items[0].sourceThreadId='not-owner'
  ]){
    const p=structuredClone(proof);change(p);assert.throws(()=>tryProof(p));
  }
});
test('explicit stops preserve the dependency, never clear independent failures',()=>{
  const d={...proof,status:'hold',basis:'human_stop',actor:'operator',unlock:'specific authorization'};
  assert.equal(tryProof(d).ok,true);
  assert.equal(tryProof(d).acceptance,false);
  assert.throws(()=>tryProof({...d,unlock:''}));
  assert.throws(()=>verify({text:wire,dispositions:[d]}));
  assert.equal(verify({text:seq+'\n'+wire,dispositions:[d]}).ok,false);
});
test('missing, truncated and in-flight pages do not advance audit coverage',()=>{
  for(const change of [
    x=>x.pages.pop(), x=>x.pages[1].afterPosition=8,
    x=>x.pages[0].items[0].textTruncated=true,x=>x.pages[1].items[1].status='running'
  ]){
    const p=structuredClone(request);change(p);
    const result=audit('example',p);assert.equal(result.complete,false);assert.equal(result.safeCursor,-1);
  }
  assert.throws(()=>audit('elsewhere',request));
  const plain=page(-1,[item('green',1)]);
  const missed={threadId:'chat',afterPosition:-1,throughPosition:1,pages:[plain],
    observations:[{position:1,status:'failed',id:'silent'}]};
  assert.equal(audit('example',missed).unresolved,1);
});
test('independent inventory catches an omitted settled side chat without a task',()=>{
  const row={...origin,settled:true,status:'completed',updatedAt:'2026-02-03T03:00:00Z',itemCount:13,latestRunId:'r12'};
  const input={since:'2026-02-01T00:00:00Z',inventory:[{cursor:0,projectId:'example',total:1,nextCursor:null,threads:[row]}],windows:[]};
  assert.deepEqual(sweep('example',input).gaps,['chat']);
  input.windows=[{...request,head:{thread:row,items:[item(seq,12)]}}];
  const r=sweep('example',input);assert.equal(r.complete,true);assert.equal(r.ok,false);
  assert.equal(r.checked[0].unresolved,2);
  input.inventory[0].nextCursor=1;assert.equal(sweep('example',input).complete,false);
});
test('CLI gates delivery, accepts matching dispositions, rejects stale evidence',async t=>{
  const root=mkdtempSync(join(tmpdir(),'repair-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const fields={kind:'completion',task_id:'capture',owner_thread_id:'chat',event_key:'order-2',summary:seq,title:'Readback',background:'Natural order',links:'local'};
  const input={fields};const issue=repairCommand(root,config,'record',input).issues[0];
  input.dispositions=[{...proof,id:issue.id}];
  const result=repairCommand(root,config,'record',input);
  assert.equal(result.repair_ref,repairCommand(root,config,'record',input).repair_ref);
  assert.equal(checkReport(root,config,fields).ok,false);
  fields.repair_ref=result.repair_ref;
  assert.equal(checkReport(root,config,fields).ok,true);
  for(const key of ['task_id','event_key','owner_thread_id','summary']){
    assert.throws(()=>checkReport(root,config,{...fields,[key]:'changed'}));
  }
  writeFileSync(join(root,'t3-workflow.json'),JSON.stringify(config));
  const file=join(root,'handoff');
  delete fields.repair_ref;
  writeFileSync(file,'[INBOX_HANDOFF]\n'+Object.entries(fields).map(([k,v])=>k+': '+v).join('\n'));
  const saved=process.exitCode;
  try{
    let out;
    await t3Main(['preflight-handoff','--instance',root,'--file',file,'--task-type','exempt'],{output:x=>out=x});
    assert.equal(out.ok,false);
    assert.ok(out.blockers.some(b=>b.code==='repair_check_required'),JSON.stringify(out));
  }finally{process.exitCode=saved;}
});

test('dispatch is not work and neither a sibling nor an omitted outcome covers this failure',()=>{
  const sent=structuredClone(proof);
  Object.assign(sent.read.items[0],{type:'dynamic_tool',text:'t3_thread_send replay order-2 queued'});
  assert.throws(()=>tryProof(sent));
  const text='order-1 failed\norder-2 failed';
  const dispositions=verify({text}).issues.map(v=>({...proof,id:v.id,occurrence:'order-1',status:'hold',actor:'operator',basis:'human_stop',unlock:'explicit release'}));
  assert.throws(()=>verify({text,dispositions}));
  const fields={summary:'All clear',event_key:'e',task_id:'t',owner_thread_id:'a',outcomes:[{id:'other',status:'failed'}]};
  assert.equal(checkReport('.',config,fields).ok,false);
  assert.equal(checkReport('.',config,{...fields,repair_outcomes:JSON.stringify(fields.outcomes)}).ok,false);
});
test('missing unresolved thread and stale forward message remain gaps',()=>{
  const row={...origin,updatedAt:'2026-02-03T03:00:00Z',itemCount:13,latestRunId:'r12'};
  const input={since:'2026-02-01T00:00:00Z',inventory:[{cursor:0,projectId:'example',total:1,nextCursor:null,threads:[row]}],
    windows:[{...request,head:{thread:row,items:[item('different',12)]}}],
    cursors:{gone:{position:4,unresolved:true}}};
  assert.deepEqual(sweep('example',input).gaps.sort(),['chat','gone']);
});
test('work for order-20 cannot cover order-2 and an empty alias cannot mask actual outcomes',()=>{
  const p=structuredClone(proof);p.read.items[0].text='replay order-20';
  assert.throws(()=>tryProof(p));
  const fields={task_id:'capture',event_key:'e',owner_thread_id:'o',summary:'healthy',
    repair_outcomes:'[]',outcomes:[{id:'x',status:'failed'}]};
  assert.throws(()=>checkReport('.',config,fields));
  assert.throws(()=>repairCommand('.',config,'record',{fields,outcomes:[]}));
});
test('unresolved observations survive omission on the next pass',()=>{
  const row={...origin,updatedAt:'2026-02-03T03:00:00Z',itemCount:2,latestRunId:'r1'};
  const input={since:'2026-02-01T00:00:00Z',inventory:[{cursor:0,projectId:'example',total:1,nextCursor:null,threads:[row]}],
    windows:[{threadId:'chat',afterPosition:-1,throughPosition:1,head:{thread:row,items:[item('ok',1)]},
      pages:[page(-1,[item('ok',1)])],observations:[{position:1,id:'capture',status:'failed'}]}]};
  const first=sweep('example',input).checked[0];assert.equal(first.unresolved,1);
  input.cursors={chat:{position:first.safeCursor,unresolved:first.unresolved,unresolvedIds:first.unresolvedIds}};
  delete input.windows[0].observations;
  const next=sweep('example',input);
  assert.equal(next.ok,false);assert.equal(next.checked[0].safeCursor,-1);
  assert.deepEqual(next.checked[0].unresolvedIds,first.unresolvedIds);
});
