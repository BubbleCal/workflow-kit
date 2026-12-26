import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {
  allocateDigestSlot,
  finalizeDigestSlot,
  nextLogicalSlot,
  parseLogicalSlot,
  publishGateDigestSlot
} from '../t3/digest-slot.mjs';

const WORKFLOW_CLI = fileURLToPath(new URL('../workflow.mjs', import.meta.url));

function makePool(t, poolId, cap, specs) {
  const base = mkdtempSync(join(tmpdir(), `digest-pool-${poolId}-`));
  const lockDir = join(base, 'locks');
  mkdirSync(lockDir, {recursive: true});
  t.after(() => rmSync(base, {recursive: true, force: true}));
  const roots = {};
  for (const s of specs) {
    const r = join(base, s.id);
    mkdirSync(join(r, 'services', 'hub-digest', 'events'), {recursive: true});
    mkdirSync(join(r, 'services', 'hub-digest', 'editions'), {recursive: true});
    roots[s.id] = r;
  }
  for (const s of specs) {
    const peers = specs.filter(p => p.id !== s.id).map(p => ({id: p.id, root: roots[p.id]}));
    writeFileSync(join(roots[s.id], 'services', 'hub-digest', 'policy.json'), JSON.stringify({
      project_id: s.id,
      host_pool_id: poolId,
      host_pool_cap: cap,
      delivery_offset_minutes: s.offset ?? 0,
      min_spacing_seconds: s.spacing ?? 180,
      slot_expiry_minutes: s.expiry ?? 90,
      host_pool_peers: peers
    }, null, 2));
  }
  return {base, lockDir, roots};
}

function writeEvents(root, items) {
  writeFileSync(join(root, 'services', 'hub-digest', 'events', 'queue.json'), JSON.stringify({items}, null, 2));
}

function mkItems(prefix, count, baseIso, stepMinutes = 1, priority = 2) {
  const start = Date.parse(baseIso);
  return Array.from({length: count}, (_, i) => ({
    event_key: `${prefix}:item:${i + 1}`,
    priority_rank: priority,
    received_at: new Date(start + i * stepMinutes * 60_000).toISOString()
  }));
}

function runProjectSlot({root, slot, ranked, now, lockDir, publishedAt = null}) {
  const alloc = allocateDigestSlot({instanceRoot: root, slot, ranked, now, lockDir});
  if (!alloc.allow_publish) return {alloc, gate: null, fin: null};
  const gate = publishGateDigestSlot({instanceRoot: root, slot, now, lockDir});
  if (!gate.allow_publish) return {alloc, gate, fin: null};
  const fin = finalizeDigestSlot({
    instanceRoot: root, slot, status: 'delivered',
    publishedAt: publishedAt ?? now, now, lockDir
  });
  return {alloc, gate, fin};
}

test('parseLogicalSlot and nextLogicalSlot validate YYYYMMDD-1000|1800 in Asia/Shanghai', () => {
  const p = parseLogicalSlot('20261226-1000');
  assert.equal(p.iso, '2026-12-26T10:00:00+08:00');
  assert.equal(nextLogicalSlot('20261226-1000'), '20261226-1800');
  assert.equal(nextLogicalSlot('20261226-1800'), '20261227-1000');
  assert.equal(nextLogicalSlot('20261231-1800'), '20270101-1000');
  assert.throws(() => parseLogicalSlot('20261226-1005'));
  assert.throws(() => parseLogicalSlot('20260230-1000'));
});

test('2 nonempty hostA projects share pool_cap=3 in both normal and delayed reverse order (2 + 1 = 3)', t => {
  for (const reverse of [false, true]) {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const alphaItems = mkItems('alpha', 4, '2026-12-26T09:00:00+08:00');
    const betaItems = mkItems('beta', 4, '2026-12-26T09:10:00+08:00');
    writeEvents(roots.alpha, alphaItems);
    writeEvents(roots.beta, betaItems);
    const slot = '20261226-1000';
    // before_window check for beta at 10:02
    assert.equal(allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: betaItems, now: '2026-12-26T10:02:00+08:00', lockDir
    }).status, 'before_window');

    if (!reverse) {
      const r1 = runProjectSlot({root: roots.alpha, slot, ranked: alphaItems, now: '2026-12-26T10:00:00+08:00', lockDir});
      const r2 = runProjectSlot({root: roots.beta, slot, ranked: betaItems, now: '2026-12-26T10:05:00+08:00', lockDir});
      assert.equal(r1.alloc.allocated_cap, 2);
      assert.equal(r2.alloc.allocated_cap, 1);
      assert.equal(r1.alloc.allocated_cap + r2.alloc.allocated_cap, 3);
      assert.equal(r1.alloc.rearm_next_slot, true);
      assert.equal(r2.alloc.rearm_next_slot, true);
    } else {
      // beta runs at 10:05 BEFORE delayed alpha at 10:09
      const r2 = runProjectSlot({root: roots.beta, slot, ranked: betaItems, now: '2026-12-26T10:05:00+08:00', lockDir});
      const r1 = runProjectSlot({root: roots.alpha, slot, ranked: alphaItems, now: '2026-12-26T10:09:00+08:00', lockDir});
      assert.equal(r2.alloc.allocated_cap, 1);
      assert.equal(r1.alloc.allocated_cap, 2);
      assert.equal(r1.alloc.allocated_cap + r2.alloc.allocated_cap, 3);
    }
  }
});

