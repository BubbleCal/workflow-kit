// Project-local public labels. No queue state, scheduling, grants or task payloads.
import {DatabaseSync} from 'node:sqlite';
import {existsSync,chmodSync,readFileSync} from 'node:fs';
import {join,basename} from 'node:path';

const requireValue=(ok,msg)=>{if(!ok)throw Error(msg);};
const valid=x=>typeof x==='string'&&!!x.trim()&&x===x.trim()&&!x.includes('\0');
const configuredPrefix=config=>typeof config?.task_prefix==='string'&&/^[A-Z]{2}$/.test(config.task_prefix)?config.task_prefix:null;
const isPublicTaskNumberKey=(prefix,key)=>typeof key==='string'&&new RegExp('^'+prefix+'-[0-9]+$','i').test(key);
function parsePositivePublicLabelNumber(prefix,key){
  if(typeof key!=='string'||!new RegExp('^'+prefix+'-[1-9][0-9]*$','i').test(key))return null;
  const n=Number(key.slice(3));
  return Number.isSafeInteger(n)?n:null;
}
function formatPublicTaskNumberMessage(prefix,key,owner,ref,{forQuality=false}={}){
  if(ref&&owner&&ref.owner&&ref.owner!==owner){
    return `Public task number ${key} is not a canonical task key and belongs to another owner; look up your task with t3 task-number --op lookup.`;
  }
  if(forQuality&&ref?.legacy&&!isPublicTaskNumberKey(prefix,ref.legacy)){
    if(!owner||ref.owner===owner){
      return `Public task number ${key} is not a canonical task key; use bound ledger task_id "${ref.legacy}" (canonical key: "${ref.key}").`;
    }
    return `Public task number ${key} refers to unbound ledger task "${ref.legacy}"; bind its owner first, then use task_id "${ref.legacy}".`;
  }
  if(ref&&!isPublicTaskNumberKey(prefix,ref.key)&&(!owner||!ref.owner||ref.owner===owner)){
    return `Public task number ${key} is not a canonical task key; use canonical key "${ref.key}".`;
  }
  return `Public task number ${key} is not a canonical task key; supply the canonical task key (check t3 task-number --op lookup).`;
}
export function checkPublicTaskNumberKey(root,config,key,owner,{forQuality=false}={}){
  const prefix=configuredPrefix(config);
  if(!prefix||!isPublicTaskNumberKey(prefix,key))return null;
  let ref=null;
  const path=join(root,'task-numbers.sqlite');
  const n=parsePositivePublicLabelNumber(prefix,key);
  if(n!==null&&existsSync(path)){
    let db;
    try{
      db=new DatabaseSync(path,{readOnly:true});
      db.exec('PRAGMA busy_timeout=5000');
      const bound=db.prepare('SELECT project,prefix FROM identity WHERE singleton=1').get();
      if(bound?.project===config.project_id&&bound?.prefix===prefix){
        ref=db.prepare('SELECT key,legacy,owner FROM numbers WHERE n=?').get(n)??null;
      }
    }catch{}finally{try{db?.close();}catch{}}
  }
  return {code:'task_id_is_public_task_number',message:formatPublicTaskNumberMessage(prefix,key,owner,ref,{forQuality})};
}
export function taskPrefix(config){
  const provided=config.task_prefix;
  if(provided!==undefined){
    requireValue(typeof provided==='string'&&/^[A-Z]{2}$/.test(provided),'task_prefix must be two uppercase ASCII letters');
    return provided;
  }
  const name=config.project_name||basename(config.project_root||'');
  const words=name.replace(/([a-z])([A-Z])/g,'$1 $2').match(/[A-Za-z]+/g)??[];
  const key=words.join('').toLowerCase();
  const selected=({lancedb:'LD',polymarket:'PM',invest:'IV',personalapps:'PA',osscontributions:'OC',osshub:'OC'})[key];
  const result=selected??(words.length>=2?words[0][0]+words[1][0]:key.slice(0,2)).toUpperCase();
  requireValue(/^[A-Z]{2}$/.test(result),'Specify task_prefix for this project');
  return result;
}

