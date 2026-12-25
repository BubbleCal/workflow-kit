import {nativeReplies} from './card-qa.mjs';
import {visibleReports, markReportRead} from './material-reports.mjs';
import {randomUUID, timingSafeEqual} from 'node:crypto';
import {existsSync, readFileSync, statSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {dirname, extname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import {
  MAX_BATCH_LIFETIME_MS,
  recheckKey,
  classifyWebCard,
  resolveBundleChoice,
  signWebBatch
} from '../t3/web-decision-batch.mjs';
import {sanitizeUrl} from './dashboard-schema.mjs';
import {briefCopy, paragraphs} from '../t3/card-copy.mjs';
import {noteIsQuestion} from './public/dashboard.js';
import {syncAllProjects} from './sync.mjs';
import {SubmissionQueue, queueBinding, requestFingerprint} from './submission-queue.mjs';
import {ChatProgress} from './chat-progress.mjs';
import {
  buildCompactWaitingSummary,
  buildWaitingOverviewPayload,
  executeWaitingAction,
  syncAllWaitingThreads,
  syncProjectWaitingThreads
} from './waiting-monitor.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, 'public');
const MAX_BODY_BYTES = 256 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

export function isLoopbackHost(host) {
  const h = String(host ?? '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function normalizeClientIp(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s.startsWith('::ffff:')) return s.slice(7);
  return s;
}

export function isAllowedClientIp(raw) {
  const ip = normalizeClientIp(raw);
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('192.168.')) return true;
  const m172 = ip.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  return false;
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        rejectPromise(Object.assign(new Error('payload_too_large'), {statusCode: 413}));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) { resolvePromise({}); return; }
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        rejectPromise(Object.assign(new Error('invalid_json'), {statusCode: 400}));
      }
    });
    req.on('error', err => rejectPromise(err));
  });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function resolvePriorityTier(raw, queue = 'open_decisions') {
  const candidates = [raw?.priority_tier, raw?.tier, raw?.queue_tier, raw?.priority];
  for (const c of candidates) {
    if (Number.isInteger(c) && c >= 0 && c <= 3) return c;
    if (typeof c === 'string') {
      const s = c.trim().toLowerCase();
      const m = s.match(/^(?:tier[_\s-]?|t|p)?([0-3])$/);
      if (m) return Number(m[1]);
      if (s === 'sev0' || s === 'sev1' || s === 'urgent' || s === 'critical') return 0;
      if (s === 'high') return 1;
      if (s === 'medium' || s === 'normal') return 2;
      if (s === 'low') return 3;
    }
  }
  const badge = typeof raw?.badge === 'string' ? raw.badge : '';
  const mBadge = badge.match(/\b(?:tier\s*([0-3])|p([0-3]))\b/i);
  if (mBadge) return Number(mBadge[1] ?? mBadge[2]);

  const kind = String(raw?.kind ?? '').trim().toLowerCase();
  if (kind === 'review_ready' || kind === 'pmc_vote' || kind === 'format_vote' || kind === 'colleague_review') return 3;
  if (queue === 'pending_completions' || kind === 'completion') return 2;
  return 1;
}

export function comparePendingCards(a, b) {
  if (a.priority_tier !== b.priority_tier) return a.priority_tier - b.priority_tier;
  if (a.direct_reply_priority !== b.direct_reply_priority) return a.direct_reply_priority ? -1 : 1;
  // Preserve each project Hub's canonical priority queue order (`queue_index`)
  // instead of re-sorting by received_at, which breaks project-specific priority rules.
  if (a.queue_index !== b.queue_index) return a.queue_index - b.queue_index;
  return String(a.received_at ?? '').localeCompare(String(b.received_at ?? ''));
}

function linkCaption(url) {
  try {
    const {hostname, pathname} = new URL(url);
    const pr = pathname.match(/^\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)\/?$/);
    if (hostname === 'github.com' && pr) return `${pr[1]}/${pr[2]} #${pr[4]}`;
    const ticket = pathname.match(/\/issue\/([A-Z]+-\d+)(?:\/|$)/);
    if (hostname === 'linear.app' && ticket) return `Linear · ${ticket[1]}`;
  } catch {}
  return url;
}

