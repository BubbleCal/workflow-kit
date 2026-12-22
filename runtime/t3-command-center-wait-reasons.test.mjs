import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CommandCenterStore} from '../command-center/store.mjs';
import {syncLocalProject} from '../command-center/sync.mjs';
import {classifyWaitingThread, computeWaitingSummary, executeWaitingAction, extractThreadReadExcerpt,
  syncProjectWaitingThreads} from '../command-center/waiting-monitor.mjs';
import {nudgeSkipReason} from '../command-center/public/dashboard.js';

const nowMs = Date.parse('2026-01-01T12:00:00Z');
const now = () => nowMs;
const project = {id: 'p', project_id: 'proj', name: 'Example', hub_thread_id: 'hub'};
const base = {threadId: 'owner', projectId: 'proj', title: 'Index update', status: 'waiting',
  updatedAt: '2026-01-01T06:00:00Z', pullRequests: [], pendingBackgroundTasks: []};
const watched = {...base, pullRequests: [{repository: 'example/repo', number: 42, state: 'open', watching: true}]};
const assistant = text => ({type: 'assistant_message', text});
const user = text => ({type: 'user_message', text});
const pin = [assistant('主线仍使用旧 pin，下一轮验收等待发布团队提供统一升级。保持 Draft。')];
const design = [assistant('升级方案已完成，工作中心已确认收件。保持 Draft 和监听，未修改代码。')];
const hold = [user('context '.repeat(40) + 'HOLD_AUTHORIZED: true'), assistant('结果已记录。')];

function classify(thread, items, options = {}) {
  const excerpt = extractThreadReadExcerpt({thread, items});
  return classifyWaitingThread(thread, {project, excerpt, schedulesAvailable: true, readVerified: true, nowMs, ...options});
}

test('a pin dependency, deliberate design watch and long user hold are not stalled drafts', () => {
  const a = classify(watched, pin);
  const b = classify(watched, design);
  const linked = classify(watched, [assistant('**[升级与回退方案](/local/projects/example/reports/upgrade-plan/decision.md) 已完成。** 工作中心已确认收件。保持 Draft 和监听，未修改代码。')]);
  assert.equal(linked.category, 'waiting_external');
  const c = classify({...base, status: 'completed'}, hold);
  assert.equal(a.category, 'waiting_prerequisite');
  assert.match(a.waiting_for, /pin/);
  assert.equal(b.category, 'waiting_external');
  assert.match(b.waiting_for, /设计.*监听/);
  assert.equal(c.category, 'paused_hold');
  assert.equal(computeWaitingSummary([a,b,c]).stuck_count, 0);
  for (const item of [a,b,c]) assert.ok(item.nudge_blocked_reason);
  assert.equal(classify(base, [user('**HOLD_AUTHORIZED**: true'), assistant('Pending')]).category, 'paused_hold');
  const twoUsers = [hold[0], user('Any update?'), assistant('Pending.')];
  assert.equal(classify(base, twoUsers).category, 'paused_hold');
  assert.doesNotMatch(JSON.stringify(extractThreadReadExcerpt({thread: base, items: hold})), /HOLD_AUTHORIZED/);
});

test('a watch alone does not hide a six-hour draft without a next step', () => {
  for (const text of ['保持 Draft。', '升级方案尚未完成，保持 Draft 和监听，未修改代码。', 'pin 已更新，保持 Draft。']) {
    const item = classify(watched, [assistant(text)]);
    assert.equal(item.category, 'stuck_dead_wait');
    assert.match(nudgeSkipReason(item, {synced_at: 1}, false), /PR/);
    assert.ok(!item.nudge_blocked_reason);
    assert.match(item.waiting_for, /Draft/);
  }
  const noWatch = classify(base, [assistant('保持 Draft。')]);
  assert.equal(noWatch.category, 'stuck_dead_wait');
  assert.equal(nudgeSkipReason(noWatch, {synced_at: 1}, false), '');
  assert.equal(classify(watched, [assistant('保持 Draft。')], {nowMs: nowMs-1}).category, 'waiting_external');
  assert.equal(classify(watched, [assistant('保持 Draft。')], {readVerified: false}).evidence_incomplete, true);
});

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-wait-reasons-'));
  const store = new CommandCenterStore(join(dir, 'state.sqlite'), {now});
  t.after(() => { store.close(); rmSync(dir, {recursive: true, force: true}); });
  const inbox = {schema_version: 2, open_decisions: [], pending_completions: []};
  writeFileSync(join(dir, 'decision-inbox.json'), JSON.stringify(inbox));
  const runSsh = async () => ({stdout: JSON.stringify({p: {ok: true, inbox, inbox_present: true}})});
  store.saveProjectSnapshot(project.id, syncLocalProject({...project, instance_dir: dir}));
  return {store, local: {...project, instance_dir: dir}, runSsh};
}

