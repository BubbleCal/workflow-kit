import {existsSync, mkdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, extname, join, posix, relative, resolve, sep} from 'node:path';
import {spawn, spawnSync} from 'node:child_process';

const DEFAULT_BASE = 'origin/main';
const DEFAULT_MAX_CRATES = 6;
const DEFAULT_MAX_SLOTS = 2;
const DEFAULT_JOBS = 4;
const DEFAULT_LOCK_DIR = '/tmp';
const DEFAULT_LOCK_TIMEOUT_SEC = 1800;
const TAIL_LINES = 40;
const TAIL_CHARS = 4000;
const FLOCK_BUSY_EXIT = 200;

const RUST_BUILD_INPUT_SUFFIXES = new Set([
  '.rs', '.proto', '.fbs', '.capnp', '.wit', '.pest', '.lalrpop',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.S', '.asm'
]);
const CROSS_CRATE_SCHEMA_SUFFIXES = new Set([
  '.proto', '.fbs', '.capnp', '.wit', '.pest', '.lalrpop', '.idl'
]);
const QUOTED_LITERAL_RE = /"([^"\r\n]+)"/g;
const NON_BUILD_DOC_SUFFIXES = new Set([
  '.md', '.rst', '.txt', '.py', '.png', '.svg', '.jpg', '.jpeg', '.gif'
]);

const PYTHON_FLOCK_EXEC_SHIM = [
  'import fcntl, os, sys',
  'lock_path = sys.argv[1]',
  'cmd = sys.argv[2:]',
  'fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o666)',
  'try:',
  '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  'except BlockingIOError:',
  '    os.close(fd)',
  `    sys.exit(${FLOCK_BUSY_EXIT})`,
  'os.set_inheritable(fd, True)',
  'os.execvp(cmd[0], cmd)'
].join('\n');

const PYTHON_FLOCK_HOLD_SHIM = [
  'import fcntl, os, sys',
  'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o666)',
  'try:',
  '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  'except BlockingIOError:',
  '    os.close(fd)',
  `    sys.exit(${FLOCK_BUSY_EXIT})`,
  'print("LOCKED", flush=True)',
  'sys.stdin.read()'
].join('\n');

function sleepMs(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.ceil(ms));
}

function tail(text) {
  if (!text) return '';
  const lines = String(text).split(/\r?\n/).slice(-TAIL_LINES);
  return lines.join('\n').slice(-TAIL_CHARS);
}

