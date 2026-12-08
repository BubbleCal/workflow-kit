import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {evaluateHarness} from '../guards/eval-harness.mjs';
import {t3Main} from '../t3/cli.mjs';

test('eval-harness evaluates reviewer cohorts, guardrails, communication trends, and consistent --since filtering', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-eval-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));

  mkdirSync(join(root, 'services/release-train'), {recursive: true});
  const mOld = join(root, 'reports/maintenance/2026-01-05T0600-scheduled');
  const m1 = join(root, 'reports/maintenance/2026-01-10T1200-scheduled');
  const m2 = join(root, 'reports/maintenance/2026-01-10T1800-scheduled');
  for (const d of [mOld, m1, m2]) mkdirSync(d, {recursive: true});

  writeFileSync(join(root, 't3-workflow.json'), JSON.stringify({
    roles: {main: {thread_id: 'hub'}},
    model_policy: {
      expected_provider: 'provider-v2',
      legacy_provider: 'provider-v1',
      gate_reviewers: {cutover_at: '2026-01-11T00:00:00Z'}
    }
  }));

  writeFileSync(join(root, 'standup-highlights-2026-01-09.md'),
    '- **Merged · PR #1**: Gate 1 r2 + Gate 2 r1 APPROVE. EOF latency -50% (100 ms -> 50 ms). VM cleaned.\n');
  writeFileSync(join(root, 'standup-highlights-2026-01-11.md'),
    '- **Merged · PR #2**: Gate 1 r1 + Gate 2 r1 APPROVE (high default). EOF latency -40%.\n');

  writeFileSync(join(root, 'decision-inbox.json'), JSON.stringify({
    recent_forwarded: [
      {
        event_key: 'e1',
        forwarded_at: '2026-01-11T01:00:00Z',
        review_gate: 'Gate1=APPROVE(t1, r1) | Gate2=APPROVE(t1, r1)',
        summary: 'Worker bounced back to the local fallback cleanly after cache miss.',
        user_reply: 'Approved. No rework required.'
      },
      {
        event_key: 'e2',
        forwarded_at: '2026-01-09T10:00:00Z',
        review_gate: 'Gate1=APPROVE(t2, r3) | Gate2=ESCALATE(t2, r2)',
        user_reply: 'Bounced back to owner: unverified production impact; audit prod configs first.'
      },
      {
        event_key: 'e3',
        forwarded_at: '2026-01-09T12:00:00Z',
        user_reply: 'auto-settled (empty config falls back to localhost; Gate 2 APPROVE r2)'
      }
    ],
    recent_settled: [],
    resolved_items: []
  }));

  writeFileSync(join(root, 'services/release-train/train.json'), JSON.stringify({
    registered_items: [
      {owner_thread_id: 't-done', status: 'completed'},
      {owner_thread_id: 't-wip', status: 'waiting_downstream_pr'}
    ]
  }));

  writeFileSync(join(mOld, 'checkpoint.json'), JSON.stringify({
    pass_id: 'pass-old',
    human_cases: {total: 3, avoidable: 1, mixed: 0, necessary_or_new: 2}
  }));
  writeFileSync(join(m1, 'checkpoint.json'), JSON.stringify({
    pass_id: 'pass-1',
    audit_anchor_utc: '2026-01-10T12:00:00Z',
    human_cases: {total: 10, avoidable: 4, mixed: 1, necessary_or_new: 5}
  }));
  writeFileSync(join(m2, 'checkpoint.json'), JSON.stringify({
    pass_id: 'pass-2',
    audit_anchor_utc: '2026-01-10T18:00:00Z',
    human_cases: {total: 10, avoidable: 2, mixed: 1, necessary_or_new: 7}
  }));
  writeFileSync(join(m2, 'native-receipts.json'), JSON.stringify({
    intervention_cases: [
      {message_id: 'm1', classification: 'avoidable', assessment: 'Missing absolute before -> after numbers'},
      {message_id: 'm2', classification: 'avoidable', assessment: 'Premature settle dropped active PR watch'}
    ]
  }));

  const threadsSnapshot = [
    {threadId: 'p-old', providerInstanceId: 'provider-v1', createdAt: '2020-01-01T00:00:00Z', state: 'working'},
    {threadId: 'p-ok', providerInstanceId: 'provider-v2', createdAt: '2026-01-11T01:00:00Z', state: 'working'},
    {threadId: 'p-bad', providerInstanceId: 'provider-v1', createdAt: '2026-01-11T02:00:00Z', state: 'working'},
    {threadId: 't-done', providerInstanceId: 'codex', createdAt: '2026-01-09T01:00:00Z', state: 'completed', openPullRequestCount: 0, pendingBackgroundTasks: [], pullRequests: []}
  ];

  const res = evaluateHarness({instanceRoot: root, threadsPayload: threadsSnapshot, providerCutover: '2026-01-10T00:00:00Z'});
  assert.equal(res.reviewer_tiers.cohorts.baseline_cohort.sample_count, 3);
  assert.equal(res.reviewer_tiers.cohorts.baseline_cohort.gatekeeper_or_human_rejection_count, 1);
  assert.equal(res.reviewer_tiers.cohorts.current_cohort.sample_count, 2);
  // Technical fallback + negated "No rework required." must NOT count as a human rejection.
  assert.equal(res.reviewer_tiers.cohorts.current_cohort.gatekeeper_or_human_rejection_count, 0);
  assert.equal(res.reviewer_tiers.cohorts.current_cohort.gate1_first_pass_rate, 1);

  assert.equal(res.guardrail_compliance.provider_hygiene.checked, 2);
  assert.equal(res.guardrail_compliance.provider_hygiene.misuse_count, 1);
  assert.equal(res.guardrail_compliance.provider_hygiene.compliance_rate, 0.5);
  assert.equal(res.guardrail_compliance.check_first_and_handoff_preflight.breach_count, 1);
  assert.equal(res.guardrail_compliance.standup_dual_number_lint.blocker_count, 1);
  assert.equal(res.guardrail_compliance.post_merge_cleanup.release_train_adoption_rate, 0.5);
  assert.equal(res.guardrail_compliance.post_merge_cleanup.thread_pileup_sweep.settle_candidate_count, 1);
  assert.equal(res.communication_quality.aggregate.latest_avoidable_rate_delta, -0.2);
  assert.equal(res.communication_quality.pushback_pattern_counts.missing_absolute_or_dual_metrics, 1);
  assert.equal(res.communication_quality.pushback_pattern_counts.handoff_or_settle_hygiene, 1);

  // Verify --since strictly filters provider hygiene, standup lint, reviewer cohorts, check-first, and communication.
  const threadsPath = join(root, 'threads.json');
  writeFileSync(threadsPath, JSON.stringify(threadsSnapshot));
  const outPath = join(root, 'out/eval.json');
  let cliOut;
  await t3Main(['eval-harness', '--instance', root, '--threads', threadsPath, '--since', '2027-01-01', '--output', outPath], {output: v => { cliOut = v; }});
  assert.equal(cliOut.guardrail_compliance.provider_hygiene.checked, 0);
  assert.equal(cliOut.guardrail_compliance.provider_hygiene.misuse_count, 0);
  assert.equal(cliOut.guardrail_compliance.standup_dual_number_lint.files_checked, 0);
  assert.equal(cliOut.guardrail_compliance.standup_dual_number_lint.perf_items_checked, 0);
  assert.equal(cliOut.guardrail_compliance.check_first_and_handoff_preflight.audited_handoffs, 0);
  assert.equal(cliOut.guardrail_compliance.check_first_and_handoff_preflight.compliance_rate, null);
  assert.equal(cliOut.communication_quality.passes_evaluated, 0);
  assert.equal(cliOut.communication_quality.inbox_qualitative_pushbacks, 0);
  assert.equal(JSON.parse(readFileSync(outPath, 'utf8')).since, '2027-01-01');
});
