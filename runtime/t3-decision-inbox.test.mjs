import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {T3NativeLedger,runT3Ledger} from './t3-native-ledger.mjs';
import {t3Main,STANDARD_ROLES} from '../t3/cli.mjs';

function fixture(t,{roles={},attention={},control_plane,...extra}={}){
  const root=mkdtempSync(join(tmpdir(),'workflow-t3-inbox-'));
  const config={...extra,backend:'t3-native',project_id:'project',environment_id:'environment',
    roles:{main:{thread_id:'hub',pinned:true},decision_report_inbox:{thread_id:'hub',pinned:true},maintenance:{thread_id:'maintenance'},...roles},
    authority:{agent_authored_message_ids:['install-relay']},attention,...(control_plane?{control_plane}:{})};
  writeFileSync(join(root,'t3-workflow.json'),JSON.stringify(config));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const open=()=>{const ledger=new T3NativeLedger(root);t.after(()=>ledger.close());return ledger;};
  let sequence=0;
  const proof=(thread='hub',items=[])=>{
    const body={thread:{threadId:thread,projectId:'project',createdBy:'agent',creationSource:'mcp',providerInstanceId:'codex',model:'selected-model',runtimeMode:'full-access'},items};
    const evidence_ref=join(root,`native-${++sequence}.json`);
    writeFileSync(evidence_ref,JSON.stringify({call:{tool:'t3_thread_read',args:{environmentId:'environment'}},response:{content:[{type:'text',text:JSON.stringify(body)}],isError:false}}));
    return {source:'t3code.mcp.t3_thread_read',evidence_ref};
  };
  const human=(messageId,text,thread)=>proof(thread,[{type:'user_message',messageId,text,createdBy:'user',creationSource:'web',textTruncated:false}]);
  const setup=ledger=>{
    const mainId=typeof config.roles.main==='string'?config.roles.main:config.roles.main.thread_id;
    const task=ledger.register({canonical_key:'repo:scope',objective:'Implement accepted scope',requirements:['A verified outcome'],workspace:root,project_id:'project',
      source_message_id:'human-request',verbatim_text:'Implement the accepted scope',native_proof:human('human-request','Implement the accepted scope',mainId)}).task;
    ledger.bind({task_id:task.task_id,thread_id:'owner',environment_id:'environment',native_proof:proof('owner')});
    return task;
  };
  const decide=(ledger,task,extra={})=>ledger.decision({task_id:task.task_id,case_id:'case',question:'Which approach?',recommendation:'A',options:[{id:'A'},{id:'B'}],evidence_refs:['report'],...extra});
  const answerFrom=(ledger,thread,id='choice')=>ledger.answer({case_id:'case',expected_revision:1,option_id:'A',source_message_id:id,verbatim_text:'1',native_proof:human(id,'1',thread)});
  return {root,config,open,proof,human,setup,decide,answerFrom};
}

test('decision_report_inbox is a standard role',()=>{
  assert.deepEqual(STANDARD_ROLES,['main','decision_report_inbox']);
});

test('unified hub (main === decision_report_inbox) becomes the default decision location and forwards answers via queue',t=>{
  const f=fixture(t),ledger=f.open(),task=f.setup(ledger);
  assert.equal(ledger.decisionLocation(),'decision_report_inbox');
  assert.throws(()=>f.decide(ledger,task,{discussion_thread_id:'owner'}),/Decision & Report Inbox/);
  const d=f.decide(ledger,task);
  assert.equal(JSON.parse(d.data).discussion_thread_id,'hub');
  assert.throws(()=>f.answerFrom(ledger,'unrelated'),/different workflow conversation/);
  const result=f.answerFrom(ledger,'hub');
  assert.equal(result.answered,true);assert.equal(result.execution_verified,false);
  assert.equal(result.native.name,'t3_thread_send');
  assert.equal(result.native.arguments.threadId,'owner');
  assert.equal(result.native.arguments.mode,'queue');
  assert.match(result.native.arguments.message,/Actual human answer: 1/);
  assert.equal(ledger.pending().deliveries.length,1);
  assert.equal(f.answerFrom(ledger,'hub').already_answered,true);
});

test('an inbox decision needs a bound owner and accepts a direct owner-thread answer without a second turn',t=>{
  const f=fixture(t),ledger=f.open();
  const task=ledger.register({canonical_key:'repo:unbound',objective:'Unbound task',requirements:['Outcome'],workspace:f.root,project_id:'project',
    source_message_id:'req',verbatim_text:'Do it',native_proof:f.human('req','Do it','hub')}).task;
  assert.throws(()=>f.decide(ledger,task),/bound original owner/);
  const bound=f.setup(ledger);f.decide(ledger,bound);
  const result=f.answerFrom(ledger,'owner');
  assert.equal(result.delivery,'in_thread');assert.equal(result.native,null);
  assert.deepEqual(ledger.pending().deliveries,[]);
});

