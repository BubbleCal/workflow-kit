// Evidence checks only. T3 and the existing project dispatcher own every effect.
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const nonempty = x => typeof x==='string' && !!x.trim();
const need = (condition,reason) => { if(!condition) throw Error(reason); };
const failure = /\b(?:invalid_wire|unsupported_sequence|failed|failing|failure|broken|regression detected|missing required|unable to (?:capture|restore|parse|replay)|not (?:being )?(?:recorded|captured|collected))\b|失败|故障|仍有问题|仍未(?:修|采|记录|恢复)|(?:数据|证据|盘口|采集|记录).{0,16}(?:缺失|未采到|无法还原|没有采到)|(?:无法|未能)(?:采集|还原|回放|解析)|验收(?:未通过|不通过)|出现.{0,20}错误|已确认.{0,18}(?:缺陷|回退)/iu;
const waiting = /明[天晚]|下一(?:场|次|轮)|再等|等(?:待)?.{0,20}(?:归档|复核|新样本)|wait until|next (?:sample|window|cycle)/iu;
const states = new Set(['failed','missing','passed','pending']);

function containsOccurrence(text,value){
  const source=text.normalize('NFKC'),key=value.normalize('NFKC');
  for(let at=source.indexOf(key);at!==-1;at=source.indexOf(key,at+1)){
    if(/[a-z0-9_]/i.test(key[0])&&/[a-z0-9_]/i.test(source[at-1]??''))continue;
    if(/[a-z0-9_]/i.test(key.at(-1))&&/[a-z0-9_]/i.test(source[at+key.length]??''))continue;
    return true;
  }
  return false;
}

export function outcomesOf(input){
  const lists=[input.repair_outcomes,input.outcomes].filter(x=>x!==undefined)
    .map(x=>typeof x==='string'?JSON.parse(x):x);
  need(lists.every(x=>Array.isArray(x)&&hash(x)===hash(lists[0])),'Conflicting outcome representations');
  return lists[0]??[];
}

function findings(project,input) {
  const {text,source='draft'}=input;
  const outcomes=outcomesOf(input);
  need(nonempty(project)&&nonempty(text)&&Array.isArray(outcomes),'Expected project, text and optional outcomes');
  const results=[],seen=new Set();
  function add(key,kind,outcome) {
    const id=hash([project,source,key]);
    if(!seen.has(id))results.push({id,kind,outcome,line:key[1]});
    seen.add(id);
  }
  for(const [i,line] of text.normalize('NFKC').split(/\r?\n/u).entries()){
    if(failure.test(line))add([i,line.trim()],'check_failure');
  }
  for(const x of outcomes){
    need(nonempty(x?.id)&&states.has(x.status),'Invalid required outcome');
    if(x.status==='failed'||x.status==='missing')add(['outcome',x.id],'failed_outcome',x.id);
  }
  return results;
}

function disposition(project,signal,entry,sourceText) {
  const missing={id:signal.id,status:'unowned',action:'verify_and_route_now'};
  if(!entry)return missing;
  const {status,reason,evidence,occurrence}=entry;
  need([reason,evidence,occurrence].every(nonempty),'Disposition needs occurrence, reason and independent evidence reference');
  const base={id:signal.id,status,occurrence:hash([project,occurrence]),evidence:hash(evidence)};
  const subject=signal.line??sourceText;
  need(signal.outcome?signal.outcome===occurrence:containsOccurrence(subject,occurrence),
    'Occurrence must identify this source event');
  if(['queued','unknown','claimed'].includes(status))return {...base,action:'reconcile_original_no_resend'};
  if(status==='not_failure'){
    need(signal.kind!=='failed_outcome','Required failure cannot be dismissed');
    return {...base,action:'reviewed'};
  }
  if(['hold','blocked'].includes(status)){
    need(nonempty(entry.actor)&&nonempty(entry.unlock)&&
      ['human_stop','scope','permission','safety','capacity','technical','external'].includes(entry.basis),
      'Specify the actual constraint, actor and release condition');
    need(!waiting.test(entry.unlock)||entry.basis==='human_stop',
      'A future sample alone cannot block diagnosis');
    return {...base,action:'preserve_constraint'};
  }
  if(status==='resolved'){
    need(nonempty(entry.verification)&&entry.verification!==evidence,'Separate verification required');
    return {...base,action:'verified'};
  }
  need(status==='started','Unknown repair disposition');
  const {read,owner,runId,workItemId}=entry;
  const t=read?.thread;
  const run=read?.recentRuns?.find(x=>x.runId===runId);
  const item=read?.items?.find(x=>x.itemId===workItemId);
  need([owner,runId,workItemId].every(nonempty)&&t?.projectId===project&&t.threadId===owner&&
    t.settled===false&&t.archived===false&&t.latestRunId===runId&&run?.status==='running'&&
    t.activeRunId===runId&&Number.isFinite(Date.parse(run.startedAt)),'Reconcile actual active repair owner and run');
  need(item?.runId===runId&&item.sourceThreadId===owner&&item.visibility==='local'&&
    ['command_execution','file_change'].includes(item.type)&&
    !/t3_thread_(?:send|launch)|delegate_task|queuedRunId|\b(?:dispatch|delivery|queued|acknowledged)\b/i.test(item.text)&&
    ['running','completed'].includes(item.status)&&item.textTruncated===false&&nonempty(item.text)&&
    item.text.includes(entry.workExcerpt)&&nonempty(entry.workExcerpt)&&
    containsOccurrence(item.text,occurrence),'Missing occurrence-specific investigation or repair action');
  return {...base,owner,runId,workItemId,action:'track_repair'};
}

