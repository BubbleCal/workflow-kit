import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {planUpgrade, recordUpgrade} from '../t3/upgrade.mjs';
import {preflightHandoff} from '../guards/handoff-preflight.mjs';
import {t3Main} from '../t3/cli.mjs';

function makeInstance(t, {profile = 'code', roles = {}, features = {}, agentsBytes = 5000, extra = {}} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-upgrade-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const projectRoot = join(dir, 'project');
  const instanceRoot = join(dir, 'instance');
  mkdirSync(projectRoot, {recursive: true});
  mkdirSync(instanceRoot, {recursive: true});
  if (agentsBytes > 0) writeFileSync(join(projectRoot, 'AGENTS.md'), 'a'.repeat(agentsBytes));
  writeFileSync(join(instanceRoot, 't3-workflow.json'), JSON.stringify({
    backend: 't3-native',
    domain_profile: profile,
    project_id: 'proj-1',
    environment_id: 'env-1',
    project_root: projectRoot,
    authority: {agent_authored_message_ids: ['agent-install-msg']},
    roles: {
      main: {thread_id: 'hub-1', pinned: true},
      decision_report_inbox: {thread_id: 'hub-1', pinned: true},
      maintenance: {thread_id: 'maint-1'},
      ...roles
    },
    features,
    ...extra
  }, null, 2));

  let seq = 0;
  const writeProof = (messageId, text, {threadId = 'hub-1', projectId = 'proj-1', createdBy = 'user', creationSource = 'web'} = {}) => {
    const ref = join(dir, `proof-${++seq}.json`);
    const body = {
      thread: {threadId, projectId},
      items: [{type: 'user_message', messageId, text, createdBy, creationSource, textTruncated: false}]
    };
    writeFileSync(ref, JSON.stringify({response: {content: [{type: 'text', text: JSON.stringify(body)}], isError: false}}));
    return {source: 't3code.mcp.t3_thread_read', evidence_ref: ref};
  };

  return {dir, projectRoot, instanceRoot, writeProof};
}