test('persistent multi-item backlog fairness (R3 counterexample): 3 host-b projects with pool_cap=2 never starve', t => {
  const {lockDir, roots} = makePool(t, 'host-b', 2, [
    {id: 'P1', offset: 10},
    {id: 'P2', offset: 15},
    {id: 'P3', offset: 20}
  ]);
  // Persistent 6-item backlogs at 09:00-05, 09:10-15, 09:20-25
  const items = {
    P1: mkItems('p1', 6, '2026-12-26T09:00:00+08:00'),
    P2: mkItems('p2', 6, '2026-12-26T09:10:00+08:00'),
    P3: mkItems('p3', 6, '2026-12-26T09:20:00+08:00')
  };
  for (const id of ['P1', 'P2', 'P3']) writeEvents(roots[id], items[id]);

  const slots = [
    ['20261226-1000', '2026-12-26T10:10:00+08:00', '2026-12-26T10:15:00+08:00', '2026-12-26T10:20:00+08:00'],
    ['20261226-1800', '2026-12-26T18:10:00+08:00', '2026-12-26T18:15:00+08:00', '2026-12-26T18:20:00+08:00'],
    ['20261227-1000', '2026-12-27T10:10:00+08:00', '2026-12-27T10:15:00+08:00', '2026-12-27T10:20:00+08:00'],
    ['20261227-1800', '2026-12-27T18:10:00+08:00', '2026-12-27T18:15:00+08:00', '2026-12-27T18:20:00+08:00']
  ];
  const servedBySlot = [];
  for (const [slot, t1, t2, t3] of slots) {
    const r1 = runProjectSlot({root: roots.P1, slot, ranked: items.P1, now: t1, lockDir});
    const r2 = runProjectSlot({root: roots.P2, slot, ranked: items.P2, now: t2, lockDir});
    const r3 = runProjectSlot({root: roots.P3, slot, ranked: items.P3, now: t3, lockDir});
    const total = r1.alloc.allocated_cap + r2.alloc.allocated_cap + r3.alloc.allocated_cap;
    assert(total <= 2, `slot ${slot} exceeded pool cap: ${total}`);
    servedBySlot.push({
      P1: r1.alloc.allocated_cap,
      P2: r2.alloc.allocated_cap,
      P3: r3.alloc.allocated_cap
    });
  }
  // Slot 1: P1 & P2 served, P3 deferred (missed=1)
  assert.deepEqual(servedBySlot[0], {P1: 1, P2: 1, P3: 0});
  // Slot 2: P3 MUST be served (beats both P1 & P2!)
  assert.equal(servedBySlot[1].P3, 1);
  // Every project is served at least once in every consecutive pair of normal editions
  for (let i = 0; i < servedBySlot.length - 1; i++) {
    for (const id of ['P1', 'P2', 'P3']) {
      assert(servedBySlot[i][id] + servedBySlot[i + 1][id] >= 1, `${id} starved across slots ${i}..${i + 1}`);
    }
  }
});

test('consecutive operational blocking reaches (P1=0, P2=1, P3=2) in Slot 3 and prior awaiting_readback does not block next slot', t => {
  const {lockDir, roots} = makePool(t, 'host-b', 2, [
    {id: 'P1', offset: 10},
    {id: 'P2', offset: 15},
    {id: 'P3', offset: 20}
  ]);
  const items = {
    P1: mkItems('p1', 6, '2026-12-26T09:00:00+08:00'),
    P2: mkItems('p2', 6, '2026-12-26T09:10:00+08:00'),
    P3: mkItems('p3', 6, '2026-12-26T09:20:00+08:00')
  };
  for (const id of ['P1', 'P2', 'P3']) writeEvents(roots[id], items[id]);

  // Slot 1: P1 served (leave in awaiting_readback to ALSO verify prior awaiting_readback does not block Slot 2!), P2 served, P3 deferred -> P3=1
  const s1 = '20261226-1000';
  const s1p1Alloc = allocateDigestSlot({instanceRoot: roots.P1, slot: s1, ranked: items.P1, now: '2026-12-26T10:10:00+08:00', lockDir});
  assert.equal(s1p1Alloc.allocated_cap, 1);
  assert.equal(publishGateDigestSlot({instanceRoot: roots.P1, slot: s1, now: '2026-12-26T10:10:00+08:00', lockDir}).allow_publish, true);
  assert.equal(finalizeDigestSlot({instanceRoot: roots.P1, slot: s1, status: 'awaiting_readback', now: '2026-12-26T10:10:05+08:00', lockDir}).ok, true);
  // Note: P2 runs in Slot 2 below even while P1 stays awaiting_readback in Slot 1; finish Slot 1 cleanly first:
  // First finalize P1 to delivered for Slot 1? No — test P2 & P3 in Slot 1 with P1 delivered, then test awaiting_readback in Slot 1 vs Slot 2 separately:
  assert.equal(finalizeDigestSlot({instanceRoot: roots.P1, slot: s1, status: 'delivered', publishedAt: '2026-12-26T10:10:05+08:00', now: '2026-12-26T10:10:06+08:00', lockDir}).ok, true);
  const s1p2 = runProjectSlot({root: roots.P2, slot: s1, ranked: items.P2, now: '2026-12-26T10:15:00+08:00', lockDir});
  assert.equal(s1p2.alloc.allocated_cap, 1);
  const s1p3 = runProjectSlot({root: roots.P3, slot: s1, ranked: items.P3, now: '2026-12-26T10:20:00+08:00', lockDir});
  assert.equal(s1p3.alloc.status, 'deferred_pool_cap'); // P3 missed=1

  // Slot 2: P2 runs at 18:15 (P3=1 & P1=0,09:00 beat P2=0,09:10 -> P2 misses -> P2=1!)
  // Then P1 runs late at 18:18 and delivers at 18:18:00 (P1=0)
  // Then P3 runs at 18:20:00 (120s < 180s -> deferred_spacing -> P3=2!)
  const s2 = '20261226-1800';
  const s2p2 = runProjectSlot({root: roots.P2, slot: s2, ranked: items.P2, now: '2026-12-26T18:15:00+08:00', lockDir});
  assert.equal(s2p2.alloc.status, 'deferred_pool_cap');
  const s2p1 = runProjectSlot({
    root: roots.P1, slot: s2, ranked: items.P1,
    now: '2026-12-26T18:18:00+08:00', publishedAt: '2026-12-26T18:18:00+08:00', lockDir
  });
  assert.equal(s2p1.alloc.allocated_cap, 1);
  const s2p3 = runProjectSlot({root: roots.P3, slot: s2, ranked: items.P3, now: '2026-12-26T18:20:00+08:00', lockDir});
  assert.equal(s2p3.alloc.allocated_cap, 1);
  assert.equal(s2p3.gate.allow_publish, false);
  assert.equal(s2p3.gate.status, 'deferred_spacing');
  assert.equal(s2p3.gate.defer_reason, 'wait_spacing');

  // Slot 3 starts with exact (P1=0, P2=1, P3=2): P3 (2) takes 1st grant, P2 (1) takes 2nd grant, P1 (0) defers!
  const s3 = '20261227-1000';
  const s3p1 = runProjectSlot({root: roots.P1, slot: s3, ranked: items.P1, now: '2026-12-27T10:10:00+08:00', lockDir});
  assert.equal(s3p1.alloc.consecutive_missed_grants, 0);
  assert.equal(s3p1.alloc.status, 'deferred_pool_cap');

  const s3p2 = runProjectSlot({root: roots.P2, slot: s3, ranked: items.P2, now: '2026-12-27T10:15:00+08:00', lockDir});
  assert.equal(s3p2.alloc.consecutive_missed_grants, 1);
  assert.equal(s3p2.alloc.allocated_cap, 1);

  const s3p3 = runProjectSlot({root: roots.P3, slot: s3, ranked: items.P3, now: '2026-12-27T10:20:00+08:00', lockDir});
  assert.equal(s3p3.alloc.consecutive_missed_grants, 2);
  assert.equal(s3p3.alloc.allocated_cap, 1);

  // Verify a peer left in awaiting_readback in Slot 3 does NOT block siblings in Slot 4!
  const s4 = '20261227-1800';
  const s3p3Path = join(roots.P3, 'services', 'hub-digest', 'editions', `${s3}.json`);
  const s3p3Receipt = JSON.parse(readFileSync(s3p3Path, 'utf8'));
  writeFileSync(s3p3Path, JSON.stringify({...s3p3Receipt, status: 'awaiting_readback'}, null, 2));
  const s4p1 = runProjectSlot({root: roots.P1, slot: s4, ranked: items.P1, now: '2026-12-27T18:10:00+08:00', lockDir});
  assert.equal(s4p1.alloc.allocated_cap, 1);
  assert.equal(s4p1.gate.allow_publish, true);
});

