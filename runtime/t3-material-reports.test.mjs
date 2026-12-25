import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {CommandCenterStore} from '../command-center/store.mjs';
import {createCommandCenterServer} from '../command-center/server.mjs';
import {syncLocalProject, syncSshHostProjects} from '../command-center/sync.mjs';

const result = {kind:'completion',event_key:'sample:offline',task_id:'sample',requires_yang_action:false,
  authenticated_intake:true,native_source_message_id:'message:sample',sender_thread_id:'owner',owner_thread_id:'owner',
  received_at:'2026-12-22T11:33:03Z',title:'Analysis of 72 windows',summary:'Cannot infer a speedup.',
  links:'https://example.org/PRIVATE-7',chart_path:'/home/private/local.html'};
const publication = {web_report:true,source_refs:['sample'],event_key:result.event_key,title:result.title,tldr:result.summary,
  kind:'completion',received_at:result.received_at,requires_yang_action:false};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'material-reports-'));
  const project = {id:'p',project_id:'native',name:'Project',hub_thread_id:'hub',environment_id:'host',instance_dir:root};
  const file = join(root,'decision-inbox.json'), db = join(root,'state.sqlite');
  const save = inbox => writeFileSync(file, JSON.stringify(inbox));
  writeFileSync(join(root,'t3-workflow.json'),JSON.stringify({project_id:'native',roles:{main:'hub',decision_report_inbox:'hub'}}));
  const store = new CommandCenterStore(db);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  return {project,file,store,db,save};
}

for (const host of ['local','ssh']) test(host+' recovers authenticated no-choice results without publishing routine history', async t=>{
  const {project,file,store,save} = fixture(t);
  const inbox = {open_decisions:[],pending_completions:[],quiet_logged_completions:[{...result,event_key:'quiet'}],
    recent_completions:[result, {...result,event_key:'archive',authenticated_intake:false},
      {...result,event_key:'choice',options:['1 Approve']},{...result,event_key:'different',sender_thread_id:'other'},
      {...result,event_key:'hidden',web_report:false},{...result,event_key:'action',requires_yang_action:true}]};
  save(inbox);
  const runSsh = async(args,input)=>{
    const source = args.at(-1).match(/b64decode\('([^']+)'\)/)[1];
    return {stdout:execFileSync('python3',['-c',Buffer.from(source,'base64').toString()],{input,encoding:'utf8'})};
  };
  const synced = host==='local' ? syncLocalProject(project)
    : (await syncSshHostProjects('fixture',[project],{runSsh})).get(project.id);
  assert.equal(synced.ok,true);
  store.saveProjectSnapshot(project.id,synced);
  const server=createCommandCenterServer({host:'127.0.0.1',port:0,projects:[project],store});
  const base='http://127.0.0.1:'+(await server.start()).port;
  t.after(()=>server.stop());
  store.setPassword('fixture-only-password');
  const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},
    body:JSON.stringify({password:'fixture-only-password'})});
  const headers={Origin:base,Cookie:login.headers.get('set-cookie').split(';')[0],'X-CC-CSRF':(await login.json()).csrf_token};
  const get=async()=> (await fetch(base+'/api/overview',{headers})).json();
  const data=await get();
  assert.deepEqual(data.all_decisions,[]);
  assert.equal(data.reports?.length,1);
  assert.equal(data.reports[0].title,result.title);
  assert.doesNotMatch(JSON.stringify(data.reports),/local.html|PRIVATE-7|message:sample/);
  const path=base+'/api/reports/'+data.reports[0].id+'/read';
  assert.equal((await fetch(path,{method:'POST',headers:{Cookie:headers.Cookie}})).ok,false);
  assert.equal((await fetch(path,{method:'POST',headers})).status,200);
  store.saveProjectSnapshot(project.id,synced);
  assert.equal((await get()).reports.length,0);
  const history=await (await fetch(base+'/api/overview?report_history=1',{headers})).json();
  assert(history.reports[0].read_at);
  assert.equal(store.listSubmissions({limit:10}).length,0);
  assert.deepEqual(JSON.parse(readFileSync(file)),inbox);
});

