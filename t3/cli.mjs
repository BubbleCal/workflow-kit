import {domainProfile, decisionGates, roleBindings} from './domain-profile.mjs';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, resolve, join} from 'node:path';

export const STANDARD_ROLES=['main','decision_report_inbox'];

export async function t3Main(args,{output=v=>process.stdout.write(JSON.stringify(v,null,2)+'\n')}={}){
  const command=args[0],option=name=>{const i=args.indexOf('--'+name);return i<0?undefined:args[i+1];};
  const multiOption=name=>{const out=[];for(let i=0;i<args.length;i++)if(args[i]==='--'+name&&args[i+1]!==undefined)out.push(args[i+1]);return out;};
  if(command==='task-number'){
    const instance=option('instance'),op=option('op'),file=option('file');
    if(!instance||!op)throw Error('Use t3 task-number --instance <root> --op reserve|lookup|list|backfill');
    const root=resolve(instance);
    const config=JSON.parse(readFileSync(join(root,'t3-workflow.json'),'utf8'));
    const {numberCommand}=await import('./task-number.mjs');
    const input=file?JSON.parse(readFileSync(file==='-'?0:resolve(file),'utf8')):
      {project_id:config.project_id,key:option('key'),owner:option('owner'),task_number:option('number')};
    output(numberCommand(root,config,op,input));return;
  }
  if(command==='repair-check'){
    const instance=option('instance'),file=option('file');
    if(!instance||!file)throw Error('Use t3 repair-check --stage stop|record|accept|audit|sweep --instance <root> --file <input.json|->');
    const root=resolve(instance);
    const {repairCommand}=await import('./repair.mjs');
    const config=JSON.parse(readFileSync(join(root,'t3-workflow.json'),'utf8'));
    const input=JSON.parse(readFileSync(file==='-'?0:resolve(file),'utf8'));
    const result=repairCommand(root,config,option('stage'),input);
    if(option('stage')==='accept'&&config.task_prefix){
      const {resolveNumber}=await import('./task-number.mjs');
      try { Object.assign(result,resolveNumber(root,config,input)); }
      catch(error){ result.ok=false; result.error=error.message; }
    }
    output(result);
    if(!result.ok)process.exitCode=2;
    return;
  }
  if(command==='init'){
    const instance=option('instance'),file=option('file');
    if(!instance||!file)throw Error('Use t3 init --instance <root> --file <spec.json>');
    const {initInstance}=await import('./init.mjs');
    output(initInstance(resolve(instance),JSON.parse(readFileSync(resolve(file),'utf8'))));return;
  }
  if(command==='init-general'){
    const instance=option('instance'),file=option('file');
    if(!instance||!file)throw Error('Use t3 init-general --instance <root> --file <spec.json>');
    const {initGeneral}=await import('./init-general.mjs');
    output(initGeneral(resolve(instance),JSON.parse(readFileSync(resolve(file),'utf8'))));return;
  }
  if(command==='inbox-replay'){
    const instance=option('instance'),renderOut=option('render-out'),lang=option('lang')??'auto';
    if(!instance)throw Error('Use t3 inbox-replay --instance <root> [--render-out <cards.html>] [--lang auto|zh|en]');
    const {replayInbox,buildReplayBatchSpec}=await import('./inbox-replay.mjs');
    const result=replayInbox(JSON.parse(readFileSync(join(resolve(instance),'decision-inbox.json'),'utf8')));
    if(renderOut){
      const spec=buildReplayBatchSpec(result);
      if(spec){
        const {renderBatchCardsHtml}=await import('./inbox-batch-cards.mjs');
        const rendered=renderBatchCardsHtml(spec,{lang,reserveReplay:true});
        const outPath=resolve(renderOut);
        mkdirSync(dirname(outPath),{recursive:true});
        writeFileSync(outPath,rendered.html,'utf8');
        const {html:_html,...meta}=rendered;
        output({...result,rendered:{...meta,out_path:outPath}});return;
      }
      output({...result,rendered:null});return;
    }
    output(result);return;
  }
  if(command==='inbox-check-web-cards'){
    const instance=option('instance'),file=option('file'),out=option('out');
    if(!instance || (out && !file))throw Error('Use t3 inbox-check-web-cards --instance <root> [--file <proposed.json> --out <new-file>] [--final-batch [--exclusions <file>]]');
    const {checkWebCards}=await import('./web-card-intake.mjs');
    const live=JSON.parse(readFileSync(join(resolve(instance),'decision-inbox.json'),'utf8'));
    const proposed=file?JSON.parse(readFileSync(resolve(file),'utf8')):null;
    if(file && !proposed)throw Error('Expected a proposed inbox');
    const {report,candidate}=checkWebCards(live,proposed,{backfill:args.includes('--backfill')});
    const final=args.includes('--final-batch'), exclusions=option('exclusions');
    if(final && args.includes('--backfill') || (args.includes('--exclusions') && (!final || !exclusions)))
      throw Error('Use --final-batch [--exclusions <evidence.json>] separately from --backfill');
    if(final){
      const {checkFinalBatch}=await import('./final-batch.mjs');
      const read=(name,fallback)=>{
        const path=join(resolve(instance),name);
        return existsSync(path)?JSON.parse(readFileSync(path,'utf8')):fallback;
      };
      const config=read('t3-workflow.json',{}).features?.hub_inbox_batch_cards;
      report.final_batch=checkFinalBatch(live,candidate,{
        config,state:read('web-submission-state.json',{claims:{}}),
        exclusions:exclusions?JSON.parse(readFileSync(resolve(exclusions),'utf8')):[]
      });
      if(!report.final_batch.ok){
        report.ok=false;
        report.blockers.push({event_key:'active_batch',issues:report.final_batch.issues});
      }
    }else if(proposed && live.active_batch?.some(x=>
      !candidate.active_batch?.some(y=>y.event_key===x.event_key))){
      report.warnings.push({event_key:'active_batch',issues:['intermediate_only_check_final_batch_before_display']});
    }
    if(out && report.ok)writeFileSync(resolve(out),JSON.stringify(candidate,null,2)+'\n',{flag:'wx',mode:0o600});
    output(report);
    if(!report.ok)process.exitCode=1;
    return;
  }
  if(command==='inbox-render-batch'){
    const file=option('file'),out=option('out'),lang=option('lang')??'auto';
    if(!file)throw Error('Use t3 inbox-render-batch --file <cards.json> [--out <cards.html>] [--lang auto|zh|en] [--no-reserve-replay]');
    const {renderBatchCardsHtml}=await import('./inbox-batch-cards.mjs');
    const payload=JSON.parse(readFileSync(resolve(file),'utf8'));
    const res=renderBatchCardsHtml(payload,{lang,reserveReplay:!args.includes('--no-reserve-replay')});
    if(out){
      const outPath=resolve(out);
      mkdirSync(dirname(outPath),{recursive:true});
      writeFileSync(outPath,res.html,'utf8');
      const {html:_html,...meta}=res;
      output({...meta,out_path:outPath});
    }else{
      output(res);
    }
    return;
  }
  if(command==='inbox-parse-batch-reply'){
    const instance=option('instance'),batchFile=option('batch-file'),reply=option('reply');
    if((!instance&&!batchFile)||reply===undefined)throw Error('Use t3 inbox-parse-batch-reply (--instance <root> | --batch-file <batch.json>) --reply "<text>" [--no-reserve-replay]');
    const {parseBatchReply}=await import('./inbox-batch-cards.mjs');
    let activeBatch,reserveReplay=!args.includes('--no-reserve-replay');
    if(batchFile){
      const raw=JSON.parse(readFileSync(resolve(batchFile),'utf8'));
      activeBatch=Array.isArray(raw)?raw:raw.active_batch;
    }else{
      const root=resolve(instance);
      const inbox=JSON.parse(readFileSync(join(root,'decision-inbox.json'),'utf8'));
      activeBatch=inbox.active_batch;
      const wfPath=join(root,'t3-workflow.json');
      if(existsSync(wfPath)&&!args.includes('--no-reserve-replay')){
        const cfg=JSON.parse(readFileSync(wfPath,'utf8'));
        if(cfg?.features?.hub_inbox_clarity?.enabled===false)reserveReplay=false;
      }
    }
    const res=parseBatchReply(reply,activeBatch,{reserveReplay});
    if(res.action==='invalid')process.exitCode=2;
    output(res);return;
  }
  if(command==='inbox-top-up-plan'){
    const instance=option('instance'),batchSizeRaw=option('batch-size');
    if(!instance)throw Error('Use t3 inbox-top-up-plan --instance <root> [--batch-size <1..5>]');
    const {planBatchTopUp,DEFAULT_BATCH_SIZE}=await import('./inbox-batch-cards.mjs');
    const root=resolve(instance);
    const inbox=JSON.parse(readFileSync(join(root,'decision-inbox.json'),'utf8'));
    let enabled=true,batchSize=DEFAULT_BATCH_SIZE,autoTopUp=true,webEnabled=false;
    const wfPath=join(root,'t3-workflow.json');
    if(existsSync(wfPath)){
      const cfg=JSON.parse(readFileSync(wfPath,'utf8'));
      webEnabled=cfg?.authority?.web_command_center?.enabled===true;
      const bc=cfg?.features?.hub_inbox_batch_cards;
      if(bc&&typeof bc==='object'){
        if(bc.enabled===false)enabled=false;
        if(Number.isInteger(bc.batch_size))batchSize=bc.batch_size;
        if(bc.auto_top_up===false)autoTopUp=false;
      }
    }
    if(batchSizeRaw!==undefined){
      batchSize=Number(batchSizeRaw);
    }
    const plan=planBatchTopUp(inbox,{enabled,batchSize,autoTopUp});
    // A full chat batch must not bypass the web intake check. Keep the
    // slot plan and zero-reply replay independent of the presentation audit.
    if(webEnabled){
      const {checkWebCards}=await import('./web-card-intake.mjs');
      plan.web_card_check=checkWebCards(inbox).report;
    }
    output(plan);return;
  }
  if(command==='web-batch-claim'){
    const instance=option('instance'),file=option('file'),id=option('submission-id');
    const expiredOnly=args.includes('--expired-only');
    const flags=args.slice(1).filter(arg=>arg.startsWith('--'));
    if(!instance || instance.startsWith('--') || Boolean(file)===Boolean(id) || (file||id).startsWith('--') ||
       flags.length!==(expiredOnly?3:2) || args.length!==(expiredOnly?6:5))throw Error('Use t3 web-batch-claim --instance <root> (--submission-id <id> | --file <original.json>) [--expired-only]');
    const root=resolve(instance);
    let res;
    if(id){
      const {claimHubBatch}=await import('./web-batch-source.mjs');
      res=claimHubBatch(root,id,{expiredOnly});
    }else{
      const {claimWebBatch}=await import('./web-decision-batch.mjs');
      res=claimWebBatch(root,JSON.parse(readFileSync(resolve(file),'utf8')),{expiredOnly});
    }
    if(!res.ok)process.exitCode=2;
    output(res);return;
  }
  if(command==='web-batch-recheck'){
    const instance=option('instance'),submissionId=option('submission-id'),itemId=option('item-id'),file=option('file');
    if(!instance||!submissionId||!itemId||!file)throw Error('Use t3 web-batch-recheck --instance <root> --submission-id <id> --item-id <id> --file <concern.json>');
    const {requestDecisionRecheck}=await import('./web-decision-batch.mjs');
    const res=requestDecisionRecheck(resolve(instance),{submissionId,itemId,concern:JSON.parse(readFileSync(resolve(file),'utf8'))});
    if(!res.ok)process.exitCode=2;
    output(res);return;
  }
  if(command==='web-batch-answer'){
    const instance=option('instance'),submissionId=option('submission-id'),itemId=option('item-id'),file=option('file');
    if(!instance||!submissionId||!itemId||!file)throw Error('Use t3 web-batch-answer --instance <root> --submission-id <id> --item-id <id> --file <answer.json>');
    const answer=JSON.parse(readFileSync(resolve(file),'utf8'));
    if(!answer)throw Error('Missing answer card');
    const {recordWebForward}=await import('./web-decision-batch.mjs');
    const res=recordWebForward(resolve(instance),{submissionId,itemId,state:'nonterminal',answer,reason:'answered'});
    if(!res.ok)process.exitCode=2;
    output(res);return;
  }
  if(command==='web-batch-record-forward'){
    const instance=option('instance'),submissionId=option('submission-id'),itemId=option('item-id'),state=option('state');
    if(!instance||!submissionId||!itemId||!state)throw Error('Use t3 web-batch-record-forward --instance <root> --submission-id <id> --item-id <id> --state sending|forwarded|settled|nonterminal|skipped|conflict|inconclusive [--target-key <key>] [--target-thread <tid>] [--owner-message-id <mid>] [--reason <text>]');
    const {recordWebForward}=await import('./web-decision-batch.mjs');
    const res=recordWebForward(resolve(instance),{submissionId,itemId,state,targetKey:option('target-key')??null,targetThread:option('target-thread')??null,ownerMessageId:option('owner-message-id')??null,reason:option('reason')??null});
    if(!res.ok)process.exitCode=2;
    output(res);return;
  }
  if(command==='web-batch-ack'){
    const instance=option('instance'),ids=multiOption('submission-id');
    if(!instance||ids.length===0)throw Error('Use t3 web-batch-ack --instance <root> --submission-id <id> [--submission-id <id>...]');
    const {ackWebReceipts}=await import('./web-decision-batch.mjs');
    output(ackWebReceipts(resolve(instance),ids));return;
  }
  if(command==='ledger'){
    const instance=option('instance'),file=option('file');
    if(!instance||!file)throw Error('Use t3 ledger --instance <T3-native root> --file <operation.json>');
    const {runT3Ledger}=await import('./ledger.mjs');
    output(runT3Ledger(resolve(instance),JSON.parse(readFileSync(resolve(file),'utf8'))));return;
  }
  if(command==='quality-summary'){
    if(!option('instance'))throw Error('Use t3 quality-summary --instance <root>');
    const root=resolve(option('instance'));
    const {qualitySummary}=await import('./quality-challenge.mjs');
    output(qualitySummary(root,JSON.parse(readFileSync(join(root,'t3-workflow.json'),'utf8'))));return;
  }
  if(command==='quality-check'){
    const seen=new Set();
    for(let i=1;i<args.length;i+=2){
      const flag=args[i], value=args[i+1];
      if(!['--file','--stage','--revision','--instance'].includes(flag)||seen.has(flag)||!value||value.startsWith('--'))
        throw Error('Expected a single value for each of --file, --stage and optional --instance, --revision');
      seen.add(flag);
    }
    const file=option('file'),stage=option('stage'),revision=option('revision');
    if(!file||!stage)throw Error('Use t3 quality-check --stage brief|start|challenge|design|delivery|acceptance|feedback --file <quality.json> [--instance <root>] [--revision <artifact-id>]');
    const {checkQuality}=await import('./quality.mjs');
    const doc=JSON.parse(readFileSync(file==='-'?0:resolve(file),'utf8'));
    const instance=option('instance');
    let result;
    if(instance && stage!=='brief'){
      const root=resolve(instance);
      const config=JSON.parse(readFileSync(join(root,'t3-workflow.json'),'utf8'));
      const {qualityStep}=await import('./quality-challenge.mjs');
      result=qualityStep(root,config,doc,{stage,revision});
      if(result.ok&&stage==='start'&&config.task_prefix&&doc.task_id&&doc.owner_thread_id){
        const {numberCommand}=await import('./task-number.mjs');
        const number=numberCommand(root,config,'reserve',{project_id:config.project_id,
          key:doc.task_id,owner:doc.owner_thread_id});
        result.task_number=number.task_number;
      }
    }else{
      if(!['brief','design','delivery'].includes(stage))throw Error('Use --instance for a recorded quality stage');
      result=checkQuality(doc,{stage,revision});
    }
    if(!result.ok)process.exitCode=2;
    output(result);return;
  }
  if(command==='preflight-handoff'){
    for(let i=1;i<args.length;i++){
      const token=args[i];
      if(['--file','--task-type','--exempt-ticket','--instance','--workflow-config'].includes(token)){
        const val=args[i+1];
        if(!val||val.startsWith('--'))throw Error(`Option ${token} requires a value`);
      }
    }
    const file=option('file'),taskType=option('task-type')??'implementation';
    if(!file)throw Error('Use t3 preflight-handoff --file <handoff.txt> [--task-type implementation|research|exempt] [--instance <root> | --workflow-config <config.json>] [--exempt-ticket <ID>]');
    const {preflightHandoff,shouldEnforceIssueUpdated}=await import('../guards/handoff-preflight.mjs');
    const findUpWorkflowConfig=startDir=>{
      let cur=resolve(startDir);
      while(true){
        const direct=join(cur,'t3-workflow.json');
        if(existsSync(direct))return direct;
        const nested=join(cur,'.workflow','t3','t3-workflow.json');
        if(existsSync(nested))return nested;
        const parent=dirname(cur);
        if(parent===cur)return undefined;
        cur=parent;
      }
    };
    const instance=option('instance');
    if(instance && option('workflow-config'))throw Error('Use only one workflow instance');
    const explicitWf=option('workflow-config')??(instance?join(resolve(instance),'t3-workflow.json'):undefined);
    const wfFile=explicitWf??findUpWorkflowConfig(dirname(resolve(file)))??findUpWorkflowConfig(process.cwd());
    let config;
    let enforceIssueUpdated=false, reserveReplay=!args.includes('--no-reserve-replay');
    if(wfFile){
      const cfg=JSON.parse(readFileSync(resolve(wfFile),'utf8'));
      if(!cfg||typeof cfg!=='object'||Array.isArray(cfg))throw Error(`workflow-config must be a JSON object: ${wfFile}`);
      config=cfg;
      enforceIssueUpdated=shouldEnforceIssueUpdated(cfg);
      if(!args.includes('--no-reserve-replay')&&cfg.features?.hub_inbox_clarity?.enabled===false)reserveReplay=false;
    }
    if(args.includes('--enforce-issue-updated'))enforceIssueUpdated=true;
    if(args.includes('--no-enforce-issue-updated'))enforceIssueUpdated=false;
    const result=preflightHandoff(readFileSync(resolve(file),'utf8'),{
      taskType,
      exemptTickets:multiOption('exempt-ticket'),
      enforceIssueUpdated, reserveReplay
    });
    if(['completion','review_ready'].includes(result.kind)){
      if(wfFile&&config.task_prefix&&result.ok){
        const {resolveNumber}=await import('./task-number.mjs');
        try { Object.assign(result,resolveNumber(dirname(resolve(wfFile)),config,result.parsed)); }
        catch(error){
          result.ok=false;
          result.blockers.push({code:'task_number_required',message:error.message});
        }
      }
      if(wfFile&&config.features?.repair_check?.enabled===true&&result.ok){
        const {checkReport}=await import('./repair.mjs');
        try { result.repair=checkReport(dirname(resolve(wfFile)),config,result.parsed); }
        catch(error){result.repair={ok:false,error:error.message};}
        if(!result.repair.ok){
          result.ok=false;
          result.blockers.push({code:'repair_check_required',message:'Reconcile failed outcomes with t3 repair-check --stage record. Keep urgent blockers on their existing channel.'});
        }
      }
      const {qualityAcceptance}=await import('./quality-challenge.mjs');
      result.quality=wfFile
        ? qualityAcceptance(dirname(resolve(wfFile)),config,result.parsed,{service:taskType==='exempt'})
        : {ok:false,errors:['quality_instance_required']};
      if(!result.quality.ok){
        result.ok=false;
        for(const code of result.quality.errors)result.blockers.push({code,message:'Check the instance, assignment and revision per QUALITY_PLAYBOOK.md'});
      }
    }
    if(!result.ok)process.exitCode=2;
    output(result);return;
  }
  if(command==='pre-push'){
    for(let i=1;i<args.length;i++){
      const token=args[i];
      if(['--cwd','--base','--max-crates','--max-slots','--jobs','--lock-dir','--lock-timeout'].includes(token)){
        const val=args[i+1];
        if(!val||val.startsWith('--'))throw Error(`Option ${token} requires a value`);
      }
    }
    const {runPrePush}=await import('../guards/pre-push.mjs');
    const intOpt=(name,def)=>{const v=option(name);if(v===undefined)return def;const n=Number(v);if(!Number.isInteger(n)||n<1)throw Error(`--${name} must be an integer >= 1`);return n;};
    const floatOpt=(name,def)=>{const v=option(name);if(v===undefined)return def;const n=Number(v);if(!Number.isFinite(n)||n<0)throw Error(`--${name} must be a finite number >= 0`);return n;};
    const result=runPrePush({
      cwd:option('cwd')??'.',
      base:option('base')??'origin/main',
      maxCrates:intOpt('max-crates',6),
      maxSlots:intOpt('max-slots',2),
      jobs:intOpt('jobs',4),
      lockDir:option('lock-dir')??'/tmp',
      lockTimeoutSec:floatOpt('lock-timeout',1800),
      skipDoc:args.includes('--skip-doc'),
      skipPython:args.includes('--skip-python'),
      dryRun:args.includes('--dry-run')
    });
    if(!result.ok)process.exitCode=2;
    output(result);return;
  }
  if(command==='classify-ci'){
    const file=option('file');
    if(!file)throw Error('Use t3 classify-ci --file <checks.json> [--retired-pattern <regex>] [--vote-pattern <regex>] [--max-infra-retries <n>]');
    const {classifyCiChecks}=await import('../guards/ci-triage.mjs');
    const maxRetriesRaw=option('max-infra-retries');
    const maxInfraRetriesPerHead=maxRetriesRaw===undefined?2:Number(maxRetriesRaw);
    if(!Number.isInteger(maxInfraRetriesPerHead)||maxInfraRetriesPerHead<0)throw Error('--max-infra-retries must be a non-negative integer');
    const payload=JSON.parse(readFileSync(resolve(file),'utf8'));
    const result=classifyCiChecks(payload,{
      retiredPatterns:multiOption('retired-pattern'),
      votePatterns:multiOption('vote-pattern'),
      maxInfraRetriesPerHead
    });
    output(result);return;
  }
  if(command==='lint-standup'){
    const file=option('file');
    if(!file)throw Error('Use t3 lint-standup --file <standup.md> [--strict]');
    const {lintStandup}=await import('../guards/standup-lint.mjs');
    const strict=args.includes('--strict');
    const result=lintStandup(readFileSync(resolve(file),'utf8'),{strict});
    if(!result.ok)process.exitCode=2;
    output(result);return;
  }
  if(command==='sweep-candidates'){
    for(let i=1;i<args.length;i++){
      const token=args[i];
      if(['--threads','--instance','--inbox','--workflow-config','--train','--preserve-pattern'].includes(token)){
        const val=args[i+1];
        if(!val||val.startsWith('--'))throw Error(`Option ${token} requires a value`);
      }
    }
    const threadsFile=option('threads'),instance=option('instance');
    const inboxFile=option('inbox')??(instance?join(resolve(instance),'decision-inbox.json'):undefined);
    const wfFile=option('workflow-config')??(instance?join(resolve(instance),'t3-workflow.json'):undefined);
    const explicitTrain=option('train');
    const defaultTrain=instance?join(resolve(instance),'services/release-train/train.json'):undefined;
    if(!threadsFile||!inboxFile||!wfFile){
      throw Error('Use t3 sweep-candidates --threads <threads.json> (--instance <root> | --inbox <inbox.json> --workflow-config <config.json>) [--train <train.json>] [--preserve-pattern <regex>]');
    }
    const {evaluateSweepCandidates,loadRequiredJsonObject}=await import('../guards/thread-sweep.mjs');
    const threadsPayload=JSON.parse(readFileSync(resolve(threadsFile),'utf8'));
    const inbox=loadRequiredJsonObject(resolve(inboxFile),'inbox');
    const workflowConfig=loadRequiredJsonObject(resolve(wfFile),'workflow-config');
    let train=null;
    if(explicitTrain){
      train=loadRequiredJsonObject(resolve(explicitTrain),'train');
    }else if(defaultTrain&&existsSync(defaultTrain)){
      train=loadRequiredJsonObject(defaultTrain,'train');
    }
    output(evaluateSweepCandidates(threadsPayload,{
      inbox,workflowConfig,train,preservePatterns:multiOption('preserve-pattern')
    }));return;
  }
  if(command==='blocked-candidates'){
    for(let i=1;i<args.length;i++){
      const token=args[i];
      if(['--threads','--prs','--schedules','--instance','--inbox','--workflow-config','--state-file','--bundle-out','--authored-by','--now','--idle-hours','--approved-clean-hours','--pr-stalled-hours','--period-key','--threads-scope','--preserve-pattern'].includes(token)){
        const val=args[i+1];
        if(!val||val.startsWith('--'))throw Error(`Option ${token} requires a value`);
      }
    }
    const threadFiles=multiOption('threads'),instance=option('instance');
    const inboxFile=option('inbox')??(instance?join(resolve(instance),'decision-inbox.json'):undefined);
    const wfFile=option('workflow-config')??(instance?join(resolve(instance),'t3-workflow.json'):undefined);
    if(threadFiles.length===0||!inboxFile||!wfFile){
      throw Error('Use t3 blocked-candidates --threads <threads.json> (--instance <root> | --inbox <inbox.json> --workflow-config <config.json>) [--prs <prs.json>] [--schedules <schedules.json>] [--state-file <obs.json>] [--bundle-out <bundle.json>] [--respect-feature-gate]');
    }
    const {evaluateBlockedCandidates,loadRequiredJsonObject,atomicWriteJson,withFileLock}=await import('../guards/blocked-tasks.mjs');
    const threadsPayload=threadFiles.length===1
      ? JSON.parse(readFileSync(resolve(threadFiles[0]),'utf8'))
      : {pages:threadFiles.map(f=>JSON.parse(readFileSync(resolve(f),'utf8')))};
    const inbox=loadRequiredJsonObject(resolve(inboxFile),'inbox');
    const workflowConfig=loadRequiredJsonObject(resolve(wfFile),'workflow-config');
    const prs=option('prs')?JSON.parse(readFileSync(resolve(option('prs')),'utf8')):null;
    const schedules=option('schedules')?JSON.parse(readFileSync(resolve(option('schedules')),'utf8')):null;
    const stateFile=option('state-file')?resolve(option('state-file')):null;
    const bundleOut=option('bundle-out')?resolve(option('bundle-out')):null;
    const numOpt=name=>{const v=option(name);if(v===undefined)return null;const n=Number(v);if(!Number.isFinite(n)||n<0)throw Error(`--${name} must be a non-negative number`);return n;};
    const runEval=()=>{
      let priorObservations=null;
      if(stateFile&&existsSync(stateFile)){
        const raw=JSON.parse(readFileSync(stateFile,'utf8'));
        priorObservations=raw&&typeof raw==='object'&&'observations' in raw?raw.observations:raw;
      }
      const res=evaluateBlockedCandidates(threadsPayload,{
        inbox,workflowConfig,prs,schedules,
        authoredLogins:multiOption('authored-by'),
        now:option('now')??null,
        idleHours:numOpt('idle-hours'),
        approvedCleanHours:numOpt('approved-clean-hours'),
        prStalledHours:numOpt('pr-stalled-hours'),
        periodKey:option('period-key')??null,
        threadsScope:option('threads-scope')??null,
        preservePatterns:multiOption('preserve-pattern'),
        priorObservations,
        respectFeatureGate:args.includes('--respect-feature-gate'),
        bundleRef:bundleOut
      });
      if(stateFile)atomicWriteJson(stateFile,{observations:res.next_observations});
      return res;
    };
    const res=stateFile?withFileLock(stateFile,runEval):runEval();
    if(bundleOut&&res.inbox_handoff){
      withFileLock(bundleOut,()=>{
        if(existsSync(bundleOut)){
          const existingBundle=JSON.parse(readFileSync(bundleOut,'utf8'));
          const sameEk=existingBundle&&typeof existingBundle==='object'&&existingBundle.event_key===res.inbox_handoff.event_key;
          const sameTargets=existingBundle&&typeof existingBundle==='object'&&JSON.stringify(existingBundle.routing_targets)===JSON.stringify(res.inbox_handoff.routing_targets);
          if(!(sameEk&&sameTargets)){
            const existingEk=existingBundle&&typeof existingBundle==='object'?existingBundle.event_key:null;
            throw Error(`Refusing to overwrite immutable bundle ${bundleOut} (existing event_key="${existingEk}") with different event_key/routing_targets ("${res.inbox_handoff.event_key}"); use a per-event path`);
          }
          return;
        }
        atomicWriteJson(bundleOut,res.inbox_handoff);
      });
    }
    output(res);return;
  }
  if(command==='route-blocked-reply'){
    for(let i=1;i<args.length;i++){
      const token=args[i];
      if(['--bundle','--reply','--state-file','--expected-event-key','--now'].includes(token)){
        const val=args[i+1];
        if(!val||val.startsWith('--'))throw Error(`Option ${token} requires a value`);
      }
    }
    const bundleFile=option('bundle'),reply=option('reply'),stateFile=option('state-file');
    if(!bundleFile||!reply||!stateFile)throw Error('Use t3 route-blocked-reply --bundle <bundle.json> --reply <reply> --state-file <state.json> [--expected-event-key <ek>] [--now <ISO>]');
    const {routeBlockedBundleReply,loadRequiredJsonObject,withFileLock,atomicWriteJson}=await import('../guards/blocked-tasks.mjs');
    const bundle=loadRequiredJsonObject(resolve(bundleFile),'bundle');
    const statePath=resolve(stateFile);
    const res=withFileLock(statePath,()=>{
      const state=existsSync(statePath)?JSON.parse(readFileSync(statePath,'utf8')):{};
      const out=routeBlockedBundleReply(bundle,reply,state,{now:option('now')??null,expectedEventKey:option('expected-event-key')??null});
      atomicWriteJson(statePath,out.state);
      return out;
    });
    output(res);return;
  }
  if(command==='reconcile-blocked-dispatch'){
    for(let i=1;i<args.length;i++){
      const token=args[i];
      if(['--bundle','--state-file','--member-id','--outcome','--message-id','--evidence-ref','--now'].includes(token)){
        const val=args[i+1];
        if(!val||val.startsWith('--'))throw Error(`Option ${token} requires a value`);
      }
    }
    const bundleFile=option('bundle'),stateFile=option('state-file'),memberId=option('member-id'),outcome=option('outcome');
    if(!bundleFile||!stateFile||!memberId||!outcome){
      throw Error('Use t3 reconcile-blocked-dispatch --bundle <bundle.json> --state-file <state.json> --member-id <id> --outcome confirmed_delivered|confirmed_not_delivered [--message-id <id>] [--evidence-ref <path>]');
    }
    const {reconcileBlockedBundleDispatch,loadRequiredJsonObject,withFileLock,atomicWriteJson}=await import('../guards/blocked-tasks.mjs');
    const bundle=loadRequiredJsonObject(resolve(bundleFile),'bundle');
    const statePath=resolve(stateFile);
    const res=withFileLock(statePath,()=>{
      const state=loadRequiredJsonObject(statePath,'state-file');
      const out=reconcileBlockedBundleDispatch(bundle,memberId,outcome,state,{
        messageId:option('message-id')??null,
        evidenceRef:option('evidence-ref')??null,
        now:option('now')??null
      });
      atomicWriteJson(statePath,out.state);
      return out;
    });
    output(res);return;
  }
  if(command==='eval-harness'){
    const instance=option('instance');
    if(!instance)throw Error('Use t3 eval-harness --instance <root> [--threads <threads.json>] [--since <YYYY-MM-DD>] [--output <out.json>]');
    const {evaluateHarness}=await import('../guards/eval-harness.mjs');
    const threadsFile=option('threads');
    const threadsPayload=threadsFile?JSON.parse(readFileSync(resolve(threadsFile),'utf8')):null;
    const result=evaluateHarness({
      instanceRoot:resolve(instance),
      reportsDir:option('reports-dir')?resolve(option('reports-dir')):null,
      inboxPath:option('inbox')?resolve(option('inbox')):null,
      trainPath:option('train')?resolve(option('train')):null,
      workflowConfigPath:option('workflow-config')?resolve(option('workflow-config')):null,
      standupDir:option('standup-dir')?resolve(option('standup-dir')):null,
      threadsPayload,
      since:option('since')??null,
      reviewerCutover:option('reviewer-cutover')??null,
      expectedProvider:option('expected-provider')??null,
      legacyProvider:option('legacy-provider')??null,
      providerCutover:option('provider-cutover')??null
    });
    const outFile=option('output');
    if(outFile){
      const outPath=resolve(outFile);
      mkdirSync(dirname(outPath),{recursive:true});
      writeFileSync(outPath,JSON.stringify(result,null,2)+'\n','utf8');
      result.written_to=outPath;
    }
    output(result);return;
  }
  if(command==='upgrade-plan'){
    for(let i=1;i<args.length;i++){
      const token=args[i];
      if(['--instance','--migrations','--target-commit','--commit-summary'].includes(token)){
        const val=args[i+1];
        if(!val||val.startsWith('--'))throw Error(`Option ${token} requires a value`);
      }
    }
    const instance=option('instance');
    if(!instance)throw Error('Use t3 upgrade-plan --instance <root> [--migrations <UPGRADE_MIGRATIONS.json>] [--target-commit <sha>] [--commit-summary "<text>"]');
    const {planUpgrade}=await import('./upgrade.mjs');
    const opts={};
    if(option('migrations'))opts.migrationsPath=resolve(option('migrations'));
    if(option('target-commit'))opts.targetCommit=option('target-commit');
    if(option('commit-summary'))opts.commitSummary=option('commit-summary');
    output(planUpgrade(resolve(instance),opts));return;
  }
  if(command==='upgrade-record'){
    for(let i=1;i<args.length;i++){
      const token=args[i];
      if(['--instance','--file','--migrations'].includes(token)){
        const val=args[i+1];
        if(!val||val.startsWith('--'))throw Error(`Option ${token} requires a value`);
      }
    }
    const instance=option('instance'),file=option('file');
    if(!instance||!file)throw Error('Use t3 upgrade-record --instance <root> --file <record.json> [--migrations <UPGRADE_MIGRATIONS.json>]');
    const {recordUpgrade}=await import('./upgrade.mjs');
    const opts={};
    if(option('migrations'))opts.migrationsPath=resolve(option('migrations'));
    output(recordUpgrade(resolve(instance),JSON.parse(readFileSync(resolve(file),'utf8')),opts));return;
  }
  if(command==='status'){
    const instance=option('instance');if(!instance)throw Error('Use t3 status --instance <T3-native root>');
    const c=JSON.parse(readFileSync(join(resolve(instance),'t3-workflow.json'),'utf8'));
    const roles=roleBindings(c);
    const missing=STANDARD_ROLES.filter(r=>!roles[r]);
    let role_topology='incomplete',upgrade_action=null;
    if(roles.main&&roles.decision_report_inbox){
      if(roles.decision_report_inbox===roles.main){
        role_topology='unified_hub';
      }else{
        role_topology='split_legacy_upgrade_required';
        missing.push('merge main into decision_report_inbox (retain decision_report_inbox thread as unified hub)');
        upgrade_action={
          action:'merge_main_into_decision_report_inbox',
          retain_thread_id:roles.decision_report_inbox,
          retire_thread_id:roles.main,
          steps:[
            'Retain roles.decision_report_inbox as the single pinned hub (rename to 工作中心 or the project hub title) so running owners keep delivering to the same threadId',
            'Rename, unpin and settle the retired roles.main thread (preserve history; do not delete)',
            'Update t3-workflow.json so roles.main.thread_id and roles.decision_report_inbox.thread_id both point to the retained decision_report_inbox thread and record legacy_main_thread_id',
            'Update instance AGENTS.md / DECISION_REPORT_INBOX.md with unified hub intent-routing (by default, standalone human 0 always re-displays the active HTML decision cards read-only via t3 inbox-replay --render-out + html_render; positive choices act on active_item/active_batch; ad-hoc queries/dispatch run immediately while preserving active_item)',
            'Send one quiet [WORKFLOW_POLICY_UPDATE] to the retained hub thread without altering or popping active_item'
          ]
        };
      }
    }
    if(missing.length)process.exitCode=2;
    output({project_id:c.project_id,domain_profile:domainProfile(c),standard_roles:STANDARD_ROLES,
      service_roles:Object.keys(roles).filter(role=>!STANDARD_ROLES.includes(role)),decision_gates:decisionGates(c),model_routing:c.model_routing??null,
      features:c.features??null,verification_policy:c.verification_policy??null,approval_boundaries:c.approval_boundaries??null,setup_interview:c.setup_interview??null,
      role_topology,missing_standard_roles:missing,upgrade_action,roles,
      decision_location:c.attention?.decision_location??(roles.decision_report_inbox?'decision_report_inbox':null),control_plane:c.control_plane??null,policy_store:c.policy_store??null,
      admission_paused:c.processing===false||c.task_admission?.paused===true,
      resumed_owner_ids:c.migration?.resumption?.target_thread_ids??[],
      execution_status_source:'t3_thread_read / t3_thread_list',attention_source:'native pending requests / native thread controls',
      note:'Local records preserve contracts, human authority and receipts; they do not schedule, wake, poll or set native execution/attention state.'});return;
  }
  if(command==='digest-allocate'){
    const instance=option('instance'),slot=option('slot'),rankedFile=option('ranked'),out=option('out');
    if(!instance||!slot)throw Error('Use t3 digest-allocate --instance <root> --slot <YYYYMMDD-1000|1800> [--ranked <ranked.json>] [--out <alloc.json>] [--now <ISO>] [--lock-dir <dir>]');
    const {allocateDigestSlot}=await import('./digest-slot.mjs');
    const hasRanked=args.includes('--ranked');
    let ranked=null;
    if(hasRanked){
      if(!rankedFile)throw Error('Invalid --ranked argument: expected file path or "-"');
      ranked=JSON.parse(readFileSync(rankedFile==='-'?0:resolve(rankedFile),'utf8'));
      if(ranked===null)throw Error(`Invalid --ranked payload in ${rankedFile}: expected array, {items:[...]}, {candidates:[...]}, or object with non-empty event_key, got null`);
    }
    const res=allocateDigestSlot({
      instanceRoot:resolve(instance),
      slot,
      ranked,
      now:option('now')??null,
      lockDir:option('lock-dir')??null
    });
    if(out){
      const outPath=resolve(out);
      mkdirSync(dirname(outPath),{recursive:true});
      writeFileSync(outPath,JSON.stringify(res,null,2)+'\n',{mode:0o600});
    }
    output(res);return;
  }
  if(command==='digest-publish-gate'){
    const instance=option('instance'),slot=option('slot');
    if(!instance||!slot)throw Error('Use t3 digest-publish-gate --instance <root> --slot <YYYYMMDD-1000|1800> [--now <ISO>] [--lock-dir <dir>]');
    const {publishGateDigestSlot}=await import('./digest-slot.mjs');
    const res=publishGateDigestSlot({
      instanceRoot:resolve(instance),
      slot,
      now:option('now')??null,
      lockDir:option('lock-dir')??null
    });
    output(res);return;
  }
  if(command==='digest-finalize'){
    const instance=option('instance'),slot=option('slot'),status=option('status');
    if(!instance||!slot||!status)throw Error('Use t3 digest-finalize --instance <root> --slot <YYYYMMDD-1000|1800> --status delivered|awaiting_readback|cancelled [--published-at <ISO>] [--reconciled-unsent-web] [--reconciled-unsent-chat] [--note <text>] [--now <ISO>] [--lock-dir <dir>]');
    const {finalizeDigestSlot}=await import('./digest-slot.mjs');
    const res=finalizeDigestSlot({
      instanceRoot:resolve(instance),
      slot,
      status,
      publishedAt:option('published-at')??null,
      reconciledUnsentWeb:args.includes('--reconciled-unsent-web'),
      reconciledUnsentChat:args.includes('--reconciled-unsent-chat'),
      note:option('note')??null,
      now:option('now')??null,
      lockDir:option('lock-dir')??null
    });
    if(!res.ok)process.exitCode=2;
    output(res);return;
  }
  if(command==='detach-runtime'){
    const instance=option('instance'),file=option('file');
    if(!instance||!file)throw Error('Use t3 detach-runtime --instance <T3-native root> --file <native-human-proof operation.json>');
    const {detachLegacyRuntime}=await import('./policy-store.mjs');
    output(detachLegacyRuntime(resolve(instance),JSON.parse(readFileSync(resolve(file),'utf8'))));return;
  }
  if(['prepare','probe'].includes(command))throw Error('Legacy preparation/transport probes are not part of the native execution profile; use T3 native tools');

  output({commands:[
    't3 init --instance <root> --file <spec.json>',
    't3 init-general --instance <root> --file <spec.json>',
    't3 inbox-replay --instance <root> [--render-out <cards.html>] [--lang auto|zh|en]',
    't3 inbox-check-web-cards --instance <root> [--file <proposed.json> --out <new-file>] [--backfill | --final-batch [--exclusions <file>]]',
    't3 inbox-render-batch --file <cards.json> [--out <cards.html>] [--lang auto|zh|en] [--no-reserve-replay]',
    't3 inbox-top-up-plan --instance <root> [--batch-size <1..5>]',
    't3 web-batch-recheck --instance <root> --submission-id <id> --item-id <id> --file <concern.json>',
    't3 web-batch-answer --instance <root> --submission-id <id> --item-id <id> --file <answer.json>',
    't3 web-batch-claim --instance <root> (--submission-id <id> | --file <original.json>) [--expired-only]',
    't3 web-batch-record-forward --instance <root> --submission-id <id> --item-id <id> [--target-key <key>|--target-thread <tid>] --state sending|forwarded|settled|nonterminal|skipped|conflict|inconclusive',
    't3 web-batch-ack --instance <root> --submission-id <id>',
    't3 inbox-parse-batch-reply (--instance <root> | --batch-file <batch.json>) --reply "<text>" [--no-reserve-replay]',
    't3 ledger --instance <root> --file <operation.json>',
    't3 status --instance <root>',
    't3 quality-summary --instance <root>',
    't3 quality-check --stage brief|start|challenge|design|delivery|acceptance|feedback --file <quality.json> [--instance <root>] [--revision <artifact-id>]',
    't3 task-number --instance <root> --op reserve|lookup|list|backfill [--key KEY --owner OWNER | --number ID | --file JSON]',
    't3 repair-check --stage stop|record|accept|audit|sweep --instance <root> --file <input.json|->',
    't3 preflight-handoff --file <handoff.txt> [--task-type implementation|research|exempt] [--instance <root>] [--exempt-ticket <ID>]',
    't3 pre-push [--cwd <dir>] [--base origin/main] [--max-crates 6] [--max-slots 2] [--jobs 4] [--dry-run]',
    't3 classify-ci --file <checks.json> [--retired-pattern <regex>] [--vote-pattern <regex>] [--max-infra-retries <n>]',
    't3 lint-standup --file <standup.md> [--strict]',
    't3 sweep-candidates --threads <threads.json> --instance <root> [--train <train.json>] [--preserve-pattern <regex>]',
    't3 blocked-candidates --threads <threads.json> --instance <root> [--prs <prs.json>] [--schedules <schedules.json>] [--state-file <obs.json>] [--bundle-out <bundle.json>] [--respect-feature-gate]',
    't3 route-blocked-reply --bundle <bundle.json> --reply <choice> --state-file <state.json>',
    't3 reconcile-blocked-dispatch --bundle <bundle.json> --state-file <state.json> --member-id <id> --outcome confirmed_delivered|confirmed_not_delivered',
    't3 eval-harness --instance <root> [--threads <threads.json>] [--since <YYYY-MM-DD>] [--output <out.json>]',
    't3 upgrade-plan --instance <root> [--migrations <UPGRADE_MIGRATIONS.json>] [--target-commit <sha>] [--commit-summary "<text>"]',
    't3 upgrade-record --instance <root> --file <record.json> [--migrations <UPGRADE_MIGRATIONS.json>]',
    't3 digest-allocate --instance <root> --slot <YYYYMMDD-1000|1800> [--ranked <ranked.json>] [--out <alloc.json>] [--now <ISO>] [--lock-dir <dir>]',
    't3 digest-publish-gate --instance <root> --slot <YYYYMMDD-1000|1800> [--now <ISO>] [--lock-dir <dir>]',
    't3 digest-finalize --instance <root> --slot <YYYYMMDD-1000|1800> --status delivered|awaiting_readback|cancelled [--published-at <ISO>] [--reconciled-unsent-web] [--reconciled-unsent-chat] [--note <text>]',
    't3 detach-runtime --instance <root> --file <native-human-proof operation.json>'
  ],execution:'T3 native tools',local_scheduler:false});
}
