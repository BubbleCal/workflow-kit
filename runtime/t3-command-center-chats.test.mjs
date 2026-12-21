import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChatProgress} from '../command-center/chat-progress.mjs';
import {createCommandCenterServer} from '../command-center/server.mjs';
import {CommandCenterStore} from '../command-center/store.mjs';
import {syncAllProjects} from '../command-center/sync.mjs';
import {CommandCenterTransport} from '../command-center/transport.mjs';

const chat = {threadId: 'chat', projectId: 'native', group: {id: 'discussion', name: 'Example Chats'},
  pinned: false, status: 'completed', title: 'Search rollout', updatedAt: '2026-12-21T00:00:00Z'};
const msg = (position, value, extra = {}) => ({
  position, sourceThreadId: 'chat', visibility: 'local', status: 'completed',
  type: 'assistant_message', text: value, runId: 'progress-run', updatedAt: chat.updatedAt, ...extra
});

async function fixture(t, remote = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-chat-test-'));
  const db = join(dir, 'test.sqlite');
  const store = new CommandCenterStore(db);
  t.after(() => {store.close(); rmSync(dir, {recursive: true, force: true});});
  const put = (file, obj) => writeFileSync(join(dir, file + '.json'), JSON.stringify(obj));
  put('decision-inbox', {open_decisions: [], pending_completions: []});
  put('t3-workflow', {features: {side_chat_group: {id: 'discussion'}}, roles: {monitor: {thread_id: 'service'}}});
  put('dashboard-config', {exclude_ids: ['PRIVATE-1']});
  const project = {id: 'local', name: 'Example', project_id: 'native', hub_thread_id: 'hub',
    side_chat_thread_id: 'general', instance_dir: dir, environment_id: 'here',
    ...(remote ? {host: 'ssh', ssh_host: 'mock', remote_environment_id: 'elsewhere'} : {})};
  // Execute the actual remote allowlist reader locally with synthetic inputs.
  const runSsh = async (args, input) => {
    const source = Buffer.from(args.at(-1).split("'")[1], 'base64').toString();
    return {stdout: execFileSync('python3', ['-c', source], {input, encoding: 'utf8'})};
  };
  const sync = () => syncAllProjects([project], store, {runSsh});
  await sync();
  const calls = [], sent = [];
  const data = {thread: {...chat}, items: [msg(1, 'Last report')], runs: []};
  const transport = new CommandCenterTransport({
    t3McpConfig: {url: 'https://example.invalid', token: 'fixture'},
    clientFactory: ({allow_writes}) => ({
      async call(name, args) {
        calls.push({name, args});
        assert.equal(args.environmentId, project.remote_environment_id);
        if (name === 't3_thread_list') {
          if (data.offline) throw Error('offline');
          if (args.cursor === undefined) return {
            threads: [
              {...chat, threadId: 'other', group: {name: 'Example Chats', id: 'wrong'}},
              {...chat, threadId: 'hub'}, {...chat, threadId: 'service'},
              {...chat, threadId: 'done', settled: true}, {...chat, threadId: 'arch', archived: true},
              {...chat, threadId: 'fork', parentThreadId: 'owner', relationshipToParent: 'subagent'},
              {...chat, threadId: 'wrong-project', projectId: 'other'},
              {...chat, threadId: 'hidden', title: 'PRIVATE-1'}
            ], nextCursor: 1};
          assert.equal(args.cursor, 1);
          return {threads: [{...data.thread}, {...chat, threadId: 'general', title: 'General chat'}], nextCursor: null};
        }
        if (name === 't3_thread_read') {
          assert.ok(['chat','general'].includes(args.threadId));
          if (args.threadId === 'general') return {thread: {...chat, threadId: 'general', title: 'General chat'}, items: []};
          return {thread: {...data.thread}, items: data.items.filter(it => it.position > (args.afterPosition ?? -1)),
            recentRuns: data.runs, hasMore: false};
        }
        assert.equal(name, 't3_thread_send');
        assert.ok(allow_writes);
        assert.equal(args.threadId, 'chat');
        assert.equal(args.mode, 'queue');
        sent.push(args);
        if (data.uncertain) throw Error('timeout');
        return {messageId: 'q1', delivery: 'queued'};
      }
    })
  });
  const opts = {projects: [project], store, transport, runSsh};
  const progress = new ChatProgress(opts);
  return {opts, data, progress, project, store, sent, put, sync, calls};
}