import {visibleReports, markReportRead} from '../command-center/material-reports.mjs';
import {fileURLToPath} from 'node:url';

test('capture after outage, compaction, stale read on correction, restart and durable withdrawal', t=>{
  const {project,db,store,save}=fixture(t);
  const root=project.instance_dir;
  writeFileSync(join(root,'config.json'),JSON.stringify({projects:[project]}));
  const check=r=>JSON.parse(execFileSync(process.execPath,[
    fileURLToPath(new URL('../command-center/check-report.mjs',import.meta.url)),project.id,root],
    {input:JSON.stringify(r),encoding:'utf8'}));
  const sync=(to,web_reports,recent_completions=[])=>{
    save({web_reports,recent_completions});
    to.saveProjectSnapshot(project.id,syncLocalProject(project));
  };
  save({recent_completions:[result],web_reports:[publication]});
  store.saveProjectSnapshot(project.id,{syncError:'offline'});
  sync(store,[publication]); // recent history rotated before first successful sync
  const [first]=visibleReports(project,store);
  assert(markReportRead([project],store,first.id));
  sync(store,[publication]);
  assert.equal(visibleReports(project,store).length,0);
  const correction={...publication,tldr:'The corrected sample is inconclusive.'};
  assert.throws(()=>check(correction));
  assert(check(publication).ok);
  sync(store,[],[result]);
  assert.equal(visibleReports(project,store,{history:true})[0].id,first.id);
  const earlier=store.beginProjectSync(project.id);
  sync(store,[correction]);
  assert.equal(store.saveProjectSnapshot(project.id,{...syncLocalProject(project),inbox:{web_reports:[publication]},syncSeq:earlier}).superseded,true);
  assert.equal(markReportRead([project],store,first.id),false);
  const [updated]=visibleReports(project,store);
  assert.equal(updated.tldr,correction.tldr);
  assert(check(correction).ok);
  const restarted=new CommandCenterStore(db);
  t.after(()=>restarted.close());
  assert.deepEqual(visibleReports(project,restarted),[]);
  sync(restarted,[],[result]);
  assert.equal(visibleReports(project,restarted)[0].id,updated.id);
  const tombstone={event_key:publication.event_key,web_report:false};
  save({web_reports:[tombstone],recent_completions:[result]});
  restarted.saveProjectSnapshot(project.id,{syncError:'offline'});
  sync(restarted,[tombstone]);
  sync(restarted,[tombstone],[result]);
  assert.deepEqual(visibleReports(project,restarted,{history:true}),[]);
  assert.throws(()=>check(correction));
});

test('recheck project identity, exclusions on hidden fields, active choices and chart bounds',t=>{
  const {project,store,save}=fixture(t);
  const chart={type:'line',title:'Panels',x_labels:['a','b'],unit:'%',series:[{name:'A',values:[100,90],path:'private'}]};
  const row={...publication,source:'PRIVATE-7',charts:[chart,{...chart,series:[{}]}]};
  const sync=(inbox,p=project)=>{
    save(inbox);
    store.saveProjectSnapshot(p.id,syncLocalProject(p));
  };
  sync({web_reports:[row]});
  const [first]=visibleReports(project,store);
  assert.equal(first.charts.length,1);
  assert.doesNotMatch(JSON.stringify(first),/private/i);
  for (const field of ['id','project_id','environment_id','hub_thread_id']) {
    const p={...project,[field]:'other'};
    assert.equal(visibleReports(p,store).length,0);
    assert.equal(markReportRead([p],store,first.id),false);
  }
  sync({open_decisions:[{event_key:row.event_key}]});
  assert.deepEqual(visibleReports(project,store),[]);
  sync({},{...project,exclude_ids:['private-7']});
  assert.deepEqual(visibleReports(project,store),[]);
  assert.equal(markReportRead([project],store,first.id),false);
  sync({});
  assert.equal(visibleReports(project,store)[0].id,first.id);
});

