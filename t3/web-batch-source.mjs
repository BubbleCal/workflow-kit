// The model supplies only a lookup key. All authority still comes from the
// original signed payload, checked against the current instance by claimWebBatch.
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {claimWebBatch} from './web-decision-batch.mjs';

function showHub(hub, limit) {
  try {
    return JSON.parse(execFileSync('t3', ['thread','show',hub,'--messages',String(limit),'--json'], {
      encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore','pipe','pipe']
    }));
  } catch {
    // Never echo the CLI buffer, which can contain unrelated conversations.
    throw Error('hub_read_failed: recover the exact original from Command Center');
  }
}

function fromMessage(message) {
  if (message?.role !== 'user' || message.textTruncated || typeof message.text !== 'string') return null;
  const raw = message.text.trimEnd();
  const start = raw.lastIndexOf('\n```json\n');
  if (!raw.startsWith('[WEB_DECISION_BATCH]\n') || start < 0 || !raw.endsWith('\n```')) return null;
  try { return JSON.parse(raw.slice(start + '\n```json\n'.length, -4)); }
  catch { return null; }
}

export function readHubBatch(root, submissionId, read = showHub) {
  if (typeof submissionId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(submissionId)) throw Error('invalid_submission_id');
  const cfg = JSON.parse(readFileSync(join(root,'t3-workflow.json'),'utf8'));
  const role = cfg.roles?.decision_report_inbox ?? cfg.roles?.main;
  const hub = typeof role === 'string' ? role : role?.thread_id;
  if (!cfg.project_id || typeof hub !== 'string' || !hub.trim() || hub.startsWith('-')) throw Error('unbound_hub');
  for (const limit of [32,256,2048]) {
    const result = read(hub,limit);
    if (result?.error || result?.thread?.threadId !== hub || result.thread.projectId !== cfg.project_id ||
        !Array.isArray(result.messages)) throw Error('hub_read_mismatch');
    const found = result.messages.map(fromMessage).filter(e => e?.payload?.submission_id === submissionId);
    if (found.length > 1) throw Error('ambiguous_submission_id');
    if (found.length) return found[0];
  }
  throw Error('submission_not_found: recover the exact original from Command Center');
}

export function claimHubBatch(root, submissionId, {read, expiredOnly = false} = {}) {
  const envelope = readHubBatch(root, submissionId, read);
  const result = claimWebBatch(root, envelope, {expiredOnly});
  if (result.ok && !result.expired && result.claimed.some(item => item.is_upgrade)) {
    const dir = join(root,'upgrade-proofs');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const file = join(mkdtempSync(join(dir,'web-')), 'envelope.json');
    writeFileSync(file,JSON.stringify(envelope),{flag:'wx',mode:0o600});
    result.evidence_ref = file;
  }
  return result;
}
