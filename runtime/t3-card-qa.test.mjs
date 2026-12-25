import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CommandCenterStore} from '../command-center/store.mjs';
import {decisionFeed,createCommandCenterServer} from '../command-center/server.mjs';
import {syncLocalProject,syncSshHostProjects} from '../command-center/sync.mjs';
import {nativeReplies,MAX_QA_BYTES} from '../command-center/card-qa.mjs';
import {claimWebBatch,recordWebForward,classifyWebCard,generateSigningKeypair} from '../t3/web-decision-batch.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'card-qa-'));
  const key=generateSigningKeypair();
  const project={id:'demo',name:'Demo',instance_dir:root,project_id:'pid',hub_thread_id:'hub',environment_id:'env'};
  const cfg={environment_id:'env',project_id:'pid',roles:{main:'hub',decision_report_inbox:'hub'},
    authority:{web_command_center:{enabled:true,key_id:key.key_id,public_key_pem:key.public_key_pem}}};
  const cards=['a','c'].map(event_key=>({event_key,title:'Review '+event_key,kind:'decision',
    owner_thread_id:'owner-'+event_key,options:['1 Hold','2 Approve']}));
  const inbox={schema_version:2,open_decisions:cards,pending_completions:[],active_item:'a',
    active_batch:cards.map(c=>({slot:c.event_key.toUpperCase(),event_key:c.event_key,options:c.options}))};
  const pairs=cards.map(row=>({
    event_key:row.event_key,title:row.title,environment_id:'env',project_id:'pid',hub_thread_id:'hub',slot:row.event_key.toUpperCase(),
    owner_thread_id:row.owner_thread_id,presentation_digest:classifyWebCard(row,{inbox}).presentation_digest,
    question:'Why '+row.event_key+'?',question_message_id:'question-msg',question_position:12,
    asked_at:'2026-12-23T00:00:00Z',answer_message_id:'answer-msg',answer_position:15,
    answered_at:'2026-12-23T01:00:00Z',tldr:'Because '+row.event_key,answer_verbatim:'Detailed answer '+row.event_key,
    source_refs:['PRIVATE-'+row.event_key]
  }));
  const source={schema_version:1,web_card_qa:pairs};
  const file=join(root,'decision-inbox.json'),qa=join(root,'web-card-qa.json'),db=join(root,'state.sqlite');
  const write=(f,data)=>writeFileSync(f,JSON.stringify(data),{mode:0o600});
  write(join(root,'config.json'),{projects:[project]});
  write(join(root,'t3-workflow.json'),cfg);
  write(file,inbox);
  const store=new CommandCenterStore(db);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  function check(mode,data=source){
    const input=join(root,'sample.json');
    write(input,data);
    const result=execFileSync(process.execPath,[fileURLToPath(new URL('../command-center/check-card-qa.mjs',import.meta.url)),
      ...(mode==='--stored'?[mode,project.id,'--data-dir',root]:[mode,root]),'--file',input],{encoding:'utf8',stdio:'pipe'});
    return JSON.parse(result);
  }
  const sync=(p=project)=>store.saveProjectSnapshot(p.id,syncLocalProject(p));
  const view=()=>decisionFeed(project,store.getProjectOverviewRow(project.id),store);
  return {root,project,store,inbox,source,pairs,file,qa,db,key,write,sync,view,check};
}

test('native intake checks the actual version and source, not a ticket or a reused slot',t=>{
  const {check,source,pairs,qa,write}=fixture(t);
  assert.equal(check('--instance').pairs,2);
  for(const change of [{presentation_digest:'sha256:'+'a'.repeat(64)},{owner_thread_id:'other'},
    {environment_id:'other'},{environment_id:undefined},{project_id:'other'},{hub_thread_id:'other'},{answer_position:10},{options:['1 Send']},{source_refs:[]}]){
    assert.throws(()=>check('--instance',{...source,web_card_qa:[{...pairs[0],...change}]}));
  }
  assert.throws(()=>check('--instance',{...source,web_card_qa:[pairs[0],pairs[0]]}));
  write(qa,source);
  assert.throws(()=>check('--instance',{...source,web_card_qa:[]}));
  assert.throws(()=>check('--instance',{...source,web_card_qa:[{...pairs[0],tldr:'Changed'},pairs[1]]}));
});