test('single and bulk nudge respect the full live hold on both transports', async t => {
  const {store, local, runSsh} = setup(t);
  let sends = 0;
  let items = [assistant('Pending')];
  const mock = {
    isConfigured: () => true, createClient: () => ({}),
    listThreads: async () => ({threads: [base]}), listScheduledTasks: async () => ({tasks: []}),
    readThread: async () => ({thread: base, items}),
    sendThreadMessage: async () => { sends++; }
  };
  await syncProjectWaitingThreads(local, store, mock, {now});
  items = hold;
  for (const host of ['local', 'ssh']) for (const bulk of [true, false]) {
    const res = await executeWaitingAction({...local, host, ssh_host: 'fixture'}, store, mock, {
      threadId: base.threadId, action: 'nudge', expectedStuckAt: bulk ? base.updatedAt : null, runSsh, now
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'nudge_on_hold');
  }
  assert.equal(sends, 0);
  const failed = classify({...base, status: 'failed'}, hold);
  assert.ok(failed.nudge_blocked_reason);
  assert.match(nudgeSkipReason(failed, {synced_at: 1}, false), /暂停/);
});

test('old clipped evidence is re-read once, even without an updatedAt change', async t => {
  const {store, local} = setup(t);
  let reads = 0;
  const mock = {
    isConfigured: () => true, createClient: () => ({}),
    listThreads: async () => ({threads: [base]}), listScheduledTasks: async () => ({tasks: []}),
    readThread: async () => { reads++; return {thread: base, items: hold}; }
  };
  await syncProjectWaitingThreads(local, store, mock, {now});
  store.db.prepare('UPDATE thread_read_cache SET excerpt_json = ?').run(JSON.stringify({last_message_full: 'Pending'}));
  await syncProjectWaitingThreads(local, store, mock, {now, readBudgetPerProject: 0});
  assert.equal(store.getWaitingSnapshot('p').summary.stuck_count, 0);
  await syncProjectWaitingThreads(local, store, mock, {now});
  await syncProjectWaitingThreads(local, store, mock, {now});
  assert.equal(store.getWaitingSnapshot('p').payload.items[0].category, 'paused_hold');
  assert.equal(reads, 2);
});

test('scan honors current watch data even when the message cache key has not changed', async t => {
  const {store, local} = setup(t);
  let listed = base;
  const mock = {
    isConfigured: () => true, createClient: () => ({}),
    listThreads: async () => ({threads: [listed]}), listScheduledTasks: async () => ({tasks: []}),
    readThread: async () => ({thread: base, items: [assistant('保持 Draft。')]})
  };
  const scan = async () => {
    await syncProjectWaitingThreads(local, store, mock, {now});
    return store.getWaitingSnapshot('p').payload.items[0];
  };
  assert.equal((await scan()).batch_nudge_blocked_reason, null);
  listed = watched;
  const item = await scan();
  assert.equal(item.category, 'stuck_dead_wait');
  assert.equal(item.batch_nudge_blocked_reason, 'nudge_pr_watch');
  listed = {...base, pendingBackgroundTasks: [{kind: 'command', status: 'running'}]};
  assert.equal((await scan()).category, 'healthy_async');
});

test('Markdown formatting does not mask upstream dependencies or abandoned Drafts', () => {
  for (const prefix of ['', 'context '.repeat(40)]) {
    const ack = assistant('Acknowledged.');
    const dependency = classify(base, [user(prefix + 'Blocked on **upstream**.'), ack]);
    assert.equal(dependency.category, 'waiting_prerequisite');
    const draft = classify(watched, [user(prefix + '保持 **Draft**。'), ack]);
    assert.equal(draft.category, 'stuck_dead_wait');
    assert.equal(draft.batch_nudge_blocked_reason, 'nudge_pr_watch');
    const external = classify({...base, status: 'idle', updatedAt: '2026-01-01T11:30:00Z'},
      [user(prefix + 'Waiting for **review**'), ack]);
    assert.equal(external.category, 'waiting_external');
  }
});

test('SSH investigation uses only the freshly bound Hub and never relays owner content', async t => {
  const {store, local} = setup(t);
  const remote={...local,host:'ssh',ssh_host:'fixture',remote_environment_id:'remote'};
  const calls=[];
  let rebind=false, reads=0;
  const runSsh=async()=>({stdout:JSON.stringify({p:{ok:true,
    inbox:{schema_version:2,open_decisions:[],pending_completions:[]},inbox_present:true,
    workflow_config_present:true,workflow_config:{project_id:'proj',
      roles:{main:'hub',decision_report_inbox:rebind && ++reads===2?'wrong':'hub'}}}})});
  const transport={isConfigured:()=>true,createClient:()=>({}),
    readThread:async(p,tid)=>({thread:{...base,threadId:tid},items:[assistant('Private status detail')]}),
    sendThreadMessage:async(p,args)=>{calls.push([p.remote_environment_id,args]);return {threadId:'hub',messageId:'msg'}}};
  const run=tid=>executeWaitingAction(remote,store,transport,{threadId:tid,action:'nudge',runSsh,now});
  assert.equal((await run('owner')).status,200);
  assert.equal(calls[0][0],'remote');
  assert.equal(calls[0][1].threadId,'hub');
  assert.match(calls[0][1].message,/"thread_id":"owner"/);
  assert.doesNotMatch(calls[0][1].message,/Private status detail/);
  rebind=true;
  assert.equal((await run('other')).body.error,'nudge_hub_unavailable');
  assert.equal(calls.length,1);
});
