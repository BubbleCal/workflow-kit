export function domainProfile(config) {
  const {domain_profile: profile = 'code'} = config;
  if (!['code', 'general'].includes(profile)) {
    throw Error('domain_profile must be "code" or "general"');
  }
  return profile;
}

export function decisionGates(config) {
  const {decision_gates: gates = []} = config.domain_guards ?? {};
  if (!Array.isArray(gates)) throw Error('domain_guards.decision_gates must be an array');
  for (const gate of gates) {
    if (!Array.isArray(gate?.scopes) || !gate.scopes.length ||
        !gate.scopes.every(scope => typeof scope === 'string' && scope.trim())) {
      throw Error('Each decision gate requires a nonempty array of scope names');
    }
    for (const field of ['require_review_evidence_ref', 'require_review_verdict']) {
      if (field in gate && typeof gate[field] !== 'boolean') {
        throw Error(`Decision gate ${field} must be a boolean`);
      }
    }
  }
  return gates;
}

export function roleBindings(config) {
  return Object.fromEntries(Object.entries(config.roles ?? {}).map(([role, binding]) =>
    [role, typeof binding === 'string' ? binding : binding?.thread_id ?? null]));
}