function findExecutable(name, env = process.env) {
  const envPath = env.PATH ?? '';
  for (const dir of envPath.split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function gitRun(cwd, args) {
  const res = spawnSync('git', ['-C', String(cwd), ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (res.error) {
    throw new Error(`git ${args.join(' ')} failed to execute: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${detail}`);
  }
  return res.stdout;
}

function globMatch(str, pattern) {
  const cleanPat = String(pattern).replace(/\/+$/, '');
  if (!cleanPat) return false;
  if (str === cleanPat) return true;
  const escaped = cleanPat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(str);
}

function parseQuotedArray(sectionText, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm');
  const m = sectionText.match(re);
  if (!m) return null;
  const out = [];
  const itemRe = /"([^"]+)"|'([^']+)'/g;
  let hit;
  while ((hit = itemRe.exec(m[1])) !== null) {
    out.push(hit[1] ?? hit[2]);
  }
  return out;
}

function parseCargoToml(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }
  const stripped = raw.replace(/^\s*#.*$/gm, '');
  const sections = {};
  let current = '';
  for (const line of stripped.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (header) {
      current = header[1].trim();
      if (!(current in sections)) sections[current] = '';
    } else if (current) {
      sections[current] += `${line}\n`;
    }
  }
  const out = {};
  if (typeof sections.package === 'string') {
    const m = sections.package.match(/^\s*name\s*=\s*"([^"]+)"/m);
    if (m) out.package = {name: m[1].trim()};
  }
  if (typeof sections.workspace === 'string') {
    out.workspace = {
      members: parseQuotedArray(sections.workspace, 'members'),
      exclude: parseQuotedArray(sections.workspace, 'exclude') ?? []
    };
  }
  return out;
}

function toPosixRel(fromDir, toPath) {
  const rel = relative(fromDir, toPath);
  if (!rel || rel === '.') return '.';
  return rel.split(sep).join(posix.sep);
}

function isNonBuildDocFile(rel) {
  const baseName = posix.basename(rel).toUpperCase();
  if (baseName.startsWith('README') || baseName.startsWith('LICENSE') || baseName.startsWith('CHANGELOG')) {
    return true;
  }
  return NON_BUILD_DOC_SUFFIXES.has(extname(rel).toLowerCase());
}

function locateCrateAndWorkspace(root, rel) {
  const baseName = posix.basename(rel);
  const fullPath = resolve(root, rel);
  if (fullPath !== root && !fullPath.startsWith(root + sep)) {
    return {packageName: null, packageDir: null, workspaceDir: null, hitWorkspaceManifest: false};
  }
  let cur = dirname(fullPath);
  let packageName = null;
  let packageDir = null;
  let workspaceDir = null;
  let hitWorkspaceManifest = false;

  while (true) {
    const cargoToml = join(cur, 'Cargo.toml');
    if (existsSync(cargoToml)) {
      const parsed = parseCargoToml(cargoToml);
      if (packageName === null && parsed.package?.name) {
        packageName = parsed.package.name;
        packageDir = cur;
      }
      if (parsed.workspace) {
        if (baseName === 'Cargo.toml' && fullPath === cargoToml) {
          hitWorkspaceManifest = true;
        }
        if (packageDir && packageDir !== cur) {
          const relPkg = toPosixRel(cur, packageDir);
          const excludes = parsed.workspace.exclude ?? [];
          const members = parsed.workspace.members;
          const isExcluded = excludes.some(pat => {
            const p = String(pat).replace(/\/+$/, '');
            return relPkg === p || relPkg.startsWith(`${p}/`) || globMatch(relPkg, p);
          });
          const inMembers = !Array.isArray(members) || members.length === 0
            ? true
            : members.some(pat => globMatch(relPkg, pat));
          if (!isExcluded && inMembers) {
            workspaceDir = cur;
          }
        } else {
          workspaceDir = cur;
        }
      }
    }
    if (cur === root) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return {
    packageName,
    packageDir,
    workspaceDir: packageName ? (workspaceDir ?? packageDir) : workspaceDir,
    hitWorkspaceManifest
  };
}

function findCrossCrateBuildRsConsumers(root, schemaRelPaths) {
  if (!schemaRelPaths.length) return [];
  const schemaFull = schemaRelPaths.map(rel => resolve(root, rel));
  const tracked = spawnSync('git', ['-C', root, 'ls-files', '*build.rs'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).stdout || '';
  const untracked = spawnSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '*build.rs'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).stdout || '';
  const buildRsFiles = Array.from(new Set(
    `${tracked}\n${untracked}`.split(/\r?\n/).map(s => s.trim()).filter(s => s.endsWith('build.rs'))
  )).sort();

  const consumers = [];
  for (const rel of buildRsFiles) {
    const fullBuild = resolve(root, rel);
    if (!existsSync(fullBuild)) continue;
    let text;
    try { text = readFileSync(fullBuild, 'utf8'); } catch { continue; }
    const buildDir = dirname(fullBuild);
    let matched = false;
    QUOTED_LITERAL_RE.lastIndex = 0;
    let m;
    while ((m = QUOTED_LITERAL_RE.exec(text)) !== null) {
      const lit = m[1];
      if (/\s/.test(lit) || (!lit.includes('/') && !lit.includes('.'))) continue;
      const resolved = resolve(buildDir, lit);
      for (const target of schemaFull) {
        if (resolved === target) {
          matched = true;
          break;
        }
        try {
          if (statSync(resolved).isDirectory() && target.startsWith(resolved + sep)) {
            matched = true;
            break;
          }
        } catch {}
      }
      if (matched) break;
    }
    if (matched) {
      const loc = locateCrateAndWorkspace(root, rel);
      if (loc.packageName && loc.workspaceDir) {
        consumers.push({workspace: toPosixRel(root, loc.workspaceDir), crate: loc.packageName});
      }
    }
  }
  return consumers;
}

export function detectAffectedTargets(repoRoot, base = DEFAULT_BASE) {
  const root = resolve(repoRoot);
  gitRun(root, ['rev-parse', '--verify', `${base}^{commit}`]);

  const changed = new Set();
  const deleted = new Set();
  const committed = gitRun(root, ['diff', '--name-status', `${base}...HEAD`]);
  const staged = gitRun(root, ['diff', '--name-status', '--cached']);
  const unstaged = gitRun(root, ['diff', '--name-status']);
  const untracked = gitRun(root, ['ls-files', '--others', '--exclude-standard']);

  for (const block of [committed, staged, unstaged]) {
    for (const line of block.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const status = parts[0];
      if ((status.startsWith('R') || status.startsWith('C')) && parts.length >= 3) {
        changed.add(parts[2]);
        if (status.startsWith('R')) deleted.add(parts[1]);
      } else if (parts.length >= 2) {
        if (status === 'D') deleted.add(parts[1]);
        else changed.add(parts[1]);
      }
    }
  }
  for (const line of untracked.split(/\r?\n/)) {
    const rel = line.trim();
    if (rel) changed.add(rel);
  }

  const uncommittedPresent = Boolean(staged.trim() || unstaged.trim() || untracked.trim());
  const allTouched = Array.from(new Set([...changed, ...deleted])).sort();

  const workspaceCrates = new Map();
  let workspaceManifestChanged = false;
  let rustFilesChanged = false;
  const changedSchemaFiles = [];

  for (const rel of allTouched) {
    const baseName = posix.basename(rel);
    const suffix = extname(rel);
    const isRs = suffix === '.rs';
    if (isRs) rustFilesChanged = true;
    if (CROSS_CRATE_SCHEMA_SUFFIXES.has(suffix)) changedSchemaFiles.push(rel);

    const isDirectRustTrigger =
      RUST_BUILD_INPUT_SUFFIXES.has(suffix) ||
      baseName === 'Cargo.toml' ||
      baseName === 'Cargo.lock' ||
      baseName === 'build.rs';
    if (!isDirectRustTrigger && isNonBuildDocFile(rel)) continue;

    const loc = locateCrateAndWorkspace(root, rel);
    if (loc.hitWorkspaceManifest) workspaceManifestChanged = true;
    if (baseName === 'Cargo.lock' && loc.packageName === null) {
      workspaceManifestChanged = true;
      continue;
    }
    const hasBuildScript = Boolean(loc.packageDir && existsSync(join(loc.packageDir, 'build.rs')));
    if (loc.packageName && loc.workspaceDir && (isDirectRustTrigger || hasBuildScript)) {
      const wsRel = toPosixRel(root, loc.workspaceDir);
      if (!workspaceCrates.has(wsRel)) workspaceCrates.set(wsRel, new Set());
      workspaceCrates.get(wsRel).add(loc.packageName);
    }
  }

  for (const consumer of findCrossCrateBuildRsConsumers(root, changedSchemaFiles)) {
    if (!workspaceCrates.has(consumer.workspace)) workspaceCrates.set(consumer.workspace, new Set());
    workspaceCrates.get(consumer.workspace).add(consumer.crate);
  }

  const pythonFiles = Array.from(changed)
    .filter(rel => rel.endsWith('.py') && existsSync(resolve(root, rel)))
    .sort();

  const workspaces = Array.from(workspaceCrates.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([workspace, crates]) => ({workspace, crates: Array.from(crates).sort()}));

  const totalCrates = workspaces.reduce((sum, w) => sum + w.crates.length, 0);

  return {
    changed_files: Array.from(changed).sort(),
    deleted_files: Array.from(deleted).sort(),
    uncommitted_present: uncommittedPresent,
    rust_files_changed: rustFilesChanged,
    workspace_manifest_changed: workspaceManifestChanged,
    workspaces,
    total_crates: totalCrates,
    python_files: pythonFiles
  };
}

function buildFlockExecCommand(lockPath, cmd, env = process.env) {
  const flockBin = findExecutable('flock', env);
  if (flockBin) {
    return {bin: flockBin, args: ['-n', '-E', String(FLOCK_BUSY_EXIT), '--', lockPath, ...cmd]};
  }
  const pyBin = findExecutable('python3', env);
  if (pyBin) {
    return {bin: pyBin, args: ['-c', PYTHON_FLOCK_EXEC_SHIM, lockPath, ...cmd]};
  }
  throw new Error('Neither flock nor python3 is available in PATH to enforce kernel-managed cargo slot locks.');
}

function tryAcquireHoldProcess(pyBin, lockPath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(pyBin, ['-c', PYTHON_FLOCK_HOLD_SHIM, lockPath], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let settled = false;
    let out = '';
    child.stdout.on('data', chunk => {
      out += chunk.toString('utf8');
      if (!settled && out.includes('LOCKED')) {
        settled = true;
        resolvePromise({acquired: true, child});
      }
    });
    child.once('error', err => {
      if (!settled) {
        settled = true;
        rejectPromise(err);
      }
    });
    child.once('exit', code => {
      if (!settled) {
        settled = true;
        if (code === FLOCK_BUSY_EXIT) resolvePromise({acquired: false, child: null});
        else rejectPromise(new Error(`flock holder exited unexpectedly with code ${code}`));
      }
    });
  });
}

export async function withCargoSlot(lockDir, fn, {maxSlots = DEFAULT_MAX_SLOTS, timeoutSec = DEFAULT_LOCK_TIMEOUT_SEC} = {}) {
  if (!Number.isInteger(maxSlots) || maxSlots < 1) {
    throw new Error('--max-slots must be an integer >= 1');
  }
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
    throw new Error('--lock-timeout must be a finite number >= 0');
  }
  const lockRoot = resolve(lockDir);
  mkdirSync(lockRoot, {recursive: true});
  const pyBin = findExecutable('python3');
  if (!pyBin) {
    throw new Error('python3 is required for withCargoSlot kernel flock locking.');
  }
  const startMs = Date.now();
  const deadlineMs = startMs + timeoutSec * 1000;
  let delayMs = 50;

  while (true) {
    for (let slot = 0; slot < maxSlots; slot++) {
      const lockPath = join(lockRoot, `workflow-pre-push-cargo-slot-${slot}.lock`);
      const attempt = await tryAcquireHoldProcess(pyBin, lockPath);
      if (!attempt.acquired) continue;
      const waitMs = Date.now() - startMs;
      const holder = attempt.child;
      try {
        return await fn({slot, lock_path: lockPath, lock_wait_ms: waitMs});
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) {
          try { holder.stdin.end(); } catch {}
          await new Promise(r => holder.once('exit', r));
        }
      }
    }
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for a bounded cargo build slot (max_slots=${maxSlots}, lock_dir=${lockRoot}).`);
    }
    await new Promise(r => setTimeout(r, Math.min(delayMs, Math.max(10, remaining))));
    delayMs = Math.min(500, Math.ceil(delayMs * 1.5));
  }
}

function runStepUnderCargoSlot(lockDir, step, {maxSlots = DEFAULT_MAX_SLOTS, timeoutSec = DEFAULT_LOCK_TIMEOUT_SEC} = {}) {
  const lockRoot = resolve(lockDir);
  mkdirSync(lockRoot, {recursive: true});
  const startMs = Date.now();
  const deadlineMs = startMs + timeoutSec * 1000;
  let delayMs = 50;
  const stepEnv = {...process.env, ...(step.env ?? {})};

  while (true) {
    for (let slot = 0; slot < maxSlots; slot++) {
      const lockPath = join(lockRoot, `workflow-pre-push-cargo-slot-${slot}.lock`);
      const wrapped = buildFlockExecCommand(lockPath, step.cmd, stepEnv);
      const started = Date.now();
      const proc = spawnSync(wrapped.bin, wrapped.args, {
        cwd: step.cwd,
        env: stepEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      });
      if (proc.status === FLOCK_BUSY_EXIT && !proc.error) {
        continue;
      }
      const durationMs = Date.now() - started;
      const waitMs = started - startMs;
      const slotInfo = {slot, lock_path: lockPath, lock_wait_ms: waitMs};
      if (proc.error) {
        return {
          slotInfo,
          record: {
            name: step.name,
            category: step.category,
            cmd: step.cmd,
            cwd: step.cwd,
            ok: false,
            exit_code: 127,
            duration_ms: durationMs,
            stdout_tail: '',
            stderr_tail: proc.error.message
          }
        };
      }
      const ok = proc.status === 0;
      const record = {
        name: step.name,
        category: step.category,
        cmd: step.cmd,
        cwd: step.cwd,
        ok,
        exit_code: proc.status ?? 1,
        duration_ms: durationMs
      };
      if (!ok) {
        record.stdout_tail = tail(proc.stdout);
        record.stderr_tail = tail(proc.stderr);
      }
      return {slotInfo, record};
    }

    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for a bounded cargo build slot (max_slots=${maxSlots}, lock_dir=${lockRoot}).`);
    }
    sleepMs(Math.min(delayMs, Math.max(10, remaining)));
    delayMs = Math.min(500, Math.ceil(delayMs * 1.5));
  }
}

