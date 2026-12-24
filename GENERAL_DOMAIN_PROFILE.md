# General domain profile

On owner updates, apply [Coordinate owner reports](DECISION_REPORT_INBOX.md#coordinate-owner-reports) before routing, presenting or settling. Verify the original outcome and any missing authorized step before asking the user.

Apply [task numbering and immediate repairs](TASK_DELIVERY.md) on assignment, before stopping or accepting delivery, and during independent raw conversation audits. Keep existing authority and service state.

Use `domain_profile: "general"` for a non-code T3-native instance. Existing
instances default to `"code"`. Both profiles use the same unified hub and
[serialized decision inbox](DECISION_REPORT_INBOX.md).

Create a JSON spec with `project_id`, `environment_id`, `project_root` and
`roles`. Bind `main` and `decision_report_inbox` to the same thread. Include
the inbox binding's `protocol_ref` and `state_ref` as shown in the inbox guide.
Declare resident services under additional role names. Their thread IDs are
reserved from ordinary task ownership. Optional `model_routing` records the
instance's routing preferences.

```sh
node workflow.mjs t3 init --instance "$instance" --file spec.json
# Legacy alias (strictly requires domain_profile: "general"):
node workflow.mjs t3 init-general --instance "$instance" --file spec.json
node workflow.mjs t3 status --instance "$instance"
node workflow.mjs t3 ledger --instance "$instance" --file pending.json
```

For brand-new projects, start with [INTERACTIVE_SETUP.md](INTERACTIVE_SETUP.md) so the setup agent interviews the user and configures roles, schedules, model routing, and `decision_gates` immediately on Day 1.

Use `{"op":"pending"}` in `pending.json`. Initialization creates the native
config, schema-v2 empty inbox and SQLite ledger locally. Existing state is
protected. Use `status` to inspect a previously initialized instance. T3 owns
thread execution, model selection and schedules.

Use the [quality playbook](QUALITY_PLAYBOOK.md) when enabled. Apply the
general evidence checks to the actual decision and its strongest countercase.
Use the existing independent Critic when configured. Keep all review evidence,
execution approvals and account boundaries below. No engineering gate is added.

## Decision review

```json
{
  "domain_guards": {
    "decision_gates": [
      {"scopes": ["allocation"], "require_review_evidence_ref": true, "require_review_verdict": true}
    ]
  }
}
```

The ledger matches the decision's exact `scope` against each gate and applies
all matching requirements, including on revisions. Supply `review_evidence_ref`
as an absolute or instance-relative path to a nonempty regular file, and
`review_verdict` as a nonblank string. The decision retains the resolved path
and required verdict. The domain owner verifies authorship, freshness and
meaning. A review entry grants no authority to execute an action.

General instances disable the PR adapter's approval policy, PR binding,
authorization and action operations. Task registration, owner binding, decisions,
answers and reports use the existing native ledger.
