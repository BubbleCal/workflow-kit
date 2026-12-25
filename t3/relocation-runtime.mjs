import assert from 'node:assert/strict';
import { checkedRelocationFile, matchesNativeThreadLink, relocationProvenance } from './relocation-provenance.mjs';

const read = (root, ref) => checkedRelocationFile(root, ref.path, ref.sha256);
const roleID = value => typeof value === 'string' ? value : value?.thread_id;
const fullSha = /^[a-f0-9]{40}$/;
const prActions = new Set(['pr_ready', 'slack_pr', 'merge']);
const standingRoles = ['main', 'decision_report_inbox', 'maintenance', 'discovery'];
const allowedReviewModels = new Set(['gpt-6.2-astra', 'gpt-6.3-astra']);

function unwrapNative(proof) {
  assert.equal(proof?.source, 't3code.mcp.t3_thread_read', 'Native T3 thread read proof required');
  const envelope = proof.response ?? proof;
  assert(envelope && !envelope.isError, 'Native T3 thread read failed');
  return envelope.structuredContent ?? envelope;
}

function sourceReadback(root, ref, method, project, environment, freezeId, capturedAtCutoff) {
  const {value} = read(root, ref);
  assert.equal(value.source, method);
  assert.equal(value.project_id, project);
  assert.equal(value.environment_id, environment);
  assert(value.freeze_id === freezeId && capturedAtCutoff(value.observedAt),
    'Native source readback is not from the current freeze window');
  const response = value.response;
  assert(response && !response.isError, 'Failed native cutoff readback');
  return response.structuredContent ?? response;
}

function nativeThread(root, ref, project, environment) {
  const { value } = read(root, ref);
  const envelope = value.response ?? value;
  const thread = (envelope.structuredContent ?? envelope).thread;
  assert(['t3code.mcp.t3_thread_read','t3code.cli.thread.show'].includes(value.source));
  assert.equal(thread.projectId, project);
  assert.equal(thread.runtimeMode, 'full-access');
  assert(thread.threadId && !thread.archived, 'Active relocation bindings cannot target archived threads');
  assert(matchesNativeThreadLink(thread.link,environment,thread.threadId),
    'Native owner proof must identify the exact environment');
  return thread;
}

function assertMessageListRequest(request, threadId, afterPosition) {
  const fields = new Set(['threadId', 'view', 'limit', 'maxCharsPerItem', 'runLimit']);
  if (afterPosition !== undefined) fields.add('afterPosition');
  assert(request?.threadId === threadId && request.view === 'messages' &&
    Object.keys(request).every(key => fields.has(key)) && request.afterPosition === afterPosition,
  'Use a native message list request without targeted item IDs, text offsets or incompatible cursors');
}

function authorityTimeline(scope, threadId, projectId, environmentId, complete) {
  assert.equal(scope.source, 't3code.mcp.t3_thread_read');
  assert(Array.isArray(scope.pages) && scope.pages.length, 'Native authority pages are required');
  const messages = [];
  let cursor = -1;
  for (const [index, page] of scope.pages.entries()) {
    assertMessageListRequest(page.request, threadId, cursor);
    const result = page.response?.structuredContent ?? page.response;
    assert(!result?.isError && Array.isArray(result?.items));
    assert.equal(result.thread?.projectId, projectId);
    assert.equal(result.thread?.threadId, threadId);
    assert(matchesNativeThreadLink(result.thread.link, environmentId, threadId));
    let previous = cursor;
    for (const message of result.items) {
      assert(Number.isInteger(message.position) && message.position > previous, 'Native authority positions must be ordered and unique');
      previous = message.position;
      if (message.type === 'user_message') {
        if (complete) assert(message.textTruncated === false && typeof message.text === 'string',
          'Full text required for every authority message at cutoff');
        messages.push(message);
      }
    }
    const hasNext = index + 1 < scope.pages.length;
    if (complete || hasNext) assert.equal(result.hasMore, hasNext, 'Native authority pagination is incomplete');
    if (hasNext) {
      assert(previous > cursor && result.nextPosition === previous, 'Invalid next native authority cursor');
      cursor = result.nextPosition;
    }
  }
  return messages;
}

