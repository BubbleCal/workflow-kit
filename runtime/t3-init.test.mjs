import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {t3Main} from '../t3/cli.mjs';
import {runT3Ledger} from './t3-native-ledger.mjs';

function makeTemp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-t3-init-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function baseSpec(overrides = {}) {
  return {
    project_id: 'proj-1',
    environment_id: 'env-1',
    project_root: '/tmp/example-project',
    roles: {
      main: {thread_id: 'hub-thread', pinned: true, merged_with_decision_report_inbox: true},
      decision_report_inbox: {thread_id: 'hub-thread', pinned: true, merged_with_main: true},
      discovery: {thread_id: 'discovery-thread'},
      maintenance: {thread_id: 'maintenance-thread'}
    },
    model_routing: {
      hub: {providerInstanceId: 'antigravity-gemini-api', model: 'gemini-4-neon'},
      worker: {providerInstanceId: 'codex', model: 'gpt-6.2-sol'},
      reviewer: {providerInstanceId: 'codex', model: 'gpt-6.2-astra'}
    },
    verification_policy: {mode: 'local_and_ci'},
    approval_boundaries: {
      categories: ['breaking_or_public_api_change', 'production_or_user_negative_impact', 'outbound_external_message']
    },
    features: {
      review_gate: {mode: 'gate1_and_gate2'},
      discovery: {enabled: true, sources: ['github'], interval_minutes: 15, concurrency_cap: 4, loop3_auto_followup: true},
      maintenance: {enabled: true, interval_hours: 6},
      pr_automation: {auto_ready: true, auto_rerun_ci: true, auto_merge: true},
      standing_services: {
        daily_standup: {enabled: true, time: '22:30', timezone: 'Asia/Shanghai'},
        architecture_steward: {enabled: false}
      }
    },
    setup_interview: {
      completed: true,
      preset: 'full_autonomous',
      rounds_completed: 4,
      confirmed_at: '2026-12-08T00:00:00Z',
      source_message_id: 'human-confirm-1'
    },
    ...overrides
  };
}

test('t3 init initializes a code instance with enabled services, policies and interview provenance', async t => {
  const dir = makeTemp(t);
  const instance = join(dir, 'instance');
  const specPath = join(dir, 'spec.json');
  writeFileSync(specPath, JSON.stringify(baseSpec()));

  let out;
  await t3Main(['init', '--instance', instance, '--file', specPath], {output: v => { out = v; }});
  assert.equal(out.initialized, true);
  assert.equal(out.domain_profile, 'code');
  assert.equal(out.role_topology, 'unified_hub');
  assert.deepEqual(out.enabled_services, ['discovery', 'maintenance', 'daily_standup']);
  assert.equal(out.setup_interview_completed, true);

  assert.deepEqual(runT3Ledger(instance, {op: 'pending'}).tasks, []);
  assert.deepEqual(JSON.parse(readFileSync(join(instance, 'decision-inbox.json'), 'utf8')), {
    schema_version: 2, updated_at: null, active_item: null,
    open_decisions: [], pending_completions: [], recent_forwarded: [], recent_settled: []
  });

  await t3Main(['status', '--instance', instance], {output: v => { out = v; }});
  assert.equal(out.domain_profile, 'code');
  assert.equal(out.role_topology, 'unified_hub');
  assert.deepEqual(out.missing_standard_roles, []);
  assert.equal(out.verification_policy.mode, 'local_and_ci');
  assert.equal(JSON.parse(readFileSync(join(instance,'t3-workflow.json'))).task_prefix,'EP');
  assert.equal(out.features.repair_check.enabled, true);
  assert.equal(out.features.decision_recheck.enabled, true);
  assert.equal(out.features.quality_playbook.enabled, true);
  assert.equal(out.features.discovery.enabled, true);
  assert.equal(out.features.hub_inbox_clarity.enabled, true);
  assert.deepEqual(out.features.hub_inbox_batch_cards, {enabled: true, batch_size: 3, auto_top_up: true});
  assert.equal(out.features.review_gate.mode, 'gate1_and_gate2');
  assert.equal(out.setup_interview.preset, 'full_autonomous');
  assert.deepEqual(out.approval_boundaries.categories, [
    'breaking_or_public_api_change', 'production_or_user_negative_impact', 'outbound_external_message'
  ]);

  // Refuses to overwrite existing instance state.
  await assert.rejects(t3Main(['init', '--instance', instance, '--file', specPath], {output: () => {}}), /existing t3-workflow.json/);
});

