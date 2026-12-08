import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function checkedRelocationFile(root, file, expectedHash) {
  const path = realpathSync(resolve(root, file));
  const within = relative(root, path);
  assert(within && !isAbsolute(within) && within !== '..' && !within.startsWith('../'),
    'Relocation evidence must stay within the verified workflow archive');
  const bytes = readFileSync(path);
  assert.equal(hash(bytes), expectedHash, 'Relocation evidence hash changed');
  return { path, value: JSON.parse(bytes) };
}


export function relocationProvenance(root, frozen, inputs, { approvedPhrase } = {}) {
  root = realpathSync(root);
  const source = checkedRelocationFile(root, inputs.sourceConfig.path, inputs.sourceConfig.sha256).value;
  const context = checkedRelocationFile(root, inputs.approvalContext.path, inputs.approvalContext.sha256).value;
  const readback = checkedRelocationFile(root, inputs.targetReadback.path, inputs.targetReadback.sha256).value;
  const evidence = checkedRelocationFile(root, inputs.proofManifest.path, inputs.proofManifest.sha256).value;
  const main = typeof source.roles.main === 'string' ? source.roles.main : source.roles.main.thread_id;
  const { thread, items } = context.response;
  const answer = items.find(item => item.messageId === inputs.cutoverMessageId);
  const question = items.find(item => item.position === answer?.position - 2);
  assert.equal(context.source, 't3code.mcp.t3_thread_read');
  assert.equal(thread.projectId, source.project_id);
  assert.equal(thread.threadId, main);
  assert.equal(frozen.migration_stage2.source_project_id, source.project_id);
  assert.equal(frozen.migration_stage2.source_environment_id, source.environment_id);
  assert.notEqual(frozen.project_id, source.project_id);
  assert.notEqual(frozen.environment_id, source.environment_id);
  assert.equal(readback.native_target.project_id, frozen.project_id);
  assert.equal(readback.native_target.threads, 0);
  assert.equal(readback.native_target.enabled_schedules, 0);
  const rawPhrase = inputs.approvalPhrase ?? approvedPhrase;
  const expectedPhrase = typeof rawPhrase === 'string' ? rawPhrase.trim() : '';
  assert(expectedPhrase.length > 0, 'Relocation requires a verified affirmative cutover phrase');
  const cutoverAnswer = typeof answer?.text === 'string' ? answer.text.trim() : '';
  assert(answer?.type === 'user_message' && answer.createdBy === 'user' &&
    ['web', 'mobile', 'server'].includes(answer.creationSource) &&
    answer.visibility === 'local' && !answer.textTruncated &&
    (!answer.sourceThreadId || answer.sourceThreadId === main) && cutoverAnswer === expectedPhrase,
  'Relocation requires the original direct human cutover approval matching the affirmative phrase');
  assert(question?.type === 'assistant_message' && question.createdBy === 'agent' &&
    question.visibility === 'local' && !question.textTruncated &&
    typeof question.text === 'string' && question.text.includes(frozen.project_id) &&
    question.text.includes(expectedPhrase),
  'The approved source context must specify this destination and affirmative confirmation phrase');

  function resolveEvidence(originalPath, expectedHash) {
    const item = evidence[originalPath];
    assert(item, 'Missing original approval evidence');
    if (expectedHash) {
      assert.equal(item.sha256, expectedHash, 'Original approval manifest disagrees with policy');
    }
    const path = relative(root, resolve(inputs.transferRoot, item.path));
    return checkedRelocationFile(root, path, item.sha256).path;
  }
  return { config: source, resolveEvidence, cutoverAnswer, cutoverAnsweredAt: answer.updatedAt ?? null };
}


// Both forms are returned by native T3 clients. Compare the entire route.
export function matchesNativeThreadLink(link, environment, thread) {
  const native = `t3-thread://v2/${environment}/${thread}`;
  const web = `https://app.t3.codes/threads/${environment}/${thread}`;
  if(link===native||link===web)return true;
  return /\(([^()]+)\)$/.exec(link??'')?.[1]===native;
}
