import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {T3McpClient} from '../runtime/t3-transport.mjs';

const STATE_TTL_MS = 10 * 60 * 1000;

function sha256Base64Url(input) {
  return createHash('sha256').update(input).digest('base64url');
}

function sha256Hex(input) {
  return createHash('sha256').update(String(input)).digest('hex');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function validateMcpUrl(raw) {
  const u = new URL(String(raw ?? '').trim());
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/mcp' ||
      (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback))) {
    throw new Error('invalid_mcp_url');
  }
  return u.href;
}

export class T3OAuthManager {
  constructor({
    defaultMcpUrl = null,
    fetch: fetchImpl = globalThis.fetch,
    verifyClientFactory = null,
    onTokenIssued = null,
    now = () => Date.now()
  } = {}) {
    this.defaultMcpUrl = defaultMcpUrl ? validateMcpUrl(defaultMcpUrl) : null;
    this.fetch = fetchImpl;
    this.verifyClientFactory = verifyClientFactory;
    this.onTokenIssued = onTokenIssued;
    this.now = now;
    this.pending = new Map();
  }

  _prune() {
    const t = this.now();
    for (const [k, v] of this.pending.entries()) {
      if (v.expires_at <= t) this.pending.delete(k);
    }
  }

  async _fetchJson(url, opts = {}) {
    const resp = await this.fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      ...opts
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) {
      throw new Error(`oauth_http_${resp.status}`);
    }
    return data;
  }

  async start({mcpUrl, redirectUri, sessionToken}) {
    this._prune();
    const targetMcpUrl = validateMcpUrl(mcpUrl ?? this.defaultMcpUrl);
    const mcpOrigin = new URL(targetMcpUrl).origin;

    const prm = await this._fetchJson(`${mcpOrigin}/.well-known/oauth-protected-resource/mcp`);
    const resource = validateMcpUrl(prm.resource ?? targetMcpUrl);
    const authServer = Array.isArray(prm.authorization_servers) && prm.authorization_servers[0]
      ? String(prm.authorization_servers[0]).replace(/\/+$/, '')
      : mcpOrigin;

    const meta = await this._fetchJson(`${authServer}/.well-known/oauth-authorization-server`);
    if (!meta.authorization_endpoint || !meta.token_endpoint || !meta.registration_endpoint) {
      throw new Error('oauth_metadata_incomplete');
    }

    const scope = 'orchestration:read orchestration:operate';
    const reg = await this._fetchJson(meta.registration_endpoint, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        client_name: 'Workflow Command Center',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope
      })
    });
    if (!reg.client_id) throw new Error('oauth_registration_missing_client_id');

    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = sha256Base64Url(codeVerifier);
    const state = randomBytes(24).toString('base64url');
    const expiresAt = this.now() + STATE_TTL_MS;

    this.pending.set(state, {
      client_id: reg.client_id,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
      resource,
      issuer: meta.issuer ?? authServer,
      token_endpoint: meta.token_endpoint,
      session_hash: sha256Hex(sessionToken),
      expires_at: expiresAt
    });

    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', reg.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', scope);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', resource);

    return {
      authorize_url: authUrl.href,
      state,
      expires_at: new Date(expiresAt).toISOString()
    };
  }

  async complete({code, state, iss, sessionToken}) {
    this._prune();
    if (typeof code !== 'string' || !code.trim() || typeof state !== 'string' || !state.trim()) {
      throw new Error('oauth_missing_code_or_state');
    }
    const rec = this.pending.get(state);
    if (!rec) throw new Error('oauth_invalid_or_expired_state');
    // Consume single-use state immediately before any network call.
    this.pending.delete(state);

    if (!safeEqual(rec.session_hash, sha256Hex(sessionToken))) {
      throw new Error('oauth_session_mismatch');
    }
    if (iss && String(iss).trim() !== rec.issuer) {
      throw new Error('oauth_issuer_mismatch');
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: code.trim(),
      redirect_uri: rec.redirect_uri,
      client_id: rec.client_id,
      code_verifier: rec.code_verifier,
      resource: rec.resource
    });

    const tok = await this._fetchJson(rec.token_endpoint, {
      method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: body.toString()
    });
    const accessToken = typeof tok.access_token === 'string' ? tok.access_token.trim() : '';
    if (!accessToken) throw new Error('oauth_missing_access_token');

    // Verify live token usability with a read-only orchestrator_capabilities check.
    const client = this.verifyClientFactory
      ? this.verifyClientFactory({url: rec.resource, token: accessToken, allow_writes: false})
      : new T3McpClient({url: rec.resource, token: accessToken, allow_writes: false, timeout_ms: 15_000});
    await client.call('orchestrator_capabilities', {});

    if (this.onTokenIssued) {
      await this.onTokenIssued({url: rec.resource, token: accessToken});
    }
    return {ok: true, url: rec.resource};
  }
}
