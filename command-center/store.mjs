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
    `);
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
        "UPDATE web_submission_items SET status = 'failed_before_send', outcome_reason = 'server_restarted_before_send', updated_at = ? WHERE status = 'reserved'"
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

      this.db.exec('COMMIT');
      return {rolled_back_reserved: rolledBack, recovered_unknown: unknownCount};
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

  saveProjectSnapshot(projectId, {inbox, webState, dashboard, syncError = null, webStateSynced = false}) {
    const t = this.now();
    const prev = this.getProjectSnapshot(projectId);
    // Preserve last-known-good JSON when a transient sync error occurs.
    const nextInbox = inbox !== undefined ? (inbox ? JSON.stringify(inbox) : null) : (prev?.inbox_json ?? null);
    const nextWebState = webState !== undefined ? (webState ? JSON.stringify(webState) : null) : (prev?.web_state_json ?? null);
    const nextDashboard = dashboard !== undefined ? (dashboard ? JSON.stringify(dashboard) : null) : (prev?.dashboard_json ?? null);
    const nextSyncedAt = syncError ? (prev?.synced_at ?? null) : t;
    const nextWebStateSynced = syncError ? (prev?.web_state_synced ?? 0) : (webStateSynced ? 1 : 0);

    this.db.prepare(`
      INSERT INTO project_snapshots (project_id, inbox_json, web_state_json, dashboard_json, synced_at, sync_error, web_state_synced)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        inbox_json = excluded.inbox_json,
        web_state_json = excluded.web_state_json,
        dashboard_json = excluded.dashboard_json,
        synced_at = excluded.synced_at,
        sync_error = excluded.sync_error,
        web_state_synced = excluded.web_state_synced
    `).run(projectId, nextInbox, nextWebState, nextDashboard, nextSyncedAt, syncError, nextWebStateSynced);

    if (!syncError && inbox) {
      this.reconcileProject(projectId, inbox, webState, {webStateSynced});
    }
  }

  getProjectSnapshot(projectId) {
    const row = this.db.prepare('SELECT * FROM project_snapshots WHERE project_id = ?').get(projectId);
    if (!row) return null;
    return {
      ...row,
      inbox: row.inbox_json ? JSON.parse(row.inbox_json) : null,
      web_state: row.web_state_json ? JSON.parse(row.web_state_json) : null,
      dashboard: row.dashboard_json ? JSON.parse(row.dashboard_json) : null
    };
  }

  getProjectOverviewRow(projectId) {
    const row = this.db.prepare(
      'SELECT project_id, inbox_json, synced_at, sync_error, (dashboard_json IS NOT NULL) AS has_dashboard FROM project_snapshots WHERE project_id = ?'
    ).get(projectId);
    if (!row) return null;
    return {
      project_id: row.project_id,
      inbox: row.inbox_json ? JSON.parse(row.inbox_json) : null,
      synced_at: row.synced_at,
      sync_error: row.sync_error,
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

  reserveSubmission({submissionId, projectId, hubThreadId, signedEnvelope, items}) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO web_submissions (submission_id, project_id, hub_thread_id, signed_envelope_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'reserved', ?, ?)
      `).run(submissionId, projectId, hubThreadId, JSON.stringify(signedEnvelope), t, t);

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
      this.db.exec('COMMIT');
      return {ok: true, submission_id: submissionId};
    } catch (err) {
      this.db.exec('ROLLBACK');
      if (String(err?.message ?? '').includes('UNIQUE constraint failed')) {
        return {ok: false, conflict: true, reason: 'already_in_flight'};
      }
      throw err;
    }
  }

  markSubmissionSending(submissionId) {
    const t = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE web_submissions SET status = 'sending', updated_at = ? WHERE submission_id = ?").run(t, submissionId);
      this.db.prepare("UPDATE web_submission_items SET status = 'sending', updated_at = ? WHERE submission_id = ? AND status = 'reserved'").run(t, submissionId);
      this.db.exec('COMMIT');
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
    const activeItems = this.db.prepare(
      "SELECT * FROM web_submission_items WHERE project_id = ? AND status IN ('dispatched', 'unknown', 'resolved_externally')"
    ).all(projectId);

    const updItem = this.db.prepare(
      'UPDATE web_submission_items SET status = ?, outcome_reason = ?, owner_message_id = ?, updated_at = ? WHERE item_id = ?'
    );

    const touchedSubmissions = new Set();
    for (const row of activeItems) {
      const rk = `${row.submission_id}:${row.item_id}`;
      const rec = receipts[rk];
      if (rec) {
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
    const rows = this.db.prepare(
      "SELECT * FROM web_submission_items WHERE project_id = ? AND status IN ('reserved', 'sending', 'dispatched', 'unknown', 'conflict')"
    ).all(projectId);
    const map = new Map();
    for (const row of rows) {
      const prev = map.get(row.event_key);
      if (!prev || row.updated_at > prev.updated_at) map.set(row.event_key, row);
    }
    return map;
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
}