test('bad or oversized report batches are visible errors and never obstruct normal decision sync',async t=>{
  const {project,store,save}=fixture(t);
  const open_decisions=[{event_key:'unrelated',kind:'decision',title:'Decision'}];
  save({web_reports:[publication,publication],open_decisions});
  store.saveProjectSnapshot(project.id,syncLocalProject(project));
  assert.equal(store.getProjectOverviewRow(project.id).inbox.report_error,'invalid_web_reports');
  assert.deepEqual(store.getProjectOverviewRow(project.id).inbox.open_decisions,open_decisions);
  save({open_decisions,web_reports:[{...publication,summary:'界'.repeat(1100000)}]});
  const ssh = (await syncSshHostProjects('fixture',[project],{runSsh:async(args,input)=>{
    const script=Buffer.from(args.at(-1).match(/b64decode\('([^']+)'\)/)[1],'base64').toString();
    return {stdout:execFileSync('python3',['-c',script],{input,encoding:'utf8'})};
  }})).get(project.id);
  assert(ssh.ok);
  assert.equal(ssh.inbox.report_error,'report_backlog_oversized');
  assert.deepEqual(ssh.inbox.open_decisions,open_decisions);
  save({open_decisions,web_reports:[publication]});
  store.saveProjectSnapshot(project.id,syncLocalProject(project));
  assert.equal(visibleReports(project,store).length,1);
});

test('publication and rotation cannot discard the original exclusion evidence or permit compaction',t=>{
  const {project,store,save}=fixture(t);
  const sync=(inbox,p=project)=>{
    save(inbox);
    store.saveProjectSnapshot(p.id,syncLocalProject(p));
  };
  sync({recent_completions:[result]});
  sync({web_reports:[publication]});
  const [published]=visibleReports(project,store);
  const restricted={...project,exclude_ids:['private-7']};
  sync({},restricted);
  assert.deepEqual(visibleReports(restricted,store,{history:true}),[]);
  assert.equal(markReportRead([restricted],store,published.id),false);
  writeFileSync(join(project.instance_dir,'config.json'),JSON.stringify({projects:[restricted]}));
  assert.throws(()=>execFileSync(process.execPath,[fileURLToPath(new URL('../command-center/check-report.mjs',import.meta.url)),
    project.id,project.instance_dir],{input:JSON.stringify(publication)}));
  sync({web_reports:[{...publication,title:'New title'}]},restricted);
  assert.deepEqual(visibleReports(restricted,store),[]);
});

test('explicit legacy reclassification suppresses old content, but cannot overwrite a dedicated publication',t=>{
  const {project,store,save}=fixture(t);
  const sync=inbox=>{
    save(inbox);
    store.saveProjectSnapshot(project.id,syncLocalProject(project));
  };
  for (const change of [{quiet:true},{web_report:false},{requires_yang_action:true},{options:['1. Yes']}]) {
    sync({recent_completions:[result]});
    const [item]=visibleReports(project,store);
    sync({recent_completions:[{...result,...change}]});
    sync({});
    assert.deepEqual(visibleReports(project,store,{history:true}),[]);
    assert.equal(markReportRead([project],store,item.id),false);
  }
  sync({web_reports:[publication]});
  sync({recent_completions:[{...result,quiet:true}]});
  assert.equal(visibleReports(project,store).length,1);
});

test('outage before first sync preserves exclusion evidence independently of rotating history', t=>{
  const {project,store,save}=fixture(t);
  const sync=(p,record)=>{
    save({web_reports:[record]});
    store.saveProjectSnapshot(p.id,syncLocalProject(p));
  };
  save({recent_completions:[result]});
  store.saveProjectSnapshot(project.id,{syncError:'offline'});
  sync(project,{...publication,source_refs:undefined});
  assert.deepEqual(visibleReports(project,store),[]);
  assert.equal(store.getProjectOverviewRow(project.id).inbox.report_error,'invalid_web_reports');
  const durable={...publication,source_refs:[result.links]};
  sync(project,durable);
  const [item]=visibleReports(project,store);
  assert.doesNotMatch(JSON.stringify(item),/PRIVATE-7/);
  const restricted={...project,exclude_ids:['PRIVATE-7']};
  sync(restricted,durable);
  assert.deepEqual(visibleReports(restricted,store),[]);
  assert.equal(markReportRead([restricted],store,item.id),false);
});

test('valid suppressions survive a malformed sibling and rotation before the next snapshot',t=>{
  const {project,store,save}=fixture(t);
  const sync=inbox=>{
    save(inbox);
    store.saveProjectSnapshot(project.id,syncLocalProject(project));
  };
  sync({recent_completions:[result],web_reports:[{...publication,event_key:'published'}]});
  const prior=visibleReports(project,store);
  assert.equal(prior.length,2);
  sync({recent_completions:[{...result,quiet:true}],
    web_reports:[{event_key:'published',web_report:false},{event_key:'broken'}]});
  sync({});
  assert.deepEqual(visibleReports(project,store,{history:true}),[]);
  for (const item of prior) assert.equal(markReportRead([project],store,item.id),false);
});

const context = {
  subject:'Search latency after an index refresh',
  background:'Queries took longer during maintenance, so release depends on recovery tests.'
};

test('adding context to an existing publication preserves reads once and expires stale read controls',t=>{
  const {save,project,store}=fixture(t);
  const sync=rows=>{
    save({web_reports:rows});
    store.saveProjectSnapshot(project.id,syncLocalProject(project));
    return visibleReports(project,store,{history:true});
  };
  const simultaneous={...publication,event_key:'corrected'};
  const [original]=sync([publication]);
  const corrected=sync([simultaneous]).find(r=>r.id!==original.id);
  assert(markReportRead([project],store,original.id));
  assert(markReportRead([project],store,corrected.id));
  const read=sync([publication]).find(r=>r.id===original.id);
  const updates=sync([{...simultaneous,tldr:'A changed result',report_context:context}]);
  assert.equal(updates.find(r=>r.tldr==='A changed result').read_at,null);
  sync([{web_report:false,event_key:simultaneous.event_key}]);
  const rich={...publication,report_context:context};
  const [card]=sync([rich]);
  assert.deepEqual(card.report_context,context);
  assert.notEqual(card.id,original.id);
  assert.equal(card.read_at,read.read_at);
  assert(!markReportRead([project],store,original.id));
  assert.deepEqual(sync([]),[card]);
  assert.deepEqual(sync([rich]),[card]);
  const [correction]=sync([{...rich,report_context:{...context,background:'New evidence shows writes are affected too.'}}]);
  assert.equal(correction.read_at,null);
  assert(!markReportRead([project],store,card.id));
  assert(markReportRead([project],store,correction.id));
  const [changed]=sync([{...rich,tldr:'Release remains blocked.'}]);
  assert.equal(changed.read_at,null);
  assert.equal(store.listSubmissions({limit:10}).length,0);
});

test('private legacy context is never projected and exclusions follow compacted reports',t=>{
  const {save,project,store}=fixture(t);
  save({recent_completions:[{...result,web_report:true,report_context:context}]});
  store.saveProjectSnapshot(project.id,syncLocalProject(project));
  assert.equal(visibleReports(project,store)[0].report_context,undefined);
  save({web_reports:[{...publication,report_context:{...context,private:'PRIVATE-8'}}]});
  store.saveProjectSnapshot(project.id,syncLocalProject(project));
  assert.doesNotMatch(JSON.stringify(visibleReports(project,store)),/PRIVATE-8/);
  save({web_reports:[]});
  store.saveProjectSnapshot(project.id,syncLocalProject({...project,exclude_ids:['PRIVATE-8']}));
  assert.deepEqual(visibleReports(project,store,{history:true}),[]);
});

test('missing, invalid or ID-only context does not hide an otherwise valid report', t=>{
  const {save,project,store}=fixture(t);
  save({web_reports:[publication,{...publication,event_key:'other',report_context:{subject:'PR #45',background:'Done'}}]});
  store.saveProjectSnapshot(project.id,syncLocalProject(project));
  assert.equal(visibleReports(project,store).length,2);
  assert(visibleReports(project,store).every(r=>!r.report_context));
});

import {DatabaseSync} from 'node:sqlite';
import {checkWebCards} from '../t3/web-card-intake.mjs';
import {reportScope} from '../command-center/material-reports.mjs';

test('schema migration adds history_only column to pre-existing state.sqlite', t=>{
  const root = mkdtempSync(join(tmpdir(),'material-reports-mig-'));
  const dbPath = join(root,'state.sqlite');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`CREATE TABLE material_reports (
    scope TEXT NOT NULL, event_key TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
    revision TEXT NOT NULL, explicit INTEGER NOT NULL, source_json TEXT,
    received_at INTEGER NOT NULL, read_at INTEGER, PRIMARY KEY(scope,event_key)
  );`);
  legacyDb.close();
  const store = new CommandCenterStore(dbPath);
  t.after(()=>store.close());
  const cols = store.db.prepare('PRAGMA table_info(material_reports)').all().map(c=>c.name);
  assert(cols.includes('history_only'));
});

