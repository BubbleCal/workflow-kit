import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {qualityStep, qualityAcceptance, qualitySummary} from '../t3/quality-challenge.mjs';
import {numberCommand, numberLedgerTask} from '../t3/task-number.mjs';
import {initInstance} from '../t3/init.mjs';

const identity = {task_id:'T3-111',owner_thread_id:'owner'};
const brief = {...identity, tier:'product',domain:'ui',problem:'Find the next blocked case on a phone',
  floor:'Respect holds',target:'Find the next safe action on screen one',priorities:['time to action'],
  failure_case:'A waiting ticket has a 200-word title'};
const idea = { ...identity, source_kind:'worker',source_ref:'independent-run', assumption:'Project must be selected first',
  mechanism:'Open the actionable exception directly', prediction:'Remove a navigation step', cost:'Less project context',
  test:'Count taps to inspect the blocker', loses_if:'A hold looks actionable'};
const design = {...brief,reference:'Existing incident inbox', options:{conservative:'Wrap titles',first_principles:'Use actor queues',
  ambitious:'Eliminate navigation through direct action'},choice:'first_principles',tradeoff:'One extra filter',
  why:'The direct jump hides scope and wrapping makes the blocker scroll away.',
  comparison_method:'Same fixture and viewport, count taps and wrong actions',held_back_case:'A held item arrives before the open one'};
const trial = {owner_result:'Two taps',challenger_result:'One tap but wrong item',held_back_result:'Jump opened the held case',
  decision:'retain',effect:'failure_found',decision_reason:'Keep the safety filter',evidence_ref:'shots/hold'};
const delivery = {...design,trial,revision:'tree-v1',independent_alternative:idea.mechanism,
  weakness:'Scope unclear',refinement:'Keep the project label',stop:'Further shortening hides the owner',
  evidence:'Replay complete',render:'Inspected 390 and 1280',interaction:'Opened and returned',stress_case:'Held record after refresh'};
const accept={...identity,quality_revision:delivery.revision};
function fixture(t, mode='gate1_and_gate2') {
  const root=mkdtempSync(join(tmpdir(),'wf-proposal-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  initInstance(root,{domain_profile:mode==='off'?'general':'code',project_id:'project',environment_id:'env',
    project_root:root,roles:{main:'hub',decision_report_inbox:'hub',maintenance:'maint'},features:{review_gate:{mode}}});
  const config=JSON.parse(readFileSync(join(root,'t3-workflow.json'),'utf8'));
  numberLedgerTask(root,config,{task_id:'T3-111',canonical_key:'fixture:111',owner:{thread_id:'owner'}});
  const run=(stage,doc,revision)=>qualityStep(root, config, doc, {stage, revision});
  function cli(...args){
    const r=spawnSync(process.execPath,[fileURLToPath(new URL('../workflow.mjs',import.meta.url)),'t3',...args],
      {encoding:'utf8',cwd:root});
    return {status:r.status,value:JSON.parse(r.stdout)};
  }
  const handoff=(kind='completion',rev='tree-v1',gate='Gate1=APPROVE(r1) | Gate2=APPROVE(r1)')=>{
    const path=join(root,'handoff.txt');
    writeFileSync(path,['[INBOX_HANDOFF]','kind: '+kind,'task_id: T3-111','owner_thread_id: owner','title: Test',
      'summary: Checked','background: Example','event_key: test','quality_revision: '+rev,
      'review_gate: '+gate,'links: local'].join('\n'));
    return cli('preflight-handoff','--file',path,'--instance',root);
  };
  return {root,config,run,cli,handoff};
}
function start(t, mode) {
  const f=fixture(t,mode);
  const first=f.run('start',{...delivery,internal:'hidden'});
  assert.equal(first.ok,true);
  assert.doesNotMatch(JSON.stringify(first.challenger),/held case|Wrap titles|hidden|independent-run|exception directly|tree-v1|T3-111/);
  assert.match(first.challenger.prompt,/user|screen/);
  const proposal={...idea,brief_id:first.brief_id};
  return {...f,proposal};
}

