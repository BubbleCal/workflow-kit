const DEFAULT_VOTE_PATTERNS=[
  /format[-_ ]?spec[-_ ]?vote/i,
  /\b(?:pmc|spec|community)[-_ ]?vote\b/i,
  /\bcla(?:[-_ ]?check|\/| assistant)?\b/i,
  /\bexternal[-_ ]?approval\b/i
];

const DEFAULT_INFRA_NAME_PATTERNS=[
  /\b(?:runner|network|timeout|timed[_ -]?out|rate[_ -]?limit|502|503|504|connection reset|econnreset|etimedout|registry|artifact download|disk space|no space left)\b/i
];

const INFRA_CONCLUSIONS=new Set(['timed_out','startup_failure','stale']);
const PASS_CONCLUSIONS=new Set(['success','neutral','skipped']);
const FAIL_CONCLUSIONS=new Set(['failure','action_required','cancelled','error']);

function compilePatterns(list){
  return (list??[]).map(item=>item instanceof RegExp?item:new RegExp(String(item),'i'));
}

function normalizeCheck(raw){
  const name=String(raw?.name??raw?.context??'').trim()||'unnamed-check';
  const status=String(raw?.status??raw?.state??'').trim().toLowerCase();
  const conclusion=String(raw?.conclusion??(
    ['success','failure','error','pending','expected'].includes(status)?status:''
  )).trim().toLowerCase();
  const detail=String(raw?.description??raw?.output?.title??raw?.output?.summary??raw?.summary??'').trim();
  const url=raw?.detailsUrl??raw?.targetUrl??raw?.html_url??raw?.url??null;
  return {name,status,conclusion,detail,url,raw};
}

export function classifyCiChecks(checks,{retiredPatterns=[],votePatterns=[],infraPatterns=[],maxInfraRetriesPerHead=2}={}){
  const list=Array.isArray(checks)?checks:(Array.isArray(checks?.checks)?checks.checks:Array.isArray(checks?.statusCheckRollup)?checks.statusCheckRollup:null);
  if(!list)throw new Error('checks must be an array or an object containing checks / statusCheckRollup');

  const retiredRe=compilePatterns(retiredPatterns);
  const voteRe=[...DEFAULT_VOTE_PATTERNS,...compilePatterns(votePatterns)];
  const infraRe=[...DEFAULT_INFRA_NAME_PATTERNS,...compilePatterns(infraPatterns)];

  const buckets={
    passed:[],
    pending:[],
    retired_noise:[],
    vote_or_external_gate:[],
    infra_retryable:[],
    code_failure:[]
  };

  for(const raw of list){
    const c=normalizeCheck(raw);
    const haystack=`${c.name}\n${c.detail}`;
    const entry={name:c.name,status:c.status||null,conclusion:c.conclusion||null,url:c.url};

    if(retiredRe.some(re=>re.test(c.name))){
      buckets.retired_noise.push(entry);
      continue;
    }

    const isPending=['queued','in_progress','pending','waiting','requested','expected'].includes(c.status)||
      (!c.conclusion&&c.status!=='completed');

    if(voteRe.some(re=>re.test(haystack))){
      if(PASS_CONCLUSIONS.has(c.conclusion)){
        buckets.passed.push(entry);
      }else{
        buckets.vote_or_external_gate.push({...entry,reason:'external_governance_or_vote_gate'});
      }
      continue;
    }

    if(isPending){
      buckets.pending.push(entry);
      continue;
    }

    if(PASS_CONCLUSIONS.has(c.conclusion)){
      buckets.passed.push(entry);
      continue;
    }

    if(INFRA_CONCLUSIONS.has(c.conclusion)||infraRe.some(re=>re.test(haystack))){
      buckets.infra_retryable.push({
        ...entry,
        reason:INFRA_CONCLUSIONS.has(c.conclusion)?`conclusion:${c.conclusion}`:'matched_infra_flake_signature'
      });
      continue;
    }

    if(FAIL_CONCLUSIONS.has(c.conclusion)||c.conclusion){
      buckets.code_failure.push({...entry,reason:`conclusion:${c.conclusion}`});
    }else{
      buckets.pending.push(entry);
    }
  }

  const recommended_actions=[];
  if(buckets.vote_or_external_gate.length){
    recommended_actions.push({
      action:'escalate_vote_gate_and_arm_once_schedule',
      detail:'Send one decision handoff for the external/vote gate and arm a native once schedule for any clock deadline.'
    });
  }
  if(buckets.code_failure.length){
    recommended_actions.push({
      action:'investigate_and_fix_code_failure',
      detail:'Inspect exact failing job logs and fix deterministic failures; never blindly rerun code failures.'
    });
  }
  if(buckets.infra_retryable.length){
    recommended_actions.push({
      action:'rerun_failed_infra_bounded',
      max_retries_per_head:maxInfraRetriesPerHead,
      detail:`Rerun failed infra checks (e.g. gh run rerun --failed) up to ${maxInfraRetriesPerHead} times per head SHA; escalate or investigate if failures persist.`
    });
  }
  if(buckets.pending.length){
    recommended_actions.push({
      action:'wait_for_pending',
      detail:'Keep native PR watch active until pending checks reach terminal state.'
    });
  }
  if(!recommended_actions.length){
    recommended_actions.push({
      action:'ci_green_for_non_retired_checks',
      detail:'All non-retired checks passed.'
    });
  }

  const summary=Object.fromEntries(Object.entries(buckets).map(([k,v])=>[k,v.length]));
  const blocking_count=buckets.code_failure.length+buckets.infra_retryable.length+buckets.vote_or_external_gate.length;

  return {
    ok:blocking_count===0&&buckets.pending.length===0,
    ci_green:blocking_count===0&&buckets.pending.length===0,
    blocking_count,
    max_infra_retries_per_head:maxInfraRetriesPerHead,
    summary,
    buckets,
    recommended_actions
  };
}