for (const host of ['local','ssh']) test(host+' history_only archive, malformed archive protection, draft rejection and dual-client counterexample', async t=>{
  const {project,store,save} = fixture(t);
  const root = project.instance_dir;
  writeFileSync(join(root,'config.json'),JSON.stringify({projects:[project]}));
  const runSsh = async(args,input)=>{
    const source = args.at(-1).match(/b64decode\('([^']+)'\)/)[1];
    return {stdout:execFileSync('python3',['-c',Buffer.from(source,'base64').toString()],{input,encoding:'utf8'})};
  };
  const syncInbox = async inbox => {
    save(inbox);
    const synced = host==='local' ? syncLocalProject(project)
      : (await syncSshHostProjects('fixture',[project],{runSsh})).get(project.id);
    assert.equal(synced.ok,true);
    store.saveProjectSnapshot(project.id,synced);
  };
  const checkReportCli = r => JSON.parse(execFileSync(process.execPath,[
    fileURLToPath(new URL('../command-center/check-report.mjs',import.meta.url)),project.id,root],
    {input:JSON.stringify(r),encoding:'utf8'}));

  // Start with active unread explicit report + legacy explicit=0 report + sibling S
  const activeCard = {...publication,event_key:'active:1',title:'Active card'};
  const archiveCard = {...publication,event_key:'archive:1',title:'Archived card'};
  const siblingCard = {...publication,event_key:'sibling:1',title:'Sibling card'};
  const legacyRow = {...result,event_key:'legacy:1',title:'Legacy explicit=0 card'};
  await syncInbox({recent_completions:[legacyRow],web_reports:[activeCard,archiveCard,siblingCard]});
  assert.equal(visibleReports(project,store).length,4);

  // Mark archiveCard read once to test read_at preservation under malformed archive
  const archiveVis = visibleReports(project,store).find(r=>r.title==='Archived card');
  assert(markReportRead([project],store,archiveVis.id));
  const origReadAt = visibleReports(project,store,{history:true}).find(r=>r.id===archiveVis.id).read_at;
  assert(origReadAt > 0);

  // Test all malformed archive shapes fail closed without wiping existing row or blocking valid sibling suppression
  const badDraft = {...archiveCard,history_only:true,draft:'test'};
  assert.equal(checkWebCards({open_decisions:[],pending_completions:[],active_batch:[]},
    {open_decisions:[],pending_completions:[],active_batch:[],web_reports:[badDraft]}).report.ok,false);
  assert.throws(()=>checkReportCli(badDraft));

  for (const badRows of [
    [{event_key:archiveCard.event_key,web_report:false,history_only:true}],
    [{...archiveCard,history_only:'true'}],
    [archiveCard,{...archiveCard,history_only:true}],
    [badDraft]
  ]) {
    await syncInbox({web_reports:[...badRows,{event_key:siblingCard.event_key,web_report:false}]});
    assert.equal(store.getProjectOverviewRow(project.id).inbox.report_error,'invalid_web_reports');
    assert.deepEqual(visibleReports(project,store,{history:true}),[]);
  }

  // Repair archiveCard and archive legacyRow via explicit history_only: true
  const validArchive = {...archiveCard,history_only:true};
  const validLegacyArchive = {...publication,event_key:legacyRow.event_key,title:legacyRow.title,
    tldr:legacyRow.summary,received_at:legacyRow.received_at,history_only:true};
  const unreadArchive = {...publication,event_key:'archive:unread',title:'Unread archived card',history_only:true};
  await syncInbox({recent_completions:[legacyRow],web_reports:[activeCard,validArchive,validLegacyArchive,unreadArchive]});
  assert.equal(store.getProjectOverviewRow(project.id).inbox.report_error,undefined);

  // Sibling S was durably suppressed even during malformed batch
  const allHist = visibleReports(project,store,{history:true,includeArchive:true});
  assert.equal(allHist.some(r=>r.title==='Sibling card'),false);
  // archiveCard kept its original read_at!
  const repaired = allHist.find(r=>r.title==='Archived card');
  assert.equal(repaired.read_at,origReadAt);
  assert.equal(repaired.history_only,true);
  // check-report.mjs accepts valid history_only: true
  assert.equal(checkReportCli(validArchive).ok,true);

  // Legacy explicit=0 overridden to history_only=1 with read_at=null; zero active unread bounce-back
  const legacyAfter = allHist.find(r=>r.title==='Legacy explicit=0 card');
  assert.equal(legacyAfter.history_only,true);
  assert.equal(legacyAfter.read_at,null);
  assert.equal(visibleReports(project,store).length,1);
  assert.equal(visibleReports(project,store)[0].title,'Active card');

  // Legacy recent_completions with history_only: true CANNOT archive
  const legacyAttempt = {...result,event_key:'legacy:no-archive',title:'Cannot archive via legacy',history_only:true};
  await syncInbox({recent_completions:[legacyAttempt],web_reports:[activeCard,validArchive,validLegacyArchive,unreadArchive]});
  const legacyNoArch = visibleReports(project,store).find(r=>r.title==='Cannot archive via legacy');
  assert(legacyNoArch);
  assert.equal(legacyNoArch.history_only,false);

  // Dual-client HTTP counterexample + POST /read 404 on history_only=1
  const server=createCommandCenterServer({host:'127.0.0.1',port:0,projects:[project],store});
  const base='http://127.0.0.1:'+(await server.start()).port;
  t.after(()=>server.stop());
  store.setPassword('fixture-only-password');
  const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},
    body:JSON.stringify({password:'fixture-only-password'})});
  const headers={Origin:base,Cookie:login.headers.get('set-cookie').split(';')[0],'X-CC-CSRF':(await login.json()).csrf_token};

  // Pre-deployment client (?report_history=1 WITHOUT report_archive=1): NEVER sees history_only=1, read_at=null rows!
  const staleHistory = await (await fetch(base+'/api/overview?report_history=1',{headers})).json();
  const staleOldUnreadCount = staleHistory.reports.filter(r=>r.read_at==null).length;
  assert.equal(staleOldUnreadCount,2); // activeCard + legacyAttempt ONLY; zero archived leaks!
  assert.equal(staleHistory.reports.some(r=>r.title==='Unread archived card'),false);
  assert.equal(staleHistory.reports.some(r=>r.title==='Legacy explicit=0 card'),false);
  // Pre-deployment client still sees already-read archived row in history
  assert.equal(staleHistory.reports.some(r=>r.title==='Archived card'),true);

  // Upgraded client (?report_history=1&report_archive=1): sees ALL archived rows with history_only=true, read_at=null
  const isUnreadReport = r => r.read_at == null && !r.history_only;
  const upgradedHistory = await (await fetch(base+'/api/overview?report_history=1&report_archive=1',{headers})).json();
  assert.equal(upgradedHistory.reports.filter(isUnreadReport).length,2);
  const unreadArchRow = upgradedHistory.reports.find(r=>r.title==='Unread archived card');
  assert(unreadArchRow);
  assert.equal(unreadArchRow.history_only,true);
  assert.equal(unreadArchRow.read_at,null);

  // Counterexample flow: 打开历史 -> 切回全部 (/api/overview) -> 再同步
  const backToAll = await (await fetch(base+'/api/overview',{headers})).json();
  assert.equal(backToAll.reports.length,2);
  assert(backToAll.reports.every(isUnreadReport));
  await syncInbox({recent_completions:[legacyAttempt],web_reports:[activeCard,validArchive,validLegacyArchive,unreadArchive]});
  const afterResync = await (await fetch(base+'/api/overview',{headers})).json();
  assert.equal(afterResync.reports.length,2);
  assert(afterResync.reports.every(isUnreadReport));

  // POST /api/reports/:id/read on history_only=1 returns 404 and keeps read_at=null
  const readResp = await fetch(base+'/api/reports/'+unreadArchRow.id+'/read',{method:'POST',headers});
  assert.equal(readResp.status,404);
  const recheck = await (await fetch(base+'/api/overview?report_history=1&report_archive=1',{headers})).json();
  assert.equal(recheck.reports.find(r=>r.id===unreadArchRow.id).read_at,null);
});

