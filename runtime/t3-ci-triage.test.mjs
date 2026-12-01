import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {classifyCiChecks} from '../guards/ci-triage.mjs';
import {t3Main} from '../t3/cli.mjs';

test('classifyCiChecks separates retired noise, infra flakes, vote gates, code failures, pending, and passed',()=>{
  const checks=[
    {name:'Rust unit tests',status:'completed',conclusion:'success'},
    {name:'Terraform Cloud/legacy/retired-env',status:'completed',conclusion:'failure'},
    {name:'Linux build (runner timed out)',status:'completed',conclusion:'timed_out'},
    {name:'format-spec-vote',status:'completed',conclusion:'action_required'},
    {name:'Python integration',status:'completed',conclusion:'failure'},
    {name:'macOS build',status:'in_progress',conclusion:null}
  ];
  const res=classifyCiChecks(checks,{retiredPatterns:['^Terraform Cloud/legacy/']});
  assert.equal(res.ci_green,false);
  assert.equal(res.summary.passed,1);
  assert.equal(res.summary.retired_noise,1);
  assert.equal(res.summary.infra_retryable,1);
  assert.equal(res.summary.vote_or_external_gate,1);
  assert.equal(res.summary.code_failure,1);
  assert.equal(res.summary.pending,1);
  assert.equal(res.blocking_count,3);
  const actions=new Set(res.recommended_actions.map(a=>a.action));
  assert.ok(actions.has('escalate_vote_gate_and_arm_once_schedule'));
  assert.ok(actions.has('investigate_and_fix_code_failure'));
  assert.ok(actions.has('rerun_failed_infra_bounded'));
  assert.ok(actions.has('wait_for_pending'));
});

test('classifyCiChecks marks PR ci_green when only passed and retired_noise checks remain',()=>{
  const res=classifyCiChecks({
    statusCheckRollup:[
      {name:'Unit tests',status:'COMPLETED',conclusion:'SUCCESS'},
      {name:'Retired deploy hook',status:'COMPLETED',conclusion:'FAILURE'}
    ]
  },{retiredPatterns:['Retired deploy hook']});
  assert.equal(res.ok,true);
  assert.equal(res.ci_green,true);
  assert.equal(res.blocking_count,0);
  assert.equal(res.recommended_actions[0].action,'ci_green_for_non_retired_checks');
});

test('t3 CLI classify-ci parses JSON file and respects custom retired/vote patterns and retry cap',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'workflow-t3-ci-triage-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'checks.json');
  writeFileSync(file,JSON.stringify({
    checks:[
      {name:'Old Legacy Check',status:'completed',conclusion:'failure'},
      {name:'Board Signoff Gate',status:'completed',conclusion:'failure'},
      {name:'Network download 503',status:'completed',conclusion:'failure'}
    ]
  }));

  let out;
  await t3Main([
    'classify-ci',
    '--file',file,
    '--retired-pattern','Old Legacy Check',
    '--vote-pattern','Board Signoff',
    '--max-infra-retries','1'
  ],{output:v=>{out=v;}});
  assert.equal(out.summary.retired_noise,1);
  assert.equal(out.summary.vote_or_external_gate,1);
  assert.equal(out.summary.infra_retryable,1);
  assert.equal(out.max_infra_retries_per_head,1);
  const infraAction=out.recommended_actions.find(a=>a.action==='rerun_failed_infra_bounded');
  assert.equal(infraAction.max_retries_per_head,1);
});