test('native control keeps T3 attention while routing through the unified hub',t=>{
  const f=fixture(t,{control_plane:{execution:'t3_native',decision_relay:false}}),ledger=f.open(),task=f.setup(ledger);
  f.decide(ledger,task);
  assert.equal(f.answerFrom(ledger,'hub').native.arguments.threadId,'owner');
  assert.equal(ledger.db.prepare('SELECT attention FROM decisions WHERE case_id=?').get('case').attention,'Native');
});

test('explicit owner_thread keeps the legacy per-owner Ask routing',t=>{
  const f=fixture(t,{attention:{decision_location:'owner_thread'}}),ledger=f.open(),task=f.setup(ledger);
  assert.equal(ledger.decisionLocation(),'owner_thread');
  assert.throws(()=>f.decide(ledger,task,{discussion_thread_id:'hub'}),/original owner thread/);
  f.decide(ledger,task);
  assert.throws(()=>f.answerFrom(ledger,'hub'),/different workflow conversation/);
});

test('unified hub cannot be an execution owner or required without a binding, while transitional split ledgers still open',t=>{
  const split=fixture(t,{roles:{main:{thread_id:'old-main'},decision_report_inbox:{thread_id:'inbox',pinned:true}}});
  const splitLedger=split.open(),splitTask=split.setup(splitLedger);
  split.decide(splitLedger,splitTask);
  assert.throws(()=>split.answerFrom(splitLedger,'old-main'),/different workflow conversation/);
  assert.equal(split.answerFrom(splitLedger,'inbox').native.arguments.threadId,'owner');

  const f=fixture(t),ledger=f.open();
  const task=ledger.register({canonical_key:'repo:x',objective:'X',requirements:['Outcome'],workspace:f.root,project_id:'project',
    source_message_id:'req',verbatim_text:'Do it',native_proof:f.human('req','Do it','hub')}).task;
  assert.throws(()=>ledger.bind({task_id:task.task_id,thread_id:'hub',environment_id:'environment',native_proof:f.proof('hub')}),/service role/);
  const g=fixture(t,{roles:{decision_report_inbox:undefined},attention:{decision_location:'decision_report_inbox'}});
  delete g.config.roles.decision_report_inbox;writeFileSync(join(g.root,'t3-workflow.json'),JSON.stringify(g.config));
  const l2=g.open(),t2=g.setup(l2);
  assert.throws(()=>g.decide(l2,t2),/decision_report_inbox role/);
});

test('t3 status accepts unified hub, flags legacy split for auto-merge retaining inbox, and exits 2 when missing',async t=>{
  const f=fixture(t);let out;
  await t3Main(['status','--instance',f.root],{output:v=>{out=v;}});
  assert.deepEqual(out.missing_standard_roles,[]);
  assert.equal(out.domain_profile,'code');
  assert.deepEqual(out.decision_gates,[]);
  assert.equal(out.model_routing,null);
  assert.equal(out.role_topology,'unified_hub');
  assert.equal(out.upgrade_action,null);
  assert.equal(out.decision_location,'decision_report_inbox');
  assert.equal(out.roles.main,'hub');
  assert.equal(out.roles.decision_report_inbox,'hub');

  const split=fixture(t,{roles:{main:{thread_id:'old-main'},decision_report_inbox:{thread_id:'inbox',pinned:true}}});
  const before=process.exitCode;
  try{
    process.exitCode=0;
    await t3Main(['status','--instance',split.root],{output:v=>{out=v;}});
    assert.equal(out.role_topology,'split_legacy_upgrade_required');
    assert.equal(out.upgrade_action.action,'merge_main_into_decision_report_inbox');
    assert.equal(out.upgrade_action.retain_thread_id,'inbox');
    assert.equal(out.upgrade_action.retire_thread_id,'old-main');
    assert.match(out.missing_standard_roles[0],/merge main into decision_report_inbox/);
    assert.equal(process.exitCode,2);

    process.exitCode=0;
    delete f.config.roles.decision_report_inbox;writeFileSync(join(f.root,'t3-workflow.json'),JSON.stringify(f.config));
    await t3Main(['status','--instance',f.root],{output:v=>{out=v;}});
    assert.equal(out.role_topology,'incomplete');
    assert.deepEqual(out.missing_standard_roles,['decision_report_inbox']);
    assert.equal(process.exitCode,2);
  }finally{process.exitCode=before;}
});