test('paginated exact group discovery, policy changes and stale clicks on both hosts', async t => {
  for (const remote of [false, true]) {
    const {progress, data, project, sent, put, sync} = await fixture(t, remote);
    await progress.refresh();
    const {chats} = progress.view();
    assert.deepEqual(chats.map(c => c.thread_id).sort(), ['chat','general']);
    const shown = chats.find(c => c.thread_id === 'chat');
    assert.equal(shown.preview, 'Last report');
    assert.match(shown.link, remote ? /elsewhere/ : /here/);
    assert.equal((await progress.ask(project, {...shown, thread_id: 'hub'})).error, 'refresh_required');
    data.thread.group = {name: 'Other', id: 'moved'};
    assert.equal((await progress.ask(project, shown)).error, 'refresh_required');
    data.thread.group = chat.group;
    await progress.refresh();
    const row = progress.view().chats.find(c => c.thread_id === 'chat');
    put('dashboard-config', {exclude_ids: ['Search']});
    assert.equal((await progress.ask(project, row)).error, 'refresh_required');
    assert.equal(sent.length, 0);
    await sync();
    await progress.refresh();
    assert.deepEqual(progress.view().chats.map(c => c.thread_id), ['general']);
    data.offline = true;
    await progress.refresh();
    assert.deepEqual(progress.view().chats, []);
  }
});

test('click is scoped, authenticated and idempotent; a busy chat yields one independent answer card', async t => {
  const {opts, data, store, sent, sync, put} = await fixture(t);
  data.thread.status = 'running';
  const srv = createCommandCenterServer({...opts, host: '127.0.0.1', port: 0});
  const base = 'http://127.0.0.1:' + (await srv.start()).port;
  t.after(() => srv.stop());
  const password = 'sample-progress-password';
  store.setPassword(password);
  const login = await fetch(base + '/api/auth/login', {method: 'POST', headers: {Origin: base,'Content-Type': 'application/json'}, body: JSON.stringify({password})});
  const headers = {Cookie: login.headers.get('set-cookie').split(';')[0], Origin: base,
    'X-CC-CSRF': (await login.json()).csrf_token, 'Content-Type':'application/json'};
  const overview = async (suffix = '') => (await fetch(base + '/api/overview' + suffix, {headers})).json();
  const post = (body, path = '/api/chat-progress', auth = headers) =>
    fetch(base + path, {method: 'POST', headers: auth, body: JSON.stringify(body)});
  await srv.refreshChats();
  const row = (await overview()).progress.chats.find(c => c.thread_id === 'chat');
  const request = {project_id: 'local', thread_id: 'chat', token: row.token, message: 'ignored input'};
  assert.equal((await post(request, undefined, {...headers, 'X-CC-CSRF': 'wrong'})).status, 403);
  const results = await Promise.all([post(request), post(request)]);
  assert.deepEqual(results.map(r => r.status).sort(), [202,409]);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].message, /ignored input/);
  const tag = sent[0].message.split('\n').at(-1);
  data.items.push(msg(2, 'Another run finished', {runId:'earlier'}));
  await srv.refreshChats();
  assert.equal((await overview()).progress.answers.length, 0);
  data.items.push(msg(3, sent[0].message, {type:'user_message', messageId:'q1'}),
    msg(4,'Checking source'), msg(5,'Not from this chat ' + tag, {sourceThreadId:'other'}));
  data.runs = [{runId:'progress-run',status:'running'}];
  await srv.refreshChats();
  assert.equal((await overview()).progress.answers.length, 0);
  data.items.push(msg(6,'Completed testing.\nWaiting for review.\n' + tag),msg(7,'Unrelated', {runId:'later'}));
  data.runs[0].status = 'completed';
  await srv.refreshChats();
  await srv.refreshChats();
  const result = await overview();
  assert.equal(result.progress.answers.length, 1);
  const answer = result.progress.answers[0];
  assert.equal(answer.answer.tldr, 'Completed testing.');
  assert.equal(answer.answer.details, 'Waiting for review.');
  assert.deepEqual(result.all_decisions, []);
  assert.deepEqual(store.listSubmissions({}), []);
  assert.equal((await post(request)).status, 409);
  assert.equal((await post({}, '/api/chat-progress/' + answer.item_id + '/read')).status, 200);
  assert.equal((await overview()).progress.answers.length, 0);
  assert.equal((await overview('?progress_history=1')).progress.answers.length, 1);
  put('dashboard-config', {exclude_ids:['testing']});
  await sync();
  assert.equal((await overview('?progress_history=1')).progress.answers.length, 0);
  await srv.refreshChats();
  assert.ok(!JSON.stringify((await overview('?progress_history=1')).progress).includes('Completed testing.'));
  assert.equal(sent.length, 1);
});