test('upgrade-plan reads manifest from targetCommit via git show, deduplicates by migration identity & notified commit', t => {
  const {dir, instanceRoot} = makeInstance(t, {profile: 'code', agentsBytes: 5000});

  // Create a real temp git repo where an upstream commit introduces a new decision_required migration.
  const kitRepo = join(dir, 'kit-repo');
  mkdirSync(kitRepo, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', kitRepo, ...args], {encoding: 'utf8', stdio: 'pipe'}).trim();
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(kitRepo, 'UPGRADE_MIGRATIONS.json'), JSON.stringify({schema_version: 1, migrations: []}));
  git('add', 'UPGRADE_MIGRATIONS.json');
  git('commit', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');

  git('checkout', '-b', 'upstream-preview');
  writeFileSync(join(kitRepo, 'UPGRADE_MIGRATIONS.json'), JSON.stringify({
    schema_version: 1,
    migrations: [{
      id: '2026-02-01-preview-gate',
      introduced_in: '0.9.3',
      title: 'Enable preview check',
      mode: 'decision_required',
      summary: 'Adds optional preview verification.',
      when: {},
      default_option: '1',
      options: [
        {id: '1', label: 'Enable', effect: {features: {preview_gate: {enabled: true}}}},
        {id: '2', label: 'Keep off', effect: {decline: true}}
      ]
    }]
  }));
  git('add', 'UPGRADE_MIGRATIONS.json');
  git('commit', '-m', 'add preview gate');
  const upstreamSha = git('rev-parse', 'HEAD');
  git('checkout', baseSha); // Local checkout is still on baseSha (0 migrations)!

  // Planning against an older git commit with NO UPGRADE_MIGRATIONS.json MUST return 0 migrations (never fall back to local!).
  git('checkout', '-b', 'no-manifest');
  rmSync(join(kitRepo, 'UPGRADE_MIGRATIONS.json'));
  git('add', '-A');
  git('commit', '-m', 'remove manifest');
  const noManifestSha = git('rev-parse', 'HEAD');
  git('checkout', baseSha);
  const missingPlan = planUpgrade(instanceRoot, {targetCommit: noManifestSha, kitRoot: kitRepo});
  assert.equal(missingPlan.auto_apply_count, 0);
  assert.equal(missingPlan.decision_required_count, 0);

  // Corrupt JSON in a target commit MUST throw instead of silently falling back to local checkout.
  git('checkout', '-b', 'corrupt-manifest');
  writeFileSync(join(kitRepo, 'UPGRADE_MIGRATIONS.json'), '{bad json');
  git('add', 'UPGRADE_MIGRATIONS.json');
  git('commit', '-m', 'corrupt manifest');
  const corruptSha = git('rev-parse', 'HEAD');
  git('checkout', baseSha);
  assert.throws(() => planUpgrade(instanceRoot, {targetCommit: corruptSha, kitRoot: kitRepo}), /JSON|Unexpected|Expected/);

  // Planning against upstreamSha MUST see the new migration BEFORE pulling local checkout!
  const targetPlan = planUpgrade(instanceRoot, {targetCommit: upstreamSha, kitRoot: kitRepo});
  assert.deepEqual(targetPlan.decision_required.map(m => m.id), ['2026-02-01-preview-gate']);

  // Standard kit manifest tests:
  const plan1 = planUpgrade(instanceRoot, {targetCommit: 'aaa111111111', commitSummary: 'Add harness eval & lint'});
  assert.equal(plan1.update_available, true);
  assert.equal(plan1.should_notify, true);
  assert.deepEqual(plan1.auto_apply.map(m => m.id), [
    '2026-12-08-harness-eval-cli',
    '2026-12-14-hub-hard-dispatch-boundary',
    '2026-12-14-hub-batch-cards-charts-tables',
    '2026-12-14-hub-zero-replay-html-cards',
    '2026-12-18-hub-batch-cards-auto-top-up',
    '2026-12-18-hub-zero-replay-default',
    '2026-12-18-side-chat-group-standard',
    '2026-12-18-command-center-web-batch'
  ]);
  assert.deepEqual(plan1.decision_required.map(m => m.id), [
    '2026-12-08-standup-dual-number-lint',
    '2026-12-08-anti-pileup-auto-settle-sweep',
    '2026-12-08-maintenance-long-blocked-task-audit',
    '2026-12-08-velocity-prepush-and-two-step-gate2',
    '2026-12-13-hub-inbox-clarity',
    '2026-12-14-hub-inbox-batch-cards'
  ]);
  assert.ok(plan1.inbox_handoff);
  assert.equal(preflightHandoff(plan1.inbox_handoff.payload, {taskType: 'exempt'}).ok, true);

  // Same pending migrations under a newer unrelated commit MUST keep the exact same event_key.
  const planNewCommit = planUpgrade(instanceRoot, {targetCommit: 'bbb222222222'});
  assert.equal(planNewCommit.inbox_handoff.event_key, plan1.inbox_handoff.event_key);

  // Recording notified_commit + notified_event_key prevents duplicate Hub alerts while waiting for user reply.
  recordUpgrade(instanceRoot, {
    notified_commit: 'aaa111111111',
    notified_event_key: plan1.inbox_handoff.event_key,
    notified_applicable_ids: plan1.applicable_ids
  });
  const repeat = planUpgrade(instanceRoot, {targetCommit: 'bbb222222222'});
  assert.equal(repeat.already_notified, true);
  assert.equal(repeat.should_notify, false);
  assert.equal(repeat.inbox_handoff, null);
});

test('upgrade-record binds verbatim_text & commit advance to human proof, preserves approval-time applicability, and makes replay a pure no-op', async t => {
  const {projectRoot, instanceRoot, writeProof} = makeInstance(t, {profile: 'code', agentsBytes: 14500});
  const plan = planUpgrade(instanceRoot, {targetCommit: 'ddd444444444'});
  // Record notification snapshot (including exact menu) while AGENTS.md is 14,500 B (>= 13,000 B).
  recordUpgrade(instanceRoot, {
    notified_commit: 'ddd444444444',
    notified_event_key: plan.inbox_handoff.event_key,
    notified_applicable_ids: plan.applicable_ids,
    notified_menu: plan.inbox_handoff.menu
  });

  const replyOneProof = writeProof('human-msg-1', '1');
  const replySkipProof = writeProof('human-msg-skip', '3');
  const replyCustomProof = writeProof('human-msg-custom', 'A2+B1+C1');
  const agentProof = writeProof('agent-install-msg', '1');
  const mcpProof = writeProof('human-msg-mcp', '1', {creationSource: 'mcp'});

  // Reject skip reply ("3" in mixed menu) being abused to apply migrations or advance last_applied_commit!
  assert.throws(() => recordUpgrade(instanceRoot, {
    last_applied_commit: 'ddd444444444',
    source_message_id: 'human-msg-skip',
    verbatim_text: '3',
    native_proof: replySkipProof,
    applied: [{id: '2026-12-08-harness-eval-cli'}]
  }), /skip this version.*cannot apply/);
  // Reject combo mismatch (A2+B1+C1 authorizes C1, not C2 decline; per-entry proof also validated, even when chosen_option omitted!).
  assert.throws(() => recordUpgrade(instanceRoot, {
    declined: [{id: '2026-12-08-modular-thin-protocols-agents-md', chosen_option: '2', source_message_id: 'human-msg-custom', verbatim_text: 'A2+B1+C1', native_proof: replyCustomProof}]
  }), /Combo reply.*does not authorize declining/);
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-custom',
    verbatim_text: 'A2+B1+C1',
    native_proof: replyCustomProof,
    declined: [{id: '2026-12-08-modular-thin-protocols-agents-md'}]
  }), /is not a decline option/);

  // Reject conflicting per-entry skip proof even when top-level proof says "1"!
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-1',
    verbatim_text: '1',
    native_proof: replyOneProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '1', source_message_id: 'human-msg-skip', verbatim_text: '3', native_proof: replySkipProof}]
  }), /skip this version.*cannot apply/);

  // Reject unrecognized freeform text ("稍后再决定") AND prose mentioning an option ("关于 A2 我稍后再决定") AND conflicting combo ("A1+A2")!
  const deferProof = writeProof('human-msg-defer', '稍后再决定');
  const proseComboProof = writeProof('human-msg-prose', '关于 A2 我稍后再决定');
  const conflictComboProof = writeProof('human-msg-conflict', 'A1+A2');
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-defer',
    verbatim_text: '稍后再决定',
    native_proof: deferProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '1'}]
  }), /Unrecognized upgrade decision reply/);
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-prose',
    verbatim_text: '关于 A2 我稍后再决定',
    native_proof: proseComboProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '2'}]
  }), /Unrecognized upgrade decision reply/);
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-conflict',
    verbatim_text: 'A1+A2',
    native_proof: conflictComboProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '2'}]
  }), /Conflicting combo selections/);

  // Reject auto_apply entry carrying a conflicting skip proof ("3") even when top-level says "1"!
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-1',
    verbatim_text: '1',
    native_proof: replyOneProof,
    applied: [{id: '2026-12-08-harness-eval-cli', source_message_id: 'human-msg-skip', verbatim_text: '3', native_proof: replySkipProof}]
  }), /skip this version.*cannot apply/);

  // Reject combining skipped_commit with any applied migration even when entry carries its own "1" proof!
  assert.throws(() => recordUpgrade(instanceRoot, {
    skipped_commit: 'ddd444444444',
    source_message_id: 'human-msg-skip',
    verbatim_text: '3',
    native_proof: replySkipProof,
    applied: [{id: '2026-12-08-harness-eval-cli', source_message_id: 'human-msg-1', verbatim_text: '1', native_proof: replyOneProof}]
  }), /Cannot combine skipped_commit/);

  // Reject combo token with nonexistent option ID (e.g. "A9") even when only recording auto_apply!
  const invalidOptProof = writeProof('human-msg-a9', 'A9');
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-a9',
    verbatim_text: 'A9',
    native_proof: invalidOptProof,
    applied: [{id: '2026-12-08-harness-eval-cli'}]
  }), /references unknown option "9"/);

  // Reject missing verbatim_text, advancing last_applied_commit without proof, agent ID, and reply/option mismatch!
  assert.throws(() => recordUpgrade(instanceRoot, {
    last_applied_commit: 'ddd444444444'
  }), /non-empty source_message_id/);
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-1',
    native_proof: replyOneProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '1'}]
  }), /non-empty verbatim_text/);
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'agent-install-msg',
    verbatim_text: '1',
    native_proof: agentProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '1'}]
  }), /agent-authored/);
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-mcp',
    verbatim_text: '1',
    native_proof: mcpProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '1'}]
  }), /Actual complete human message/);
  // Reply "1" (all defaults) MUST NOT allow recording non-default option "2" or declining!
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-1',
    verbatim_text: '1',
    native_proof: replyOneProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '2'}]
  }), /authorizes default option "1"/);
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-1',
    verbatim_text: '1',
    native_proof: replyOneProof,
    declined: [{id: '2026-12-08-modular-thin-protocols-agents-md', chosen_option: '2'}]
  }), /cannot be used to record declined/);

  // Record in TWO batches to verify Batch 1 preserves remaining notified_applicable_ids for Batch 2
  // even after AGENTS.md is shrunk below 13,000 B!
  const recPath1 = join(instanceRoot, 'record-batch1.json');
  writeFileSync(recPath1, JSON.stringify({
    source_message_id: 'human-msg-custom',
    verbatim_text: 'A2+B1+C1',
    native_proof: replyCustomProof,
    applied: [
      {id: '2026-12-08-harness-eval-cli'},
      {id: '2026-12-08-standup-dual-number-lint', chosen_option: '2'}
    ]
  }));
  let cliRes;
  await t3Main(['upgrade-record', '--instance', instanceRoot, '--file', recPath1], {output: v => { cliRes = v; }});
  assert.equal(cliRes.recorded, true);
  assert.equal(cliRes.total_applied, 2);

  // Now shrink AGENTS.md (simulating applying modular refactor) and record Batch 2 — MUST still succeed!
  writeFileSync(join(projectRoot, 'AGENTS.md'), 'a'.repeat(11000));
  const recPath2 = join(instanceRoot, 'record-batch2.json');
  writeFileSync(recPath2, JSON.stringify({
    last_applied_commit: 'ddd444444444',
    source_message_id: 'human-msg-custom',
    verbatim_text: 'A2+B1+C1',
    native_proof: replyCustomProof,
    applied: [
      {id: '2026-12-08-anti-pileup-auto-settle-sweep', chosen_option: '1'},
      {id: '2026-12-08-modular-thin-protocols-agents-md', chosen_option: '1'}
    ]
  }));
  await t3Main(['upgrade-record', '--instance', instanceRoot, '--file', recPath2], {output: v => { cliRes = v; }});
  assert.equal(cliRes.recorded, true);
  assert.equal(cliRes.total_applied, 4);

  // Exact idempotent replay MUST be a pure no-op (zero file rewrite, identical bytes & updated_at!).
  const beforeExactBytes = readFileSync(join(instanceRoot, 't3-workflow.json'), 'utf8');
  const replay = recordUpgrade(instanceRoot, {
    last_applied_commit: 'ddd444444444',
    source_message_id: 'human-msg-custom',
    verbatim_text: 'A2+B1+C1',
    native_proof: replyCustomProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '2'}]
  });
  assert.equal(replay.recorded, false);
  assert.equal(replay.unchanged, true);
  assert.equal(readFileSync(join(instanceRoot, 't3-workflow.json'), 'utf8'), beforeExactBytes);

  // Conflicting option replay (option 1 after option 2) MUST throw and leave bytes untouched.
  assert.throws(() => recordUpgrade(instanceRoot, {
    source_message_id: 'human-msg-1',
    verbatim_text: '1',
    native_proof: replyOneProof,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '1'}]
  }), /Conflicting upgrade decision/);
  assert.equal(readFileSync(join(instanceRoot, 't3-workflow.json'), 'utf8'), beforeExactBytes);

  // Skip-commit flow with human proof bound to notified_menu:
  const skipInst = makeInstance(t, {profile: 'general', agentsBytes: 5000});
  const skipPlan = planUpgrade(skipInst.instanceRoot, {targetCommit: 'ccc333333333'});
  recordUpgrade(skipInst.instanceRoot, {
    notified_commit: 'ccc333333333',
    notified_event_key: skipPlan.inbox_handoff.event_key,
    notified_applicable_ids: skipPlan.applicable_ids,
    notified_menu: skipPlan.inbox_handoff.menu
  });
  const skipProof = skipInst.writeProof('skip-1', skipPlan.inbox_handoff.menu.skip_option);
  recordUpgrade(skipInst.instanceRoot, {
    skipped_commit: 'ccc333333333',
    source_message_id: 'skip-1',
    verbatim_text: skipPlan.inbox_handoff.menu.skip_option,
    native_proof: skipProof
  });
  const afterSkip = planUpgrade(skipInst.instanceRoot, {targetCommit: 'ccc333333333'});
  assert.equal(afterSkip.commit_skipped, true);
  assert.equal(afterSkip.update_available, false);
  assert.equal(afterSkip.should_notify, false);

  // Standalone replay of already-skipped commit remains a pure no-op even after a newer notification!
  recordUpgrade(skipInst.instanceRoot, {
    notified_commit: 'ddd444444444',
    notified_event_key: 'newer-notify-key'
  });
  const skipBytesBefore = readFileSync(join(skipInst.instanceRoot, 't3-workflow.json'), 'utf8');
  const skipReplay = recordUpgrade(skipInst.instanceRoot, {
    skipped_commit: 'ccc333333333',
    source_message_id: 'skip-1',
    verbatim_text: skipPlan.inbox_handoff.menu.skip_option,
    native_proof: skipProof
  });
  assert.equal(skipReplay.recorded, false);
  assert.equal(skipReplay.unchanged, true);
  assert.equal(skipReplay.last_notified_commit, 'ddd444444444');
  assert.equal(readFileSync(join(skipInst.instanceRoot, 't3-workflow.json'), 'utf8'), skipBytesBefore);

  const skipApplyProof = skipInst.writeProof('skip-apply-1', '1');
  assert.throws(() => recordUpgrade(skipInst.instanceRoot, {
    skipped_commit: 'ccc333333333',
    last_applied_commit: 'ccc333333333',
    source_message_id: 'skip-apply-1',
    verbatim_text: '1',
    native_proof: skipApplyProof,
    applied: [{id: '2026-12-08-harness-eval-cli'}]
  }), /Cannot combine skipped_commit/);
  assert.equal(readFileSync(join(skipInst.instanceRoot, 't3-workflow.json'), 'utf8'), skipBytesBefore);

  // Explicit later apply WITHOUT skipped_commit supersedes both object-form and string-form skips cleanly.
  const cfgPath = join(skipInst.instanceRoot, 't3-workflow.json');
  const withStringSkip = JSON.parse(readFileSync(cfgPath, 'utf8'));
  withStringSkip.workflow_upgrades.skipped_commits.push('ccc333333333');
  writeFileSync(cfgPath, `${JSON.stringify(withStringSkip, null, 2)}\n`);

  const unskipApply = recordUpgrade(skipInst.instanceRoot, {
    last_applied_commit: 'ccc333333333',
    source_message_id: 'skip-apply-1',
    verbatim_text: '1',
    native_proof: skipApplyProof,
    applied: [{id: '2026-12-08-harness-eval-cli'}]
  });
  assert.equal(unskipApply.recorded, true);
  assert.equal(unskipApply.total_skipped_commits, 0);
  const afterUnskip = planUpgrade(skipInst.instanceRoot, {targetCommit: 'ccc333333333'});
  assert.equal(afterUnskip.commit_skipped, false);
  assert.equal(afterUnskip.last_applied_commit, 'ccc333333333');

  // Delayed skip replay against an already-applied commit MUST throw and leave bytes intact!
  const appliedBytes = readFileSync(cfgPath, 'utf8');
  assert.throws(() => recordUpgrade(skipInst.instanceRoot, {
    skipped_commit: 'ccc333333333',
    source_message_id: 'skip-1',
    verbatim_text: skipPlan.inbox_handoff.menu.skip_option,
    native_proof: skipProof
  }), /already-applied commit/);
  assert.equal(readFileSync(cfgPath, 'utf8'), appliedBytes);
});