function verifyColdStartReview(root, reviewRef, { target, controlParents, expectedVerdict, minRequestedAt, errorMessage }) {
  assert(reviewRef?.path && reviewRef?.sha256 && reviewRef?.run_id, errorMessage);
  const reviewProof = read(root, reviewRef).value;
  const reviewNative = unwrapNative(reviewProof);
  assertMessageListRequest(reviewProof.request, reviewNative?.thread?.threadId, -1);
  assert.equal(reviewNative.hasMore, false, 'Independent review transcript must be complete');
  const runId = reviewRef.run_id;
  const run = reviewNative?.recentRuns?.[0];
  const final = (reviewNative.items ?? []).filter(item => item.runId === runId && item.type === 'assistant_message')
    .sort((a, b) => b.position - a.position)[0];
  assert(reviewNative?.thread?.projectId === target.project_id &&
    reviewNative.thread.relationshipToParent === 'subagent' &&
    controlParents.has(reviewNative.thread.parentThreadId) &&
    matchesNativeThreadLink(reviewNative.thread.link, target.environment_id, reviewNative.thread.threadId) &&
    reviewNative.thread.runCount === 1 &&
    Array.isArray(reviewNative.recentRuns) && reviewNative.recentRuns.length === 1 &&
    run?.runId === runId && run.ordinal === 1 && reviewNative.thread.latestRunId === runId &&
    run.status === 'completed' &&
    run.providerInstanceId === 'codex' && allowedReviewModels.has(run.model) && run.executedModel === run.model &&
    (!Number.isFinite(minRequestedAt) || Date.parse(run.requestedAt) >= minRequestedAt) &&
    Date.parse(run.completedAt) <= Date.now() &&
    Array.isArray(reviewNative.items) && reviewNative.items.length > 0 &&
    reviewNative.items.every(item => item.runId === runId) &&
    final?.createdBy === 'agent' && final.creationSource === 'provider' && final.status === 'completed' &&
    final.visibility === 'local' && final.textTruncated === false &&
    final.text?.trim() === expectedVerdict,
    errorMessage);
}

