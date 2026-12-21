import test from 'node:test';
import assert from 'node:assert/strict';
import {initialSession, textRenderer} from '../command-center/public/dashboard.js';

test('a stalled session body reaches a terminal timeout even if the response arrives later', async () => {
  let release, request;
  const slow = new Promise(resolve => { release = resolve; });
  const check = initialSession(async (path, opts) => {
    assert.equal(path, '/api/auth/me');
    request = opts;
    return {ok: true, json: () => slow};
  }, 15);
  await assert.rejects(check, /session_timeout/);
  assert.ok(request.signal.aborted);
  release({authenticated: true});
  await assert.rejects(check, /session_timeout/);
});

test('session check distinguishes a login from a failed connection', async () => {
  for (const authenticated of [true, false]) {
    const me = {authenticated};
    assert.deepEqual(await initialSession(async () => ({ok: true, json: async () => me})), me);
  }
  await assert.rejects(initialSession(async () => ({ok: false})), /session_unavailable/);
  await assert.rejects(initialSession(async () => ({ok: true, json: async () => ({})})), /session_unavailable/);
});

test('plain mode keeps the entire original reply visible as inert text', t => {
  const prev = globalThis.document;
  globalThis.document = {createElement: tag => ({tag})};
  t.after(() => { if (prev) globalThis.document = prev; else delete globalThis.document; });
  const msg = '### Summary\n\n- **Range** 10~20\n\n[注意]: 不要发布\n<literal>';
  const {blocks, markdown, plainMarkdown, replySections} = textRenderer;
  assert.equal(plainMarkdown(blocks(msg)), msg);
  assert.equal(markdown(blocks(msg)).textContent, msg);
  const parts = replySections(msg);
  assert.equal(parts.length, 1);
  assert.equal(markdown(parts[0].body, 'answer-lead').textContent, msg);
});
