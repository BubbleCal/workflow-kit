import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CommandCenterStore} from '../command-center/store.mjs';
import {SubmissionQueue, queueBinding} from '../command-center/submission-queue.mjs';
import {nudgeSkipReason, cardKey, releasePosting, submissionUncertain} from '../command-center/public/dashboard.js';

const project = {id:'app',project_id:'project',hub_thread_id:'hub',environment_id:'local'};
const signingKey = {key_id:'test'};
const now = () => Date.parse('2026-12-22T00:00:00Z');
function batch(id, ttl = 60000) {
  const items = [{event_key:id, item_id:'item-'+id, owner_thread_id:'owner', presentation_digest:'card-v1',
    choice_num:'1', choice_label:'Test'}];
  return {submissionId:id, projectId:project.id, hubThreadId:'hub', items, queueBinding:queueBinding(project,'test'),
    signedEnvelope:{payload:{submission_id:id,project_id:'project',hub_thread_id:'hub',key_id:'test',
      expires_at:new Date(now()+ttl).toISOString(), items}}};
}
function database(t) {
  const dir = mkdtempSync(join(tmpdir(),'cc-outbox-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return join(dir,'state.sqlite');
}

test('only accepted, unstarted batches restart; old sends stay uncertain, expired and rebound jobs release', async t => {
  const file = database(t);
  const initial = new CommandCenterStore(file,{now});
  const wrong = batch('moved');
  wrong.queueBinding = queueBinding({...project,remote_environment_id:'old'},'test');
  const response = initial.enqueueSubmissions('click','content',
    [batch('interrupted'),batch('expired',-1),wrong,batch('one'),batch('two')]);
  initial.markSubmissionSending('interrupted');
  initial.close();
  const store = new CommandCenterStore(file,{now});
  t.after(()=>store.close());
  const recovery = store.recoverOnStartup();
  assert.equal(recovery.rolled_back_reserved,0);
  assert.equal(recovery.recovered_unknown,1);
  assert.deepEqual(store.submissionRequest('click','content'),{...response,replayed:true});
  const sent=[];
  const queue = new SubmissionQueue({projectById:new Map([[project.id,project]]),store,signingKey,now,
    transport:{isConfigured:()=>true,sendWebBatch:async(p,env)=>{sent.push(env.payload.submission_id);return {ok:true}}}});
  queue.kick();
  queue.kick();
  await queue.idle();
  assert.deepEqual(sent,['one','two']);
  const active=store.getActiveItemsMap('app');
  assert.equal(active.get('interrupted').status,'unknown');
  assert.equal(active.get('expired').outcome_reason,'queue_expired');
  assert.equal(active.get('moved').outcome_reason,'queue_binding_changed');
  assert.equal(store.nextSubmission('app'),undefined);
  assert.equal(store.markSubmissionSending('two'),false);
});

test('partial acceptance replays the same conflict even after the first lock is released', t => {
  const store=new CommandCenterStore(database(t),{now});
  t.after(()=>store.close());
  store.enqueueSubmissions('a','a',[batch('first')]);
  const collision=batch('again');
  collision.items[0].event_key='first';
  const other=batch('other');
  other.projectId='other-project';
  const first=store.enqueueSubmissions('b','b',[collision,other]);
  assert.deepEqual(first.results.map(r=>r.status),['conflict','queued']);
  store.markSubmissionFailedBeforeSend('first','not_sent');
  assert.deepEqual(store.enqueueSubmissions('b','b',[collision,other]),{...first,replayed:true});
  assert.equal(store.listSubmissions().length,2);
  assert.equal(store.submissionRequest('b','new').error,'request_id_payload_mismatch');
});

test('old Owner reminders do not suppress Hub checks, unresolved delivery still does', () => {
  const item={category:'stuck_dead_wait',updated_at:new Date(now()).toISOString(),
    latest_action:{action:'nudge',status:'completed',updated_at:now()}};
  const reason=()=>nudgeSkipReason(item,{synced_at:1},false);
  assert.equal(reason(),'');
  item.latest_action.hub_review='pending';
  assert.match(reason(),/Hub/);
  item.latest_action.status='unknown';
  assert.match(reason(),/人工/);
});

test('a lost response cannot carry a question into the next round even if it has settled', () => {
  const ask={project_id:'p',event_key:'a',choice_num:'question',note:'Why?'};
  const next={project_id:'p',event_key:'b',choice_num:'1'};
  const posting=new Map([[cardKey(ask),ask]]);
  const selections=new Map([[cardKey(ask),{...ask,choice_num:'custom'}],[cardKey(next),next]]);
  releasePosting({posting,selections},[ask],true);
  assert.deepEqual([...selections.values()],[next]);
  assert.equal(posting.size,0);
  // A late callback for an older click cannot disturb a newer round.
  const newer={...ask,note:'New question'};
  posting.set(cardKey(newer),newer);
  selections.set(cardKey(newer),newer);
  releasePosting({posting,selections},[ask],true);
  assert.equal(posting.get(cardKey(newer)),newer);
  releasePosting({posting,selections},[newer],false);
  assert.equal(selections.get(cardKey(newer)),newer);
});

test('an explicit 503 rejection preserves both projects while a lost acceptance isolates them', () => {
  const round=['a','b'].map(project_id=>({project_id,event_key:'same',choice_num:'1'}));
  const selections=new Map(round.map(sel=>[cardKey(sel),sel]));
  const rejection={status:503,data:{error:'validation_failed',details:[{project_id:'b',reason:'transport_not_configured'}]}};
  releasePosting({posting:new Map(selections),selections},round,submissionUncertain(rejection));
  assert.deepEqual([...selections.values()],round);
  for (const error of ['queue_write_failed','signing_key_not_configured']) {
    assert.equal(submissionUncertain({status:503,data:{error}}),false);
  }
  for (const err of [new Error('offline'),{status:503},{status:504},{status:408}]) {
    assert.equal(submissionUncertain(err),true);
  }
  releasePosting({posting:new Map(selections),selections},round,submissionUncertain({status:503}));
  assert.equal(selections.size,0);
});
