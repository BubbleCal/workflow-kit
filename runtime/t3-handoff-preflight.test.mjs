import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {preflightHandoff} from '../guards/handoff-preflight.mjs';
import {t3Main} from '../t3/cli.mjs';

const VALID_IMPLEMENTATION_HANDOFF=`[INBOX_HANDOFF]
kind: decision
event_key: repo-123-decision-v1
task_id: repo#123
owner_thread_id: mcp:launch:owner-1
title: Choose index layout
background: Measured two layouts on production-scale fixture.
summary: Wall-clock p99 dropped -34% (42ms -> 27.7ms) with -18% peak RSS (1.2GB -> 0.98GB).
review_gate: Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(rev-2, r1) — Verified memory watermark and fallback path
options: 1 (recommended) Enable by default | 2 Keep opt-in due to unverified legacy-reader risk
links: https://github.com/example/repo/pull/123
`;

test('preflightHandoff accepts a complete implementation handoff with Gate 1 + Gate 2 receipts',()=>{
  const res=preflightHandoff(VALID_IMPLEMENTATION_HANDOFF,{taskType:'implementation'});
  assert.equal(res.ok,true);
  assert.deepEqual(res.blockers,[]);
  assert.deepEqual(res.warnings,[]);
});

test('preflightHandoff blocks missing Gate 1 or Gate 2 for implementation, and allows Gate 2 only for research',()=>{
  const onlyGate2=VALID_IMPLEMENTATION_HANDOFF.replace(
    /review_gate:.*\n/,
    'review_gate: Gate2=APPROVE(rev-2, r1) — Literature and code survey verified\n'
  );
  const implRes=preflightHandoff(onlyGate2,{taskType:'implementation'});
  assert.equal(implRes.ok,false);
  assert.ok(implRes.blockers.some(b=>b.code==='missing_review_gate'));

  const researchRes=preflightHandoff(onlyGate2,{taskType:'research'});
  assert.equal(researchRes.ok,true);
  assert.deepEqual(researchRes.blockers,[]);

  const gate1EscalateDecision=VALID_IMPLEMENTATION_HANDOFF.replace(
    /review_gate:.*\n/,
    'review_gate: Gate1=ESCALATE(rev-1, r2) — Genuine architectural disagreement on default-on vs opt-in\n'
  );
  const escDecisionRes=preflightHandoff(gate1EscalateDecision,{taskType:'implementation'});
  assert.equal(escDecisionRes.ok,true);
  assert.deepEqual(escDecisionRes.blockers,[]);

  const gate1EscalateCompletion=gate1EscalateDecision.replace('kind: decision','kind: completion');
  const escCompletionRes=preflightHandoff(gate1EscalateCompletion,{taskType:'implementation'});
  assert.equal(escCompletionRes.ok,false);
  assert.ok(escCompletionRes.blockers.some(b=>b.code==='missing_review_gate'));
});

test('preflightHandoff blocks unjustified opt-in and unqualified CPU time claims',()=>{
  const badOptIn=VALID_IMPLEMENTATION_HANDOFF.replace(
    /options:.*\n/,
    'options: 1 (recommended) Keep opt-in for now | 2 Enable by default\n'
  );
  const res1=preflightHandoff(badOptIn);
  assert.equal(res1.ok,false);
  assert.ok(res1.blockers.some(b=>b.code==='unjustified_opt_in'));

  const badCpu=VALID_IMPLEMENTATION_HANDOFF.replace(
    /summary:.*\n/,
    'summary: Reduced CPU time by -40% (18ms -> 10.8ms).\n'
  );
  const res2=preflightHandoff(badCpu);
  assert.equal(res2.ok,false);
  assert.ok(res2.blockers.some(b=>b.code==='unqualified_cpu_time'));
});

test('preflightHandoff emits warnings for absolute-only metrics, clock waits without once schedule, and temp VM completions',()=>{
  const handoff=`[INBOX_HANDOFF]
kind: completion
event_key: repo-123-complete
task_id: repo#123
owner_thread_id: mcp:launch:owner-1
title: Finished benchmark
background: Ran benchmark on managed VM.
summary: Latency measured at 42ms on benchmark VM while waiting for 72h vote deadline.
review_gate: Gate1=APPROVE(r1) | Gate2=APPROVE(r1) — Checked
links: https://github.com/example/repo/pull/123
`;
  const res=preflightHandoff(handoff);
  assert.equal(res.ok,true);
  const codes=new Set(res.warnings.map(w=>w.code));
  assert.ok(codes.has('missing_relative_metrics'));
  assert.ok(codes.has('clock_wait_missing_once_schedule'));
  assert.ok(codes.has('missing_vm_disposition'));
});

