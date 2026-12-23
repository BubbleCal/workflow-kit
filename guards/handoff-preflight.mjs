export function hasZeroChoice(options) {
  if (Array.isArray(options)) return options.some(o => o && typeof o === 'object'
    ? [o.index, o.id].some(id => String(id).trim() === '0') : hasZeroChoice(o));
  // Menu labels can include Markdown, full-width punctuation and list bullets.
  const menu = String(options).normalize('NFKC').replace(/[*_`~]/gu, '');
  return /(?:^|[\/|;,、\n])[^\p{L}\p{N}\n]*0(?!\d|\.\d)/u.test(menu);
}

const VALID_KINDS=new Set(['decision','completion','review_ready','hard_blocker']);
const VALID_TASK_TYPES=new Set(['implementation','research','exempt']);
const REQUIRED_FIELDS=['kind','event_key','task_id','owner_thread_id','title','background','summary','links'];
const PROTOCOL_METADATA_FIELDS=['protocol','owner_settleable'];
const KNOWN_FIELDS=new Set([...REQUIRED_FIELDS,...PROTOCOL_METADATA_FIELDS,'head_sha','target_commit','quality_tier','quality_revision','quality_result','repair_ref','repair_outcomes','task_number','review_gate','issue_updated','linear_updated','options','vm_disposition','clock_wake','schedule_ref']);
const VALID_OWNER_THREAD_ID=/^[A-Za-z0-9:._%-]+$/;
const GATE1_SEG_RE=/^\s*Gate\s*1\s*=\s*(APPROVE|ESCALATE|EXEMPT)\s*\(\s*([^)]+)\)\s*$/i;
const GATE2_SEG_RE=/^\s*Gate\s*2\s*=\s*(APPROVE|ESCALATE)\s*\(\s*([^)]+)\)\s*$/i;
const STEP2A_SEG_RE=/^\s*Step\s*2A\s*=\s*CODE_OK\b/i;
const GATE_REF_PLACEHOLDER_RE=/^(?:pending|awaiting|waiting|tbd|todo|none|n\/?a|upcoming|planned|needed|required|missing|-)$/i;
const GATE_TEMPLATE_PLACEHOLDER_RE=/<[^>]+>/;
const TRACKER_TICKET_RE=/(?<![A-Za-z0-9_])[A-Z]{2,10}-\d+(?![A-Za-z0-9_])/g;
const NON_TICKET_PREFIXES=new Set(['UTF','SHA','MD','TLS','SSL','HTTP','HTTPS','IP','ISO','RFC','CVE','PR','CPU','GPU','NVME','EC']);
const NEGATED_MERGE_RE=/(?:\b(?:not\s+(?:yet\s+)?|never\s+)merged\b|\bunmerged\b|\bwithout\s+merg\w*\b|(?:尚未|未|不|无须|无需)(?:合入|合并))/gi;
const MERGED_PR_RE=/(?:\bmerge_sha\b|\bmerged\b|已合入|合入|已合并)/i;
const ISSUE_PLACEHOLDER_RE=/^(?:n\/?a|none|tbd|todo|pending|skipped|-)$/i;
const ISSUE_KEPT_OPEN_RE=/(?:kept[- ]?open|keep[- ]?open|保留未关|暂不关闭|=\s*false)\s*(?:\([^)]{3,}\)|（[^）]{2,}）|[:：-]\s*\S.{2,})/i;
const ISSUE_NEGATED_DONE_RE=/(?:\bnot\s+(?:done|updated|closed|verified)\b|\bnever\s+updated\b|\bfailed\b|\berror\b|\bunable\b|\bcould\s+not\b|\bskipped\b|\bpending\b|!=|未完成|未更新|失败|未能)/i;
const ISSUE_DONE_OP_RE=/(?:->|=>|=|:|\bDone\b|\bassignee\b)/i;
const ISSUE_DONE_RHS_VERIFIED_RE=/(?:^\s*true\b|\bDone\b[^\n]*\/[^\n]*\S|\S[^\n]*\/[^\n]*\bDone\b|\bDone\b[^\n]*\bassignee\b|\bassignee\b[^\n]*\bDone\b)/i;
const ISSUE_BARE_TICKET_RE=/^\s*[A-Z]{2,10}-\d+\s*$/;

export function parseHandoff(text){
  const lines=String(text??'').replace(/\r\n/g,'\n').split('\n');
  let headerIdx=-1;
  for(let i=0;i<lines.length;i++){
    if(lines[i].trim()==='[INBOX_HANDOFF]'){headerIdx=i;break;}
  }
  const fields={};
  if(headerIdx<0)return {hasHeader:false,fields};
  let currentKey=null;
  for(let i=headerIdx+1;i<lines.length;i++){
    const raw=lines[i];
    const m=raw.match(/^([a-z_]+)\s*:\s*(.*)$/);
    if(m&&KNOWN_FIELDS.has(m[1])){
      currentKey=m[1];
      fields[currentKey]=m[2].trim();
    }else if(currentKey){
      fields[currentKey]=(fields[currentKey]?`${fields[currentKey]}\n`:'')+raw;
    }
  }
  for(const k of Object.keys(fields))fields[k]=fields[k].trim();
  return {hasHeader:true,fields};
}

function isValidGateRef(ref){
  const rawTokens=String(ref??'').split(',').map(t=>t.trim());
  if(rawTokens.length===0||rawTokens.some(t=>!t))return false;
  for(const tok of rawTokens){
    if(GATE_REF_PLACEHOLDER_RE.test(tok)||GATE_TEMPLATE_PLACEHOLDER_RE.test(tok))return false;
  }
  return true;
}

function parseReviewGate(gate){
  const header=String(gate??'').trim().split(/\s*(?:—|–|--)\s*/,1)[0]??'';
  const segments=header.split(/[|;]/).map(s=>s.trim()).filter(Boolean);
  let gate1Verdict=null,gate2Verdict=null,hasStep2A=false;
  for(const seg of segments){
    const m1=seg.match(GATE1_SEG_RE);
    if(m1){
      if(isValidGateRef(m1[2]))gate1Verdict=m1[1].toUpperCase();
      continue;
    }
    const m2=seg.match(GATE2_SEG_RE);
    if(m2){
      if(isValidGateRef(m2[2]))gate2Verdict=m2[1].toUpperCase();
      continue;
    }
    if(STEP2A_SEG_RE.test(seg))hasStep2A=true;
  }
  return {
    hasGate1:gate1Verdict!==null,
    hasGate1Escalate:gate1Verdict==='ESCALATE',
    hasGate2:gate2Verdict!==null,
    hasStep2A
  };
}

function extractTrackerTickets(text){
  const hits=String(text??'').match(TRACKER_TICKET_RE)??[];
  const out=[];
  const seen=new Set();
  for(const h of hits){
    const prefix=h.split('-',1)[0];
    if(NON_TICKET_PREFIXES.has(prefix))continue;
    if(!seen.has(h)){seen.add(h);out.push(h);}
  }
  return out.sort();
}

function hasMergedPrSignal(text){
  const scrubbed=String(text??'').replace(NEGATED_MERGE_RE,' ');
  return MERGED_PR_RE.test(scrubbed);
}

function splitTopLevel(text,delimiters){
  const out=[];
  let buf='',depth=0;
  for(const ch of String(text??'')){
    if(ch==='('||ch==='（'){depth++;buf+=ch;}
    else if(ch===')'||ch==='）'){if(depth>0)depth--;buf+=ch;}
    else if(depth===0&&delimiters.includes(ch)){
      const chunk=buf.trim();
      if(chunk)out.push(chunk);
      buf='';
    }else{buf+=ch;}
  }
  const tail=buf.trim();
  if(tail)out.push(tail);
  return out;
}

function stripParenthesized(text){
  let buf='',depth=0;
  for(const ch of String(text??'')){
    if(ch==='('||ch==='（')depth++;
    else if(ch===')'||ch==='）'){if(depth>0)depth--;}
    else if(depth===0)buf+=ch;
  }
  return buf;
}

function splitIssueClauses(text){
  const clauses=[];
  for(const block of splitTopLevel(text,';|\n')){
    const parts=splitTopLevel(block,',');
    const pending=[];
    for(const part of parts){
      if(ISSUE_BARE_TICKET_RE.test(part)){
        pending.push(part);
      }else if(pending.length>0){
        clauses.push([...pending,part].join(', '));
        pending.length=0;
      }else{
        clauses.push(part);
      }
    }
    if(pending.length>0)clauses.push(...pending);
  }
  return clauses;
}

function missingIssueTickets(value,eligibleTickets){
  const text=String(value??'').trim();
  if(!text||ISSUE_PLACEHOLDER_RE.test(text))return [...eligibleTickets];
  const eligibleSet=new Set(eligibleTickets);
  const covered=new Set();
  for(const clause of splitIssueClauses(text)){
    const mKept=clause.match(ISSUE_KEPT_OPEN_RE);
    if(mKept){
      const lhs=stripParenthesized(clause.slice(0,mKept.index));
      const lhsAll=extractTrackerTickets(lhs);
      if(lhsAll.length>0){
        for(const t of lhsAll){if(eligibleSet.has(t))covered.add(t);}
      }else if(eligibleTickets.length===1){
        covered.add(eligibleTickets[0]);
      }
      continue;
    }
    if(ISSUE_NEGATED_DONE_RE.test(clause))continue;
    const outsideParens=stripParenthesized(clause);
    const mOp=outsideParens.match(ISSUE_DONE_OP_RE);
    if(!mOp)continue;
    const lhs=outsideParens.slice(0,mOp.index);
    const opTok=mOp[0];
    const rhs=(opTok==='->'||opTok==='=>'||opTok==='='||opTok===':')
      ? outsideParens.slice(mOp.index+opTok.length)
      : outsideParens.slice(mOp.index);
    const lhsTickets=extractTrackerTickets(lhs).filter(t=>eligibleSet.has(t));
    if(lhsTickets.length>0&&ISSUE_DONE_RHS_VERIFIED_RE.test(rhs)){
      for(const t of lhsTickets)covered.add(t);
    }
  }
  return eligibleTickets.filter(t=>!covered.has(t));
}

export function shouldEnforceIssueUpdated(workflowConfig){
  const feat=workflowConfig?.features?.velocity_prepush_two_step_gate2;
  if(!feat||typeof feat!=='object')return false;
  return feat.enabled===true&&feat.enforce_issue_updated_on_merged_completion!==false;
}

export function preflightHandoff(text,{taskType='implementation',exemptTickets=[],enforceIssueUpdated=false,reserveReplay=true}={}){
  if(!VALID_TASK_TYPES.has(taskType)){
    throw new Error(`Unsupported taskType "${taskType}"; use implementation, research, or exempt`);
  }
  const blockers=[],warnings=[];
  const {hasHeader,fields}=parseHandoff(text);
  const fullText=String(text??'');

  if(!hasHeader){
    blockers.push({code:'missing_header',message:'Handoff must begin with an [INBOX_HANDOFF] header line.'});
  }
  for(const key of REQUIRED_FIELDS){
    if(!fields[key]||!fields[key].trim()){
      blockers.push({code:`missing_${key}`,message:`Missing required field: ${key}`});
    }
  }
  const ownerThreadId=(fields.owner_thread_id??'').trim();
  if(ownerThreadId&&!VALID_OWNER_THREAD_ID.test(ownerThreadId)){
    blockers.push({
      code:'invalid_owner_thread_id',
      message:`owner_thread_id must be a single-line thread ID without whitespace or extra lines (got ${JSON.stringify(ownerThreadId)}).`
    });
  }
  const kind=(fields.kind??'').trim();
  if(kind&&!VALID_KINDS.has(kind)){
    blockers.push({code:'invalid_kind',message:`kind must be one of decision | completion | review_ready | hard_blocker (got "${kind}").`});
  }

  // Review gate receipt verification (REVIEW_GATE.md)
  const gate=fields.review_gate??'';
  const parsedGate=parseReviewGate(gate);
  if(taskType==='implementation'){
    const isPreCodingGate1Escalation=kind==='decision'&&parsedGate.hasGate1Escalate;
    if(!gate||!parsedGate.hasGate1||(!isPreCodingGate1Escalation&&!parsedGate.hasGate2)){
      blockers.push({
        code:'missing_review_gate',
        message:'Implementation/architecture/bugfix/benchmark handoffs require review_gate with Gate1=APPROVE|ESCALATE|EXEMPT(<ref>) and Gate2=APPROVE|ESCALATE(<ref>) receipts (or Gate1=ESCALATE(<ref>) on a pre-coding decision handoff, REVIEW_GATE.md).'
      });
      if(!isPreCodingGate1Escalation&&!parsedGate.hasGate2&&parsedGate.hasStep2A){
        blockers.push({
          code:'step2a_cannot_substitute_gate2',
          message:'Step2A=CODE_OK (pre-push code convergence) cannot substitute for final exact-head Step 2B Gate2=APPROVE(<ref>).'
        });
      }
    }
  }else if(taskType==='research'){
    if(!gate||!parsedGate.hasGate2){
      blockers.push({
        code:'missing_review_gate',
        message:'Research handoffs require review_gate with a Gate2=APPROVE|ESCALATE(<ref>) receipt (REVIEW_GATE.md).'
      });
      if(parsedGate.hasStep2A){
        blockers.push({
          code:'step2a_cannot_substitute_gate2',
          message:'Step2A=CODE_OK cannot substitute for final exact-head Gate2=APPROVE(<ref>).'
        });
      }
    }
  }

  // Numeric options check for decision / review_ready
  const options=fields.options??'';
  if(reserveReplay && hasZeroChoice(options)){
    blockers.push({code:'reserved_replay',message:'The Hub reserves 0 for replay. Send only positive choices.'});
  }
  if(kind==='decision'||kind==='review_ready'){
    if(!options){
      blockers.push({code:'missing_options',message:`kind="${kind}" requires explicit numeric options (1 / 2 ...).`});
    }else if(!/(?:^|[\s\n])1[.)\s:：]/m.test(options)){
      blockers.push({code:'non_numeric_options',message:'options must use numbered choices starting with 1 (recommended first).'});
    }
  }
  if(kind==='completion'&&/\b(?:reply|回复)\s*["'`]?ok["'`]?/i.test(`${fields.summary??''}\n${options}`)){
    warnings.push({code:'completion_ok_prompt',message:'Prefer unified numeric options (1 / 2) rather than asking the user to reply "ok".'});
  }

  // Opt-in / default-off risk & cost rationale guard
  const summaryText=fields.summary??'';
  const optInTarget=/\b(opt-in|default-off|disabled by default)\b|默认关闭/i.test(options)?options:summaryText;
  if(/\b(opt-in|default-off|disabled by default)\b|默认关闭/i.test(optInTarget)){
    const hasRiskOrCost=/(risk|cost|overhead|regression|breaking|compat|legacy|migration|unverified|tradeoff|trade-off|风险|成本|开销|回归|兼容|未验证|权衡)/i.test(optInTarget);
    if(!hasRiskOrCost){
      blockers.push({
        code:'unjustified_opt_in',
        message:'Proposals recommending opt-in / default-off must explicitly state concrete measured costs, unverified risks, or compatibility tradeoffs.'
      });
    }
  }

  // Performance metrics hygiene: lead with relative % / x and avoid unqualified CPU-time as wall-clock latency
  const hasAbsolutePerf=/\b\d+(?:\.\d+)?\s*(?:ms|us|µs|ns|qps|mb|gb|mib|gib)\b/i.test(summaryText);
  const hasRelativePerf=/[+-]?\d+(?:\.\d+)?\s*%|\b\d+(?:\.\d+)?\s*[x×]\b/i.test(summaryText);
  if(hasAbsolutePerf&&!hasRelativePerf){
    warnings.push({
      code:'missing_relative_metrics',
      message:'Performance measurements should lead with relative % or × wall-clock latency / RSS / QPS changes alongside absolute numbers.'
    });
  }
  if(/\bcpu[\s-]*time\b/i.test(summaryText)&&!/\b(wall[\s-]*clock|eof|e2e|end[\s-]*to[\s-]*end)\b|端到端/i.test(summaryText)){
    blockers.push({
      code:'unqualified_cpu_time',
      message:'Do not present CPU time alone as end-to-end latency; include wall-clock / end-to-end latency or explicitly distinguish CPU time.'
    });
  }

  // Clock-window wait wake guard
  const mentionsClockWait=/\b(72\s*h|review\s*window|vote\s*deadline|format-spec-vote|clock\s*window)\b|时间窗口|72\s*小时|投票截止/i.test(fullText);
  const mentionsOnceSchedule=/schedule_task|native\s+once\s+schedule|clock_wake|定时唤醒|单次定时/i.test(fullText);
  if(mentionsClockWait&&!mentionsOnceSchedule){
    warnings.push({
      code:'clock_wait_missing_once_schedule',
      message:'Clock-based waits (vote deadlines, review windows) must arm a native once schedule rather than relying solely on watch_pull_request.'
    });
  }

  // Temporary VM cleanup reminder on completion
  if(kind==='completion'&&/\b(temp\s+vm|benchmark\s+vm|ephemeral\s+vm|managed\s+vm|ec2|gce)\b/i.test(fullText)&&
    !/(deleted|terminated|cleaned\s*up|preserved|warm_dev_vm|vm_disposition|已删除|已清理|已释放|保留)/i.test(fullText)){
    warnings.push({
      code:'missing_vm_disposition',
      message:'Completion mentions managed/benchmark VMs without recording cleanup or preservation disposition.'
    });
  }

  // Merged ticket completion hard closed loop (issue_updated / linear_updated)
  if(enforceIssueUpdated&&kind==='completion'&&taskType!=='exempt'){
    const exemptSet=new Set((exemptTickets??[]).map(t=>String(t).trim().toUpperCase()).filter(Boolean));
    const ticketSurface=['task_id','event_key','title','background','summary','links']
      .map(k=>fields[k]??'').join('\n');
    const foundTickets=extractTrackerTickets(ticketSurface);
    const eligibleTickets=foundTickets.filter(t=>!exemptSet.has(t));
    if(eligibleTickets.length>0&&hasMergedPrSignal(ticketSurface)){
      const statusVal=(fields.issue_updated??fields.linear_updated??'').trim();
      if(!statusVal){
        blockers.push({
          code:'missing_issue_updated_on_merged_completion',
          message:`Merged PR completion referencing ${eligibleTickets.join(', ')} requires issue_updated (or linear_updated) confirming Done + assignee or kept-open (<reason>).`
        });
      }else{
        const missing=missingIssueTickets(statusVal,eligibleTickets);
        if(missing.length>0){
          blockers.push({
            code:'invalid_issue_updated_on_merged_completion',
            message:`issue_updated/linear_updated must explicitly confirm "<TICKET> -> Done / <Assignee>" (or "<TICKET>=true") or "kept-open (<reason>)" for every linked ticket (unverified: ${missing.join(', ')}).`
          });
        }
      }
    }
  }

  return {
    ok:blockers.length===0,
    task_type:taskType,
    kind:kind||null,
    parsed:fields,
    blockers,
    warnings
  };
}