test('no new owner, identifier swap, or missing registration can silently claim the legacy path',t=>{
  const {root,config,run,handoff}=fixture(t);
  const old={projectId:'project',threadId:'owner',createdAt:'2020-01-01T00:00:00Z'};
  const verify=lookupOwner=>qualityAcceptance(root,config,identity,{lookupOwner});
  assert.equal(verify(()=>old).mode,'existing_owner');
  for(const patch of [{projectId:'other'},{threadId:'other'},{createdAt:'2099-01-01T00:00:00Z'}]){
    assert.equal(verify(()=>({...old,...patch})).ok,false);
  }
  assert.equal(handoff().status,2);
  assert(run('start',brief).ok);
  assert.equal(qualityAcceptance(root,config,{...identity,task_id:'else'},{lookupOwner:()=>old}).ok,false);
  assert.equal(run('start',{...brief,tier:'routine'}).ok,false);
  assert.equal(run('acceptance',{...accept,quality_tier:'routine'}).ok,false);
  assert.equal(run('acceptance',{...accept,project_id:'else'}).ok,false);
  assert.equal(handoff('hard_blocker').status,0);
});

for(const mode of ['gate1_and_gate2','gate2_only','off'])test('independent proposal, held-back test and exact delivery in '+mode,t=>{
  const {run,proposal,config,root,cli}=start(t,mode);
  assert.equal(config.features.review_gate.mode,mode);
  assert.equal(run('design',design).ok,false);
  assert.equal(run('challenge',{...proposal,brief_id:'wrong'}).ok,false);
  assert.equal(run('challenge',{...proposal,source_ref:'owner'}).ok,false);
  assert.equal(run('challenge',{...proposal,source_kind:'reference'}).ok,false);
  assert.equal(run('challenge',{...proposal,prediction:idea.cost}).ok,false);
  assert(run('challenge',proposal).ok);
  assert(run('challenge',proposal).ok);
  assert.equal(run('challenge',{...proposal,cost:'revised after reveal'}).ok,false);
  assert.equal(run('design',{...design,held_back_case:brief.failure_case}).ok,false);
  assert.equal(run('delivery',delivery,'tree-v1').ok,false);
  assert(run('design',design).ok);
  for(const patch of [{problem:'changed'},{choice:'ambitious'},{independent_alternative:'invented'},
    {trial:{...trial,held_back_result:'TBD'}},{trial:{...trial,decision:'combine'}}]){
    assert.equal(run('delivery',{...delivery,...patch},'tree-v1').ok,false);
  }
  assert(run('delivery',delivery,'tree-v1').ok);
  assert(run('acceptance',accept).ok);
  assert.equal(run('acceptance',{...accept,head_sha:'tree-v2'}).ok,false);
  assert.equal(run('acceptance',{...accept,quality_revision:'tree-v2'}).ok,false);
  const summary=()=>qualitySummary(root,config).groups['ui/product'];
  assert.equal(summary().known_outcomes,0);
  const feedback={...accept,first_pass:false,rework_rounds:1,extra_minutes:0,source_ref:'user followup'};
  assert(run('feedback',feedback).ok);
  assert.equal(run('feedback',{...feedback,first_pass:true}).ok,false);
  assert.equal(summary().known_outcomes,1);
  assert.equal(summary().minutes_samples,1);
  assert.equal(summary().token_samples,0);
  assert.equal(summary().failure_found,1);
  assert.deepEqual(cli('quality-summary','--instance',root).value.groups['ui/product'],summary());
});

test('quality evidence and formal reviewer receipts are independent requirements',t=>{
  const {run,proposal,handoff}=start(t);
  assert(run('challenge',proposal).ok);
  assert.equal(handoff().status,2);
  assert(run('design',design).ok);
  assert(run('delivery',delivery,'tree-v1').ok);
  assert.equal(handoff().status,0);
  assert.equal(handoff('completion','tree-v2').status,2);
  assert.equal(handoff('completion','tree-v1','Gate2=APPROVE(r1)').status,2);
});

test('small assignments stay small and routine service reports do not add an approval role',t=>{
  const {run,config,root}=fixture(t,'off');
  assert.equal(qualityAcceptance(root,config,{...identity,owner_thread_id:'maint'},{service:true}).mode,'service');
  assert(run('start',{...identity,tier:'routine',domain:'code',problem:'Correct typo',floor:'Preserve command'}).ok);
  assert(run('acceptance',identity).ok);
  assert(run('start',{...brief,task_id:'second',tier:'standard'}).ok);
  assert.equal(run('acceptance',{...identity,task_id:'second'}).ok,false);
  assert(run('acceptance',{...identity,task_id:'second',quality_result:'Chose bounded retries to avoid duplicate writes.'}).ok);
  assert.equal(existsSync(join(root,'decision-inbox.json')),true);
});

