import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,cpSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {T3NativeLedger,runT3Ledger} from './t3-native-ledger.mjs';
import {nativePrOperation} from './t3-pr-authorization.mjs';
import {passedReviewGates} from './test-fixtures/pr-review.mjs';
import {detachLegacyRuntime} from '../t3/policy-store.mjs';
import {fork,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {approvalPolicyText} from '../t3/approval-policy.mjs';

const NOW=Date.parse('2026-11-12T06:00:00Z'),head='a'.repeat(40),url='https://github.com/example/service/pull/14';
const sha=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'t3-native-pr-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env=process.env.T3CODE_THREAD_ID;t.after(()=>{if(env===undefined)delete process.env.T3CODE_THREAD_ID;else process.env.T3CODE_THREAD_ID=env;});
  process.env.T3CODE_THREAD_ID='maintenance';
  const save=(n,v)=>{const p=join(root,n);writeFileSync(p,JSON.stringify(v));return p;};
  const proof=(n,thread,items=[],extra={})=>({source:'t3code.mcp.t3_thread_read',evidence_ref:save(n,{thread:{threadId:thread,projectId:'project',runtimeMode:'full-access',archived:false,...extra},items})});
  const human=(n,text,extra={})=>proof(n,'owner',[{type:'user_message',messageId:n,runId:n+'-run',createdBy:'user',creationSource:'server',visibility:'local',textTruncated:false,updatedAt:new Date(NOW-1000).toISOString(),text,...extra}]);
  const manifest=save('manifest.json',{target_t3_thread_id:'maintenance',old_local:{root}});
  const authority_ref=save('migration-authority.json',{thread:{id:'01a1acc4-a8af-7b72-87a7-30209ea4c70c'},turns:[{items:[{type:'userMessage',id:'human',content:[{type:'text',text:'所有任务暂停 maintenance'}]}]}]});
  const config={backend:'t3-native',project_id:'project',processing:false,roles:{main:'main',maintenance:'maintenance'},migration:{paused:true,manifest,manifest_sha256:sha(manifest),authority_ref,human_message_id:'human',exempt_thread_id:'maintenance',resumption:{target_thread_ids:['owner']}}};save('t3-workflow.json',config);
  const policy={schema_version:1,source_message_id:'route',default_channel_id:'CDEFAULT',routes:[{scope:'lancedb_functions',channel_id:'CFUNCTIONS',delivery_hold:{active:true,source_message_id:'functions-hold',evidence_ref:'old-human'}}],personal_review:{enabled:true,source_message_id:'personal-rule',thread_id:'old-main',evidence_ref:'old-human',authorizations:[]},merge_holds:[{task_id:'T-014',pr_url:url,decision:'hold_merge',head_sha:null,reason:'Investigate performance regression and establish actual product benefit before renewed delivery decision',source_message_id:'old-hold',verified_at:new Date(NOW-86400000).toISOString(),source_thread_id:'old-main',actual_human_verified:true,evidence_ref:'old-human'}]};
  save('channels.json',policy);save('instance.json',{threads:{inbox:'old-main'},scope:{repositories:['example/service']},identity:{github_login:'author'},delivery:{slack_enabled:true,ready_enabled:true,slack_channel_id:'CDEFAULT',merge_enabled:true,approver_login:'Xuanwo',slack_routing_file:'channels.json'}});
  save('pr-review-window.json',{timezone:'Asia/Shanghai',blocked_start_inclusive:'03:00:00',blocked_end_exclusive:'10:00:00'});save('dependency-policy.json',null);
  const old=new DatabaseSync(join(root,'control.sqlite'));old.exec('CREATE TABLE actions(action_key TEXT,kind TEXT,payload TEXT,state TEXT,receipt TEXT)');t.after(()=>old.close());
  const runtime=save('runtime.json',{catalog:[{id:'T-014',state:'accepted'}],tasks:[{runtime_task:{task_id:'T-014',owner_id:'old-owner',contract:{pull_requests:[{repository:'example/service',pr_number:14}]}}}]});
  const l=new T3NativeLedger(root);t.after(()=>l.close());l.db.exec('CREATE TABLE migration_records(source_key TEXT PRIMARY KEY,data TEXT); CREATE TABLE migration_resumptions(source_key TEXT PRIMARY KEY,data TEXT)');
  const r={source_task_id:'T-014',source_host:'local',source_thread_id:'old-owner',source_task_context_ref:runtime,snapshots:[{path:runtime,sha256:sha(runtime)}],destination:{threadId:'owner',projectId:'project'}};
  l.db.prepare('INSERT INTO migration_records VALUES (?,?)').run('source',JSON.stringify(r));l.db.prepare('INSERT INTO migration_resumptions VALUES (?,?)').run('source',JSON.stringify({thread_id:'owner',action:'handoff_then_resume_original_scope'}));
  const identity={task_id:'T-014',pr_url:url,head_sha:head};
  const text=`请亲自检查 ${url} 当前 head ${head} 首查询变慢，总 CPU 增加。不包含发布、部署或解除其他渠道 hold\n已亲自审阅，允许送审及条件合并（推荐）`;
  const repair='#14 授权和原 owner 的迁移映射，保留所有 CI、审批、渠道、窗口和 expected-head 门禁\n允许交给现有维护负责人修复（推荐）';
  const input={op:'pr_authorization_record',...identity,caller_proof:proof('maintenance.json','maintenance'),native_proof:human('personal.json',text),source_message_id:'personal.json',repair_proof:human('repair.json',repair),repair_message_id:'repair.json',supersedes_hold_message_ids:['old-hold']};
  const op=i=>nativePrOperation(l,i,{now:NOW});
  const record=()=>op(input);
  const checkInput=(kind='slack_pr')=>{
    const version=op({op:'pr_authorization_get',...identity}).policy_version,gates=passedReviewGates(NOW,head,url);
    const e={...gates,task_id:'T-014',executor_thread_id:'owner',verified_at:new Date(NOW).toISOString(),scope_authorized:true,authorization_ref:input.native_proof.evidence_ref,policy_version:version,current_policy_version:version,stopped:false,pr_owner:'author',pr_url:url,pr_open:true,pr_draft:false,ordinary_change:false,material_findings_open:false,validation_current:true,technical_review_current:true,current_head_sha:head,already_announced:false,review_routing:{scope:'default',verified:true,pr_url:url,head_sha:head,evidence_ref:'scope'},pr_impact:{pr_url:url,head_sha:head,checked_at:new Date(NOW).toISOString(),owner_thread_id:'owner',evidence_ref:'diff',reason:'Complete diff and limits assessed',breaking_change:false,format_change:true,broad_impact:true,high_risk:true,labels_complete:true,labels:[]},approver:'Xuanwo',approver_identity_verified:true,approval_state:'APPROVED',approved_head_sha:head,required_checks_pass:true,repository_rules_satisfied:true,mergeable:true,admin_override:false};
    const snapshot={repository:'example/service',pr_number:14,head_sha:head,head_before:head,head_after:head,checked_at:new Date(NOW).toISOString(),evidence_ref:'complete-feedback',complete:{reviews:true,review_comments:true,issue_comments:true,review_threads:true},reviews:gates.gatekeeper.reviews,review_comments:[],issue_comments:[],review_threads:[]};
    return {op:'pr_action_check',...identity,kind,payload:{pr_url:url,message:url,channel_id:'CDEFAULT',expected_head_sha:head},evidence:e,feedback_snapshot:snapshot,feedback_decisions:[{key:'example/service#14:review:1',digest:null,disposition:'informational',reason:'Approve without code findings; full body assessed',evidence_ref:'semantic-assessment',current_code_relevance_verified:true}]};
  };
  // Obtain the public feedback digest from the same complete source, as owners do.
  const ready=kind=>{const c=checkInput(kind);const status=op({...c,feedback_decisions:[]}).feedback_status;const row=status.items[0];c.feedback_decisions[0].digest=row.digest;return c;};
  return {root,l,old,save,proof,human,config,policy,input,op,record,ready,identity,text};
}
test('concurrent native claim callers get one permission for a PR action',async t=>{
  const f=fixture(t);
  f.record();
  const input={...f.ready(),op:'pr_action_claim',caller_proof:f.proof('concurrent-owner.json','owner')};
  const script=join(f.root,'concurrent-claim.mjs');
  writeFileSync(script,`
    import {T3NativeLedger} from ${JSON.stringify(new URL('./t3-native-ledger.mjs',import.meta.url).href)};
    import {nativePrOperation} from ${JSON.stringify(new URL('./t3-pr-authorization.mjs',import.meta.url).href)};
    const ledger=new T3NativeLedger(process.argv[2]);
    ledger.db.exec('PRAGMA busy_timeout=5000');
    process.once('message',({input,now})=>{
      try {
        const result=nativePrOperation(ledger,input,{now});
        process.send({send:result.send,duplicate:result.reasons?.some(reason=>reason.endsWith(':claimed'))??false});
      } catch (error) {
        process.send({error:error.message});
      } finally {
        ledger.close();
        process.disconnect();
      }
    });
    process.send('ready');
  `);
  const children=['first','second'].map(()=>fork(script,[f.root],{
    env:{...process.env,T3CODE_THREAD_ID:'owner'},stdio:['ignore','ignore','ignore','ipc'],
  }));
  t.after(()=>children.forEach(child=>{if(child.exitCode===null)child.kill();}));
  const exits=children.map(child=>once(child,'exit'));
  await Promise.all(children.map(async child=>{
    const [status]=await once(child,'message');
    assert.equal(status,'ready');
  }));
  const results=await Promise.all(children.map(async (child,index)=>{
    const reply=once(child,'message');
    child.send({input:{...input,action_key:`concurrent-${index}`},now:NOW});
    const [result]=await reply;
    return result;
  }));
  assert.deepEqual(await Promise.all(exits),[[0,null],[0,null]]);
  assert.deepEqual(results.map(result=>result.send).sort(),[false,true]);
  assert.equal(results.find(result=>!result.send).duplicate,true);
  assert.equal(f.l.db.prepare("SELECT count(*) AS total FROM native_pr_actions WHERE state='claimed'").get().total,1);
});

test('public native record preserves exact source and is idempotent without rewriting old Main/policy',t=>{
  const f=fixture(t),before=readFileSync(join(f.root,'channels.json'),'utf8');
  const r=runT3Ledger(f.root,f.input);assert.equal(r.recorded,true);assert.equal(f.record().already_recorded,true);
  assert.equal(r.authorization.source.thread_id,'owner');assert.equal(r.authorization.source.text,f.text);assert.equal(r.authorization.release,false);
  assert.equal(readFileSync(join(f.root,'channels.json'),'utf8'),before);
  assert.equal(f.op({...f.ready(),op:'pr_action_check'}).allowed,true);
  assert.equal(f.op(f.ready('merge')).allowed,true);
});
test('reject relays, inherited/truncated/wrong-owner sources and mismatched task/PR/head/resume scope',t=>{
  for(const change of [{createdBy:'agent',creationSource:'mcp'},{visibility:'inherited'},{textTruncated:true},{sourceThreadId:'other'}]){
    const f=fixture(t);f.input.native_proof=f.human('personal.json',f.text,change);assert.throws(f.record,/Direct complete human/);
  }
  for(const patch of [{task_id:'T-999'},{pr_url:url+'9'},{head_sha:'b'.repeat(40)}]){const f=fixture(t);assert.throws(()=>f.op({...f.input,...patch}));}
  const f=fixture(t);f.config.migration.resumption.target_thread_ids=[];f.l.config=f.config;assert.throws(f.record,/not allowlisted/);
});
test('CI, GK, complete feedback, routing, window, personal-risk assessment and designated merge approval remain gates',t=>{
  const f=fixture(t);f.record();
  for(const [kind,patch,reason] of [['slack_pr',{validation_current:false},'current_head_validation_or_review_missing'],['slack_pr',{already_announced:true},'already_announced_or_unknown'],['slack_pr',{stopped:true},'human_hold_or_unknown_stop_state'],['merge',{approval_state:'REVIEW_REQUIRED'},'designated_approval_missing'],['merge',{repository_rules_satisfied:false},'repository_merge_requirements_unsatisfied'],['merge',{admin_override:true},'admin_override_forbidden'],['slack_pr',{executor_thread_id:'maintenance'},'original_native_owner_required']]){
    const c=f.ready(kind);c.evidence={...c.evidence,...patch};assert.ok(f.op(c).reasons.includes(reason));
  }
  const ci=f.ready();ci.evidence.applicable_ci.checks[0].conclusion='skipped';assert.ok(f.op(ci).reasons.includes('current_applicable_CI_not_passed'));
  const gk=f.ready();gk.evidence.gatekeeper=structuredClone(gk.evidence.gatekeeper);gk.evidence.gatekeeper.reviews[0].commit_id='b'.repeat(40);assert.ok(f.op(gk).reasons.includes('current_head_Gatekeeper_approval_required'));
  const route=f.ready();route.evidence.review_routing.scope='lancedb_functions';route.payload.channel_id='CFUNCTIONS';assert.ok(f.op(route).reasons.includes('review_delivery_paused_by_user'));
  const wrong=f.ready();wrong.payload.channel_id='COTHER';assert.ok(f.op(wrong).reasons.includes('slack_destination_forbidden'));
  const feedback=f.ready();feedback.feedback_decisions[0].disposition='actionable';assert.ok(f.op(feedback).reasons.includes('material_review_feedback_open'));
  const missing=f.ready();delete missing.feedback_snapshot.complete.issue_comments;assert.throws(()=>f.op(missing),/Complete all-author/);
  const night=Date.parse('2026-11-12T20:00:00Z'),c=f.ready();delete c.feedback_snapshot;assert.ok(nativePrOperation(f.l,c,{now:night}).reasons.includes('review_delivery_blackout'));
});
test('new hold/policy edits and historical uncertain/sent actions cannot be waived by recorded permission',t=>{
  const f=fixture(t);f.record();let c=f.ready('merge');
  f.policy.merge_holds.push({...f.policy.merge_holds[0],source_message_id:'later-hold',reason:'Stop until new decision'});f.save('channels.json',f.policy);
  assert.ok(f.op(c).reasons.includes('policy_changed_or_unknown'));c=f.ready('merge');assert.ok(f.op(c).reasons.includes('merge_explicitly_held_by_user'));
  f.old.prepare('INSERT INTO actions VALUES (?,?,?,?,?)').run('old-unknown','slack_pr',JSON.stringify({message:url}),'uncertain','original-receipt');
  assert.ok(f.op(f.ready()).reasons.some(r=>r.includes('old-unknown:uncertain')));
  assert.ok(f.op(f.ready('merge')).reasons.some(r=>r.includes('old-unknown:uncertain')));
  f.old.prepare("UPDATE actions SET state='sent'").run();assert.ok(f.op(f.ready()).reasons.some(r=>r.includes('old-unknown:sent')));
});
test('one human message holding several tasks resolves only the exact task/PR and original hold version',t=>{
  const f=fixture(t);
  f.policy.merge_holds.push({...f.policy.merge_holds[0],task_id:'T-005',pr_url:'https://github.com/example/service/pull/5'});
  f.save('channels.json',f.policy);f.record();
  assert.equal(f.op(f.ready('merge')).allowed,true);
  const saved=JSON.parse(readFileSync(join(f.root,'channels.json')));
  assert.equal(saved.merge_holds.length,2);assert.deepEqual(saved.merge_holds[1],f.policy.merge_holds[1]);
  f.policy.merge_holds[0].reason='Updated human hold on same source';f.save('channels.json',f.policy);
  assert.ok(f.op(f.ready('merge')).reasons.includes('merge_explicitly_held_by_user'));
});
test('only actual owner claims once; unknown blocks new keys and exact receipts reconcile without replay',t=>{
  const f=fixture(t);f.record();const c={...f.ready(),op:'pr_action_claim',action_key:'send-1',caller_proof:f.proof('owner-read.json','owner')};
  assert.throws(()=>f.op(c),/Actual original native caller/);process.env.T3CODE_THREAD_ID='owner';
  const permit=f.op(c);assert.equal(permit.send,true);assert.equal(permit.valid_until,NOW+60000);
  assert.equal(f.op({...c,action_key:'different-key'}).send,false);
  const settle={op:'pr_action_settle',action_key:permit.action_key,attempt_id:permit.attempt_id,caller_proof:c.caller_proof,outcome:'uncertain',receipt_ref:f.save('unknown.json',{error:'connection lost'})};
  assert.equal(f.op(settle).state,'uncertain');assert.equal(f.op({...c,action_key:'retry'}).send,false);
  assert.throws(()=>f.op({...settle,op:'pr_action_reconcile',outcome:'not_sent'}),/unsupported non-delivery/);
  const receipt=f.save('slack-receipt.json',{ok:true,channel:'CDEFAULT',ts:'123.456',message:{text:url}});
  assert.equal(f.op({...settle,op:'pr_action_reconcile',outcome:'sent',receipt_ref:receipt}).state,'sent');
  assert.equal(f.op({...c,action_key:'new-head-retry'}).send,false);
});
test('merge settlement preserves raw tool envelopes and requires exact PR/head and successful merge result',t=>{
  const f=fixture(t);f.record();process.env.T3CODE_THREAD_ID='owner';
  const claim=f.op({...f.ready('merge'),op:'pr_action_claim',action_key:'merge-1',caller_proof:f.proof('caller.json','owner')});
  assert.equal(claim.send,true);
  const settle={op:'pr_action_settle',action_key:claim.action_key,attempt_id:claim.attempt_id,caller_proof:f.proof('settler.json','owner'),outcome:'sent'};
  for(const patch of [{pr_url:url+'9'},{expected_head_sha:'b'.repeat(40)},{response:{isError:true}},{response:{structuredContent:{merged:false,sha:'merge-commit'}}}]){
    const receipt={pr_url:url,expected_head_sha:head,response:{isError:false,structuredContent:{merged:true,sha:'merge-commit'}},...patch};
    assert.throws(()=>f.op({...settle,receipt_ref:f.save('bad.json',receipt)}),/receipt|not a sent/);
  }
  const ref=f.save('actual.json',{pr_url:url,expected_head_sha:head,response:{isError:false,structuredContent:{merged:true,sha:'merge-commit'}}});
  assert.equal(f.op({...settle,receipt_ref:ref}).state,'sent');
});

