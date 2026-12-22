// Validate the shape of a private working brief. Only a reviewer can judge
// whether its alternatives or evidence are any good. Never read linked files.
const tiers = ['routine', 'standard', 'high_value', 'product'];
const domains = ['ui', 'code', 'performance', 'general'];
const directions = ['conservative', 'first_principles', 'ambitious'];
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
export const normalize = s => s.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, '');
const placeholder = /^(?:todo|tbd|pending|na|none|unknown|ok|pass|better|improved|balanced|tradeoff|更好|平衡|无|待定|待补|通过|已优化)$/u;
export const substantive = v => typeof v === 'string' && !!normalize(v) && !placeholder.test(normalize(v));

export function checkQuality(doc, {stage, revision} = {}) {
  if (!['brief', 'design', 'delivery'].includes(stage)) throw Error('Expected brief, design or delivery');
  if (!record(doc)) throw Error('Expected a quality brief object');
  if (stage !== 'delivery' && revision !== undefined) throw Error('--revision only applies to delivery');
  const errors = [];
  function requireText(obj, fields, prefix = '') {
    for (const field of fields) if (!substantive(obj?.[field])) errors.push(prefix + field);
  }
  function distinct(items, name, min, max) {
    if (!Array.isArray(items) || items.length < min || items.length > max ||
        !items.every(substantive) || new Set(items.map(normalize)).size !== items.length) errors.push(name);
  }
  const {tier, domain, problem, floor, target, priorities} = doc;
  if (!tiers.includes(tier)) errors.push('tier');
  if (!domains.includes(domain)) errors.push('domain');
  requireText(doc, ['problem', 'floor']);
  const rich = tier === 'product' || tier === 'high_value';
  if (tier !== 'routine') {
    requireText(doc, ['target']);
    distinct(priorities, 'priorities', 1, 2);
  }
  // Explicit projection. Never forward the selected approach, evidence,
  // proposal paths or arbitrary user-supplied metadata to the initial reviewer.
  if (stage === 'brief' && !errors.length) {
    return {ok: true, stage, brief: {tier, domain, problem, floor,
      ...(tier === 'routine' ? {} : {target, priorities})}};
  }
  if (stage !== 'brief' && tier !== 'routine') {
    const {options, choice} = doc;
    requireText(doc, ['tradeoff', 'why']);
    if (!record(options)) errors.push('options');
    else {
      requireText(options, directions, 'options.');
      const ideas = directions.map(key => options[key]);
      if (ideas.every(substantive)) distinct(ideas, 'distinct_options', 3, 3);
    }
    if (!directions.includes(choice)) errors.push('choice');
    if (tier === 'product' || domain === 'ui') requireText(doc, ['reference']);
    if (domain === 'performance') requireText(doc, ['baseline', 'lower_bound']);
  }
  if (stage === 'delivery') {
    if (!substantive(revision) || doc.revision !== revision) errors.push('revision');
    requireText(doc, ['evidence']);
    if (tier !== 'routine') {
      requireText(doc, ['weakness', 'refinement', 'stop']);
      if (rich) requireText(doc, ['independent_alternative']);
      if (domain === 'ui') requireText(doc, ['render', 'interaction', 'stress_case']);
      if (domain === 'code') requireText(doc, ['simplification']);
      if (domain === 'performance') requireText(doc, ['comparison', 'remaining_gap']);
      if (domain === 'general') requireText(doc, ['counterevidence']);
    }
  }
  return {ok: !errors.length, stage, errors};
}
