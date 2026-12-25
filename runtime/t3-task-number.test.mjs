import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {numberCommand,numberLedgerTask,resolveNumber,taskPrefix} from '../t3/task-number.mjs';

const config={project_id:'p',task_prefix:'PM',task_number_cutover:'2026-12-01T00:00:00Z'};
function setup(t,cfg=config){
  const root=mkdtempSync(join(tmpdir(),'task-number-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cmd=(op,args={})=>numberCommand(root,cfg,op,{project_id:'p',...args});
  return {root,cmd,resolve:doc=>resolveNumber(root,cfg,{owner_thread_id:'a',task_id:'human title',...doc})};
}
test('one owner two post-cutover assignments without a launch',t=>{
  const {cmd,resolve}=setup(t);
  for(const key of ['A','B'])cmd('reserve',{key,owner:'a'});
  assert.equal(cmd('lookup',{owner:'a'}).candidates.length,2);
  assert.throws(()=>resolve({}));
  assert.equal(resolve({task_id:'A'}).task_number,'PM-1');
  assert.equal(resolve({task_number:'PM-2'}).task_number,'PM-2');
  assert.throws(()=>resolve({task_id:'A',task_number:'PM-2'}));
  assert.throws(()=>resolve({task_number:'IV-2'}));
  assert.throws(()=>cmd('reserve',{key:'A',owner:'new'}));
  assert.equal(cmd('reserve',{key:'A',owner:'new',previous_owner:'a',successor_receipt:'transfer-1'}).task_number,'PM-1');
  assert.throws(()=>resolve({task_id:'A'}));
});
test('launch and sweep overlap, late binding and retry converge',t=>{
  const {cmd}=setup(t);
  const task=cmd('reserve',{key:'task:1'});
  const threads=[{createdAt:'2026-12-12T12:00:00Z',projectId:'p',threadId:'owner',createdBy:'agent'}];
  assert.deepEqual(cmd('backfill',{threads}).gaps,['owner']);
  assert.equal(cmd('reserve',{key:task.key,owner:'owner'}).task_number,task.task_number);
  assert.deepEqual(cmd('backfill',{threads}).gaps,[]);
  assert.equal(cmd('list').length,1);
});
test('legacy ledger keys, unrelated threads and a repeated import retain their IDs',t=>{
  const {cmd,root,resolve}=setup(t);
  const db=new DatabaseSync(join(root,'t3-workflow.sqlite'));
  db.exec('CREATE TABLE tasks(task_id TEXT,canonical_key TEXT,owner TEXT,created_at INTEGER)');
  db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run('T3-469','capture',JSON.stringify({thread_id:'a'}),1);
  db.close();
  const snap={threads:['a','b'].map(threadId=>({createdAt:'2026-11-01T00:00:00Z',projectId:'p',threadId})),
    goals:[{key:'capture',owner:'a'}]};
  for(let i=0;i<2;i++)assert.equal(cmd('backfill',snap).count,2);
  assert.equal(resolve({task_id:'T3-469'}).task_number,'PM-469');
  assert.throws(()=>cmd('reserve',{key:'capture',owner:'other',previous_owner:'a',successor_receipt:'not-authority'}));
  assert.equal(cmd('lookup',{task_number:'PM-469'}).key,'capture');
  assert.equal(cmd('lookup',{owner:'b'}).candidates.length,1);
  assert.throws(()=>numberCommand(root,{...config,task_prefix:'IV'},'list',{project_id:'p'}));
  assert.throws(()=>cmd('backfill',{threads:[{...snap.threads[0],projectId:'another'}]}));
});
test('project abbreviations have two letters',()=>{
  for(const [project_name,code] of Object.entries({LanceDB:'LD',Invest:'IV',Polymarket:'PM',PersonalApps:'PA','OSS Contributions':'OC'}))
    assert.equal(taskPrefix({project_name}),code);
  for(const task_prefix of ['1X','AB3','aB','LD-2'])assert.throws(()=>taskPrefix({task_prefix}));
});
test('a pending admission cannot become a thread label and an unknown sibling cannot borrow one',t=>{
  const {cmd,resolve}=setup(t);
  const entry=cmd('reserve',{key:'second'});
  const threads=[{threadId:'a',projectId:'p',createdBy:'agent',createdAt:'2026-11-01T00:00:00Z'}];
  assert.deepEqual(cmd('backfill',{threads}).gaps,['a']);
  assert.equal(cmd('reserve',{key:'second',owner:'a'}).task_number,entry.task_number);
  assert.throws(()=>resolve({task_id:'third'}));
  assert.equal(cmd('list').length,1);
});
test('unbound ledger numbers cannot be claimed by a nonledger reservation',t=>{
  const {root,cmd}=setup(t);
  const db=new DatabaseSync(join(root,'t3-workflow.sqlite'));
  db.exec("CREATE TABLE tasks(task_id TEXT,canonical_key TEXT,owner TEXT,created_at INTEGER);INSERT INTO tasks VALUES('T3-001','ledger',null,1)");
  cmd('backfill');
  for(const key of ['ledger','T3-001'])assert.throws(()=>cmd('reserve',{key,owner:'wrong'}));
  db.prepare("UPDATE tasks SET owner=?").run(JSON.stringify({thread_id:'right'}));db.close();
  cmd('backfill');
  assert.equal(cmd('lookup',{key:'ledger'}).owner,'right');
});
test('a ledger registration supersedes even an earlier provisional owner',t=>{
  const {root,cmd,resolve}=setup(t);
  const first=cmd('reserve',{key:'job',owner:'a'});
  const db=new DatabaseSync(join(root,'t3-workflow.sqlite'));
  db.exec("CREATE TABLE tasks(task_id TEXT,canonical_key TEXT,owner TEXT,created_at INTEGER); INSERT INTO tasks VALUES('T3-123','job',null,1)");
  cmd('backfill');
  assert.throws(()=>resolve({task_id:'job'}));
  assert.throws(()=>cmd('reserve',{key:'job',owner:'a'}));
  db.prepare('UPDATE tasks SET owner=?').run(JSON.stringify({thread_id:'b'}));db.close();
  cmd('backfill');
  assert.equal(resolve({owner_thread_id:'b',task_id:'T3-123'}).task_number,first.task_number);
  assert.throws(()=>resolve({task_id:'job'}));
});

test('public task numbers cannot be reserved, backfilled or projected as new keys while historical rows remain readable',t=>{
  const abConfig={project_id:'p',task_prefix:'AB',task_number_cutover:'2026-12-01T00:00:00Z'};
  const {root,cmd,resolve}=setup(t,abConfig);
  const owned=cmd('reserve',{key:'canon:owned',owner:'a'});
  const unbound=cmd('reserve',{key:'canon:unbound'});
  assert.equal(owned.task_number,'AB-1');
  assert.equal(unbound.task_number,'AB-2');

  // Same/unbound owner gets canonical hint; other owner does not leak canonical key.
  assert.throws(()=>cmd('reserve',{key:'AB-1',owner:'a'}),/use canonical key "canon:owned"/);
  assert.throws(()=>cmd('reserve',{key:'ab-1',owner:'a'}),/use canonical key "canon:owned"/);
  assert.throws(()=>cmd('reserve',{key:'AB-2',owner:'b'}),/use canonical key "canon:unbound"/);
  assert.throws(()=>cmd('reserve',{key:'AB-1',owner:'other'}),err=>{
    assert.match(err.message,/belongs to another owner/);
    assert.doesNotMatch(err.message,/canon:owned/);
    return true;
  });

  // Leading zeros, zero, unknown and unsafe-integer labels all fail closed without canonical suggestion.
  for(const bad of ['AB-01','AB-0','AB-9999','AB-99999999999999999999']){
    assert.throws(()=>cmd('reserve',{key:bad,owner:'a'}),/supply the canonical task key/);
  }

  // Non-matching prefixes and compound keys remain accepted.
  assert.equal(cmd('reserve',{key:'CD-2',owner:'a'}).key,'CD-2');
  assert.equal(cmd('reserve',{key:'EXT-4060',owner:'a'}).key,'EXT-4060');
  assert.equal(cmd('reserve',{key:'AB-1:subtask',owner:'a'}).key,'AB-1:subtask');

  // Backfill and ledger projection reject new public-label keys.
  assert.throws(()=>cmd('backfill',{goals:[{key:'AB-1',owner:'a'}]}),/use canonical key "canon:owned"/);
  assert.throws(()=>numberLedgerTask(root,abConfig,{task_id:'T3-900',canonical_key:'AB-1',owner:{thread_id:'a'}}),
    /use canonical key "canon:owned"/);

  // Pre-existing historical public-label rows stay readable and survive backfill, while direct reserve still blocks them
  // and chained public-label rows do not suggest another public label.
  const db=new DatabaseSync(join(root,'task-numbers.sqlite'));
  db.prepare('INSERT INTO numbers(n,key,legacy,owner) VALUES(?,?,?,?)').run(50,'AB-1',null,'a');
  db.close();
  assert.equal(cmd('lookup',{task_number:'AB-50'}).key,'AB-1');
  assert.equal(cmd('list').some(r=>r.task_number==='AB-50'&&r.key==='AB-1'),true);
  assert.equal(resolve({task_id:'AB-1'}).task_number,'AB-50');
  assert.equal(cmd('backfill',{goals:[{key:'AB-1',owner:'a'}]}).goals,1);
  assert.throws(()=>cmd('reserve',{key:'AB-1',owner:'a'}),/use canonical key "canon:owned"/);
  assert.throws(()=>cmd('reserve',{key:'AB-50',owner:'a'}),err=>{
    assert.match(err.message,/supply the canonical task key/);
    assert.doesNotMatch(err.message,/use canonical key "AB-1"/);
    return true;
  });
});
