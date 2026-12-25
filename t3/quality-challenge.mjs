// Working evidence is private to one workflow. It never grants approval,
// edits the inbox, starts a worker or authorizes a business operation.
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {checkQuality, substantive, normalize} from './quality.mjs';
import {roleBindings} from './domain-profile.mjs';
import {checkPublicTaskNumberKey} from './task-number.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value, (_,v) =>
  v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)) : v
)).digest('hex');
const rich = tier => tier === 'high_value' || tier === 'product';
const reject = (...errors) => ({ok:false, errors});
const missing = (obj, keys) => keys.filter(k => !substantive(obj?.[k]));
const questions = {
  ui: 'Follow the busiest user from intent to action. Which screen, decision or repeated gesture can disappear? Sketch the new path using difficult real content. Name a user who might be worse off.',
  code: 'Which state, conversion or coordination step creates the bug? Make that state impossible or remove an entire operation. Give a supported caller or race that could refute your approach.',
  performance: 'Start at the resource lower bound. Which I/O, allocation or pass could be eliminated rather than sped up? Predict the gain and a workload where the bottleneck moves.',
  general: 'Build the strongest contrary explanation or no-action option. Identify a primary observation that would reverse the recommendation and the cost of being wrong.'
};

export function challengeEnabled(config) {
  return config?.features?.quality_challenge?.enabled === true;
}

function lookup(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

// A completed step is immutable. Publish fully written files, and allow an
// identical retry after interruption. A new revision gets its own receipt.
function publish(file, value) {
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(value) + '\n', {flag:'wx', mode:0o600});
  try { linkSync(temp, file); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!isDeepStrictEqual(lookup(file), value)) return false;
  } finally { rmSync(temp, {force:true}); }
  return true;
}

// When intake used the native ledger, keep the tier and canonical task ID
// authoritative even if only the handoff CLI runs at the end.
function ledgerTask(root, config, doc) {
  const dbPath = join(root,'t3-workflow.sqlite');
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath,{readOnly:true});
  try {
    // Resolve the canonical owner independently of the caller's task label.
    // In a single-task thread an unrelated alias must not start a new tier.
    const exclusive = config.task_admission?.independent_task_threads === true;
    const rows = db.prepare(`SELECT task_id, data, owner, created_at FROM tasks
      WHERE task_id=? OR canonical_key=? OR (? AND json_extract(owner,'$.thread_id')=?) LIMIT 2`)
      .all(doc.task_id,doc.task_id,Number(exclusive),doc.owner_thread_id);
    if (!rows.length) return null;
    const row=rows[0], data=JSON.parse(row.data);
    if (rows.length!==1 || row.task_id!==doc.task_id ||
        JSON.parse(row.owner)?.thread_id!==doc.owner_thread_id ||
        (data.project_id && data.project_id!==config.project_id)) return {mismatch:true};
    // The authoritative creation time also matters before tiers existed.
    return {tier:data.quality_tier,createdAt:row.created_at};
  } finally { db.close(); }
}

function scope(root, config, doc) {
  const ids = [config.project_id, doc?.owner_thread_id, doc?.task_id];
  if (!ids.every(s => substantive(s) && s.trim() === s && !/[\r\n]/u.test(s))) return null;
  const owner = join(root, 'quality-evidence', hash(ids.slice(0,2)));
  return {ids, owner, dir:join(owner, hash(ids))};
}

function designFields(doc) {
  const {options, choice, tradeoff, why, reference, baseline, lower_bound, held_back_case, comparison_method} = doc;
  return {options, choice, tradeoff, why, reference, baseline, lower_bound, held_back_case, comparison_method};
}

function proposalBrief(doc) {
  const result = checkQuality(doc,{stage:'brief'});
  if (!result.ok) return result;
  if (rich(doc.tier)) {
    if (!substantive(doc.failure_case)) return reject('failure_case');
    result.brief.failure_case = doc.failure_case;
  }
  return result;
}