export function buildPendingCardsForProject(project, snapshot, activeItemsMap) {
  const inbox = snapshot?.inbox;
  if (!inbox) return [];
  const activeBatchMap = new Map();
  if (Array.isArray(inbox.active_batch)) {
    for (const entry of inbox.active_batch) {
      if (entry?.event_key && entry?.slot) activeBatchMap.set(entry.event_key, String(entry.slot).toUpperCase());
    }
  }
  const seen = new Set();
  const out = [];
  let queueIndex = 0;
  for (const queue of ['open_decisions', 'pending_completions']) {
    const arr = Array.isArray(inbox[queue]) ? inbox[queue] : [];
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object' || typeof raw.event_key !== 'string' || seen.has(raw.event_key)) continue;
      seen.add(raw.event_key);
      const currentIdx = queueIndex++;
      const classified = classifyWebCard(raw, {inbox});
      const attempt = activeItemsMap.get(raw.event_key);
      const failed = attempt?.status === 'failed_before_send';
      const subItem = failed && (attempt.outcome_reason === 'queue_binding_changed' ||
        classified.read_only || attempt.presentation_digest !== classified.presentation_digest) ? null : attempt;
      const disp = classified.effective_display;
      const safeLinks = (Array.isArray(disp?.links) ? disp.links : (Array.isArray(raw.links) ? raw.links : []))
        .map(l => {
          if (typeof l === 'string') {
            const url = sanitizeUrl(l);
            return url ? {label: linkCaption(url), url} : null;
          }
          if (l && typeof l === 'object') {
            const url = sanitizeUrl(l.url ?? l.href);
            const label = String(l.label ?? l.title ?? url);
            return url ? {label: label === url ? linkCaption(url) : label, url} : null;
          }
          return null;
        })
        .filter(Boolean);

      // Strip any local image paths from charts/images to guarantee zero arbitrary file exposure.
      const brief = briefCopy(disp?.tldr ?? raw.tldr ?? raw.summary ?? '');
      const sections = (disp?.sections || []).map(s => {
        const sec = typeof s === 'string' ? {text: s} : s;
        return {label: sec?.label ?? sec?.title, text: sec?.text ?? sec?.body, lines: paragraphs(sec?.text ?? sec?.body),
          bullets: Array.isArray(sec?.bullets) ? sec.bullets : [],
          table: sec?.table, chart: ['bar', 'grouped_bar', 'line'].includes(sec?.chart?.type) ? sec.chart : null};
      });
      const shown = new Set([disp?.tldr, ...(disp?.sections || []).map(s => s?.text ?? s?.body)]);
      const source = [['原始摘要', disp?.summary], ['原始背景', disp?.background], ['原始影响说明', disp?.prod_impact]]
        .filter(([, value]) => typeof value === 'string' && value && !shown.has(value))
        .map(([label, value]) => ({label, lines: paragraphs(value)}));
      const preview = Object.values(disp?.drafts ?? {}).find(v => typeof v?.text === 'string');
      const safeCharts = (Array.isArray(disp?.charts) ? disp.charts : []).filter(
        c => c && typeof c === 'object' && (c.type === 'bar' || c.type === 'grouped_bar' || c.type === 'line')
      );

      out.push({
        project_id: project.id,
        project_name: project.name,
        queue,
        queue_index: currentIdx,
        slot: activeBatchMap.get(raw.event_key) ?? null,
        event_key: raw.event_key,
        task_id: raw.task_id ?? null,
        kind: raw.kind ?? 'decision',
        priority_tier: resolvePriorityTier(raw, queue),
        direct_reply_priority: Boolean(raw.direct_reply_priority),
        received_at: raw.received_at ?? null,
        owner_thread_id: raw.owner_thread_id ?? null,
        owner_link: project.environment_id && raw.owner_thread_id
          ? `t3-thread://v2/${project.environment_id}/${raw.owner_thread_id}`
          : null,
        hub_link: project.environment_id && project.hub_thread_id
          ? `t3-thread://v2/${project.environment_id}/${project.hub_thread_id}`
          : null,
        side_chat_link: project.environment_id && project.side_chat_thread_id
          ? `t3-thread://v2/${project.environment_id}/${project.side_chat_thread_id}`
          : null,
        read_only: classified.read_only,
        read_only_reason: classified.read_only_reason,
        presentation_digest: classified.presentation_digest,
        recheck_id: (snapshot.rechecks ?? snapshot.web_state?.rechecks)?.[recheckKey(raw.event_key,classified.presentation_digest)]?.id ?? null,
        title: disp?.title ?? raw.title ?? raw.task_id ?? raw.event_key,
        // Preserve complete text for tabs opened before the server upgrade.
        tldr: brief.tldr || brief.original_lines.join(''),
        original_lines: brief.original_lines,
        source,
        draft_preview: preview ? {label: preview.label, text: preview.text} : null,
        badge: disp?.badge ?? raw.badge ?? null,
        badge_tone: disp?.badge_tone ?? raw.badge_tone ?? 'neutral',
        meta: disp?.meta ?? raw.meta ?? raw.task_id ?? null,
        sections,
        charts: safeCharts,
        tables: Array.isArray(disp?.tables) ? disp.tables : [],
        draft: disp?.primary_draft ?? null,
        links: safeLinks,
        options: classified.options.map(o => ({num: o.num, label: o.label, recommended: Boolean(o.recommended), action: o.action ?? null})),
        submission: subItem ? {
          item_id: subItem.item_id,
          submission_id: subItem.submission_id,
          status: subItem.status,
          choice_num: subItem.choice_num,
          choice_label: subItem.choice_label,
          note: subItem.note ?? null,
          ...(failed && disp?.primary_draft && typeof subItem.edited_draft === 'string'
            ? {recoverable_draft: subItem.edited_draft} : {}),
          outcome_reason: subItem.outcome_reason,
          updated_at: subItem.updated_at
        } : null
      });
    }
  }
  out.sort(comparePendingCards);
  return out;
}