test('concurrent upgrade-record calls serialize via lockfile without losing decisions', async t => {
  const {dir, instanceRoot, writeProof} = makeInstance(t, {profile: 'code', agentsBytes: 14500});
  const proof1 = writeProof('h-c1', '1');
  const proof2 = writeProof('h-c2', '1');
  const f1 = join(dir, 'rec1.json');
  const f2 = join(dir, 'rec2.json');
  writeFileSync(f1, JSON.stringify({
    source_message_id: 'h-c1',
    verbatim_text: '1',
    native_proof: proof1,
    applied: [{id: '2026-12-08-standup-dual-number-lint', chosen_option: '1'}]
  }));
  writeFileSync(f2, JSON.stringify({
    source_message_id: 'h-c2',
    verbatim_text: '1',
    native_proof: proof2,
    applied: [{id: '2026-12-08-anti-pileup-auto-settle-sweep', chosen_option: '1'}]
  }));

  const cliPath = join(process.cwd(), 'workflow.mjs');
  const runChild = recFile => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cliPath, 't3', 'upgrade-record', '--instance', instanceRoot, '--file', recFile], {stdio: 'pipe'});
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    child.on('exit', code => (code === 0 ? resolvePromise() : rejectPromise(new Error(`exit ${code}: ${stderr}`))));
  });

  await Promise.all([runChild(f1), runChild(f2)]);
  const saved = JSON.parse(readFileSync(join(instanceRoot, 't3-workflow.json'), 'utf8'));
  const ids = new Set(saved.workflow_upgrades.applied_migrations.map(m => m.id));
  assert.ok(ids.has('2026-12-08-standup-dual-number-lint'));
  assert.ok(ids.has('2026-12-08-anti-pileup-auto-settle-sweep'));
  assert.equal(saved.features.standup_lint.enabled, true);
  assert.equal(saved.features.anti_pileup_sweep.enabled, true);
});

