import {buildReplayBatchSpec, replayInbox} from '../t3/inbox-replay.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkWebCards} from '../t3/web-card-intake.mjs';
import {checkFinalBatch} from '../t3/final-batch.mjs';
import {classifyWebCard, recheckKey} from '../t3/web-decision-batch.mjs';
import {renderBatchCardsHtml} from '../t3/inbox-batch-cards.mjs';
import {buildPendingCardsForProject} from '../command-center/server.mjs';

const empty = () => ({open_decisions: [], pending_completions: [], active_batch: []});
const row = () => ({
  event_key: 'example', owner_thread_id: 'owner', kind: 'decision', title: 'Change the default?',
  summary: 'Details. '.repeat(80), draft: 'Draft must stay exact.',
  options: [{num: '1', label: 'Approve', action: 'ship'}, {num: '2', label: 'Hold', action: 'wait'}],
  web_card: {title: 'Change the default?', tldr: 'Faster updates but slower reads.',
    sections: [{label: 'Impact', bullets: ['Existing projects keep their configuration.']}]}
});
const view = box => buildPendingCardsForProject({id: 'sample'}, {inbox: box}, new Map());

test('validate both queues behind a full batch without writing the source or inventing FYI actions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-intake-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const live = empty();
  for (const slot of ['A', 'B', 'C']) {
    live.active_batch.push({slot, event_key: slot});
    live.open_decisions.push({...row(), event_key: slot});
  }
  const file = join(dir, 'proposed.json'), out = join(dir, 'checked.json'), inbox = join(dir, 'decision-inbox.json');
  writeFileSync(inbox, JSON.stringify(live));
  writeFileSync(join(dir, 't3-workflow.json'), JSON.stringify({authority: {web_command_center: {enabled: true}}}));
  const proposal = structuredClone(live);
  const info = {...row(), kind: 'completion', event_key: 'report', options: []};
  proposal.pending_completions.push(info);
  proposal.open_decisions.push(row());
  writeFileSync(file, JSON.stringify(proposal));
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('../workflow.mjs', import.meta.url)), 't3', ...args, '--instance', dir
  ], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}));
  const prepare = () => cli('inbox-check-web-cards', '--file', file, '--out', out);
  assert.equal(prepare().prepared, 2);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.throws(prepare);
  assert.deepEqual(JSON.parse(readFileSync(inbox)), live);
  const saved = JSON.parse(readFileSync(out));
  assert.deepEqual(saved.active_batch, live.active_batch);
  const completion = view(saved).find(c => c.event_key === 'report');
  assert.equal(completion.read_only, true);
  assert.deepEqual(completion.options, []);
  assert.equal(completion.tldr, info.web_card.tldr);
  delete saved.open_decisions.at(-1).web_card;
  delete saved.pending_completions[0].web_card;
  writeFileSync(inbox, JSON.stringify(saved));
  const plan = cli('inbox-top-up-plan');
  assert.equal(plan.action, 'queue_silently');
  assert.equal(plan.web_card_check.blockers.length, 2);
});

test('reject stale presentation, changed actions, routing overrides and competing drafts', () => {
  const live = checkWebCards(empty(), {...empty(), open_decisions: [row()]}).candidate;
  const original = live.open_decisions[0];
  const digest = classifyWebCard(original).presentation_digest;
  for (const change of [
    x => x.options[0].action = 'different',
    x => x.summary = 'New consequence',
    x => x.draft = 'Revised draft',
    x => x.impacted_threads = ['changed'],
    x => x.head_sha = 'newhead'
  ]) {
    const candidate = structuredClone(live);
    change(candidate.open_decisions[0]);
    assert.equal(checkWebCards(live, candidate).report.ok, false);
    assert.equal(view(candidate)[0].read_only_reason, 'stale_web_card');
  }
  for (const change of [
    x => x.web_card.options = [...x.options].reverse(),
    x => x.web_card.options = x.options.map(o => ({...o, action: 'other'})),
    x => x.web_card.draft = 'Competing draft',
    x => x.web_card.routing_targets = [{thread_id: 'other'}],
    x => x.web_card.sections = [],
    x => x.web_card.tldr = '界'.repeat(96),
    x => x.web_card.sections[0].bullets = ['x'.repeat(91)]
  ]) {
    const candidate = structuredClone(live);
    change(candidate.open_decisions[0]);
    assert.equal(checkWebCards(live, candidate).report.ok, false);
  }
  assert.equal(view(live)[0].presentation_digest, digest);
  assert.equal(view(live)[0].draft, original.draft);
  assert.equal(view(live)[0].source[0].lines.join(''), original.summary);
});

