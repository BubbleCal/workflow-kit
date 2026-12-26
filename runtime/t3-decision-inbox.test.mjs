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
  const f = fixture(t, {task_prefix:'EX',roles: {critic: 'critic-service'}, model_routing: {simple: {model: 'example'}}});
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

test('Hub replay is enabled by default (even when hub_inbox_clarity is omitted), honors explicit opt-out, and never records an answer or queues a delivery', t => {
  // Default (hub_inbox_clarity omitted) reserves 0 for read-only replay.
  const f = fixture(t);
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

  // Explicit opt-out (enabled: false) still allows legacy 0 option.
  const optedOut = fixture(t, {features: {hub_inbox_clarity: {enabled: false}}});
  const l2 = optedOut.open(), t2 = optedOut.setup(l2);
  assert.doesNotThrow(() => optedOut.decide(l2, t2, {options: [{id: '0'}, {id: '1'}]}));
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

test('inbox-render-batch renders safe collapsible bilingual HTML cards and enforces limits/reserved zero', async t => {
  const {root} = fixture(t);
  const specFile = join(root, 'batch.json');
  const htmlOut = join(root, 'batch.html');
  const payload = {
    total_pending: 11,
    cards: [
      {
        slot: 'A',
        badge: 'P1 · 内部 PR',
        badge_tone: 'warning',
        meta: 'author · repo#123',
        title: 'PR #123：窗口刷新两处问题',
        tldr: '一句话概括核心风险。',
        sections: [{label: '审查发现', bullets: ['[P1] 满窗口无法接纳新分片', '[P1] 历史记录膨胀']}],
        draft: 'Please fix both blockers.',
        links: [
          {label: 'PR #123', url: 'https://github.com/example/repo/pull/123'},
          {label: 'Thread', url: 't3-thread://v2/env/thread-1'},
          {label: 'XSS', url: 'javascript:alert(1)'}
        ],
        options: [
          {num: 1, label: '发 Request changes', recommended: true},
          {num: 2, label: '直接 Approve'},
          {num: 3, label: '暂缓'}
        ]
      },
      {
        slot: 'B',
        title: '转义测试 <script>alert(1)</script>',
        tldr: '摘要 B',
        options: '1 同意 / 2 拒绝'
      },
      {
        slot: 'C',
        title: '卡片 C',
        tldr: '摘要 C',
        options: ['1 已知悉', '2 追问']
      }
    ]
  };
  writeFileSync(specFile, JSON.stringify(payload));
  let meta;
  await t3Main(['inbox-render-batch', '--file', specFile, '--out', htmlOut], {output: v => { meta = v; }});
  assert.equal(meta.ok, true);
  assert.equal(meta.lang, 'zh');
  assert.equal(meta.card_count, 3);
  assert.deepEqual(meta.slots, ['A', 'B', 'C']);
  assert.equal(meta.recommended_height, 620);
  assert.equal(meta.out_path, htmlOut);
  assert.equal('html' in meta, false);

  const html = readFileSync(htmlOut, 'utf8');
  assert.match(html, /本批 3 项 · 总待决 11 项/);
  assert.match(html, /data-expanded="false"/);
  assert.match(html, /data-details="A" hidden/);
  assert.match(html, /https:\/\/github\.com\/example\/repo\/pull\/123/);
  assert.match(html, /t3-thread:\/\/v2\/env\/thread-1/);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // English auto-detection + inline stdout mode.
  const enSpec = join(root, 'en-batch.json');
  writeFileSync(enSpec, JSON.stringify({
    total_pending: 2,
    cards: [{slot: 'A', title: 'Ship release?', tldr: 'All checks passed.', options: ['1 Approve', '2 Hold']}]
  }));
  let enOut;
  await t3Main(['inbox-render-batch', '--file', enSpec], {output: v => { enOut = v; }});
  assert.equal(enOut.lang, 'en');
  assert.match(enOut.html, /Batch 1 · 2 pending/);

  // Reject reserved 0 choice and >5 cards.
  const badZero = join(root, 'bad-zero.json');
  writeFileSync(badZero, JSON.stringify({cards: [{slot: 'A', title: 'X', options: '1 Go / 0 Stop'}]}));
  await assert.rejects(t3Main(['inbox-render-batch', '--file', badZero], {output: () => {}}), /reserved replay/);

  const tooMany = join(root, 'too-many.json');
  writeFileSync(tooMany, JSON.stringify({
    cards: Array.from({length: 6}, (_, i) => ({title: `C${i}`, options: ['1 Yes']}))
  }));
  await assert.rejects(t3Main(['inbox-render-batch', '--file', tooMany], {output: () => {}}), /<= 5/);
});

test('inbox-render-batch embeds bar/line charts, safe base64 images, tables, and visual indicator pills', async t => {
  const {root} = fixture(t);
  const pngPath = join(root, 'bench.png');
  // Valid 1x1 transparent PNG bytes.
  writeFileSync(pngPath, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  ));
  const svgPath = join(root, 'plot.svg');
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

  const specFile = join(root, 'charts-batch.json');
  const htmlOut = join(root, 'charts-batch.html');
  writeFileSync(specFile, JSON.stringify({
    total_pending: 3,
    cards: [
      {
        slot: 'A',
        title: '冷查询延迟对比',
        tldr: 'S3 Express p50 下降 69%。',
        charts: [
          {
            type: 'bar',
            title: '延迟对比 (ms)',
            unit: 'ms',
            categories: ['p50', 'p99'],
            series: [
              {name: '改前', values: [142, 310]},
              {name: '改后', values: [44, 96]}
            ],
            deltas: ['-69% (3.2x)', '-69% (3.2x)']
          },
          {type: 'image', path: pngPath, caption: '实测 PNG 图'},
          {type: 'image', path: svgPath, caption: 'SVG 图必须以 img data URI 隔离'}
        ],
        options: [{num: 1, label: '合入', recommended: true}, {num: 2, label: '暂缓'}]
      },
      {
        slot: 'B',
        title: '并发内存趋势',
        tldr: '16 并发下内存下降 71%。',
        sections: [{
          label: '内存曲线',
          chart: {
            type: 'line',
            title: '峰值 RSS (GiB)',
            unit: 'GiB',
            x_labels: ['c=1', 'c=4', 'c=8', 'c=16'],
            series: [
              {name: '改前', values: [4.2, 11.8, 22.4, 38.9]},
              {name: '改后', values: [3.9, 6.1, 8.4, 11.2]}
            ]
          }
        }],
        options: ['1 启用默认预算', '2 继续观察']
      },
      {
        slot: 'C',
        title: '仅含对比表的卡片',
        tldr: '吞吐与延迟表。',
        tables: [{
          title: '核心指标',
          headers: ['指标', '改前', '改后', '变化'],
          rows: [['QPS', '120', '340', '+183% (2.83x)']]
        }],
        options: ['1 确认']
      }
    ]
  }));

  await t3Main(['inbox-render-batch', '--file', specFile, '--out', htmlOut], {output: () => {}});
  const html = readFileSync(htmlOut, 'utf8');
  // Collapsed indicator pills for chart vs table-only cards.
  assert.match(html, /class="visual-chip">含图表<\/span>/);
  assert.match(html, /class="visual-chip">含对比表<\/span>/);
  // Grouped bar chart, SVG line chart, base64 PNG, sandboxed SVG <img>, and scrollable table.
  assert.match(html, /bar-groups/);
  assert.match(html, /-69% \(3\.2x\)/);
  assert.match(html, /class="line-svg"/);
  assert.match(html, /<polyline /);
  assert.match(html, /src="data:image\/png;base64,iVBORw0KGgo/);
  assert.match(html, /src="data:image\/svg\+xml;base64,/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /class="table-wrap"><table class="data-table">/);
  assert.match(html, /\+183% \(2\.83x\)/);

  // Reject relative path, missing file, bad extension, and unsupported chart type.
  for (const badChart of [
    {type: 'image', path: 'relative.png'},
    {type: 'image', path: join(root, 'missing.png')},
    {type: 'image', path: specFile},
    {type: 'image', url: 'javascript:alert(1)'},
    {type: 'pie', items: []}
  ]) {
    const badFile = join(root, 'bad-chart.json');
    writeFileSync(badFile, JSON.stringify({cards: [{slot: 'A', title: 'X', charts: [badChart], options: ['1 Go']}]}));
    await assert.rejects(t3Main(['inbox-render-batch', '--file', badFile], {output: () => {}}));
  }
});

test('inbox-parse-batch-reply resolves full/partial/noted replies and fails closed on ambiguity or reserved zero', async t => {
  const {root} = fixture(t, {features: {hub_inbox_clarity: {enabled: true}, hub_inbox_batch_cards: {enabled: true, batch_size: 3}}});
  const inboxFile = join(root, 'decision-inbox.json');
  const active_batch = [
    {slot: 'A', event_key: 'ev-a', options: ['1 Request changes', '2 Approve', '3 Hold']},
    {slot: 'B', event_key: 'ev-b', options: '1 Approve / 2 Hold'},
    {slot: 'C', event_key: 'ev-c', options: [{num: 1, label: 'Ack'}, {num: 2, label: 'Draft'}]}
  ];
  writeFileSync(inboxFile, JSON.stringify({active_item: 'ev-a', active_batch, open_decisions: [], pending_completions: []}));

  const parse = async reply => {
    const prev = process.exitCode;
    process.exitCode = 0;
    let out;
    try {
      await t3Main(['inbox-parse-batch-reply', '--instance', root, '--reply', reply], {output: v => { out = v; }});
      return {out, code: process.exitCode};
    } finally {
      process.exitCode = prev;
    }
  };

  assert.deepEqual((await parse('0')).out, {action: 'replay'});
  assert.deepEqual((await parse('a1, B2 c1')).out, {
    action: 'resolve',
    decisions: [
      {slot: 'A', event_key: 'ev-a', option_num: '1', note: null},
      {slot: 'B', event_key: 'ev-b', option_num: '2', note: null},
      {slot: 'C', event_key: 'ev-c', option_num: '1', note: null}
    ],
    remaining_slots: []
  });

  // Partial reply with a note on a chosen slot AND a follow-up note on an unselected slot.
  assert.deepEqual((await parse('A1 C2 | A备注: 只发第一条 ; B note: ask author why')).out, {
    action: 'resolve',
    decisions: [
      {slot: 'A', event_key: 'ev-a', option_num: '1', note: '只发第一条'},
      {slot: 'C', event_key: 'ev-c', option_num: '2', note: null}
    ],
    followups: [{slot: 'B', event_key: 'ev-b', note: 'ask author why'}],
    remaining_slots: ['B']
  });

  // Ambiguous bare number when multiple batch cards are active.
  assert.equal((await parse('1')).out.action, 'clarify');
  // Freeform prose does not falsely resolve.
  assert.equal((await parse('帮我查一下今天的日志')).out.action, 'non_batch_message');
  assert.equal((await parse('A1 但是先别发')).out.action, 'non_batch_message');

  // Fail-closed invalid inputs set exitCode 2.
  for (const bad of ['00', '0+1', 'A0', 'A1 B0', 'A9', 'D1', 'A1 A2', 'A1 | D备注: nope']) {
    const res = await parse(bad);
    assert.equal(res.out.action, 'invalid', `expected invalid for ${bad}`);
    assert.equal(res.code, 2, `expected exit code 2 for ${bad}`);
  }

  // Single-card batch unambiguously accepts bare "2".
  writeFileSync(inboxFile, JSON.stringify({active_item: 'ev-a', active_batch: [active_batch[0]], open_decisions: [], pending_completions: []}));
  assert.deepEqual((await parse('2')).out, {
    action: 'resolve',
    decisions: [{slot: 'A', event_key: 'ev-a', option_num: '2', note: null}],
    remaining_slots: []
  });
});

test('inbox-replay supports read-only active_batch replay and fails closed on any stale or mismatched slot', async t => {
  const {root} = fixture(t);
  const file = join(root, 'decision-inbox.json');
  const cardA = {
    event_key: 'ev-a', owner_thread_id: 'owner-a', title: 'Card A', head_sha: 'sha-a',
    draft: 'draft A', options: '1 Send / 2 Approve',
    presented_snapshot: {presented_options: ['1 Send', '2 Approve'], presented_draft: 'draft A', presented_head_sha: 'sha-a'}
  };
  const cardB = {
    event_key: 'ev-b', owner_thread_id: 'owner-b', title: 'Card B', head_sha: 'sha-b',
    options: ['1 Ack', '2 Hold'],
    presented_snapshot: {presented_options: ['1 Ack', '2 Hold'], presented_head_sha: 'sha-b'}
  };
  const active_batch = [{slot: 'A', event_key: 'ev-a'}, {slot: 'B', event_key: 'ev-b'}];

  const runReplay = async inbox => {
    const raw = JSON.stringify(inbox) + '\n';
    writeFileSync(file, raw);
    let out;
    await t3Main(['inbox-replay', '--instance', root], {output: v => { out = v; }});
    assert.equal(readFileSync(file, 'utf8'), raw);
    return out;
  };

  const ok = await runReplay({active_item: 'ev-a', active_batch, open_decisions: [cardA, cardB], pending_completions: []});
  assert.equal(ok.action, 'replay_batch');
  assert.equal(ok.event_key, 'ev-a');
  assert.equal(ok.remaining, 2);
  assert.deepEqual(ok.batch.map(b => [b.slot, b.event_key, b.card.title]), [['A', 'ev-a', 'Card A'], ['B', 'ev-b', 'Card B']]);

  // Fail closed when active_item mismatches slot A, slot B is stale, duplicate slot/event, or active_batch exists with null active_item.
  for (const broken of [
    {active_item: 'ev-b', active_batch, open_decisions: [cardA, cardB], pending_completions: []},
    {active_item: null, active_batch, open_decisions: [cardA, cardB], pending_completions: []},
    {active_item: 'ev-a', active_batch, open_decisions: [cardA, {...cardB, head_sha: 'sha-b-new'}], pending_completions: []},
    {active_item: 'ev-a', active_batch: [{slot: 'A', event_key: 'ev-a'}, {slot: 'A', event_key: 'ev-b'}], open_decisions: [cardA, cardB], pending_completions: []},
    {active_item: 'ev-a', active_batch: [{slot: 'A', event_key: 'ev-a'}, {slot: 'B', event_key: 'ev-a'}], open_decisions: [cardA, cardB], pending_completions: []}
  ]) {
    assert.equal((await runReplay(broken)).action, 'verify_presentation');
  }
});

test('inbox-replay --render-out re-renders frozen batch or single HTML cards read-only with charts/tables intact', async t => {
  const {root} = fixture(t);
  const file = join(root, 'decision-inbox.json');
  const htmlOut = join(root, 'replay-cards.html');
  const cardA = {
    event_key: 'ev-a', owner_thread_id: 'owner-a', title: 'Raw English title', head_sha: 'sha-a',
    draft: 'Exact draft A', options: '1 Send / 2 Approve',
    presented_snapshot: {
      presented_title: '卡片 A：冷查询加速',
      presented_tldr: 'p50 延迟降 69%。',
      presented_options: [{num: 1, label: '发评论', recommended: true}, {num: 2, label: '直接 Approve'}],
      presented_draft: 'Exact draft A',
      presented_head_sha: 'sha-a',
      presented_charts: [{type: 'bar', title: '延迟对比', unit: 'ms', items: [{label: '改前', value: 140}, {label: '改后', value: 44, note: '-69%'}]}],
      presented_sections: [{title: '亮点摘要', body: '兼容 title/body 段落格式'}]
    }
  };
  const cardB = {
    event_key: 'ev-b', owner_thread_id: 'owner-b', title: '卡片 B', summary: '简要说明 B',
    options: ['1 确认', '2 暂缓'],
    tables: [{headers: ['指标', '数值'], rows: [['RSS', '9.6 GiB']]}]
  };
  const inbox = {
    active_item: 'ev-a',
    active_batch: [{slot: 'A', event_key: 'ev-a'}, {slot: 'B', event_key: 'ev-b'}],
    open_decisions: [cardA, cardB],
    pending_completions: []
  };
  const before = JSON.stringify(inbox) + '\n';
  writeFileSync(file, before);

  let out;
  await t3Main(['inbox-replay', '--instance', root, '--render-out', htmlOut], {output: v => { out = v; }});
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(out.action, 'replay_batch');
  assert.equal(out.rendered.ok, true);
  assert.deepEqual(out.rendered.slots, ['A', 'B']);
  assert.equal(out.rendered.out_path, htmlOut);
  const html = readFileSync(htmlOut, 'utf8');
  assert.match(html, /卡片 A：冷查询加速/);
  assert.match(html, /Exact draft A/);
  assert.match(html, /亮点摘要/);
  assert.match(html, /兼容 title\/body 段落格式/);
  assert.match(html, /class="visual-chip">含图表<\/span>/);
  assert.match(html, /class="visual-chip">含对比表<\/span>/);

  // Single-card active_item also re-renders cleanly as an interactive HTML card.
  const singleOut = join(root, 'single-replay.html');
  writeFileSync(file, JSON.stringify({active_item: 'ev-b', open_decisions: [cardB], pending_completions: []}));
  let singleRes;
  await t3Main(['inbox-replay', '--instance', root, '--render-out', singleOut], {output: v => { singleRes = v; }});
  assert.equal(singleRes.action, 'replay');
  assert.equal(singleRes.rendered.card_count, 1);
  assert.match(readFileSync(singleOut, 'utf8'), /卡片 B/);

  // no_active_item and verify_presentation never write an HTML file.
  const unusedOut = join(root, 'should-not-exist.html');
  writeFileSync(file, JSON.stringify({active_item: null, open_decisions: [cardB], pending_completions: []}));
  let emptyRes;
  await t3Main(['inbox-replay', '--instance', root, '--render-out', unusedOut], {output: v => { emptyRes = v; }});
  assert.equal(emptyRes.action, 'no_active_item');
  assert.equal(emptyRes.rendered, null);
  assert.equal(readdirSync(root).includes('should-not-exist.html'), false);
});

test('inbox-top-up-plan tops up partial batches preserving slot letters, queues silently when full, and honors auto_top_up opt-out', async t => {
  const {root} = fixture(t, {features: {hub_inbox_clarity: {enabled: true}, hub_inbox_batch_cards: {enabled: true, batch_size: 3}}});
  const inboxFile = join(root, 'decision-inbox.json');
  const wfFile = join(root, 't3-workflow.json');

  const runPlan = async (inbox, extraArgs = []) => {
    writeFileSync(inboxFile, JSON.stringify(inbox));
    let out;
    await t3Main(['inbox-top-up-plan', '--instance', root, ...extraArgs], {output: v => { out = v; }});
    return out;
  };

  const c1 = {event_key: 'ev-1', owner_thread_id: 'owner-1', title: 'Card 1', options: ['1 Go']};
  const c2 = {event_key: 'ev-2', owner_thread_id: 'owner-2', title: 'Card 2', options: ['1 Go']};
  const c3 = {event_key: 'ev-3', owner_thread_id: 'owner-3', title: 'Card 3', options: ['1 Go']};
  const c4 = {event_key: 'ev-4', owner_thread_id: 'owner-4', title: 'Card 4', options: ['1 Go']};

  // 1) Empty queue -> no_change (no silence_contract)
  const empty = await runPlan({active_item: null, active_batch: [], open_decisions: [], pending_completions: []});
  assert.equal(empty.action, 'no_change');
  assert.equal(empty.reason, 'queue_empty');
  assert.equal('silence_contract' in empty, false);

  // 2) Empty active_batch with 2 pending items -> top_up_and_rerender A, B (no silence_contract)
  const init2 = await runPlan({active_item: null, active_batch: [], open_decisions: [c1], pending_completions: [c2]});
  assert.equal(init2.action, 'top_up_and_rerender');
  assert.equal(init2.reason, 'empty_batch_initial_render');
  assert.deepEqual(init2.added_slots.map(s => [s.slot, s.event_key]), [['A', 'ev-1'], ['B', 'ev-2']]);
  assert.equal(init2.next_count, 2);
  assert.equal('silence_contract' in init2, false);

  // 3) Partial active_batch (1 card: A) + 2 newly arrived items -> preserves A verbatim and appends B, C
  const topUp1to3 = await runPlan({
    active_item: 'ev-1',
    active_batch: [{slot: 'A', event_key: 'ev-1'}],
    open_decisions: [c1, c2, c3, c4],
    pending_completions: []
  });
  assert.equal(topUp1to3.action, 'top_up_and_rerender');
  assert.equal(topUp1to3.reason, 'partial_batch_topped_up');
  assert.equal(topUp1to3.auto_top_up, true);
  assert.deepEqual(topUp1to3.preserved_slots.map(s => [s.slot, s.event_key]), [['A', 'ev-1']]);
  assert.deepEqual(topUp1to3.added_slots.map(s => [s.slot, s.event_key]), [['B', 'ev-2'], ['C', 'ev-3']]);
  assert.deepEqual(topUp1to3.next_batch_slots.map(s => [s.slot, s.event_key]), [['A', 'ev-1'], ['B', 'ev-2'], ['C', 'ev-3']]);
  assert.equal(topUp1to3.total_pending, 4);
  assert.equal('silence_contract' in topUp1to3, false);

  // 4) Partial active_batch with slot B already preserved (e.g. after A resolved) -> preserves B and fills A, C without moving B
  const topUpKeepB = await runPlan({
    active_item: 'ev-2',
    active_batch: [{slot: 'B', event_key: 'ev-2'}],
    open_decisions: [c2, c3],
    pending_completions: []
  });
  assert.equal(topUpKeepB.action, 'top_up_and_rerender');
  assert.deepEqual(topUpKeepB.preserved_slots.map(s => [s.slot, s.event_key]), [['B', 'ev-2']]);
  assert.deepEqual(topUpKeepB.added_slots.map(s => [s.slot, s.event_key]), [['A', 'ev-3']]);

  // 5) Full active_batch (3 cards A/B/C) + 4th pending item -> queue_silently with silence_contract
  const expectedSilenceContract = {
    chat_output: 'silent',
    allowed_final_text: '\u200b',
    forbid_pre_tool_commentary: true,
    forbid_mid_turn_commentary: true,
    forbid_queue_ack: true,
    forbid_visible_html_render: true,
    preserve_frozen_slots: true,
    preserve_internal_receipts: true,
    interruption_exceptions: [
      'p0_urgent_alert',
      'p1_non_decision_material_alert',
      'imminent_meeting_prep_within_2h',
      'user_requested_adhoc_completion',
      'cc_hub_check_result',
      'web_batch_visible_reply_or_correction',
      'scheduled_digest_delivery',
      'human_initiated_or_steered',
      'human_request_continuation'
    ]
  };
  const full = await runPlan({
    active_item: 'ev-1',
    active_batch: [{slot: 'A', event_key: 'ev-1'}, {slot: 'B', event_key: 'ev-2'}, {slot: 'C', event_key: 'ev-3'}],
    open_decisions: [c1, c2, c3, c4],
    pending_completions: []
  });
  assert.equal(full.action, 'queue_silently');
  assert.equal(full.reason, 'batch_full');
  assert.deepEqual(full.added_slots, []);
  assert.deepEqual(full.silence_contract, expectedSilenceContract);

  // 5b) With web_command_center enabled, queue_silently preserves both silence_contract and web_card_check
  const cfgWeb = JSON.parse(readFileSync(wfFile, 'utf8'));
  cfgWeb.authority = {...(cfgWeb.authority || {}), web_command_center: {enabled: true}};
  writeFileSync(wfFile, JSON.stringify(cfgWeb));
  const fullWithWeb = await runPlan({
    active_item: 'ev-1',
    active_batch: [{slot: 'A', event_key: 'ev-1'}, {slot: 'B', event_key: 'ev-2'}, {slot: 'C', event_key: 'ev-3'}],
    open_decisions: [c1, c2, c3, c4],
    pending_completions: []
  });
  assert.equal(fullWithWeb.action, 'queue_silently');
  assert.equal(fullWithWeb.reason, 'batch_full');
  assert.deepEqual(fullWithWeb.silence_contract, expectedSilenceContract);
  assert.ok(fullWithWeb.web_card_check && typeof fullWithWeb.web_card_check.ok === 'boolean');
  delete cfgWeb.authority.web_command_center;
  writeFileSync(wfFile, JSON.stringify(cfgWeb));

  // 6) Legacy active_item (no active_batch) + new arrival -> preserves active_item as slot A and appends B
  const legacy = await runPlan({active_item: 'ev-1', open_decisions: [c1, c2], pending_completions: []});
  assert.equal(legacy.action, 'top_up_and_rerender');
  assert.deepEqual(legacy.preserved_slots.map(s => [s.slot, s.event_key]), [['A', 'ev-1']]);
  assert.deepEqual(legacy.added_slots.map(s => [s.slot, s.event_key]), [['B', 'ev-2']]);

  // 7) Explicit auto_top_up: false queues silently while partial batch is active and emits silence_contract
  const cfg = JSON.parse(readFileSync(wfFile, 'utf8'));
  cfg.features.hub_inbox_batch_cards = {enabled: true, batch_size: 3, auto_top_up: false};
  writeFileSync(wfFile, JSON.stringify(cfg));
  const optedOut = await runPlan({
    active_item: 'ev-1',
    active_batch: [{slot: 'A', event_key: 'ev-1'}],
    open_decisions: [c1, c2],
    pending_completions: []
  });
  assert.equal(optedOut.action, 'queue_silently');
  assert.equal(optedOut.reason, 'auto_top_up_disabled');
  assert.deepEqual(optedOut.silence_contract, expectedSilenceContract);

  // 8) Disabled hub_inbox_batch_cards returns disabled (no silence_contract)
  cfg.features.hub_inbox_batch_cards = {enabled: false};
  writeFileSync(wfFile, JSON.stringify(cfg));
  const disabled = await runPlan({active_item: null, open_decisions: [c1], pending_completions: []});
  assert.equal(disabled.action, 'disabled');
  assert.equal('silence_contract' in disabled, false);
});