// A disposition is never a dispatch permission or acceptance of a product change.
export function check(project,input){
  const results=findings(project,input);
  const receipts=new Map();
  for(const d of input.dispositions??[]){
    need(results.some(x=>x.id===d.id)&&!receipts.has(d.id),'Foreign, stale or duplicate disposition');
    receipts.set(d.id,d);
  }
  const issues=results.map(x=>disposition(project,x,receipts.get(x.id),input.text));
  const ok=issues.every(x=>['reviewed','verified','track_repair','preserve_constraint'].includes(x.action));
  return {ok,issues,acceptance:false,automatic_dispatch:false};
}

// Supply forward t3_thread_read pages with their original afterPosition arguments.
// A cursor is conservative: no checkpoint jump over an unresolved candidate or partial page.
export function audit(project,input){
  const {threadId,afterPosition,throughPosition,pages}=input;
  const pos=x=>Number.isSafeInteger(x)&&x>=-1;
  need(nonempty(project)&&nonempty(threadId)&&pos(afterPosition)&&pos(throughPosition)&&
    throughPosition>=afterPosition&&Array.isArray(pages)&&pages.length,'Invalid audit range');
  let cursor=afterPosition,count=0;
  const candidates=[],gaps=[],seen=new Set();
  for(const page of pages){
    const t=page.thread;
    need(t?.threadId===threadId&&t.projectId===project&&t.relationshipToParent!=='subagent'&&!t.readOnly,
      'Expected the original project and top-level conversation');
    if(page.afterPosition!==cursor||!Array.isArray(page.items)){gaps.push('page_gap');break;}
    for(const m of page.items){
      if(!pos(m.position)||m.position<=cursor){gaps.push('position_gap');break;}
      if(m.position>throughPosition)break;
      cursor=m.position;
      if(m.visibility==='inherited'||m.visibility==='synthetic')continue;
      if(!['user_message','assistant_message','notification'].includes(m.type))continue;
      if(m.sourceThreadId!==threadId||m.textTruncated!==false||typeof m.text!=='string'||
          !nonempty(m.itemId??m.messageId)||['pending','running','waiting'].includes(m.status)){
        gaps.push('incomplete_item');break;
      }
      if(!m.text.trim())continue;
      const source=[threadId,m.position,m.itemId??m.messageId];
      count++;
      const extra=(input.observations??[]).filter(x=>x.position===m.position);
      for(const x of extra)seen.add(x);
      const signals=findings(project,{text:m.text,source,outcomes:extra});
      if(!signals.length&&waiting.test(m.text))signals.push({id:hash([project,source,'wait']),kind:'check_wait'});
      for(const signal of signals){
        const ds=(input.dispositions??[]).filter(x=>x.id===signal.id);
        need(ds.length<=1,'Duplicate audit disposition');
        const result=disposition(project,signal,ds[0],m.text);
        candidates.push({...result,position:m.position,itemId:source[2],kind:signal.kind});
      }
    }
    if(gaps.length||cursor===throughPosition)break;
    if(page.nextPosition!==cursor||!page.items.length){gaps.push('cursor_gap');break;}
  }
  if(cursor!==throughPosition)gaps.push('boundary_not_reached');
  if((input.observations??[]).some(x=>!seen.has(x)))gaps.push('missing_observation_source');
  const prior=input.unresolvedIds??[];
  if(!Array.isArray(prior)||prior.some(id=>!candidates.some(x=>x.id===id)))gaps.push('unreconciled_previous_finding');
  const complete=gaps.length===0;
  const open=candidates.filter(x=>['unowned','unknown','claimed','queued'].includes(x.status));
  const ok=complete&&!open.length;
  const unresolvedIds=[...new Set([...open.map(x=>x.id),...(!complete&&Array.isArray(prior)?prior:[])])];
  return {ok,complete,gaps,messages:count,candidates,unresolved:unresolvedIds.length,unresolvedIds,
    safeCursor:ok?throughPosition:afterPosition,automatic_dispatch:false};
}

function context(config,fields){
  const {owner_thread_id,task_id,event_key,summary}=fields;
  need([config.project_id,owner_thread_id,task_id,event_key,summary].every(nonempty),'Missing repair report identity');
  const text=[fields.title,fields.background,summary].filter(nonempty).join('\n');
  const outcomes=outcomesOf(fields);
  return {text,outcomes,source:[owner_thread_id,task_id,event_key,hash(text)]};
}

