#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {generateSigningKeypair} from '../t3/web-decision-batch.mjs';
import {createCommandCenterServer} from './server.mjs';
import {CommandCenterStore, isValidPassword} from './store.mjs';
import {reconcileInvalidProjectConfigs, syncAllProjects} from './sync.mjs';
import {T3OAuthManager} from './t3-oauth.mjs';
import {CommandCenterTransport} from './transport.mjs';
import {getInFlightWaitingSyncPromises, syncAllWaitingThreads} from './waiting-monitor.mjs';

const args = process.argv.slice(2);
const cmd = args[0];
const opt = name => {
  const i = args.indexOf('--' + name);
  return i < 0 ? undefined : args[i + 1];
};

const dataDir = resolve(opt('data-dir') ?? join(homedir(), '.workflow-command-center'));
const dbPath = join(dataDir, 'state.sqlite');
const configPath = join(dataDir, 'config.json');
const signingKeyPath = join(dataDir, 'signing-key.pem');
const signingPubPath = join(dataDir, 'signing-pub.json');
const tlsDir = join(dataDir, 'tls');
const tlsKeyPath = join(tlsDir, 'server.key');
const tlsCertPath = join(tlsDir, 'server.crt');

function ensureTlsCert({hostname = 'localhost', lanIp = '127.0.0.1'} = {}) {
  mkdirSync(tlsDir, {recursive: true, mode: 0o700});
  if (existsSync(tlsKeyPath) && existsSync(tlsCertPath)) return {created: false};
  const hostLower = hostname.toLowerCase();
  const san = [`DNS:${hostname}`];
  if (hostLower !== hostname) san.push(`DNS:${hostLower}`);
  san.push('DNS:localhost', 'IP:127.0.0.1');
  if (lanIp && lanIp !== '127.0.0.1') san.push(`IP:${lanIp}`);
  // Use RSA-2048 + SHA-256 + 397-day validity + standard X.509 v3 serverAuth extensions
  // so macOS LibreSSL never emits RFC 5480-invalid explicit EC curve parameters (which
  // trigger Chrome ERR_SSL_PROTOCOL_ERROR on TLS 1.3).
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256',
    '-keyout', tlsKeyPath,
    '-out', tlsCertPath,
    '-days', '397',
    '-nodes',
    '-subj', `/CN=${hostname}`,
    '-addext', 'basicConstraints=CA:FALSE',
    '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment',
    '-addext', 'extendedKeyUsage=serverAuth',
    '-addext', `subjectAltName=${san.join(',')}`
  ], {stdio: 'pipe'});
  chmodSync(tlsKeyPath, 0o600);
  chmodSync(tlsCertPath, 0o644);
  return {created: true};
}

if (cmd === 'init') {
  mkdirSync(dataDir, {recursive: true, mode: 0o700});
  let keyInfo;
  if (existsSync(signingKeyPath) && existsSync(signingPubPath)) {
    keyInfo = JSON.parse(readFileSync(signingPubPath, 'utf8'));
  } else {
    const kp = generateSigningKeypair();
    writeFileSync(signingKeyPath, kp.private_key_pem, {mode: 0o600});
    keyInfo = {key_id: kp.key_id, public_key_pem: kp.public_key_pem, issuer: 'workflow-command-center'};
    writeFileSync(signingPubPath, JSON.stringify(keyInfo, null, 2) + '\n', {mode: 0o600});
  }
  const hostname = opt('hostname') ?? 'localhost';
  const lanIp = opt('lan-ip') ?? '127.0.0.1';
  const port = Number(opt('port') ?? 8760);
  const tlsRes = ensureTlsCert({hostname, lanIp});
  if (!existsSync(configPath)) {
    writeFileSync(configPath, JSON.stringify({
      schema_version: 1,
      host: '0.0.0.0',
      port,
      allowed_origins: [
        `https://${hostname}:${port}`,
        `https://${lanIp}:${port}`,
        `https://localhost:${port}`,
        `https://127.0.0.1:${port}`
      ],
      sync_interval_ms: 20_000,
      waiting_sync_interval_ms: 60_000,
      t3_mcp: {
        url: 'http://127.0.0.1:3773/mcp',
        token_file: join(dataDir, 't3-mcp-token')
      },
      projects: []
    }, null, 2) + '\n', {mode: 0o600});
  }
  console.log(JSON.stringify({
    initialized: true,
    data_dir: dataDir,
    key_id: keyInfo.key_id,
    public_key_file: signingPubPath,
    tls_cert: tlsCertPath,
    tls_created: tlsRes.created,
    config_file: configPath
  }, null, 2));
  process.exit(0);
}

