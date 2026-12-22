import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {generateSigningKeypair,signWebBatch,claimWebBatch,recordWebForward,requestDecisionRecheck,
  classifyWebCard,recheckKey,ackWebReceipts} from '../t3/web-decision-batch.mjs';
import {recordUpgrade} from '../t3/upgrade.mjs';
import {CommandCenterStore} from '../command-center/store.mjs';
import {createCommandCenterServer,decisionFeed} from '../command-center/server.mjs';

const concern={tldr:'The second option has a recurring cost.',evidence:'The budget covers one night only.',
  impact:'The higher price continues each month.',recommendation:'Keep the current size.',question:'Do you want the recurring cost?'};
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'cc-review-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const key=generateSigningKeypair();
  const project={id:'demo',name:'Demo',project_id:'project',hub_thread_id:'hub',instance_dir:root};
  const cards=['storage','logs','metrics'].map(name=>({event_key:name,kind:'decision',title:name,
    owner_thread_id:'owner-'+name,options:['1 Keep current','2 Increase']}));
  const config={project_id:'project',roles:{main:'hub',decision_report_inbox:'hub'},
    features:{decision_recheck:{enabled:true}},
    authority:{web_command_center:{enabled:true,key_id:key.key_id,public_key_pem:key.public_key_pem}}};
  const inbox={schema_version:2,open_decisions:cards,pending_completions:[]};
  const file=join(root,'decision-inbox.json'),stateFile=join(root,'web-submission-state.json');
  writeFileSync(join(root,'t3-workflow.json'),JSON.stringify(config));
  writeFileSync(file,JSON.stringify(inbox));
  const state=()=>JSON.parse(readFileSync(stateFile,'utf8'));
  const select=(i,choice_num='2')=>({project_id:'demo',event_key:cards[i].event_key,choice_num,
    presentation_digest:classifyWebCard(cards[i]).presentation_digest});
  const signed=(id,extra={})=>signWebBatch({schema_version:1,project_id:'project',hub_thread_id:'hub',key_id:key.key_id,
    issued_at:new Date().toISOString(),expires_at:new Date(Date.now()+600000).toISOString(),submission_id:id,
    items:[{...select(0),item_id:'item-'+id,recheck_supported:true,...extra}]},key.private_key_pem);
  return {root,key,project,cards,inbox,file,stateFile,state,select,signed};
}