test('numeric evidence, structured tables and immutable backfill outside active slots', () => {
  const queued = {...row(), summary: 'Latency 10 ms -> 12 ms. Time 9 s -> 6 s.'};
  const frozen = {...row(), event_key: 'past', presented_at: '2026-01-01', presented_snapshot: {
    presented_options: ['1 Keep'], presented_draft: row().draft, presented_tldr: 'Long frozen prose. '.repeat(20)
  }};
  const live = {...empty(), open_decisions: [queued, frozen]};
  const proposal = structuredClone(live);
  assert.ok(checkWebCards(live, proposal, {backfill: true}).report.blockers[0].issues.includes('missing_comparison_visual'));
  proposal.open_decisions[0].web_card.tables = [{title: 'Effects', headers: ['Metric', 'Before', 'After'],
    rows: [['Latency', '10 ms', '12 ms'], ['Time', '9 s', '6 s']]}];
  const {report, candidate} = checkWebCards(live, proposal, {backfill: true});
  assert.equal(report.ok, true);
  assert.equal(report.warnings.length, 1);
  assert.deepEqual(candidate.open_decisions[1], frozen);
  assert.equal(view(candidate)[0].tables[0].rows.length, 2);
  assert.equal(view(candidate)[1].original_lines.join(''), frozen.presented_snapshot.presented_tldr);
  proposal.open_decisions[1].presented_snapshot.presented_tldr = 'Changed';
  assert.throws(() => checkWebCards(live, proposal, {backfill: true}), /preserve/);
  assert.equal(checkWebCards(live, proposal).report.ok, false);
  assert.throws(() => checkWebCards(live, empty(), {backfill: true}), /preserve/);
});

test('legacy queue copy stays complete and escaped in both browser and chat paths', () => {
  const card = {...row(), summary: 'A < B. (1) before 1,253.2 ms → 24 ms；(2) p99 is worse. '.repeat(20)};
  delete card.web_card;
  const display = view({...empty(), open_decisions: [card]})[0];
  assert.equal(display.original_lines.join(''), card.summary);
  assert.ok(display.original_lines.length > 1);
  assert.equal(display.presentation_digest, classifyWebCard(card).presentation_digest);
  const {html} = renderBatchCardsHtml({cards: [{slot: 'A', ...card}]});
  assert.match(html, /class="source-line"/);
  assert.match(html, /A &lt; B/);
  assert.match(html, /1,253.2 ms/);
});

test('a stale backfill must use current choices, even after rewriting the brief', () => {
  const original = row();
  original.web_card.options = structuredClone(original.options);
  const {candidate} = checkWebCards(empty(), {...empty(), open_decisions: [original]});
  candidate.open_decisions[0].options[0].label = 'Hold for review';
  const proposed = structuredClone(candidate);
  proposed.open_decisions[0].web_card.tldr = 'Scope has changed.';
  assert.equal(checkWebCards(candidate, proposed, {backfill: true}).report.ok, false);
  delete proposed.open_decisions[0].web_card.options;
  const repaired = checkWebCards(candidate, proposed, {backfill: true});
  assert.equal(repaired.report.ok, true);
  assert.equal(view(repaired.candidate)[0].options[0].label, 'Hold for review');
});