export function loadRelocation(root, target) {
  if (!target.relocation_contract) {
    assert(!target.relocation_cutoff && !target.relocation_role_successions && !target.migration_stage2 && !target.relocation_cutover_approval,
      'Incomplete relocation configuration: relocation_contract is required');
    return null;
  }
  assert(typeof target.processing === 'boolean', 'Relocated instance requires an explicit boolean processing state');
  const { value: contract } = read(root, target.relocation_contract);
  assert.equal(contract.schema_version, 1);
  let cutoverApproval = null;
  if (!contract.provenance?.approvalPhrase && target.relocation_cutover_approval) {
    const entry = target.relocation_cutover_approval;
    assert(entry?.record?.path && entry?.record?.sha256 && entry?.review?.path && entry?.review?.sha256 && entry?.review?.run_id,
      'Cutover phrase approval requires hashed record and independent review proof');
    const rec = read(root, entry.record).value;
    assert.equal(rec.schema_version, 1, 'Unsupported cutover phrase record schema');
    assert.equal(rec.project_id, target.project_id, 'Cutover phrase record belongs to another project');
    assert.equal(rec.environment_id, target.environment_id, 'Cutover phrase record belongs to another environment');
    assert.equal(rec.contract_sha256, target.relocation_contract.sha256, 'Cutover phrase record targets another contract');
    assert.equal(rec.approval_context_sha256, contract.provenance?.approvalContext?.sha256, 'Cutover phrase record targets another approval context');
    assert.equal(rec.cutover_message_id, contract.provenance?.cutoverMessageId, 'Cutover phrase record targets another cutover message');
    assert(typeof rec.approval_phrase === 'string' && rec.approval_phrase.trim().length > 0, 'Cutover phrase must be non-empty');
    cutoverApproval = { entry, phrase: rec.approval_phrase.trim() };
  }
  const history = relocationProvenance(root, target, contract.provenance, { approvedPhrase: cutoverApproval?.phrase });
  const source = history.config;
  const owners = new Map();
  const targets = new Set();
  const prs = new Map();
  const prEvidence = [];
  for (const entry of contract.bindings) {
    const from = nativeThread(root, entry.source, source.project_id, source.environment_id);
    const to = nativeThread(root, entry.target, target.project_id, target.environment_id);
    assert(!owners.has(from.threadId) && !targets.has(to.threadId), 'Relocation owner bindings must be one-to-one');
    assert.equal(to.runCount, 0, 'Destination proof must predate all destination work');
    assert.equal(to.itemCount, 0, 'Destination proof must establish an empty owner');
    assert(!to.activeRunId);
    owners.set(from.threadId, to.threadId);
    targets.add(to.threadId);
    for (const item of entry.pullRequests ?? []) {
      const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/.exec(item.prUrl);
      assert(match && item.taskId && fullSha.test(item.head), 'Exact task, canonical PR and full head required');
      const headProof = read(root, item.headProof).value;
      assert.equal(headProof.source, 'github.gh.api', 'Raw GitHub PR response required');
      assert.equal(headProof.apiPath, `repos/${match[1]}/pulls/${match[2]}`);
      assert.equal(headProof.response?.html_url, item.prUrl, 'GitHub proof identifies a different PR');
      assert.equal(headProof.response?.number, Number(match[2]));
      assert.equal(headProof.response?.head?.sha, item.head, 'GitHub proof identifies a different head');
      assert(from.pullRequests?.some(pr => pr.url === item.prUrl), 'Original owner did not own this PR');
      assert(to.pullRequests?.some(pr => pr.url === item.prUrl && !pr.watching),
        'Same PR must be attached to the idle destination owner with its watch disabled');
      const key = JSON.stringify([item.taskId, item.prUrl]);
      assert(!prs.has(key), 'Duplicate relocated PR binding');
      assert(Array.isArray(item.allowedActions) && new Set(item.allowedActions).size === item.allowedActions.length &&
        item.allowedActions.every(action => prActions.has(action)), 'A reviewed per-PR source action scope is required');
      const scope = read(root, item.scopeProof).value;
      const messages = authorityTimeline(scope, from.threadId, source.project_id, source.environment_id, item.allowedActions.length > 0);
      const scopeMessage = messages.find(message => message.messageId === item.scopeMessageId);
      assert(scopeMessage?.type === 'user_message' && scopeMessage.visibility === 'local' && scopeMessage.text?.trim() &&
        !scopeMessage.textTruncated && (!scopeMessage.sourceThreadId || scopeMessage.sourceThreadId === from.threadId),
      'Source scope must reference a complete original native task prompt');
      const clearlyReadOnly = /^(?:(?:只读|只做)[^。\n]{0,12}(?:审查|审阅|调查)|read.only[ -](?:review|assessment|investigation)\b)/i;
      if (clearlyReadOnly.test((from.title ?? '').trim()) || clearlyReadOnly.test(scopeMessage.text.trim())) {
        assert.equal(item.allowedActions.length, 0, 'A read-only original scope cannot acquire PR actions');
      }
      prEvidence.push({ item, headProof, scope });
      prs.set(key, { head: item.head, owner: to.threadId, sourceOwner: from.threadId,
        repository: match[1], number: Number(match[2]), allowedActions: new Set(item.allowedActions) });
    }
  }
  const activeRoles = new Map();
  for (const role of standingRoles) {
    const from = roleID(source.roles[role]);
    assert(from && owners.has(from), `Missing exact relocated ${role} binding`);
    activeRoles.set(role, owners.get(from));
  }
  if (cutoverApproval) {
    const controlParents = new Set([activeRoles.get('maintenance'), activeRoles.get('main')].filter(Boolean));
    verifyColdStartReview(root, cutoverApproval.entry.review, {
      target,
      controlParents,
      expectedVerdict: `APPROVE CUTOVER PHRASE ${cutoverApproval.entry.record.sha256}`,
      minRequestedAt: Date.parse(history.cutoverAnsweredAt),
      errorMessage: 'Cutover phrase requires cold-start single-run independent review approving the exact record SHA',
    });
  }

  const activated = Boolean(target.relocation_cutoff && target.migration_stage2?.activation_blocked === false);
  let sealedAt = null;
  if (target.processing === true || activated) {
    assert.equal(target.migration_stage2.activation_blocked, false, 'Target activation is blocked');
    const cutoff = read(root, target.relocation_cutoff).value;
    assert.equal(cutoff.source_project_id, source.project_id);
    assert.equal(cutoff.source_environment_id, source.environment_id);
    assert.equal(cutoff.target_project_id, target.project_id);
    assert.equal(cutoff.target_environment_id, target.environment_id);
    assert.equal(cutoff.contract_sha256, target.relocation_contract.sha256);
    const frozenAt = Date.parse(cutoff.cutoff_at);
    sealedAt = Date.parse(cutoff.sealed_at);
    assert(Number.isFinite(frozenAt) && sealedAt >= frozenAt && sealedAt <= Date.now(), 'A valid source freeze and seal interval is required');
    assert(typeof cutoff.freeze_id === 'string' && cutoff.freeze_id.trim(), 'An exact source freeze identifier is required');
    const capturedAtCutoff = at => Date.parse(at) >= frozenAt && Date.parse(at) <= sealedAt;
    for (const { item, headProof, scope } of prEvidence) {
      assert(capturedAtCutoff(headProof.observedAt), 'GitHub head was not observed inside the frozen cutoff interval');
      if (item.allowedActions.length) {
        assert(capturedAtCutoff(scope.observedAt),
          'Source action scope must include all original and later instructions through cutoff');
        assert(cutoff.scopeReview, 'Nonempty migrated PR scope requires independent review of the cutoff contract');
      }
    }
    assert(Array.isArray(contract.sourceScheduleIds) && contract.sourceScheduleIds.length > 0,
      'The contract must enumerate the source triggers to freeze');
    const nativeSchedules = sourceReadback(root, cutoff.schedules, 't3code.mcp.list_scheduled_tasks',
      source.project_id, source.environment_id, cutoff.freeze_id, capturedAtCutoff);
    const schedules = new Map(nativeSchedules.tasks.map(task => [task.scheduledTaskId, task]));
    for (const id of contract.sourceScheduleIds) {
      assert(schedules.get(id)?.enabled === false ||
        (schedules.get(id)?.schedule?.type === 'once' && schedules.get(id)?.nextRunAt === null),
      'Source trigger remains active or lacks native readback');
    }
    assert(!nativeSchedules.tasks.some(task => task.enabled && (task.schedule.type !== 'once' || task.nextRunAt)),
      'Source gained a live trigger after the staging inventory');
    // The authorized migration controller must stay live long enough to
    // capture these observations and perform the handover. It may not own a
    // relocated task, a watch, or any enabled source trigger.
    let controller;
    if (contract.controllerProof) {
      const proof = read(root, contract.controllerProof).value;
      const origin = proof.response?.structuredContent ?? proof.response;
      const thread = origin?.thread;
      const relay = origin?.items?.find(item => item.type === 'user_message' &&
        item.createdBy === 'agent' && item.creationSource === 'mcp' && item.visibility === 'local' &&
        item.senderThreadId === roleID(source.roles.main) && !item.textTruncated &&
        item.text?.startsWith('[INBOX_DECISION_REPLY') && item.text.includes(history.cutoverAnswer) &&
        item.text.includes(target.project_id) && item.text.includes(target.environment_id));
      assert.equal(proof.source, 't3code.mcp.t3_thread_read');
      assert(relay && thread?.projectId === source.project_id && !thread.parentThreadId &&
        matchesNativeThreadLink(thread.link,source.environment_id,thread.threadId) &&
        !owners.has(thread.threadId), 'A distinct source cutover controller requires the authorized hub relay');
      controller = thread.threadId;
    }
    if (prEvidence.some(({item})=>item.allowedActions.length)) {
      const proof = read(root, cutoff.scopeReview).value;
      const native = proof.response?.structuredContent ?? proof.response;
      assertMessageListRequest(proof.request,native?.thread?.threadId);
      const runId = cutoff.scopeReviewRunId;
      const run = native?.recentRuns?.[0];
      const final = native?.items?.filter(item => item.runId === runId && item.type === 'assistant_message')
        .sort((a,b) => b.position - a.position)[0];
      const latestScopeAt = Math.max(...prEvidence.filter(({item})=>item.allowedActions.length).map(({scope})=>Date.parse(scope.observedAt)));
      assert(controller && proof.source === 't3code.mcp.t3_thread_read' &&
        native?.thread?.projectId === source.project_id &&
        native.thread.parentThreadId === controller && native.thread.relationshipToParent === 'subagent' &&
        native.thread.latestRunId === runId && runId && run?.runId === runId && run.status === 'completed' &&
        run.providerInstanceId === 'codex' && run.model === 'gpt-6.2-astra' && run.executedModel === 'gpt-6.2-astra' &&
        matchesNativeThreadLink(native.thread.link,source.environment_id,native.thread.threadId) &&
        Date.parse(run.requestedAt) >= latestScopeAt && capturedAtCutoff(run.completedAt) &&
        capturedAtCutoff(proof.observedAt) && Date.parse(proof.observedAt) >= Date.parse(run.completedAt) &&
        final?.createdBy === 'agent' && final.creationSource === 'provider' && final.status === 'completed' &&
        final.visibility === 'local' && !final.textTruncated &&
        final.text?.trim() === `APPROVE MIGRATION PR SCOPE ${target.relocation_contract.sha256}`,
        'Exact independent native approval must be the designated review run final output');
    }
    const sourceOwners = sourceReadback(root, cutoff.owners, 't3code.mcp.relocation_owner_readbacks',
      source.project_id, source.environment_id, cutoff.freeze_id, capturedAtCutoff);
    const observations = new Map(sourceOwners.threads.map(thread => [thread.threadId, thread]));
    assert.equal(observations.size, sourceOwners.threads.length, 'Source owner readback is not unique');
    for (const observation of observations.values()) {
      assert.equal(observation.projectId, source.project_id, 'Readback contains a foreign source owner');
      assert((observation.threadId === controller ||
        !observation.activeRunId && !['preparing','queued','starting','running'].includes(observation.status)) &&
        (observation.pendingRequestCount ?? 0) === 0, 'Source owner must have an exact native safe checkpoint');
      assert(observation.threadId === controller || !observation.pendingBackgroundTasks?.some(task => task.kind !== 'monitor'),
        'Source owner still has active background work');
      assert(!(observation.pullRequests ?? []).some(pr => pr.watching), 'Source PR watch remains active');
    }
    for (const from of owners.keys()) {
      assert(observations.has(from), 'Source owner missing from native cutoff readback');
    }
    const sourceInventory = sourceReadback(root, cutoff.projectInventory, 't3code.mcp.t3_thread_list_complete',
      source.project_id, source.environment_id, cutoff.freeze_id, capturedAtCutoff);
    assert.equal(sourceInventory.threads.length, sourceInventory.total, 'Incomplete source project inventory');
    assert.equal(new Set(sourceInventory.threads.map(thread => thread.threadId)).size, sourceInventory.total,
      'Duplicate source thread in project inventory');
    const required = new Set(sourceInventory.requiredOwnerIds);
    assert.equal(required.size, sourceInventory.requiredOwnerIds.length, 'Duplicate required source owner');
    for (const thread of sourceInventory.threads) {
      assert.equal(thread.projectId, source.project_id);
      assert((thread.threadId === controller || !['preparing','queued','starting','running'].includes(thread.status)) &&
        !thread.pullRequests?.some(pr => pr.watching), 'Unfrozen source activity in project inventory');
      if (thread.threadId !== controller && (thread.status === 'waiting' || thread.pendingBackgroundTasks?.length)) {
        assert(observations.has(thread.threadId), 'Waiting source owner missing cutoff observation');
        required.add(thread.threadId);
      }
    }
    if (controller) assert(observations.has(controller), 'Cutover controller missing native observation');
    for (const task of nativeSchedules.tasks) {
      if (contract.sourceScheduleIds.includes(task.scheduledTaskId) && task.boundThreadId && task.boundThreadId !== controller) {
        required.add(task.boundThreadId);
      }
    }
    for (const id of required) {
      const row = observations.get(id);
      assert(row && (owners.has(id) || row.settled === true || row.archived === true),
        'Live source responsibility missing a destination owner or terminal disposition');
    }
  }

  const retiredRoles = new Set();
  if (target.relocation_role_successions !== undefined) {
    assert(Array.isArray(target.relocation_role_successions), 'Relocation role successions must be an array');
    if (target.relocation_role_successions.length > 0) {
      assert(activated && Number.isFinite(sealedAt), 'Post-cutover role succession requires an activated relocation');
      const activeRoleSince = new Map(standingRoles.map(role => [role, sealedAt]));
      const delegatedMainHandoffs = new Map();
      const excluded = new Set([
        ...(source.authority?.agent_authored_message_ids ?? []),
        ...(target.authority?.agent_authored_message_ids ?? []),
      ]);
      for (const entry of target.relocation_role_successions) {
        assert(entry?.record?.path && entry?.record?.sha256 && entry?.review?.path && entry?.review?.sha256 && entry?.review?.run_id,
          'Role succession requires hashed record and independent review proof');
        const record = read(root, entry.record).value;
        assert.equal(record.schema_version, 1, 'Unsupported role succession record schema');
        assert.equal(record.project_id, target.project_id, 'Role succession belongs to another project');
        assert.equal(record.environment_id, target.environment_id, 'Role succession belongs to another environment');
        assert(Array.isArray(record.roles) && record.roles.length > 0 &&
          new Set(record.roles).size === record.roles.length &&
          record.roles.every(role => standingRoles.includes(role)),
          'Role succession requires a non-empty unique set of standing roles');
        assert(typeof record.from_thread_id === 'string' && record.from_thread_id.trim() &&
          typeof record.to_thread_id === 'string' && record.to_thread_id.trim() &&
          record.from_thread_id !== record.to_thread_id,
          'Role succession requires distinct predecessor and successor threads');
        assert(!targets.has(record.to_thread_id), 'Role succession cannot reuse an existing or prior target thread');
        for (const role of record.roles) {
          assert.equal(activeRoles.get(role), record.from_thread_id, `Role succession predecessor mismatch for ${role}`);
        }
        assert(record.required_provider_instance_id === null ||
          (typeof record.required_provider_instance_id === 'string' && record.required_provider_instance_id.trim()),
          'Role succession required_provider_instance_id must be null or a non-empty string');

        const hasAuthority = record.authority_thread_id !== undefined || record.authority_proof !== undefined;
        let authorityThreadId = record.from_thread_id;

        const fromNative = unwrapNative(read(root, record.from_proof).value);
        const fromThread = fromNative?.thread;
        assert(fromThread?.threadId === record.from_thread_id && fromThread.projectId === target.project_id &&
          matchesNativeThreadLink(fromThread.link, target.environment_id, record.from_thread_id) &&
          !fromThread.activeRunId && (fromThread.settled === true || fromThread.archived === true),
          'Superseded role thread must be settled or archived without an active run');
        const fromCreatedAt = Date.parse(fromThread.createdAt);
        assert(Number.isFinite(fromCreatedAt), 'Superseded role thread must have a valid createdAt timestamp');

        let authNative = fromNative;
        let authThread = fromThread;
        if (hasAuthority) {
          assert(typeof record.authority_thread_id === 'string' && record.authority_thread_id.trim() &&
            record.authority_proof?.path && record.authority_proof?.sha256,
            'Delegated role succession requires paired authority_thread_id and hashed authority_proof');
          assert(record.roles.every(role => role !== 'main' && role !== 'decision_report_inbox'),
            'Unified Hub roles main and decision_report_inbox cannot use delegated authority');
          assert.equal(record.authority_thread_id, activeRoles.get('main'),
            'Delegated role succession authority_thread_id must match active main role');
          assert(record.authority_thread_id !== record.from_thread_id &&
            record.authority_thread_id !== record.to_thread_id,
            'Delegated role succession authority_thread_id must be distinct from predecessor and successor');
          authorityThreadId = record.authority_thread_id;
          authNative = unwrapNative(read(root, record.authority_proof).value);
          authThread = authNative?.thread;
          assert(authThread?.threadId === authorityThreadId && authThread.projectId === target.project_id &&
            matchesNativeThreadLink(authThread.link, target.environment_id, authorityThreadId),
            'Delegated role succession authority proof must identify the active main thread in the target project');
        }

        const authMsg = (authNative.items ?? []).find(item => item.messageId === record.authorization_message_id);
        assert(authMsg?.type === 'user_message' && authMsg.createdBy === 'user' &&
          ['web', 'mobile', 'server'].includes(authMsg.creationSource) && authMsg.visibility === 'local' &&
          authMsg.textTruncated === false && typeof authMsg.text === 'string' && authMsg.text.trim() &&
          authMsg.text === record.verbatim_text && (!authMsg.sourceThreadId || authMsg.sourceThreadId === authorityThreadId) &&
          !excluded.has(authMsg.messageId),
          'Role succession requires direct complete human authorization in the authorizing role thread');
        const authAt = Date.parse(authMsg.updatedAt);
        assert(Number.isFinite(authAt) && authAt >= sealedAt && authAt >= fromCreatedAt,
          'Role succession authorization must postdate cutoff and predecessor creation');
        for (const role of record.roles) {
          assert(authAt >= activeRoleSince.get(role),
            'Role succession authorization must postdate current role binding');
        }
        if (hasAuthority) {
          const authCreatedAt = Date.parse(authThread.createdAt);
          assert(Number.isFinite(authCreatedAt) && authAt >= authCreatedAt &&
            authAt >= activeRoleSince.get('main'),
            'Delegated role succession authorization must postdate active main creation and binding');
        }
        if (record.roles.includes('main')) {
          const lastDelegated = delegatedMainHandoffs.get(record.from_thread_id);
          if (lastDelegated !== undefined) {
            assert(authAt >= lastDelegated,
              'Delegated role succession handoff must finish before the authorizing Hub relinquishes main');
          }
        }
        const handoffMsg = (authNative.items ?? []).find(item => item.messageId === record.handoff_message_id);
        assert(handoffMsg?.type === 'assistant_message' && handoffMsg.createdBy === 'agent' &&
          handoffMsg.creationSource === 'provider' && handoffMsg.visibility === 'local' &&
          handoffMsg.status === 'completed' && handoffMsg.textTruncated === false &&
          Number.isInteger(handoffMsg.position) && handoffMsg.position > authMsg.position &&
          handoffMsg.runId && handoffMsg.runId === authMsg.runId &&
          typeof handoffMsg.text === 'string' && handoffMsg.text.includes(record.to_thread_id),
          'Role succession requires completed assistant handoff confirmation in the same run');
        const handoffAt = Date.parse(handoffMsg.updatedAt);
        assert(Number.isFinite(handoffAt) && handoffAt >= authAt, 'Invalid role succession handoff timestamp');

        if (hasAuthority) {
          if (authThread.settled === true) {
            assert(authThread.settledAt !== undefined && authThread.settledAt !== null,
              'Settled authorizing thread must include a valid settledAt timestamp');
          }
          if (authThread.settledAt !== undefined && authThread.settledAt !== null) {
            const authSettledAt = Date.parse(authThread.settledAt);
            assert(Number.isFinite(authSettledAt) && authSettledAt >= handoffAt,
              'Authorizing thread cannot settle before the delegated role succession handoff');
          }
        }
        if (fromThread.settledAt !== undefined && fromThread.settledAt !== null) {
          const fromSettledAt = Date.parse(fromThread.settledAt);
          assert(Number.isFinite(fromSettledAt) && fromSettledAt >= fromCreatedAt,
            'Superseded role thread settledAt must be valid and postdate creation');
          if (!hasAuthority) {
            assert(fromSettledAt >= handoffAt,
              'Superseded role thread cannot settle before completing self-succession handoff');
          }
        }

        const toNative = unwrapNative(read(root, record.to_proof).value);
        const toThread = toNative?.thread;
        assert(toThread?.threadId === record.to_thread_id && toThread.projectId === target.project_id &&
          toThread.runtimeMode === 'full-access' && !toThread.archived && toThread.settled !== true &&
          matchesNativeThreadLink(toThread.link, target.environment_id, record.to_thread_id),
          'Successor role thread must be an active unsettled full-access thread in the target project');
        if (record.required_provider_instance_id !== null) {
          assert.equal(toThread.providerInstanceId, record.required_provider_instance_id,
            'Successor role thread provider must match required_provider_instance_id');
        }
        const launchMsg = (toNative.items ?? []).find(item => item.position === 0);
        assert(launchMsg?.type === 'user_message' && launchMsg.createdBy === 'agent' &&
          launchMsg.creationSource === 'mcp' && launchMsg.visibility === 'local' &&
          launchMsg.senderThreadId === authorityThreadId && launchMsg.textTruncated === false,
          'Successor role thread must be natively launched by its predecessor or authorizing role thread');
        if (hasAuthority) {
          assert(typeof launchMsg.text === 'string' && launchMsg.text.includes(record.from_thread_id),
            'Delegated role succession genesis message must corroborate superseded predecessor thread');
        }
        const launchAt = Date.parse(launchMsg.updatedAt);
        assert(Number.isFinite(launchAt) && launchAt >= authAt && launchAt <= handoffAt,
          'Successor role thread launch must occur during the authorized handoff run');

        const controlParents = new Set([activeRoles.get('maintenance'), activeRoles.get('main')].filter(Boolean));
        verifyColdStartReview(root, entry.review, {
          target,
          controlParents,
          expectedVerdict: `APPROVE ROLE SUCCESSION ${entry.record.sha256}`,
          minRequestedAt: handoffAt,
          errorMessage: 'Role succession requires cold-start single-run independent review approving the exact record SHA',
        });

        if (hasAuthority) {
          delegatedMainHandoffs.set(authorityThreadId,
            Math.max(delegatedMainHandoffs.get(authorityThreadId) ?? -Infinity, handoffAt));
        }
        for (const role of record.roles) {
          activeRoles.set(role, record.to_thread_id);
          activeRoleSince.set(role, handoffAt);
        }
        targets.add(record.to_thread_id);
        retiredRoles.add(record.from_thread_id);
      }
    }
  }

  if (roleID(source.roles.main) === roleID(source.roles.decision_report_inbox)) {
    assert.equal(activeRoles.get('main'), activeRoles.get('decision_report_inbox'),
      'Unified Hub roles main and decision_report_inbox must remain bound to the same thread');
  }
  for (const role of standingRoles) {
    const expected = activeRoles.get(role);
    assert(!retiredRoles.has(expected), `Retired service role cannot remain bound to ${role}`);
    const to = roleID(target.roles[role]);
    assert(to && expected === to, `Missing exact relocated ${role} binding`);
  }

  const roleThreads = new Set([...activeRoles.values(), ...retiredRoles]);
  return {
    history,
    retiredRoles,
    roleThreads,
    ownerFor(input) {
      const pr = prs.get(JSON.stringify([input.task_id, input.pr_url]));
      assert(pr && fullSha.test(input.head_sha), 'No relocated owner for this exact task and PR');
      return pr;
    },
  };
}