export function checkReport(root,config,fields){
  if(config.features?.repair_check?.enabled!==true)return {ok:true,enabled:false};
  const input=context(config,fields);
  const result=check(config.project_id,input);
  const id=fields.repair_ref;
  if(!id)return result;
  need(/^[a-f0-9]{64}$/.test(id),'Invalid repair receipt');
  const receipt=JSON.parse(readFileSync(join(root,'repair-evidence',id+'.json'),'utf8'));
  need(hash(receipt)===id&&receipt.binding===hash([config.project_id,input])&&receipt.result?.ok===true,
    'Stale or mismatched repair receipt');
  return receipt.result;
}

export function repairCommand(root,config,stage,input){
  const project=config.project_id;
  if(stage==='sweep')return sweep(project,input);
  if(stage==='audit')return audit(project,input);
  if(stage==='stop')return check(project,input);
  if(stage==='accept')return checkReport(root,config,input);
  need(stage==='record','Expected stop, audit, record or accept');
  const supplied=outcomesOf(input);
  const fields=input.fields;
  if((fields.outcomes!==undefined||fields.repair_outcomes!==undefined)&&
     (input.outcomes!==undefined||input.repair_outcomes!==undefined))
    need(hash(supplied)===hash(outcomesOf(fields)),'Conflicting report outcomes');
  const ctx=context(config,{...fields,outcomes:input.outcomes??input.repair_outcomes??fields.outcomes});
  const result=check(project,{...ctx,dispositions:input.dispositions});
  if(!result.ok)return result;
  const receipt={binding:hash([project,ctx]),result};
  const id=hash(receipt),dir=join(root,'repair-evidence');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const path=join(dir,id+'.json');
  try{writeFileSync(path,JSON.stringify(receipt),{flag:'wx',mode:0o600});}
  catch(e){if(e.code!=='EEXIST'||hash(JSON.parse(readFileSync(path,'utf8')))!==id)throw e;}
  return {...result,repair_ref:id};
}

// Inventory completeness is independent of the project ledger. Select by
// list update time only for coverage, never as the age of an unresolved wait.
export function sweep(project,{inventory,windows,since,cursors={}}){
  need(nonempty(project)&&Array.isArray(inventory)&&inventory.length&&Array.isArray(windows)&&
    Number.isFinite(Date.parse(since)),'Expected project inventory, windows and previous UTC cutoff');
  const threads=new Map(),gaps=[],checked=[],required=new Map();
  const total=inventory[0].total;
  let next=0;
  for(const p of inventory){
    need(p.projectId===project&&p.cursor===next&&next!==null&&Number.isSafeInteger(total)&&total>=0&&
      p.total===total&&Array.isArray(p.threads),'Broken project inventory');
    for(const row of p.threads){
      need(row.projectId===project&&nonempty(row.threadId)&&!threads.has(row.threadId)&&
        Number.isFinite(Date.parse(row.updatedAt)),'Invalid or duplicate project owner');
      threads.set(row.threadId,row);
      if(row.relationshipToParent==='subagent'||row.readOnly)continue;
      if(Date.parse(row.updatedAt)>=Date.parse(since)||cursors[row.threadId]?.unresolved||cursors[row.threadId]?.unresolvedIds?.length)
        required.set(row.threadId,row);
    }
    next=p.nextCursor;
  }
  if(next!==null||threads.size!==total)gaps.push('incomplete_inventory');
  for(const [id,state] of Object.entries(cursors)){
    if((state.unresolved||state.unresolvedIds?.length)&&!required.has(id))gaps.push(id);
  }
  for(const win of windows){
    const row=required.get(win.threadId);
    need(row&&win.afterPosition===(cursors[row.threadId]?.position??-1),'Unexpected, repeated or skipped window');
    required.delete(row.threadId);
    const head=win.head;
    if(head?.thread?.threadId!==row.threadId||head.thread.projectId!==project||
       !Number.isSafeInteger(row.itemCount)||!Number.isSafeInteger(head.thread.itemCount)||head.thread.itemCount<row.itemCount||head.thread.latestRunId!==row.latestRunId||
       head.items?.at(-1)?.position!==win.throughPosition||
       head.items.at(-1).textTruncated||head.items.at(-1).status==='running'){
      gaps.push(row.threadId);continue;
    }
    const last=head.items.at(-1);
    const boundary=win.pages.flatMap(p=>p.items).find(x=>x.position===win.throughPosition);
    if(win.throughPosition>win.afterPosition&&(!boundary||
      ['itemId','messageId','runId','text','type','status','visibility','sourceThreadId'].some(k=>last[k]!==boundary[k]))){
      gaps.push(row.threadId);continue;
    }
    const prior=cursors[row.threadId];
    if(prior?.unresolved&&!prior.unresolvedIds?.length){gaps.push(row.threadId);continue;}
    const result=audit(project,{...win,unresolvedIds:prior?.unresolvedIds??win.unresolvedIds});
    checked.push({threadId:row.threadId,...result});
    if(!result.complete)gaps.push(row.threadId);
  }
  gaps.push(...required.keys());
  return {ok:!gaps.length&&checked.every(x=>x.ok),complete:!gaps.length,gaps,
    total,checked,automatic_dispatch:false};
}