test('overlay-only draft survives first presentation in both Command Center and chat', () => {
  const item = row();
  delete item.draft;
  item.web_card.draft = {label: 'Draft', text: 'Exact wording.'};
  const current = {...empty(), open_decisions: [item]};
  const next = structuredClone(current);
  next.active_batch = [{slot: 'A', event_key: item.event_key}];
  next.active_item = item.event_key;
  next.open_decisions[0].presented_snapshot = {
    presented_options: item.options, presented_title: item.title,
    presented_tldr: item.web_card.tldr, presented_sections: item.web_card.sections
  };
  for (const invalid of [undefined, 'A different draft']) {
    next.open_decisions[0].presented_snapshot.presented_draft = invalid;
    assert.equal(checkWebCards(current, next).report.ok, false);
    assert.equal(view(next)[0].read_only, true);
    assert.equal(buildReplayBatchSpec(replayInbox(next)), null);
  }
  next.open_decisions[0].presented_snapshot.presented_draft = item.web_card.draft.text;
  assert.equal(checkWebCards(current, next).report.ok, true);
  assert.equal(view(next)[0].draft, item.web_card.draft.text);
  assert.equal(buildReplayBatchSpec(replayInbox(next)).cards[0].draft, item.web_card.draft.text);
});

test('only renderable chart and table shapes count as comparison evidence', () => {
  const item = row();
  item.summary = '10 ms -> 11 ms, 120 ms -> 60 ms';
  const section = item.web_card.sections[0];
  const passes = () => checkWebCards(empty(), {...empty(), open_decisions: [item]}).report.ok;
  section.table = {headers: ['Before', 'After'], rows: [['10 ms', '11 ms']]};
  assert.equal(passes(), true);
  delete section.table;
  item.web_card.charts = [{type: 'line', items: [{value: 10}, {value: 11}]}];
  assert.equal(passes(), false);
  delete item.web_card.charts;
  section.chart = {type: 'line', x_labels: ['Before', 'After'], series: [{values: [10, 11]}]};
  assert.equal(passes(), true);
  section.chart.series[0].values.pop();
  assert.equal(passes(), false);
});

test('first presentation refuses a stale frozen menu stored in the active slot', () => {
  const change = row();
  change.options = ['1 Hold', '2 Ship'];
  const {candidate: live} = checkWebCards(empty(), {...empty(), open_decisions: [change]});
  const next = structuredClone(live);
  const current = next.open_decisions[0];
  current.options = ['1 Ship', '2 Hold'];
  current.web_card.tldr = 'Ship the change now or hold it.';
  const frozen = {presented_draft: change.draft, presented_tldr: current.web_card.tldr,
    presented_title: current.title, presented_sections: current.web_card.sections,
    presented_options: change.options};
  next.active_item = change.event_key;
  next.active_batch = [{slot: 'A', event_key: change.event_key, presented_snapshot: frozen}];
  assert.equal(checkWebCards(live, next).report.ok, false);
  frozen.presented_options = current.options;
  frozen.presented_draft = 'A different recipient';
  assert.equal(checkWebCards(live, next).report.ok, false);
  frozen.presented_draft = current.draft;
  frozen.presented_impacted_threads = ['a different owner'];
  assert.equal(checkWebCards(live, next).report.ok, false);
  delete frozen.presented_impacted_threads;
  const checked = checkWebCards(live, next);
  assert.equal(checked.report.ok, true);
  assert.equal(view(checked.candidate)[0].options[0].label, 'Ship');
  assert.equal(buildReplayBatchSpec(replayInbox(checked.candidate)).cards[0].options[0], '1 Ship');
});