test('malformed archive + legacy reclassification + repair preserves explicit=0 read_at (never 123 -> NULL -> NULL)', t=>{
  const {project,store,save} = fixture(t);
  const sync = inbox => {
    save(inbox);
    store.saveProjectSnapshot(project.id,syncLocalProject(project));
  };
  const K = {...result,event_key:'legacy:K',title:'Legacy K'};
  const S = {...publication,event_key:'sibling:S',title:'Sibling S'};
  sync({recent_completions:[K],web_reports:[S]});
  const visK = visibleReports(project,store).find(r=>r.title==='Legacy K');
  assert(markReportRead([project],store,visK.id));
  const readAtK = visibleReports(project,store,{history:true}).find(r=>r.id===visK.id).read_at;
  assert(readAtK > 0);

  // Sync malformed archive for K alongside legacy quiet:true reclassification AND valid suppression for S
  const badArchiveK = {...publication,event_key:K.event_key,title:K.title,tldr:K.summary,
    received_at:K.received_at,history_only:'true'};
  sync({recent_completions:[{...K,quiet:true}],web_reports:[badArchiveK,{event_key:S.event_key,web_report:false}]});
  assert.equal(store.getProjectOverviewRow(project.id).inbox.report_error,'invalid_web_reports');

  // Verify raw SQLite row for K still has source_json AND read_at intact, while S is withdrawn
  const scope = reportScope(project.id,store.getProjectPolicy(project.id));
  const rawK = store.db.prepare('SELECT source_json,read_at FROM material_reports WHERE scope=? AND event_key=?').get(scope,K.event_key);
  assert(rawK.source_json);
  assert.equal(rawK.read_at,readAtK);
  const rawS = store.db.prepare('SELECT source_json FROM material_reports WHERE scope=? AND event_key=?').get(scope,S.event_key);
  assert.equal(rawS.source_json,null);

  // Repair history_only: 'true' -> true while legacy quiet:true is STILL present -> read_at MUST survive!
  const goodArchiveK = {...badArchiveK,history_only:true};
  sync({recent_completions:[{...K,quiet:true}],web_reports:[goodArchiveK]});
  assert.equal(store.getProjectOverviewRow(project.id).inbox.report_error,undefined);
  const hist = visibleReports(project,store,{history:true,includeArchive:true});
  assert.equal(hist.length,1);
  assert.equal(hist[0].title,'Legacy K');
  assert.equal(hist[0].history_only,true);
  assert.equal(hist[0].read_at,readAtK);
});

