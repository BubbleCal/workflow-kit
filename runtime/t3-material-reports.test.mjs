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