test('new or revised reports require standalone context while legacy rows and withdrawals remain usable',()=>{
  const legacy={web_report:true,kind:'completion',event_key:'result',task_id:'LD-101',requires_yang_action:false,
    source_refs:['LD-101'],received_at:'2026-12-22T12:00:00Z',title:'LD-101',tldr:'Merged, release on hold.'};
  const withReport=r=>({...empty(),web_reports:[r]});
  const ok=(r,base=empty())=>checkWebCards(base,withReport(r)).report.ok;
  assert(!ok(legacy));
  assert(ok(legacy,withReport(legacy)));
  assert(!ok({...legacy,title:'Updated'},withReport(legacy)));
  assert(ok({event_key:'result',web_report:false},withReport(legacy)));
  const report_context={subject:'Full-text query latency after refresh',background:'The release requires query latency to recover after maintenance.'};
  const ready={...legacy,report_context};
  assert(ok(ready));
  for(const subject of ['LD-101','PR #123','LD-101 · Sophon #13005 已合入','已完成','a'.repeat(96)])
    assert(!ok({...legacy,report_context:{...report_context,subject}}),subject);
  assert(!ok({...legacy,report_context:{...report_context,background:legacy.tldr}}));
  assert(!ok({...ready,tldr:'a'.repeat(96)}));
  assert(!ok({...ready,options:['1 Confirm']}));
  assert(!ok({...ready,draft:'post me'}));
  assert(!ok({...ready,report_context:{...report_context,path:'private'}}));
});

test('reject malformed report batches at intake before they can hide valid siblings',()=>{
  const entry = {kind:'completion',event_key:'one',web_report:true,requires_yang_action:false,
    received_at:'2026-12-23T12:00:00Z',source_refs:['ticket'],title:'Task',tldr:'Merged',
    report_context:{subject:'Index refresh',background:'Concurrent writes delayed queries.'}};
  const check=web_reports=>checkWebCards(empty(),{...empty(),web_reports}).report;
  for (const bad of [null,{},[null],[{web_report:false}],[{event_key:'one'}],
    [entry,entry],[entry,{event_key:'one',web_report:false}],
    [{...entry,quiet:true}],[{...entry,silent:true}]]) {
    assert(!check(bad).ok,JSON.stringify(bad));
    const legacy={...empty(),web_reports:bad};
    assert(checkWebCards(legacy,structuredClone(legacy)).report.ok);
  }
  assert(check([entry,{event_key:'other',web_report:false}]).ok);
});

test('changed report batches cannot inherit a runtime-invalid sibling, but legacy copy does not block',()=>{
  const old={kind:'completion',event_key:'first',web_report:true,requires_yang_action:false,
    title:'Earlier result',summary:'No action required.',received_at:'2026-12-20T14:00:00Z',source_refs:['source']};
  const fresh={...old,event_key:'second',tldr:'Released after validation.',
    report_context:{subject:'Search performance',background:'Queries slowed during refresh.'}};
  const append=row=>checkWebCards({...empty(),web_reports:[row]},
    {...empty(),web_reports:[row,fresh]}).report;
  assert(append(old).ok);
  for (const patch of [{quiet:true},{source_refs:[]},{summary:''},{options:['1 Go']},{received_at:'invalid'}]) {
    const row={...old,...patch};
    assert(!append(row).ok,JSON.stringify(patch));
    const base={...empty(),web_reports:[row]};
    assert(checkWebCards(base,{...base,updated_at:'2026-12-22T12:00:00Z'}).report.ok);
  }
});