function businessRows(root,project){
  const path=join(root,'t3-workflow.sqlite');
  if(!existsSync(path))return [];
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    db.exec('PRAGMA busy_timeout=5000');
    return db.prepare('SELECT task_id,canonical_key,owner,created_at FROM tasks ORDER BY created_at,task_id').all().map(r=>{
      const owner=JSON.parse(r.owner??'null');
      requireValue(!owner?.project_id||owner.project_id===project,'Foreign ledger owner');
      return {key:r.canonical_key,legacy:r.task_id,owner:owner?.thread_id};
    });
  } finally {db.close();}
}

function index(root,config,fn){
  const project=config.project_id,prefix=taskPrefix(config);
  requireValue(valid(project),'Project ID required');
  const path=join(root,'task-numbers.sqlite');
  const db=new DatabaseSync(path);
  try{
    chmodSync(path,0o600);
    db.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE IF NOT EXISTS identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),project TEXT,prefix TEXT);
      CREATE TABLE IF NOT EXISTS numbers(n INTEGER PRIMARY KEY CHECK(n>0),key TEXT NOT NULL UNIQUE,legacy TEXT UNIQUE,owner TEXT);
      CREATE INDEX IF NOT EXISTS owner_number ON numbers(owner);`);
    db.prepare('INSERT OR IGNORE INTO identity VALUES (1,?,?)').run(project,prefix);
    const bound=db.prepare('SELECT * FROM identity').get();
    requireValue(bound.project===project&&bound.prefix===prefix,'Number index belongs to another project or prefix');
    const label=n=>prefix+'-'+n;
    const present=r=>r&&({task_number:label(r.n),key:r.key,legacy_id:r.legacy,owner:r.owner});
    const get=k=>db.prepare('SELECT * FROM numbers WHERE key=? OR legacy=?').get(k,k);
    const byOwner=o=>db.prepare('SELECT * FROM numbers WHERE owner=? ORDER BY n').all(o);
    const byLabel=id=>{
      requireValue(valid(id)&&new RegExp('^'+prefix+'-[1-9][0-9]*$').test(id),'Wrong project or invalid task number');
      return db.prepare('SELECT * FROM numbers WHERE n=?').get(id.slice(3));
    };
    const assertNotPublicTaskNumberKey=(key,owner)=>{
      if(!isPublicTaskNumberKey(prefix,key))return;
      const n=parsePositivePublicLabelNumber(prefix,key);
      const ref=n===null?null:(db.prepare('SELECT key,legacy,owner FROM numbers WHERE n=?').get(n)??null);
      throw Error(formatPublicTaskNumberMessage(prefix,key,owner,ref));
    };
    function reserve({key,owner,legacy,previous_owner,successor_receipt}){
      requireValue(valid(key)&&(!owner||valid(owner))&&(!legacy||valid(legacy)),'Task key and optional owner required');
      const old=get(key);
      if(legacy){
        requireValue(!old||old.key===key&&(!old.legacy||old.legacy===legacy),'Conflicting canonical task');
        requireValue(!get(legacy)||get(legacy).n===old?.n,'Conflicting legacy task');
      }
      if(old&&legacy){
        // A pre-launch reservation can predate admission. The authenticated
        // ledger replaces any provisional binding, including with unbound.
        // A stale unbound read must not clear a later immutable ledger bind.
        if(!old.legacy||owner)
          db.prepare('UPDATE numbers SET owner=?,legacy=? WHERE n=?').run(owner||null,legacy,old.n);
      }else if(old){
        if(old.legacy&&owner)requireValue(old.owner===owner,'Use authoritative ledger owner binding');
        if(owner&&old.owner&&old.owner!==owner){
          requireValue(!old.legacy,'Ledger transfers must use the original ledger binding');
          requireValue(previous_owner===old.owner&&valid(successor_receipt),'Changed owner requires a verified successor receipt');
        }
        if(owner)db.prepare('UPDATE numbers SET owner=? WHERE n=?').run(owner,old.n);
      }else{
        assertNotPublicTaskNumberKey(key,owner);
        const preferred=legacy?.match(/^T3-0*([1-9]\d*)$/)?.[1];
        const n=preferred&&Number.isSafeInteger(Number(preferred))&&!db.prepare('SELECT 1 FROM numbers WHERE n=?').get(preferred)
          ?Number(preferred):null;
        db.prepare('INSERT INTO numbers(n,key,legacy,owner) VALUES(?,?,?,?)').run(n,key,legacy||null,owner||null);
      }
      return present(get(key));
    }
    const result=fn({reserve,byOwner,byLabel,get,present,assertNotPublicTaskNumberKey,all:()=>db.prepare('SELECT * FROM numbers ORDER BY n').all()});
    db.exec('COMMIT');
    return result;
  }finally{db.close();}
}

export function numberCommand(root,config,op,input={}){
  requireValue(config.task_prefix&&config.project_id===input.project_id,'Expected configured project_id and task_prefix');
  return index(root,config,({get,byOwner,byLabel,present,reserve,assertNotPublicTaskNumberKey,all})=>{
    if(op==='reserve'){
      requireValue(valid(input.key)&&!input.legacy,'Use a canonical task key');
      assertNotPublicTaskNumberKey(input.key,input.owner);
      if(/^T3-\d+$/.test(input.key))requireValue(get(input.key)?.legacy===input.key,'Bind the original ledger task first');
      return reserve({...input,legacy:undefined});
    }
    if(op==='lookup'){
      if(input.task_number)return present(byLabel(input.task_number))??null;
      if(input.key)return present(get(input.key))??null;
      requireValue(valid(input.owner),'Lookup requires a number, key or owner');
      return {candidates:byOwner(input.owner).map(present)};
    }
    if(op==='list')return all().map(present);
    requireValue(op==='backfill','Expected reserve, lookup, list or backfill');
    const ledger=businessRows(root,config.project_id);
    const {threads=[],goals=[],schedules=[]}=input;
    for(const l of ledger)reserve(l);
    for(const g of goals)reserve({key:g.key,owner:g.owner});
    for(const s of schedules){
      requireValue(s.projectId===config.project_id&&valid(s.scheduledTaskId),'Invalid project schedule');
      reserve({key:'schedule:'+s.scheduledTaskId});
    }
    const cutoff=Date.parse(config.task_number_cutover);
    const pending=all().some(x=>!x.owner&&!x.key.startsWith('schedule:')&&
      !goals.some(g=>g.key===x.key&&!g.owner&&['lead','kill','done'].includes(g.state)));
    const gaps=[];
    for(const t of [...threads].sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.threadId.localeCompare(b.threadId))){
      requireValue(t.projectId===config.project_id&&valid(t.threadId),'Foreign or invalid thread');
      if(t.relationshipToParent==='subagent'||t.readOnly||byOwner(t.threadId).length)continue;
      if(!(Date.parse(t.createdAt)<cutoff)||pending&&t.createdBy==='agent'){
        gaps.push(t.threadId);continue;
      }
      reserve({key:'thread:'+t.threadId,owner:t.threadId});
    }
    return {count:all().length,gaps,ledger:ledger.length,goals:goals.length,threads:threads.length};
  });
}

export function numberLedgerTask(root,config,task){
  if(!task||!config.task_prefix)return task;
  const entry=index(root,config,({reserve})=>reserve({key:task.canonical_key,legacy:task.task_id,owner:task.owner?.thread_id}));
  return {...task,task_number:entry.task_number};
}

export function resolveNumber(root,config,fields){
  if(!config.task_prefix)return {};
  return index(root,config,({get,byLabel,byOwner,present})=>{
    const owner=fields.owner_thread_id;
    requireValue(valid(owner)&&valid(fields.task_id),'Missing owner or task identity');
    const exact=get(fields.task_id);
    if(/^T3-\d+$/.test(fields.task_id))requireValue(exact?.legacy===fields.task_id,'Unbound legacy ID');
    const selected=fields.task_number?byLabel(fields.task_number):null;
    requireValue(!fields.task_number||selected&&(!exact||selected.n===exact.n),'Task number mismatch');
    const match=selected??exact;
    requireValue(match&&match.owner===owner,'Reserve and bind this task first. Supply its task_number when the owner has multiple assignments.');
    return {task_number:present(match).task_number};
  });
}