// Attach replies after classification. They are not part of the signed
// question or its options, and must not follow a reused key to another version.
function allReplies(project, store) {
  return [...store.listAnswers(project.id,{includeRead:true}),...nativeReplies(project,store)]
    .sort((a,b)=>b.answered_at-a.answered_at || a.item_id.localeCompare(b.item_id));
}

export function decisionFeed(project, snapshot, store) {
  const cards = buildPendingCardsForProject(project, snapshot, store.getActiveItemsMap(project.id));
  const byEvent = new Map();
  for (const card of cards) {
    card.replies = [];
    byEvent.set(card.event_key, card);
  }
  const unread = [];
  const history=allReplies(project,store);
  for (const reply of history) {
    if (reply.read_at == null) unread.push(reply);
    const card = byEvent.get(reply.event_key);
    if (card && (card.presentation_digest !== reply.presentation_digest ||
        (reply.owner_thread_id && card.owner_thread_id !== reply.owner_thread_id))) {
      card.prior_reply_count=(card.prior_reply_count || 0)+1;
      continue;
    }
    if (card?.presentation_digest && card.project_id === reply.project_id &&
        card.presentation_digest === reply.presentation_digest) {
      if (reply.answer.kind === 'decision_recheck' && card.recheck_id === reply.submission_id + ':' + reply.item_id) {
        card.recheck = reply;
      } else card.replies.push(reply);
    }
  }
  return {cards, unread, history};
}