test('general decisions require scope-specific review evidence and preserve accepted revisions', t => {
  const f = fixture(t, {domain_profile: 'general', roles: {critic: 'critic-service'},
    domain_guards: {decision_gates: [
      {scopes: ['trade'], require_review_evidence_ref: true},
      {scopes: ['trade', 'audit'], require_review_verdict: true}
    ]}});
  const ledger = f.open(), task = f.setup(ledger);
  const decide = fields => f.decide(ledger, task, {scope: 'trade', ...fields});
  const ref = join(f.root, 'review.md');
  for (const invalid of [undefined, 'missing', f.root]) {
    assert.throws(() => decide({review_evidence_ref: invalid}), /review_evidence_ref/);
  }
  writeFileSync(ref, '');
  assert.throws(() => decide({review_evidence_ref: ref}), /nonempty file/);
  writeFileSync(ref, 'Reviewer found a concentration risk.');
  for (const invalid of [undefined, '   ', 3]) {
    assert.throws(() => decide({review_evidence_ref: ref, review_verdict: invalid}), /review_verdict/);
  }
  assert.deepEqual(ledger.pending().decisions, []);
  const fields = {review_evidence_ref: 'review.md', review_verdict: 'reduce size'};
  const row = decide(fields);
  assert.equal(JSON.parse(row.data).review_evidence_ref, ref);
  assert.equal(JSON.parse(row.data).review_verdict, 'reduce size');
  assert.equal(decide(fields).revision, 1);
  assert.throws(() => decide({...fields, review_verdict: ''}), /review_verdict/);
  assert.equal(decide({...fields, review_verdict: 'defer'}).revision, 2);
  assert.equal(decide({scope: 'research', case_id: 'unmatched'}).revision, 1);
  assert.equal(decide({scope: 'audit', case_id: 'verdict-only', review_verdict: 'ok'}).revision, 1);

  assert.throws(() => runT3Ledger(f.root, {op: 'bind_owner', task_id: task.task_id,
    thread_id: 'critic-service', environment_id: 'environment', native_proof: f.proof('critic-service')}), /service role/);
});