test('t3 init validates enabled service role bindings, verification modes, review gate modes and boundaries', async t => {
  const dir = makeTemp(t);
  const instance = join(dir, 'instance');
  const specPath = join(dir, 'spec.json');
  const run = async spec => {
    writeFileSync(specPath, JSON.stringify(spec));
    await t3Main(['init', '--instance', instance, '--file', specPath], {output: () => {}});
  };

  // Enabled discovery without roles.discovery must fail.
  const noDiscoveryRole = baseSpec();
  delete noDiscoveryRole.roles.discovery;
  await assert.rejects(run(noDiscoveryRole), /Enabled features\.discovery requires roles\.discovery/);

  // Enabled architecture_steward standing service without roles.architecture_steward must fail.
  const missingSteward = baseSpec();
  missingSteward.features.standing_services.architecture_steward = {enabled: true};
  await assert.rejects(run(missingSteward), /Enabled standing service "architecture_steward" requires roles\.architecture_steward/);

  // Invalid verification mode.
  await assert.rejects(run(baseSpec({verification_policy: {mode: 'yolo'}})), /verification_policy\.mode/);

  const badQuality = baseSpec();
  badQuality.features.quality_playbook = {enabled: 'yes'};
  await assert.rejects(run(badQuality), /features.quality_playbook.enabled/);

  // Invalid review_gate mode.
  const badGate = baseSpec();
  badGate.features.review_gate.mode = 'gate99';
  await assert.rejects(run(badGate), /features\.review_gate\.mode/);

  // Invalid approval_boundaries.
  await assert.rejects(run(baseSpec({approval_boundaries: {categories: ['']}})), /approval_boundaries/);

  // Invalid setup_interview.
  await assert.rejects(run(baseSpec({setup_interview: {completed: 'yes'}})), /setup_interview/);

  // Invalid hub_inbox_batch_cards batch_size and auto_top_up.
  const badBatch = baseSpec();
  badBatch.features.hub_inbox_batch_cards = {enabled: true, batch_size: 6};
  await assert.rejects(run(badBatch), /hub_inbox_batch_cards\.batch_size/);
  const badTopUp = baseSpec();
  badTopUp.features.hub_inbox_batch_cards = {enabled: true, batch_size: 3, auto_top_up: 'yes'};
  await assert.rejects(run(badTopUp), /hub_inbox_batch_cards\.auto_top_up/);
  const badSideChat = baseSpec();
  badSideChat.features.side_chat_group = {id: '', name: 'Demo Chats'};
  await assert.rejects(run(badSideChat), /side_chat_group/);

  // Ensure failed validations leave target directory clean.
  assert.deepEqual(readdirSync(dir).filter(f => f !== 'spec.json'), []);
});

test('t3 init supports general profile and rejects code profile in init-general', async t => {
  const dir = makeTemp(t);
  const instance = join(dir, 'general');
  const specPath = join(dir, 'spec.json');
  const generalSpec = baseSpec({
    domain_profile: 'general',
    verification_policy: {mode: 'not_applicable'},
    roles: {
      main: 'hub-thread',
      decision_report_inbox: 'hub-thread',
      maintenance: 'maintenance-thread'
    },
    features: {
      review_gate: {mode: 'off'},
      discovery: {enabled: false},
      maintenance: {enabled: true, interval_hours: 12}
    }
  });
  writeFileSync(specPath, JSON.stringify(generalSpec));

  let out;
  await t3Main(['init', '--instance', instance, '--file', specPath], {output: v => { out = v; }});
  assert.equal(out.domain_profile, 'general');
  assert.deepEqual(out.enabled_services, ['maintenance']);
  const installed = JSON.parse(readFileSync(join(instance, 't3-workflow.json'), 'utf8'));
  assert.equal(installed.features.quality_playbook.enabled, true);
  assert.equal(installed.features.review_gate.mode, 'off');

  // init-general still rejects explicit code profile.
  const badPath = join(dir, 'code-spec.json');
  writeFileSync(badPath, JSON.stringify(baseSpec({domain_profile: 'code'})));
  await assert.rejects(
    t3Main(['init-general', '--instance', join(dir, 'bad'), '--file', badPath], {output: () => {}}),
    /requires a general/
  );
});

test('quality defaults also preserve gate2_only and an explicit playbook opt-out', async t => {
  const dir = makeTemp(t);
  for (const enabled of [true,false]) {
    const spec = baseSpec(), instance = join(dir, String(enabled)), file = instance + '.json';
    spec.features.review_gate.mode = 'gate2_only';
    if (!enabled) spec.features.quality_playbook = {enabled:false};
    writeFileSync(file,JSON.stringify(spec));
    await t3Main(['init','--instance',instance,'--file',file],{output:()=>{}});
    const {features} = JSON.parse(readFileSync(join(instance,'t3-workflow.json'),'utf8'));
    assert.equal(features.quality_playbook.enabled,enabled);
    assert.equal(features.review_gate.mode,'gate2_only');
  }
});

test('independent challenge respects explicit opt-outs and does not accept backdated setup',async t=>{
  const dir=makeTemp(t);
  for(const [n,settings] of [{quality_playbook:{enabled:false}},{quality_challenge:{enabled:false}},
    {quality_challenge:{enabled:true,enabled_at:'2000-01-01T00:00:00Z'}}].entries()){
    const spec=baseSpec(),instance=join(dir,'quality-'+n),file=instance+'.json';
    Object.assign(spec.features,settings);
    writeFileSync(file,JSON.stringify(spec));
    const before=Date.now();
    await t3Main(['init','--instance',instance,'--file',file],{output:()=>{}});
    const cfg=JSON.parse(readFileSync(join(instance,'t3-workflow.json'),'utf8'));
    assert.equal(cfg.features.quality_challenge.enabled,n===2);
    if(n===2) assert.ok(Date.parse(cfg.features.quality_challenge.enabled_at)>=before);
  }
});