test('all 5 projects nonempty with 6 items each publish global total == 5 (3 + 2), with receipt dedup', t => {
  const hostA = makePool(t, 'hostA', 3, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  const hostB = makePool(t, 'host-b', 2, [
    {id: 'gamma', offset: 10},
    {id: 'delta', offset: 15},
    {id: 'epsilon', offset: 20}
  ]);
  const slot = '20261226-1000';
  const data = {
    alpha: mkItems('alpha', 6, '2026-12-26T08:00:00+08:00'),
    beta: mkItems('beta', 6, '2026-12-26T08:10:00+08:00'),
    gamma: mkItems('gamma', 6, '2026-12-26T08:20:00+08:00'),
    delta: mkItems('delta', 6, '2026-12-26T08:30:00+08:00'),
    epsilon: mkItems('epsilon', 6, '2026-12-26T08:40:00+08:00')
  };
  writeEvents(hostA.roots.alpha, data.alpha);
  writeEvents(hostA.roots.beta, data.beta);
  writeEvents(hostB.roots.gamma, data.gamma);
  writeEvents(hostB.roots.delta, data.delta);
  writeEvents(hostB.roots.epsilon, data.epsilon);

  const alpha = runProjectSlot({root: hostA.roots.alpha, slot, ranked: data.alpha, now: '2026-12-26T10:00:00+08:00', lockDir: hostA.lockDir});
  const beta = runProjectSlot({root: hostA.roots.beta, slot, ranked: data.beta, now: '2026-12-26T10:05:00+08:00', lockDir: hostA.lockDir});
  const gamma = runProjectSlot({root: hostB.roots.gamma, slot, ranked: data.gamma, now: '2026-12-26T10:10:00+08:00', lockDir: hostB.lockDir});
  const delta = runProjectSlot({root: hostB.roots.delta, slot, ranked: data.delta, now: '2026-12-26T10:15:00+08:00', lockDir: hostB.lockDir});
  const epsilon = runProjectSlot({root: hostB.roots.epsilon, slot, ranked: data.epsilon, now: '2026-12-26T10:20:00+08:00', lockDir: hostB.lockDir});

  const hostASum = alpha.alloc.allocated_cap + beta.alloc.allocated_cap;
  const miniSum = gamma.alloc.allocated_cap + delta.alloc.allocated_cap + epsilon.alloc.allocated_cap;
  assert.equal(hostASum, 3);
  assert.equal(miniSum, 2);
  assert.equal(hostASum + miniSum, 5);
  assert.equal(epsilon.alloc.rearm_next_slot, true);

  // Receipt dedup: in next slot, alpha's already-delivered selected_keys are excluded!
  const next = nextLogicalSlot(slot);
  const alphaNext = allocateDigestSlot({
    instanceRoot: hostA.roots.alpha, slot: next, ranked: data.alpha,
    now: '2026-12-26T18:00:00+08:00', lockDir: hostA.lockDir
  });
  for (const prevKey of alpha.alloc.selected_keys) {
    assert.equal(alphaNext.selected_keys.includes(prevKey), false);
  }
});

test('corrupt or unreadable peer receipt fails closed (blocked_peer_unreadable)', t => {
  const {lockDir, roots} = makePool(t, 'hostA', 3, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  const slot = '20261226-1000';
  writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'editions', `${slot}.json`), '{not valid json');
  const res = allocateDigestSlot({
    instanceRoot: roots.beta, slot, ranked: mkItems('beta', 2, '2026-12-26T09:00:00+08:00'),
    now: '2026-12-26T10:05:00+08:00', lockDir
  });
  assert.equal(res.allow_publish, false);
  assert.equal(res.status, 'blocked_peer_unreadable');
  assert.equal(res.allocated_cap, 0);
  assert.equal(res.rearm_next_slot, true);
});