test('one disputed click without a note returns a visible card, keeps siblings moving and requires informed resubmission',async t=>{
  const {root,key,project,file,inbox,state,select,signed}=fixture(t);
  const store=new CommandCenterStore(join(root,'db.sqlite'));
  const delivered=[];
  const srv=createCommandCenterServer({host:'127.0.0.1',port:0,projects:[project],store,signingKey:key,
    transport:{isConfigured:()=>true,async sendWebBatch(p,e){delivered.push(e);return {ok:true}}}});
  const base='http://127.0.0.1:'+(await srv.start()).port;
  t.after(async()=>{await srv.stop();store.close()});
  const sync=()=>store.saveProjectSnapshot(project.id,{inbox,webState:state(),webStateSynced:true});
  store.saveProjectSnapshot(project.id,{inbox});
  store.setPassword('example-password-only');
  const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},
    body:JSON.stringify({password:'example-password-only'})});
  const headers={Origin:base,Cookie:login.headers.get('set-cookie').split(';')[0],'Content-Type':'application/json','X-CC-CSRF':(await login.json()).csrf_token};
  const post=async(path,body)=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)});
  const submit=async(...selections)=>{
    const response=await post('/api/submissions',{selections});
    await srv.drainSubmissions();
    return response.status;
  };
  const get=async()=> (await fetch(base+'/api/overview',{headers})).json();
  assert.equal(await submit(select(0),select(1),select(2)),202);
  const original=delivered[0], result=claimWebBatch(root,original);
  assert.equal(result.claimed.length,3);
  const [first,...rest]=result.claimed;
  const args={submissionId:first.submission_id,itemId:first.item_id,concern};
  assert.equal(first.note,null);
  const data=join(root,'concern.json');
  writeFileSync(data,JSON.stringify(concern));
  const receipt=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('../workflow.mjs',import.meta.url)),
    't3','web-batch-recheck','--instance',root,'--submission-id',args.submissionId,'--item-id',args.itemId,'--file',data],{encoding:'utf8'}));
  assert.equal(receipt.receipt.outcome,'nonterminal');
  assert.equal(requestDecisionRecheck(root,args).unchanged,true);
  assert.equal(requestDecisionRecheck(root,{...args,concern:{...concern,impact:'Changed'}}).ok,false);
  assert.equal(recordWebForward(root,{...args,state:'sending'}).ok,false);
  for(const item of rest){
    const ref={submissionId:item.submission_id,itemId:item.item_id};
    assert.equal(recordWebForward(root,{...ref,state:'settled'}).ok,false);
    assert(recordWebForward(root,{...ref,state:'sending'}).ok);
    assert(recordWebForward(root,{...ref,state:'settled'}).ok);
  }
  assert.equal(claimWebBatch(root,original).already_terminal.length,3);
  assert.deepEqual(JSON.parse(readFileSync(file)),inbox);
  sync();
  const feed=await get(), source=feed.all_decisions.find(c=>c.event_key==='storage');
  assert.equal(feed.answers.length,1);
  assert.equal(source.recheck.answer.impact,concern.impact);
  assert.equal(source.recheck.answer.about_choice.num,'2');
  assert.equal(source.submission,null);
  assert.equal((await post('/api/answers/'+args.itemId+'/read',{})).status,200);
  assert.equal((await get()).answers.length,0);
  assert.equal((await get()).all_decisions.find(c=>c.event_key==='storage').recheck_id,source.recheck_id);
  assert.equal(await submit(select(0)),400);
  assert.equal(await submit({...select(0),recheck_id:'wrong'}),400);
  assert.equal(claimWebBatch(root,signed('stale')).rejected[0].reason,'decision_recheck_required');
  assert.equal(await submit({...select(0,'question'),note:'Why?'}),202);
  const question=claimWebBatch(root,delivered.at(-1)).claimed[0];
  assert.equal(question.choice_num,'question');
  assert(recordWebForward(root,{submissionId:question.submission_id,itemId:question.item_id,state:'nonterminal',
    answer:{tldr:'The price is monthly.'},reason:'answered'}).ok);
  sync();
  assert.equal(await submit(select(0)),400);
  assert.equal(await submit({...select(0),recheck_id:source.recheck_id}),202);
  const fresh=claimWebBatch(root,delivered.at(-1)).claimed[0];
  assert.equal(fresh.recheck_id,source.recheck_id);
  assert.equal(fresh.recheck_context.impact,concern.impact);
  assert.equal(requestDecisionRecheck(root,{submissionId:fresh.submission_id,itemId:fresh.item_id,concern}).reason,'concern_already_raised');
  for(const status of ['sending','settled']) assert(recordWebForward(root,{submissionId:fresh.submission_id,itemId:fresh.item_id,state:status}).ok);
  sync();
  assert.equal(state().rechecks[recheckKey('storage',first.presentation_digest)],undefined);
  assert.equal((await get()).all_decisions.find(c=>c.event_key==='storage').recheck_id,null);
  assert.equal(claimWebBatch(root,signed('stale-ack',{recheck_id:source.recheck_id})).rejected[0].reason,'decision_recheck_required');
});

test('never convert legacy, resumed, expired, stale, question or previously attempted work into a recheck', t=>{
  for(const mode of ['legacy','resumed','expired','changed','question','sending','target','skipped-after-send','empty']){
    const {root,stateFile,state,signed,inbox,file}=fixture(t);
    const envelope=signed(mode,mode==='legacy'?{recheck_supported:false}:mode==='question'?{choice_num:'question',note:'Why?'}:{});
    const first=claimWebBatch(root,envelope).claimed[0];
    const ids={submissionId:first.submission_id,itemId:first.item_id};
    if(mode==='resumed')claimWebBatch(root,envelope);
    if(mode==='changed'){inbox.open_decisions[0].title='Changed terms';writeFileSync(file,JSON.stringify(inbox));}
    if(mode==='sending')assert(recordWebForward(root,{...ids,state:'sending'}).ok);
    if(mode==='target'||mode==='skipped-after-send'){
      const data=state();
      data.claims.storage.targets={a:{status:'pending'},b:{status:'pending'}};
      writeFileSync(stateFile,JSON.stringify(data));
      assert(recordWebForward(root,{...ids,targetKey:'a',state:'sending'}).ok);
      if(mode==='skipped-after-send')assert(recordWebForward(root,{...ids,targetKey:'a',state:'skipped'}).ok);
    }
    const before=readFileSync(stateFile,'utf8');
    const res=requestDecisionRecheck(root,{...ids,concern:mode==='empty'?{...concern,evidence:''}:concern,
      nowMs:Date.now()+(mode==='expired'?1200000:0)});
    assert.equal(res.ok,false,mode);
    assert.equal(readFileSync(stateFile,'utf8'),before,mode);
  }
});