test('uncertain sends stay reserved across restarts; no auto-resend or uncorrelated answer', async t => {
  const {opts, data, progress, project, sent} = await fixture(t);
  await progress.refresh();
  data.uncertain = true;
  const row = progress.view().chats.find(c => c.thread_id === 'chat');
  assert.equal((await progress.ask(project,row)).status,'unknown');
  const restarted = new ChatProgress(opts);
  data.items.push(msg(2, 'Not a reply'));
  await restarted.refresh();
  const next = restarted.view().chats.find(c => c.thread_id === 'chat');
  assert.equal(next.state, 'unknown');
  assert.equal((await restarted.ask(project, next)).error, 'already_requested');
  assert.equal(sent.length, 1);
  assert.equal(restarted.view().answers.length, 0);
});

test('privacy change between click and remote recheck prevents a send and removes preview', async t => {
  const {progress, project, sent, put, opts} = await fixture(t, true);
  await progress.refresh();
  const entry = progress.view().chats.find(c => c.thread_id === 'chat');
  const originalRead = opts.transport.readThread.bind(opts.transport);
  opts.transport.readThread = async (...args) => {
    const read = await originalRead(...args);
    put('dashboard-config', {exclude_ids: ['Last report']});
    return read;
  };
  assert.equal((await progress.ask(project, entry)).error, 'refresh_required');
  assert.deepEqual(progress.view().chats, []);
  assert.equal(sent.length, 0);
});

test('a delayed marker from a queued chat is recovered exactly once, without using the latest unrelated message', async t => {
  const {data, progress, project, sent, opts} = await fixture(t, true);
  await progress.refresh();
  const shown = progress.view().chats.find(c => c.thread_id === 'chat');
  data.uncertain = true;
  assert.equal((await progress.ask(project, shown)).status, 'unknown');
  const tag = sent[0].message.split('\n').at(-1);
  data.items.push(msg(2,sent[0].message,{type:'user_message',messageId:'delayed'}),
    msg(3,'Earlier task completed.',{runId:'stale'}),
    msg(4,'Release checked.\n' + tag),
    msg(5,'New conversation',{runId:'unrelated'}));
  data.runs = [{runId:'progress-run',status:'completed'}];
  const restarted = new ChatProgress(opts);
  await restarted.refresh();
  assert.equal(restarted.view().answers.length, 1);
  assert.equal(restarted.view().answers[0].answer.tldr, 'Release checked.');
  assert.equal(sent.length, 1);
  data.thread.group = {id:'other'};
  await restarted.refresh();
  assert.equal(restarted.view({history:true}).answers.length, 0);
});

test('a private or unrelated assistant message cannot supply a progress card', async t => {
  const {progress, project, data, sent} = await fixture(t);
  await progress.refresh();
  const shown = progress.view().chats.find(c => c.thread_id === 'chat');
  await progress.ask(project, shown);
  const tag = sent[0].message.split('\n').at(-1);
  data.items.push(msg(2,sent[0].message,{type:'user_message',messageId:'q1'}),
    msg(3,'Wrong thread ' + tag,{sourceThreadId:'another'}),
    msg(4,'Wrong run ' + tag,{runId:'other'}),
    msg(5,'Hidden ' + tag,{visibility:'inherited'}));
  data.runs = [{runId:'progress-run',status:'completed'}];
  await progress.refresh();
  assert.equal(progress.view().answers.length, 0);
  assert.equal(progress.view().chats.find(c => c.thread_id === 'chat').state, 'failed');
});