test('general profile rejects every PR authorization operation before creating PR tables', t => {
  const f = fixture(t, {domain_profile: 'general'});
  for (const op of ['approval_policy_record','pr_binding_record','pr_authorization_record','pr_authorization_get',
    'pr_action_check','pr_action_claim','pr_action_settle','pr_action_reconcile']) {
    assert.throws(() => runT3Ledger(f.root, {op}), /PR authorization operations are disabled.*"general"/);
  }
  assert.deepEqual(f.open().db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'native_pr_%'").all(), []);
});

test('init-general publishes an empty instance and refuses to overwrite existing state', async t => {
  const f = fixture(t, {roles: {critic: 'critic-service'}, model_routing: {simple: {model: 'example'}}});
  const root = join(f.root, 'new'), spec = join(f.root, 'spec.json');
  const args = ['init-general', '--instance', root, '--file', spec];
  let result;
  const output = value => { result = value; };
  const writeSpec = fields => writeFileSync(spec, JSON.stringify({...f.config, ...fields}));
  writeSpec({roles: {main: 'hub', decision_report_inbox: 'other'}});
  await assert.rejects(t3Main(args, {output}), /unified/);
  writeSpec({domain_guards: {decision_gates: [{scopes: 'trade'}]}});
  await assert.rejects(t3Main(args, {output}), /scope names/);
  assert.deepEqual(readdirSync(root), []);
  const inbox = join(root, 'decision-inbox.json');
  writeFileSync(inbox, 'existing queue');
  writeSpec({});
  await assert.rejects(t3Main(args, {output}), /existing decision-inbox/);
  assert.equal(readFileSync(inbox, 'utf8'), 'existing queue');
  rmSync(inbox);
  await t3Main(args, {output});
  assert.equal(JSON.parse(readFileSync(join(root, 't3-workflow.json'))).features.hub_inbox_clarity.enabled, true);
  assert.deepEqual(JSON.parse(readFileSync(inbox)), {schema_version: 2, updated_at: null, active_item: null,
    open_decisions: [], pending_completions: [], recent_forwarded: [], recent_settled: []});
  assert.deepEqual(runT3Ledger(root, {op: 'pending'}).tasks, []);
  await t3Main(['status', '--instance', root], {output});
  assert.equal(result.domain_profile, 'general');
  assert.equal(result.role_topology, 'unified_hub');
  assert.deepEqual(result.service_roles, ['maintenance', 'critic']);
  assert.deepEqual(result.model_routing, f.config.model_routing);
  const snapshot = () => readdirSync(root).sort().map(file => readFileSync(join(root, file)));
  const before = snapshot();
  await assert.rejects(t3Main(args, {output}), /existing t3-workflow.json/);
  assert.deepEqual(snapshot(), before);

  writeFileSync(join(root, 't3-workflow.json'), JSON.stringify({...f.config, domain_profile: 'typo'}));
  await assert.rejects(t3Main(['status', '--instance', root], {output}), /domain_profile must be/);
  assert.throws(() => runT3Ledger(root, {op: 'pending'}), /domain_profile must be/);
});

test('Hub replay never records an answer or queues a delivery', t => {
  const f = fixture(t, {features: {hub_inbox_clarity: {enabled: true}}});
  const ledger = f.open(), task = f.setup(ledger);
  assert.throws(() => f.decide(ledger, task, {options: [{id: '0'}]}), /reserves 0/);
  f.decide(ledger, task);
  const initial = ledger.pending();
  const answer = (text, proof = f.human('reply', text, 'hub')) => ledger.answer({
    case_id: 'case', expected_revision: 1, option_id: 'A', source_message_id: 'reply',
    verbatim_text: text, native_proof: proof
  });
  for (const text of ['0', ' 0\n']) assert.deepEqual(answer(text), {answered: false, action: 'replay'});
  for (const text of ['00', '0+1', '1 + 0', '"0"', '> 0', '0,1', '0 复述', '0？', '「0」', '『0』', '**0**']) assert.throws(() => answer(text), /reserved replay/);
  for (const creationSource of ['mcp', 'schedule', 'watch']) {
    const proof = f.proof('hub', [{type: 'user_message', messageId: 'reply', text: '0', createdBy: 'user', creationSource}]);
    assert.throws(() => answer('0', proof), /human message/);
  }
  assert.deepEqual(ledger.pending(), initial);
  assert.equal(f.answerFrom(ledger, 'hub').answered, true);
  assert.equal(ledger.pending().deliveries.length, 1);
});

test('inbox-replay reads only the active presentation and never advances the inbox', async t => {
  const {root} = fixture(t);
  const file = join(root, 'decision-inbox.json');
  const card = {event_key: 'current', owner_thread_id: 'owner', title: 'Publish?',
    options: '1 Read / 2 Draft', revision_ids: ['b', 'a']};
  const other = {...card, event_key: 'waiting', title: 'Unrelated'};
  const snapshot = {presented_options: [{index: 1, label: 'Send', action: 'send'}, {index: 2, label: 'Edit', action: 'edit'}],
    presented_numbered_items: [{index: 7, title: 'Item'}], presented_revision_ids: ['a', 'b'], presented_draft: 'exact text', presented_audience: 'Reviewers'};
  async function read(active_item, open_decisions, pending_completions = []) {
    const before = JSON.stringify({active_item, open_decisions, pending_completions}) + '\n';
    writeFileSync(file, before);
    const results = [];
    for (let i = 0; i < 2; i++) await t3Main(['inbox-replay', '--instance', root], {output: v => results.push(v)});
    assert.deepEqual(results[0], results[1]);
    assert.equal(readFileSync(file, 'utf8'), before);
    return results[0];
  }
  for (const ref of ['current', {event_key: 'current', owner_thread_id: 'owner'}]) {
    for (const queue of ['decisions', 'completions']) {
      const item = {...card, suggested_comment: 'old draft', presented_snapshot: snapshot};
      const result = queue === 'decisions' ? await read(ref, [other, item]) : await read(ref, [other], [item]);
      assert.deepEqual(result, {action: 'replay', event_key: 'current', remaining: 2,
        card: {title: 'Publish?', options: snapshot.presented_options, draft: 'exact text', audience: 'Reviewers', numbered_items: snapshot.presented_numbered_items}});
    }
  }
  assert.equal((await read('current', [card])).card.options, card.options);
  const labels = ['1 Send', '2 Cancel'];
  assert.deepEqual((await read('current', [{...card, options: labels}])).card.options, labels);
  assert.equal((await read(null, [other])).action, 'no_active_item');
  for (const args of [
    ...['1 Continue, 0 Stop', '1 Continue，0 暂停', '1 Continue | 0=Stop', '1 继续、0 暂停', '1 Continue / **0** Stop'].map(options => ['current', [{...card, options}]]),
    ['current', [{...card, suggested_comment: 'unverified', presented_snapshot: {presented_options: snapshot.presented_options}}]],
    ['current', [{...card, scope: 'production', presented_snapshot: snapshot}]],
    ['current', [{...card, audience: 'new recipient', presented_snapshot: {presented_options: snapshot.presented_options}}]],
    ['missing', [other]], ['current', [card], [card]], [{...card, owner_thread_id: 'wrong'}, [card]],
    [{...card, revision_ids: ['old']}, [card]], ['current', [{...card, presented_snapshot: {}}]],
    ['current', [{...card, presented_snapshot: {...snapshot, presented_revision_ids: ['old']}}]],
    ['current', [{...card, latest_revision_ids: ['new']}]], ['current', [{...card, options: '1 Go / 0 Stop'}]]
  ]) assert.equal((await read(...args)).action, 'verify_presentation');
});