test('interleaving #1: in-flight peer deferral (A finishes at 10:05:10 after B checks at 10:05:00; B runs at 18:05)', t => {
  const {lockDir, roots} = makePool(t, 'hostA', 3, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  const alphaItems = mkItems('alpha', 3, '2026-12-26T09:00:00+08:00');
  const betaItems = mkItems('beta', 3, '2026-12-26T09:10:00+08:00');
  writeEvents(roots.alpha, alphaItems);
  writeEvents(roots.beta, betaItems);
  const slot = '20261226-1000';

  // A reserves & starts publishing at 10:00 and remains unresolved across 10:05:00
  const aAlloc = allocateDigestSlot({instanceRoot: roots.alpha, slot, ranked: alphaItems, now: '2026-12-26T10:00:00+08:00', lockDir});
  assert.equal(aAlloc.allocated_cap, 2);
  const aGate = publishGateDigestSlot({instanceRoot: roots.alpha, slot, now: '2026-12-26T10:00:05+08:00', lockDir});
  assert.equal(aGate.allow_publish, true);

  // B runs at 10:05:00 while A is still publishing -> B reserves 1, then publish-gate records terminal deferred_spacing (wait_peer_in_flight)
  const bAlloc = allocateDigestSlot({instanceRoot: roots.beta, slot, ranked: betaItems, now: '2026-12-26T10:05:00+08:00', lockDir});
  assert.equal(bAlloc.allocated_cap, 1);
  const bGate = publishGateDigestSlot({instanceRoot: roots.beta, slot, now: '2026-12-26T10:05:00+08:00', lockDir});
  assert.equal(bGate.allow_publish, false);
  assert.equal(bGate.status, 'deferred_spacing');
  assert.equal(bGate.defer_reason, 'wait_peer_in_flight');
  assert.equal(bGate.allocated_cap, 0);

  // A finalizes delivered at 10:05:10 (AFTER B's check!)
  assert.equal(finalizeDigestSlot({
    instanceRoot: roots.alpha, slot, status: 'delivered',
    publishedAt: '2026-12-26T10:05:10+08:00', now: '2026-12-26T10:05:10+08:00', lockDir
  }).ok, true);

  // Later same-edition call for B at 10:09:00 sees already_finalized_for_slot (no extra same-edition send)
  const bRetry = allocateDigestSlot({instanceRoot: roots.beta, slot, ranked: betaItems, now: '2026-12-26T10:09:00+08:00', lockDir});
  assert.equal(bRetry.allow_publish, false);
  assert.equal(bRetry.status, 'already_finalized_for_slot');

  // Next physical window for B: 18:05 (logical edition 20261226-1800) -> B has missed=1 and wins #1 grant!
  const nextSlot = '20261226-1800';
  const aNext = runProjectSlot({root: roots.alpha, slot: nextSlot, ranked: alphaItems, now: '2026-12-26T18:00:00+08:00', lockDir});
  const bNext = runProjectSlot({root: roots.beta, slot: nextSlot, ranked: betaItems, now: '2026-12-26T18:05:00+08:00', lockDir});
  assert.equal(bNext.alloc.consecutive_missed_grants, 1);
  assert.equal(bNext.alloc.allocated_cap, 2); // B (missed=1) gets #1 in Round 1 AND #1 in Round 2!
  assert.equal(aNext.alloc.allocated_cap, 1);
});

test('interleaving #2: terminal spacing deferral (A delivered 10:04:59, B at 10:06:00 -> 61s < 180s)', t => {
  const {lockDir, roots} = makePool(t, 'hostA', 3, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  const alphaItems = mkItems('alpha', 2, '2026-12-26T09:00:00+08:00');
  const betaItems = mkItems('beta', 2, '2026-12-26T09:10:00+08:00');
  writeEvents(roots.alpha, alphaItems);
  writeEvents(roots.beta, betaItems);
  const slot = '20261226-1000';

  runProjectSlot({root: roots.alpha, slot, ranked: alphaItems, now: '2026-12-26T10:04:59+08:00', publishedAt: '2026-12-26T10:04:59+08:00', lockDir});
  const bRes = runProjectSlot({root: roots.beta, slot, ranked: betaItems, now: '2026-12-26T10:06:00+08:00', lockDir});
  assert.equal(bRes.gate.allow_publish, false);
  assert.equal(bRes.gate.status, 'deferred_spacing');
  assert.equal(bRes.gate.defer_reason, 'wait_spacing');
});

test('interleaving #3: clean spacing pass (A delivered 10:04:59, B at 10:08:00 -> 181s >= 180s)', t => {
  const {lockDir, roots} = makePool(t, 'hostA', 3, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  const alphaItems = mkItems('alpha', 2, '2026-12-26T09:00:00+08:00');
  const betaItems = mkItems('beta', 2, '2026-12-26T09:10:00+08:00');
  writeEvents(roots.alpha, alphaItems);
  writeEvents(roots.beta, betaItems);
  const slot = '20261226-1000';

  runProjectSlot({root: roots.alpha, slot, ranked: alphaItems, now: '2026-12-26T10:04:59+08:00', publishedAt: '2026-12-26T10:04:59+08:00', lockDir});
  const bRes = runProjectSlot({root: roots.beta, slot, ranked: betaItems, now: '2026-12-26T10:08:00+08:00', lockDir});
  assert.equal(bRes.gate.allow_publish, true);
  assert.equal(bRes.fin.ok, true);
});

test('interleaving #4: post-expiry reserved, crash-after-publishing partial Web recovery, and both-surface cancel', t => {
  const slot = '20261226-1000';
  // (a) reserved at 11:25, recovers at 11:35 (+95m) -> expired_deferred
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [{id: 'alpha', offset: 0}, {id: 'beta', offset: 5}]);
    const items = mkItems('alpha', 2, '2026-12-26T09:00:00+08:00');
    const a = allocateDigestSlot({instanceRoot: roots.alpha, slot, ranked: items, now: '2026-12-26T11:25:00+08:00', lockDir});
    assert.equal(a.status, 'reserved');
    const g = publishGateDigestSlot({instanceRoot: roots.alpha, slot, now: '2026-12-26T11:35:00+08:00', lockDir});
    assert.equal(g.allow_publish, false);
    assert.equal(g.status, 'expired_deferred');
    assert.equal(g.allocated_cap, 0);
    assert.equal(g.rearm_next_slot, true);
  }
  // (b) publishing at 11:25, crash after Web write before chat -> reconcile_required before AND after expiry;
  //     cannot cancel without BOTH unsent proofs; finishing chat keeps allocated_count charged!
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [{id: 'alpha', offset: 0}, {id: 'beta', offset: 5}]);
    const items = mkItems('alpha', 2, '2026-12-26T09:00:00+08:00');
    allocateDigestSlot({instanceRoot: roots.alpha, slot, ranked: items, now: '2026-12-26T11:25:00+08:00', lockDir});
    const g1 = publishGateDigestSlot({instanceRoot: roots.alpha, slot, now: '2026-12-26T11:25:05+08:00', lockDir});
    assert.equal(g1.allow_publish, true);
    assert.equal(g1.status, 'publishing');

    // Recover before (11:28) AND after (11:35, +95m) expiry -> NEVER transitions to expired_deferred!
    for (const ts of ['2026-12-26T11:28:00+08:00', '2026-12-26T11:35:00+08:00']) {
      assert.equal(allocateDigestSlot({instanceRoot: roots.alpha, slot, ranked: items, now: ts, lockDir}).status, 'reconcile_required');
      const rg = publishGateDigestSlot({instanceRoot: roots.alpha, slot, now: ts, lockDir});
      assert.equal(rg.allow_publish, false);
      assert.equal(rg.status, 'reconcile_required');
      assert.equal(rg.allocated_cap, 2);
    }

    // Partial Web published (chat unsent only) -> cancel MUST be rejected!
    const badCancel1 = finalizeDigestSlot({
      instanceRoot: roots.alpha, slot, status: 'cancelled',
      reconciledUnsentWeb: false, reconciledUnsentChat: true, now: '2026-12-26T11:36:00+08:00', lockDir
    });
    assert.equal(badCancel1.ok, false);
    assert.equal(badCancel1.error, 'cancel_requires_both_surfaces_reconciled_unsent');

    const badCancel2 = finalizeDigestSlot({
      instanceRoot: roots.alpha, slot, status: 'cancelled',
      reconciledUnsentWeb: true, reconciledUnsentChat: false, now: '2026-12-26T11:36:00+08:00', lockDir
    });
    assert.equal(badCancel2.ok, false);

    // Complete missing chat surface & finalize delivered -> keeps allocated_count=2 charged!
    const fin = finalizeDigestSlot({
      instanceRoot: roots.alpha, slot, status: 'delivered',
      publishedAt: '2026-12-26T11:36:10+08:00', now: '2026-12-26T11:36:10+08:00', lockDir
    });
    assert.equal(fin.ok, true);
    assert.equal(fin.allocated_cap, 2);
  }
  // (c) publishing where NEITHER Web nor chat published -> cancel with BOTH flags succeeds & releases quota to 0
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [{id: 'alpha', offset: 0}, {id: 'beta', offset: 5}]);
    const items = mkItems('alpha', 2, '2026-12-26T09:00:00+08:00');
    allocateDigestSlot({instanceRoot: roots.alpha, slot, ranked: items, now: '2026-12-26T10:00:00+08:00', lockDir});
    publishGateDigestSlot({instanceRoot: roots.alpha, slot, now: '2026-12-26T10:00:05+08:00', lockDir});
    const fin = finalizeDigestSlot({
      instanceRoot: roots.alpha, slot, status: 'cancelled',
      reconciledUnsentWeb: true, reconciledUnsentChat: true, now: '2026-12-26T10:01:00+08:00', lockDir
    });
    assert.equal(fin.ok, true);
    assert.equal(fin.allocated_cap, 0);
  }
  // (d) own awaiting_readback receipt -> publish-gate returns reconcile_required
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [{id: 'alpha', offset: 0}, {id: 'beta', offset: 5}]);
    const items = mkItems('alpha', 1, '2026-12-26T09:00:00+08:00');
    allocateDigestSlot({instanceRoot: roots.alpha, slot, ranked: items, now: '2026-12-26T10:00:00+08:00', lockDir});
    publishGateDigestSlot({instanceRoot: roots.alpha, slot, now: '2026-12-26T10:00:05+08:00', lockDir});
    finalizeDigestSlot({instanceRoot: roots.alpha, slot, status: 'awaiting_readback', now: '2026-12-26T10:00:10+08:00', lockDir});
    const rg = publishGateDigestSlot({instanceRoot: roots.alpha, slot, now: '2026-12-26T10:05:00+08:00', lockDir});
    assert.equal(rg.allow_publish, false);
    assert.equal(rg.status, 'reconcile_required');
  }
});