test('an ordinary final presentation must fill vacancies without mutating the private checkpoint', t => {
  const root = mkdtempSync(join(tmpdir(),'final-batch-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const inbox = join(root,'decision-inbox.json'), candidate = join(root,'candidate'), out = join(root,'out');
  const file = fileURLToPath(new URL('../workflow.mjs',import.meta.url));
  const before = finalFixture();
  const after = finalFixture(['A']);
  writeFileSync(inbox, JSON.stringify(before));
  writeFileSync(candidate, JSON.stringify(after));
  const check = (...args) => JSON.parse(execFileSync(process.execPath,
    [file,'t3','inbox-check-web-cards','--instance',root,'--file',candidate,...args],
    {encoding:'utf8',stdio:['ignore','pipe','pipe']}));
  assert.equal(check().ok,true);
  assert.throws(()=>check('--final-batch','--out',out), e => {
    const report = JSON.parse(e.stdout);
    assert.deepEqual(report.final_batch.plan.added_slots.map(x=>x.slot),['B','C']);
    return e.status===1;
  });
  assert.equal(readFileSync(inbox,'utf8'),JSON.stringify(before));
  assert.equal(readFileSync(candidate,'utf8'),JSON.stringify(after));
  assert.throws(()=>statSync(out),{code:'ENOENT'});
  writeFileSync(candidate, JSON.stringify(finalFixture(['A'],['B','C'])));
  assert.equal(check('--final-batch','--out',out).ok,true);
  assert.equal(statSync(out).mode & 0o777,0o600);
});

function finalFixture(survive=['A','B','C'], fill=[]) {
  const envelope = empty();
  envelope.active_item = null;
  const add = (key,slot) => {
    const card = {...row(),event_key:key,requires_yang_action:true,status:'queued'};
    delete card.draft;
    envelope.open_decisions.push(card);
    if (slot) {
      card.status = 'presented';
      card.presented_snapshot = { ...card.web_card, options: card.options };
      envelope.active_batch.push({slot,event_key:key,options:card.options,presented_snapshot:card.presented_snapshot});
      envelope.active_item ??= key;
    }
  };
  survive.forEach(slot=>add('old-'+slot,slot));
  for (let i=0;i<5;i++) add('q'+i,fill[i]);
  return checkWebCards(empty(),envelope).candidate;
}

test('final top-up preserves the actual first survivor and rejects reordered or relabeled slots', () => {
  const before = finalFixture();
  for (const [keepers,fill] of [[['B','C'],['A']], [['A','C'],['B']], [['B'],['A','C']], [[],['A','B','C']]]) {
    const after=finalFixture(keepers,fill);
    assert.equal(checkFinalBatch(before,after).ok,true);
    assert.equal(replayInbox(after).action,'replay_batch');
    assert.equal(after.active_item,after.active_batch[0].event_key);
    const wrong = structuredClone(after);
    wrong.active_item = wrong.active_batch[1].event_key;
    assert.equal(checkFinalBatch(before,wrong).ok,false);
    const swap = structuredClone(after);
    swap.active_batch.reverse();
    swap.active_item=swap.active_batch[0].event_key;
    assert.equal(checkFinalBatch(before,swap).ok,false);
    const rename=structuredClone(after);
    rename.active_batch[0].slot='C';
    assert.equal(checkFinalBatch(before,rename).ok,false);
  }
  const drift = finalFixture(['B','C'],['A']);
  drift.active_batch[0].presented_snapshot.title='Different';
  assert.equal(checkFinalBatch(before,drift).ok,false);
});

test('exclude expired, stale, in-flight and information-only rows and consider both queues', () => {
  const before=finalFixture(['A']);
  const after=structuredClone(before);
  const rows=after.open_decisions;
  rows[1].expires_at='2000-01-01T00:00:00Z';
  rows[2].requires_yang_action=false;
  rows[3].latest_revision_ids=['new'];
  const state={claims:{q3:{status:'sending'}}};
  after.pending_completions.push(rows.pop());
  const result=checkFinalBatch(before,after,{state});
  assert.deepEqual(result.plan.added_slots.map(x=>[x.slot,x.event_key]),[['B','q4']]);
  assert.equal(result.skipped.length,4);
  const available=after.pending_completions[0];
  const digest=classifyWebCard(available,{inbox:after}).presentation_digest;
  const skip={event_key:'q4',presentation_digest:digest,reason:'in_flight',evidence:'private:42'};
  assert.equal(checkFinalBatch(before,after,{state,exclusions:[skip]}).ok,true);
  assert.throws(()=>checkFinalBatch(before,after,{state,exclusions:[{...skip,presentation_digest:'stale'}]}));
  state.rechecks={[recheckKey('q4',digest)]:{id:'ask'}};
  assert.equal(checkFinalBatch(before,after,{state}).ok,true);
  state.claims['old-A']={status:'claimed'};
  assert.equal(checkFinalBatch(before,after,{state}).ok,false);
  assert.equal(checkFinalBatch(before,{...empty(),active_item:null},{state}).ok,false);
  assert.throws(()=>checkFinalBatch(before,after,{state:{claims:[]}}));
});

test('partial, opted-out, empty and silent intermediate presentations remain distinct', () => {
  const before=finalFixture();
  const onlyB=finalFixture(['B']);
  assert.equal(checkFinalBatch(before,onlyB).ok,false);
  assert.equal(checkFinalBatch(before,onlyB,{config:{auto_top_up:false}}).ok,true);
  assert.equal(checkFinalBatch(before,onlyB,{config:{enabled:false}}).disabled,true);
  const two=finalFixture(['B'],['A']);
  two.open_decisions.length=2;
  assert.equal(checkFinalBatch(before,two).ok,true);
  onlyB.open_decisions.length=1;
  assert.equal(checkFinalBatch(before,onlyB).ok,true);
  assert.equal(checkFinalBatch(before,{...empty(),active_item:null}).ok,true);
  const retired={...before,active_item:null,active_batch:[],side_chat_batch_invalidated:'verified-retirement'};
  const copy=structuredClone(retired);
  assert.equal(checkWebCards(before,retired).report.ok,true);
  assert.equal(replayInbox(retired).action,'no_active_item');
  assert.equal(checkFinalBatch(before,retired).ok,false);
  assert.equal(checkFinalBatch(retired,before).ok,false);
  assert.deepEqual(retired,copy);
});

test('final display binds every parser slot to its exact frozen choices', () => {
  const before=finalFixture(), after=finalFixture(['A'],['B','C']);
  delete after.active_batch[1].options;
  assert.equal(checkWebCards(before,after).report.ok,true);
  assert.equal(replayInbox(after).action,'replay_batch');
  assert.equal(checkFinalBatch(before,after).ok,false);
  assert.equal(checkFinalBatch(after,after).ok,false);
});

test('retirement cannot remove an event with a pending recheck or active web claim', () => {
  const before=finalFixture(), after=finalFixture(['A'],['B','C']);
  const item=before.open_decisions[1];
  const key=recheckKey(item.event_key,classifyWebCard(item,{inbox:before}).presentation_digest);
  const state={claims:{},rechecks:{[key]:{id:'missing-response'}}};
  assert.equal(checkFinalBatch(before,after,{state}).ok,false);
  assert.equal(checkFinalBatch(before,after,{state:{claims:{'old-B':{status:'sending'}}}}).ok,false);
  assert.equal(checkFinalBatch(before,after).ok,true);
});

test('history_only archive and preserve_read_revision validation rules match runtime ingestion', () => {
  const legacy={web_report:true,kind:'completion',event_key:'arch:legacy',task_id:'AB-101',requires_yang_action:false,
    source_refs:['AB-101'],received_at:'2026-12-22T12:00:00Z',title:'AB-101',tldr:'Superseded progress.'};
  const check = web_reports => checkWebCards(empty(), {...empty(), web_reports}).report;
  // history_only: true without report_context succeeds (demoted to warnings)
  const okArchive = check([{...legacy, history_only: true}]);
  assert.equal(okArchive.ok, true);
  assert(okArchive.warnings.some(w => w.event_key === 'arch:legacy' && w.issues.includes('report_needs_subject_and_background')));
  // valid 64-hex preserve_read_revision succeeds with report_context
  const rich = {...legacy, report_context: {subject: 'Compaction throughput test', background: 'Checks whether batching reduces S3 requests.'}};
  assert.equal(check([{...rich, preserve_read_revision: 'a'.repeat(64)}]).ok, true);
  // invalid flags, drafts, and contradictory withdrawals are blocked
  for (const bad of [
    [{...legacy, history_only: true, draft: 'test'}],
    [{...legacy, history_only: true, web_card: {draft_reply: 'test'}}],
    [{...legacy, history_only: 'true'}],
    [{...rich, preserve_read_revision: 'not-a-sha'}],
    [{event_key: 'w1', web_report: false, history_only: true}],
    [{event_key: 'w2', web_report: false, draft: 'nope'}],
    [{event_key: 'w3', web_report: false, preserve_read_revision: 'a'.repeat(64)}]
  ]) {
    assert.equal(check(bad).ok, false, JSON.stringify(bad));
  }
});
