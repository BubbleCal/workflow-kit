import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildPrePushPlan, detectAffectedTargets, PYTHON_FLOCK_HOLD_SHIM, runPrePush, withCargoSlot} from '../guards/pre-push.mjs';
import {t3Main} from '../t3/cli.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {encoding: 'utf8', stdio: 'pipe'}).trim();
}

function initRepo(root) {
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test User');
}

test('pre-push detects workspace crates, excluded standalone crates, deleted rs files, and module-size gate', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-prepush-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  initRepo(root);

  writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core", "crates/io"]\nexclude = ["bindings/py"]\n');
  mkdirSync(join(root, 'crates/core/src'), {recursive: true});
  writeFileSync(join(root, 'crates/core/Cargo.toml'), '[package]\nname = "demo-core"\n');
  writeFileSync(join(root, 'crates/core/src/lib.rs'), 'mod old;\n');
  writeFileSync(join(root, 'crates/core/src/old.rs'), 'pub fn dead() {}\n');

  mkdirSync(join(root, 'bindings/py/src'), {recursive: true});
  writeFileSync(join(root, 'bindings/py/Cargo.toml'), '[package]\nname = "demo-py"\n');
  writeFileSync(join(root, 'bindings/py/src/lib.rs'), 'pub fn py() {}\n');

  mkdirSync(join(root, 'ci'), {recursive: true});
  writeFileSync(join(root, 'ci/check_module_size.py'), 'import sys; sys.exit(0)\n');

  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  git(root, 'branch', 'base-ref');

  unlinkSync(join(root, 'crates/core/src/old.rs'));
  writeFileSync(join(root, 'bindings/py/src/lib.rs'), 'pub fn py() { let _ = 1; }\n');
  writeFileSync(join(root, 'bindings/py/helper.py'), 'x = 1\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'touch crates');

  let out;
  const prevCode = process.exitCode;
  try {
    process.exitCode = 0;
    await t3Main(['pre-push', '--cwd', root, '--base', 'base-ref', '--dry-run'], {output: v => { out = v; }});
    assert.equal(process.exitCode, 0);
  } finally {
    process.exitCode = prevCode;
  }

  assert.equal(out.ok, true);
  assert.equal(out.dry_run, true);
  assert.equal(out.total_crates, 2);
  assert.deepEqual(out.workspaces, [
    {workspace: '.', crates: ['demo-core']},
    {workspace: 'bindings/py', crates: ['demo-py']}
  ]);
  assert.deepEqual(out.python_files, ['bindings/py/helper.py']);
  const names = out.planned_steps.map(s => s.name);
  assert.ok(names.includes('check-module-sizes'));
  assert.ok(names.includes('cargo-fmt:.'));
  assert.ok(names.includes('cargo-check:demo-core'));
  assert.ok(names.includes('cargo-clippy:demo-core'));
  assert.ok(names.includes('cargo-doc:demo-core'));
  assert.ok(names.includes('cargo-check:demo-py'));
  for (const step of out.planned_steps) {
    assert.ok(!step.cmd.includes('--workspace'), `must never invoke --workspace: ${step.cmd.join(' ')}`);
    if (step.category === 'rust-clippy') {
      assert.ok(step.cmd.includes('--no-deps'), `cargo-clippy must include --no-deps: ${step.cmd.join(' ')}`);
    }
  }
});