test('concurrent parallel CLI digest-allocate processes serialize on host-pool lock without overshooting cap', async t => {
  const {base, lockDir, roots} = makePool(t, 'host-b', 2, [
    {id: 'gamma', offset: 0},
    {id: 'delta', offset: 0},
    {id: 'epsilon', offset: 0}
  ]);
  const slot = '20261226-1000';
  const files = {};
  for (const [id, ts] of [
    ['gamma', '2026-12-26T09:00:00+08:00'],
    ['delta', '2026-12-26T09:10:00+08:00'],
    ['epsilon', '2026-12-26T09:20:00+08:00']
  ]) {
    const items = mkItems(id, 4, ts);
    writeEvents(roots[id], items);
    files[id] = join(base, `${id}-ranked.json`);
    writeFileSync(files[id], JSON.stringify(items));
  }

  const runCli = id => new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [
      WORKFLOW_CLI, 't3', 'digest-allocate',
      '--instance', roots[id],
      '--slot', slot,
      '--ranked', files[id],
      '--now', '2026-12-26T10:00:00+08:00',
      '--lock-dir', lockDir
    ], {stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => {
      if (code !== 0) reject(Error(`CLI ${id} exited ${code}: ${err}`));
      else resolvePromise(JSON.parse(out));
    });
  });

  const results = await Promise.all(['gamma', 'delta', 'epsilon'].map(runCli));
  const totalAllocated = results.reduce((sum, r) => sum + r.allocated_cap, 0);
  assert.equal(totalAllocated, 2);
  // Each project wrote ONLY its own editions/<slot>.json
  for (const id of ['gamma', 'delta', 'epsilon']) {
    const r = JSON.parse(readFileSync(join(roots[id], 'services', 'hub-digest', 'editions', `${slot}.json`), 'utf8'));
    assert.equal(r.project_id, id);
  }
});

test('Gate2 R1-1: substantive revision with same event_key and new revision_ids is eligible in evening slot while same revision is deduped', t => {
  const {lockDir, roots} = makePool(t, 'hostA', 3, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  const morningItem = [{
    event_key: 'task:stable-card',
    revision_ids: ['rev-1'],
    received_at: '2026-12-26T09:00:00+08:00'
  }];
  writeEvents(roots.alpha, morningItem);
  const m = runProjectSlot({
    root: roots.alpha, slot: '20261226-1000', ranked: morningItem,
    now: '2026-12-26T10:00:00+08:00', lockDir
  });
  assert.equal(m.alloc.allocated_cap, 1);
  assert.deepEqual(m.alloc.selected_keys, ['task:stable-card']);
  assert.equal(m.fin.ok, true);

  // Re-submitting identical revision_ids in evening is deduped
  const dup = allocateDigestSlot({
    instanceRoot: roots.alpha, slot: '20261226-1800', ranked: morningItem,
    now: '2026-12-26T18:00:00+08:00', lockDir
  });
  assert.equal(dup.status, 'empty');
  assert.equal(dup.rearm_next_slot, false);

  // New substantive revision_ids on the SAME event_key in next slot MUST be eligible!
  const updatedItem = [{
    event_key: 'task:stable-card',
    revision_ids: ['rev-2'],
    received_at: '2026-12-26T17:00:00+08:00'
  }];
  writeEvents(roots.alpha, [...morningItem, ...updatedItem]);
  const nextRes = runProjectSlot({
    root: roots.alpha, slot: '20261227-1000', ranked: updatedItem,
    now: '2026-12-27T10:00:00+08:00', lockDir
  });
  assert.equal(nextRes.alloc.allow_publish, true);
  assert.equal(nextRes.alloc.allocated_cap, 1);
  assert.deepEqual(nextRes.alloc.selected_keys, ['task:stable-card']);
  assert.equal(nextRes.fin.ok, true);

  // Also verify events/ fallback (ranked=null) picks undelivered R3 even when R1 & R2 remain in events/
  const rev3Item = {
    event_key: 'task:stable-card',
    revision_ids: ['rev-3'],
    received_at: '2026-12-27T16:00:00+08:00'
  };
  writeEvents(roots.alpha, [...morningItem, ...updatedItem, rev3Item]);
  const fromEvents = allocateDigestSlot({
    instanceRoot: roots.alpha, slot: '20261227-1800', ranked: null,
    now: '2026-12-27T18:00:00+08:00', lockDir
  });
  assert.equal(fromEvents.allow_publish, true);
  assert.deepEqual(fromEvents.selected_keys, ['task:stable-card']);
  assert.deepEqual(fromEvents.selected_items[0].revision_ids, ['rev-3']);
});

test('Gate2 R1-2: unknown/inconsistent peer receipt status and post-allocation peer policy corruption both fail closed', t => {
  const slot = '20261226-1000';
  // (a) Unknown peer status "partial_web_published" with allocated_count: 3 MUST fail closed (NOT peer_used=0!)
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'editions', `${slot}.json`), JSON.stringify({
      schema_version: 1,
      project_id: 'alpha',
      host_pool_id: 'hostA',
      slot,
      status: 'partial_web_published',
      allocated_count: 3,
      selected_keys: ['alpha:1', 'alpha:2', 'alpha:3']
    }));
    const res = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: mkItems('beta', 3, '2026-12-26T09:00:00+08:00'),
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(res.allow_publish, false);
    assert.equal(res.status, 'blocked_peer_unreadable');
    assert.equal(res.allocated_cap, 0);
    assert.equal(res.blocking_peer, 'alpha');
  }
  // (b) Non-charged status "empty" with inconsistent allocated_count: 2 MUST fail closed
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'editions', `${slot}.json`), JSON.stringify({
      schema_version: 1,
      project_id: 'alpha',
      host_pool_id: 'hostA',
      slot,
      status: 'empty',
      allocated_count: 2
    }));
    const res = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: mkItems('beta', 2, '2026-12-26T09:00:00+08:00'),
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(res.allow_publish, false);
    assert.equal(res.status, 'blocked_peer_unreadable');
  }
  // (c) Peer policy corrupted AFTER allocation and BEFORE publish-gate MUST fail closed at publish-gate!
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const betaItems = mkItems('beta', 2, '2026-12-26T09:00:00+08:00');
    const alloc = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: betaItems,
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(alloc.allow_publish, true);
    writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'policy.json'), '{corrupted');
    const gate = publishGateDigestSlot({
      instanceRoot: roots.beta, slot, now: '2026-12-26T10:05:05+08:00', lockDir
    });
    assert.equal(gate.allow_publish, false);
    assert.equal(gate.status, 'blocked_peer_unreadable');
    assert.equal(gate.allocated_cap, 0);
    assert.equal(gate.blocking_peer, 'alpha');
  }
  // (d) Pool cap overrun detected at publish-gate fails closed with deferred_pool_cap!
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const betaItems = mkItems('beta', 3, '2026-12-26T09:00:00+08:00');
    const alloc = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: betaItems,
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(alloc.allocated_cap, 3);
    // Simulate unexpected peer delivered receipt written before beta publish-gate
    writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'editions', `${slot}.json`), JSON.stringify({
      schema_version: 1,
      project_id: 'alpha',
      host_pool_id: 'hostA',
      slot,
      status: 'delivered',
      allocated_count: 1,
      selected_keys: ['alpha:1'],
      published_at: '2026-12-26T10:00:00+08:00'
    }));
    const gate = publishGateDigestSlot({
      instanceRoot: roots.beta, slot, now: '2026-12-26T10:05:05+08:00', lockDir
    });
    assert.equal(gate.allow_publish, false);
    assert.equal(gate.status, 'deferred_pool_cap');
    assert.equal(gate.allocated_cap, 0);
  }
});

