import {ingestPairs} from './card-qa.mjs';
import {ingestReports} from './material-reports.mjs';
import {createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const sha256 = v => createHash('sha256').update(String(v)).digest('hex');

export const SESSION_IDLE_TTL_MS = 8 * 60 * 60 * 1000; // 8h
export const SESSION_HARD_TTL_MS = 24 * 60 * 60 * 1000; // 24h
export const RATE_LIMIT_MAX_FAILS = 5;
export const RATE_LIMIT_LOCKOUT_MS = 15 * 60 * 1000; // 15m
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 1024;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function isValidPassword(password) {
  return typeof password === 'string' &&
    password.trim().length >= MIN_PASSWORD_LENGTH &&
    password.length <= MAX_PASSWORD_LENGTH;
}

export function hashPassword(password) {
  if (!isValidPassword(password)) {
    throw Error(`Password must be a string with at least ${MIN_PASSWORD_LENGTH} non-whitespace characters (max ${MAX_PASSWORD_LENGTH})`);
  }
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, {N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P}).toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived}`;
}

export function verifyPasswordHash(password, storedHash) {
  if (!isValidPassword(password)) return false;
  if (typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];
  const isPow2 = Number.isInteger(N) && N > 0 && (N & (N - 1)) === 0;
  if (!isPow2 || N < SCRYPT_N || N > 65536 || r !== SCRYPT_R || p !== SCRYPT_P || !/^[0-9a-f]{32}$/i.test(salt) || !/^[0-9a-f]{128}$/i.test(expectedHex)) {
    return false;
  }
  try {
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = scryptSync(password, salt, SCRYPT_KEYLEN, {N, r, p});
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export class CommandCenterStore {
  constructor(dbPath, {now = () => Date.now()} = {}) {
    mkdirSync(dirname(dbPath), {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(dbPath, {timeout: 5000});
    this.now = now;
    // Tracks projects whose policy has been freshly refreshed & verified in THIS process
    // so cached waiting data from a prior run is NEVER exposed before startup policy refresh completes!
    this.policyVerifiedProjects = new Set();
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        csrf_token TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS auth_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_rate_limits (
        ip TEXT PRIMARY KEY,
        failed_count INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER
      );

      CREATE TABLE IF NOT EXISTS project_snapshots (
        project_id TEXT PRIMARY KEY,
        inbox_json TEXT,
        web_state_json TEXT,
        dashboard_json TEXT,
        synced_at INTEGER,
        sync_error TEXT,
        web_state_synced INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS web_submissions (
        submission_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        hub_thread_id TEXT NOT NULL,
        signed_envelope_json TEXT NOT NULL,
        status TEXT NOT NULL,
        t3_receipt_json TEXT,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS submission_requests (
        request_id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        response_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_queued_submissions
        ON web_submissions(project_id) WHERE status = 'queued';

      CREATE TABLE IF NOT EXISTS web_submission_items (
        item_id TEXT PRIMARY KEY,
        submission_id TEXT NOT NULL REFERENCES web_submissions(submission_id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        owner_thread_id TEXT NOT NULL,
        presentation_digest TEXT NOT NULL,
        choice_num TEXT NOT NULL,
        choice_label TEXT NOT NULL,
        note TEXT,
        edited_draft TEXT,
        status TEXT NOT NULL,
        outcome_reason TEXT,
        owner_message_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_active_web_item
        ON web_submission_items(project_id, event_key)
        WHERE status IN ('reserved', 'sending', 'dispatched', 'unknown');

      CREATE TABLE IF NOT EXISTS chat_progress (
        request_id TEXT PRIMARY KEY,
        binding TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        start_position INTEGER NOT NULL,
        message_id TEXT,
        answer TEXT,
        answered_at INTEGER,
        read_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_active
        ON chat_progress(binding, thread_id) WHERE status IN ('pending', 'unknown');
      CREATE INDEX IF NOT EXISTS idx_chat_answers ON chat_progress(binding, thread_id, requested_at);

      CREATE TABLE IF NOT EXISTS material_report_evidence (
        scope TEXT NOT NULL,
        event_key TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        evidence TEXT NOT NULL,
        PRIMARY KEY(scope,event_key,source_hash)
      );

      CREATE TABLE IF NOT EXISTS material_reports (
        scope TEXT NOT NULL,
        event_key TEXT NOT NULL,
        id TEXT NOT NULL UNIQUE,
        revision TEXT NOT NULL,
        explicit INTEGER NOT NULL,
        source_json TEXT,
        received_at INTEGER NOT NULL,
        read_at INTEGER,
        history_only INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(scope,event_key)
      );

      CREATE TABLE IF NOT EXISTS hub_card_qa (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        source_json TEXT NOT NULL,
        read_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS hub_card_qa_scope ON hub_card_qa(scope);

      CREATE TABLE IF NOT EXISTS web_answer_cards (
        item_id TEXT PRIMARY KEY REFERENCES web_submission_items(item_id) ON DELETE CASCADE,
        answer_json TEXT NOT NULL,
        answered_at INTEGER NOT NULL,
        read_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS waiting_snapshots (
        project_id TEXT PRIMARY KEY,
        policy_hash TEXT,
        policy_error TEXT,
        generation INTEGER NOT NULL DEFAULT 0,
        continuation_cursor TEXT,
        payload_json TEXT,
        summary_json TEXT,
        synced_at INTEGER,
        sync_error TEXT
      );

      CREATE TABLE IF NOT EXISTS thread_read_cache (
        project_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        thread_updated_at TEXT NOT NULL,
        policy_hash TEXT NOT NULL,
        excerpt_json TEXT NOT NULL,
        cached_at INTEGER NOT NULL,
        last_attempt_at INTEGER NOT NULL,
        fail_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (project_id, thread_id)
      );

      CREATE TABLE IF NOT EXISTS waiting_actions (
        action_id TEXT PRIMARY KEY,
        client_action_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        action TEXT NOT NULL,
        client_request_id TEXT UNIQUE NOT NULL,
        note TEXT,
        snoozed_until TEXT,
        snooze_hours REAL,
        status TEXT NOT NULL,
        receipt_json TEXT,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(project_id, thread_id, client_action_id)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_active_waiting_action
        ON waiting_actions(project_id, thread_id)
        WHERE status IN ('reserved', 'sending', 'unknown');
    `);
    const snapCols = new Set(this.db.prepare('PRAGMA table_info(project_snapshots)').all().map(c => c.name));
    if (!snapCols.has('policy_json')) {
      this.db.exec('ALTER TABLE project_snapshots ADD COLUMN policy_json TEXT');
    }
    if (!snapCols.has('issued_sync_seq')) {
      this.db.exec('ALTER TABLE project_snapshots ADD COLUMN issued_sync_seq INTEGER NOT NULL DEFAULT 0');
    }
    if (!snapCols.has('applied_sync_seq')) {
      this.db.exec('ALTER TABLE project_snapshots ADD COLUMN applied_sync_seq INTEGER NOT NULL DEFAULT 0');
    }
    if (!this.db.prepare('PRAGMA table_info(web_submissions)').all().some(c => c.name === 'queue_binding')) {
      this.db.exec('ALTER TABLE web_submissions ADD COLUMN queue_binding TEXT');
    }
    const reportCols = new Set(this.db.prepare('PRAGMA table_info(material_reports)').all().map(c => c.name));
    if (!reportCols.has('history_only')) {
      this.db.exec('ALTER TABLE material_reports ADD COLUMN history_only INTEGER NOT NULL DEFAULT 0');
    }
    const waitActCols = new Set(this.db.prepare('PRAGMA table_info(waiting_actions)').all().map(c => c.name));
    if (!waitActCols.has('review_binding')) this.db.exec('ALTER TABLE waiting_actions ADD COLUMN review_binding TEXT');
    if (!waitActCols.has('review_outcome')) this.db.exec('ALTER TABLE waiting_actions ADD COLUMN review_outcome TEXT');
    if (!waitActCols.has('snooze_hours')) {
      this.db.exec('ALTER TABLE waiting_actions ADD COLUMN snooze_hours REAL');
    }
  }

  close() {
    this.db.close();
  }

  // --- Startup Crash Recovery ---

  recoverOnStartup() {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rolledBack = this.db.prepare(
        `UPDATE web_submission_items SET status = 'failed_before_send', outcome_reason = 'server_restarted_before_send', updated_at = ?
          WHERE status = 'reserved' AND submission_id NOT IN (SELECT submission_id FROM web_submissions WHERE status = 'queued')`
      ).run(t).changes;
      this.db.prepare(
        "UPDATE web_submissions SET status = 'failed_before_send', error_code = 'server_restarted_before_send', updated_at = ? WHERE status = 'reserved'"
      ).run(t);

      const unknownCount = this.db.prepare(
        "UPDATE web_submission_items SET status = 'unknown', outcome_reason = 'server_restarted_during_send', updated_at = ? WHERE status = 'sending'"
      ).run(t).changes;
      this.db.prepare(
        "UPDATE web_submissions SET status = 'unknown', error_code = 'server_restarted_during_send', updated_at = ? WHERE status = 'sending'"
      ).run(t);

      const waitingRolledBack = this.db.prepare(
        "UPDATE waiting_actions SET status = 'failed_before_send', error_code = 'server_restarted_before_send', updated_at = ? WHERE status = 'reserved'"
      ).run(t).changes;
      const waitingUnknown = this.db.prepare(
        "UPDATE waiting_actions SET status = 'unknown', error_code = 'server_restarted_during_send', updated_at = ? WHERE status = 'sending'"
      ).run(t).changes;

      this.db.exec('COMMIT');
      return {
        rolled_back_reserved: rolledBack,
        recovered_unknown: unknownCount,
        waiting_rolled_back: waitingRolledBack,
        waiting_recovered_unknown: waitingUnknown
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Fixed Password Auth, Rate Limiting & Sessions ---

  hasPassword() {
    const row = this.db.prepare("SELECT value FROM auth_settings WHERE key = 'password_hash'").get();
    return Boolean(row && typeof row.value === 'string' && row.value.startsWith('scrypt$'));
  }

  setPassword(password, {revokeSessions = null} = {}) {
    const hash = hashPassword(password);
    const t = this.now();
    const hadPrevious = this.hasPassword();
    const shouldRevoke = revokeSessions === null ? hadPrevious : Boolean(revokeSessions);
    let revokedCount = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        "INSERT INTO auth_settings (key, value, updated_at) VALUES ('password_hash', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      ).run(hash, t);
      if (shouldRevoke) {
        revokedCount = this.db.prepare('UPDATE sessions SET revoked = 1 WHERE revoked = 0').run().changes;
      }
      // Clear any stale failed-login lockouts after an intentional admin password reset.
      this.db.prepare('DELETE FROM auth_rate_limits').run();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return {ok: true, password_configured: true, rotated: hadPrevious, revoked_sessions: revokedCount};
  }

  checkRateLimit(ip) {
    const t = this.now();
    const row = this.db.prepare('SELECT failed_count, locked_until FROM auth_rate_limits WHERE ip = ?').get(ip);
    if (!row) return {allowed: true, locked_until: null};
    if (row.locked_until && row.locked_until > t) {
      return {allowed: false, locked_until: row.locked_until};
    }
    return {allowed: true, locked_until: null};
  }

  recordAuthFailure(ip) {
    const t = this.now();
    const row = this.db.prepare('SELECT failed_count, locked_until FROM auth_rate_limits WHERE ip = ?').get(ip);
    // Reset counter once a prior lockout has expired so the next failure starts a fresh window.
    const prev = row && !row.locked_until ? row.failed_count : 0;
    const next = prev + 1;
    const lockedUntil = next >= RATE_LIMIT_MAX_FAILS ? t + RATE_LIMIT_LOCKOUT_MS : null;
    this.db.prepare(
      'INSERT INTO auth_rate_limits (ip, failed_count, locked_until) VALUES (?, ?, ?) ON CONFLICT(ip) DO UPDATE SET failed_count = excluded.failed_count, locked_until = excluded.locked_until'
    ).run(ip, next, lockedUntil);
    return {failed_count: next, locked_until: lockedUntil};
  }

  clearAuthFailures(ip) {
    this.db.prepare('DELETE FROM auth_rate_limits WHERE ip = ?').run(ip);
  }

  authenticatePassword(password, ip) {
    const rl = this.checkRateLimit(ip);
    if (!rl.allowed) return {ok: false, reason: 'rate_limited', locked_until: rl.locked_until};
    const row = this.db.prepare("SELECT value FROM auth_settings WHERE key = 'password_hash'").get();
    if (!row || typeof row.value !== 'string') {
      return {ok: false, reason: 'password_not_configured'};
    }
    if (!isValidPassword(password) || !verifyPasswordHash(password, row.value)) {
      this.recordAuthFailure(ip);
      return {ok: false, reason: 'invalid_password'};
    }
    this.clearAuthFailures(ip);
    const session = this.createSession();
    return {ok: true, session};
  }

  createSession() {
    const t = this.now();
    const token = randomBytes(32).toString('base64url');
    const csrf_token = randomBytes(24).toString('base64url');
    const expires_at = t + SESSION_HARD_TTL_MS;
    this.db.prepare(
      'INSERT INTO sessions (token_hash, csrf_token, created_at, last_seen_at, expires_at, revoked) VALUES (?, ?, ?, ?, ?, 0)'
    ).run(sha256(token), csrf_token, t, t, expires_at);
    return {token, csrf_token, expires_at};
  }

  validateSession(token) {
    if (!token || typeof token !== 'string') return null;
    const t = this.now();
    const hash = sha256(token);
    const row = this.db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hash);
    if (!row || row.revoked) return null;
    if (t > row.expires_at || t - row.last_seen_at > SESSION_IDLE_TTL_MS) {
      this.db.prepare('UPDATE sessions SET revoked = 1 WHERE token_hash = ?').run(hash);
      return null;
    }
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(t, hash);
    return {csrf_token: row.csrf_token, created_at: row.created_at, expires_at: row.expires_at};
  }

  revokeSession(token) {
    if (!token) return;
    this.db.prepare('UPDATE sessions SET revoked = 1 WHERE token_hash = ?').run(sha256(token));
  }

  revokeAllSessions() {
    const res = this.db.prepare('UPDATE sessions SET revoked = 1 WHERE revoked = 0').run();
    return {revoked: res.changes};
  }

  // --- Project Snapshots ---

  beginProjectSync(projectId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT issued_sync_seq, applied_sync_seq FROM project_snapshots WHERE project_id = ?').get(projectId);
      const nextSeq = Math.max(row?.issued_sync_seq ?? 0, row?.applied_sync_seq ?? 0) + 1;
      if (!row) {
        this.db.prepare(`
          INSERT INTO project_snapshots (project_id, inbox_json, web_state_json, dashboard_json, policy_json, synced_at, sync_error, web_state_synced, issued_sync_seq, applied_sync_seq)
          VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, 0, ?, 0)
        `).run(projectId, nextSeq);
      } else {
        this.db.prepare('UPDATE project_snapshots SET issued_sync_seq = ? WHERE project_id = ?').run(nextSeq, projectId);
      }
      this.db.exec('COMMIT');
      return nextSeq;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  saveProjectSnapshot(projectId, {inbox, webState, dashboard, policy, cardQA, qaError, syncError = null, webStateSynced = false, syncSeq = null}) {
    const t = this.now();
    let shouldReconcile = false;
    let appliedSeq = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prev = this.db.prepare('SELECT * FROM project_snapshots WHERE project_id = ?').get(projectId);
      const curIssued = prev?.issued_sync_seq ?? 0;
      const curApplied = prev?.applied_sync_seq ?? 0;
      if (syncSeq !== null && syncSeq !== undefined && syncSeq < curApplied) {
        this.db.exec('ROLLBACK');
        return {saved: false, superseded: true, applied_sync_seq: curApplied};
      }
      appliedSeq = (syncSeq !== null && syncSeq !== undefined)
        ? Math.max(curApplied, syncSeq)
        : Math.max(curIssued, curApplied) + 1;
      const nextIssued = Math.max(curIssued, appliedSeq);

      // Preserve last-known-good JSON when a transient sync error occurs.
      let decisionInbox = inbox;
      if (inbox && (inbox.web_reports !== undefined || inbox.recent_completions?.length)) {
        const error = !syncError && ingestReports(this.db,projectId,policy,inbox);
        const {web_reports, recent_completions, ...rest} = inbox;
        if (error) rest.report_error = error;
        decisionInbox = rest;
      }
      if (!syncError && inbox) {
        const error = qaError || (cardQA && ingestPairs(this.db,projectId,policy,cardQA));
        if (error) decisionInbox = {...decisionInbox,qa_error:error};
      }
      const nextInbox = decisionInbox !== undefined ? (decisionInbox ? JSON.stringify(decisionInbox) : null) : (prev?.inbox_json ?? null);
      const nextWebState = webState !== undefined ? (webState ? JSON.stringify(webState) : null) : (prev?.web_state_json ?? null);
      const nextDashboard = dashboard !== undefined ? (dashboard ? JSON.stringify(dashboard) : null) : (prev?.dashboard_json ?? null);
      const nextPolicy = policy !== undefined ? (policy ? JSON.stringify(policy) : null) : (prev?.policy_json ?? null);
      const nextSyncedAt = syncError ? (prev?.synced_at ?? null) : t;
      const nextWebStateSynced = syncError ? (prev?.web_state_synced ?? 0) : (webStateSynced ? 1 : 0);

      this.db.prepare(`
        INSERT INTO project_snapshots (project_id, inbox_json, web_state_json, dashboard_json, policy_json, synced_at, sync_error, web_state_synced, issued_sync_seq, applied_sync_seq)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          inbox_json = excluded.inbox_json,
          web_state_json = excluded.web_state_json,
          dashboard_json = excluded.dashboard_json,
          policy_json = excluded.policy_json,
          synced_at = excluded.synced_at,
          sync_error = excluded.sync_error,
          web_state_synced = excluded.web_state_synced,
          issued_sync_seq = excluded.issued_sync_seq,
          applied_sync_seq = excluded.applied_sync_seq
      `).run(projectId, nextInbox, nextWebState, nextDashboard, nextPolicy, nextSyncedAt, syncError, nextWebStateSynced, nextIssued, appliedSeq);
      this.db.exec('COMMIT');
      if (policy !== undefined) {
        if (policy && !policy.policy_error) this.policyVerifiedProjects.add(projectId);
        else this.policyVerifiedProjects.delete(projectId);
      }
      shouldReconcile = Boolean(!syncError && inbox);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    if (shouldReconcile) {
      this.reconcileProject(projectId, inbox, webState, {webStateSynced});
    }
    return {saved: true, superseded: false, applied_sync_seq: appliedSeq};
  }

  isPolicyVerifiedInProcess(projectId) {
    return this.policyVerifiedProjects.has(projectId);
  }

  getProjectSnapshot(projectId) {
    const row = this.db.prepare('SELECT * FROM project_snapshots WHERE project_id = ?').get(projectId);
    if (!row) return null;
    return {
      ...row,
      inbox: row.inbox_json ? JSON.parse(row.inbox_json) : null,
      web_state: row.web_state_json ? JSON.parse(row.web_state_json) : null,
      dashboard: row.dashboard_json ? JSON.parse(row.dashboard_json) : null,
      policy: row.policy_json ? JSON.parse(row.policy_json) : null
    };
  }

  getProjectPolicy(projectId) {
    const row = this.db.prepare('SELECT policy_json FROM project_snapshots WHERE project_id = ?').get(projectId);
    if (!row || !row.policy_json) return null;
    try { return JSON.parse(row.policy_json); } catch { return null; }
  }

  getProjectOverviewRow(projectId) {
    const row = this.db.prepare(
      `SELECT project_id, inbox_json, synced_at, sync_error, (dashboard_json IS NOT NULL) AS has_dashboard,
        json_extract(web_state_json, '$.rechecks') AS rechecks FROM project_snapshots WHERE project_id = ?`
    ).get(projectId);
    if (!row) return null;
    return {
      project_id: row.project_id,
      inbox: row.inbox_json ? JSON.parse(row.inbox_json) : null,
      synced_at: row.synced_at,
      sync_error: row.sync_error,
      rechecks: row.rechecks ? JSON.parse(row.rechecks) : {},
      has_dashboard: Boolean(row.has_dashboard)
    };
  }

  getProjectDashboard(projectId) {
    const row = this.db.prepare(
      'SELECT dashboard_json, synced_at, sync_error FROM project_snapshots WHERE project_id = ?'
    ).get(projectId);
    if (!row) return null;
    return {
      synced_at: row.synced_at,
      sync_error: row.sync_error,
      dashboard: row.dashboard_json ? JSON.parse(row.dashboard_json) : null
    };
  }

  // --- Atomic Submission Reservation & Lifecycle ---

  reserveSubmission({submissionId, projectId, hubThreadId, signedEnvelope, items, queueBinding = null}) {
    const t = this.now();
    this.db.exec('SAVEPOINT reserve_batch');
    try {
      this.db.prepare(`
        INSERT INTO web_submissions (submission_id, project_id, hub_thread_id, signed_envelope_json, status, created_at, updated_at, queue_binding)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(submissionId, projectId, hubThreadId, JSON.stringify(signedEnvelope), queueBinding ? 'queued' : 'reserved', t, t, queueBinding);

      const insItem = this.db.prepare(`
        INSERT INTO web_submission_items
          (item_id, submission_id, project_id, event_key, owner_thread_id, presentation_digest, choice_num, choice_label, note, edited_draft, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
      `);
      for (const it of items) {
        insItem.run(
          it.item_id, submissionId, projectId, it.event_key, it.owner_thread_id,
          it.presentation_digest, it.choice_num, it.choice_label,
          it.note ?? null, it.edited_draft ?? null, t, t
        );
      }
      this.db.exec('RELEASE reserve_batch');
      return {ok: true, submission_id: submissionId};
    } catch (err) {
      this.db.exec('ROLLBACK TO reserve_batch; RELEASE reserve_batch');
      if (String(err?.message ?? '').includes('UNIQUE constraint failed')) {
        return {ok: false, conflict: true, reason: 'already_in_flight'};
      }
      throw err;
    }
  }

  submissionRequest(id, fingerprint) {
    const row = this.db.prepare('SELECT * FROM submission_requests WHERE request_id = ?').get(id);
    if (!row) return null;
    if (row.fingerprint !== fingerprint) return {ok: false, error: 'request_id_payload_mismatch', results: []};
    return {...JSON.parse(row.response_json), replayed: true};
  }

  // Save every accepted project and the exact result of this click in one
  // transaction. Per-project savepoints let unrelated projects still proceed.
  enqueueSubmissions(id, fingerprint, batches) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.submissionRequest(id, fingerprint);
      if (prior) {
        this.db.exec('COMMIT');
        return prior;
      }
      const results = batches.map(batch => {
        const r = this.reserveSubmission(batch);
        return r.ok
          ? {project_id: batch.projectId, submission_id: r.submission_id, status: 'queued', item_count: batch.items.length}
          : {project_id: batch.projectId, status: 'conflict', reason: r.reason};
      });
      const response = {ok: results.some(r => r.status === 'queued'), results};
      this.db.prepare('INSERT INTO submission_requests VALUES (?, ?, ?)').run(id, fingerprint, JSON.stringify(response));
      this.db.exec('COMMIT');
      return response;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  queuedProjects() {
    return this.db.prepare("SELECT DISTINCT project_id FROM web_submissions WHERE status='queued'").all();
  }

  nextSubmission(id) {
    return this.db.prepare("SELECT * FROM web_submissions WHERE project_id=? AND status='queued' ORDER BY rowid LIMIT 1").get(id);
  }

  markSubmissionSending(submissionId) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare("UPDATE web_submissions SET status = 'sending', updated_at = ? WHERE submission_id = ? AND status IN ('queued','reserved')").run(t, submissionId).changes;
      if (!changed) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare("UPDATE web_submission_items SET status = 'sending', updated_at = ? WHERE submission_id = ? AND status = 'reserved'").run(t, submissionId);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markSubmissionDispatched(submissionId, receipt) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE web_submissions SET status = 'dispatched', t3_receipt_json = ?, updated_at = ? WHERE submission_id = ?")
        .run(JSON.stringify(receipt ?? null), t, submissionId);
      this.db.prepare("UPDATE web_submission_items SET status = 'dispatched', updated_at = ? WHERE submission_id = ? AND status = 'sending'")
        .run(t, submissionId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markSubmissionFailedBeforeSend(submissionId, errorCode) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE web_submissions SET status = 'failed_before_send', error_code = ?, updated_at = ? WHERE submission_id = ?")
        .run(errorCode, t, submissionId);
      this.db.prepare("UPDATE web_submission_items SET status = 'failed_before_send', outcome_reason = ?, updated_at = ? WHERE submission_id = ? AND status IN ('reserved', 'sending')")
        .run(errorCode, t, submissionId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markSubmissionUnknown(submissionId, errorCode) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE web_submissions SET status = 'unknown', error_code = ?, updated_at = ? WHERE submission_id = ?")
        .run(errorCode, t, submissionId);
      this.db.prepare("UPDATE web_submission_items SET status = 'unknown', outcome_reason = ?, updated_at = ? WHERE submission_id = ? AND status = 'sending'")
        .run(errorCode, t, submissionId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  acknowledgeUnknownItem(itemId, resolutionNote = 'manually_reconciled_by_user') {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare("SELECT submission_id FROM web_submission_items WHERE item_id = ? AND status = 'unknown'").get(itemId);
      if (!row) {
        this.db.exec('ROLLBACK');
        return {ok: false};
      }
      this.db.prepare(
        "UPDATE web_submission_items SET status = 'reconciled_manual', outcome_reason = ?, updated_at = ? WHERE item_id = ? AND status = 'unknown'"
      ).run(resolutionNote, t, itemId);
      this._rollupSubmissionStatus(row.submission_id, t);
      this.db.exec('COMMIT');
      return {ok: true};
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  _rollupSubmissionStatus(subId, t) {
    const items = this.db.prepare('SELECT status FROM web_submission_items WHERE submission_id = ?').all(subId);
    const statuses = new Set(items.map(i => i.status));
    let nextSubStatus = 'dispatched';
    if (statuses.has('unknown')) {
      nextSubStatus = 'unknown';
    } else if ([...statuses].every(s => ['settled', 'conflict', 'resolved_externally', 'reconciled_manual'].includes(s))) {
      if (statuses.has('conflict')) {
        nextSubStatus = 'partial_or_conflict';
      } else if (statuses.size === 1 && statuses.has('settled')) {
        nextSubStatus = 'settled';
      } else if (statuses.has('resolved_externally')) {
        nextSubStatus = 'resolved_externally';
      } else {
        nextSubStatus = 'reconciled_manual';
      }
    }
    this.db.prepare('UPDATE web_submissions SET status = ?, updated_at = ? WHERE submission_id = ?').run(nextSubStatus, t, subId);
  }

  // --- Strict Receipt-Based Reconciliation ---

  reconcileProject(projectId, inbox, webState, {webStateSynced = false} = {}) {
    const t = this.now();
    const openKeys = new Set();
    for (const q of ['open_decisions', 'pending_completions']) {
      for (const it of Array.isArray(inbox?.[q]) ? inbox[q] : []) {
        if (it && typeof it.event_key === 'string') openKeys.add(it.event_key);
      }
    }

    const receipts = webState && typeof webState.receipts === 'object' && webState.receipts ? webState.receipts : {};
    const claims = webState && typeof webState.claims === 'object' && webState.claims ? webState.claims : {};

    // Include `resolved_externally` so a late authoritative Hub receipt (e.g. `conflict` or `forwarded`)
    // always overrides a tentative disappearance classification!
    // A late concern can also answer a manually released numeric choice without a note.
    // Only authoritative answer cards can supersede manual resolution below.
    const activeItems = this.db.prepare(
      "SELECT * FROM web_submission_items WHERE project_id = ? AND status IN ('dispatched', 'unknown', 'resolved_externally', 'reconciled_manual')"
    ).all(projectId);

    const updItem = this.db.prepare(
      'UPDATE web_submission_items SET status = ?, outcome_reason = ?, owner_message_id = ?, updated_at = ? WHERE item_id = ?'
    );

    const saveAnswer = this.db.prepare(`
      INSERT OR IGNORE INTO web_answer_cards(item_id, answer_json, answered_at) VALUES (?, ?, ?)
    `);
    const touchedSubmissions = new Set();
    for (const row of activeItems) {
      const rk = `${row.submission_id}:${row.item_id}`;
      const rec = receipts[rk] ?? webState?.acked_items?.[rk];
      if (row.status === 'reconciled_manual' && !rec?.answer_card) continue;
      if (rec) {
        if (rec.answer_card) {
          // Persist first, so a crash before rollup can only repeat an
          // idempotent insert. A reply must belong to this exact submission.
          const check = rec.reason === 'decision_recheck';
          if (check !== (rec.answer_card.kind === 'decision_recheck')) continue;
          if (check && (row.choice_num === 'question' || rec.owner_thread_id !== row.owner_thread_id ||
              rec.answer_card.about_choice?.num !== row.choice_num ||
              !['evidence','impact','recommendation','question'].every(k => typeof rec.answer_card[k] === 'string' && rec.answer_card[k].trim()))) continue;
          if (rec.outcome !== 'nonterminal' || (!check && !row.note) ||
              rec.submission_id !== row.submission_id || rec.item_id !== row.item_id ||
              rec.event_key !== row.event_key || rec.presentation_digest !== row.presentation_digest ||
              typeof rec.answer_card.tldr !== 'string' || !rec.answer_card.tldr.trim()) continue;
          saveAnswer.run(row.item_id, JSON.stringify(rec.answer_card), Date.parse(rec.recorded_at) || t);
        } else if (row.choice_num === 'question' && rec.outcome !== 'conflict') {
          continue;
        }
        if (rec.outcome === 'forwarded' || rec.outcome === 'settled' || rec.outcome === 'nonterminal') {
          updItem.run('settled', rec.reason ?? rec.outcome, rec.owner_message_id ?? null, t, row.item_id);
          touchedSubmissions.add(row.submission_id);
        } else if (rec.outcome === 'conflict') {
          updItem.run('conflict', rec.reason ?? 'hub_conflict', null, t, row.item_id);
          touchedSubmissions.add(row.submission_id);
        }
        continue;
      }

      if (row.status === 'resolved_externally') continue;

      // Never falsely mark settled or resolved_externally unless web-submission-state.json was freshly synced
      // and shows zero active claim & zero receipt while the event left open queues!
      const activeClaim = claims[row.event_key];
      const hasClaimForUs = activeClaim && activeClaim.submission_id === row.submission_id && activeClaim.item_id === row.item_id;
      if (webStateSynced && !hasClaimForUs && !openKeys.has(row.event_key)) {
        updItem.run('resolved_externally', 'resolved_outside_web_submission', null, t, row.item_id);
        touchedSubmissions.add(row.submission_id);
      }
    }

    // Roll up submission-level status.
    for (const subId of touchedSubmissions) {
      this._rollupSubmissionStatus(subId, t);
    }
  }

  getActiveItemsMap(projectId) {
    // A conflict belongs to one attempt. A later answer may leave the
    // decision open, and a late receipt can change an older updated_at.
    // Insertion order distinguishes attempts even within one millisecond.
    const rows = this.db.prepare(`
      SELECT * FROM web_submission_items
      WHERE project_id = ? AND (
        status IN ('reserved','sending','dispatched','unknown') OR
        (status IN ('conflict','failed_before_send') AND rowid IN (
          SELECT MAX(rowid) FROM web_submission_items WHERE project_id = ? GROUP BY event_key
        ))
      )
    `).all(projectId, projectId);
    const map = new Map();
    for (const row of rows) {
      // The unique active reservation always takes precedence.
      if (!['conflict','failed_before_send'].includes(row.status) || !map.has(row.event_key)) map.set(row.event_key, row);
    }
    return map;
  }

  // Piggyback storage acknowledgments on the next ordinary submission.
  // Only acknowledge payloads already committed, never a pending first sync.
  deliveredAnswerKeys(projectId) {
    const state = this.getProjectSnapshot(projectId)?.web_state;
    const saved = this.db.prepare(`
      SELECT 1 FROM web_answer_cards a JOIN web_submission_items i ON i.item_id = a.item_id
      WHERE i.project_id = ? AND i.submission_id = ? AND i.item_id = ? AND i.status = 'settled'
        AND i.presentation_digest = ? AND i.event_key = ? AND a.answer_json = ?
    `);
    const keys = [];
    for (const bucket of [state?.receipts, state?.acked_items]) {
      for (const [key, r] of Object.entries(bucket ?? {})) {
        if (r?.answer_card && r.outcome === 'nonterminal' && key === r.submission_id + ':' + r.item_id &&
            saved.get(projectId, r.submission_id, r.item_id, r.presentation_digest, r.event_key, JSON.stringify(r.answer_card))) {
          keys.push(key);
          if (keys.length >= 128) return keys;
        }
      }
    }
    return keys;
  }

  listAnswers(projectId, {includeRead = false, relatedTo = []} = {}) {
    const versions = relatedTo.filter(c => c.project_id === projectId && c.presentation_digest)
      .map(c => [c.event_key, c.presentation_digest]);
    return this.db.prepare(`
      SELECT a.item_id, a.answer_json, a.answered_at, a.read_at, i.submission_id, i.owner_thread_id,
             (SELECT json_extract(j.value, '$.previous_answer.item_id')
              FROM web_submissions s, json_each(s.signed_envelope_json,'$.payload.items') j
              WHERE s.submission_id=i.submission_id AND json_extract(j.value,'$.item_id')=i.item_id
              LIMIT 1) AS parent_answer_id,
             CASE WHEN i.outcome_reason='decision_recheck' THEN i.edited_draft END AS prior_draft,
             i.project_id, i.event_key, i.presentation_digest, i.note AS question
      FROM web_answer_cards a JOIN web_submission_items i ON a.item_id = i.item_id
      WHERE i.project_id = ? AND (? OR a.read_at IS NULL OR
        (i.event_key, i.presentation_digest) IN (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
        ))
      ORDER BY a.answered_at DESC, a.item_id
    `).all(projectId, includeRead ? 1 : 0, JSON.stringify(versions)).map(({answer_json, ...row}) => ({
      ...row, answer: JSON.parse(answer_json)
    }));
  }

  markAnswerRead(itemId) {
    const result = this.db.prepare(
      'UPDATE web_answer_cards SET read_at = COALESCE(read_at, ?) WHERE item_id = ?'
    ).run(this.now(), itemId);
    return result.changes > 0;
  }

  listSubmissions({limit = 50} = {}) {
    const subs = this.db.prepare('SELECT * FROM web_submissions ORDER BY created_at DESC LIMIT ?').all(limit);
    const getItems = this.db.prepare('SELECT * FROM web_submission_items WHERE submission_id = ? ORDER BY created_at ASC');
    return subs.map(s => ({
      submission_id: s.submission_id,
      project_id: s.project_id,
      hub_thread_id: s.hub_thread_id,
      status: s.status,
      error_code: s.error_code,
      created_at: s.created_at,
      updated_at: s.updated_at,
      items: getItems.all(s.submission_id)
    }));
  }

  chatRequests(binding) {
    return this.db.prepare('SELECT * FROM chat_progress WHERE binding = ? ORDER BY requested_at DESC, rowid DESC').all(binding);
  }

  reserveChatRequest({id, binding, thread, position}) {
    return this.db.prepare(`
      INSERT OR IGNORE INTO chat_progress(request_id, binding, thread_id, status, requested_at, start_position)
      VALUES (?, ?, ?, 'unknown', ?, ?)
    `).run(id, binding, thread, this.now(), position).changes > 0;
  }

  confirmChatSend(id, messageId) {
    this.db.prepare("UPDATE chat_progress SET status = 'pending', message_id = ? WHERE request_id = ? AND status = 'unknown'")
      .run(messageId, id);
  }

  finishChatRequest(id, answer) {
    this.db.prepare(`
      UPDATE chat_progress SET status = ?, answer = ?, answered_at = ?
      WHERE request_id = ? AND status IN ('pending','unknown')
    `).run(answer ? 'answered' : 'failed', answer, this.now(), id);
  }

  readChatAnswer(id) {
    return this.db.prepare(`
      UPDATE chat_progress SET read_at = COALESCE(read_at, ?) WHERE request_id = ? AND status = 'answered'
    `).run(this.now(), id).changes > 0;
  }

  // --- Waiting / Blocked Monitor Snapshots, Read Cache & Durable Actions ---

  reconcileWaitingPolicy(projectId, policy) {
    const nextHash = policy?.policy_hash ?? null;
    const nextErr = policy?.policy_error ?? null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT policy_hash, policy_error, generation FROM waiting_snapshots WHERE project_id = ?').get(projectId);
      if (!row) {
        this.db.prepare(`
          INSERT INTO waiting_snapshots (project_id, policy_hash, policy_error, generation, continuation_cursor, payload_json, summary_json, synced_at, sync_error)
          VALUES (?, ?, ?, 1, NULL, NULL, NULL, NULL, ?)
        `).run(projectId, nextHash, nextErr, nextErr);
        this.db.exec('COMMIT');
        return {changed: true, generation: 1, policy_hash: nextHash, policy_error: nextErr};
      }
      const changed = row.policy_hash !== nextHash || row.policy_error !== nextErr;
      if (changed || nextErr) {
        const nextGen = (row.generation ?? 0) + 1;
        this.db.prepare('DELETE FROM thread_read_cache WHERE project_id = ?').run(projectId);
        this.db.prepare(`
          UPDATE waiting_snapshots
          SET policy_hash = ?, policy_error = ?, generation = ?, continuation_cursor = NULL,
              payload_json = NULL, summary_json = NULL, sync_error = ?
          WHERE project_id = ?
        `).run(nextHash, nextErr, nextGen, nextErr || 'policy_changed_resync_required', projectId);
        this.db.exec('COMMIT');
        return {changed: true, generation: nextGen, policy_hash: nextHash, policy_error: nextErr};
      }
      this.db.exec('COMMIT');
      return {changed: false, generation: row.generation ?? 0, policy_hash: row.policy_hash, policy_error: row.policy_error};
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getWaitingStateHeader(projectId) {
    return this.db.prepare(
      'SELECT project_id, policy_hash, policy_error, generation, continuation_cursor, synced_at, sync_error FROM waiting_snapshots WHERE project_id = ?'
    ).get(projectId) ?? null;
  }

  getWaitingSnapshot(projectId) {
    const row = this.db.prepare('SELECT * FROM waiting_snapshots WHERE project_id = ?').get(projectId);
    if (!row) return null;
    return {
      ...row,
      payload: row.payload_json ? JSON.parse(row.payload_json) : null,
      summary: row.summary_json ? JSON.parse(row.summary_json) : null
    };
  }

  getWaitingSummaryRow(projectId) {
    const row = this.db.prepare(
      'SELECT project_id, policy_hash, policy_error, generation, summary_json, synced_at, sync_error FROM waiting_snapshots WHERE project_id = ?'
    ).get(projectId);
    if (!row) return null;
    return {
      project_id: row.project_id,
      policy_hash: row.policy_hash,
      policy_error: row.policy_error,
      generation: row.generation,
      summary: row.summary_json ? JSON.parse(row.summary_json) : null,
      synced_at: row.synced_at,
      sync_error: row.sync_error
    };
  }

  saveWaitingSnapshot(projectId, {expectedGeneration, expectedPolicyHash, continuationCursor = null, payload, summary, syncError = null}) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this.db.prepare('SELECT generation, policy_hash, policy_error, payload_json, summary_json, synced_at FROM waiting_snapshots WHERE project_id = ?').get(projectId);
      if (!cur) {
        this.db.exec('ROLLBACK');
        return {saved: false, reason: 'missing_waiting_state'};
      }
      if (cur.policy_error) {
        this.db.exec('ROLLBACK');
        return {saved: false, reason: 'policy_error_active'};
      }
      if (cur.generation !== expectedGeneration || cur.policy_hash !== expectedPolicyHash) {
        this.db.exec('ROLLBACK');
        return {saved: false, reason: 'stale_generation_or_policy'};
      }
      const nextPayload = syncError ? cur.payload_json : (payload ? JSON.stringify(payload) : null);
      const nextSummary = syncError ? cur.summary_json : (summary ? JSON.stringify(summary) : null);
      const nextSyncedAt = syncError ? cur.synced_at : t;
      this.db.prepare(`
        UPDATE waiting_snapshots
        SET continuation_cursor = ?, payload_json = ?, summary_json = ?, synced_at = ?, sync_error = ?
        WHERE project_id = ?
      `).run(
        continuationCursor === null || continuationCursor === undefined ? null : String(continuationCursor),
        nextPayload,
        nextSummary,
        nextSyncedAt,
        syncError,
        projectId
      );
      this.db.exec('COMMIT');
      return {saved: true, synced_at: nextSyncedAt};
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  applyWaitingActionMutation(projectId, threadId, mutator) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM waiting_snapshots WHERE project_id = ?').get(projectId);
      const nextGen = (row?.generation ?? 0) + 1;
      this.db.prepare('DELETE FROM thread_read_cache WHERE project_id = ? AND thread_id = ?').run(projectId, threadId);
      if (!row) {
        this.db.prepare(`
          INSERT INTO waiting_snapshots (project_id, policy_hash, policy_error, generation, continuation_cursor, payload_json, summary_json, synced_at, sync_error)
          VALUES (?, NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL)
        `).run(projectId, nextGen);
        this.db.exec('COMMIT');
        return {ok: true, generation: nextGen};
      }
      let nextPayloadJson = row.payload_json;
      let nextSummaryJson = row.summary_json;
      let nextCursor = row.continuation_cursor;
      if (row.payload_json && typeof mutator === 'function') {
        const parsed = JSON.parse(row.payload_json);
        const updated = mutator(parsed);
        if (updated && updated.payload) {
          nextPayloadJson = JSON.stringify(updated.payload);
          nextSummaryJson = updated.summary ? JSON.stringify(updated.summary) : row.summary_json;
          if (Object.prototype.hasOwnProperty.call(updated, 'continuationCursor')) {
            nextCursor = updated.continuationCursor === null || updated.continuationCursor === undefined
              ? null
              : String(updated.continuationCursor);
          }
        }
      }
      this.db.prepare(`
        UPDATE waiting_snapshots
        SET generation = ?, continuation_cursor = ?, payload_json = ?, summary_json = ?
        WHERE project_id = ?
      `).run(nextGen, nextCursor, nextPayloadJson, nextSummaryJson, projectId);
      this.db.exec('COMMIT');
      return {ok: true, generation: nextGen};
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getThreadReadCacheMap(projectId, expectedPolicyHash) {
    const rows = this.db.prepare(
      'SELECT * FROM thread_read_cache WHERE project_id = ? AND policy_hash = ?'
    ).all(projectId, expectedPolicyHash ?? '');
    const map = new Map();
    for (const r of rows) {
      try {
        map.set(r.thread_id, {
          thread_id: r.thread_id,
          thread_updated_at: r.thread_updated_at,
          policy_hash: r.policy_hash,
          excerpt: JSON.parse(r.excerpt_json),
          cached_at: r.cached_at,
          last_attempt_at: r.last_attempt_at,
          fail_count: r.fail_count
        });
      } catch {}
    }
    return map;
  }

  upsertThreadReadCache(projectId, {threadId, threadUpdatedAt, excerpt, failCount = 0}, {expectedGeneration, expectedPolicyHash}) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this.db.prepare('SELECT generation, policy_hash, policy_error FROM waiting_snapshots WHERE project_id = ?').get(projectId);
      if (!cur || cur.policy_error || cur.generation !== expectedGeneration || cur.policy_hash !== expectedPolicyHash) {
        this.db.exec('ROLLBACK');
        return {saved: false, reason: 'stale_generation_or_policy'};
      }
      this.db.prepare(`
        INSERT INTO thread_read_cache (project_id, thread_id, thread_updated_at, policy_hash, excerpt_json, cached_at, last_attempt_at, fail_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, thread_id) DO UPDATE SET
          thread_updated_at = excluded.thread_updated_at,
          policy_hash = excluded.policy_hash,
          excerpt_json = excluded.excerpt_json,
          cached_at = excluded.cached_at,
          last_attempt_at = excluded.last_attempt_at,
          fail_count = excluded.fail_count
      `).run(projectId, threadId, threadUpdatedAt ?? '', expectedPolicyHash, JSON.stringify(excerpt ?? {}), t, t, failCount);
      this.db.exec('COMMIT');
      return {saved: true};
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  recordThreadReadFailure(projectId, threadId, {expectedGeneration, expectedPolicyHash}) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this.db.prepare('SELECT generation, policy_hash, policy_error FROM waiting_snapshots WHERE project_id = ?').get(projectId);
      if (!cur || cur.policy_error || cur.generation !== expectedGeneration || cur.policy_hash !== expectedPolicyHash) {
        this.db.exec('ROLLBACK');
        return {saved: false};
      }
      const prev = this.db.prepare('SELECT thread_updated_at, excerpt_json, cached_at, fail_count FROM thread_read_cache WHERE project_id = ? AND thread_id = ?').get(projectId, threadId);
      const nextFails = (prev?.fail_count ?? 0) + 1;
      this.db.prepare(`
        INSERT INTO thread_read_cache (project_id, thread_id, thread_updated_at, policy_hash, excerpt_json, cached_at, last_attempt_at, fail_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, thread_id) DO UPDATE SET
          last_attempt_at = excluded.last_attempt_at,
          fail_count = excluded.fail_count
      `).run(projectId, threadId, prev?.thread_updated_at ?? '', expectedPolicyHash, prev?.excerpt_json ?? '{}', prev?.cached_at ?? 0, t, nextFails);
      this.db.exec('COMMIT');
      return {saved: true, fail_count: nextFails};
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  pruneThreadReadCache(projectId, activeThreadIds, {expectedGeneration, expectedPolicyHash}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this.db.prepare('SELECT generation, policy_hash, policy_error FROM waiting_snapshots WHERE project_id = ?').get(projectId);
      if (!cur || cur.policy_error || cur.generation !== expectedGeneration || cur.policy_hash !== expectedPolicyHash) {
        this.db.exec('ROLLBACK');
        return {pruned: 0};
      }
      const rows = this.db.prepare('SELECT thread_id FROM thread_read_cache WHERE project_id = ?').all(projectId);
      const del = this.db.prepare('DELETE FROM thread_read_cache WHERE project_id = ? AND thread_id = ?');
      let pruned = 0;
      for (const r of rows) {
        if (!activeThreadIds.has(r.thread_id)) {
          del.run(projectId, r.thread_id);
          pruned++;
        }
      }
      this.db.exec('COMMIT');
      return {pruned};
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Durable Waiting Action State Machine ---

  getWaitingActionByClientId(projectId, threadId, clientActionId) {
    if (!clientActionId) return null;
    const row = this.db.prepare(
      'SELECT * FROM waiting_actions WHERE project_id = ? AND thread_id = ? AND client_action_id = ?'
    ).get(projectId, threadId, clientActionId);
    if (!row) return null;
    return {
      ...row,
      receipt: row.receipt_json ? JSON.parse(row.receipt_json) : null
    };
  }

  reserveWaitingAction({
    actionId,
    clientActionId,
    projectId,
    threadId,
    action,
    note = null,
    snoozedUntil = null,
    snoozeHours = null,
    expectedPolicyHash = null,
    expectedSyncSeq = null,
    reviewBinding = null,
    rejectActionsSince = null
  }) {
    const t = this.now();
    const clientRequestId = `cc-wait:${actionId}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Idempotent client retry lookup by (project_id, thread_id, client_action_id) with immutable payload verification!
      const existing = this.db.prepare(
        'SELECT * FROM waiting_actions WHERE project_id = ? AND thread_id = ? AND client_action_id = ?'
      ).get(projectId, threadId, clientActionId);
      if (existing) {
        this.db.exec('COMMIT');
        const samePayload = existing.action === action &&
          (existing.note ?? null) === (note ?? null) &&
          (existing.snooze_hours ?? null) === (snoozeHours ?? null);
        if (!samePayload) {
          return {
            ok: false,
            conflict: true,
            reason: 'client_action_id_payload_mismatch',
            active_action: null
          };
        }
        return {
          ok: true,
          replayed: true,
          record: {
            ...existing,
            receipt: existing.receipt_json ? JSON.parse(existing.receipt_json) : null
          }
        };
      }

      // Do not fan out another nudge after a newer standalone action.
      if (rejectActionsSince !== null && this.db.prepare(`
        SELECT 1 FROM waiting_actions WHERE project_id = ? AND thread_id = ?
          AND status IN ('completed', 'reconciled_manual') AND updated_at >= ?
          AND NOT (action='nudge' AND status='completed' AND review_binding IS NULL) LIMIT 1
      `).get(projectId, threadId, rejectActionsSince)) {
        this.db.exec('ROLLBACK');
        return {ok: false, conflict: true, reason: 'stuck_already_handled'};
      }
      if (expectedSyncSeq !== null && expectedSyncSeq !== undefined) {
        const ps = this.db.prepare('SELECT applied_sync_seq FROM project_snapshots WHERE project_id = ?').get(projectId);
        if (!ps || ps.applied_sync_seq !== expectedSyncSeq) {
          this.db.exec('ROLLBACK');
          return {
            ok: false,
            conflict: true,
            reason: 'sync_superseded_retry',
            active_action: null
          };
        }
      }

      if (expectedPolicyHash !== null && expectedPolicyHash !== undefined) {
        const ws = this.db.prepare('SELECT policy_hash, policy_error FROM waiting_snapshots WHERE project_id = ?').get(projectId);
        if (!ws || ws.policy_error || ws.policy_hash !== expectedPolicyHash) {
          this.db.exec('ROLLBACK');
          return {
            ok: false,
            conflict: true,
            reason: 'policy_changed_retry',
            active_action: null
          };
        }
      }

      this.db.prepare(`
        INSERT INTO waiting_actions
          (action_id, client_action_id, project_id, thread_id, action, client_request_id, note, snoozed_until, snooze_hours, status, receipt_json, error_code, created_at, updated_at, review_binding)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, NULL, ?, ?, ?)
      `).run(actionId, clientActionId, projectId, threadId, action, clientRequestId, note, snoozedUntil, snoozeHours, t, t, reviewBinding);
      this.db.exec('COMMIT');
      return {
        ok: true,
        replayed: false,
        record: {
          action_id: actionId,
          client_action_id: clientActionId,
          project_id: projectId,
          thread_id: threadId,
          action,
          client_request_id: clientRequestId,
          note,
          snoozed_until: snoozedUntil,
          snooze_hours: snoozeHours,
          status: 'reserved',
          receipt: null,
          error_code: null,
          created_at: t,
          updated_at: t
        }
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      if (String(err?.message ?? '').includes('UNIQUE constraint failed')) {
        const active = this.db.prepare(
          "SELECT * FROM waiting_actions WHERE project_id = ? AND thread_id = ? AND status IN ('reserved', 'sending', 'unknown')"
        ).get(projectId, threadId);
        return {
          ok: false,
          conflict: true,
          reason: active?.status === 'unknown' ? 'action_outcome_unknown_ack_required' : 'action_already_in_flight',
          active_action: active ? {
            action_id: active.action_id,
            action: active.action,
            status: active.status,
            error_code: active.error_code,
            updated_at: active.updated_at
          } : null
        };
      }
      throw err;
    }
  }

  markWaitingActionSending(actionId) {
    const t = this.now();
    this.db.prepare("UPDATE waiting_actions SET status = 'sending', updated_at = ? WHERE action_id = ? AND status = 'reserved'").run(t, actionId);
  }

  markWaitingActionCompleted(actionId, receipt) {
    const t = this.now();
    this.db.prepare("UPDATE waiting_actions SET status = 'completed', receipt_json = ?, error_code = NULL, updated_at = ? WHERE action_id = ?")
      .run(JSON.stringify(receipt ?? null), t, actionId);
  }

  markWaitingActionFailedBeforeSend(actionId, errorCode) {
    const t = this.now();
    this.db.prepare("UPDATE waiting_actions SET status = 'failed_before_send', error_code = ?, updated_at = ? WHERE action_id = ? AND status IN ('reserved', 'sending')")
      .run(errorCode, t, actionId);
  }

  markWaitingActionUnknown(actionId, errorCode) {
    const t = this.now();
    this.db.prepare("UPDATE waiting_actions SET status = 'unknown', error_code = ?, updated_at = ? WHERE action_id = ? AND status = 'sending'")
      .run(errorCode, t, actionId);
  }

  acknowledgeUnknownWaitingAction(actionId, resolutionNote = 'manually_reconciled_by_user') {
    const t = this.now();
    const res = this.db.prepare(
      "UPDATE waiting_actions SET status = 'reconciled_manual', error_code = ?, updated_at = ? WHERE action_id = ? AND status = 'unknown'"
    ).run(resolutionNote, t, actionId);
    return {ok: res.changes > 0};
  }

  pendingHubReviews(projectId, binding, since) {
    return this.db.prepare(`SELECT action_id, receipt_json FROM waiting_actions
      WHERE project_id=? AND review_binding=? AND status='completed' AND review_outcome IS NULL
        AND updated_at >= ? ORDER BY rowid DESC LIMIT 100`).all(projectId, binding, since);
  }

  finishHubReview(id, binding, outcome) {
    this.db.prepare(`UPDATE waiting_actions SET review_outcome=?
      WHERE action_id=? AND review_binding=? AND status='completed' AND review_outcome IS NULL`)
      .run(outcome, id, binding);
  }

  getLatestWaitingActionsMap(projectId, reviewBinding = null) {
    const rows = this.db.prepare(
      `SELECT * FROM waiting_actions WHERE project_id = ? ORDER BY rowid DESC LIMIT 300`
    ).all(projectId);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.thread_id)) {
        map.set(r.thread_id, {
          action_id: r.action_id,
          hub_review: reviewBinding && r.review_binding === reviewBinding ? r.review_outcome || 'pending' : null,
          action: r.action,
          status: r.status,
          error_code: r.error_code,
          updated_at: r.updated_at
        });
      }
    }
    return map;
  }
}