function ask(brief, id) {
  return {
    brief_id:id, ...brief,
    prompt: [
      'Propose a better mechanism independently. Do not open the owner plan, diff or prior review.',
      questions[brief.domain],
      'Challenge an assumption the request takes for granted. Keep all constraints. Compare to the strongest shipped or real alternative.',
      'Give a falsifiable prediction, cost, cheapest deciding test and a result that would make you withdraw the idea. Do not invent measurements.'
    ].join(' '),
    return_fields:['assumption','mechanism','prediction','cost','test','loses_if']
  };
}

function readChallenge(dir, id) {
  const proposal = lookup(join(dir,'challenge.json'));
  return proposal?.brief_id === id ? proposal : null;
}

export function qualityStep(root, config, doc, {stage,revision}={}) {
  if (!challengeEnabled(config)) return reject('quality_challenge_not_enabled');
  if (stage==='acceptance') return qualityAcceptance(root, config, doc, {service:doc.task_type==='exempt'});
  if (stage==='feedback') return feedback(root, config, doc);
  if (!['start','challenge','design','delivery'].includes(stage)) return reject('invalid_stage');
  if (revision!==undefined && stage!=='delivery') return reject('unexpected_revision');
  const bound = scope(root, config, doc);
  if (!bound || (doc.project_id !== undefined && doc.project_id !== config.project_id)) return reject('quality_identity');
  const {dir,ids} = bound;
  const file = join(dir,'start.json');
  if (stage==='start') {
    const publicNumber = checkPublicTaskNumberKey(root, config, doc.task_id, doc.owner_thread_id, {forQuality: true});
    if (publicNumber) {
      const extra = (substantive(doc.canonical_key) || substantive(doc.goal_key))
        ? ' Put the canonical key (or bound ledger task_id) in task_id (canonical_key/goal_key fields are not used for identity).'
        : '';
      return {ok: false, errors: [publicNumber.code], message: publicNumber.message + extra};
    }
    const result = proposalBrief(doc);
    if (!result.ok) return result;
    const brief = result.brief;
    const task = ledgerTask(root,config,doc);
    if (task?.mismatch || (task?.tier && task.tier!==brief.tier))
      return reject('quality_ledger_mismatch');
    const id = hash([ids,brief]);
    mkdirSync(dir,{recursive:true,mode:0o700});
    try { writeFileSync(join(root,'quality-evidence','.gitignore'),'*\n',{flag:'wx',mode:0o600}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!publish(file,{ids,brief,id})) return reject('different_assignment_already_started');
    return {ok:true,stage,tier:brief.tier,brief_id:id,
      ...(brief.tier==='routine' ? {next:'Keep the scoped fix small. Test one realistic failure.'} : {challenger:ask(brief,id)})};
  }
  const start = lookup(file);
  if (!start || !isDeepStrictEqual(start.ids,ids)) return reject('quality_start_required');
  const {id,brief}=start;
  if (start.id!==hash([ids,brief])) return reject('quality_identity');
  if (!rich(brief.tier)) return reject('lightweight_use_inline_result');
  if (stage==='challenge') {
    const fields = ['assumption','mechanism','prediction','cost','test','loses_if'];
    const errors = missing(doc,[...fields,'source_ref']);
    if (!['worker','critic','reference'].includes(doc.source_kind)) errors.push('source_kind');
    if (doc.source_kind==='reference' && !substantive(doc.limitation)) errors.push('limitation');
    if (doc.source_kind==='reference' && doc.limitation===doc.source_ref) errors.push('reference_limitation');
    if (doc.source_ref===doc.owner_thread_id) errors.push('independent_source_required');
    if (doc.brief_id!==id) errors.push('brief_id');
    if (fields.every(k=>substantive(doc[k])) && new Set(fields.map(k=>normalize(doc[k]))).size!==fields.length)
      errors.push('repeated_proposal_fields');
    if (errors.length) return reject(...errors);
    const record = Object.fromEntries(['brief_id','source_kind','source_ref',...fields].map(k=>[k,doc[k]]));
    if (doc.source_kind==='reference') record.limitation=doc.limitation;
    if (!publish(join(dir,'challenge.json'),record)) return reject('challenge_already_recorded');
    return {ok:true,stage,next:'Reveal the owner plan. Compare both mechanisms on the shared case and one unseen case.'};
  }

  const check = checkQuality(doc,{stage,revision});
  if (!check.ok) return check;
  const neutral=proposalBrief(doc);
  if (!neutral.ok || !isDeepStrictEqual(neutral.brief,brief)) return reject('assignment_changed');
  const challenge=readChallenge(dir,id);
  if (!challenge) return reject('independent_challenge_required');
  const errors = missing(doc,['held_back_case','comparison_method']);
  if (errors.length) return reject(...errors);
  if (normalize(doc.failure_case)===normalize(doc.held_back_case)) return reject('held_back_case_repeats_original');
  const design = hash([id,challenge,designFields(doc)]);
  const designFile = join(dir,'design-'+design+'.json');
  if (stage==='design') {
    if (!publish(designFile,{id,design})) return reject('design_conflict');
    return {ok:true,stage,design};
  }
  if (lookup(designFile)?.design!==design) return reject('check_current_design_first');
  const trial=doc.trial;
  const gaps = missing(trial,['owner_result','challenger_result','held_back_result','decision_reason','evidence_ref']);
  if (!['adopt','retain','combine'].includes(trial?.decision)) gaps.push('decision');
  if (!['changed','failure_found','confirmed'].includes(trial?.effect)) gaps.push('effect');
  if (trial?.decision==='combine' && !substantive(trial.combination_result)) gaps.push('combination_result');
  if (gaps.length) return reject(...gaps.map(k=>'trial.'+k));
  if (doc.independent_alternative!==challenge.mechanism) return reject('challenge_changed');
  const receipt = {id,design,revision,decision:trial.decision,effect:trial.effect,
    report_hash:hash(doc), evidence_ref:trial.evidence_ref};
  if (!publish(join(dir,'delivery-'+hash(revision)+'.json'),receipt)) return reject('revision_already_recorded');
  return {ok:true,stage,revision,decision:trial.decision,effect:trial.effect};
}

function oldOwner(owner) {
  if (!/^[\w][\w:%.\-]*$/u.test(owner)) return null;
  try {
    const result = JSON.parse(execFileSync('t3',['thread','show',owner,'--messages','1','--json'],
      {timeout:8000, maxBuffer:4*1024*1024, encoding:'utf8', stdio:['ignore','pipe','pipe']}));
    return result.error ? null : result.thread;
  } catch { return null; }
}

// The cutover is installation time, never a timestamp supplied by an owner.
// Native ledger reports carry the original creation time from the database.
export function qualityAcceptance(root, config, doc, {lookupOwner=oldOwner,createdAt,registeredTier,service=false}={}) {
  if (!challengeEnabled(config)) return {ok:true,mode:'legacy_profile'};
  const bound=scope(root,config,doc);
  if (!bound || (doc.project_id!==undefined && doc.project_id!==config.project_id)) return reject('quality_identity');
  const {dir,owner,ids}=bound;
  if (createdAt===undefined) {
    const task=ledgerTask(root,config,doc);
    if (task) {
      if (task.mismatch) return reject('quality_ledger_mismatch');
      registeredTier=task.tier;
      createdAt=task.createdAt;
    }
  }
  const start=lookup(join(dir,'start.json'));
  if (!start) {
    if (service && !registeredTier && Object.values(roleBindings(config)).includes(doc.owner_thread_id)) return {ok:true,mode:'service'};
    const since=Date.parse(config.features.quality_challenge.enabled_at);
    if (!registeredTier && !doc.quality_tier && !doc.quality_revision && Number.isFinite(since)) {
      if (createdAt!==undefined) {
        if (Number.isFinite(createdAt) && createdAt<since) return {ok:true,mode:'existing_task'};
      } else if (!existsSync(owner)) {
        const native=lookupOwner(doc.owner_thread_id);
        if (native?.threadId===doc.owner_thread_id && native.projectId===config.project_id &&
            Date.parse(native.createdAt)<since) return {ok:true,mode:'existing_owner'};
      }
    }
    return reject('quality_start_required');
  }
  if (!isDeepStrictEqual(start.ids,ids) || start.id!==hash([ids,start.brief])) return reject('quality_identity');
  const {tier}=start.brief;
  if ((registeredTier && registeredTier!==tier) || (doc.quality_tier!==undefined && doc.quality_tier!==tier))
    return reject('quality_tier_mismatch');
  if (!rich(tier)) {
    if (tier==='standard' && !substantive(doc.quality_result)) return reject('quality_result_required');
    return {ok:true,tier};
  }
  const revision=doc.quality_revision || doc.head_sha;
  if (!substantive(revision) || (doc.head_sha && revision!==doc.head_sha)) return reject('quality_revision_mismatch');
  const receipt=lookup(join(dir,'delivery-'+hash(revision)+'.json'));
  if (receipt?.id!==start.id || receipt.revision!==revision || !substantive(receipt.report_hash) ||
      !/^[a-f0-9]{64}$/.test(receipt.design) || !readChallenge(dir,start.id) ||
      lookup(join(dir,'design-'+receipt.design+'.json'))?.design!==receipt.design) return reject('quality_delivery_required');
  return {ok:true,tier,revision,decision:receipt.decision,effect:receipt.effect};
}

// Only explicit observations qualify as user feedback. Never infer acceptance
// from a passed review, a quiet thread or a missing measurement.
function feedback(root, config, doc) {
  const check=qualityAcceptance(root, config, doc);
  if (!check.ok || !rich(check.tier)) return reject('verified_delivery_required');
  const {dir}=scope(root,config,doc);
  const {first_pass,rework_rounds,extra_minutes,extra_tokens,source_ref}=doc;
  if (!substantive(source_ref) || typeof first_pass!=='boolean' ||
      !Number.isSafeInteger(rework_rounds) || rework_rounds<0 ||
      (extra_minutes!=null && (!Number.isFinite(extra_minutes) || extra_minutes<0)) ||
      (extra_tokens!=null && (!Number.isSafeInteger(extra_tokens) || extra_tokens<0))) return reject('invalid_feedback');
  const item={revision:check.revision, first_pass, rework_rounds, source_ref,
    extra_minutes:extra_minutes??null, extra_tokens:extra_tokens??null};
  if (!publish(join(dir,'feedback.json'),item)) return reject('feedback_already_recorded');
  return {ok:true,stage:'feedback'};
}

export function qualitySummary(root, config) {
  const base=join(root,'quality-evidence');
  const groups={};
  const dirs=dir=>readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory()&&/^[a-f0-9]{64}$/.test(d.name)).map(d=>join(dir,d.name));
  if (existsSync(base)) for (const owner of dirs(base)) for (const dir of dirs(owner)) {
    const start=lookup(join(dir,'start.json'));
    if (!start || start.ids[0]!==config.project_id || start.id!==hash([start.ids,start.brief])) continue;
    const {domain,tier}=start.brief;
    const counts=groups[domain+'/'+tier]??={started:0,proposed:0,compared:0,changed:0,failure_found:0,
      confirmed:0,known_outcomes:0,first_pass:0,rework_rounds:0,extra_minutes:0,minutes_samples:0,extra_tokens:0,token_samples:0};
    counts.started++;
    if (!readChallenge(dir,start.id)) continue;
    counts.proposed++;
    const results=readdirSync(dir).filter(n=>/^delivery-[a-f0-9]{64}\.json$/.test(n))
      .map(n=>lookup(join(dir,n))).filter(r=>r.id===start.id);
    if (!results.length) continue;
    counts.compared++;
    // Count a task once even if it was revised multiple times.
    for (const effect of ['changed','failure_found','confirmed']) {
      if (results.some(r=>r.effect===effect)) { counts[effect]++; break; }
    }
    const observation=lookup(join(dir,'feedback.json'));
    if (!observation || !results.some(r=>r.revision===observation.revision)) continue;
    counts.known_outcomes++;
    if (observation.first_pass) counts.first_pass++;
    counts.rework_rounds+=observation.rework_rounds;
    if (observation.extra_minutes!=null) { counts.extra_minutes+=observation.extra_minutes; counts.minutes_samples++; }
    if (observation.extra_tokens!=null) { counts.extra_tokens+=observation.extra_tokens; counts.token_samples++; }
  }
  return {groups};
}