test('Gate2 R1-3: explicit Hub --ranked semantic order is preserved even when #1 candidate is newest and omits priority_rank', t => {
  const {lockDir, roots} = makePool(t, 'hostA', 3, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  // 4 ranked candidates without priority_rank: newest highest-impact item FIRST, followed by 3 older items
  const ranked = [
    {event_key: 'alpha:top-impact-newest', received_at: '2026-12-26T09:55:00+08:00'},
    {event_key: 'alpha:older-1', received_at: '2026-12-26T08:00:00+08:00'},
    {event_key: 'alpha:older-2', received_at: '2026-12-26T08:10:00+08:00'},
    {event_key: 'alpha:older-3', received_at: '2026-12-26T08:20:00+08:00'}
  ];
  const alloc = allocateDigestSlot({
    instanceRoot: roots.alpha, slot: '20261226-1000', ranked,
    now: '2026-12-26T10:00:00+08:00', lockDir
  });
  assert.equal(alloc.allow_publish, true);
  assert.equal(alloc.allocated_cap, 3);
  assert.deepEqual(alloc.selected_keys, ['alpha:top-impact-newest', 'alpha:older-1', 'alpha:older-2']);
  assert.equal(alloc.overflow_count, 1);
  assert.equal(alloc.rearm_next_slot, true);
});

test('Gate2 R2-1: merged [r1,r2] delivery covers both r1 and r2 individually without replay or phantom peer demand', t => {
  const {lockDir, roots} = makePool(t, 'hostA', 3, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  const r1 = {event_key: 'task:merged', revision_ids: ['r1'], received_at: '2026-12-26T08:00:00+08:00'};
  const r2 = {event_key: 'task:merged', revision_ids: ['r2'], received_at: '2026-12-26T08:30:00+08:00'};
  const merged = [{event_key: 'task:merged', revision_ids: ['r1', 'r2'], received_at: '2026-12-26T08:30:00+08:00'}];
  // Original individual events remain in events/
  writeEvents(roots.alpha, [r1, r2]);
  const m = runProjectSlot({
    root: roots.alpha, slot: '20261226-1000', ranked: merged,
    now: '2026-12-26T10:00:00+08:00', lockDir
  });
  assert.equal(m.alloc.allocated_cap, 1);
  assert.equal(m.fin.ok, true);

  // Evening: neither r1 nor r2 nor [r1,r2] replays, and Beta gets full 3 slots (no phantom demand from Alpha!)
  const alphaEve = allocateDigestSlot({
    instanceRoot: roots.alpha, slot: '20261226-1800', ranked: null,
    now: '2026-12-26T18:00:00+08:00', lockDir
  });
  assert.equal(alphaEve.status, 'empty');
  assert.equal(alphaEve.rearm_next_slot, false);

  const betaItems = mkItems('beta', 4, '2026-12-26T17:00:00+08:00');
  writeEvents(roots.beta, betaItems);
  const betaEve = allocateDigestSlot({
    instanceRoot: roots.beta, slot: '20261226-1800', ranked: betaItems,
    now: '2026-12-26T18:05:00+08:00', lockDir
  });
  assert.equal(betaEve.allocated_cap, 3);

  // A genuinely new r3 (or [r2, r3]) IS eligible in the next slot!
  const r3 = [{event_key: 'task:merged', revision_ids: ['r2', 'r3'], received_at: '2026-12-27T08:00:00+08:00'}];
  const alphaNext = allocateDigestSlot({
    instanceRoot: roots.alpha, slot: '20261227-1000', ranked: r3,
    now: '2026-12-27T10:00:00+08:00', lockDir
  });
  assert.equal(alphaNext.allow_publish, true);
  assert.deepEqual(alphaNext.selected_keys, ['task:merged']);
});

test('Gate2 R2-2: inconsistent host_pool_cap or non-reciprocal peer list fails closed at allocation and publication', t => {
  const slot = '20261226-1000';
  // (a) Cap mismatch (Alpha cap 3, Beta cap 4)
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const betaPolPath = join(roots.beta, 'services', 'hub-digest', 'policy.json');
    const betaPol = JSON.parse(readFileSync(betaPolPath, 'utf8'));
    writeFileSync(betaPolPath, JSON.stringify({...betaPol, host_pool_cap: 4}, null, 2));
    const alphaRes = allocateDigestSlot({
      instanceRoot: roots.alpha, slot, ranked: mkItems('alpha', 2, '2026-12-26T09:00:00+08:00'),
      now: '2026-12-26T10:00:00+08:00', lockDir
    });
    assert.equal(alphaRes.allow_publish, false);
    assert.equal(alphaRes.status, 'blocked_peer_unreadable');
  }
  // (b) Non-reciprocal peer list (Beta removes Alpha from host_pool_peers)
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const betaPolPath = join(roots.beta, 'services', 'hub-digest', 'policy.json');
    const betaPol = JSON.parse(readFileSync(betaPolPath, 'utf8'));
    writeFileSync(betaPolPath, JSON.stringify({...betaPol, host_pool_peers: []}, null, 2));
    const alphaRes = allocateDigestSlot({
      instanceRoot: roots.alpha, slot, ranked: mkItems('alpha', 2, '2026-12-26T09:00:00+08:00'),
      now: '2026-12-26T10:00:00+08:00', lockDir
    });
    assert.equal(alphaRes.allow_publish, false);
    assert.equal(alphaRes.status, 'blocked_peer_unreadable');
  }
});