test('releasing an uncertain request is local and replaying a stale click cannot enqueue again', async t => {
  const {progress, data, project, sent} = await fixture(t);
  data.uncertain = true;
  await progress.refresh();
  const row = progress.view().chats.find(c => c.thread_id === 'chat');
  await progress.ask(project, row);
  const unknown = progress.view().chats.find(c => c.thread_id === 'chat');
  assert.ok(unknown.can_release);
  assert.equal(progress.release(unknown.request_id), true);
  assert.equal(progress.release(unknown.request_id), false);
  assert.equal((await progress.ask(project, row)).error, 'already_requested');
  assert.equal(sent.length, 1);
});

test('a newly excluded link in an old progress answer stays hidden after it leaves the preview window', async t => {
  const {data, progress, project, sent, sync, put} = await fixture(t);
  await progress.refresh();
  const shown = progress.view().chats.find(c => c.thread_id === 'chat');
  await progress.ask(project, shown);
  const marker = sent[0].message.split('\n').at(-1);
  data.items.push(msg(2, sent[0].message, {type: 'user_message', messageId: 'q1'}),
    msg(3, 'Update for [ticket](https://example.test/issue/SENSITIVE-123)\n' + marker));
  data.runs = [{runId:'progress-run',status:'completed'}];
  await progress.refresh();
  assert.equal(progress.view().answers[0].answer.tldr, 'Update for ticket');
  put('dashboard-config', {exclude_ids: ['SENSITIVE-123']});
  await sync();
  await progress.refresh();
  assert.equal(progress.view({history: true}).answers.length, 0);
  data.items = Array.from({length: 5}, (_, i) => msg(i + 4, 'Fresh discussion', {runId:'other'}));
  data.thread.updatedAt = '2026-12-22T00:00:00Z';
  await progress.refresh();
  const view = progress.view({history: true});
  assert.equal(view.answers.length, 0);
  assert.equal(view.chats.find(c => c.thread_id === 'chat').preview, 'Fresh discussion');
  assert.doesNotMatch(JSON.stringify(view), /Update for ticket/);
});

test('expanded discussions retain Markdown through the last line, and flag upstream truncation', async t => {
  const {progress, data} = await fixture(t);
  const body = ['### Work in progress', '- **`TASK`**: [owner](t3-thread://v2/environment/thread)',
    '  - [details](https://example.test/report)', 'More findings. '.repeat(176), '### Final checks',
    'Use `row_id` and \\_escaped\\_ names.'].join('\n');
  data.items = [msg(2, body)];
  await progress.refresh();
  const shown = () => progress.view().chats.find(c => c.thread_id === 'chat');
  assert.equal(shown().preview, body);
  assert.equal(shown().preview_truncated, false);
  data.items[0].textTruncated = true;
  data.thread.updatedAt = '2026-12-22T00:00:00Z';
  await progress.refresh();
  assert.equal(shown().preview_truncated, true);
});

test('progress answer cards retain the full Markdown while hiding the request marker', async t => {
  const {progress, project, data, sent} = await fixture(t);
  await progress.refresh();
  await progress.ask(project, progress.view().chats.find(c => c.thread_id === 'chat'));
  const body = '**Done**\n\n### Steps\n- [Evidence](https://example.test/task)';
  const tag = sent[0].message.split('\n').at(-1);
  data.items.push(msg(2, sent[0].message, {type: 'user_message', messageId: 'q1'}), msg(3, body + '\n' + tag));
  data.runs = [{runId: 'progress-run', status: 'completed'}];
  await progress.refresh();
  const view = progress.view();
  assert.equal(view.chats.find(c => c.thread_id === 'chat').progress, body);
  assert.equal(view.answers[0].answer.markdown, body);
  assert.equal(view.answers[0].answer.tldr, 'Done');
});
