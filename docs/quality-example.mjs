// Run with node docs/quality-example.mjs. All inputs and results are synthetic.
// No live workflow, network, native threads or user records are used.
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {qualityStep, qualitySummary} from '../t3/quality-challenge.mjs';

const root = mkdtempSync(join(tmpdir(),'quality-example-'));
const config = {project_id:'demo',features:{quality_challenge:{enabled:true}}};
const scope = {owner_thread_id:'demo-owner',task_id:'demo-task'};
function step(stage, input, revision) {
  const doc = {...scope,...input};
  const result = qualityStep(root,config,doc,{stage,revision});
  if (!result.ok) throw Error(result.errors.join(', '));
  return result;
}

try {
  const intake = {
    tier:'product', domain:'ui', problem:'Process a second decision on a phone before the first reaches the Hub.',
    floor:'Every uncertain delivery must remain visible. Never resend automatically.',
    target:'The next decision stays actionable on the first screen.',
    priorities:['time to next action','visible uncertainty'],
    failure_case:'At 390 px two pending cards push the next action off the screen.'
  };
  const {challenger} = step('start',intake);
  console.log('Give the independent participant only this object', challenger);
  const idea = {
    brief_id:challenger.brief_id, source_kind:'reference', source_ref:'Example outbox pattern',
    limitation:'Synthetic reference for this walkthrough, no independent agent used.',
    assumption:'Each pending operation requires a full card.',
    mechanism:'Collapse accepted decisions to expandable receipt rows.',
    prediction:'Two receipts leave the next action above the fold.',
    cost:'Inspecting a receipt takes another tap.',
    test:'Compare 390 px captures with two deliveries pending.',
    loses_if:'An uncertain delivery loses its recovery control.'
  };
  step('challenge',idea);
  const design = {
    ...intake, reference:'Persistent mobile outbox',
    options:{conservative:'Shorten the text of each card.',first_principles:idea.mechanism,
      ambitious:'Move the entire queue to a separate view.'},
    choice:'first_principles', why:'A shorter card still takes space. A second screen hides failed deliveries.',
    tradeoff:idea.cost, held_back_case:'At 320 px the first send becomes uncertain while editing the next item.',
    comparison_method:'Control and candidate use the same long cards. Check next action visibility and recovery.'
  };
  step('design',design);
  const revision='example-v2';
  const report = {
    ...design, revision, independent_alternative:idea.mechanism,
    trial:{owner_result:'Full cards pushed the action off screen.',challenger_result:'Compact rows kept the action visible.',
      held_back_result:'The first sketch hid the recovery control. The refined exception keeps it visible.',
      decision:'adopt',effect:'changed',decision_reason:'Visibility improved with no loss of recovery after refinement.',
      evidence_ref:'Synthetic mobile walkthrough'},
    evidence:'Example scenarios 1 and 2',render:'Compared 390 and 320 px layouts.',
    interaction:'Tapped the next option and reopened the previous receipt.',
    stress_case:design.held_back_case, weakness:'Collapsing every row hid unknown outcomes.',
    refinement:'Collapse only confirmed queue entries. Retain the full unknown card.',
    stop:'Additional compression loses the title and status.'
  };
  console.log(step('delivery',report,revision));
  console.log(step('acceptance',{quality_revision:revision}));
  console.log(qualitySummary(root,config));
} finally {
  rmSync(root,{recursive:true,force:true});
}
