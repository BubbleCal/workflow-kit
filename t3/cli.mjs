import {domainProfile, decisionGates, roleBindings} from './domain-profile.mjs';
import {readFileSync} from 'node:fs';
import {resolve,join} from 'node:path';

export const STANDARD_ROLES=['main','decision_report_inbox'];

export async function t3Main(args,{output=v=>process.stdout.write(JSON.stringify(v,null,2)+'\n')}={}){
  const command=args[0],option=name=>{const i=args.indexOf('--'+name);return i<0?undefined:args[i+1];};
  const multiOption=name=>{const out=[];for(let i=0;i<args.length;i++)if(args[i]==='--'+name&&args[i+1]!==undefined)out.push(args[i+1]);return out;};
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
  if(command==='ledger'){
    const instance=option('instance'),file=option('file');
    if(!instance||!file)throw Error('Use t3 ledger --instance <T3-native root> --file <operation.json>');
    const {runT3Ledger}=await import('./ledger.mjs');
    output(runT3Ledger(resolve(instance),JSON.parse(readFileSync(resolve(file),'utf8'))));return;
  }
  if(command==='preflight-handoff'){
    const file=option('file'),taskType=option('task-type')??'implementation';
    if(!file)throw Error('Use t3 preflight-handoff --file <handoff.txt> [--task-type implementation|research|exempt]');
    const {preflightHandoff}=await import('../guards/handoff-preflight.mjs');
    const result=preflightHandoff(readFileSync(resolve(file),'utf8'),{taskType});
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
            'Update instance AGENTS.md / DECISION_REPORT_INBOX.md with unified hub intent-routing (numeric/option replies act on active_item; ad-hoc queries/dispatch run immediately while preserving active_item)',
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
    't3 ledger --instance <root> --file <operation.json>',
    't3 status --instance <root>',
    't3 preflight-handoff --file <handoff.txt> [--task-type implementation|research|exempt]',
    't3 classify-ci --file <checks.json> [--retired-pattern <regex>] [--vote-pattern <regex>] [--max-infra-retries <n>]',
    't3 detach-runtime --instance <root> --file <native-human-proof operation.json>'
  ],execution:'T3 native tools',local_scheduler:false});
}