test('web upgrade must enter sending before it can take effect, including after interruption',t=>{
  const {root,signed,inbox,file,cards}=fixture(t);
  const commit='deadbeef1234';
  Object.assign(cards[0],{event_key:'workflow-upgrade:migrations:example',head_sha:commit});
  writeFileSync(file,JSON.stringify(inbox));
  recordUpgrade(root,{notified_commit:commit,notified_event_key:cards[0].event_key});
  const envelope=signed('upgrade',{expected_head_sha:commit,choice_num:'1'});
  const first=claimWebBatch(root,envelope).claimed[0];
  const ref={submissionId:first.submission_id,itemId:first.item_id};
  const apply=()=>recordUpgrade(root,{last_applied_commit:commit,source_message_id:first.item_id,
    verbatim_text:'1',native_proof:{source:'workflow_command_center.ed25519',envelope}});
  assert.throws(apply,/Record sending/);
  assert(recordWebForward(root,{...ref,state:'sending'}).ok);
  apply();
  assert.equal(requestDecisionRecheck(root,{...ref,concern}).ok,false);
  assert.equal(claimWebBatch(root,envelope).claimed.length,0);
});

test('a service acknowledgment must record sending and can no longer be challenged once started', t=>{
  const {root,signed,inbox,file,cards}=fixture(t);
  Object.assign(cards[0],{event_key:'service-inbox:patrol:example',protocol:'service-signal-v1',
    options:[{num:1,label:'Ack',action:'acknowledge'},{num:2,label:'Evidence',action:'show_evidence'}]});
  writeFileSync(file,JSON.stringify(inbox));
  const first=claimWebBatch(root,signed('ack',{choice_num:'1'})).claimed[0];
  const ref={submissionId:first.submission_id,itemId:first.item_id};
  assert.equal(recordWebForward(root,{...ref,state:'settled'}).ok,false);
  assert(recordWebForward(root,{...ref,state:'sending'}).ok);
  assert.equal(requestDecisionRecheck(root,{...ref,concern}).ok,false);
  assert(recordWebForward(root,{...ref,state:'settled'}).ok);
});

for (const mode of ['ack before first sync','manual reconciliation before receipt']) {
  test('a late no-note recheck stays actionable after '+mode, t=>{
    const {root,project,signed,state,inbox,cards}=fixture(t);
    const store=new CommandCenterStore(':memory:');
    t.after(()=>store.close());
    const submissionId='late';
    const envelope=signed(submissionId,{owner_thread_id:cards[0].owner_thread_id,choice_label:'Increase'});
    const itemId=envelope.payload.items[0].item_id;
    assert(store.reserveSubmission({submissionId,projectId:project.id,hubThreadId:project.hub_thread_id,
      signedEnvelope:envelope,items:envelope.payload.items}).ok);
    assert(store.markSubmissionSending(submissionId));
    if (mode.startsWith('manual')) {
      store.markSubmissionUnknown(submissionId,'timeout');
      assert(store.acknowledgeUnknownItem(itemId).ok);
    } else store.markSubmissionDispatched(submissionId,{});
    assert.equal(claimWebBatch(root,envelope).claimed.length,1);
    assert(requestDecisionRecheck(root,{submissionId,itemId,concern}).ok);
    if (mode.startsWith('ack')) assert.equal(ackWebReceipts(root,[submissionId]).removed,1);
    const sync=()=>store.saveProjectSnapshot(project.id,{inbox,webState:state(),webStateSynced:true});
    sync();
    sync();
    const {cards:pending,unread}=decisionFeed(project,store.getProjectOverviewRow(project.id),store);
    const card=pending.find(c=>c.event_key==='storage');
    assert.equal(card.recheck?.answer.impact,concern.impact);
    assert.equal(card.submission,null);
    assert.equal(unread.length,1);
    assert.equal(requestDecisionRecheck(root,{submissionId,itemId,concern}).unchanged,true);
    assert.deepEqual(store.deliveredAnswerKeys(project.id),[submissionId+':'+itemId]);
  });
}