export function createCommandCenterServer({
  host = '127.0.0.1',
  port = 8760,
  tls = null, // { keyPem, certPem } required whenever host is non-loopback
  allowedOrigins = [],
  projects = [],
  signingKey = null, // { key_id, private_key_pem }
  store,
  transport,
  oauthManager = null,
  runSsh,
  now = () => Date.now()
}) {
  const isHttps = Boolean(tls && tls.keyPem && tls.certPem);
  if (!isLoopbackHost(host) && !isHttps) {
    throw new Error('Fail-closed: non-loopback bind requires HTTPS TLS certificate and key');
  }

  const allowedHostSet = new Set();
  const allowedOriginSet = new Set();
  for (const raw of allowedOrigins) {
    try {
      const u = new URL(raw);
      allowedOriginSet.add(u.origin.toLowerCase());
      allowedHostSet.add(u.host.toLowerCase());
    } catch {}
  }

  const projectById = new Map(projects.map(p => [p.id, p]));
  const queue = new SubmissionQueue({projectById, store, transport, signingKey, now});
  const progress = new ChatProgress({projects, store, transport, runSsh, now});

  function setSecurityHeaders(res) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    if (isHttps) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
  }

  function sendJson(res, status, data, req = null) {
    setSecurityHeaders(res);
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const buf = Buffer.from(JSON.stringify(data), 'utf8');
    const acceptEnc = String(req?.headers?.['accept-encoding'] ?? '');
    if (buf.length > 2048 && /\bgzip\b/i.test(acceptEnc)) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(gzipSync(buf, {level: 1}));
      return;
    }
    res.end(buf);
  }

  function isValidHostAndOrigin(req, {requireOrigin = false} = {}) {
    const hostHeader = String(req.headers.host ?? '').trim().toLowerCase();
    if (!hostHeader) return false;
    if (allowedHostSet.size > 0 && !allowedHostSet.has(hostHeader)) return false;

    const originHeader = String(req.headers.origin ?? '').trim().toLowerCase();
    if (originHeader) {
      if (allowedOriginSet.size > 0) {
        if (!allowedOriginSet.has(originHeader)) return false;
      } else {
        const expectedScheme = isHttps ? 'https:' : 'http:';
        if (originHeader !== `${expectedScheme}//${hostHeader}`) return false;
      }
    } else if (requireOrigin) {
      return false;
    }
    return true;
  }

  function getSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.cc_session;
    if (!token) return null;
    const sess = store.validateSession(token);
    return sess ? {...sess, token} : null;
  }

  function setSessionCookie(res, token) {
    const parts = [
      `cc_session=${encodeURIComponent(token)}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${24 * 60 * 60}`
    ];
    if (isHttps) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearSessionCookie(res) {
    const parts = ['cc_session=', 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=0'];
    if (isHttps) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  async function handleRequest(req, res) {
    const clientIp = req.socket?.remoteAddress ?? '';
    if (!isAllowedClientIp(clientIp)) {
      sendJson(res, 403, {error: 'forbidden_client_ip'});
      return;
    }
    if (!isValidHostAndOrigin(req, {requireOrigin: req.method !== 'GET' && req.method !== 'HEAD'})) {
      sendJson(res, 403, {error: 'invalid_host_or_origin'});
      return;
    }

    let urlObj;
    try {
      urlObj = new URL(req.url, `${isHttps ? 'https' : 'http'}://${req.headers.host || 'localhost'}`);
    } catch {
      sendJson(res, 400, {error: 'invalid_request_url'});
      return;
    }
    const pathname = urlObj.pathname;

    // --- Static frontend assets ---
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const fullPath = resolve(PUBLIC_DIR, rel);
      const allowedPrefix = PUBLIC_DIR.endsWith(sep) ? PUBLIC_DIR : PUBLIC_DIR + sep;
      if (!fullPath.startsWith(allowedPrefix) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
        sendJson(res, 404, {error: 'not_found'});
        return;
      }
      setSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_TYPES[extname(fullPath)] ?? 'application/octet-stream');
      res.end(readFileSync(fullPath));
      return;
    }

    // --- OAuth 2.1 Callback Trampoline (zero inline JS, zero state change on GET) ---
    if (req.method === 'GET' && pathname === '/api/oauth/t3/callback') {
      setSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end([
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />',
        '<title>完成 T3 OAuth 授权</title><link rel="stylesheet" href="/styles.css" /></head>',
        '<body><div class="auth-gate"><div class="auth-card">',
        '<div class="auth-brand">Workflow Command Center</div>',
        '<h1>正在完成 T3 授权...</h1>',
        '<p id="oauth-status" class="auth-hint">正在验证并保存 T3 MCP OAuth 令牌...</p>',
        '<p style="margin-top:16px"><a class="btn ghost small" href="/">返回决策总台</a></p>',
        '</div></div><script type="module" src="/oauth-callback.js"></script></body></html>'
      ].join(''));
      return;
    }

    // --- Auth routes ---
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const sess = getSession(req);
      if (!sess) {
        sendJson(res, 200, {authenticated: false, auth_mode: 'password', password_configured: store.hasPassword()});
        return;
      }
      sendJson(res, 200, {authenticated: true, auth_mode: 'password', csrf_token: sess.csrf_token, expires_at: sess.expires_at});
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      let body;
      try { body = await readJsonBody(req); } catch (e) { sendJson(res, e.statusCode ?? 400, {error: e.message}); return; }
      const result = store.authenticatePassword(body.password, normalizeClientIp(clientIp));
      if (!result.ok) {
        const status = result.reason === 'rate_limited'
          ? 429
          : (result.reason === 'password_not_configured' ? 503 : 401);
        sendJson(res, status, {error: result.reason, locked_until: result.locked_until ?? null});
        return;
      }
      setSessionCookie(res, result.session.token);
      sendJson(res, 200, {authenticated: true, csrf_token: result.session.csrf_token, expires_at: result.session.expires_at});
      return;
    }

    // --- All other /api/* routes require authenticated session (+ CSRF on POST) ---
    const sess = getSession(req);
    if (!sess) {
      sendJson(res, 401, {error: 'unauthorized'});
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const csrfHeader = String(req.headers['x-cc-csrf'] ?? '');
      if (!safeEqual(csrfHeader, sess.csrf_token)) {
        sendJson(res, 403, {error: 'invalid_csrf_token'});
        return;
      }
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      store.revokeSession(sess.token);
      clearSessionCookie(res);
      sendJson(res, 200, {ok: true});
      return;
    }

    // --- T3 MCP OAuth 2.1 PKCE Connect Flow ---
    if (req.method === 'POST' && pathname === '/api/oauth/t3/start') {
      if (!oauthManager) {
        sendJson(res, 503, {error: 'oauth_not_configured'});
        return;
      }
      let body;
      try { body = await readJsonBody(req); } catch (e) { sendJson(res, e.statusCode ?? 400, {error: e.message}); return; }
      const reqOrigin = `${isHttps ? 'https' : 'http'}://${req.headers.host}`;
      const redirectUri = `${reqOrigin}/api/oauth/t3/callback`;
      try {
        const resStart = await oauthManager.start({
          mcpUrl: body.mcp_url || undefined,
          redirectUri,
          sessionToken: sess.token
        });
        sendJson(res, 200, resStart);
      } catch (err) {
        sendJson(res, 502, {error: err.message || 'oauth_start_failed'});
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/oauth/t3/complete') {
      if (!oauthManager) {
        sendJson(res, 503, {error: 'oauth_not_configured'});
        return;
      }
      let body;
      try { body = await readJsonBody(req); } catch (e) { sendJson(res, e.statusCode ?? 400, {error: e.message}); return; }
      try {
        const resDone = await oauthManager.complete({
          code: body.code,
          state: body.state,
          iss: body.iss,
          sessionToken: sess.token
        });
        sendJson(res, 200, resDone);
      } catch (err) {
        sendJson(res, 400, {error: err.message || 'oauth_complete_failed'});
      }
      return;
    }

    // --- Overview & Decisions ---
    if (req.method === 'GET' && pathname === '/api/overview') {
      const items = [];
      const allDecisions = [];
      const answers = [];
      const historyRows = urlObj.searchParams.get('progress_history') === '1' ? [] : null;
      const reports = [];
      const history = urlObj.searchParams.get('report_history') === '1';
      const includeArchive = history && urlObj.searchParams.get('report_archive') === '1';
      for (const p of projects) {
        reports.push(...visibleReports(p,store,{history,includeArchive}));
        const snap = store.getProjectOverviewRow(p.id);
        const {cards, unread, history: all} = decisionFeed(p, snap, store);
        historyRows?.push(...all);
        allDecisions.push(...cards);
        answers.push(...unread);
        const submittableCount = cards.filter(c => !c.read_only && (!c.submission || ['conflict','failed_before_send'].includes(c.submission.status))).length;
        items.push({
          id: p.id,
          name: p.name,
          host: p.host ?? 'local',
          hub_link: p.environment_id && p.hub_thread_id ? `t3-thread://v2/${p.environment_id}/${p.hub_thread_id}` : null,
          side_chat_name: p.side_chat_group_name ?? `${p.name} Chats`,
          side_chat_link: p.environment_id && p.side_chat_thread_id ? `t3-thread://v2/${p.environment_id}/${p.side_chat_thread_id}` : null,
          report_error: snap?.inbox?.report_error ?? null,
          qa_error: snap?.inbox?.qa_error ?? null,
          pending_count: cards.length,
          submittable_count: submittableCount,
          has_dashboard: Boolean(snap?.has_dashboard),
          transport_ready: Boolean(transport && transport.isConfigured(p) && signingKey?.private_key_pem),
          synced_at: snap?.synced_at ?? null,
          sync_error: snap?.sync_error ?? null,
          stale: Boolean(snap?.sync_error)
        });
      }
      // Sort cross-project decisions by tier -> direct_reply -> Hub queue_index -> received_at
      allDecisions.sort(comparePendingCards);
      sendJson(res, 200, {
        server_time: new Date(now()).toISOString(),
        oauth_configured: Boolean(oauthManager && oauthManager.defaultMcpUrl),
        projects: items,
        all_decisions: allDecisions,
        reports: reports.sort((a,b)=>b.received_at-a.received_at),
        progress: progress.view({history: urlObj.searchParams.get('progress_history') === '1'}),
        answers: answers.sort((a, b) => b.answered_at - a.answered_at),
        ...(historyRows ? {answer_history:historyRows} : {}),
        waiting_summary: buildCompactWaitingSummary(projects, store)
      }, req);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/chat-progress') {
      let body;
      try { body = await readJsonBody(req); } catch (e) { sendJson(res, e.statusCode ?? 400, {error: e.message}); return; }
      const project = projectById.get(body?.project_id);
      if (!project) { sendJson(res, 404, {error: 'unknown_project'}); return; }
      try {
        const result = await progress.ask(project, body);
        sendJson(res, result.error ? 409 : 202, result);
      } catch {
        sendJson(res, 503, {error: 'chat_check_failed'});
      }
      return;
    }

    const release = pathname.match(/^\/api\/chat-progress\/([^/]+)\/release$/);
    if (req.method === 'POST' && release) {
      const ok = progress.release(release[1]);
      sendJson(res, ok ? 200 : 409, {ok});
      return;
    }

    const progressRead = pathname.match(/^\/api\/chat-progress\/([^/]+)\/read$/);
    if (req.method === 'POST' && progressRead) {
      const id = progressRead[1];
      const ok = progress.view({history: true}).answers.some(r => r.item_id === id) && store.readChatAnswer(id);
      sendJson(res, ok ? 200 : 404, {ok});
      return;
    }

    // --- Cross-Project Blocking & Waiting Monitor ---
    if (req.method === 'GET' && pathname === '/api/waiting') {
      const requestedProjectId = urlObj.searchParams.get('project_id');
      if (requestedProjectId && requestedProjectId !== 'all' && !projectById.has(requestedProjectId)) {
        sendJson(res, 404, {error: 'unknown_project'});
        return;
      }
      const waitingPayload = buildWaitingOverviewPayload(projects, store, {
        projectId: requestedProjectId || null
      });
      sendJson(res, 200, {
        server_time: new Date(now()).toISOString(),
        ...waitingPayload
      }, req);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/waiting/refresh') {
      let body;
      try { body = await readJsonBody(req); } catch (e) { sendJson(res, e.statusCode ?? 400, {error: e.message}); return; }
      const pid = typeof body?.project_id === 'string' && body.project_id.trim() && body.project_id !== 'all'
        ? body.project_id.trim()
        : null;
      if (pid && !projectById.has(pid)) {
        sendJson(res, 404, {error: 'unknown_project'});
        return;
      }
      // Refresh local/SSH inbox + policy first so confidential exclusions & Hub decision links are current
      const targetProjects = pid ? [projectById.get(pid)] : projects;
      await syncAllProjects(targetProjects, store, {runSsh});
      const results = pid
        ? [await syncProjectWaitingThreads(projectById.get(pid), store, transport, {now})]
        : await syncAllWaitingThreads(projects, store, transport, {now});
      const waitingPayload = buildWaitingOverviewPayload(projects, store, {projectId: pid});
      sendJson(res, 200, {
        ok: true,
        server_time: new Date(now()).toISOString(),
        results,
        ...waitingPayload
      }, req);
      return;
    }

    const stuckNudge = pathname === '/api/waiting/nudge-stuck';
    if (req.method === 'POST' && (pathname === '/api/waiting/action' || stuckNudge)) {
      let body;
      try { body = await readJsonBody(req); } catch (e) { sendJson(res, e.statusCode ?? 400, {error: e.message}); return; }
      const pid = typeof body?.project_id === 'string' ? body.project_id.trim() : '';
      const p = projectById.get(pid);
      if (!p) {
        sendJson(res, 404, {error: 'unknown_project'});
        return;
      }
      const actionRes = await executeWaitingAction(p, store, transport, {
        threadId: body?.thread_id,
        action: stuckNudge ? 'nudge' : body?.action,
        expectedStuckAt: stuckNudge ? (body?.expected_stuck_at ?? '') : null,
        note: stuckNudge ? null : body?.note ?? null,
        snoozeHours: body?.snooze_hours ?? 24,
        clientActionId: body?.client_action_id ?? null,
        runSsh,
        now
      });
      sendJson(res, actionRes.status, actionRes.body, req);
      return;
    }

    const waitAckMatch = pathname.match(/^\/api\/waiting\/actions\/([^/]+)\/ack-unknown$/);
    if (req.method === 'POST' && waitAckMatch) {
      const actionId = decodeURIComponent(waitAckMatch[1]);
      const ackRes = store.acknowledgeUnknownWaitingAction(actionId);
      sendJson(res, ackRes.ok ? 200 : 404, ackRes);
      return;
    }

    const decMatch = pathname.match(/^\/api\/projects\/([^/]+)\/decisions$/);
    if (req.method === 'GET' && decMatch) {
      const pid = decodeURIComponent(decMatch[1]);
      const p = projectById.get(pid);
      if (!p) { sendJson(res, 404, {error: 'unknown_project'}); return; }
      const snap = store.getProjectOverviewRow(p.id);
      const {cards} = decisionFeed(p, snap, store);
      sendJson(res, 200, {
        project_id: p.id,
        synced_at: snap?.synced_at ?? null,
        sync_error: snap?.sync_error ?? null,
        decisions: cards
      }, req);
      return;
    }

    const dashMatch = pathname.match(/^\/api\/projects\/([^/]+)\/dashboard$/);
    if (req.method === 'GET' && dashMatch) {
      const pid = decodeURIComponent(dashMatch[1]);
      const p = projectById.get(pid);
      if (!p) { sendJson(res, 404, {error: 'unknown_project'}); return; }
      const snap = store.getProjectDashboard(p.id);
      sendJson(res, 200, {
        project_id: p.id,
        synced_at: snap?.synced_at ?? null,
        sync_error: snap?.sync_error ?? null,
        dashboard: snap?.dashboard ?? null
      }, req);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/answers') {
      const answers = projects.flatMap(p => allReplies(p,store));
      sendJson(res, 200, {answers: answers.sort((a, b) => b.answered_at - a.answered_at)}, req);
      return;
    }

    const reportRead = pathname.match(/^\/api\/reports\/([a-f0-9-]{36})\/read$/);
    if (req.method === 'POST' && reportRead) {
      const ok = markReportRead(projects,store,reportRead[1]);
      sendJson(res, ok ? 200 : 404, {ok});
      return;
    }

    const answerRead = pathname.match(/^\/api\/answers\/([^/]+)\/read$/);
    if (req.method === 'POST' && answerRead) {
      const id = decodeURIComponent(answerRead[1]);
      const ok = id.startsWith('hub-')
        ? projects.some(p=>nativeReplies(p,store).some(r=>r.item_id===id)) &&
          store.db.prepare('UPDATE hub_card_qa SET read_at=COALESCE(read_at,?) WHERE id=?').run(now(),id).changes===1
        : store.markAnswerRead(id);
      sendJson(res, ok ? 200 : 404, {ok});
      return;
    }

    if (req.method === 'GET' && pathname === '/api/submissions') {
      sendJson(res, 200, {submissions: store.listSubmissions({limit: 50})});
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sync') {
      const summary = await syncAllProjects(projects, store, {runSsh});
      await progress.refresh();
      sendJson(res, 200, {ok: true, synced_at: new Date(now()).toISOString(), results: summary});
      return;
    }

    const ackMatch = pathname.match(/^\/api\/submissions\/([^/]+)\/ack-unknown$/);
    if (req.method === 'POST' && ackMatch) {
      const itemId = decodeURIComponent(ackMatch[1]);
      const resAck = store.acknowledgeUnknownItem(itemId);
      sendJson(res, resAck.ok ? 200 : 404, resAck);
      return;
    }

    // --- Multi-Project Atomic Batch Decision Submit ---
    if (req.method === 'POST' && pathname === '/api/submissions') {
      let body;
      try { body = await readJsonBody(req); } catch (e) { sendJson(res, e.statusCode ?? 400, {error: e.message}); return; }
      const selections = Array.isArray(body.selections) ? body.selections : [];
      if (selections.length === 0) {
        sendJson(res, 400, {error: 'no_selections'});
        return;
      }
      const requestId = body.request_id === undefined ? randomUUID() : body.request_id;
      if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) {
        sendJson(res, 400, {error: 'invalid_request_id'});
        return;
      }
      const fingerprint = requestFingerprint(selections);
      const prior = store.submissionRequest(requestId, fingerprint);
      if (prior) {
        sendJson(res, prior.ok ? 202 : 409, prior);
        return;
      }
      if (!signingKey?.private_key_pem || !signingKey?.key_id) {
        sendJson(res, 503, {error: 'signing_key_not_configured'});
        return;
      }

      // Group strictly selected items by project and validate against fresh snapshot.
      const byProject = new Map();
      const validationErrors = [];

      for (const sel of selections) {
        const pid = String(sel?.project_id ?? '').trim();
        const ek = String(sel?.event_key ?? '').trim();
        const choiceNum = String(sel?.choice_num ?? '').trim();
        const expectedDigest = String(sel?.presentation_digest ?? '').trim();
        const p = projectById.get(pid);
        if (!p) { validationErrors.push({project_id: pid, event_key: ek, reason: 'unknown_project'}); continue; }
        if (choiceNum !== 'custom' && choiceNum !== 'question' && !/^[1-9]\d*$/.test(choiceNum)) {
          validationErrors.push({project_id: pid, event_key: ek, reason: 'invalid_choice_num'});
          continue;
        }
        const snap = store.getProjectSnapshot(pid);
        const inbox = snap?.inbox;
        let rawCard = null;
        for (const q of ['open_decisions', 'pending_completions']) {
          const hit = (Array.isArray(inbox?.[q]) ? inbox[q] : []).find(it => it?.event_key === ek);
          if (hit) { rawCard = hit; break; }
        }
        if (!rawCard) { validationErrors.push({project_id: pid, event_key: ek, reason: 'card_not_in_open_queues'}); continue; }

        const classified = classifyWebCard(rawCard, {inbox});
        if (classified.read_only) {
          validationErrors.push({project_id: pid, event_key: ek, reason: `read_only_card:${classified.read_only_reason}`});
          continue;
        }
        if (!expectedDigest || expectedDigest !== classified.presentation_digest) {
          validationErrors.push({project_id: pid, event_key: ek, reason: 'presentation_digest_mismatch'});
          continue;
        }
        const rawNote = typeof sel.note === 'string' && sel.note.trim() ? sel.note.trim() : null;
        if (rawNote && rawNote.length > 4000) {
          validationErrors.push({project_id: pid, event_key: ek, reason: 'note_too_long'});
          continue;
        }
        const question = choiceNum === 'question' || noteIsQuestion(rawNote, sel.note_mode);
        if (sel.parent_answer_id && !question) {
          validationErrors.push({project_id:pid,event_key:ek,reason:'invalid_question_context'});
          continue;
        }
        const recheck = snap.web_state?.rechecks?.[recheckKey(ek, expectedDigest)];
        if (!question && (sel.recheck_id ?? null) !== (recheck?.id ?? null)) {
          validationErrors.push({project_id:pid,event_key:ek,reason:'decision_recheck_required'});
          continue;
        }
        const about = choiceNum === 'question' ? sel.about_choice_num : choiceNum === 'custom' ? null : choiceNum;
        let opt, parent;
        if (question) {
          if (sel.parent_answer_id) {
            parent = allReplies(p,store).find(r => r.item_id === sel.parent_answer_id &&
              (!r.owner_thread_id || r.owner_thread_id===classified.routing.owner_thread_id) &&
              r.event_key === ek && r.presentation_digest === expectedDigest);
            if (!parent) {
              validationErrors.push({project_id: pid, event_key: ek, reason: 'invalid_question_context'});
              continue;
            }
          }
          if (!rawNote || (about != null && !classified.options.some(o => o.num === about))) {
            validationErrors.push({project_id: pid, event_key: ek, reason: 'invalid_question'});
            continue;
          }
          opt = {num: 'question', label: '提问'};
        } else if (choiceNum === 'custom') {
          if (!rawNote) {
            validationErrors.push({project_id: pid, event_key: ek, reason: 'custom_choice_requires_note'});
            continue;
          }
          opt = {num: 'custom', label: '自定义指令（见备注）'};
        } else {
          opt = classified.options.find(o => o.num === choiceNum);
          if (!opt) {
            validationErrors.push({project_id: pid, event_key: ek, reason: 'choice_out_of_range'});
            continue;
          }
        }
        if (!transport || !transport.isConfigured(p)) {
          validationErrors.push({project_id: pid, event_key: ek, reason: 'transport_not_configured'});
          continue;
        }
        if (!question && classified.has_bundled_routing_targets) {
          const bRes = resolveBundleChoice(classified.effective_display.routing_targets, opt.num, rawNote, {
            maintThreadId: classified.routing.owner_thread_id,
            hubThreadId: p.hub_thread_id
          });
          if (!bRes.ok) {
            validationErrors.push({project_id: pid, event_key: ek, reason: bRes.reason});
            continue;
          }
        }

        const list = byProject.get(pid) ?? [];
        if (list.some(x => x.event_key === ek)) {
          validationErrors.push({project_id: pid, event_key: ek, reason: 'duplicate_selection'});
          continue;
        }
        const rawDraft = !question && typeof sel.edited_draft === 'string' ? sel.edited_draft : null;
        if (rawDraft && rawDraft.length > 20000) {
          validationErrors.push({project_id: pid, event_key: ek, reason: 'edited_draft_too_long'});
          continue;
        }
        list.push({
          item_id: randomUUID(),
          event_key: ek,
          kind: classified.routing.kind,
          owner_thread_id: classified.routing.owner_thread_id,
          presentation_digest: classified.presentation_digest,
          expected_head_sha: rawCard.head_sha ?? rawCard.target_commit ?? null,
          expected_revision_ids: Array.isArray(rawCard.revision_ids) ? [...rawCard.revision_ids].sort() : null,
          choice_num: opt.num,
          ...(!question ? {recheck_supported:true} : {}),
          ...(!question && recheck ? {recheck_id:recheck.id} : {}),
          ...(question && about != null ? {about_choice_num: about} : {}),
          ...(parent ? {previous_answer: {item_id: parent.item_id, question: parent.question, tldr: parent.answer.tldr}} : {}),
          choice_label: opt.label,
          note: rawNote,
          edited_draft: rawDraft
        });
        byProject.set(pid, list);
      }

      if (validationErrors.length > 0) {
        const hasTransportErr = validationErrors.every(e => e.reason === 'transport_not_configured');
        const hasReadOnly = validationErrors.some(e => e.reason.startsWith('read_only_card'));
        sendJson(res, hasTransportErr ? 503 : (hasReadOnly ? 422 : 400), {error: 'validation_failed', details: validationErrors});
        return;
      }

      const batches = [];
      for (const [pid, items] of byProject.entries()) {
        const p = projectById.get(pid);
        const submissionId = randomUUID();
        const issuedMs = now();
        const delivered = store.deliveredAnswerKeys(pid);
        const payload = {
          schema_version: 1,
          submission_id: submissionId,
          project_id: p.project_id,
          hub_thread_id: p.hub_thread_id,
          issuer: 'workflow-command-center',
          key_id: signingKey.key_id,
          issued_at: new Date(issuedMs).toISOString(),
          expires_at: new Date(issuedMs + MAX_BATCH_LIFETIME_MS).toISOString(),
          ...(delivered.length ? {delivered_answers: delivered} : {}),
          items
        };
        const envelope = signWebBatch(payload, signingKey.private_key_pem);

        batches.push({submissionId, projectId: pid, hubThreadId: p.hub_thread_id, signedEnvelope: envelope,
          items, queueBinding: queueBinding(p, signingKey.key_id)});
      }
      let result;
      try {
        result = store.enqueueSubmissions(requestId, fingerprint, batches);
      } catch {
        sendJson(res, 503, {error: 'queue_write_failed'});
        return;
      }
      sendJson(res, result.ok ? 202 : 409, result);
      if (result.ok) queue.kick();
      return;
    }

    sendJson(res, 404, {error: 'not_found'});
  }

  const server = isHttps
    ? https.createServer({key: tls.keyPem, cert: tls.certPem}, handleRequest)
    : http.createServer(handleRequest);

  return {
    server,
    isHttps,
    refreshChats: () => progress.refresh(),
    drainSubmissions: () => queue.idle(),
    start() {
      return new Promise((resolvePromise, rejectPromise) => {
        server.once('error', rejectPromise);
        server.listen(port, host, () => {
          server.off('error', rejectPromise);
          queue.kick();
          const addr = server.address();
          resolvePromise({host: addr.address, port: addr.port, protocol: isHttps ? 'https' : 'http'});
        });
      });
    },
    stop() {
      queue.stopping = true;
      return new Promise(resolvePromise => server.close(() => resolvePromise()))
        .then(() => Promise.allSettled([queue.idle(), ...progress.inFlight.values()]));
    }
  };
}
