// Informational results never enter the decision/submission state machine.
import {reportContext} from '../t3/card-copy.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {matchesExcludeIds, resolveStoredPolicyOrFailClosed} from './waiting-monitor.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function reportScope(projectId, policy) {
  if (!policy || policy.policy_error || !text(policy.native_project_id) ||
      !text(policy.native_environment_id) || !text(policy.review_hub_id)) return null;
  return JSON.stringify([projectId,policy.native_environment_id,policy.native_project_id,policy.review_hub_id]);
}

function lineChart(chart) {
  const {x_labels,series} = chart ?? {};
  if (chart?.type !== 'line' || !text(chart.title) || !Array.isArray(x_labels) ||
      x_labels.length < 2 || x_labels.length > 60 || !x_labels.every(text) ||
      !Array.isArray(series) || !series.length || series.length > 4 ||
      !series.every(s=>text(s?.name) && Array.isArray(s.values) &&
        s.values.length === x_labels.length && s.values.every(v=>Number.isFinite(v) && Math.abs(v)<1e15))) return null;
  return {title:chart.title, unit:text(chart.unit) ? chart.unit : '', x_labels,
    series:series.map(({name,values})=>({name,values}))};
}

export function reportContent(row, explicit = false) {
  if (!text(row?.event_key) || row.kind !== 'completion' || row.requires_yang_action !== false ||
      !text(row.title) || (!text(row.tldr) && !text(row.summary)) || !Number.isFinite(Date.parse(row.received_at)) ||
      (row.options != null && (!Array.isArray(row.options) || row.options.length)) ||
      row.web_card?.options?.length || row.quiet || row.silent || row.web_report === false) return null;
  const content = {title:row.title.trim(), task_id:text(row.task_id) ? row.task_id.trim() : '',
    tldr:text(row.tldr) ? row.tldr.trim() : '', summary:text(row.summary) ? row.summary.trim() : '',
    next_action:text(row.next_action) ? row.next_action.trim() : '',
    charts:Array.isArray(row.charts) ? row.charts.slice(0,3).map(lineChart).filter(Boolean) : []};
  // Never project a field from private completion history as published context.
  const context = explicit && reportContext(row);
  if (context) content.report_context = context;
  return content;
}

// One durable version per event. Explicit publications (including withdrawals)
// always win over legacy history, even after the source has compacted a record.
export function ingestReports(db, projectId, policy, inbox) {
  const scope = reportScope(projectId, policy);
  if (!scope) return 'report_policy_unverified';
  const explicit = inbox.web_reports === undefined ? [] : inbox.web_reports;
  // An old URL or other removed field can be the only evidence of an
  // excluded ticket. Keep it private and independent of the display row.
  const preserve = db.prepare(`INSERT OR IGNORE INTO material_report_evidence
    (scope,event_key,source_hash,evidence) VALUES(?,?,?,?)`);
  const upsert = db.prepare(`
    INSERT INTO material_reports(scope,event_key,id,revision,explicit,source_json,received_at)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(scope,event_key) DO UPDATE SET
      id=CASE WHEN revision=excluded.revision THEN id ELSE excluded.id END,
      read_at=CASE WHEN revision=excluded.revision OR
        (explicit=1 AND excluded.explicit=1 AND revision=?) THEN read_at ELSE NULL END,
      revision=excluded.revision, explicit=excluded.explicit,
      source_json=excluded.source_json, received_at=excluded.received_at
    WHERE excluded.explicit OR (NOT explicit AND excluded.received_at >= received_at)
  `);
  function put(r, explicit) {
    if (!text(r?.event_key)) return;
    const content = reportContent(r,explicit);
    if (!explicit || r.web_report) preserve.run(scope,r.event_key,hash(r),JSON.stringify(r));
    const publish = content && (!explicit || r.web_report === true);
    // Only the first context-only enrichment of the exact old publication
    // carries its read timestamp. Always rotate the stale read control.
    const priorVersion = publish && content.report_context ? hash(reportContent(r)) : null;
    upsert.run(scope,r.event_key,randomUUID(),publish ? hash(content) : 'withdrawn',
      Number(explicit),publish ? JSON.stringify(r) : null,Date.parse(r.received_at) || 0,priorVersion);
  }
  for (const r of Array.isArray(inbox.recent_completions) ? inbox.recent_completions : []) {
    if (r?.authenticated_intake === true && text(r.native_source_message_id) &&
        text(r.owner_thread_id) && r.sender_thread_id === r.owner_thread_id) put(r,false);
  }
  // Do not lose a valid suppression or its evidence if a sibling needs
  // repair. Never guess which duplicate is authoritative.
  if (!Array.isArray(explicit)) return 'invalid_web_reports';
  const counts = new Map();
  for (const r of explicit) counts.set(r?.event_key,(counts.get(r?.event_key) ?? 0)+1);
  let error = null;
  for (const r of explicit) {
    if (!text(r?.event_key)) {
      error = 'invalid_web_reports';
      continue;
    }
    const valid = counts.get(r.event_key)===1 && (r.web_report===false ||
      (r.web_report===true && reportContent(r) && Array.isArray(r.source_refs) &&
        r.source_refs.length && r.source_refs.every(text)));
    if (!valid) {
      error = 'invalid_web_reports';
      put({event_key:r.event_key,web_report:false},true);
    } else put(r,true);
  }
  return error;
}

export function reportExcluded(db,scope,eventKey,excludeIds) {
  if (!excludeIds?.length) return false;
  const sources=db.prepare('SELECT evidence FROM material_report_evidence WHERE scope=? AND event_key=?');
  return sources.all(scope,eventKey).some(r=>matchesExcludeIds(r.evidence,excludeIds));
}

export function visibleReports(project, store, {history=false, id=null}={}) {
  const policy = resolveStoredPolicyOrFailClosed(project,store);
  const scope = reportScope(project.id,policy);
  if (!scope || policy.review_hub_id !== project.hub_thread_id) return [];
  const snap = store.getProjectOverviewRow(project.id);
  if (snap?.sync_error || snap?.inbox?.report_error) return [];
  const active = snap?.inbox;
  const pending = new Set([...(active?.open_decisions ?? []), ...(active?.pending_completions ?? [])].map(c=>c.event_key));
  const rows = store.db.prepare(`SELECT * FROM material_reports WHERE scope=? AND source_json IS NOT NULL
    AND (? OR read_at IS NULL) AND (? IS NULL OR id=?) ORDER BY received_at DESC`).all(scope,Number(history),id,id);
  const reports = [];
  for (const row of rows) {
    if (pending.has(row.event_key) || reportExcluded(store.db,scope,row.event_key,policy.exclude_ids)) continue;
    const content = reportContent(JSON.parse(row.source_json),row.explicit===1);
    if (content) reports.push({...content, id:row.id, project_id:project.id,
      received_at:row.received_at, read_at:row.read_at});
  }
  return reports;
}

export function markReportRead(projects,store,id) {
  if (!projects.some(p=>visibleReports(p,store,{history:true,id}).length)) return false;
  return store.db.prepare('UPDATE material_reports SET read_at=COALESCE(read_at,?) WHERE id=?')
    .run(store.now(),id).changes === 1;
}