test('preflightHandoff parses protocol and owner_settleable regardless of placement while preserving multiline narrative fields',()=>{
  const documentedOrder=`[INBOX_HANDOFF]
protocol: /Users/example/instance/DECISION_REPORT_INBOX.md
kind: completion
event_key: T3-228:completion:pr316
task_id: T3-228
owner_thread_id: mcp:launch:d0c9707d45b5ab64c76122af08b4cda2791cce4e6967a388d023a767a608e389
owner_settleable: true
title: Fix handoff parser ordering
background: Measured parser behavior on documented layout.
note: second line of background stays intact
summary: Wall-clock p50 dropped -22% (45ms -> 35ms).
detail: multiline narrative line preserved
review_gate: Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(rev-2, r1) — Checked
links: https://github.com/example/repo/pull/316
/Users/example/report.md
`;
  const resDoc=preflightHandoff(documentedOrder,{taskType:'implementation'});
  assert.equal(resDoc.ok,true);
  assert.deepEqual(resDoc.blockers,[]);
  assert.equal(resDoc.parsed.protocol,'/Users/example/instance/DECISION_REPORT_INBOX.md');
  assert.equal(resDoc.parsed.owner_thread_id,'mcp:launch:d0c9707d45b5ab64c76122af08b4cda2791cce4e6967a388d023a767a608e389');
  assert.equal(resDoc.parsed.owner_settleable,'true');
  assert.match(resDoc.parsed.background,/note: second line of background stays intact/);
  assert.match(resDoc.parsed.summary,/detail: multiline narrative line preserved/);
  assert.match(resDoc.parsed.links,/\/Users\/example\/report\.md/);

  const headerAheadOfKind=`[INBOX_HANDOFF]
owner_settleable: false
protocol: /Users/example/instance/DECISION_REPORT_INBOX.md
kind: decision
event_key: repo-123-decision-v2
task_id: repo#123
owner_thread_id: thread:project:abc:def-123
title: Choose index layout
background: Measured two layouts.
summary: Wall-clock p99 dropped -34% (42ms -> 27.7ms).
review_gate: Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(rev-2, r1) — Checked
options: 1 (recommended) Enable by default
2 Keep opt-in due to unverified legacy-reader risk
links: https://github.com/example/repo/pull/123
`;
  const resAhead=preflightHandoff(headerAheadOfKind,{taskType:'implementation'});
  assert.equal(resAhead.ok,true);
  assert.deepEqual(resAhead.blockers,[]);
  assert.equal(resAhead.parsed.owner_settleable,'false');
  assert.equal(resAhead.parsed.protocol,'/Users/example/instance/DECISION_REPORT_INBOX.md');
  assert.equal(resAhead.parsed.owner_thread_id,'thread:project:abc:def-123');
  assert.match(resAhead.parsed.options,/2 Keep opt-in/);
});

test('preflightHandoff rejects malformed or multiline owner_thread_id with an explicit blocker',()=>{
  const multilineOwner=VALID_IMPLEMENTATION_HANDOFF.replace(
    'owner_thread_id: mcp:launch:owner-1\n',
    'owner_thread_id: mcp:launch:owner-1\nunknown_meta: true\n'
  );
  const resMulti=preflightHandoff(multilineOwner,{taskType:'implementation'});
  assert.equal(resMulti.ok,false);
  assert.ok(resMulti.blockers.some(b=>b.code==='invalid_owner_thread_id'));

  const whitespaceOwner=VALID_IMPLEMENTATION_HANDOFF.replace(
    'owner_thread_id: mcp:launch:owner-1\n',
    'owner_thread_id: mcp:launch:owner-1 extra-text\n'
  );
  const resSpace=preflightHandoff(whitespaceOwner,{taskType:'implementation'});
  assert.equal(resSpace.ok,false);
  assert.ok(resSpace.blockers.some(b=>b.code==='invalid_owner_thread_id'));

  const placeholderOwner=VALID_IMPLEMENTATION_HANDOFF.replace(
    'owner_thread_id: mcp:launch:owner-1\n',
    'owner_thread_id: <exact sender threadId>\n'
  );
  const resPlaceholder=preflightHandoff(placeholderOwner,{taskType:'implementation'});
  assert.equal(resPlaceholder.ok,false);
  assert.ok(resPlaceholder.blockers.some(b=>b.code==='invalid_owner_thread_id'));
});