export function buildPrePushPlan(repoRoot, targets, base = DEFAULT_BASE, {
  jobs = DEFAULT_JOBS,
  skipDoc = false,
  skipPython = false,
  which = findExecutable,
  env = process.env
} = {}) {
  const root = resolve(repoRoot);
  const steps = [];
  const warnings = [];

  const envWrapper = env.RUSTC_WRAPPER || null;
  const sccachePath = envWrapper || which('sccache');
  const sccacheAuto = Boolean(!envWrapper && sccachePath);
  const baseCargoEnv = {CARGO_BUILD_JOBS: String(jobs)};
  if (sccachePath) baseCargoEnv.RUSTC_WRAPPER = sccachePath;

  const moduleSizeScript = join(root, 'ci', 'check_module_size.py');
  if (targets.rust_files_changed && existsSync(moduleSizeScript)) {
    steps.push({
      name: 'check-module-sizes',
      category: 'static',
      cmd: ['python3', 'ci/check_module_size.py', base, 'HEAD'],
      cwd: root,
      env: {},
      needs_cargo_slot: false
    });
    if (targets.uncommitted_present) {
      warnings.push('uncommitted_changes_present: check_module_size.py inspects committed HEAD vs base; commit before final push check.');
    }
  }

  if (targets.python_files.length > 0 && !skipPython) {
    const ruffBin = which('ruff');
    if (ruffBin) {
      steps.push({
        name: 'python-ruff-check',
        category: 'python',
        cmd: [ruffBin, 'check', '--', ...targets.python_files],
        cwd: root,
        env: {},
        needs_cargo_slot: false
      });
      steps.push({
        name: 'python-ruff-format-check',
        category: 'python',
        cmd: [ruffBin, 'format', '--check', '--', ...targets.python_files],
        cwd: root,
        env: {},
        needs_cargo_slot: false
      });
    } else {
      warnings.push('python_ruff_unavailable: skipped ruff check/format for changed .py files.');
    }
  }

  if (targets.workspaces.length === 0 && targets.workspace_manifest_changed) {
    warnings.push('only_workspace_manifest_changed: no specific crate files changed; skipping full --workspace build per local guardrail.');
  }

  for (const wsEntry of targets.workspaces) {
    const wsDir = wsEntry.workspace === '.' ? root : resolve(root, wsEntry.workspace);
    const manifest = join(wsDir, 'Cargo.toml');
    const fmtCmd = ['cargo', 'fmt', '--manifest-path', manifest];
    for (const crate of wsEntry.crates) fmtCmd.push('-p', crate);
    fmtCmd.push('--check');

    steps.push({
      name: `cargo-fmt:${wsEntry.workspace}`,
      category: 'rust-fmt',
      cmd: fmtCmd,
      cwd: wsDir,
      env: {},
      needs_cargo_slot: false
    });

    for (const crate of wsEntry.crates) {
      steps.push({
        name: `cargo-check:${crate}`,
        category: 'rust-check',
        cmd: ['cargo', 'check', '--manifest-path', manifest, '-p', crate, '--tests'],
        cwd: wsDir,
        env: {...baseCargoEnv},
        needs_cargo_slot: true
      });
      steps.push({
        name: `cargo-clippy:${crate}`,
        category: 'rust-clippy',
        cmd: ['cargo', 'clippy', '--manifest-path', manifest, '-p', crate, '--no-deps', '--tests', '--', '-D', 'warnings'],
        cwd: wsDir,
        env: {...baseCargoEnv},
        needs_cargo_slot: true
      });
      if (!skipDoc) {
        steps.push({
          name: `cargo-doc:${crate}`,
          category: 'rust-doc',
          cmd: ['cargo', 'doc', '--manifest-path', manifest, '--no-deps', '-p', crate],
          cwd: wsDir,
          env: {...baseCargoEnv, RUSTDOCFLAGS: '-D warnings'},
          needs_cargo_slot: true
        });
      }
    }
  }

  return {
    steps,
    warnings,
    cargo_build_jobs: jobs,
    sccache_path: sccachePath,
    sccache_auto_enabled: sccacheAuto
  };
}