test('preserve_read_revision and concurrent read+archive interleaving satisfy exact set identity', t=>{
  const {project,store,save} = fixture(t);
  const sync = inbox => {
    save(inbox);
    store.saveProjectSnapshot(project.id,syncLocalProject(project));
  };
  const c1 = {...publication,event_key:'consolidate:1',title:'Consolidation target'};
  const k1 = {...publication,event_key:'arch:1',title:'Archive 1'};
  const k2 = {...publication,event_key:'arch:2',title:'Archive 2'};
  const keep = {...publication,event_key:'keep:1',title:'Keep active'};
  sync({web_reports:[c1,k1,k2,keep]});

  const scope = reportScope(project.id,store.getProjectPolicy(project.id));
  const sqlUnreadKeys = () => new Set(
    store.db.prepare('SELECT event_key FROM material_reports WHERE scope=? AND source_json IS NOT NULL AND read_at IS NULL AND history_only=0')
      .all(scope).map(r=>r.event_key)
  );
  const visUnreadKeys = () => {
    const byId = new Map(store.db.prepare('SELECT id,event_key FROM material_reports WHERE scope=?').all(scope).map(r=>[r.id,r.event_key]));
    return new Set(visibleReports(project,store).map(r=>byId.get(r.id)));
  };

  // Capture U_pre baseline
  const U_pre_sql = sqlUnreadKeys();
  const U_pre_vis = visUnreadKeys();
  assert.deepEqual(U_pre_sql,new Set(['consolidate:1','arch:1','arch:2','keep:1']));
  assert.deepEqual(U_pre_vis,U_pre_sql);

  // Capture old revision of consolidation target before user reads it
  const oldRev = store.db.prepare('SELECT revision FROM material_reports WHERE scope=? AND event_key=?').get(scope,'consolidate:1').revision;

  // Concurrent user reads between baseline capture and migration sync:
  // user reads BOTH consolidate:1 AND arch:1 (so arch:1 ∈ A ∩ R_mid!)
  const visNow = visibleReports(project,store);
  assert(markReportRead([project],store,visNow.find(r=>r.title==='Consolidation target').id));
  assert(markReportRead([project],store,visNow.find(r=>r.title==='Archive 1').id));
  const readAtC1 = store.db.prepare('SELECT read_at FROM material_reports WHERE scope=? AND event_key=?').get(scope,'consolidate:1').read_at;
  const readAtK1 = store.db.prepare('SELECT read_at FROM material_reports WHERE scope=? AND event_key=?').get(scope,'arch:1').read_at;

  // Migration arrives: consolidates c1 with preserve_read_revision, archives k1 & k2, plus new arrival N_mid
  const c1Folded = {...c1,summary:'Consolidated 3 -> 1 summary',preserve_read_revision:oldRev};
  const newArrival = {...publication,event_key:'new:mid',title:'Concurrent arrival'};
  sync({web_reports:[c1Folded,{...k1,history_only:true},{...k2,history_only:true},keep,newArrival]});

  // Verify exact set identity U_post == (U_pre \ (A ∪ R_mid)) ∪ N_mid on BOTH SQLite and visibleReports
  const A = new Set(['arch:1','arch:2']);
  const R_mid = new Set(['consolidate:1','arch:1']);
  const N_mid = new Set(['new:mid']);
  const expected = new Set([...[...U_pre_sql].filter(k=>!A.has(k) && !R_mid.has(k)), ...N_mid]);
  assert.deepEqual(expected,new Set(['keep:1','new:mid']));
  assert.deepEqual(sqlUnreadKeys(),expected);
  assert.deepEqual(visUnreadKeys(),expected);

  // c1 kept its real read_at despite consolidated summary text
  const rowC1 = store.db.prepare('SELECT read_at,history_only FROM material_reports WHERE scope=? AND event_key=?').get(scope,'consolidate:1');
  assert.equal(rowC1.read_at,readAtC1);
  assert.equal(rowC1.history_only,0);
  // k1 ∈ A ∩ R_mid retained real read_at AND history_only=1
  const rowK1 = store.db.prepare('SELECT read_at,history_only FROM material_reports WHERE scope=? AND event_key=?').get(scope,'arch:1');
  assert.equal(rowK1.read_at,readAtK1);
  assert.equal(rowK1.history_only,1);
  // k2 ∈ A \ R_mid has history_only=1 AND read_at=null (zero forged read!)
  const rowK2 = store.db.prepare('SELECT read_at,history_only FROM material_reports WHERE scope=? AND event_key=?').get(scope,'arch:2');
  assert.equal(rowK2.read_at,null);
  assert.equal(rowK2.history_only,1);

  // Future substantive update to c1 without matching preserve_read_revision surfaces as unread again
  sync({web_reports:[{...c1,summary:'Brand new follow-up update'}]});
  const rowC1After = store.db.prepare('SELECT read_at FROM material_reports WHERE scope=? AND event_key=?').get(scope,'consolidate:1');
  assert.equal(rowC1After.read_at,null);
});