function detach(f){
  f.config.task_admission={paused:true};f.save('t3-workflow.json',f.config);
  f.old.exec("CREATE TABLE settings(key TEXT,value TEXT); INSERT INTO settings VALUES ('processing','off')");
  const proof=f.proof('reform.json','maintenance',[{type:'user_message',messageId:'reform',createdBy:'user',creationSource:'web',visibility:'local',textTruncated:false,text:'开始改造吧'}]);
  const input={native_proof:proof,source_message_id:'reform',verbatim_text:'开始改造吧'};
  const receipt=detachLegacyRuntime(f.root,input);
  f.l.config=JSON.parse(readFileSync(join(f.root,'t3-workflow.json')));f.l.nativeControl=true;
  return {receipt,input};
}

function nativeGrant(f,{creationSource='server',conditional=false,answer,short=true,shortLength=8}={}){
  // The mapped native owner survives even when the archived runtime has no
  // accepted task row or PR enrollment. These are deliberately empty.
  const path=f.save('runtime.json',{catalog:[],tasks:[]});
  const row=JSON.parse(f.l.db.prepare('SELECT data FROM migration_records').get().data);
  row.snapshots=[{path,sha256:sha(path)}];f.l.db.prepare('UPDATE migration_records SET data=?').run(JSON.stringify(row));
  const chosen=answer??(conditional?'已亲自审阅，允许送审及条件合并':'已亲自看过，允许按原门禁送审');
  const text=`请亲自检查 ${url}，head ${short?head.slice(0,shortLength):head}；后续仍须满足原有门禁。\n${chosen}`;
  const native_proof=f.human('native-answer.json',text,{creationSource});
  const binding_proof={owner_native_proof:f.proof('owner-link.json','owner',[],{pullRequests:[{url,repository:'example/service',number:14}]}),pr_native_proof:{evidence_ref:f.save('pr-proof.json',{structuredContent:{url,number:14,head_sha:head,draft:true,state:'open'}})}};
  const input={op:'pr_authorization_record',...f.identity,caller_proof:f.input.caller_proof,native_proof,source_message_id:'native-answer.json',binding_proof,
    decision:conditional?'allow_external_review_and_conditional_merge':'allow_external_review'};
  for(const key of Object.keys(f.input))delete f.input[key];Object.assign(f.input,input);
  // This fixture has no historical hold for this newly bound PR.
  f.policy.merge_holds=[];f.save('channels.json',f.policy);
  return f.input;
}
test('native web/server grants bind existing owner and verified abbreviated head without runtime enrollment or separate repair Ask',t=>{
  for(const creationSource of ['web','server']){
    const f=fixture(t);nativeGrant(f,{creationSource});const r=f.record();
    assert.equal(r.authorization.conditional_merge,false);assert.equal(r.authorization.external_review,true);
    assert.equal(r.authorization.head_resolution.mentioned_head,head.slice(0,8));assert.equal(r.authorization.head_resolution.full_head,head);
    assert.ok(r.authorization.source.text.includes('head '+head.slice(0,8)+'；'));
    assert.equal(r.authorization.repair_source,undefined);assert.equal(f.record().already_recorded,true);
    assert.equal(f.op(f.ready()).allowed,true);
    for(const ordinary_change of [true,false]){const c=f.ready('merge');c.evidence.ordinary_change=ordinary_change;assert.ok(f.op(c).reasons.includes('native_authorization_external_review_only'));}
  }
});
test('native conditional merge comes only from the human answer, not a requested enum or review-implies-merge policy',t=>{
  const f=fixture(t);nativeGrant(f);assert.throws(()=>f.op({...f.input,decision:'allow_external_review_and_conditional_merge'}),/actual human answer/);
  const yes=fixture(t);nativeGrant(yes,{conditional:true,creationSource:'web'});assert.equal(yes.record().authorization.conditional_merge,true);
  assert.equal(yes.op(yes.ready('merge')).allowed,true);
  const held=yes.ready('merge');held.evidence.approval_state='REVIEW_REQUIRED';assert.ok(yes.op(held).reasons.includes('designated_approval_missing'));
});
test('T-032 first-person inspection and conditional merge answer resolves a verified seven-character head without waiving merge gates',t=>{
  const f=fixture(t);nativeGrant(f,{conditional:true,shortLength:7,answer:'我已看过，允许送审及满足条件后合并'});
  const grant=f.record().authorization;
  assert.equal(grant.conditional_merge,true);assert.equal(grant.head_resolution.mentioned_head,head.slice(0,7));
  assert.equal(f.op(f.ready()).allowed,true);assert.equal(f.op(f.ready('merge')).allowed,true);
  for(const patch of [{approval_state:'REVIEW_REQUIRED'},{repository_rules_satisfied:false},{admin_override:true}]){
    const c=f.ready('merge');Object.assign(c.evidence,patch);assert.equal(f.op(c).allowed,false);
  }
  const changed=fixture(t);nativeGrant(changed,{conditional:true,shortLength:7,answer:'我已看过，允许送审及满足条件后合并'});
  changed.save('pr-proof.json',{url,number:14,head_sha:'b'.repeat(40)});assert.throws(changed.record,/GitHub PR\/full head/);
});
test('a user/server-shaped administrative withdrawal is never a personal review or merge grant',t=>{
  const f=fixture(t);nativeGrant(f,{conditional:true,shortLength:7,answer:'Administrative reconciliation by the T-032 agent, not a new human answer or approval: withdraw this obsolete maintenance-permission question. Preserve the original product authorization.'});
  assert.throws(f.record,/Explicit personal inspection answer/);
  assert.equal(f.l.db.prepare('SELECT count(*) AS n FROM native_pr_authorizations').get().n,0);
});
function normalizedSlackCase(t){
  const f=fixture(t);nativeGrant(f);f.record();
  f.l.config.sources={slack:{account:{user_id:'UOWNER'}}};process.env.T3CODE_THREAD_ID='owner';
  const caller_proof=f.proof('normalized-caller.json','owner');
  const permit=f.op({...f.ready(),op:'pr_action_claim',action_key:'normalized-send',caller_proof});assert.equal(permit.send,true);
  f.op({op:'pr_action_settle',action_key:permit.action_key,attempt_id:permit.attempt_id,caller_proof,outcome:'uncertain',receipt_ref:f.save('normalized-unknown.json',{error:'success fields not in raw Slack shape'})});
  const ts='1794498952.621389',message_link='https://example.slack.com/archives/CDEFAULT/p1794498952621389';
  const raw={content:[{type:'text',text:JSON.stringify({message_link,message_context:{message_ts:ts,channel_id:'CDEFAULT'}})}],structuredContent:null,isError:false};
  const text=`=== THREAD PARENT MESSAGE ===\nFrom: Owner <owner@example.com> (UOWNER)\nTime: 2026-11-12 23:55:52 CST\nMessage TS: ${ts}\n<${url}|${url.slice(8)}>\n*Sent using* <@UAPP|ChatGPT>\n\nNo thread messsages\n`;
  const readback={content:[{type:'text',text:JSON.stringify({messages:text,pagination_info:'There are no more messages in this thread.\n'})}],structuredContent:null,isError:false};
  const input={op:'pr_action_reconcile',action_key:permit.action_key,attempt_id:permit.attempt_id,caller_proof,outcome:'sent',receipt_ref:f.save('normalized-send.json',raw),
    slack_readback:{source:'slack.read_thread',channel_id:'CDEFAULT',message_ts:ts,evidence_ref:f.save('normalized-readback.json',readback)}};
  return {...f,input,raw,text,readback};
}
test('normalized Slack location receipt plus exact independent readback reconciles unknown without fabricating raw success fields',t=>{
  const f=normalizedSlackCase(t),r=f.op(f.input);assert.equal(r.state,'sent');assert.equal(r.retry_allowed,false);
  assert.equal(r.verification.authored_message,url);assert.equal(r.verification.connector_attribution,true);
  const receipt=JSON.parse(f.l.db.prepare('SELECT receipt FROM native_pr_actions').get().receipt);
  assert.deepEqual(receipt.native_result,f.raw);assert.equal(receipt.native_result.ok,undefined);
  const g=f.op({op:'pr_authorization_get',...f.identity}).authorization;assert.equal(g.conditional_merge,false);
  assert.equal(f.op({...f.ready(),op:'pr_action_claim',action_key:'do-not-resend',caller_proof:f.input.caller_proof}).send,false);
});
test('normalized Slack reconciliation rejects absent/mismatched readback, author/content edits, errors and wrong permalink, preserving unknown',t=>{
  const f=normalizedSlackCase(t);
  const bad=[{slack_readback:undefined},{slack_readback:{...f.input.slack_readback,channel_id:'COTHER'}},{slack_readback:{...f.input.slack_readback,message_ts:'1794498952.999999'}},{attempt_id:'other-attempt'}];
  for(const patch of bad)assert.throws(()=>f.op({...f.input,...patch}));
  for(const text of [f.text.replace('1794498952.621389','1794498952.999999'),f.text.replace('(UOWNER)','(UOTHER)'),f.text.replace(url,url+'9'),f.text.replace('*Sent using*','Authored extra commentary\n*Sent using*')]){
    f.save('normalized-readback.json',{...f.readback,content:[{type:'text',text:JSON.stringify({messages:text,pagination_info:'There are no more messages in this thread.\n'})}]});assert.throws(()=>f.op(f.input));
  }
  f.save('normalized-readback.json',{...f.readback,isError:true});assert.throws(()=>f.op(f.input),/readback returned an error/);
  f.save('normalized-readback.json',f.readback);
  f.save('normalized-send.json',{message_link:'https://example.slack.com/archives/COTHER/p1794498952621389',message_context:{message_ts:'1794498952.621389',channel_id:'CDEFAULT'}});
  assert.throws(()=>f.op(f.input),/permalink/);
  assert.equal(f.l.db.prepare('SELECT state FROM native_pr_actions').get().state,'uncertain');
});
function previewSlackCase(t){
  const f=normalizedSlackCase(t);
  const detailed=f.text.replace('\n\nNo thread',`\nApp notification from App (${url}): Generated PR summary\nGenerated preview continuation...\n\nNo thread`);
  f.save('normalized-readback.json',{...f.readback,content:[{type:'text',text:JSON.stringify({messages:detailed,pagination_info:'There are no more messages in this thread.\n'})}]});
  const concise=`THREAD: <${url}|${url.slice(8)}>\n*Sent using* <@UAPP|ChatGPT> [Owner <owner@example.com>]\n\nNo thread messsages\n`;
  const conciseResponse={content:[{type:'text',text:JSON.stringify({messages:concise,pagination_info:'There are no more messages in this thread.\n'})}],structuredContent:null,isError:false};
  f.input.slack_readback.concise_readback={source:'slack.read_thread',response_format:'concise',channel_id:'CDEFAULT',message_ts:'1794498952.621389',evidence_ref:f.save('concise-readback.json',conciseResponse)};
  return {...f,detailed,concise,conciseResponse};
}
test('generated PR unfurl reconciles only with paired exact authored-content readback; original detailed preview remains intact',t=>{
  const f=previewSlackCase(t),before=readFileSync(f.input.slack_readback.evidence_ref,'utf8'),r=f.op(f.input);
  assert.equal(r.state,'sent');assert.equal(r.retry_allowed,false);assert.equal(r.verification.authored_message,url);
  assert.equal(r.verification.generated_preview.url,url);
  assert.equal(readFileSync(f.input.slack_readback.evidence_ref,'utf8'),before);
  assert.ok(JSON.stringify(r.verification.readback.native_result).includes('Generated preview continuation'));
});
test('preview labels alone do not bypass authored-text or location/sender checks; mismatched paired reads leave action uncertain',t=>{
  const f=previewSlackCase(t),paired=f.input.slack_readback.concise_readback;
  delete f.input.slack_readback.concise_readback;assert.throws(()=>f.op(f.input),/independent same-location/);f.input.slack_readback.concise_readback=paired;
  for(const patch of [{channel_id:'COTHER'},{message_ts:'1794498952.999999'}]){
    f.input.slack_readback.concise_readback={...paired,...patch};assert.throws(()=>f.op(f.input),/same-location/);
  }
  f.input.slack_readback.concise_readback=paired;
  for(const message of [f.concise.replace(url,url+'9'),f.concise.replace('Owner <owner@example.com>','Other <other@example.com>'),f.concise.replace(' [Owner','\nExtra authored commentary [Owner')]){
    f.save('concise-readback.json',{...f.conciseResponse,content:[{type:'text',text:JSON.stringify({messages:message,pagination_info:'There are no more messages in this thread.'})}]});
    assert.throws(()=>f.op(f.input),/exact authored URL/);
  }
  f.save('concise-readback.json',f.conciseResponse);
  for(const detailed of [f.detailed.replace(`App notification from App (${url})`,`App notification from App (${url}9)`),f.detailed.replace('App notification','Extra authored commentary\nApp notification')]){
    f.save('normalized-readback.json',{...f.readback,content:[{type:'text',text:JSON.stringify({messages:detailed,pagination_info:'There are no more messages in this thread.'})}]});
    assert.throws(()=>f.op(f.input),/canonical PR URL/);
  }
  assert.equal(f.l.db.prepare('SELECT state FROM native_pr_actions').get().state,'uncertain');
});
function reactionSlackCase(t){
  const f=previewSlackCase(t),reactions='Reactions: eyes (1), white_check_mark (1)';
  const detailed=f.text.replace('\n\nNo thread',`\n${reactions}\n\nNo thread`);
  const saveDetailed=text=>f.save('normalized-readback.json',{...f.readback,content:[{type:'text',text:JSON.stringify({messages:text,pagination_info:'There are no more messages in this thread.\n'})}]});
  saveDetailed(detailed);return {...f,detailed,reactions,saveDetailed};
}
test('reaction metadata requires paired authored-content proof and preserves original receipts and no-retry',t=>{
  const f=reactionSlackCase(t),before=readFileSync(f.input.slack_readback.evidence_ref,'utf8'),r=f.op(f.input);
  assert.equal(r.state,'sent');assert.equal(r.retry_allowed,false);
  assert.equal(r.verification.reaction_metadata.rendered,f.reactions);
  assert.equal(r.verification.authored_message,url);assert.equal(r.verification.connector_attribution,true);
  assert.equal(readFileSync(f.input.slack_readback.evidence_ref,'utf8'),before);
  assert.ok(JSON.stringify(r.verification.readback.native_result).includes(f.reactions));
  assert.equal(f.op({...f.ready(),op:'pr_action_claim',action_key:'reaction-no-resend',caller_proof:f.input.caller_proof}).send,false);
});
test('reaction label cannot hide authored commentary, malformed counts, mismatched identity or unpaired evidence',t=>{
  const f=reactionSlackCase(t),paired=f.input.slack_readback.concise_readback;
  delete f.input.slack_readback.concise_readback;assert.throws(()=>f.op(f.input));f.input.slack_readback.concise_readback=paired;
  for(const text of [
    f.detailed.replace(f.reactions,f.reactions+'\nExtra authored commentary'),
    f.detailed.replace(f.reactions,'Extra authored commentary\n'+f.reactions),
    f.detailed.replace('*Sent using* <@UAPP|ChatGPT>\n'+f.reactions,f.reactions+'\n*Sent using* <@UAPP|ChatGPT>'),
    f.detailed.replace(f.reactions,'Reactions: eyes (0)'),f.detailed.replace(f.reactions,'Reactions: eyes (-1)'),
    f.detailed.replace(f.reactions,'Reactions: eyes (1), approved by Yang'),
    f.detailed.replace(f.reactions,f.reactions+'\n'+f.reactions),
    f.detailed.replace('(UOWNER)','(UOTHER)'),f.detailed.replace('1794498952.621389','1794498952.999999')
  ]){f.saveDetailed(text);assert.throws(()=>f.op(f.input));}
  f.saveDetailed(f.detailed);
  for(const message of [
    f.concise.replace(' [Owner','\n'+f.reactions+' [Owner'),
    f.concise.replace(' [Owner','\nExtra authored commentary [Owner'),
    f.concise.replace(url,url+'9'),f.concise.replace('Owner <owner@example.com>','Other <other@example.com>')
  ]){f.save('concise-readback.json',{...f.conciseResponse,content:[{type:'text',text:JSON.stringify({messages:message,pagination_info:'There are no more messages in this thread.\n'})}]});assert.throws(()=>f.op(f.input));}
  f.save('concise-readback.json',f.conciseResponse);
  for(const patch of [{channel_id:'COTHER'},{message_ts:'1794498952.999999'},{evidence_ref:f.input.slack_readback.evidence_ref}]){
    f.input.slack_readback.concise_readback={...paired,...patch};assert.throws(()=>f.op(f.input));
  }
  assert.equal(f.l.db.prepare('SELECT state FROM native_pr_actions').get().state,'uncertain');
});
test('reaction metadata composes with generated preview only under the same paired exact proof',t=>{
  const f=reactionSlackCase(t);f.saveDetailed(f.detailed.replace(f.reactions,`App notification from App (${url}): Generated summary\nPreview continuation\n${f.reactions}`));
  const r=f.op(f.input);assert.equal(r.state,'sent');assert.equal(r.retry_allowed,false);
  assert.equal(r.verification.generated_preview.url,url);assert.equal(r.verification.reaction_metadata.rendered,f.reactions);
});
test('native binding rejects relay, wrong project/owner/PR/head and unsupported abbreviated-head expansion',t=>{
  for(const change of [{createdBy:'agent',creationSource:'mcp'},{creationSource:'provider'},{visibility:'inherited'},{textTruncated:true},{sourceThreadId:'other'}]){
    const f=fixture(t);nativeGrant(f);const saved=JSON.parse(readFileSync(f.input.native_proof.evidence_ref));Object.assign(saved.items[0],change);f.save('native-answer.json',saved);
    assert.throws(f.record,/Direct complete human/);
  }
  for(const patch of [{threadId:'another-owner'},{projectId:'other'},{pullRequests:[]}]){
    const f=fixture(t);nativeGrant(f);const p=f.input.binding_proof.owner_native_proof.evidence_ref,s=JSON.parse(readFileSync(p));Object.assign(s.thread,patch);f.save('owner-link.json',s);assert.throws(f.record,/association/);
  }
  const f=fixture(t);nativeGrant(f);f.save('pr-proof.json',{url,number:14,head_sha:'b'.repeat(40)});assert.throws(f.record,/GitHub PR\/full head/);
  for(const answer of ['已亲自看过，允许按原门禁送审？','已亲自看过，暂不允许送审','已亲自看过，允许送审但等我再次确认']){
    const no=fixture(t);nativeGrant(no,{answer});assert.throws(no.record,/permission|affirmative/);
  }
});
test('review-only Ready uses ordinary pre-ready CI and full feedback; subsequent Slack still requires current-head GK; exact Ready receipt required',t=>{
  const f=fixture(t);nativeGrant(f);f.record();
  const ready=()=>{const c=f.ready();c.kind='pr_ready';c.payload.operation='mark_ready';c.evidence.pr_draft=true;c.evidence.applicable_ci.phase='pre_ready';delete c.evidence.gatekeeper;return c;};
  const evaluated=f.op(ready());assert.equal(evaluated.allowed,true,JSON.stringify(evaluated.reasons));
  const ci=ready();ci.evidence.applicable_ci.checks[0].conclusion='failure';assert.ok(f.op(ci).reasons.includes('current_applicable_CI_not_passed'));
  const noGk=f.ready();delete noGk.evidence.gatekeeper;assert.ok(f.op(noGk).reasons.includes('fresh_verified_Gatekeeper_surface_required'));
  process.env.T3CODE_THREAD_ID='owner';const caller_proof=f.proof('ready-caller.json','owner');
  const permit=f.op({...ready(),op:'pr_action_claim',action_key:'ready-1',caller_proof});assert.equal(permit.send,true);
  assert.equal(f.op({...ready(),op:'pr_action_claim',action_key:'ready-duplicate',caller_proof}).send,false);
  assert.equal(f.op({op:'pr_action_settle',action_key:permit.action_key,attempt_id:permit.attempt_id,caller_proof,outcome:'uncertain',receipt_ref:f.save('ready-unknown.json',{error:'transport lost'})}).state,'uncertain');
  assert.ok(f.op(f.ready()).reasons.some(r=>r.includes('ready-1:uncertain')));
  assert.equal(f.op({...ready(),op:'pr_action_claim',action_key:'ready-retry',caller_proof}).send,false);
  const settle={op:'pr_action_reconcile',action_key:permit.action_key,attempt_id:permit.attempt_id,caller_proof,outcome:'sent'};
  for(const patch of [{draft:true},{head_sha:'b'.repeat(40)},{url:url+'9'}])assert.throws(()=>f.op({...settle,receipt_ref:f.save('bad-ready.json',{url,head_sha:head,draft:false,state:'open',...patch})}),/non-draft PR readback/);
  assert.equal(f.op({...settle,receipt_ref:f.save('ready-done.json',{structuredContent:{url,head_sha:head,draft:false,state:'open'}})}).state,'sent');
});
test('finite native conversion keeps exact grants/holds/policy version and original unknown receipts without old files',t=>{
  const f=fixture(t);f.record();const before=f.op({op:'pr_authorization_get',...f.identity});
  f.old.prepare('INSERT INTO actions VALUES (?,?,?,?,?)').run('old-uncertain','slack_pr',JSON.stringify({message:url}),'uncertain','exact-old-receipt');
  const {receipt,input}=detach(f);assert.equal(receipt.converted,true);
  assert.equal(receipt.preserved_policy_version,before.policy_version);
  assert.equal(receipt.original_action_receipts,1);assert.equal(receipt.unresolved_original_actions[0].state,'uncertain');
  assert.equal(detachLegacyRuntime(f.root,input).already_native,true);
  for(const file of ['instance.json','channels.json','pr-review-window.json','dependency-policy.json','control.sqlite','manifest.json','migration-authority.json'])rmSync(join(f.root,file),{force:true});
  const after=f.op({op:'pr_authorization_get',...f.identity});assert.deepEqual(after.authorization,before.authorization);assert.equal(after.policy_version,before.policy_version);
  const check=f.op(f.ready());assert.ok(check.reasons.some(r=>r.includes('old-uncertain:uncertain')));
  assert.equal(check.human_authorization_recognized,true);
  assert.equal(f.l.config.processing,false);assert.equal(f.l.config.task_admission.paused,true);
});
test('native CLI is usable with no runtime directory and refuses fallback if an installed policy artifact is missing',t=>{
  const f=fixture(t);f.record();detach(f);
  const packaged=join(f.root,'standalone');mkdirSync(packaged);
  const source=fileURLToPath(new URL('..',import.meta.url));
  for(const name of ['t3','guards'])cpSync(join(source,name),join(packaged,name),{recursive:true});
  cpSync(join(source,'workflow.mjs'),join(packaged,'workflow.mjs'));
  const operation=f.save('read-standalone.json',{op:'pr_authorization_get',...f.identity});
  const child=spawnSync(process.execPath,[join(packaged,'workflow.mjs'),'t3','ledger','--instance',f.root,'--file',operation],{encoding:'utf8',cwd:f.root});
  assert.equal(child.status,0,child.stderr+child.stdout);assert.equal(JSON.parse(child.stdout).authorization.source.thread_id,'owner');
  const wrong=spawnSync(process.execPath,[join(packaged,'workflow.mjs'),'runtime','init','--instance',f.root],{encoding:'utf8',cwd:f.root});
  assert.notEqual(wrong.status,0);assert.match(wrong.stdout,/legacy runtime\/queue\/scheduler commands are disabled/);
  rmSync(join(f.root,f.l.config.policy_store.pr_policy.path));
  assert.throws(()=>f.op({op:'pr_authorization_get',...f.identity}),/ENOENT/);
  // Still-present original policy files must not become a silent fallback.
  assert.equal(JSON.parse(readFileSync(join(f.root,'channels.json'))).personal_review.authorizations.length,0);
});
function scopeFixture(t,{recordGrant=false,hold=false}={}){
  const f=fixture(t);nativeGrant(f);if(recordGrant)f.record();
  if(hold){f.policy.merge_holds=[{task_id:'T-014',pr_url:url,decision:'hold_merge',source_thread_id:'old-main',source_message_id:'specific-stop',actual_human_verified:true,evidence_ref:'stop-evidence'}];f.save('channels.json',f.policy);}
  detach(f);
  const items=[{type:'user_message',messageId:'scope-policy',createdBy:'user',creationSource:'web',visibility:'local',textTruncated:false,
    updatedAt:new Date(NOW).toISOString(),text:approvalPolicyText}];
  const policyInput={op:'approval_policy_record',native_proof:f.proof('scope-human.json','maintenance',items),source_message_id:'scope-policy'};
  const installed=f.op(policyInput);
  if(!recordGrant){process.env.T3CODE_THREAD_ID='owner';f.op({op:'pr_binding_record',...f.identity,caller_proof:f.proof('binding-caller.json','owner'),binding_proof:f.input.binding_proof});}
  const current=kind=>{const c=f.ready(kind);c.evidence.pr_impact={...c.evidence.pr_impact,breaking_change:false,format_change:false,enterprise_negative_impact:false};
    if(!recordGrant)c.evidence.authorization_ref=installed.policy.source.evidence_ref;
    return c;};
  return {...f,items,policyInput,installed,current};
}
test('three-category policy allows ordinary Ready/merge without personal-review enrollment or Slack delivery',t=>{
  const f=scopeFixture(t),c=f.current('merge');
  // Broad architecture/high-risk labels alone are not a fourth permission class.
  c.evidence.ordinary_change=false;c.evidence.pr_impact.broad_impact=true;c.evidence.pr_impact.high_risk=true;
  const result=f.op(c);assert.equal(result.allowed,true,JSON.stringify(result.reasons));
  assert.equal(result.authorization.reviewed_personally,false);assert.equal(result.authorization.external_review,false);
  assert.equal(f.l.db.prepare('SELECT count(*) n FROM native_pr_authorizations').get().n,0);
  const ready=f.current('pr_ready');ready.payload.operation='mark_ready';ready.evidence.pr_draft=true;ready.evidence.applicable_ci.phase='pre_ready';delete ready.evidence.gatekeeper;
  assert.equal(f.op(ready).allowed,true);
  const slack=f.op(f.current('slack_pr'));assert.ok(slack.reasons.includes('Yang_authorization_required:slack_message'));assert.equal(slack.approval_scope.requires_human,true);
});
test('breaking, format and Enterprise negative effects require actual exact-head permission; missing assessment is owner work',t=>{
  const f=scopeFixture(t);
  for(const key of ['breaking_change','format_change','enterprise_negative_impact']){const c=f.current('merge');c.evidence.pr_impact[key]=true;assert.ok(f.op(c).reasons.includes('Yang_authorization_required:'+key));}
  const label=f.current('merge');label.evidence.pr_impact.labels=['format-change'];assert.ok(f.op(label).reasons.includes('Yang_authorization_required:format_change'));
  const missing=f.current('merge');delete missing.evidence.pr_impact.enterprise_negative_impact;const result=f.op(missing);assert.ok(result.reasons.includes('current_owner_impact_assessment_required'));assert.equal(result.approval_scope.requires_human,false);
  const stale=f.current('merge');stale.evidence.pr_impact.head_sha='b'.repeat(40);assert.equal(f.op(stale).allowed,false);
});
test('standing ordinary permission does not waive technical gates, explicit task holds, ownership or unknown receipts',t=>{
  const f=scopeFixture(t);
  for(const patch of [{required_checks_pass:false},{approval_state:'CHANGES_REQUESTED'},{material_findings_open:true},{current_head_sha:'b'.repeat(40)},{stopped:true},{executor_thread_id:'maintenance'}]){
    const c=f.current('merge');Object.assign(c.evidence,patch);assert.equal(f.op(c).allowed,false,JSON.stringify(patch));
  }
  const c=f.current('merge');process.env.T3CODE_THREAD_ID='owner';const caller=f.proof('scope-claim.json','owner');
  const claim=f.op({...c,op:'pr_action_claim',action_key:'ordinary-merge',caller_proof:caller});assert.equal(claim.send,true);
  const uncertain=f.save('ordinary-unknown.json',{transport_error:true});f.op({op:'pr_action_settle',action_key:claim.action_key,attempt_id:claim.attempt_id,caller_proof:caller,outcome:'uncertain',receipt_ref:uncertain});
  assert.equal(f.op({...f.current('merge'),op:'pr_action_claim',action_key:'different-key',caller_proof:caller}).send,false);
  const ref=f.l.config.policy_store.pr_policy; // Detached policy artifact remains immutable.
  assert.equal(JSON.parse(readFileSync(join(f.root,ref.path))).policy.p.personal_review.enabled,true);
  const held=scopeFixture(t,{hold:true});assert.ok(held.op(held.current('merge')).reasons.includes('merge_explicitly_held_by_user'));
});
test('later standing policy supersedes absent ordinary merge permission but preserves actual outbound-only grant and risky merge boundary',t=>{
  const f=scopeFixture(t,{recordGrant:true});assert.equal(f.op(f.current('slack_pr')).allowed,true);
  assert.equal(f.op(f.current('merge')).allowed,true);
  const risk=f.current('merge');risk.evidence.pr_impact.enterprise_negative_impact=true;assert.ok(f.op(risk).reasons.includes('Yang_authorization_required:enterprise_negative_impact'));
  assert.equal(f.op({op:'pr_authorization_get',...f.identity}).authorization.conditional_merge,false);
});
test('shared policy installation rejects agent relay, wrong project and proof tampering; repeats are idempotent',t=>{
  const f=scopeFixture(t);process.env.T3CODE_THREAD_ID='maintenance';assert.equal(f.op(f.policyInput).already_recorded,true);
  const saved=JSON.parse(readFileSync(f.policyInput.native_proof.evidence_ref));saved.items[0].createdBy='agent';f.save('scope-human.json',saved);
  assert.throws(()=>f.op(f.current('merge')),/Actual complete direct human|provenance|changed/);
  const g=fixture(t);detach(g);const bad=g.proof('bad-scope.json','maintenance',[{type:'user_message',messageId:'bad',createdBy:'agent',creationSource:'mcp',visibility:'local',textTruncated:false,text:approvalPolicyText}]);
  assert.throws(()=>g.op({op:'approval_policy_record',native_proof:bad,source_message_id:'bad'}),/Actual complete direct human/);
});
test('explicit category authorization does not require personal inspection or permit a different risk or outbound message',t=>{
  const f=scopeFixture(t);process.env.T3CODE_THREAD_ID='owner';
  const text=`${url} head ${head}\n允许 format-change`;
  const input={op:'pr_authorization_record',...f.identity,caller_proof:f.proof('category-caller.json','owner'),native_proof:f.human('category-answer.json',text),source_message_id:'category-answer.json',binding_proof:f.input.binding_proof,approval_categories:['format_change']};
  const grant=f.op(input);assert.equal(grant.authorization.reviewed_personally,false);assert.equal(grant.authorization.external_review,false);
  const c=f.current('merge');c.evidence.authorization_ref=input.native_proof.evidence_ref;c.evidence.pr_impact.format_change=true;
  assert.equal(f.op(c).allowed,true);c.evidence.pr_impact.enterprise_negative_impact=true;
  assert.ok(f.op(c).reasons.includes('Yang_authorization_required:enterprise_negative_impact'));
  const outbound=f.current('slack_pr');outbound.evidence.authorization_ref=input.native_proof.evidence_ref;assert.ok(f.op(outbound).reasons.includes('Yang_authorization_required:slack_message'));
  assert.throws(()=>f.op({...input,approval_categories:['format_change','slack_message']}),/Requested categories/);
});
test('later category answers append without rewriting existing grants or losing an authorized Slack delivery',t=>{
  const f=scopeFixture(t,{recordGrant:true}),before=f.l.db.prepare('SELECT data FROM native_pr_authorizations').get().data;
  process.env.T3CODE_THREAD_ID='owner';
  const input={op:'pr_authorization_record',...f.identity,caller_proof:f.proof('add-risk-caller.json','owner'),native_proof:f.human('add-risk-answer.json',`${url} head ${head}\n允许 Enterprise 用户负面影响`),source_message_id:'add-risk-answer.json',binding_proof:f.input.binding_proof,approval_categories:['enterprise_negative_impact']};
  assert.equal(f.op(input).recorded,true);assert.equal(f.op(input).already_recorded,true);
  assert.equal(f.l.db.prepare('SELECT data FROM native_pr_authorizations').get().data,before);
  const a=f.op({op:'pr_authorization_get',...f.identity}).authorization;
  assert.equal(a.legacy_grants.length,2);assert.equal(a.external_review,true);
  const c=f.current('merge');c.evidence.authorization_ref=a.source.evidence_ref;c.evidence.pr_impact.enterprise_negative_impact=true;
  assert.equal(f.op(c).allowed,true);const slack=f.current('slack_pr');slack.evidence.authorization_ref=a.source.evidence_ref;assert.equal(f.op(slack).allowed,true);
});
test('plain Slack permission needs no personal-review statement and never grants risky merge',t=>{
  const f=scopeFixture(t);process.env.T3CODE_THREAD_ID='owner';
  const native_proof=f.human('plain-slack-answer.json',`${url} head ${head}\n允许发送 Slack 消息`);
  const input={op:'pr_authorization_record',...f.identity,caller_proof:f.proof('plain-slack-caller.json','owner'),native_proof,source_message_id:'plain-slack-answer.json',binding_proof:f.input.binding_proof,approval_categories:['slack_message']};
  const g=f.op(input).authorization;assert.equal(g.reviewed_personally,false);assert.equal(g.conditional_merge,false);
  const c=f.current('slack_pr');c.evidence.authorization_ref=native_proof.evidence_ref;assert.equal(f.op(c).allowed,true);
  const risk=f.current('merge');risk.evidence.authorization_ref=native_proof.evidence_ref;risk.evidence.pr_impact.format_change=true;
  assert.ok(f.op(risk).reasons.includes('Yang_authorization_required:format_change'));
});

