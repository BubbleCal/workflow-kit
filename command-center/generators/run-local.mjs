#!/usr/bin/env node
import {renameSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {
  generateHouseDashboard,
  generateInvestDashboard,
  generateLanceDbDashboard,
  generateOssDashboard,
  generatePersonalAppsDashboard,
  generatePolymarketDashboard
} from './index.mjs';

const args = process.argv.slice(2);
const opt = name => {
  const i = args.indexOf('--' + name);
  return i < 0 ? undefined : args[i + 1];
};

const kind = opt('kind');
const instanceRoot = opt('instance') ? resolve(opt('instance')) : null;
const projectRoot = opt('project-root') ? resolve(opt('project-root')) : null;
const outPath = opt('out') ? resolve(opt('out')) : (instanceRoot ? join(instanceRoot, 'dashboard.json') : null);

if (!kind || !instanceRoot || !outPath) {
  console.error('Usage: node run-local.mjs --kind lancedb|oss|polymarket|invest|personal-apps|house --instance <dir> [--project-root <dir>] [--out <dashboard.json>]');
  process.exit(1);
}

const map = {
  lancedb: () => generateLanceDbDashboard({instanceRoot}),
  oss: () => generateOssDashboard({instanceRoot}),
  polymarket: () => generatePolymarketDashboard({instanceRoot}),
  invest: () => generateInvestDashboard({projectRoot: projectRoot ?? instanceRoot, instanceRoot}),
  'personal-apps': () => generatePersonalAppsDashboard({projectRoot: projectRoot ?? instanceRoot, instanceRoot}),
  house: () => generateHouseDashboard({projectRoot: projectRoot ?? instanceRoot, instanceRoot})
};

if (!map[kind]) {
  console.error(`Unknown generator kind: ${kind}`);
  process.exit(1);
}

const dash = map[kind]();
if (!dash || typeof dash !== 'object' || !Array.isArray(dash.views)) {
  console.error(`Generator "${kind}" produced an invalid or oversized dashboard; preserving previous ${outPath}`);
  process.exit(1);
}
const tmp = `${outPath}.tmp.${process.pid}.${Date.now()}`;
writeFileSync(tmp, JSON.stringify(dash, null, 2) + '\n', {mode: 0o600});
renameSync(tmp, outPath);
console.log(JSON.stringify({ok: true, kind, out: outPath, views: dash.views.length, summary: dash.summary}));