function runStep(step) {
  const started = Date.now();
  const proc = spawnSync(step.cmd[0], step.cmd.slice(1), {
    cwd: step.cwd,
    env: {...process.env, ...(step.env ?? {})},
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const durationMs = Date.now() - started;
  if (proc.error) {
    return {
      name: step.name,
      category: step.category,
      cmd: step.cmd,
      cwd: step.cwd,
      ok: false,
      exit_code: 127,
      duration_ms: durationMs,
      stdout_tail: '',
      stderr_tail: proc.error.message
    };
  }
  const ok = proc.status === 0;
  const rec = {
    name: step.name,
    category: step.category,
    cmd: step.cmd,
    cwd: step.cwd,
    ok,
    exit_code: proc.status ?? 1,
    duration_ms: durationMs
  };
  if (!ok) {
    rec.stdout_tail = tail(proc.stdout);
    rec.stderr_tail = tail(proc.stderr);
  }
  return rec;
}

export function runPrePush({
  cwd = '.',
  base = DEFAULT_BASE,
  maxCrates = DEFAULT_MAX_CRATES,
  maxSlots = DEFAULT_MAX_SLOTS,
  jobs = DEFAULT_JOBS,
  lockDir = DEFAULT_LOCK_DIR,
  lockTimeoutSec = DEFAULT_LOCK_TIMEOUT_SEC,
  skipDoc = false,
  skipPython = false,
  dryRun = false
} = {}) {
  if (!Number.isInteger(maxCrates) || maxCrates < 1) throw new Error('--max-crates must be an integer >= 1');
  if (!Number.isInteger(maxSlots) || maxSlots < 1) throw new Error('--max-slots must be an integer >= 1');
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error('--jobs must be an integer >= 1');
  if (!Number.isFinite(lockTimeoutSec) || lockTimeoutSec < 0) throw new Error('--lock-timeout must be a finite number >= 0');

  const workDir = resolve(cwd);
  if (!existsSync(workDir)) throw new Error(`Working directory does not exist: ${workDir}`);
  const repoRoot = resolve(gitRun(workDir, ['rev-parse', '--show-toplevel']).trim());
  const targets = detectAffectedTargets(repoRoot, base);

  if (targets.total_crates > maxCrates) {
    return {
      ok: false,
      dry_run: Boolean(dryRun),
      error: `Detected ${targets.total_crates} affected Rust crates, exceeding safety cap (--max-crates ${maxCrates}); never run --workspace locally.`,
      repo_root: repoRoot,
      base,
      max_crates: maxCrates,
      workspaces: targets.workspaces,
      total_crates: targets.total_crates,
      planned_steps: [],
      executed_steps: []
    };
  }

  const plan = buildPrePushPlan(repoRoot, targets, base, {jobs, skipDoc, skipPython});
  const result = {
    ok: true,
    dry_run: Boolean(dryRun),
    repo_root: repoRoot,
    base,
    workspaces: targets.workspaces,
    total_crates: targets.total_crates,
    python_files: targets.python_files,
    uncommitted_present: targets.uncommitted_present,
    cargo_build_jobs: plan.cargo_build_jobs,
    sccache_path: plan.sccache_path,
    sccache_auto_enabled: plan.sccache_auto_enabled,
    max_slots: maxSlots,
    slot_info: null,
    warnings: plan.warnings,
    planned_steps: plan.steps.map(s => ({
      name: s.name,
      category: s.category,
      cmd: s.cmd,
      cwd: s.cwd,
      needs_cargo_slot: s.needs_cargo_slot
    })),
    executed_steps: [],
    total_duration_ms: 0
  };

  if (dryRun || plan.steps.length === 0) return result;

  const startedAll = Date.now();
  const staticSteps = plan.steps.filter(s => !s.needs_cargo_slot);
  const cargoSteps = plan.steps.filter(s => s.needs_cargo_slot);
  let failed = null;

  for (const step of staticSteps) {
    const rec = runStep(step);
    result.executed_steps.push(rec);
    if (!rec.ok) {
      failed = rec;
      break;
    }
  }

  if (!failed && cargoSteps.length > 0) {
    for (const step of cargoSteps) {
      const {slotInfo, record} = runStepUnderCargoSlot(lockDir, step, {maxSlots, timeoutSec: lockTimeoutSec});
      if (!result.slot_info) result.slot_info = slotInfo;
      result.executed_steps.push(record);
      if (!record.ok) {
        failed = record;
        break;
      }
    }
  }

  result.total_duration_ms = Date.now() - startedAll;
  if (failed) {
    result.ok = false;
    result.failed_step = failed.name;
    result.error = `Pre-push check failed at ${failed.name} (exit ${failed.exit_code}).`;
  }
  return result;
}

export {PYTHON_FLOCK_HOLD_SHIM};