test('t3 CLI preflight-handoff exits 0 on valid payload and 2 on blocked payload',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'workflow-t3-preflight-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const goodPath=join(dir,'good.txt');
  const badPath=join(dir,'bad.txt');
  writeFileSync(goodPath,VALID_IMPLEMENTATION_HANDOFF);
  writeFileSync(badPath,'[INBOX_HANDOFF]\nkind: decision\ntitle: Incomplete\n');

  const prevExit=process.exitCode;
  try{
    let out;
    process.exitCode=0;
    await t3Main(['preflight-handoff','--file',goodPath],{output:v=>{out=v;}});
    assert.equal(out.ok,true);
    assert.equal(process.exitCode,0);

    process.exitCode=0;
    await t3Main(['preflight-handoff','--file',badPath],{output:v=>{out=v;}});
    assert.equal(out.ok,false);
    assert.equal(process.exitCode,2);
  }finally{process.exitCode=prevExit;}
});

test('preflightHandoff accepts Tier-2 Gate1=EXEMPT with Gate2=APPROVE and still requires Gate2',()=>{
  const tier2=VALID_IMPLEMENTATION_HANDOFF.replace(
    /review_gate:.*/,
    'review_gate: Gate1=EXEMPT(tier2_low_risk) | Gate2=APPROVE(r1-ref, r1) — pure docs/test fix without weakening assertions'
  );
  assert.equal(preflightHandoff(tier2,{taskType:'implementation'}).ok,true);

  const tier2MissingGate2=VALID_IMPLEMENTATION_HANDOFF.replace(
    /review_gate:.*/,
    'review_gate: Gate1=EXEMPT(tier2_low_risk) — missing Gate2'
  );
  const bad=preflightHandoff(tier2MissingGate2,{taskType:'implementation'});
  assert.equal(bad.ok,false);
  assert.ok(bad.blockers.some(b=>b.code==='missing_review_gate'));
});

test('preflightHandoff rejects Step2A=CODE_OK alone, prose awaiting/pending, and template placeholders without a real Gate2 receipt',()=>{
  const onlyStep2A=VALID_IMPLEMENTATION_HANDOFF.replace(
    /review_gate:.*/,
    'review_gate: Gate1=APPROVE(rev-1, r1) | Step2A=CODE_OK(deadbeef)'
  );
  const bad=preflightHandoff(onlyStep2A,{taskType:'implementation'});
  assert.equal(bad.ok,false);
  assert.ok(bad.blockers.some(b=>b.code==='missing_review_gate'));
  assert.ok(bad.blockers.some(b=>b.code==='step2a_cannot_substitute_gate2'));

  for(const fakeGate2 of [
    'Gate1=APPROVE(rev-1, r1) | Step2A=CODE_OK(deadbeef) — awaiting Gate2=APPROVE',
    'Gate1=APPROVE(rev-1, r1) | Step2A=CODE_OK(deadbeef) | awaiting Gate2=APPROVE(r1)',
    'Gate1=APPROVE(rev-1, r1) | Step2A=CODE_OK(deadbeef) | Gate2=APPROVE(pending)',
    'Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(pending, r2)',
    'Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(, r3)',
    'Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(rev-2, )',
    'Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(<taskId>, r1)',
    'Gate1=APPROVE(<ref>, r1) | Gate2=APPROVE(rev-2, r1)',
    'Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE'
  ]){
    const res=preflightHandoff(VALID_IMPLEMENTATION_HANDOFF.replace(/review_gate:.*/,`review_gate: ${fakeGate2}`),{taskType:'implementation'});
    assert.equal(res.ok,false,fakeGate2);
    assert.ok(res.blockers.some(b=>b.code==='missing_review_gate'),fakeGate2);
  }

  const both2AAnd2B=VALID_IMPLEMENTATION_HANDOFF.replace(
    /review_gate:.*/,
    'review_gate: Gate1=APPROVE(rev-1, r1) | Step2A=CODE_OK(deadbeef) | Gate2=APPROVE(rev-2, r2)'
  );
  assert.equal(preflightHandoff(both2AAnd2B,{taskType:'implementation'}).ok,true);
});