test('pre-push detects standalone crate Cargo.lock and build.rs codegen inputs (proto)', t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-prepush-inputs-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  initRepo(root);

  writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["crates/protos"]\nexclude = ["bindings/py"]\n');
  writeFileSync(join(root, 'Cargo.lock'), '# ws lock v1\n');
  mkdirSync(join(root, 'bindings/py/src'), {recursive: true});
  writeFileSync(join(root, 'bindings/py/Cargo.toml'), '[package]\nname = "demo-py"\n');
  writeFileSync(join(root, 'bindings/py/Cargo.lock'), '# py lock v1\n');
  writeFileSync(join(root, 'bindings/py/src/lib.rs'), 'pub fn a() {}\n');

  mkdirSync(join(root, 'crates/protos/protos'), {recursive: true});
  mkdirSync(join(root, 'crates/protos/src'), {recursive: true});
  writeFileSync(join(root, 'crates/protos/Cargo.toml'), '[package]\nname = "demo-protos"\n');
  writeFileSync(join(root, 'crates/protos/build.rs'), 'fn main() {}\n');
  writeFileSync(join(root, 'crates/protos/protos/query.proto'), 'syntax = "proto3";\n');
  writeFileSync(join(root, 'crates/protos/src/lib.rs'), 'pub fn p() {}\n');

  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  git(root, 'branch', 'base-ref');

  // 1) Standalone bindings/py/Cargo.lock -> detects demo-py
  writeFileSync(join(root, 'bindings/py/Cargo.lock'), '# py lock v2\n');
  const tLock = detectAffectedTargets(root, 'base-ref');
  assert.deepEqual(tLock.workspaces, [{workspace: 'bindings/py', crates: ['demo-py']}]);
  writeFileSync(join(root, 'bindings/py/Cargo.lock'), '# py lock v1\n');

  // 2) Proto input under build.rs crate -> detects demo-protos
  writeFileSync(join(root, 'crates/protos/protos/query.proto'), 'syntax = "proto3";\nmessage Ping {}\n');
  const tProto = detectAffectedTargets(root, 'base-ref');
  assert.deepEqual(tProto.workspaces, [{workspace: '.', crates: ['demo-protos']}]);
  assert.equal(tProto.rust_files_changed, false);
  writeFileSync(join(root, 'crates/protos/protos/query.proto'), 'syntax = "proto3";\n');

  // 3) Virtual workspace root Cargo.lock alone -> workspace_manifest_changed, 0 crates
  writeFileSync(join(root, 'Cargo.lock'), '# ws lock v2\n');
  const tWs = detectAffectedTargets(root, 'base-ref');
  assert.deepEqual(tWs.workspaces, []);
  assert.equal(tWs.workspace_manifest_changed, true);
});

test('pre-push detects cross-crate build.rs consumer of shared protobuf schema', t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-prepush-proto-consumer-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  initRepo(root);

  mkdirSync(join(root, 'services/rust/shared-protos/protos'), {recursive: true});
  mkdirSync(join(root, 'services/rust/shared-protos/src'), {recursive: true});
  writeFileSync(join(root, 'services/rust/Cargo.toml'), '[workspace]\nmembers = ["shared-protos"]\n');
  writeFileSync(join(root, 'services/rust/shared-protos/Cargo.toml'), '[package]\nname = "shared-protos"\n');
  writeFileSync(join(root, 'services/rust/shared-protos/build.rs'), 'fn main() {}\n');
  writeFileSync(join(root, 'services/rust/shared-protos/protos/object_read.proto'), 'syntax = "proto3";\n');
  writeFileSync(join(root, 'services/rust/shared-protos/src/lib.rs'), 'pub fn p() {}\n');

  mkdirSync(join(root, 'services/fs_client/src'), {recursive: true});
  writeFileSync(join(root, 'services/fs_client/Cargo.toml'), '[package]\nname = "fs-client"\n');
  writeFileSync(
    join(root, 'services/fs_client/build.rs'),
    'fn main() { const PROTO: &str = "../rust/shared-protos/protos/object_read.proto"; let _ = PROTO; }\n'
  );
  writeFileSync(join(root, 'services/fs_client/src/lib.rs'), 'pub fn c() {}\n');

  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  git(root, 'branch', 'base-ref');

  writeFileSync(
    join(root, 'services/rust/shared-protos/protos/object_read.proto'),
    'syntax = "proto3";\nmessage ReadObjectRequest { string key = 1; }\n'
  );
  const targets = detectAffectedTargets(root, 'base-ref');
  assert.deepEqual(targets.workspaces, [
    {workspace: 'services/fs_client', crates: ['fs-client']},
    {workspace: 'services/rust', crates: ['shared-protos']}
  ]);
});