test('Gate2 R2-3 & R2-4: contradictory receipt missing selected_keys and post-allocation corrupt peer event JSON both fail closed', t => {
  const slot = '20261226-1000';
  // (a) Delivered receipt with allocated_count=1, missing selected_keys, and 2 selected_revisions -> blocked_peer_unreadable
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'editions', `${slot}.json`), JSON.stringify({
      schema_version: 1,
      project_id: 'alpha',
      host_pool_id: 'hostA',
      slot,
      status: 'delivered',
      allocated_count: 1,
      selected_revisions: {'alpha:1': 'rev:1', 'alpha:2': 'rev:2'},
      published_at: '2026-12-26T10:00:00+08:00'
    }));
    const res = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: mkItems('beta', 2, '2026-12-26T09:00:00+08:00'),
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(res.allow_publish, false);
    assert.equal(res.status, 'blocked_peer_unreadable');
  }
  // (b) Corrupt peer event JSON introduced AFTER reservation and BEFORE publish-gate -> blocked_peer_unreadable
  {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const betaItems = mkItems('beta', 2, '2026-12-26T09:00:00+08:00');
    const alloc = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: betaItems,
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(alloc.allow_publish, true);
    writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'events', 'corrupt.json'), '{not-valid');
    const gate = publishGateDigestSlot({
      instanceRoot: roots.beta, slot, now: '2026-12-26T10:05:05+08:00', lockDir
    });
    assert.equal(gate.allow_publish, false);
    assert.equal(gate.status, 'blocked_peer_unreadable');
    assert.equal(gate.allocated_cap, 0);
    assert.equal(gate.blocking_peer, 'alpha');
  }
});

