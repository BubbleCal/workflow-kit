import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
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