test('pre-push enforces max-crates cap and propagates static step failure', t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-prepush-cap-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  initRepo(root);

  writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["a", "b", "c"]\n');
  for (const c of ['a', 'b', 'c']) {
    mkdirSync(join(root, c, 'src'), {recursive: true});
    writeFileSync(join(root, c, 'Cargo.toml'), `[package]\nname = "pkg-${c}"\n`);
    writeFileSync(join(root, c, 'src/lib.rs'), 'pub fn f() {}\n');
  }
  mkdirSync(join(root, 'ci'), {recursive: true});
  writeFileSync(join(root, 'ci/check_module_size.py'), 'import sys; print("too big", file=sys.stderr); sys.exit(1)\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  git(root, 'branch', 'base-ref');

  for (const c of ['a', 'b', 'c']) {
    writeFileSync(join(root, c, 'src/lib.rs'), 'pub fn f() { let _ = 1; }\n');
  }
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'modify 3 crates');

  const capRes = runPrePush({cwd: root, base: 'base-ref', maxCrates: 2, dryRun: true});
  assert.equal(capRes.ok, false);
  assert.match(capRes.error, /exceeding safety cap/);

  const failRes = runPrePush({cwd: root, base: 'base-ref', maxCrates: 6, lockDir: root});
  assert.equal(failRes.ok, false);
  assert.equal(failRes.failed_step, 'check-module-sizes');
  assert.match(failRes.executed_steps[0].stderr_tail, /too big/);
});

test('withCargoSlot bounds concurrent cross-process slots and recovers immediately after SIGKILL', async t => {
  const lockDir = mkdtempSync(join(tmpdir(), 'wf-prepush-slots-'));
  t.after(() => rmSync(lockDir, {recursive: true, force: true}));

  const spawnHolder = slot => new Promise((resolvePromise, rejectPromise) => {
    const lockPath = join(lockDir, `workflow-pre-push-cargo-slot-${slot}.lock`);
    const child = spawn('python3', ['-c', PYTHON_FLOCK_HOLD_SHIM, lockPath], {stdio: ['pipe', 'pipe', 'pipe']});
    child.stdout.once('data', () => resolvePromise(child));
    child.once('error', rejectPromise);
  });

  const p0 = await spawnHolder(0);
  const p1 = await spawnHolder(1);
  try {
    await assert.rejects(
      () => withCargoSlot(lockDir, () => {}, {maxSlots: 2, timeoutSec: 0.12}),
      /Timed out waiting for a bounded cargo build slot/
    );

    p1.kill('SIGKILL');
    await new Promise(r => p1.once('exit', r));

    const acquired = await withCargoSlot(lockDir, async info => {
      // While inside withCargoSlot, both slot 0 (p0) and slot 1 (this holder) MUST be locked!
      await assert.rejects(
        () => withCargoSlot(lockDir, () => {}, {maxSlots: 2, timeoutSec: 0.1}),
        /Timed out waiting for a bounded cargo build slot/
      );
      return info;
    }, {maxSlots: 2, timeoutSec: 2});
    assert.equal(acquired.slot, 1);
  } finally {
    for (const proc of [p0, p1]) {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await new Promise(r => proc.once('exit', r));
      }
    }
  }
});