test('two native questions in one message, follow-up over Web, read isolation and version history',async t=>{
  const {store,project,qa,source,write,sync,key,file,inbox,pairs,check}=fixture(t);
  const original=readFileSync(file);
  write(qa,source);
  assert.throws(()=>check('--stored'));
  sync();sync();
  assert.equal(check('--stored').pairs,2);
  const sent=[];
  const srv=createCommandCenterServer({host:'127.0.0.1',port:0,projects:[project],store,signingKey:key,
    transport:{isConfigured:()=>true,async sendWebBatch(p,e){sent.push(e);return {ok:true}}}});
  const base='http://127.0.0.1:'+(await srv.start()).port;
  t.after(()=>srv.stop());
  store.setPassword('example-password-only');
  const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},
    body:JSON.stringify({password:'example-password-only'})});
  const headers={Origin:base,Cookie:login.headers.get('set-cookie').split(';')[0],'Content-Type':'application/json','X-CC-CSRF':(await login.json()).csrf_token};
  const get=async(path='/api/overview')=>(await fetch(base+path,{headers})).json();
  const post=async(path,body={})=>(await fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)})).status;
  const data=await get();
  assert.equal(data.answers.length,2);
  assert.equal(data.reports.length,0);
  assert.equal(data.all_decisions.length,2);
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE-|question-msg|answer-msg/);
  const [a,c]=data.all_decisions.map(r=>r.replies[0]);
  assert.notEqual(a.item_id,c.item_id);
  assert.equal(a.question,'Why a?');
  assert.equal(c.answer.details,'Detailed answer c');
  assert.equal(a.presentation_digest,pairs[0].presentation_digest);
  assert.equal(await post('/api/answers/'+a.item_id+'/read'),200);
  sync();
  assert.deepEqual((await get()).answers.map(r=>r.item_id),[c.item_id]);
  const ask=parent_answer_id=>post('/api/submissions',{selections:[{event_key:'a',project_id:'demo',
    presentation_digest:a.presentation_digest,choice_num:'question',note:'And then?',parent_answer_id}]});
  assert.equal(await post('/api/submissions',{selections:[{event_key:'a',project_id:'demo',
    presentation_digest:a.presentation_digest,choice_num:'1',parent_answer_id:a.item_id}]}),400);
  assert.equal(await ask(c.item_id),400);
  assert.equal(await ask(a.item_id),202);
  await srv.drainSubmissions();
  const claim=claimWebBatch(project.instance_dir,sent[0]).claimed[0];
  assert.equal(claim.previous_answer.item_id,a.item_id);
  assert.equal(claim.choice_action,'answer_only');
  const ref={submissionId:claim.submission_id,itemId:claim.item_id};
  assert.equal(recordWebForward(project.instance_dir,{...ref,state:'sending'}).ok,false);
  assert(recordWebForward(project.instance_dir,{...ref,state:'nonterminal',answer:{tldr:'Second reply.'},reason:'answered'}).ok);
  sync();
  const turns=(await get()).all_decisions[0].replies;
  assert.equal(turns.length,2);
  assert.equal(turns.find(r=>r.question==='And then?').parent_answer_id,a.item_id);
  assert.deepEqual(readFileSync(file),original);
  inbox.open_decisions[0].title='Revised';
  inbox.active_batch.reverse();
  inbox.active_item='c';
  write(file,inbox);sync();
  const revised=(await get()).all_decisions.find(x=>x.event_key==='a');
  assert.deepEqual(revised.replies,[]);
  assert.equal(revised.prior_reply_count,2);
  assert.equal(await ask(a.item_id),400);
  write(file,{open_decisions:[],pending_completions:[]});sync();
  const history=await get('/api/overview?progress_history=1');
  assert.equal(history.answer_history.length,3);
  assert.equal((await get('/api/answers')).answers.length,3);
  assert(history.answer_history.find(x=>x.item_id===a.item_id).read_at);
  assert.equal(sent.length,1);
});