test('direct intake emits actionable domain prompts and keeps the withheld case private', t=>{
  const {root,cli}=fixture(t);
  for(const domain of ['ui','code','performance','general']){
    const file=join(root,'private.json');
    writeFileSync(file,JSON.stringify({...delivery,domain,task_id:'direct-'+domain}));
    const result=cli('quality-check','--stage','start','--instance',root,'--file',file);
    assert.equal(result.status,0);
    const neutral=result.value.challenger;
    assert.ok(neutral.prompt.includes('prediction'));
    assert.ok(neutral.return_fields.includes('loses_if'));
    assert.equal(neutral.failure_case,brief.failure_case);
    assert.equal(JSON.stringify(neutral).includes(delivery.held_back_case),false);
    assert.equal(qualitySummary(root,{project_id:'project'}).groups[domain+'/product'].compared,0);
  }
});

test('quality-check start rejects public task numbers without side effects, guides bound ledger retry, and preserves historical post-start stages',t=>{
  const root=mkdtempSync(join(tmpdir(),'wf-pub-label-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  initInstance(root,{domain_profile:'code',project_id:'project',environment_id:'env',
    project_root:root,roles:{main:'hub',decision_report_inbox:'hub',maintenance:'maint'},
    features:{review_gate:{mode:'gate1_and_gate2'}}});
  const configPath=join(root,'t3-workflow.json');
  const config=JSON.parse(readFileSync(configPath,'utf8'));
  config.task_prefix='AB';
  writeFileSync(configPath,JSON.stringify(config,null,2));
  function cli(...args){
    const r=spawnSync(process.execPath,[fileURLToPath(new URL('../workflow.mjs',import.meta.url)),'t3',...args],
      {encoding:'utf8',cwd:root});
    return {status:r.status,value:JSON.parse(r.stdout)};
  }

  // Before task-numbers.sqlite exists, rejecting AB-1 creates neither evidence nor task-numbers.sqlite.
  const preFile=join(root,'pre-start.json');
  writeFileSync(preFile,JSON.stringify({...brief,task_id:'AB-1',canonical_key:'canon:one',goal_key:'canon:one'}));
  const preRes=cli('quality-check','--stage','start','--instance',root,'--file',preFile);
  assert.equal(preRes.status,2);
  assert.equal(preRes.value.ok,false);
  assert.deepEqual(preRes.value.errors,['task_id_is_public_task_number']);
  assert.match(preRes.value.message,/supply the canonical task key/);
  assert.match(preRes.value.message,/canonical_key\/goal_key fields are not used for identity/);
  assert.equal(existsSync(join(root,'quality-evidence')),false);
  assert.equal(existsSync(join(root,'task-numbers.sqlite')),false);

  // Real bound ledger fixture: populate t3-workflow.sqlite tasks row T3-111 + numberLedgerTask -> AB-111.
  const ledgerDb=new DatabaseSync(join(root,'t3-workflow.sqlite'));
  ledgerDb.exec('CREATE TABLE IF NOT EXISTS tasks(task_id TEXT PRIMARY KEY,canonical_key TEXT UNIQUE NOT NULL,data TEXT NOT NULL,owner TEXT,state TEXT NOT NULL,version INTEGER NOT NULL,created_at INTEGER NOT NULL)');
  const now=Date.now();
  ledgerDb.prepare("INSERT INTO tasks VALUES (?,?,?,?, 'assigned', 1, ?)").run(
    'T3-111','fixture:111',JSON.stringify({quality_tier:'product',project_id:'project'}),
    JSON.stringify({thread_id:'owner'}),now);
  ledgerDb.prepare("INSERT INTO tasks VALUES (?,?,?,?, 'registered', 1, ?)").run(
    'T3-112','fixture:112',JSON.stringify({quality_tier:'product',project_id:'project'}),
    null,now+1);
  ledgerDb.close();
  const projected=numberLedgerTask(root,config,{task_id:'T3-111',canonical_key:'fixture:111',owner:{thread_id:'owner'}});
  const projectedUnbound=numberLedgerTask(root,config,{task_id:'T3-112',canonical_key:'fixture:112',owner:null});
  assert.equal(projected.task_number,'AB-111');
  assert.equal(projectedUnbound.task_number,'AB-112');

  // Bound ledger task: AB-111 is rejected and guides caller to task_id "T3-111"; retry with T3-111 succeeds with AB-111 and no duplicate row.
  const boundFile=join(root,'bound-start.json');
  writeFileSync(boundFile,JSON.stringify({...brief,task_id:'AB-111',canonical_key:'fixture:111'}));
  const boundReject=cli('quality-check','--stage','start','--instance',root,'--file',boundFile);
  assert.equal(boundReject.status,2);
  assert.deepEqual(boundReject.value.errors,['task_id_is_public_task_number']);
  assert.match(boundReject.value.message,/use bound ledger task_id "T3-111" \(canonical key: "fixture:111"\)/);
  assert.equal(existsSync(join(root,'quality-evidence')),false);
  assert.equal(numberCommand(root,config,'list',{project_id:'project'}).length,2);

  // Unbound ledger task diagnostic and different-owner diagnostic.
  const unboundReject=qualityStep(root,config,{...brief,task_id:'AB-112'},{stage:'start'});
  assert.equal(unboundReject.ok,false);
  assert.match(unboundReject.message,/refers to unbound ledger task "T3-112"; bind its owner first/);
  const otherOwnerReject=qualityStep(root,config,{...brief,task_id:'AB-111',owner_thread_id:'other-owner'},{stage:'start'});
  assert.equal(otherOwnerReject.ok,false);
  assert.match(otherOwnerReject.message,/belongs to another owner/);
  assert.doesNotMatch(otherOwnerReject.message,/T3-111|fixture:111/);

  // Retry with bound ledger task_id "T3-111" passes ledgerTask() and returns AB-111 without creating a duplicate row.
  const retryFile=join(root,'retry-start.json');
  writeFileSync(retryFile,JSON.stringify({...brief,task_id:'T3-111'}));
  const retryRes=cli('quality-check','--stage','start','--instance',root,'--file',retryFile);
  assert.equal(retryRes.status,0);
  assert.equal(retryRes.value.ok,true);
  assert.equal(retryRes.value.task_number,'AB-111');
  assert.equal(numberCommand(root,config,'list',{project_id:'project'}).length,2);

  // Non-ledger reserved task: rejects AB-113 and suggests canonical key.
  const nonLedger=numberCommand(root,config,'reserve',{project_id:'project',key:'loop3:alpha:test',owner:'owner2'});
  assert.equal(nonLedger.task_number,'AB-113');
  const nonLedgerReject=qualityStep(root,config,{...brief,owner_thread_id:'owner2',task_id:'AB-113'},{stage:'start'});
  assert.equal(nonLedgerReject.ok,false);
  assert.match(nonLedgerReject.message,/use canonical key "loop3:alpha:test"/);

  // Pre-existing historical public-label start.json still passes challenge, design, delivery, and acceptance.
  const histRoot=mkdtempSync(join(tmpdir(),'wf-hist-pub-'));
  t.after(()=>rmSync(histRoot,{recursive:true,force:true}));
  initInstance(histRoot,{domain_profile:'code',project_id:'project',environment_id:'env',
    project_root:histRoot,roles:{main:'hub',decision_report_inbox:'hub',maintenance:'maint'},
    features:{review_gate:{mode:'gate1_and_gate2'}}});
  const histConfig=JSON.parse(readFileSync(join(histRoot,'t3-workflow.json'),'utf8'));
  const histBrief={...brief,task_id:'AB-23',owner_thread_id:'hist-owner'};
  const histStart=qualityStep(histRoot,histConfig,histBrief,{stage:'start'});
  assert.equal(histStart.ok,true);
  histConfig.task_prefix='AB';
  const histProposal={...idea,task_id:'AB-23',owner_thread_id:'hist-owner',brief_id:histStart.brief_id};
  assert.equal(qualityStep(histRoot,histConfig,histProposal,{stage:'challenge'}).ok,true);
  assert.equal(qualityStep(histRoot,histConfig,{...design,task_id:'AB-23',owner_thread_id:'hist-owner'},{stage:'design'}).ok,true);
  assert.equal(qualityStep(histRoot,histConfig,{...delivery,task_id:'AB-23',owner_thread_id:'hist-owner'},{stage:'delivery',revision:'tree-v1'}).ok,true);
  assert.equal(qualityStep(histRoot,histConfig,{task_id:'AB-23',owner_thread_id:'hist-owner',quality_revision:'tree-v1'},{stage:'acceptance'}).ok,true);
});