if (cmd === 'set-password') {
  const useGenerate = args.includes('--generate');
  const useStdin = args.includes('--stdin');
  const outFile = opt('out-file');
  const revokeFlag = args.includes('--revoke-sessions')
    ? true
    : (args.includes('--keep-sessions') ? false : null);
  let password = '';
  if (useGenerate && useStdin) {
    throw Error('Pass either --generate or --stdin, not both');
  } else if (useGenerate) {
    password = randomBytes(24).toString('base64url');
  } else if (useStdin) {
    password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  } else {
    throw Error('Usage: set-password [--data-dir <dir>] (--generate | --stdin) [--out-file <path>] [--revoke-sessions|--keep-sessions]');
  }
  if (!isValidPassword(password)) {
    throw Error('Password must have at least 12 non-whitespace characters (max 1024)');
  }
  let resolvedOut = null;
  if (outFile) {
    // Write `--out-file` atomically BEFORE committing the password rotation to SQLite so a
    // file-write failure can never lock the operator out of a newly generated password.
    resolvedOut = resolve(outFile);
    const tmpOut = `${resolvedOut}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpOut, password + '\n', {mode: 0o600});
    chmodSync(tmpOut, 0o600);
    renameSync(tmpOut, resolvedOut);
  }
  const store = new CommandCenterStore(dbPath);
  const res = store.setPassword(password, {revokeSessions: revokeFlag});
  store.close();
  if (resolvedOut) {
    console.log(JSON.stringify({...res, out_file: resolvedOut}, null, 2));
  } else if (useGenerate) {
    console.log(JSON.stringify({...res, password}, null, 2));
  } else {
    console.log(JSON.stringify(res, null, 2));
  }
  process.exit(0);
}

if (cmd === 'revoke-sessions') {
  const store = new CommandCenterStore(dbPath);
  const res = store.revokeAllSessions();
  store.close();
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (cmd === 'serve') {
  if (!existsSync(configPath)) throw Error(`Missing ${configPath}; run "init" first`);
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  const signingKey = existsSync(signingKeyPath) && existsSync(signingPubPath)
    ? {key_id: JSON.parse(readFileSync(signingPubPath, 'utf8')).key_id, private_key_pem: readFileSync(signingKeyPath, 'utf8')}
    : null;
  const tls = existsSync(tlsKeyPath) && existsSync(tlsCertPath)
    ? {keyPem: readFileSync(tlsKeyPath, 'utf8'), certPem: readFileSync(tlsCertPath, 'utf8')}
    : null;

  const store = new CommandCenterStore(dbPath);
  const recovery = store.recoverOnStartup();
  const transport = new CommandCenterTransport({t3McpConfig: cfg.t3_mcp ?? null});
  const tokenFilePath = cfg.t3_mcp?.token_file ?? join(dataDir, 't3-mcp-token');
  const defaultOauthMcpUrl = cfg.t3_oauth?.mcp_url ?? cfg.t3_mcp?.url ?? null;
  const oauthManager = defaultOauthMcpUrl ? new T3OAuthManager({
    defaultMcpUrl: defaultOauthMcpUrl,
    onTokenIssued: async ({url, token}) => {
      const tmpTok = `${tokenFilePath}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmpTok, token + '\n', {mode: 0o600});
      renameSync(tmpTok, tokenFilePath);
      const nextT3Mcp = {url, token_file: tokenFilePath};
      cfg.t3_mcp = nextT3Mcp;
      const tmpCfg = `${configPath}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmpCfg, JSON.stringify(cfg, null, 2) + '\n', {mode: 0o600});
      renameSync(tmpCfg, configPath);
      transport.t3McpConfig = nextT3Mcp;
    }
  }) : null;
  const srv = createCommandCenterServer({
    host: opt('host') ?? cfg.host ?? '0.0.0.0',
    port: Number(opt('port') ?? cfg.port ?? 8760),
    tls,
    allowedOrigins: cfg.allowed_origins ?? [],
    projects: cfg.projects ?? [],
    signingKey,
    store,
    transport,
    oauthManager
  });

  // Immediately fail-closed any misconfigured projects (e.g. omitted instance_dir / project_id)
  // AND complete the initial policy/inbox sync BEFORE accepting HTTP traffic!
  reconcileInvalidProjectConfigs(cfg.projects ?? [], store);

  const doSync = async () => {
    await syncAllProjects(cfg.projects ?? [], store).catch(() => {});
    // Share the existing project refresh cadence. No background sends.
    srv.refreshChats().catch(() => {});
  };
  const doWaitingSync = () => syncAllWaitingThreads(cfg.projects ?? [], store, transport).catch(() => {});
  await doSync();

  const info = await srv.start();
  console.log(JSON.stringify({started: true, ...info, recovery, projects: (cfg.projects ?? []).length}));

  // Fire initial waiting-thread scan asynchronously so startup stays instant
  doWaitingSync();
  const intervalMs = Math.max(5_000, Number(cfg.sync_interval_ms ?? 20_000));
  const timer = setInterval(doSync, intervalMs);
  timer.unref();
  const waitingIntervalMs = Math.max(15_000, Number(cfg.waiting_sync_interval_ms ?? 60_000));
  const waitingTimer = setInterval(doWaitingSync, waitingIntervalMs);
  waitingTimer.unref();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(timer);
    clearInterval(waitingTimer);
    await srv.stop();
    const pending = getInFlightWaitingSyncPromises();
    if (pending.length > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise(r => setTimeout(r, 5_000))
      ]);
    }
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} else {
  console.log(JSON.stringify({
    commands: [
      'init [--data-dir <dir>] [--hostname <host>] [--lan-ip <ip>] [--port 8760]',
      'set-password [--data-dir <dir>] (--generate | --stdin) [--out-file <path>] [--revoke-sessions|--keep-sessions]',
      'revoke-sessions [--data-dir <dir>]',
      'serve [--data-dir <dir>] [--host 0.0.0.0] [--port 8760]'
    ]
  }, null, 2));
}