test('Gate2 R3-1: calling project with missing, empty, malformed, duplicate, or self-referencing host_pool_peers fails closed at allocation and publication', t => {
  const slot = '20261226-1000';
  const mutations = [
    {
      name: 'missing',
      mutate: pol => { const copy = {...pol}; delete copy.host_pool_peers; return copy; }
    },
    {
      name: 'empty',
      mutate: pol => ({...pol, host_pool_peers: []})
    },
    {
      name: 'malformed_string',
      mutate: pol => ({...pol, host_pool_peers: 'alpha'})
    },
    {
      name: 'malformed_null',
      mutate: pol => ({...pol, host_pool_peers: null})
    },
    {
      name: 'malformed_entry',
      mutate: pol => ({...pol, host_pool_peers: [{id: 'alpha'}]})
    },
    {
      name: 'duplicate_id',
      mutate: (pol, roots) => ({
        ...pol,
        host_pool_peers: [
          {id: 'alpha', root: roots.alpha},
          {id: 'alpha', root: `${roots.alpha}-other`}
        ]
      })
    },
    {
      name: 'duplicate_root',
      mutate: (pol, roots) => ({
        ...pol,
        host_pool_peers: [
          {id: 'alpha', root: roots.alpha},
          {id: 'alias', root: roots.alpha}
        ]
      })
    },
    {
      name: 'self_id',
      mutate: (pol, roots) => ({
        ...pol,
        host_pool_peers: [{id: 'beta', root: roots.alpha}]
      })
    },
    {
      name: 'self_root',
      mutate: (pol, roots) => ({
        ...pol,
        host_pool_peers: [{id: 'alpha', root: roots.beta}]
      })
    }
  ];

  // Phase 1: Allocation must fail closed with blocked_peer_unreadable (never bypassing Alpha's 2 delivered topics!)
  for (const m of mutations) {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const alphaItems = mkItems('alpha', 2, '2026-12-26T09:00:00+08:00');
    const betaItems = mkItems('beta', 3, '2026-12-26T09:10:00+08:00');
    writeEvents(roots.alpha, alphaItems);
    writeEvents(roots.beta, betaItems);
    const alphaRun = runProjectSlot({root: roots.alpha, slot, ranked: alphaItems, now: '2026-12-26T10:00:00+08:00', lockDir});
    assert.equal(alphaRun.alloc.allocated_cap, 2, `${m.name}: alpha delivered 2`);

    const betaPolPath = join(roots.beta, 'services', 'hub-digest', 'policy.json');
    const betaPol = JSON.parse(readFileSync(betaPolPath, 'utf8'));
    writeFileSync(betaPolPath, JSON.stringify(m.mutate(betaPol, roots), null, 2));

    const betaAlloc = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: betaItems,
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(betaAlloc.allow_publish, false, `${m.name}: alloc allow_publish`);
    assert.equal(betaAlloc.status, 'blocked_peer_unreadable', `${m.name}: alloc status`);
    assert.equal(betaAlloc.allocated_cap, 0, `${m.name}: alloc cap`);
    assert.equal(betaAlloc.blocking_peer, 'beta', `${m.name}: alloc blocking_peer`);
  }

  // Phase 2: Clearing/corrupting own peer list AFTER reservation while Alpha is publishing MUST fail closed at publish-gate!
  for (const m of mutations) {
    const {lockDir, roots} = makePool(t, 'hostA', 3, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const alphaItems = mkItems('alpha', 2, '2026-12-26T09:00:00+08:00');
    const betaItems = mkItems('beta', 3, '2026-12-26T09:10:00+08:00');
    writeEvents(roots.alpha, alphaItems);
    writeEvents(roots.beta, betaItems);
    // Alpha enters publishing
    assert.equal(allocateDigestSlot({instanceRoot: roots.alpha, slot, ranked: alphaItems, now: '2026-12-26T10:00:00+08:00', lockDir}).allocated_cap, 2);
    assert.equal(publishGateDigestSlot({instanceRoot: roots.alpha, slot, now: '2026-12-26T10:00:05+08:00', lockDir}).allow_publish, true);
    // Beta reserves cleanly, then tampers with its own peer list before publish-gate
    const betaAlloc = allocateDigestSlot({instanceRoot: roots.beta, slot, ranked: betaItems, now: '2026-12-26T10:05:00+08:00', lockDir});
    assert.equal(betaAlloc.allow_publish, true, `${m.name}: pre-tamper alloc`);

    const betaPolPath = join(roots.beta, 'services', 'hub-digest', 'policy.json');
    const betaPol = JSON.parse(readFileSync(betaPolPath, 'utf8'));
    writeFileSync(betaPolPath, JSON.stringify(m.mutate(betaPol, roots), null, 2));

    const betaGate = publishGateDigestSlot({
      instanceRoot: roots.beta, slot, now: '2026-12-26T10:05:05+08:00', lockDir
    });
    assert.equal(betaGate.allow_publish, false, `${m.name}: gate allow_publish`);
    assert.equal(betaGate.status, 'blocked_peer_unreadable', `${m.name}: gate status`);
    assert.equal(betaGate.allocated_cap, 0, `${m.name}: gate cap`);
    assert.equal(betaGate.blocking_peer, 'beta', `${m.name}: gate blocking_peer`);
  }
});

test('Gate2 R4-1: malformed peer event payloads fail closed at both allocation and publication', t => {
  const slot = '20261226-1000';
  const malformedPayloads = [
    {name: 'non_array_items', body: '{"items":"bad"}'},
    {name: 'non_array_candidates', body: '{"candidates":123}'},
    {name: 'both_items_and_candidates', body: '{"items":[],"candidates":[]}'},
    {name: 'empty_object', body: '{}'},
    {name: 'json_null', body: 'null'},
    {name: 'json_string', body: '"not-an-event"'},
    {name: 'missing_event_key_in_array', body: '[{"title":"missing key"}]'},
    {name: 'blank_event_key_in_items', body: '{"items":[{"event_key":"   "}]}'}
  ];

  // Phase 1: allocateDigestSlot must fail closed (never treat malformed peer events as empty)
  for (const m of malformedPayloads) {
    const {lockDir, roots} = makePool(t, 'host-a', 2, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'events', 'malformed.json'), m.body);
    const betaItems = mkItems('beta', 2, '2026-12-26T09:00:00+08:00');
    writeEvents(roots.beta, betaItems);

    const alloc = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: betaItems,
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(alloc.allow_publish, false, `${m.name}: alloc allow_publish`);
    assert.equal(alloc.status, 'blocked_peer_unreadable', `${m.name}: alloc status`);
    assert.equal(alloc.allocated_cap, 0, `${m.name}: alloc cap`);
    assert.equal(alloc.blocking_peer, 'alpha', `${m.name}: alloc blocking_peer`);
    assert.equal(alloc.rearm_next_slot, true, `${m.name}: alloc rearm_next_slot`);
  }

  // Phase 2: publishGateDigestSlot must fail closed if malformed peer event JSON appears post-reservation
  for (const m of malformedPayloads) {
    const {lockDir, roots} = makePool(t, 'host-a', 2, [
      {id: 'alpha', offset: 0},
      {id: 'beta', offset: 5}
    ]);
    const betaItems = mkItems('beta', 2, '2026-12-26T09:00:00+08:00');
    writeEvents(roots.beta, betaItems);

    const alloc = allocateDigestSlot({
      instanceRoot: roots.beta, slot, ranked: betaItems,
      now: '2026-12-26T10:05:00+08:00', lockDir
    });
    assert.equal(alloc.allow_publish, true, `${m.name}: pre-malformed alloc`);

    writeFileSync(join(roots.alpha, 'services', 'hub-digest', 'events', 'malformed.json'), m.body);
    const gate = publishGateDigestSlot({
      instanceRoot: roots.beta, slot, now: '2026-12-26T10:05:05+08:00', lockDir
    });
    assert.equal(gate.allow_publish, false, `${m.name}: gate allow_publish`);
    assert.equal(gate.status, 'blocked_peer_unreadable', `${m.name}: gate status`);
    assert.equal(gate.allocated_cap, 0, `${m.name}: gate cap`);
    assert.equal(gate.blocking_peer, 'alpha', `${m.name}: gate blocking_peer`);
  }
});

test('Gate2 R4-2: CLI digest-allocate rejects explicit JSON null --ranked while preserving omitted --ranked fallback', t => {
  const slot = '20261226-1000';
  const {base, lockDir, roots} = makePool(t, 'host-a', 2, [
    {id: 'alpha', offset: 0},
    {id: 'beta', offset: 5}
  ]);
  const alphaItems = mkItems('alpha', 2, '2026-12-26T09:00:00+08:00');
  writeEvents(roots.alpha, alphaItems);
  const nullRankedPath = join(base, 'null-ranked.json');
  writeFileSync(nullRankedPath, 'null\n');

  const nullRun = spawnSync(process.execPath, [
    WORKFLOW_CLI, 't3', 'digest-allocate',
    '--instance', roots.alpha,
    '--slot', slot,
    '--ranked', nullRankedPath,
    '--now', '2026-12-26T10:00:00+08:00',
    '--lock-dir', lockDir
  ], {encoding: 'utf8'});
  assert.notEqual(nullRun.status, 0, 'explicit --ranked null must exit non-zero');
  assert.match(`${nullRun.stdout}\n${nullRun.stderr}`, /Invalid --ranked payload.*got null/);
  assert.equal(existsSync(join(roots.alpha, 'services', 'hub-digest', 'editions', `${slot}.json`)), false);

  const omittedRun = spawnSync(process.execPath, [
    WORKFLOW_CLI, 't3', 'digest-allocate',
    '--instance', roots.alpha,
    '--slot', slot,
    '--now', '2026-12-26T10:00:00+08:00',
    '--lock-dir', lockDir
  ], {encoding: 'utf8'});
  assert.equal(omittedRun.status, 0, `omitted --ranked fallback failed: ${omittedRun.stderr}`);
  const omittedOut = JSON.parse(omittedRun.stdout);
  assert.equal(omittedOut.allow_publish, true);
  assert.equal(omittedOut.allocated_cap, 2);
});