test('cargo slot remains held when verifier is SIGKILLed while child cargo process survives', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'wf-prepush-survive-'));
  t.after(() => rmSync(tmp, {recursive: true, force: true}));
  const root = join(tmp, 'repo');
  const lockDir = join(tmp, 'locks');
  const fakeBin = join(tmp, 'bin');
  const pidFile = join(tmp, 'child.pid');
  mkdirSync(root, {recursive: true});
  mkdirSync(lockDir, {recursive: true});
  mkdirSync(fakeBin, {recursive: true});
  initRepo(root);

  writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["a"]\n');
  mkdirSync(join(root, 'a/src'), {recursive: true});
  writeFileSync(join(root, 'a/Cargo.toml'), '[package]\nname = "pkg-a"\n');
  writeFileSync(join(root, 'a/src/lib.rs'), 'pub fn x() {}\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  git(root, 'branch', 'base-ref');
  writeFileSync(join(root, 'a/src/lib.rs'), 'pub fn x() { let _ = 1; }\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'edit');

  const fakeCargo = join(fakeBin, 'cargo');
  writeFileSync(fakeCargo, `#!/bin/sh\nif [ "$1" = "fmt" ]; then exit 0; fi\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 30\n`);
  chmodSync(fakeCargo, 0o755);

  const cliPath = join(process.cwd(), 'workflow.mjs');
  const env = {...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}`};
  const verifier = spawn(
    process.execPath,
    [cliPath, 't3', 'pre-push', '--cwd', root, '--base', 'base-ref', '--max-slots', '1', '--lock-dir', lockDir, '--skip-doc'],
    {env, stdio: ['ignore', 'pipe', 'pipe']}
  );

  let childPid = null;
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8').trim()) {
      if (Date.now() > deadline) throw new Error('fake cargo did not start in time');
      await new Promise(r => setTimeout(r, 50));
    }
    childPid = Number(readFileSync(pidFile, 'utf8').trim());

    // SIGKILL only the verifier; surviving fake cargo still owns the kernel flock fd!
    verifier.kill('SIGKILL');
    await new Promise(r => verifier.once('exit', r));
    process.kill(childPid, 0); // confirm surviving child is still alive

    await assert.rejects(
      () => withCargoSlot(lockDir, () => {}, {maxSlots: 1, timeoutSec: 0.15}),
      /Timed out waiting for a bounded cargo build slot/
    );

    // Once surviving child exits, slot unlocks immediately
    process.kill(childPid, 'SIGKILL');
    childPid = null;
    await new Promise(r => setTimeout(r, 100));
    const acquired = await withCargoSlot(lockDir, info => info, {maxSlots: 1, timeoutSec: 2});
    assert.equal(acquired.slot, 0);
  } finally {
    if (verifier.exitCode === null && verifier.signalCode === null) {
      verifier.kill('SIGKILL');
      await new Promise(r => verifier.once('exit', r));
    }
    if (childPid !== null) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  }
});

test('buildPrePushPlan auto-enables sccache when unset and respects jobs setting', () => {
  const plan = buildPrePushPlan('/tmp/fake-repo', {
    rust_files_changed: true,
    uncommitted_present: false,
    workspace_manifest_changed: false,
    workspaces: [{workspace: '.', crates: ['demo']}],
    python_files: []
  }, 'origin/main', {
    jobs: 4,
    which: name => (name === 'sccache' ? '/usr/local/bin/sccache' : null),
    env: {}
  });
  assert.equal(plan.sccache_auto_enabled, true);
  assert.equal(plan.sccache_path, '/usr/local/bin/sccache');
  const checkStep = plan.steps.find(s => s.name === 'cargo-check:demo');
  assert.equal(checkStep.env.RUSTC_WRAPPER, '/usr/local/bin/sccache');
  assert.equal(checkStep.env.CARGO_BUILD_JOBS, '4');
});

test('detectAffectedTargets handles nested workspace layouts cleanly', t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-prepush-nested-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  initRepo(root);
  mkdirSync(join(root, 'services/rust/engine/src'), {recursive: true});
  writeFileSync(join(root, 'services/rust/Cargo.toml'), '[workspace]\nmembers = ["engine"]\n');
  writeFileSync(join(root, 'services/rust/engine/Cargo.toml'), '[package]\nname = "svc-engine"\n');
  writeFileSync(join(root, 'services/rust/engine/src/lib.rs'), 'pub fn a() {}\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  git(root, 'branch', 'base-ref');
  writeFileSync(join(root, 'services/rust/engine/src/lib.rs'), 'pub fn a() { let _ = 1; }\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'update');

  const targets = detectAffectedTargets(root, 'base-ref');
  assert.deepEqual(targets.workspaces, [{workspace: 'services/rust', crates: ['svc-engine']}]);
});
