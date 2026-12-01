import {linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {domainProfile, roleBindings} from './domain-profile.mjs';
import {T3NativeLedger} from './ledger.mjs';

export function initGeneral(root, spec) {
  const config = {backend: 't3-native', domain_profile: 'general', control_plane: {execution: 't3_native'}, ...spec};
  if (domainProfile(config) !== 'general' || config.backend !== 't3-native' || config.control_plane?.execution !== 't3_native') {
    throw Error('init-general requires a general T3-native configuration');
  }
  const roles = roleBindings(config);
  if (Object.values(roles).some(id => typeof id !== 'string' || !id.trim()) ||
      !roles.main || roles.main !== roles.decision_report_inbox) {
    throw Error('Bind service thread IDs and a unified main / decision_report_inbox hub');
  }
  const db = 't3-workflow.sqlite', inbox = 'decision-inbox.json', manifest = 't3-workflow.json';
  mkdirSync(root, {recursive: true, mode: 0o700});
  for (const name of [manifest, inbox, db, db+'-journal', db+'-wal', db+'-shm']) {
    if (lstatSync(join(root, name), {throwIfNoEntry: false})) throw Error(`Refusing to overwrite existing ${name}`);
  }
  const stage = mkdtempSync(join(root, '.init-general-'));
  const write = (name, data) => writeFileSync(join(stage, name), JSON.stringify(data, null, 2)+'\n', {mode: 0o600});
  const published = [];
  try {
    write(manifest, config);
    write(inbox, {schema_version: 2, updated_at: null, active_item: null, open_decisions: [],
      pending_completions: [], recent_forwarded: [], recent_settled: []});
    new T3NativeLedger(stage).close();
    // Publish the configuration last. Exclusive links also protect concurrent installs.
    for (const name of [db, inbox, manifest]) {
      const path = join(root, name);
      linkSync(join(stage, name), path);
      published.push(path);
    }
    return {initialized: true, instance: root, domain_profile: 'general'};
  } catch (error) {
    for (const path of published.reverse()) rmSync(path);
    throw error;
  } finally {
    rmSync(stage, {recursive: true, force: true});
  }
}