test('Hub clarity is opt-in on upgrade for both profiles and reserves only the replay option', t => {
  for (const profile of ['general', 'code']) {
    for (const enabled of [true, false]) {
      const {instanceRoot} = makeInstance(t, {profile, features: {hub_inbox_clarity: {enabled}, hub_inbox_batch_cards: {enabled}}});
      const plan = planUpgrade(instanceRoot, {targetCommit: 'aaa111111111'});
      assert.equal(plan.decision_required.some(m => m.id === '2026-12-13-hub-inbox-clarity'), !enabled);
      assert.equal(plan.decision_required.some(m => m.id === '2026-12-14-hub-inbox-batch-cards'), !enabled);
    }
  }
  const reserved = (options, reserveReplay = true) =>
    preflightHandoff('[INBOX_HANDOFF]\noptions: ' + options, {reserveReplay}).blockers.some(b => b.code === 'reserved_replay');
  for (const menu of ['1 Continue / 0 Stop', '1 Continue, 0 Stop', '1 Continue，0 暂停', '1 Continue | 0=Stop', '1 继续、0 暂停', '1 Continue / **0** Stop'])
    assert.equal(reserved(menu), true);
  assert.equal(reserved('1 Continue / 0 Stop', false), false);
  assert.equal(reserved('1 Compare 0.5% / 2 Stop'), false);
});
