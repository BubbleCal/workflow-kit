const VALID_KINDS=new Set(['decision','completion','review_ready','hard_blocker']);
const VALID_TASK_TYPES=new Set(['implementation','research','exempt']);
const REQUIRED_FIELDS=['kind','event_key','task_id','owner_thread_id','title','background','summary','links'];
const PROTOCOL_METADATA_FIELDS=['protocol','owner_settleable'];
const KNOWN_FIELDS=new Set([...REQUIRED_FIELDS,...PROTOCOL_METADATA_FIELDS,'review_gate','options','vm_disposition','clock_wake','schedule_ref']);
const VALID_OWNER_THREAD_ID=/^[A-Za-z0-9:._%-]+$/;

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

export function preflightHandoff(text,{taskType='implementation'}={}){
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
  if(taskType==='implementation'){
    const hasGate1Approve=/Gate1\s*=\s*APPROVE\b/i.test(gate);
    const hasGate1Escalate=/Gate1\s*=\s*ESCALATE\b/i.test(gate);
    const hasGate1Exempt=/Gate1\s*=\s*EXEMPT\b/i.test(gate);
    const hasGate1=hasGate1Approve||hasGate1Escalate||hasGate1Exempt;
    const hasGate2=/Gate2\s*=\s*(APPROVE|ESCALATE)\b/i.test(gate);
    const isPreCodingGate1Escalation=kind==='decision'&&hasGate1Escalate;
    if(!gate||!hasGate1||(!isPreCodingGate1Escalation&&!hasGate2)){
      blockers.push({
        code:'missing_review_gate',
        message:'Implementation/architecture/bugfix/benchmark handoffs require review_gate with Gate1=APPROVE|ESCALATE|EXEMPT and Gate2=APPROVE|ESCALATE receipts (or Gate1=ESCALATE on a pre-coding decision handoff, REVIEW_GATE.md).'
      });
    }
  }else if(taskType==='research'){
    const hasGate2=/Gate2\s*=\s*(APPROVE|ESCALATE)\b/i.test(gate);
    if(!gate||!hasGate2){
      blockers.push({
        code:'missing_review_gate',
        message:'Research handoffs require review_gate with a Gate2=APPROVE|ESCALATE receipt (REVIEW_GATE.md).'
      });
    }
  }

  // Numeric options check for decision / review_ready
  const options=fields.options??'';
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

  return {
    ok:blockers.length===0,
    task_type:taskType,
    kind:kind||null,
    parsed:fields,
    blockers,
    warnings
  };
}
