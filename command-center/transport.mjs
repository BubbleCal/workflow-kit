import {existsSync, readFileSync} from 'node:fs';
import {T3McpClient} from '../runtime/t3-transport.mjs';

export function formatWebDecisionBatchMessage(envelope) {
  return [
    '[WEB_DECISION_BATCH]',
    'This is an Ed25519-signed batch decision submitted by the user via Workflow Command Center.',
    'Mandatory Hub execution protocol:',
    '1. Save the JSON envelope below to a temporary file and run `node <workflow-kit>/workflow.mjs t3 web-batch-claim --instance <instance_root> --file <tmp.json>` first.',
    '2. For each `claimed` item:',
    '   - Standard single-owner decision/completion or `choice_num === "custom"` (user free-form note instruction): record `t3 web-batch-record-forward --state sending`, verify live PR/state, forward to canonical `owner_thread_id` with `t3_thread_send(mode: "queue", clientRequestId: "web-forward:<item_id>")`, update `decision-inbox.json` atomically & clear invalidated `active_batch` slot, then record `--state forwarded|settled|conflict`.',
    '   - `protocol === "service-signal-v1"`: branch on `choice_action` (`acknowledge` -> ack preserving pending revisions + `--state settled`; `show_evidence` -> attach/send evidence without closing card + `--state nonterminal`; `forward_to_owner` or `custom_note` -> forward to `owner_thread_id` + `--state forwarded`).',
    '   - Maintenance blocked-task bundles (`routing_targets` present): NEVER forward raw `custom` or bundled text directly to Maintenance; instead parse and route member-by-member via `t3 route-blocked-reply --reply <claim.bundle_reply>` (using the exact resolved `claim.bundle_reply` from `web-batch-claim`) and reconcile via `t3 reconcile-blocked-dispatch`, recording per-member `--target-key member:<member_id>` transitions (`sending` -> `forwarded|skipped`) and finalizing the item only once every target is resolved.',
    '   - Other multi-target (`company_signal` / `doc_comment_reply` with `impacted_threads`): for each target in `claim.targets`, run `t3 web-batch-record-forward --target-key <key> --state sending` -> `t3_thread_send(threadId: <tid>, mode: "queue", clientRequestId: <target.client_request_id>)` -> `t3 web-batch-record-forward --target-key <key> --state forwarded --owner-message-id <mid>` (mark uninvolved targets `--state skipped`), then finalize item with `--state forwarded|settled`.',
    '   - `is_upgrade === true`: save the signed envelope JSON and pass `native_proof: {source: "workflow_command_center.ed25519", evidence_ref: "<saved_envelope.json>"}` with `source_message_id: <item_id>` and exact canonical `verbatim_text` (`"${note}"` when `choice_num === "custom"`, else `"${choice_num} ${note}"` if note present, else `"${choice_num}"`) to `t3 upgrade-record` while the claim is active, then finalize `--state settled`.',
    '3. For any `reconcile_sending` item: inspect each sending target thread read-only via `t3_thread_read` before recording `forwarded`, `conflict`, or `inconclusive` (never unlock on inconclusive evidence).',
    '4. End silently (`\\u200b`) without flooding chat once all items are processed.',
    '',
    '```json',
    JSON.stringify(envelope, null, 2),
    '```'
  ].join('\n');
}

/**
 * Queue-only authenticated T3 MCP dispatcher.
 * Fails closed if `t3_mcp` is not configured — NEVER falls back to non-atomic `t3 thread send`.
 */
export class CommandCenterTransport {
  constructor({t3McpConfig = null, clientFactory = null} = {}) {
    this.t3McpConfig = t3McpConfig;
    this.clientFactory = clientFactory;
  }

  isConfigured(project) {
    const cfg = project?.t3_mcp ?? this.t3McpConfig;
    if (!cfg || typeof cfg.url !== 'string' || !cfg.url.trim()) return false;
    if (typeof cfg.token === 'string' && cfg.token.trim()) return true;
    if (typeof cfg.token_file === 'string' && cfg.token_file.trim() && existsSync(cfg.token_file)) {
      return readFileSync(cfg.token_file, 'utf8').trim().length > 0;
    }
    return false;
  }

  _resolveClient(project) {
    const cfg = project?.t3_mcp ?? this.t3McpConfig;
    if (!cfg || typeof cfg.url !== 'string' || !cfg.url.trim()) {
      const err = new Error('T3 MCP queue-only transport is not configured');
      err.code = 'transport_not_configured';
      throw err;
    }
    let token = typeof cfg.token === 'string' ? cfg.token.trim() : '';
    if (!token && typeof cfg.token_file === 'string' && existsSync(cfg.token_file)) {
      token = readFileSync(cfg.token_file, 'utf8').trim();
    }
    if (!token) {
      const err = new Error('T3 MCP bearer token is missing');
      err.code = 'transport_not_configured';
      throw err;
    }
    if (this.clientFactory) {
      return this.clientFactory({url: cfg.url, token, allow_writes: true, timeout_ms: cfg.timeout_ms ?? 15000});
    }
    return new T3McpClient({url: cfg.url, token, allow_writes: true, timeout_ms: cfg.timeout_ms ?? 15000});
  }

  async sendWebBatch(project, envelope) {
    const client = this._resolveClient(project);
    const submissionId = envelope.payload.submission_id;
    const args = {
      threadId: project.hub_thread_id,
      mode: 'queue',
      clientRequestId: `web-batch:${submissionId}`,
      message: formatWebDecisionBatchMessage(envelope)
    };
    if (project.remote_environment_id) {
      args.environmentId = project.remote_environment_id;
    }
    return await client.call('t3_thread_send', args);
  }
}
