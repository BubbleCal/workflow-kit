import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {lintStandup} from '../guards/standup-lint.mjs';
import {t3Main} from '../t3/cli.mjs';

test('lintStandup passes synthetic dual-number claims, inline comma absolutes, Cold/Warm pairs, and static parameters', () => {
  const text = [
    '- **Merged · #101**: Deep-page EOF latency **4.0× faster (-75%, 80 ms -> 20 ms)**, shallow-page **1.5× faster (30 ms -> 20 ms)**, no-filter control `5.0 ms -> 5.1 ms`.',
    '- **Merged · #102**: Query latency dropped 50%, from 12 ms to 6 ms.',
    '- **Baseline**: Cold p95 `40 ms`, Warm p95 `10 ms` (`4.0×`).',
    '- Query latency was measured grouped by 95% selectivity.',
    '- **Bugfix**: Deduplicated warning logs.'
  ].join('\n');
  const res = lintStandup(text);
  assert.equal(res.ok, true);
  assert.equal(res.perf_items_checked, 5);
  assert.deepEqual(res.blockers, []);
  assert.deepEqual(res.warnings, []);
});

test('lintStandup blocks missing absolutes, missing relatives, cross-metric VM specs/upgrades, and unqualified CPU time', () => {
  const relOnly = lintStandup('- Opt: SIMD kernel gives `2.5×` / `+150%` REST QPS, `-45%` p50 latency.\n');
  assert.equal(relOnly.ok, false);
  assert.ok(relOnly.blockers.some(b => b.code === 'missing_absolute_before_after'));

  const absOnly = lintStandup('- Opt: Cold EOF latency improved from 120.0 ms to 45.0 ms.\n');
  assert.equal(absOnly.ok, false);
  assert.deepEqual(absOnly.blockers.map(b => b.code), ['missing_relative_percent_or_multiplier']);

  const vmSpec = lintStandup('- Query latency dropped 50% to 8 ms on a 16 GiB VM.\n');
  assert.equal(vmSpec.ok, false);
  assert.deepEqual(vmSpec.blockers.map(b => b.code), ['missing_absolute_before_after']);

  const vmUpgrade = lintStandup('- Query latency dropped 50% on a VM upgraded from 8 GiB to 16 GiB.\n');
  assert.equal(vmUpgrade.ok, false);
  assert.deepEqual(vmUpgrade.blockers.map(b => b.code), ['missing_absolute_before_after']);

  const vmMemUpgrade = lintStandup('- Query latency dropped 50% on a VM with memory upgraded from 8 GiB to 16 GiB.\n');
  assert.equal(vmMemUpgrade.ok, false);
  assert.deepEqual(vmMemUpgrade.blockers.map(b => b.code), ['missing_absolute_before_after']);

  const fellBy = lintStandup('- Query latency fell by 40%.\n');
  assert.equal(fellBy.ok, false);
  assert.deepEqual(fellBy.blockers.map(b => b.code), ['missing_absolute_before_after']);

  const cpu = lintStandup('- Opt: Process CPU time -40% (50 ms -> 30 ms).\n');
  assert.equal(cpu.ok, false);
  assert.deepEqual(cpu.blockers.map(b => b.code), ['unqualified_cpu_time_without_wall_clock_note']);
});

test('lintStandup checks multi-claim lines independently including and/but/alongside and opposite-missing halves', () => {
  const commaAnd = lintStandup('- Query latency fell from 12 ms to 6 ms (2×), and peak RSS dropped 40%.\n');
  assert.equal(commaAnd.ok, false);
  assert.deepEqual(commaAnd.blockers.map(b => b.code), ['missing_absolute_before_after']);
  assert.match(commaAnd.blockers[0].snippet, /RSS/);

  const noComma = lintStandup('- Query latency fell from 12 ms to 6 ms (2×) and peak RSS dropped 40%.\n');
  assert.equal(noComma.ok, false);
  assert.deepEqual(noComma.blockers.map(b => b.code), ['missing_absolute_before_after']);

  const butConjunction = lintStandup('- Query latency fell from 12 ms to 6 ms but throughput dropped 40%.\n');
  assert.equal(butConjunction.ok, false);
  assert.deepEqual(butConjunction.blockers.map(b => b.code), [
    'missing_relative_percent_or_multiplier',
    'missing_absolute_before_after'
  ]);

  const alongside = lintStandup('- Cold take 15× slower (2.0 -> 30.0 ms), alongside update (2.5×) and compaction (3.0×) regressions.\n');
  assert.equal(alongside.ok, false);
  assert.ok(alongside.blockers.every(b => b.code === 'missing_absolute_before_after'));
});

test('lintStandup warns on degenerate fixtures and unqualified >10x speedups and exposes CLI exit code 2', async t => {
  const text = '- Speedup: On non-resident mode with legacy v0 table, query latency improved 15× (-93.3%, 300 ms -> 20 ms).\n';
  const soft = lintStandup(text);
  assert.equal(soft.ok, true);
  assert.deepEqual(new Set(soft.warnings.map(w => w.code)), new Set([
    'non_default_or_degenerate_fixture',
    'extreme_multiplier_without_scope_caveat'
  ]));
  assert.equal(lintStandup(text, {strict: true}).ok, false);

  const dir = mkdtempSync(join(tmpdir(), 'wf-standup-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const f = join(dir, 'draft.md');
  writeFileSync(f, text);
  const prevCode = process.exitCode;
  try {
    process.exitCode = 0;
    let out;
    await t3Main(['lint-standup', '--file', f, '--strict'], {output: v => { out = v; }});
    assert.equal(out.ok, false);
    assert.equal(process.exitCode, 2);
  } finally {
    process.exitCode = prevCode;
  }
});
