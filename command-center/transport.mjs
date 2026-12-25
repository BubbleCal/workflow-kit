import {existsSync, readFileSync} from 'node:fs';
import {T3McpClient} from '../runtime/t3-transport.mjs';

export function formatWebDecisionBatchMessage(envelope) {
  const id = envelope.payload.submission_id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw Error('invalid_submission_id');
  return [
    '[WEB_DECISION_BATCH]',
    'This is an Ed25519-signed batch decision submitted by the user via Workflow Command Center.',
    'Mandatory Hub execution protocol:',
    '1. Run `node <workflow-kit>/workflow.mjs t3 web-batch-claim --instance <instance_root> --submission-id ' + id + '` first. This reads the original Hub message. NEVER transcribe, reconstruct or edit the JSON. Use only verified claim output. On lookup failure stop and request exact-file recovery per DECISION_REPORT_INBOX.md. Never resend or act on an invalid batch.',
    '2. For each `claimed` item handle QUESTIONS FIRST, before any other route:',
    '   - choice_num === "question" is answer-only. Also treat a natural-language question or unclear authorization in any note as a request for clarification before acting. No approval, dispatch, upgrade, acknowledgment or closure. about_choice is context only.',
    '   - Attach the question and answer to the original Command Center card version via the verified receipt. Never use web_reports or a separate decision for a question. Verify facts read-only. Write {"tldr":"direct answer in the user language, one line up to 95 characters","details":"optional evidence and caveats"} to a private JSON file. Run `node <workflow-kit>/workflow.mjs t3 web-batch-answer --instance <instance_root> --submission-id <claim.submission_id> --item-id <claim.item_id> --file <answer.json>`, verify ok and `receipt.answer_card`. During this answer step keep the original inbox card, active batch and frozen choices untouched. Continue with independent items, then perform step 4. If blocked answer with the precise gap. Never use web-batch-record-forward for a question.',
    '   - Before acting, independently check the live facts and intended consequence. If a specific material risk or likely misclick was overlooked, pause just the affected item and dependent actions. For a fresh unsent can_recheck claim, run `node <workflow-kit>/workflow.mjs t3 web-batch-recheck --instance <instance_root> --submission-id <id> --item-id <id> --file <concern.json>` with {tldr,evidence,impact,recommendation,question} in the user language. Keep the original card and do not act on that choice. No blanket confirmation. A recheck_id indicates informed resubmission. Do not re-ask for unchanged facts. Never override hard rules.',
    '   - Only for clear non-question items, record sending BEFORE any effect (including ACK, card removal or upgrades). For per-target work record sending on the individual target first. Reconcile interrupted work, never assume it was unsent. Apply the following routes:',
    '   - Standard single-owner decision/completion or `choice_num === "custom"` (user free-form note instruction): record `t3 web-batch-record-forward --state sending`, verify live PR/state, forward to canonical `owner_thread_id` with `t3_thread_send(mode: "queue", clientRequestId: "web-forward:<item_id>")`, update `decision-inbox.json` atomically & clear invalidated `active_batch` slot, then record `--state forwarded|settled|conflict`.',
    '   - `protocol === "service-signal-v1"`: branch on `choice_action` (`acknowledge` -> ack preserving pending revisions + `--state settled`; `show_evidence` -> attach/send evidence without closing card + `--state nonterminal`; `forward_to_owner` or `custom_note` -> forward to `owner_thread_id` + `--state forwarded`).',
    '   - Maintenance blocked-task bundles (`routing_targets` present): NEVER forward raw `custom` or bundled text directly to Maintenance; instead parse and route member-by-member via `t3 route-blocked-reply --reply <claim.bundle_reply>` (using the exact resolved `claim.bundle_reply` from `web-batch-claim`) and reconcile via `t3 reconcile-blocked-dispatch`, recording per-member `--target-key member:<member_id>` transitions (`sending` -> `forwarded|skipped`) and finalizing the item only once every target is resolved.',
    '   - Other multi-target (`company_signal` / `doc_comment_reply` with `impacted_threads`): for each target in `claim.targets`, run `t3 web-batch-record-forward --target-key <key> --state sending` -> `t3_thread_send(threadId: <tid>, mode: "queue", clientRequestId: <target.client_request_id>)` -> `t3 web-batch-record-forward --target-key <key> --state forwarded --owner-message-id <mid>` (mark uninvolved targets `--state skipped`), then finalize item with `--state forwarded|settled`.',
    '   - `is_upgrade === true`: first record item-level sending, then use the exact evidence_ref file returned by web-batch-claim and pass `native_proof: {source: "workflow_command_center.ed25519", evidence_ref: "<evidence_ref>"}` with `source_message_id: <item_id>` and exact canonical `verbatim_text` (`"${note}"` when `choice_num === "custom"`, else `"${choice_num} ${note}"` if note present, else `"${choice_num}"`) to `t3 upgrade-record` while the claim is active, then finalize `--state settled`.',
    '3. For any `reconcile_sending` item: inspect each sending target thread read-only via `t3_thread_read` before recording `forwarded`, `conflict`, or `inconclusive` (never unlock on inconclusive evidence).',
    '4. Review follow-up choices separately in the same turn (DECISION_REPORT_INBOX.md, “Review follow-up choices”). After answer receipts, independent authorized siblings and reconciliation, compare every answered question, including notes, with the actual choices and drafts. Keep a pure explanation or already covered menu unchanged. For a new viable option, changed constraint or missing combination, refresh the still-open menu now. An answer authorizes no action.',
    '   - Verify the exact original version, owner, head, scope and delivery state. Respect stricter project checks, holds and rechecks. If another submission is pending, sending, unknown or unreconciled, or safe replacement cannot be verified, preserve the card and route the gap for reconciliation. Never replay effects.',
    '   - Use the authorized single-writer replacement procedure under the same event key and slot. Preserve the frozen original and retired numbers in presentation_history. Follow the shared retire, queue and present checks privately before a protected atomic publication. Carry substantive Q&A forward. Update summary, recommendation, options, actions, matching draft and web_card together. Use unused positive numbers for changed meanings or drafts. Verify new digest, slot options, replay and rejection of stale choices. Require a fresh choice before action.',
    '5. Show the verified results in this project’s Hub chat in the same turn. Show each stored answer_card with its question in the original card context. Keep separate rechecks, requested evidence, independent reports and decision outcomes as applicable. Match Command Center facts, caveats, next steps and public links. Web delivery or read status never replaces chat. Deduplicate each surface by event and substantive revision or submission/item. Do not expose internal payloads.',
    '   - After verified web decisions, immediately show the current pending cards once, even for an offscreen decision. Read the latest committed inbox after reconciliation and step 4. Use t3 inbox-top-up-plan and normal priority and eligibility checks. Retire only resolved slots. Preserve surviving letters and frozen choices. Fill vacancies up to three by default in next_batch_slots order. Bind active_item to active_batch[0].event_key or null if empty. Validate, publish changes atomically as sole writer and verify readback. Questions alone never advance the queue.',
    '   - Use t3 inbox-replay --instance <root> --render-out <private.html> then html_preview and html_render, even for queue_silently or no_change with survivors. Say no pending items only for verified empty queues. Never reoffer pending or uncertain actions. If blocked or rendering fails, state the exact gap and recover the missing display only from current verified state, never resend actions or undo receipts.',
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

  _resolveClient(project, {allowWrites = true} = {}) {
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
      return this.clientFactory({url: cfg.url, token, allow_writes: allowWrites, timeout_ms: cfg.timeout_ms ?? 15000});
    }
    return new T3McpClient({url: cfg.url, token, allow_writes: allowWrites, timeout_ms: cfg.timeout_ms ?? 15000});
  }

  createClient(project, {allowWrites = false} = {}) {
    return this._resolveClient(project, {allowWrites});
  }

  _bindEnv(project, args) {
    if (project?.remote_environment_id) {
      args.environmentId = project.remote_environment_id;
    }
    return args;
  }

  async sendWebBatch(project, envelope) {
    const client = this._resolveClient(project, {allowWrites: true});
    const submissionId = envelope.payload.submission_id;
    const args = this._bindEnv(project, {
      threadId: project.hub_thread_id,
      mode: 'queue',
      clientRequestId: `web-batch:${submissionId}`,
      message: formatWebDecisionBatchMessage(envelope)
    });
    return await client.call('t3_thread_send', args);
  }

  async listThreads(project, {cursor = undefined, limit = 100, settled = false, client = null} = {}) {
    const c = client ?? this._resolveClient(project, {allowWrites: false});
    const args = this._bindEnv(project, {
      projectId: project.project_id,
      allProjects: false,
      settled,
      limit
    });
    if (cursor !== undefined && cursor !== null && cursor !== '') {
      if (typeof cursor === 'number' && Number.isFinite(cursor)) {
        args.cursor = cursor;
      } else if (typeof cursor === 'string' && /^\d+$/.test(cursor.trim())) {
        args.cursor = Number(cursor.trim());
      } else {
        args.cursor = cursor;
      }
    }
    return await c.call('t3_thread_list', args);
  }

  async readThread(project, threadId, {limit = 3, maxCharsPerItem = 1200, client = null, afterPosition, runLimit} = {}) {
    const tid = typeof threadId === 'string' ? threadId.trim() : '';
    if (!tid) throw new Error('readThread requires a nonempty threadId');
    const c = client ?? this._resolveClient(project, {allowWrites: false});
    const args = this._bindEnv(project, {
      threadId: tid,
      ...(Number.isInteger(afterPosition) ? {afterPosition} : {}),
      ...(Number.isInteger(runLimit) ? {runLimit} : {}),
      limit,
      maxCharsPerItem
    });
    return await c.call('t3_thread_read', args);
  }

  async listScheduledTasks(project, {client = null} = {}) {
    const c = client ?? this._resolveClient(project, {allowWrites: false});
    const args = this._bindEnv(project, {
      projectId: project.project_id
    });
    return await c.call('list_scheduled_tasks', args);
  }

  async sendThreadMessage(project, {threadId, message, clientRequestId, client = null}) {
    const tid = typeof threadId === 'string' ? threadId.trim() : '';
    if (!tid) throw new Error('sendThreadMessage requires a nonempty threadId');
    const msg = typeof message === 'string' ? message.trim() : '';
    if (!msg) throw new Error('sendThreadMessage requires a nonempty message');
    const reqId = typeof clientRequestId === 'string' ? clientRequestId.trim() : '';
    if (!reqId) throw new Error('sendThreadMessage requires a nonempty clientRequestId');
    const c = client ?? this._resolveClient(project, {allowWrites: true});
    const args = this._bindEnv(project, {
      threadId: tid,
      mode: 'queue',
      clientRequestId: reqId,
      message: msg
    });
    return await c.call('t3_thread_send', args);
  }

  async organizeThread(project, {threadId, action, snoozedUntil = null, client = null}) {
    const tid = typeof threadId === 'string' ? threadId.trim() : '';
    if (!tid) throw new Error('organizeThread requires a nonempty threadId');
    const allowedActions = new Set(['settle', 'snooze', 'unsnooze']);
    if (!allowedActions.has(action)) {
      throw new Error(`organizeThread rejected unsupported action: ${action}`);
    }
    const args = this._bindEnv(project, {
      threadId: tid,
      action
    });
    if (action === 'snooze') {
      const ts = typeof snoozedUntil === 'string' ? Date.parse(snoozedUntil) : NaN;
      if (!Number.isFinite(ts) || ts <= Date.now()) {
        throw new Error('organizeThread snooze requires a valid future ISO snoozedUntil timestamp');
      }
      args.snoozedUntil = new Date(ts).toISOString();
    }
    const c = client ?? this._resolveClient(project, {allowWrites: true});
    return await c.call('t3_thread_organize', args);
  }
}