test('native conversion rejects an agent relay, wrong project/caller, active old processing and unapproved source',t=>{
  const f=fixture(t);f.config.task_admission={paused:true};f.save('t3-workflow.json',f.config);
  f.old.exec("CREATE TABLE settings(key TEXT,value TEXT); INSERT INTO settings VALUES ('processing','on')");
  const items=[{type:'user_message',messageId:'reform',createdBy:'agent',creationSource:'mcp',visibility:'local',textTruncated:false,text:'开始改造吧'}];
  const input={native_proof:f.proof('refuse.json','maintenance',items),source_message_id:'reform',verbatim_text:'开始改造吧'};
  assert.throws(()=>detachLegacyRuntime(f.root,input),/Direct complete human/);
  items[0].createdBy='user';items[0].creationSource='web';input.native_proof=f.proof('refuse.json','maintenance',items);
  assert.throws(()=>detachLegacyRuntime(f.root,input),/Legacy processing must stay off/);
  process.env.T3CODE_THREAD_ID='other';assert.throws(()=>detachLegacyRuntime(f.root,input),/designated native Maintenance/);
});

test('a relocated public ledger fails closed while frozen and permits only the exact active owner and head', t => {
  t.mock.timers.enable({apis:['Date'],now:NOW});
  const f = scopeFixture(t);
  const originalInput = f.current('merge');
  const originalReady=f.current('pr_ready'), originalSlack=f.current('slack_pr');
  const saveRef = (name, value) => {
    const path = f.save(name, value);
    return { path: name, sha256: sha(path) };
  };
  const oldReviewAuthority=f.proof('source-auto-review-approval.json','main',[{
    type:'user_message',messageId:'auto-review-scope',createdBy:'user',creationSource:'web',
    visibility:'local',textTruncated:false,text:'Automatically admit read-only review requests',
  }]);
  const autoReviews={enabled:true,authority:{source_message_id:'auto-review-scope',
    verbatim_text:'Automatically admit read-only review requests',native_proof:oldReviewAuthority}};
  const sourceConfig = {
    ...f.l.config, environment_id: 'source-env',
    task_admission:{paused:false,automatic_reviews:autoReviews},
    sources:{github:{enabled:true,account:{login:'author'},scope:{repositories:['example/service']}}},
    roles: {main:'main',decision_report_inbox:'main',maintenance:'maintenance',discovery:'discovery'},
  };
  const target = {
    ...sourceConfig, project_id: 'new-project', environment_id: 'target-env',
    roles: {main:'new-main',decision_report_inbox:'new-main',maintenance:'new-maintenance',discovery:'new-discovery'},
    processing:false, task_admission:{paused:true,automatic_reviews:autoReviews},
    migration_stage2:{source_project_id:'project',source_environment_id:'source-env',activation_blocked:true},
  };
  const user = (messageId, text) => ({
    messageId, text, type:'user_message', createdBy:'user', creationSource:'web', visibility:'local', textTruncated:false,
    updatedAt: new Date(NOW).toISOString(),
  });
  const sourceResponse = {
    source:'t3code.mcp.t3_thread_read',
    response:{thread:{threadId:'main',projectId:'project'},items:[
      {position:10,type:'assistant_message',createdBy:'agent',visibility:'local',textTruncated:false,
        text:'Destination new-project. Reply CONFIRM_CUTOVER to proceed immediately, or DEFER_CUTOVER to drain the queue first.'},
      {...user('start','CONFIRM_CUTOVER'),position:12},
    ]},
  };
  const origApproval=f.policyInput.native_proof.evidence_ref;
  const originalBinding=f.l.db.prepare('SELECT data FROM native_pr_bindings').get().data;
  const originalBindingProofs=Object.values(JSON.parse(originalBinding))
    .filter(proof=>proof?.evidence_ref)
    .map(proof=>[proof.evidence_ref,{path:proof.evidence_ref.split('/').at(-1),sha256:proof.evidence_sha256}]);
  const provenance = {
    sourceConfig: saveRef('original-source.json',sourceConfig),
    approvalContext: saveRef('approved-context.json',sourceResponse),
    targetReadback: saveRef('target-first-readback.json',{native_target:{project_id:'new-project',threads:0,enabled_schedules:0}}),
    proofManifest:saveRef('old-proof-index.json',{
      ...Object.fromEntries(originalBindingProofs),
      [origApproval]:{path:'scope-human.json',sha256:sha(origApproval)},
      [oldReviewAuthority.evidence_ref]:{path:'source-auto-review-approval.json',sha256:sha(oldReviewAuthority.evidence_ref)},
    }),
    cutoverMessageId:'start',approvalPhrase:'CONFIRM_CUTOVER',transferRoot:f.root,
  };
  function nativeThread(threadId, projectId, environmentId, extra={}) {
    return {threadId,projectId,link:`[Fixture](t3-thread://v2/${environmentId}/${threadId})`,
      archived:false,runtimeMode:'full-access',runCount:0,itemCount:0,...extra};
  }
  const roles=['main','maintenance','discovery','owner'];
  const bindings=roles.map(role=>{
    const pr=role==='owner'?{pullRequests:[{url,watching:false,repository:'example/service',number:14}]}:{};
    return {
      source:saveRef(`from-${role}.json`,{source:'t3code.mcp.t3_thread_read',thread:nativeThread(role,'project','source-env',pr)}),
      target:saveRef(`to-${role}.json`,{source:'t3code.mcp.t3_thread_read',thread:nativeThread('new-'+role,'new-project','target-env',pr)}),
      ...(role==='owner'?{pullRequests:[{taskId:'T-014',prUrl:url,head,headProof:saveRef('observed-head.json',{source:'github.gh.api',apiPath:'repos/example/service/pulls/14',
          observedAt:new Date(NOW-2000).toISOString(),response:{html_url:url,number:14,head:{sha:head}}}),
        allowedActions:['pr_ready','slack_pr','merge'], scopeMessageId:'launch-scope',
        scopeProof:saveRef('source-task-scope.json',{source:'t3code.mcp.t3_thread_read',
          observedAt:new Date(NOW-2000).toISOString(),pages:[
            {request:{threadId:'owner',view:'messages',afterPosition:-1},response:{thread:nativeThread('owner','project','source-env'),
              hasMore:true,nextPosition:0,items:[{...user('launch-scope','Implement this change. Own its PR through review and merge.'),position:0}]}},
            {request:{threadId:'owner',view:'messages',afterPosition:0},response:{thread:nativeThread('owner','project','source-env'),
              hasMore:false,nextPosition:null,items:[{...user('later-scope','Keep the approved delivery gates.'),position:5}]}},
          ]})}]}:{}),
    };
  });
  const controllerProof=saveRef('native-cutover-controller.json',{source:'t3code.mcp.t3_thread_read',response:{
    thread:nativeThread('controller','project','source-env'),items:[{
      ...user('start-relay','[INBOX_DECISION_REPLY] CONFIRM_CUTOVER new-project target-env'),createdBy:'agent',creationSource:'mcp',senderThreadId:'main',
    }],
  }});
  target.relocation_contract=saveRef('sealed-contract.json',{schema_version:1,provenance,bindings,controllerProof,sourceScheduleIds:['source-schedule']});
  f.save('t3-workflow.json',target);
  const invoke=op=>runT3Ledger(f.root,op);
  const caller={source:'t3code.mcp.t3_thread_read',evidence_ref:join(f.root,'to-owner.json')};
  const input={...originalInput,op:'pr_action_claim',action_key:'moved-merge',caller_proof:caller,
    evidence:{...originalInput.evidence,executor_thread_id:'new-owner',
      pr_impact:{...originalInput.evidence.pr_impact,owner_thread_id:'new-owner'}}};
  assert.throws(()=>invoke(input),/Relocation is frozen/);
  assert.equal(f.l.db.prepare('SELECT count(*) AS n FROM native_pr_actions').get().n,0);
  assert.equal(invoke({op:'source_lookup',task_id:'T-014'}).automatic_execution,false);
  target.processing=true;
  target.task_admission.paused=false;
  target.migration_stage2.activation_blocked=false;
  f.save('t3-workflow.json',target);
  assert.throws(()=>invoke(input),/undefined|cutoff/);
  const freeze={freeze_id:'fixture-freeze',observedAt:new Date(NOW-400).toISOString()};
  target.relocation_cutoff=saveRef('native-cutoff-proof.json',{freeze_id:freeze.freeze_id,
    source_project_id:'project',source_environment_id:'source-env',target_project_id:'new-project',target_environment_id:'target-env',
    contract_sha256:target.relocation_contract.sha256,cutoff_at:new Date(NOW-3000).toISOString(),sealed_at:new Date(NOW).toISOString(),
    scopeReviewRunId:'review-run',
    scopeReview:saveRef('scope-review.json',{source:'t3code.mcp.t3_thread_read',request:{threadId:'reviewer',view:'messages'},observedAt:freeze.observedAt,response:{
      thread:nativeThread('reviewer','project','source-env',{parentThreadId:'controller',relationshipToParent:'subagent',
        providerInstanceId:'codex',model:'gpt-6.2-astra',latestRunId:'review-run'}),
      items:[{type:'assistant_message',createdBy:'agent',creationSource:'provider',visibility:'local',textTruncated:false,
        runId:'review-run',position:1,status:'completed',text:'APPROVE MIGRATION PR SCOPE '+target.relocation_contract.sha256}],
      recentRuns:[{runId:'review-run',status:'completed',providerInstanceId:'codex',model:'gpt-6.2-astra',executedModel:'gpt-6.2-astra',
        requestedAt:new Date(NOW-1500).toISOString(),completedAt:new Date(NOW-1000).toISOString()}],
    }}),
    schedules:saveRef('frozen-native-schedules.json',{...freeze,source:'t3code.mcp.list_scheduled_tasks',project_id:'project',environment_id:'source-env',
      response:{tasks:[{scheduledTaskId:'source-schedule',enabled:false,schedule:{type:'interval'}}]}}),
    owners:saveRef('frozen-native-owners.json',{...freeze,source:'t3code.mcp.relocation_owner_readbacks',project_id:'project',environment_id:'source-env',
      response:{threads:[...roles.map(role=>nativeThread(role,'project','source-env')),
        nativeThread('controller','project','source-env',{status:'running',activeRunId:'controller-run'})]}}),
    projectInventory:saveRef('all-source-threads.json',{...freeze,source:'t3code.mcp.t3_thread_list_complete',project_id:'project',environment_id:'source-env',
      response:{threads:roles.map(role=>nativeThread(role,'project','source-env')),total:roles.length,requiredOwnerIds:roles}}),
  });
  f.save('t3-workflow.json',target);
  const cutoff=JSON.parse(readFileSync(join(f.root,target.relocation_cutoff.path),'utf8'));
  const testCutoff=JSON.parse(JSON.stringify(cutoff));
  testCutoff.schedules=saveRef('source-still-live.json',{...freeze,source:'t3code.mcp.list_scheduled_tasks',
    project_id:'project',environment_id:'source-env',response:{tasks:[
      {scheduledTaskId:'source-schedule',enabled:true,schedule:{type:'interval'}},
    ]}});
  const oldCutoff=target.relocation_cutoff;
  for(const field of ['owners','schedules','projectInventory']){
    const previous=JSON.parse(readFileSync(join(f.root,cutoff[field].path),'utf8'));
    const stale=saveRef('stale-source-cutoff-read.json',{...previous,observedAt:new Date(NOW-10000).toISOString()});
    target.relocation_cutoff=saveRef('stale-source-cutoff.json',{...cutoff,[field]:stale});
    f.save('t3-workflow.json',target);
    assert.throws(()=>invoke(input),/not from the current freeze window/);
  }
  const sourceReview=JSON.parse(readFileSync(join(f.root,cutoff.scopeReview.path),'utf8'));
  for(const wrong of ['revised','model','run','item','offset']){
    const mutated=structuredClone(sourceReview);
    if(wrong==='revised')mutated.response.items.push({...mutated.response.items[0],position:7,text:'REVISE'});
    if(wrong==='model')mutated.response.recentRuns[0].executedModel='other-model';
    if(wrong==='run')mutated.response.thread.latestRunId='other-run';
    if(wrong==='item')mutated.request.itemId='earlier-approval';
    if(wrong==='offset')mutated.request.textOffset=0;
    target.relocation_cutoff=saveRef('wrong-review-cutoff.json',{...cutoff,scopeReview:saveRef('wrong-final-review.json',mutated)});
    f.save('t3-workflow.json',target);
    assert.throws(()=>invoke(input),/designated review run final output|native message list request/);
  }
  const completeContract=target.relocation_contract;
  for(const issue of ['missing','truncated','item','offset']){
    const incomplete=JSON.parse(readFileSync(join(f.root,bindings.at(-1).pullRequests[0].scopeProof.path),'utf8'));
    if(issue==='missing')incomplete.pages.pop();
    if(issue==='truncated')incomplete.pages[1].response.items[0].textTruncated=true;
    if(issue==='item'||issue==='offset'){
      incomplete.pages.pop();
      incomplete.pages[0].response.hasMore=false;
      if(issue==='item')incomplete.pages[0].request.itemId='launch-scope';
      else incomplete.pages[0].request.textOffset=0;
    }
    const incompleteBindings=structuredClone(bindings);
    incompleteBindings.at(-1).pullRequests[0].scopeProof=saveRef('incomplete-scope.json',incomplete);
    target.relocation_contract=saveRef('incomplete-scope-contract.json',{schema_version:1,provenance,
      bindings:incompleteBindings,controllerProof,sourceScheduleIds:['source-schedule']});
    f.save('t3-workflow.json',target);
    assert.throws(()=>invoke(input),/pagination is incomplete|Full text required|native message list request/);
  }
  target.relocation_contract=completeContract;
  target.relocation_cutoff=saveRef('blocked-cutoff.json',testCutoff);
  f.save('t3-workflow.json',target);
  assert.throws(()=>invoke(input),/Source trigger remains active/);
  const manifest=JSON.parse(readFileSync(join(f.root,cutoff.projectInventory.path),'utf8'));
  const laterOwner=nativeThread('late-waiter','project','source-env',{status:'waiting',settled:false,pendingBackgroundTasks:[{kind:'monitor'}]});
  const proof=JSON.parse(readFileSync(join(f.root,cutoff.owners.path),'utf8'));
  const lateOwnerInventory=saveRef('inventory-late-waiter.json',{...manifest,response:{...manifest.response,
    threads:[...manifest.response.threads,laterOwner],total:manifest.response.total+1}});
  const lateOwnerObservation=saveRef('readback-late-waiter.json',{...proof,response:{threads:[...proof.response.threads,laterOwner]}});
  target.relocation_cutoff=saveRef('cutoff-late-waiter.json',{...cutoff,projectInventory:lateOwnerInventory,owners:lateOwnerObservation});
  f.save('t3-workflow.json',target);
  assert.throws(()=>invoke(input),/Live source responsibility missing/);
  for(const extra of [{status:'running'},{pullRequests:[{url,watching:true}]}]){
    const threads=[...manifest.response.threads,nativeThread('new-source-owner','project','source-env',extra)];
    const projectInventory=saveRef('unfrozen-source-inventory.json',{...manifest,
      response:{threads,total:threads.length,requiredOwnerIds:roles}});
    target.relocation_cutoff=saveRef('unfrozen-source-cutoff.json',{...cutoff,projectInventory});
    f.save('t3-workflow.json',target);
    assert.throws(()=>invoke(input),/Unfrozen source activity/);
  }
  target.relocation_cutoff=oldCutoff;
  f.save('t3-workflow.json',target);
  assert.throws(()=>invoke({...input,head_sha:'b'.repeat(40)}),/exact PR head/);
  target.relocation_cutoff=saveRef('late-freeze.json',{...cutoff,cutoff_at:new Date(NOW-1500).toISOString()});
  f.save('t3-workflow.json',target);
  assert.throws(()=>invoke(input),/GitHub head was not observed inside/);
  target.relocation_cutoff=saveRef('unreviewed-scope.json',{...cutoff,scopeReview:undefined});
  f.save('t3-workflow.json',target);
  assert.throws(()=>invoke(input),/Nonempty migrated PR scope requires independent review/);
  target.relocation_cutoff=oldCutoff;
  f.save('t3-workflow.json',target);
  assert.throws(()=>invoke(input),/Actual original native caller/);
  process.env.T3CODE_THREAD_ID='new-owner';
  const changedHead='b'.repeat(40);
  const targetBinding={owner_native_proof:caller,pr_native_proof:{evidence_ref:f.save('target-full-pr-head.json',{url,head_sha:head,number:14})}};
  assert.equal(invoke({op:'pr_binding_record',...f.identity,caller_proof:caller,binding_proof:targetBinding}).already_recorded,true);
  assert.equal(f.l.db.prepare('SELECT data FROM native_pr_bindings WHERE head=?').get(head).data,originalBinding);
  const changedIdentity={...f.identity,head_sha:changedHead};
  assert.throws(()=>invoke({op:'pr_binding_record',...changedIdentity,caller_proof:caller,binding_proof:targetBinding}),/exact GitHub PR/);
  const changedBinding={...targetBinding,pr_native_proof:{evidence_ref:f.save('new-current-pr-head.json',{url,head_sha:changedHead,number:14})}};
  assert.equal(invoke({op:'pr_binding_record',...changedIdentity,caller_proof:caller,binding_proof:changedBinding}).recorded,true);
  const renewal=invoke({op:'pr_authorization_get',...changedIdentity}).authorization;
  assert.equal(renewal.owner_thread_id,'new-owner');
  assert.equal(renewal.protocol,'t3_standing_scope_v1');
  assert.equal(renewal.external_review,false);
  assert.equal(renewal.head_sha,changedHead);
  const relocateAction=(base,action_key)=>({...base,op:'pr_action_claim',action_key,caller_proof:caller,
    evidence:{...base.evidence,executor_thread_id:'new-owner',
      pr_impact:{...base.evidence.pr_impact,owner_thread_id:'new-owner'}}});
  const ready=relocateAction(originalReady,'moved-ready');
  ready.payload.operation='mark_ready';
  ready.evidence.pr_draft=true;
  ready.evidence.applicable_ci.phase='pre_ready';
  delete ready.evidence.gatekeeper;
  const originalContract=target.relocation_contract;
  const originalCutoff=target.relocation_cutoff;
  const heldBindings=structuredClone(bindings);
  const readOnly=heldBindings.at(-1).pullRequests[0];
  readOnly.allowedActions=[];
  readOnly.scopeProof=saveRef('source-readonly-task.json',{source:'t3code.mcp.t3_thread_read',pages:[
    {request:{threadId:'owner',view:'messages',afterPosition:-1},response:{thread:nativeThread('owner','project','source-env'),
      hasMore:true,nextPosition:0,items:[{...user('launch-scope','Read-only review. Do not change PR state.'),position:0}]}},
  ]});
  target.relocation_contract=saveRef('read-only-binding.json',{schema_version:1,provenance,
    bindings:heldBindings,controllerProof,sourceScheduleIds:['source-schedule']});
  target.relocation_cutoff=saveRef('read-only-binding-cutoff.json',{...cutoff,contract_sha256:target.relocation_contract.sha256});
  f.save('t3-workflow.json',target);
  assert.ok(invoke({...ready,op:'pr_action_check'}).reasons.includes('outside_original_pr_action_scope'));
  assert.equal(invoke(ready).send,false);
  target.relocation_contract=originalContract;
  target.relocation_cutoff=originalCutoff;
  f.save('t3-workflow.json',target);
  const readyPermit=invoke(ready);
  assert.equal(readyPermit.send,true,JSON.stringify(readyPermit.reasons));
  assert.equal(invoke({op:'pr_action_settle',action_key:readyPermit.action_key,attempt_id:readyPermit.attempt_id,
    caller_proof:caller,outcome:'sent',receipt_ref:f.save('marked-ready.json',{url,head_sha:head,draft:false,state:'open'})}).state,'sent');
  assert.equal(invoke({...ready,action_key:'duplicate-ready'}).send,false);
  const slack=relocateAction(originalSlack,'moved-slack');
  assert.ok(invoke(slack).reasons.includes('Yang_authorization_required:slack_message'));
  const result=invoke(input);
  assert.equal(result.send,true,JSON.stringify(result.reasons));
  assert.equal(invoke({...input,action_key:'duplicate-rebinding'}).send,false);
  const ambiguous=f.save('ambiguous-provider-effect.json',{transport_error:true});
  assert.equal(invoke({op:'pr_action_settle',action_key:result.action_key,attempt_id:result.attempt_id,
    caller_proof:caller,outcome:'uncertain',receipt_ref:ambiguous}).state,'uncertain');
  assert.equal(invoke({...input,action_key:'retry-after-unknown'}).send,false);
  const merged=f.save('verified-merge.json',{expected_head_sha:head,pr_url:url,response:{merged:true,sha:'c'.repeat(40)}});
  assert.equal(invoke({op:'pr_action_reconcile',action_key:result.action_key,attempt_id:result.attempt_id,
    caller_proof:caller,outcome:'sent',receipt_ref:merged}).state,'sent');
  assert.equal(invoke({...input,action_key:'retry-after-reconcile'}).send,false);

  const slackText=`${url} head ${head}\n允许发送 Slack 消息`;
  const slackProof={source:'t3code.mcp.t3_thread_read',evidence_ref:f.save('target-slack-approval.json',{
    thread:nativeThread('new-owner','new-project','target-env'),items:[user('target-slack-direct',slackText)],
  })};
  assert.equal(invoke({op:'pr_authorization_record',...f.identity,caller_proof:caller,native_proof:slackProof,
    source_message_id:'target-slack-direct',approval_categories:['slack_message'],binding_proof:{
      owner_native_proof:caller,pr_native_proof:{evidence_ref:f.save('target-full-pr-head.json',{url,head_sha:head,number:14})},
    }}).recorded,true);
  slack.evidence.authorization_ref=slackProof.evidence_ref;
  const slackPermit=invoke(slack);
  assert.equal(slackPermit.send,true,JSON.stringify(slackPermit.reasons));
  const slackReceipt=f.save('target-slack-receipt.json',{ok:true,channel:'CDEFAULT',ts:'123.456',message:{text:url}});
  assert.equal(invoke({op:'pr_action_settle',action_key:slackPermit.action_key,attempt_id:slackPermit.attempt_id,
    caller_proof:caller,outcome:'sent',receipt_ref:slackReceipt}).state,'sent');
  assert.equal(invoke({...slack,action_key:'duplicate-slack'}).send,false);

  const newProof=(id, destination, items=[])=>({source:'t3code.mcp.t3_thread_read',
    evidence_ref:f.save(id+'.json',{thread:nativeThread(destination,'new-project','target-env',{
      createdBy:'agent',creationSource:'mcp',providerInstanceId:'codex',model:'sol',
    }),items})});
  mkdirSync(join(f.root,'discovery'));
  const candidate='github:example/service:14';
  const requestEvidence=f.save('source-review-request.json',{html_url:url,state:'open',requested_reviewers:[{login:'author'}]});
  f.save('discovery/candidates.json',{items:{[candidate]:{
    canonical_id:candidate,disposition:'candidate',source:'github',source_url:url,state:'open',is_pr:true,
    metadata_pending:false,evidence_refs:[requestEvidence],
  }}});
  const admitted=invoke({op:'register_review',candidate_id:candidate,review_kind:'pull_request',
    target_url:url,request_evidence_ref:requestEvidence}).task;
  assert.equal(admitted.data.project_id,'new-project');
  assert.equal(admitted.data.source.thread_id,'main');
  assert.equal(admitted.data.review.read_only,true);
  const task=invoke({op:'register',canonical_key:'fresh-after-cutoff',objective:'Complete the original work',
    requirements:['Record next step'],workspace:f.root,project_id:'new-project',source_message_id:'request',
    verbatim_text:'Continue',native_proof:newProof('new-request','new-main',[user('request','Continue')])}).task;
  const taskOwner='fresh-native-owner';
  const linked=invoke({op:'bind_owner',task_id:task.task_id,environment_id:'target-env',thread_id:taskOwner,
    native_proof:newProof('fresh-owner',taskOwner)});
  assert.equal(linked.owner.thread_id,taskOwner);
  invoke({op:'decision',task_id:task.task_id,case_id:'relocated-decision',question:'Continue?',
    recommendation:'yes',options:[{id:'1',label:'Continue'}],evidence_refs:['fixture']});
  const answer=invoke({op:'answer',case_id:'relocated-decision',expected_revision:1,
    option_id:'1',source_message_id:'reply',verbatim_text:'1',
    native_proof:newProof('new-reply','new-main',[user('reply','1')])});
  assert.equal(answer.native.arguments.threadId,taskOwner);
  assert.equal(answer.native.arguments.environmentId,'target-env');
  const receipt={threadId:taskOwner,messageId:'accepted-delivery',runId:'native-run',delivery:'queued'};
  assert.equal(invoke({op:'settle',delivery_key:answer.delivery_key,native_result:receipt}).accepted,true);
  assert.equal(invoke({op:'settle',delivery_key:answer.delivery_key,native_result:receipt}).already_accepted,true);
  const owner=nativeThread(taskOwner,'new-project','target-env',{providerInstanceId:'codex',model:'sol'});
  const observed=f.save('target-decision-native-execution.json',{thread:owner,
    items:[{type:'user_message',messageId:receipt.messageId,runId:receipt.runId,createdBy:'agent',
      creationSource:'mcp',text:answer.native.arguments.message,textTruncated:false}],
    recentRuns:[{runId:receipt.runId,providerInstanceId:'codex',model:'sol',status:'completed',
      startedAt:new Date(NOW).toISOString(),completedAt:new Date(NOW+1000).toISOString()}]});
  assert.equal(invoke({op:'observe',delivery_key:answer.delivery_key,
    native_proof:{source:'t3code.mcp.t3_thread_read',evidence_ref:observed}}).execution_started,true);

  // Post-cutover standing role succession, mutual exclusion, legacy decision answer hardening,
  // and activate -> rotate -> pause lifecycle.
  t.mock.timers.tick(60000);
  const cli=(op)=>{
    const opFile=f.save('cli-op.json',op);
    const cliPath=fileURLToPath(new URL('../workflow.mjs',import.meta.url));
    const res=spawnSync(process.execPath,[cliPath,'t3','ledger','--instance',f.root,'--file',opFile],{encoding:'utf8'});
    assert.equal(res.status,0,res.stderr||res.stdout);
    return JSON.parse(res.stdout);
  };
  const makeSuccession=(tag,{roles:sRoles,fromId,toId,provider='alt-provider',requiredProvider='alt-provider',
    parentId='new-maintenance',authAtMs,launchAtMs,handoffAtMs,reviewAtMs,fromSettled=true,fromArchived=false,
    fromActiveRun=null,fromCreatedAtMs=NOW-500,fromSettledAt,toSettled=false,authCreatedBy='user',authSource='web',
    handoffRunId='rot-run',authRunId='rot-run',handoffText,launchSender,launchText,reviewRunCount=1,reviewRecentRuns,
    reviewHasMore=false,reviewAfterPosition=-1,reviewExtraItems=[],reviewModel='gpt-6.2-astra',
    reviewExecutedModel,reviewApproveHash,authorityId,includeAuthorityProof=true,authThreadCreatedAtMs=NOW-500,
    authThreadSettled=false,authThreadSettledAt,omitAuthorityId=false}={})=>{
    const authText=`Rotate ${sRoles.join(',')} to a new thread on ${requiredProvider??'default'}`;
    const isDelegated=authorityId!==undefined;
    const effectiveAuthId=isDelegated?authorityId:fromId;
    const authItems=[
      {position:11,type:'user_message',messageId:`auth-${tag}`,runId:authRunId,createdBy:authCreatedBy,
        creationSource:authSource,visibility:'local',textTruncated:false,sourceThreadId:effectiveAuthId,
        updatedAt:new Date(authAtMs).toISOString(),text:authText},
      {position:12,type:'assistant_message',messageId:`handoff-${tag}`,runId:handoffRunId,createdBy:'agent',
        creationSource:'provider',visibility:'local',status:'completed',textTruncated:false,
        updatedAt:new Date(handoffAtMs).toISOString(),text:handoffText??`Handed over to ${toId}`},
    ];
    const fromThreadObj=nativeThread(fromId,'new-project','target-env',{
      settled:fromSettled,archived:fromArchived,activeRunId:fromActiveRun,
      createdAt:new Date(fromCreatedAtMs).toISOString(),
      ...(fromSettledAt!==undefined?{settledAt:fromSettledAt}:{}),
    });
    const fromProof=saveRef(`succ-from-${tag}.json`,{
      source:'t3code.mcp.t3_thread_read',
      request:{threadId:fromId,view:'messages',afterPosition:10},
      response:{
        thread:fromThreadObj,
        items:isDelegated?[
          {position:11,type:'assistant_message',messageId:`stop-${tag}`,runId:'stop-run',createdBy:'agent',
            creationSource:'provider',visibility:'local',status:'completed',textTruncated:false,
            updatedAt:new Date(handoffAtMs).toISOString(),text:`Stopped ${fromId}`},
        ]:authItems,
      },
    });
    const authProof=isDelegated&&includeAuthorityProof?saveRef(`succ-auth-${tag}.json`,{
      source:'t3code.mcp.t3_thread_read',
      request:{threadId:authorityId,view:'messages',afterPosition:10},
      response:{
        thread:nativeThread(authorityId,'new-project','target-env',{
          createdAt:new Date(authThreadCreatedAtMs).toISOString(),
          settled:authThreadSettled,
          ...(authThreadSettledAt!==undefined?{settledAt:authThreadSettledAt}:{}),
        }),
        items:authItems,
      },
    }):undefined;
    const toProof=saveRef(`succ-to-${tag}.json`,{
      source:'t3code.mcp.t3_thread_read',
      request:{threadId:toId,view:'messages',afterPosition:-1},
      response:{
        thread:nativeThread(toId,'new-project','target-env',{providerInstanceId:provider,model:'alt-model',settled:toSettled}),
        items:[
          {position:0,type:'user_message',messageId:`launch-${tag}`,runId:`${toId}-r1`,createdBy:'agent',
            creationSource:'mcp',visibility:'local',senderThreadId:launchSender===undefined?effectiveAuthId:launchSender,
            textTruncated:false,updatedAt:new Date(launchAtMs).toISOString(),
            text:launchText??(isDelegated?`Take over ${sRoles.join(',')} from ${fromId}`:`Take over ${sRoles.join(',')}`)},
        ],
      },
    });
    const recordObj={
      schema_version:1,project_id:'new-project',environment_id:'target-env',roles:sRoles,
      from_thread_id:fromId,to_thread_id:toId,required_provider_instance_id:requiredProvider,
      authorization_message_id:`auth-${tag}`,verbatim_text:authText,handoff_message_id:`handoff-${tag}`,
      from_proof:fromProof,to_proof:toProof,
      ...(isDelegated&&!omitAuthorityId?{authority_thread_id:authorityId}:{}),
      ...(authProof?{authority_proof:authProof}:{}),
    };
    const record=saveRef(`succ-record-${tag}.json`,recordObj);
    const revRunId=`rev-run-${tag}`;
    const revThreadId=`rev-thread-${tag}`;
    const runs=reviewRecentRuns??[{runId:revRunId,ordinal:1,status:'completed',providerInstanceId:'codex',
      model:reviewModel,executedModel:reviewExecutedModel??reviewModel,
      requestedAt:new Date(reviewAtMs).toISOString(),completedAt:new Date(reviewAtMs+500).toISOString()}];
    const reviewProof=saveRef(`succ-review-${tag}.json`,{
      source:'t3code.mcp.t3_thread_read',
      request:{threadId:revThreadId,view:'messages',afterPosition:reviewAfterPosition},
      response:{
        thread:nativeThread(revThreadId,'new-project','target-env',{
          parentThreadId:parentId,relationshipToParent:'subagent',providerInstanceId:'codex',model:reviewModel,
          latestRunId:revRunId,runCount:reviewRunCount,
        }),
        hasMore:reviewHasMore,
        recentRuns:runs,
        items:[
          {position:0,type:'user_message',runId:revRunId,createdBy:'agent',creationSource:'mcp',
            visibility:'local',textTruncated:false,text:'Audit role succession'},
          {position:1,type:'assistant_message',runId:revRunId,createdBy:'agent',creationSource:'provider',
            visibility:'local',status:'completed',textTruncated:false,
            text:`APPROVE ROLE SUCCESSION ${reviewApproveHash??record.sha256}`},
          ...reviewExtraItems,
        ],
      },
    });
    return {record,review:{...reviewProof,run_id:revRunId}};
  };

  // Pre-rotation decision under legacy main route (stores discussion_thread_id = 'new-main').
  const legacySaved=structuredClone(target);
  const legacyTarget={...target,control_plane:{...target.control_plane,execution:'legacy'},attention:{decision_location:'main'}};
  f.save('t3-workflow.json',legacyTarget);
  invoke({op:'decision',task_id:task.task_id,case_id:'pre-rotation-legacy-decision',question:'Legacy route?',
    recommendation:'yes',options:[{id:'1',label:'Yes'}],evidence_refs:['fixture'],discussion_thread_id:'new-main'});
  f.save('t3-workflow.json',legacySaved);

  // Valid succession of main + decision_report_inbox from new-main -> hub-v2.
  const succ1=makeSuccession('hub-v2',{
    roles:['main','decision_report_inbox'],fromId:'new-main',toId:'hub-v2',
    authAtMs:NOW+1000,launchAtMs:NOW+2000,handoffAtMs:NOW+3000,reviewAtMs:NOW+4000,
  });
  const rotated={...target,roles:{...target.roles,main:'hub-v2',decision_report_inbox:'hub-v2'},
    relocation_role_successions:[succ1]};
  f.save('t3-workflow.json',rotated);

  // Public CLI source_lookup and idempotent double register_review on rotated relocated instance.
  const lookupOut=cli({op:'source_lookup',task_id:'T-014'});
  assert.equal(lookupOut.automatic_execution,false);
  assert.equal(lookupOut.source_state,'historical_archive');
  assert.ok(Array.isArray(lookupOut.catalog));
  const url2='https://github.com/example/service/pull/99';
  const cand2='github:example/service:99';
  const req2=f.save('source-review-request-99.json',{html_url:url2,state:'open',requested_reviewers:[{login:'author'}]});
  f.save('discovery/candidates.json',{items:{
    [candidate]:{canonical_id:candidate,disposition:'candidate',source:'github',source_url:url,state:'open',is_pr:true,metadata_pending:false,evidence_refs:[requestEvidence]},
    [cand2]:{canonical_id:cand2,disposition:'candidate',source:'github',source_url:url2,state:'open',is_pr:true,metadata_pending:false,evidence_refs:[req2]},
  }});
  const regFirst=cli({op:'register_review',candidate_id:cand2,review_kind:'pull_request',target_url:url2,request_evidence_ref:req2});
  const regSecond=cli({op:'register_review',candidate_id:cand2,review_kind:'pull_request',target_url:url2,request_evidence_ref:req2});
  assert.equal(regFirst.created,true);
  assert.equal(regSecond.created,false);
  assert.equal(regSecond.task.task_id,regFirst.task.task_id);
  assert.equal(regFirst.task.data.project_id,'new-project');

  // Mutual exclusion: retired hub rejected by register, bind_owner, and legacy-route answer;
  // successor hub rejected from claiming original relocated PR; active hub & owner accepted.
  assert.throws(()=>invoke({op:'register',canonical_key:'from-retired-hub',objective:'No',
    requirements:['No'],workspace:f.root,project_id:'new-project',source_message_id:'ret-req',
    verbatim_text:'No',native_proof:newProof('ret-req-proof','new-main',[user('ret-req','No')])}),/different workflow conversation/);
  assert.throws(()=>invoke({op:'bind_owner',task_id:regFirst.task.task_id,environment_id:'target-env',thread_id:'new-main',
    native_proof:newProof('bind-retired','new-main')}),/service role cannot become/);
  assert.throws(()=>invoke({op:'bind_owner',task_id:regFirst.task.task_id,environment_id:'target-env',thread_id:'settled-worker',
    native_proof:{source:'t3code.mcp.t3_thread_read',evidence_ref:f.save('settled-worker.json',{
      thread:nativeThread('settled-worker','new-project','target-env',{createdBy:'agent',creationSource:'mcp',providerInstanceId:'codex',model:'sol',settled:true}),
      items:[],
    })}}),/settled or archived/);

  const rotatedLegacy={...rotated,control_plane:{...rotated.control_plane,execution:'legacy'},attention:{decision_location:'main'}};
  f.save('t3-workflow.json',rotatedLegacy);
  assert.throws(()=>invoke({op:'answer',case_id:'pre-rotation-legacy-decision',expected_revision:1,
    option_id:'1',source_message_id:'old-hub-ans',verbatim_text:'1',
    native_proof:newProof('old-hub-ans','new-main',[user('old-hub-ans','1')])}),/different workflow conversation/);
  const ansFromNewHub=invoke({op:'answer',case_id:'pre-rotation-legacy-decision',expected_revision:1,
    option_id:'1',source_message_id:'new-hub-ans',verbatim_text:'1',
    native_proof:newProof('new-hub-ans','hub-v2',[user('new-hub-ans','1')])});
  assert.equal(ansFromNewHub.answered,true);
  invoke({op:'decision',task_id:task.task_id,case_id:'pre-rotation-owner-decision',question:'Owner answer?',
    recommendation:'yes',options:[{id:'1',label:'Yes'}],evidence_refs:['fixture'],discussion_thread_id:'new-main'});
  const ansFromOwner=invoke({op:'answer',case_id:'pre-rotation-owner-decision',expected_revision:1,
    option_id:'1',source_message_id:'owner-ans',verbatim_text:'1',
    native_proof:newProof('owner-ans',taskOwner,[user('owner-ans','1')])});
  assert.equal(ansFromOwner.answered,true);
  f.save('t3-workflow.json',rotated);

  // Successor hub cannot claim an original relocated PR action.
  const hubCaller={source:'t3code.mcp.t3_thread_read',evidence_ref:join(f.root,'succ-to-hub-v2.json')};
  process.env.T3CODE_THREAD_ID='hub-v2';
  assert.throws(()=>invoke({...originalReady,op:'pr_action_claim',action_key:'hub-claim',caller_proof:hubCaller}),
    /Actual original native caller/);
  process.env.T3CODE_THREAD_ID='new-owner';

  // Existing post-cutover product task owner cannot become a role successor.
  const badOwnerSucc=makeSuccession('owner-conflict',{
    roles:['main','decision_report_inbox'],fromId:'new-main',toId:taskOwner,
    authAtMs:NOW+1000,launchAtMs:NOW+2000,handoffAtMs:NOW+3000,reviewAtMs:NOW+4000,
  });
  f.save('t3-workflow.json',{...target,roles:{...target.roles,main:taskOwner,decision_report_inbox:taskOwner},
    relocation_role_successions:[badOwnerSucc]});
  assert.throws(()=>invoke({op:'pending'}),/product task owner cannot hold or succeed/);

  // Multi-hop role succession (hub-v2 -> hub-v3).
  const succ2=makeSuccession('hub-v3',{
    roles:['main','decision_report_inbox'],fromId:'hub-v2',toId:'hub-v3',
    authAtMs:NOW+6000,launchAtMs:NOW+7000,handoffAtMs:NOW+8000,reviewAtMs:NOW+9000,
  });
  const rotated2={...target,roles:{...target.roles,main:'hub-v3',decision_report_inbox:'hub-v3'},
    relocation_role_successions:[succ1,succ2]};
  f.save('t3-workflow.json',rotated2);
  assert.equal(invoke({op:'source_lookup',task_id:'T-014'}).source_state,'historical_archive');

  // Activate -> rotate -> pause (processing: false): read/pending/settle/reconcile continue working,
  // including settling/reconciling a pre-cutoff historical head while new claims on that head remain blocked.
  const oldHead='9'.repeat(40);
  f.l.db.prepare("INSERT INTO native_pr_actions VALUES (?,?,?,?,?,'claimed',?,?,NULL)").run(
    'paused-inflight-old-head',f.identity.task_id,url,'merge',JSON.stringify({expected_head_sha:oldHead,pr_url:url,merge_method:'squash'}),
    'inflight-old-head-1',NOW+120000);
  const oldHeadMerged=f.save('verified-old-head-merge.json',{expected_head_sha:oldHead,pr_url:url,response:{merged:true,sha:'d'.repeat(40)}});
  const pausedAfterRotation={...rotated,processing:false};
  f.save('t3-workflow.json',pausedAfterRotation);
  assert.equal(invoke({op:'source_lookup',task_id:'T-014'}).source_state,'historical_archive');
  assert.ok(Array.isArray(invoke({op:'pending'}).tasks));
  assert.equal(invoke({op:'pr_action_settle',action_key:'paused-inflight-old-head',attempt_id:'inflight-old-head-1',
    caller_proof:caller,outcome:'uncertain',receipt_ref:ambiguous}).state,'uncertain');
  assert.equal(invoke({op:'pr_action_reconcile',action_key:'paused-inflight-old-head',attempt_id:'inflight-old-head-1',
    caller_proof:caller,outcome:'sent',receipt_ref:oldHeadMerged}).state,'sent');
  assert.throws(()=>invoke({op:'register_review',candidate_id:cand2,review_kind:'pull_request',target_url:url2,request_evidence_ref:req2}),/Workflow paused/);
  assert.throws(()=>invoke({...input,action_key:'paused-claim'}),/Relocation is frozen/);
  assert.ok(invoke({...input,op:'pr_action_check'}).reasons.includes('relocation_cutoff_not_activated'));

  // Active instance still rejects claiming a new action on the historical pre-cutoff head.
  f.save('t3-workflow.json',rotated);
  assert.throws(()=>invoke({...input,head_sha:oldHead,action_key:'new-claim-old-head',
    payload:{...input.payload,expected_head_sha:oldHead}}),/exact PR head/);

  // Incomplete relocation configuration (missing relocation_contract) fails closed.
  for(const stripped of [
    (()=>{const c={...rotated};delete c.relocation_contract;return c;})(),
    (()=>{const c={...rotated};delete c.relocation_contract;delete c.relocation_cutoff;delete c.migration_stage2;return c;})(),
  ]){
    f.save('t3-workflow.json',stripped);
    assert.throws(()=>invoke({op:'pending'}),/Incomplete relocation configuration/);
  }

  const missingProcessing={...rotated};delete missingProcessing.processing;
  f.save('t3-workflow.json',missingProcessing);
  assert.throws(()=>invoke({op:'pending'}),/explicit boolean processing state/);

  // Negative succession checks: pre-activation freeze, wrong provider, non-human auth, wrong runId,
  // wrong senderThreadId, unsettled predecessor, orphaned role, cycle/reuse, multi-run/partial/foreign review.
  f.save('t3-workflow.json',{...rotated,processing:false,migration_stage2:{...target.migration_stage2,activation_blocked:true}});
  assert.throws(()=>invoke({op:'pending'}),/requires an activated relocation/);

  const negCases=[
    ['wrong-provider',{provider:'wrong-provider'},/provider must match/],
    ['non-human-auth',{authCreatedBy:'agent',authSource:'mcp'},/direct complete human authorization/],
    ['wrong-handoff-run',{handoffRunId:'other-run'},/same run/],
    ['missing-to-in-handoff',{handoffText:'Done without naming successor'},/same run/],
    ['wrong-sender',{launchSender:'some-other-thread'},/natively launched by its predecessor/],
    ['unsettled-from',{fromSettled:false,fromArchived:false},/settled or archived/],
    ['active-from',{fromActiveRun:'still-running'},/settled or archived/],
    ['settled-successor',{toSettled:true},/active unsettled full-access thread/],
    ['wrong-review-sha',{reviewApproveHash:'0'.repeat(64)},/cold-start single-run independent review/],
    ['multi-run-review',{reviewRunCount:2},/cold-start single-run independent review/],
    ['two-recent-runs',{reviewRecentRuns:[
      {runId:'rev-run-two-recent-runs',ordinal:1,status:'completed',providerInstanceId:'codex',model:'gpt-6.2-astra',executedModel:'gpt-6.2-astra',
        requestedAt:new Date(NOW+4000).toISOString(),completedAt:new Date(NOW+4500).toISOString()},
      {runId:'earlier-run',ordinal:0,status:'completed',providerInstanceId:'codex',model:'gpt-6.2-astra',executedModel:'gpt-6.2-astra',
        requestedAt:new Date(NOW+3500).toISOString(),completedAt:new Date(NOW+3600).toISOString()},
    ]},/cold-start single-run independent review/],
    ['partial-review',{reviewHasMore:true},/transcript must be complete/],
    ['offset-review',{reviewAfterPosition:0},/native message list request/],
    ['foreign-item-run',{reviewExtraItems:[{position:2,type:'user_message',runId:'other-run',createdBy:'agent',creationSource:'mcp',visibility:'local',textTruncated:false,text:'extra'}]},/cold-start single-run independent review/],
    ['wrong-review-model',{reviewModel:'other-model'},/cold-start single-run independent review/],
    ['wrong-review-parent',{parentId:'new-owner'},/cold-start single-run independent review/],
    ['reuse-existing-target',{toId:'new-discovery'},/reuse an existing or prior target thread/],
  ];
  for(const [tag,opts,pattern] of negCases){
    const bad=makeSuccession(tag,{
      roles:['main','decision_report_inbox'],fromId:'new-main',toId:`hub-${tag}`,
      authAtMs:NOW+1000,launchAtMs:NOW+2000,handoffAtMs:NOW+3000,reviewAtMs:NOW+4000,...opts,
    });
    const toId=opts.toId??`hub-${tag}`;
    f.save('t3-workflow.json',{...target,roles:{...target.roles,main:toId,decision_report_inbox:toId},
      relocation_role_successions:[bad]});
    assert.throws(()=>invoke({op:'pending'}),pattern,`expected rejection for ${tag}`);
  }
  // Orphaned role left on retired predecessor (only rotates main, leaving decision_report_inbox on new-main).
  const partialRole=makeSuccession('orphan',{
    roles:['main'],fromId:'new-main',toId:'hub-orphan',
    authAtMs:NOW+1000,launchAtMs:NOW+2000,handoffAtMs:NOW+3000,reviewAtMs:NOW+4000,
  });
  f.save('t3-workflow.json',{...target,roles:{...target.roles,main:'hub-orphan',decision_report_inbox:'new-main'},
    relocation_role_successions:[partialRole]});
  assert.throws(()=>invoke({op:'pending'}),/Unified Hub roles|Retired service role cannot remain bound/);

  // Splitting unified Hub (main -> hub-split-a, decision_report_inbox -> hub-split-b) is rejected.
  const splitA=makeSuccession('split-a',{
    roles:['main'],fromId:'new-main',toId:'hub-split-a',
    authAtMs:NOW+1000,launchAtMs:NOW+2000,handoffAtMs:NOW+3000,reviewAtMs:NOW+4000,
  });
  const splitB=makeSuccession('split-b',{
    roles:['decision_report_inbox'],fromId:'new-main',toId:'hub-split-b',
    authAtMs:NOW+1000,launchAtMs:NOW+2000,handoffAtMs:NOW+3000,reviewAtMs:NOW+4000,
  });
  f.save('t3-workflow.json',{...target,roles:{...target.roles,main:'hub-split-a',decision_report_inbox:'hub-split-b'},
    relocation_role_successions:[splitA,splitB]});
  assert.throws(()=>invoke({op:'pending'}),/Unified Hub roles main and decision_report_inbox must remain bound to the same thread/);

  // Affirmative cutover phrase check: selecting the defer option (even though present in the question)
  // is rejected; legacy sealed contracts without provenance.approvalPhrase require a cold-start
  // independently reviewed relocation_cutover_approval record.
  const deferContext=saveRef('defer-context.json',{
    source:'t3code.mcp.t3_thread_read',
    response:{thread:{threadId:'main',projectId:'project'},items:[
      {position:10,type:'assistant_message',createdBy:'agent',visibility:'local',textTruncated:false,
        text:'Destination new-project. Reply CONFIRM_CUTOVER to proceed immediately, or DEFER_CUTOVER to drain the queue first.'},
      {...user('start','DEFER_CUTOVER'),position:12},
    ]},
  });
  const deferContract=saveRef('defer-contract.json',{schema_version:1,
    provenance:{...provenance,approvalContext:deferContext},bindings,controllerProof,sourceScheduleIds:['source-schedule']});
  f.save('t3-workflow.json',{...target,processing:false,relocation_contract:deferContract,
    migration_stage2:{...target.migration_stage2,activation_blocked:true}});
  assert.throws(()=>invoke({op:'pending'}),/matching the affirmative phrase/);

  const legacyProv={...provenance};delete legacyProv.approvalPhrase;
  const legacyContract=saveRef('legacy-no-phrase-contract.json',{schema_version:1,
    provenance:legacyProv,bindings,controllerProof,sourceScheduleIds:['source-schedule']});
  f.save('t3-workflow.json',{...target,processing:false,relocation_contract:legacyContract,
    migration_stage2:{...target.migration_stage2,activation_blocked:true}});
  assert.throws(()=>invoke({op:'pending'}),/verified affirmative cutover phrase/);

  const phraseRecord=saveRef('cutover-phrase-rec.json',{
    schema_version:1,project_id:'new-project',environment_id:'target-env',
    contract_sha256:legacyContract.sha256,approval_context_sha256:provenance.approvalContext.sha256,
    cutover_message_id:'start',approval_phrase:'CONFIRM_CUTOVER',
  });
  const phraseReview=saveRef('cutover-phrase-rev.json',{
    source:'t3code.mcp.t3_thread_read',
    request:{threadId:'phrase-rev',view:'messages',afterPosition:-1},
    response:{
      thread:nativeThread('phrase-rev','new-project','target-env',{
        parentThreadId:'new-maintenance',relationshipToParent:'subagent',providerInstanceId:'codex',
        model:'gpt-6.2-astra',latestRunId:'phrase-rev-run',runCount:1,
      }),
      hasMore:false,
      recentRuns:[{runId:'phrase-rev-run',ordinal:1,status:'completed',providerInstanceId:'codex',
        model:'gpt-6.2-astra',executedModel:'gpt-6.2-astra',
        requestedAt:new Date(NOW+1000).toISOString(),completedAt:new Date(NOW+1500).toISOString()}],
      items:[
        {position:0,type:'user_message',runId:'phrase-rev-run',createdBy:'agent',creationSource:'mcp',
          visibility:'local',textTruncated:false,text:'Verify cutover phrase'},
        {position:1,type:'assistant_message',runId:'phrase-rev-run',createdBy:'agent',creationSource:'provider',
          visibility:'local',status:'completed',textTruncated:false,
          text:`APPROVE CUTOVER PHRASE ${phraseRecord.sha256}`},
      ],
    },
  });
  f.save('t3-workflow.json',{...target,processing:false,relocation_contract:legacyContract,
    relocation_cutover_approval:{record:phraseRecord,review:{...phraseReview,run_id:'phrase-rev-run'}},
    migration_stage2:{...target.migration_stage2,activation_blocked:true}});
  assert.equal(invoke({op:'source_lookup',task_id:'T-014'}).source_state,'historical_archive');

  // Cutover phrase approval with gpt-6.3-astra succeeds, while model !== executedModel is rejected.
  const phraseReview63=saveRef('cutover-phrase-rev-63.json',{
    source:'t3code.mcp.t3_thread_read',
    request:{threadId:'phrase-rev-63',view:'messages',afterPosition:-1},
    response:{
      thread:nativeThread('phrase-rev-63','new-project','target-env',{
        parentThreadId:'new-maintenance',relationshipToParent:'subagent',providerInstanceId:'codex',
        model:'gpt-6.3-astra',latestRunId:'phrase-rev-63-run',runCount:1,
      }),
      hasMore:false,
      recentRuns:[{runId:'phrase-rev-63-run',ordinal:1,status:'completed',providerInstanceId:'codex',
        model:'gpt-6.3-astra',executedModel:'gpt-6.3-astra',
        requestedAt:new Date(NOW+1000).toISOString(),completedAt:new Date(NOW+1500).toISOString()}],
      items:[
        {position:0,type:'user_message',runId:'phrase-rev-63-run',createdBy:'agent',creationSource:'mcp',
          visibility:'local',textTruncated:false,text:'Verify cutover phrase'},
        {position:1,type:'assistant_message',runId:'phrase-rev-63-run',createdBy:'agent',creationSource:'provider',
          visibility:'local',status:'completed',textTruncated:false,
          text:`APPROVE CUTOVER PHRASE ${phraseRecord.sha256}`},
      ],
    },
  });
  f.save('t3-workflow.json',{...target,processing:false,relocation_contract:legacyContract,
    relocation_cutover_approval:{record:phraseRecord,review:{...phraseReview63,run_id:'phrase-rev-63-run'}},
    migration_stage2:{...target.migration_stage2,activation_blocked:true}});
  assert.equal(invoke({op:'source_lookup',task_id:'T-014'}).source_state,'historical_archive');

  const phraseReviewMismatch=saveRef('cutover-phrase-rev-mismatch.json',{
    source:'t3code.mcp.t3_thread_read',
    request:{threadId:'phrase-rev-mm',view:'messages',afterPosition:-1},
    response:{
      thread:nativeThread('phrase-rev-mm','new-project','target-env',{
        parentThreadId:'new-maintenance',relationshipToParent:'subagent',providerInstanceId:'codex',
        model:'gpt-6.3-astra',latestRunId:'phrase-rev-mm-run',runCount:1,
      }),
      hasMore:false,
      recentRuns:[{runId:'phrase-rev-mm-run',ordinal:1,status:'completed',providerInstanceId:'codex',
        model:'gpt-6.3-astra',executedModel:'gpt-6.2-astra',
        requestedAt:new Date(NOW+1000).toISOString(),completedAt:new Date(NOW+1500).toISOString()}],
      items:[
        {position:0,type:'user_message',runId:'phrase-rev-mm-run',createdBy:'agent',creationSource:'mcp',
          visibility:'local',textTruncated:false,text:'Verify cutover phrase'},
        {position:1,type:'assistant_message',runId:'phrase-rev-mm-run',createdBy:'agent',creationSource:'provider',
          visibility:'local',status:'completed',textTruncated:false,
          text:`APPROVE CUTOVER PHRASE ${phraseRecord.sha256}`},
      ],
    },
  });
  f.save('t3-workflow.json',{...target,processing:false,relocation_contract:legacyContract,
    relocation_cutover_approval:{record:phraseRecord,review:{...phraseReviewMismatch,run_id:'phrase-rev-mm-run'}},
    migration_stage2:{...target.migration_stage2,activation_blocked:true}});
  assert.throws(()=>invoke({op:'pending'}),/Cutover phrase requires cold-start single-run independent review/);

  // Hub-authorized non-Hub standing role succession (discovery) with gpt-6.3-astra review,
  // historical authority-chain preservation across subsequent Hub rotation, and full negative checks.
  const discSucc=makeSuccession('disc-v2',{
    roles:['discovery'],fromId:'new-discovery',toId:'disc-v2',authorityId:'hub-v2',
    provider:'codex',requiredProvider:'codex',reviewModel:'gpt-6.3-astra',
    authAtMs:NOW+3500,launchAtMs:NOW+4000,handoffAtMs:NOW+4500,reviewAtMs:NOW+5000,
  });
  const rotatedWithDisc={...rotated,roles:{...rotated.roles,discovery:'disc-v2'},
    relocation_role_successions:[succ1,discSucc]};
  f.save('t3-workflow.json',rotatedWithDisc);
  assert.equal(invoke({op:'source_lookup',task_id:'T-014'}).source_state,'historical_archive');
  assert.ok(Array.isArray(invoke({op:'pending'}).tasks));
  assert.throws(()=>invoke({op:'bind_owner',task_id:regFirst.task.task_id,environment_id:'target-env',thread_id:'new-discovery',
    native_proof:newProof('bind-retired-disc','new-discovery')}),/service role cannot become/);
  assert.throws(()=>invoke({op:'register',canonical_key:'from-retired-disc',objective:'No',
    requirements:['No'],workspace:f.root,project_id:'new-project',source_message_id:'ret-disc-req',
    verbatim_text:'No',native_proof:newProof('ret-disc-req','new-discovery',[user('ret-disc-req','No')])}),/different workflow conversation/);

  // Subsequent Hub rotation (hub-v2 -> hub-v3) after discSucc preserves historical authority chain.
  const succHubV3AfterDisc=makeSuccession('hub-v3-after-disc',{
    roles:['main','decision_report_inbox'],fromId:'hub-v2',toId:'hub-v3',
    authAtMs:NOW+6000,launchAtMs:NOW+7000,handoffAtMs:NOW+8000,reviewAtMs:NOW+9000,
    fromSettledAt:new Date(NOW+8500).toISOString(),
  });
  f.save('t3-workflow.json',{...rotatedWithDisc,roles:{...rotatedWithDisc.roles,main:'hub-v3',decision_report_inbox:'hub-v3'},
    relocation_role_successions:[succ1,discSucc,succHubV3AfterDisc]});
  assert.equal(invoke({op:'source_lookup',task_id:'T-014'}).source_state,'historical_archive');

  // Reversed-chronology Hub authority expiry (Gate 2 mandatory fixture):
  // hubV3HandoffAt (NOW+8000) < discAuthAt (NOW+8100) <= discHandoffAt (NOW+8300) < hubV2SettledAt (NOW+8500).
  // Even though hub-v2 has not yet settled during the post-handoff pre-settlement window,
  // listing discSuccLate before succHubV3Early must fail on Hub authority expiry.
  const discSuccLate=makeSuccession('disc-late-after-hub-v3-handoff',{
    roles:['discovery'],fromId:'new-discovery',toId:'disc-late',authorityId:'hub-v2',
    provider:'codex',requiredProvider:'codex',reviewModel:'gpt-6.3-astra',
    authThreadSettled:true,authThreadSettledAt:new Date(NOW+8500).toISOString(),
    authAtMs:NOW+8100,launchAtMs:NOW+8200,handoffAtMs:NOW+8300,reviewAtMs:NOW+8400,
  });
  f.save('t3-workflow.json',{...rotated,roles:{...rotated.roles,main:'hub-v3',decision_report_inbox:'hub-v3',discovery:'disc-late'},
    relocation_role_successions:[succ1,discSuccLate,succHubV3AfterDisc]});
  assert.throws(()=>invoke({op:'pending'}),/Delegated role succession handoff must finish before the authorizing Hub relinquishes main/);

  // Chained Discovery rotation disc-v2 -> disc-v3 with authAt < discV2HandoffAt rejected.
  const discV3Early=makeSuccession('disc-v3-early',{
    roles:['discovery'],fromId:'disc-v2',toId:'disc-v3',authorityId:'hub-v2',
    provider:'codex',requiredProvider:'codex',reviewModel:'gpt-6.3-astra',
    authAtMs:NOW+4200,launchAtMs:NOW+4300,handoffAtMs:NOW+4400,reviewAtMs:NOW+5100,
  });
  f.save('t3-workflow.json',{...rotatedWithDisc,roles:{...rotatedWithDisc.roles,discovery:'disc-v3'},
    relocation_role_successions:[succ1,discSucc,discV3Early]});
  assert.throws(()=>invoke({op:'pending'}),/postdate current role binding/);

  // Delegated authority negative cases.
  const delegatedNegCases=[
    ['half-auth-no-proof',{authorityId:'hub-v2',includeAuthorityProof:false},/paired authority_thread_id and hashed authority_proof/],
    ['half-auth-no-id',{authorityId:'hub-v2',omitAuthorityId:true},/paired authority_thread_id and hashed authority_proof/],
    ['delegated-main',{roles:['main','decision_report_inbox'],fromId:'hub-v2',toId:'hub-del',authorityId:'hub-v2'},/Unified Hub roles main and decision_report_inbox cannot use delegated authority/],
    ['delegated-retired-hub',{authorityId:'new-main'},/authority_thread_id must match active main role/],
    ['delegated-maint-auth',{authorityId:'new-maintenance'},/authority_thread_id must match active main role/],
    ['delegated-self-auth',{roles:['discovery'],fromId:'hub-v2',toId:'disc-self',authorityId:'hub-v2'},/Role succession predecessor mismatch/],
    ['delegated-before-main-handoff',{authorityId:'hub-v2',authThreadCreatedAtMs:NOW+500,authAtMs:NOW+2500,launchAtMs:NOW+2600,handoffAtMs:NOW+2700,reviewAtMs:NOW+5000},/postdate active main creation and binding/],
    ['auth-settled-before-handoff',{authorityId:'hub-v2',authThreadSettled:true,authThreadSettledAt:new Date(NOW+4400).toISOString()},/Authorizing thread cannot settle before/],
    ['auth-settled-null-ts',{authorityId:'hub-v2',authThreadSettled:true,authThreadSettledAt:null},/Settled authorizing thread must include a valid settledAt/],
    ['from-settled-before-created',{authorityId:'hub-v2',fromSettledAt:new Date(NOW-1000).toISOString()},/Superseded role thread settledAt must be valid and postdate creation/],
    ['delegated-wrong-sender',{authorityId:'hub-v2',launchSender:'new-discovery'},/natively launched by its predecessor/],
    ['delegated-missing-from-corroboration',{authorityId:'hub-v2',launchText:'Take over discovery without predecessor id'},/corroborate superseded predecessor thread/],
    ['delegated-unsettled-from',{authorityId:'hub-v2',fromSettled:false,fromArchived:false},/settled or archived/],
    ['delegated-active-from',{authorityId:'hub-v2',fromActiveRun:'disc-still-running'},/settled or archived/],
    ['review-model-mismatch',{authorityId:'hub-v2',reviewModel:'gpt-6.3-astra',reviewExecutedModel:'gpt-6.2-astra'},/cold-start single-run independent review/],
    ['review-disallowed-sol',{authorityId:'hub-v2',reviewModel:'gpt-6.2-sol',reviewExecutedModel:'gpt-6.2-sol'},/cold-start single-run independent review/],
  ];
  for(const [tag,opts,pattern] of delegatedNegCases){
    const rolesForCase=opts.roles??['discovery'];
    const fromForCase=opts.fromId??'new-discovery';
    const toForCase=opts.toId??`disc-${tag}`;
    const bad=makeSuccession(tag,{
      roles:rolesForCase,fromId:fromForCase,toId:toForCase,
      provider:'codex',requiredProvider:'codex',reviewModel:'gpt-6.3-astra',
      authAtMs:NOW+3500,launchAtMs:NOW+4000,handoffAtMs:NOW+4500,reviewAtMs:NOW+5000,...opts,
    });
    const nextRoles={...rotated.roles};
    for(const r of rolesForCase) nextRoles[r]=toForCase;
    f.save('t3-workflow.json',{...rotated,roles:nextRoles,relocation_role_successions:[succ1,bad]});
    assert.throws(()=>invoke({op:'pending'}),pattern,`expected rejection for ${tag}`);
  }

  // Self-succession with fromThread.settledAt < handoffAt is rejected.
  const selfEarlySettle=makeSuccession('self-early-settle',{
    roles:['main','decision_report_inbox'],fromId:'new-main',toId:'hub-early-settle',
    authAtMs:NOW+1000,launchAtMs:NOW+2000,handoffAtMs:NOW+3000,reviewAtMs:NOW+4000,
    fromSettledAt:new Date(NOW+2500).toISOString(),
  });
  f.save('t3-workflow.json',{...target,roles:{...target.roles,main:'hub-early-settle',decision_report_inbox:'hub-early-settle'},
    relocation_role_successions:[selfEarlySettle]});
  assert.throws(()=>invoke({op:'pending'}),/cannot settle before completing self-succession handoff/);
});
