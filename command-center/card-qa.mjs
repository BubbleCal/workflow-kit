// Display-only native Hub Q&A. No submission, claim, approval or report rows.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {reportScope} from './material-reports.mjs';
import {matchesExcludeIds, resolveStoredPolicyOrFailClosed} from './waiting-monitor.mjs';
import {classifyWebCard} from '../t3/web-decision-batch.mjs';

export const MAX_QA_BYTES = 256 * 1024;
const text = (s, max=512) => typeof s==='string' && !!s.trim() && Array.from(s).length<=max;
const fields = new Set(['environment_id','project_id','hub_thread_id','event_key','presentation_digest','owner_thread_id','slot',
  'question_message_id','question_position','asked_at','question','answer_message_id','answer_position',
  'answered_at','answer_verbatim','title','tldr','source_refs']);

export function pairId(scope, r) {
  const key = JSON.stringify([scope,r.event_key,r.question_message_id]);
  return 'hub-'+createHash('sha256').update(key).digest('hex');
}

function validPair(row, policy) {
  if (!row || typeof row!=='object' || Object.keys(row).some(k=>!fields.has(k))) return false;
  return text(row.environment_id) && row.environment_id===policy.native_environment_id &&
    row.project_id===policy.native_project_id && row.hub_thread_id===policy.review_hub_id &&
    text(row.event_key) && text(row.owner_thread_id) && text(row.title) &&
    text(row.slot,1) && /^[A-E]$/.test(row.slot) && /^sha256:[0-9a-f]{64}$/.test(row.presentation_digest) &&
    text(row.question_message_id) && text(row.answer_message_id) && row.question_message_id!==row.answer_message_id &&
    Number.isSafeInteger(row.question_position) && row.question_position>=0 &&
    Number.isSafeInteger(row.answer_position) && row.answer_position>row.question_position &&
    text(row.asked_at) && text(row.answered_at) && Date.parse(row.answered_at)>=Date.parse(row.asked_at) &&
    text(row.question,4000) && text(row.answer_verbatim,8000) && text(row.tldr,95) && !/[\r\n]/.test(row.tldr) &&
    Array.isArray(row.source_refs) && row.source_refs.length>0 && row.source_refs.every(s=>text(s));
}

export function checkPairs(source,policy,{inbox,prior}={}) {
  if (source?.schema_version!==1 || !Array.isArray(source.web_card_qa) ||
      Buffer.byteLength(JSON.stringify(source))>MAX_QA_BYTES) throw Error('invalid_qa_file');
  const seen=new Set();
  for (const r of source.web_card_qa) {
    if (!validPair(r,policy)) throw Error('invalid_qa_pair');
    const id=pairId('',r);
    if (seen.has(id)) throw Error('duplicate_qa_pair');
    seen.add(id);
    if (!inbox) continue;
    const old=prior?.web_card_qa?.find(x=>pairId('',x)===id);
    if (old) {
      if (!isDeepStrictEqual(old,r)) throw Error('changed_qa_pair');
      continue;
    }
    const matches=[...inbox.open_decisions,...inbox.pending_completions].filter(c=>c.event_key===r.event_key);
    const card=matches.length===1 && classifyWebCard(matches[0],{inbox});
    if (!card || card.presentation_digest!==r.presentation_digest || card.routing.owner_thread_id!==r.owner_thread_id ||
        card.read_only_reason?.startsWith('conflicting_active_presentation:')) throw Error('qa_source_changed');
    if (matchesExcludeIds(r,policy.exclude_ids)) throw Error('qa_excluded');
  }
  return source.web_card_qa;
}

// The Hub verifies the native messages before publication. Sync may happen
// after closure, so the original version is immutable even when no longer live.
export function ingestPairs(db,projectId,policy,source) {
  const scope=reportScope(projectId,policy);
  if (!scope) return 'qa_policy_unavailable';
  let pairs;
  try { pairs=checkPairs(source,policy); } catch { return 'invalid_card_qa'; }
  const find=db.prepare('SELECT source_json FROM hub_card_qa WHERE id=?');
  const save=db.prepare('INSERT INTO hub_card_qa(id,scope,source_json) VALUES(?,?,?)');
  for (const r of pairs) {
    const id=pairId(scope,r);
    const old=find.get(id);
    if (!old) save.run(id,scope,JSON.stringify(r));
    else if (!isDeepStrictEqual(JSON.parse(old.source_json),r)) return 'changed_qa_pair';
  }
  return null;
}

export function nativeReplies(project,store) {
  if (!store.db || !project.hub_thread_id) return [];
  const policy=resolveStoredPolicyOrFailClosed(project,store);
  const scope=reportScope(project.id,policy);
  if (!scope || policy.review_hub_id!==project.hub_thread_id) return [];
  const snap=store.getProjectOverviewRow(project.id);
  if (!snap || snap.sync_error || snap.inbox?.qa_error) return [];
  const rows=store.db.prepare('SELECT * FROM hub_card_qa WHERE scope=?').all(scope);
  return rows.flatMap(({source_json,id,read_at})=>{
    if (matchesExcludeIds(source_json,policy.exclude_ids)) return [];
    const r=JSON.parse(source_json);
    if (!validPair(r,policy)) return [];
    return [{item_id:id,source:'hub',project_id:project.id,event_key:r.event_key,
      presentation_digest:r.presentation_digest,owner_thread_id:r.owner_thread_id,
      question:r.question,answered_at:Date.parse(r.answered_at),read_at,
      answer:{title:r.title,tldr:r.tldr,details:r.answer_verbatim}}];
  });
}