test('late first sync, source compaction, policy change, restart, rebind and oversized source',t=>{
  const {store,project,file,qa,source,db,write,sync,view}=fixture(t);
  write(qa,source);
  store.saveProjectSnapshot(project.id,{syncError:'offline'});
  write(file,{open_decisions:[],pending_completions:[]});sync();
  assert.equal(view().history.length,2);
  unlinkSync(qa);sync();
  assert.equal(view().unread.length,2);
  const again=new CommandCenterStore(db);
  assert.deepEqual(nativeReplies(project,again),[]);
  again.close();
  for (const field of ['project_id','environment_id','hub_thread_id']) {
    assert.deepEqual(nativeReplies({...project,[field]:'other'},store),[]);
  }
  sync({...project,exclude_ids:['PRIVATE-a']});
  assert.deepEqual(view().history.map(x=>x.event_key),['c']);
  writeFileSync(qa,' '.repeat(MAX_QA_BYTES+1));
  sync();
  assert.equal(store.getProjectOverviewRow(project.id).inbox.qa_error,'oversized');
  assert.equal(view().unread.length,0);
  write(qa,source);sync();
  assert.equal(view().unread.length,2);
});

test('a retained sidecar cannot move to another environment during resync',t=>{
  const {project,qa,source,write,sync,store,view}=fixture(t);
  write(qa,source);
  sync();
  const rebound={...project,environment_id:'other'};
  sync(rebound);
  assert.deepEqual(nativeReplies(rebound,store),[]);
  assert.equal(store.getProjectOverviewRow(project.id).inbox.qa_error,'invalid_card_qa');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM hub_card_qa').get().n,2);
  assert.equal(view().cards.length,2);
  sync();
  assert.equal(view().history.length,2);
});

test('SSH sheds Q&A before decisions and receipts, then catches up exactly once',async t=>{
  const {store,project,file,qa,source,inbox,write,view}=fixture(t);
  const runSsh=async(args,input)=>{
    const script=Buffer.from(args.at(-1).match(/b64decode\('([^']+)'\)/)[1],'base64').toString();
    return {stdout:execFileSync('python3',['-c',script],{input,encoding:'utf8',maxBuffer:8*1024*1024})};
  };
  async function sync(){
    const res=(await syncSshHostProjects('host',[project],{runSsh})).get(project.id);
    assert(res.ok);
    store.saveProjectSnapshot(project.id,res);
  }
  write(qa,source);
  write(file,{...inbox,open_decisions:[...inbox.open_decisions,{event_key:'big',title:'x'.repeat(6*1024*1024-1400)}]});
  for(let n=0;n<2;n++){
    await sync();
    assert.equal(store.getProjectOverviewRow(project.id).inbox.qa_error,'qa_backlog_oversized');
    assert.equal(view().cards.length,3);
  }
  write(file,inbox);await sync();await sync();
  assert.equal(view().cards[0].replies.length,1);
  assert.equal(view().unread.length,2);
});

test('the Hub prompt keeps verified answers on the card, distinct from reports',async()=>{
  const {formatWebDecisionBatchMessage}=await import('../command-center/transport.mjs');
  const prompt=formatWebDecisionBatchMessage({payload:{submission_id:'sample'}}).split('\n```json')[0];
  assert.match(prompt,/original Command Center card version/);
  assert.match(prompt,/Never use web_reports/);
  assert.match(prompt,/web-batch-answer/);
  assert.match(prompt,/answer-only/);
  assert.doesNotMatch(prompt,/Answer in a NEW Command Center card/);
});
