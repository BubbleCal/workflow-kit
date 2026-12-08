import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { originalActionReceipts, originalSourceIndex, readPrPolicy } from './policy-store.mjs';
import { blockingPrActions, priorPrActions } from './pr-authorization.mjs';
import { relocationProvenance } from './relocation-provenance.mjs';

/**
 * Audit a frozen relocation copy. The source identity is used solely to read
 * original artifacts and perform deduplication. This creates no target grant.
 */
export function auditRelocation(root, inputs) {
  root = realpathSync(root);
  const frozen = JSON.parse(readFileSync(resolve(root, 't3-workflow.json'), 'utf8'));
  assert.equal(frozen.processing, false);
  assert.equal(frozen.task_admission?.paused, true);
  assert.equal(frozen.migration_stage2?.activation_blocked, true);

  const history = relocationProvenance(root, frozen, inputs);
  const source = history.config;

  const db = new DatabaseSync(resolve(root, 't3-workflow.sqlite'), { readOnly: true });
  try {
    const ledger = { root, config: source, db };
    const { source: policySource, approval } = readPrPolicy(ledger, { resolveEvidence: history.resolveEvidence });
    const receipts = originalActionReceipts(ledger);
    const sourceIndex = originalSourceIndex(ledger);
    const nativeActions = db.prepare('SELECT action_key,kind,pr_url,state FROM native_pr_actions').all();
    const historicalSent = receipts.filter(action => action.state === 'sent');
    const nativeSent = nativeActions.filter(action => action.state === 'sent');
    for (const action of [...historicalSent, ...nativeSent]) {
      const payload = action.pr_url ? null : JSON.parse(action.payload);
      const prUrl = action.pr_url ?? payload.pr_url ?? payload.message;
      assert(typeof prUrl === 'string' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(prUrl),
        'Original sent action needs a canonical PR identity');
      const prior = priorPrActions(ledger, action.kind, prUrl);
      const blocked = blockingPrActions(prior);
      assert(prior.some(record => record.action_key === action.action_key && record.state === 'sent') &&
        blocked.some(reason => reason.endsWith(`:${action.action_key}:sent`)),
      'A previously sent native or historical action must block a duplicate');
    }
    return {
      source_project_id: source.project_id,
      target_project_id: frozen.project_id,
      policy_source: policySource,
      original_approval_verified: approval?.project_id === source.project_id,
      archived_receipts: receipts.length,
      historical_sent_blocked: historicalSent.length,
      native_sent_blocked: nativeSent.length,
      source_tasks: sourceIndex.catalog.length,
      source_refs: sourceIndex.sources.length,
      holds: db.prepare('SELECT count(*) AS total FROM migration_task_holds').get().total,
      execution_authority: false,
    };
  } finally {
    db.close();
  }
}
