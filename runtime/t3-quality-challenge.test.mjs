import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {qualityStep, qualityAcceptance, qualitySummary} from '../t3/quality-challenge.mjs';
import {numberLedgerTask} from '../t3/task-number.mjs';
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
