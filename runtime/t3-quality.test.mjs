import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkQuality} from '../t3/quality.mjs';

const brief = {
  tier: 'high_value', domain: 'code', problem: 'Prevent duplicate work after a retry.',
  floor: 'Preserve queued work across crashes.', target: 'One committed effect per input.',
  priorities: ['correct recovery', 'few states']
};
const design = {
  ...brief, options: {conservative: 'Guard the caller', first_principles: 'Use one durable transition',
    ambitious: 'Eliminate cross-service retries'},
  choice: 'first_principles', why: 'A caller guard misses restarts. Transport replacement exceeds scope.',
  tradeoff: 'One additional durable write per operation.'
};
const delivery = {
  ...design, revision: 'tree-1', evidence: 'Restarted after commit, replay produced no second effect.',
  weakness: 'A stale flag survived retries.', refinement: 'Deleted the flag and exercised a delayed callback.',
  stop: 'A new transport would still need durable receipts.', simplification: 'One owner for state.',
  independent_alternative: 'Independent review proposed a queue with duplicate suppression.'
};
const check = (doc, stage = 'delivery', revision = 'tree-1') =>
  checkQuality(doc, {stage, ...(stage === 'delivery' ? {revision} : {})});

test('review starts with the original brief only, rejects nested and malformed fields', () => {
  const report = {...delivery, metadata: {private: 'local evidence'}};
  assert.deepEqual(check(report, 'brief').brief, brief);
  assert.equal(check({...report, problem: {choice: 'leak'}}, 'brief').brief, undefined);
  assert.equal(check({...report, priorities: ['a','b','c']}, 'brief').ok, false);
  assert.ok(check(design, 'design').ok);
  assert.ok(check(delivery).ok);
});

test('routine changes do not invent options, extra reviewers or a mandatory redesign', () => {
  const small = {tier:'routine', domain:'code', problem:'Correct a typo', floor:'Keep the CLI spelling'};
  assert.ok(check(small, 'design').ok);
  assert.ok(check({...small, revision:'tree-1', evidence:'Checked CLI help output'}).ok);
  assert.ok(check({...delivery, tier:'standard', independent_alternative:undefined}).ok);
});

test('rejects duplicate options, empty tradeoffs, missing challenge and stale evidence', () => {
  const options = {...design.options, ambitious:'Guard the caller!'};
  assert.deepEqual(check({...design, options}, 'design').errors, ['distinct_options']);
  for (const [key,value] of Object.entries({tradeoff:'TBD',why:'平衡',choice:'other',weakness:'  ',
    refinement:'TODO', stop:'-', independent_alternative:'none', simplification:null, evidence:false})) {
    assert.ok(check({...delivery,[key]:value}).errors.includes(key), key);
  }
  assert.deepEqual(check(delivery,'delivery','tree-2').errors,['revision']);
  assert.throws(() => checkQuality(delivery,{stage:'preview'}));
});

test('product, performance and general plans require evidence specific to their domains', () => {
  const ui = {...delivery, tier:'product', domain:'ui', reference:'Incident queue'};
  assert.deepEqual(check(ui).errors,['render','interaction','stress_case']);
  assert.ok(check({...ui, render:'Inspected mobile screenshots', interaction:'Retried after closing the drawer',
    stress_case:'Verified the longest title and offline mode'}).ok);
  const perf = {...delivery, domain:'performance'};
  assert.deepEqual(check(perf, 'design').errors,['baseline','lower_bound']);
  assert.deepEqual(check({...perf,baseline:'Shipped search',lower_bound:'One remote read'}).errors,['comparison','remaining_gap']);
  assert.deepEqual(check({...delivery,domain:'general'}).errors,['counterevidence']);
});

test('native CLI checks private working notes read-only and returns actionable failures', t => {
  const dir = mkdtempSync(join(tmpdir(),'wf-quality-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'quality.json');
  const input = JSON.stringify(delivery);
  writeFileSync(file,input);
  const run = (...args) => spawnSync(process.execPath,
    [fileURLToPath(new URL('../workflow.mjs',import.meta.url)),'t3','quality-check','--file',file,...args],
    {encoding:'utf8',cwd:dir});
  const good = run('--stage','delivery','--revision','tree-1');
  assert.equal(good.status,0,good.stderr);
  const bad = run('--stage','delivery','--revision','tree-2');
  assert.equal(bad.status,2);
  assert.deepEqual(JSON.parse(bad.stdout).errors,['revision']);
  assert.deepEqual(JSON.parse(run('--stage','brief').stdout).brief,brief);
  assert.notEqual(run('--stage','brief','--stage','delivery').status,0);
  assert.equal(readFileSync(file,'utf8'),input);
});