test('preflightHandoff enforces per-ticket issue_updated, rejects negated Done/wrong kept-open, detects CJK-adjacent tickets, and honors instance migration toggle by default',async t=>{
  const mergedBase=`[INBOX_HANDOFF]
kind: completion
event_key: proj-42-completion-merged
task_id: PROJ-42
owner_thread_id: mcp:launch:owner-1
title: PROJ-42 merged into main
background: Fixed race condition in worker queue.
summary: PR #99 merged into main (merge_sha abc1234). All CI green.
review_gate: Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(rev-2, r1) — Checked
links: https://github.com/example/repo/pull/99
`;
  const missing=preflightHandoff(mergedBase,{taskType:'implementation',enforceIssueUpdated:true});
  assert.equal(missing.ok,false);
  assert.ok(missing.blockers.some(b=>b.code==='missing_issue_updated_on_merged_completion'));

  for(const badVal of [
    'n/a',
    'PROJ-42 -> Done',
    'PROJ-42 -> not Done / Alice',
    'PROJ-42 -> Done failed / Alice',
    'kept-open',
    'OTHER-99 kept-open (awaiting staging)',
    'OTHER-99 -> Done / Alice'
  ]){
    const inv=preflightHandoff(`${mergedBase}issue_updated: ${badVal}\n`,{taskType:'implementation',enforceIssueUpdated:true});
    assert.equal(inv.ok,false,badVal);
    assert.ok(inv.blockers.some(b=>b.code==='invalid_issue_updated_on_merged_completion'),badVal);
  }

  for(const goodVal of [
    'PROJ-42 -> Done / Alice',
    'PROJ-42 -> Alice / Done',
    'PROJ-42=true',
    'kept-open (merged, awaiting staging)',
    'kept-open (awaiting customer acceptance)'
  ]){
    const ok=preflightHandoff(`${mergedBase}issue_updated: ${goodVal}\n`,{taskType:'implementation',enforceIssueUpdated:true});
    assert.equal(ok.ok,true,goodVal);
  }

  // Multi-ticket PR must account for EVERY linked ticket on LHS (not inside reason parens)
  const multiTicket=mergedBase.replace('All CI green.','Also fixes CORE-88.');
  for(const badMulti of [
    'PROJ-42 -> Done / Alice',
    'PROJ-42 -> Done / Alice, CORE-88 -> not Done / Alice',
    'PROJ-42 kept-open (depends on CORE-88)',
    'PROJ-42 -> Done / Alice (unblocks CORE-88)',
    'PROJ-42 -> Done / Alice — unblocks CORE-88',
    'PROJ-42=true — unblocks CORE-88'
  ]){
    assert.equal(preflightHandoff(`${multiTicket}issue_updated: ${badMulti}\n`,{enforceIssueUpdated:true}).ok,false,badMulti);
  }
  assert.equal(preflightHandoff(`${multiTicket}issue_updated: PROJ-42 -> Done / Alice, CORE-88 -> Done / Alice\n`,{enforceIssueUpdated:true}).ok,true);
  assert.equal(preflightHandoff(`${multiTicket}issue_updated: PROJ-42, CORE-88 -> Done / Alice\n`,{enforceIssueUpdated:true}).ok,true);
  assert.equal(preflightHandoff(`${multiTicket}issue_updated: PROJ-42 -> Done / Alice; CORE-88 kept-open (merged, awaiting staging)\n`,{enforceIssueUpdated:true}).ok,true);

  // CJK-adjacent ticket ID detected cleanly
  const zhTicket=`[INBOX_HANDOFF]
kind: completion
event_key: pr99-merged
task_id: PR #99
owner_thread_id: mcp:launch:owner-1
title: 修复已合入
background: 修复并发问题。
summary: PR #99 已合入 main，关联工单为PROJ-42。
review_gate: Gate1=APPROVE(rev-1, r1) | Gate2=APPROVE(rev-2, r1) — Checked
links: https://github.com/example/repo/pull/99
`;
  assert.equal(preflightHandoff(zhTicket,{enforceIssueUpdated:true}).ok,false);
  assert.equal(preflightHandoff(`${zhTicket}issue_updated: PROJ-42 -> Done / Alice\n`,{enforceIssueUpdated:true}).ok,true);

  // Exempt confidential ticket passes without issue_updated
  const exempt=preflightHandoff(mergedBase,{taskType:'implementation',exemptTickets:['PROJ-42'],enforceIssueUpdated:true});
  assert.equal(exempt.ok,true);

  // Non-merged completion (closed without merging) does not require issue_updated
  const unmerged=mergedBase
    .replace('proj-42-completion-merged','proj-42-completion-closed')
    .replace('PROJ-42 merged into main','PROJ-42 PR closed')
    .replace('PR #99 merged into main (merge_sha abc1234).','PR #99 closed without merging.');
  assert.equal(preflightHandoff(unmerged,{taskType:'implementation',enforceIssueUpdated:true}).ok,true);

  // Standard CLI invocation WITHOUT --instance MUST auto-read instance config and preserve legacy behavior when unmigrated/declined!
  const dir=mkdtempSync(join(tmpdir(),'wf-preflight-mig-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const dirEnabled=join(dir,'inst-enabled');
  const dirDeclined=join(dir,'inst-declined');
  const dirUnmigrated=join(dir,'inst-unmigrated');
  const dirNoConfig=join(dir,'no-config');
  for(const d of [dirEnabled,dirDeclined,dirUnmigrated,dirNoConfig]){
    mkdirSync(d,{recursive:true});
    writeFileSync(join(d,'merged.txt'),mergedBase);
  }
  writeFileSync(join(dirEnabled,'t3-workflow.json'),JSON.stringify({features:{velocity_prepush_two_step_gate2:{enabled:true,enforce_issue_updated_on_merged_completion:true}}}));
  writeFileSync(join(dirDeclined,'t3-workflow.json'),JSON.stringify({features:{},workflow_upgrades:{declined_migrations:[{id:'2026-12-08-velocity-prepush-and-two-step-gate2'}]}}));
  writeFileSync(join(dirUnmigrated,'t3-workflow.json'),JSON.stringify({features:{}}));

  const prevExit=process.exitCode;
  const prevCwd=process.cwd();
  try{
    let out;
    // 1. Standard CLI in enabled instance dir, nested subdir (src/), and unrelated cwd MUST all find instance config from --file -> blocked (exit 2)
    const nestedReports=join(dirEnabled,'.workflow','t3','reports');
    const nestedSrc=join(dirEnabled,'src');
    const unrelatedCwd=join(dir,'unrelated-cwd');
    mkdirSync(nestedReports,{recursive:true});
    mkdirSync(nestedSrc,{recursive:true});
    mkdirSync(unrelatedCwd,{recursive:true});
    writeFileSync(join(dirEnabled,'.workflow','t3','t3-workflow.json'),JSON.stringify({features:{velocity_prepush_two_step_gate2:{enabled:true,enforce_issue_updated_on_merged_completion:true}}}));
    const nestedHandoff=join(nestedReports,'handoff.txt');
    writeFileSync(nestedHandoff,mergedBase);
    for(const cwdChoice of [dirEnabled,nestedSrc,unrelatedCwd]){
      process.chdir(cwdChoice);
      process.exitCode=0;
      await t3Main(['preflight-handoff','--file',nestedHandoff],{output:v=>{out=v;}});
      assert.equal(out.ok,false,cwdChoice);
      assert.equal(process.exitCode,2,cwdChoice);
      assert.ok(out.blockers.some(b=>b.code==='missing_issue_updated_on_merged_completion'),cwdChoice);
    }

    // 2. Standard CLI in declined instance dir (no --instance flag) -> passes (exit 0)
    process.chdir(dirDeclined);
    process.exitCode=0;
    await t3Main(['preflight-handoff','--file',join(dirDeclined,'merged.txt')],{output:v=>{out=v;}});
    assert.equal(out.ok,true);
    assert.equal(process.exitCode,0);

    // 3. Standard CLI in unmigrated instance dir (no --instance flag) -> passes (exit 0)
    process.chdir(dirUnmigrated);
    process.exitCode=0;
    await t3Main(['preflight-handoff','--file',join(dirUnmigrated,'merged.txt')],{output:v=>{out=v;}});
    assert.equal(out.ok,true);
    assert.equal(process.exitCode,0);

    // 4. Without an instance, a completion has no reliable policy or enrollment scope.
    process.chdir(dirNoConfig);
    process.exitCode=0;
    await t3Main(['preflight-handoff','--file',join(dirNoConfig,'merged.txt')],{output:v=>{out=v;}});
    assert.equal(out.ok,false);
    assert.ok(out.blockers.some(b=>b.code==='quality_instance_required'));
    assert.equal(process.exitCode,2);
  }finally{
    process.chdir(prevCwd);
    process.exitCode=prevExit;
  }
});
