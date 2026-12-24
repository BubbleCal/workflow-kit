# Workflow Kit: T3 branch

On owner updates, apply [Coordinate owner reports](DECISION_REPORT_INBOX.md#coordinate-owner-reports) before routing, presenting or settling. Verify the original outcome and any missing authorized step before asking the user.

Apply [task numbering and immediate repairs](TASK_DELIVERY.md) on assignment, before stopping or accepting delivery, and during independent raw conversation audits. Keep existing authority and service state.

For brand-new T3 project setup or reconfiguration, read INTERACTIVE_SETUP.md
(do not silently create an off-by-default empty shell: run Phase 0 workspace/model/connector
discovery + 2–4 adaptive interactive Q&A rounds, confirm the blueprint, and initialize
enabled services immediately via `node workflow.mjs t3 init`). For installed T3
instances, read T3_NATIVE_WORKFLOW.md, T3_ATTENTION.md, DECISION_REPORT_INBOX.md,
REVIEW_GATE.md, AUTONOMOUS_FUNNEL_AND_FOLLOWUPS.md, RELEASE_TRAIN.md,
COMPUTE_AND_BENCHMARKS.md, HARNESS_EVAL_AND_GUARDS.md, UPGRADE_PROTOCOL.md and
the instance t3-workflow.json. Keep workspace AGENTS.md concise (target ≤ 12–13 KB,
hard cap ≤ 15 KB / ≤ 250 lines); offload low-frequency operational procedures into
thin on-demand sub-protocols under `.workflow/t3/protocols/*.md` and executable
guards (`t3 pre-push`, `t3 lint-standup`, `t3 sweep-candidates`, `t3 blocked-candidates`,
`t3 route-blocked-reply`, `t3 eval-harness`, `t3 upgrade-plan`,
`t3 upgrade-record`). T3 owns runs, queues, native questions/attention,
waits/watches and schedules. Never start a local runtime, polling/wake relay,
Codex queue/launchd transport or another execution state machine for T3 work.

Canonical native code lives in t3/; shared business evidence checks in guards/.
Runtime paths remain compatibility exports or separate legacy-profile code.
Native CLI/ledger execution must work with no runtime/ directory installed.
Keep contracts, source provenance, human authority, policies and action receipts
without treating a local recorded outcome/attention label as T3 state. Use the
actual native controls. Preserve paused collectors and exact owner resumptions.

Proactively find a stronger mechanism before committing to an open design.
On enabled instances register the original assignment with `t3 quality-check
--stage start --instance <root> --file <intake.json>`. For product and high-value
work first solicit a blind challenge, then test both paths on a real case
and a held-back case. Use the actual result to choose what to ship.

Apply [QUALITY_PLAYBOOK.md](QUALITY_PLAYBOOK.md) to your own work and
include it in new task briefs. Name the floor, the outcome to beat and the
tradeoff. For open designs compare conservative, first-principles and ambitious
approaches. Require an independent challenge on high-value and product work.
Review correctness and excellence separately. Inspect, refine and recheck the
result before delivery. Keep routine work proportional to its scope.

Keep one original owner/thread per independent task and preserve its model,
reasoning/options and actual native Full access. For new tasks, use the
instance's role-split model policy (fast/standard execution model for Workers,
strongest frontier reasoning model for Gate 1 & Gate 2 Reviewers). Every
implementation, architecture, format/API, bugfix or benchmark task MUST pass
the mandatory two-stage cold-start Reviewer Gate (REVIEW_GATE.md: Gate 1
design/plan + boundary/threat-model review before coding/benchmarking, with
parallel VM/cache/baseline pre-warm allowed while formal bench blocks on Gate 1
APPROVE + Two-Step Gate 2: Step 2A pre-push code convergence to `CODE_OK` after
bounded single-crate `t3 pre-push`, followed by Step 2B exact-head green-CI
verification issuing final `Gate2=APPROVE`; `Step2A=CODE_OK` alone never
satisfies `t3 preflight-handoff`; fresh read-only
`delegate_task(role: "review")` on the frontier Reviewer model each round;
blocking findings require a contract-level reachable path & consequence class,
first round sweeps all callers, and reviewers never waive money/data invariants;
when Worker agrees with Reviewer's verifiable bug/edge-case fixes, fix directly
and continue up to 5 constructive rounds/gate without escalating to the Unified
Hub; `ESCALATE` Worker vs Reviewer side-by-side after Round 2 only on genuine
disagreement, non-converging stall, or a human approval boundary). Work independently inside
accepted scope. Every instance uses **one unified pinned hub** (`工作中心`)
binding both `roles.main` and `roles.decision_report_inbox` to the **same
thread ID** (DECISION_REPORT_INBOX.md): run it on a strong human-communication
model to handle ad-hoc queries/manual dispatch and the serialized
`[INBOX_HANDOFF]` queue (**Hard Role Boundary**: the Unified Hub NEVER edits
product code, runs builds/tests/benchmarks, or opens/reviews/merges PRs in-thread;
every user work/coding/PR/deep-research request in the Hub is by standing contract
an explicit request to dispatch an independent Worker via `t3_thread_launch` or
forward to the canonical owner via `t3_thread_send`, overriding T3's generic
single-thread coding default; **actively rewriting** dense technical owner handoffs
into clear, intuitive prose while preserving exact numbers/risks — never
mechanically forwarding raw worker text; **by default across all instances** (`hub_inbox_clarity.enabled !== false` / `hub_inbox_batch_cards.enabled !== false`), a lone human `0` ALWAYS replays and re-displays the exact active interactive HTML decision card(s) via `t3 inbox-replay --render-out` + `html_render` (strictly read-only, zero state mutations) before any routing; render up to `batch_size` (default 3) collapsible inline HTML cards via `t3 inbox-render-batch` + `html_render`, **auto top-up & re-render all active cards** whenever a new eligible item arrives while `len(active_batch) < batch_size` (preserving existing slot letters/snapshots via `t3 inbox-top-up-plan`, queueing silently only once the batch is full), and parse batch replies (`A1 B2 C1`) fail-closed via `t3 inbox-parse-batch-reply`; positive choices act on `active_item`/`active_batch`;
ad-hoc queries/dispatch run immediately without clearing `active_item`). Owners
queue real decisions, review conclusions, hard blockers
and substantive completions there via `t3_thread_send(mode: "queue")`, not native
Ask cards; no side chat, duplicate permission question or routine digest. On
upgrading an older split instance, automatically merge them by retaining
`roles.decision_report_inbox` and retiring old `roles.main`. Discovery classifies/deduplicates and queues authorized tasks; it must not execute an
independent review itself. Under AUTONOMOUS_FUNNEL_AND_FOLLOWUPS.md, owners run a
mandatory Loop 3 completion-lead relay to Discovery before final completion handoff
(batching small items, never spawning 1-line micro-tasks), Discovery applies a
Stage-0 cheap feasibility funnel before opening worktrees/PRs and admits eligible
non-irreversible follow-ups autonomously up to the configured active-working-only
concurrency caps (default `<= 4`, or dynamic 3-lane `bugfix`/`perf`/`feature` caps),
every hotfix/revert closes its missing automated pre-check, exploratory work declares
upfront thresholds + default Kill Dates, and blocked ambitious goals are tracked in
IMPOSSIBLE.md for periodic re-evaluation. An agent-authored installation message grants no human
product authority.

Use [independent judgment](QUALITY_PLAYBOOK.md#when-to-challenge-a-decision)
even after a selection. Check for material mistakes before acting. Pause
only the disputed effect, explain the evidence, cost and safer alternative,
and clarify once through the existing channel. Respect informed choices.

Apply the installed instance's latest verified human approval scope before
asking permission. Under its three-category policy, only breaking/format change,
possible negative Enterprise effects and Slack/GitHub comments need approval;
ordinary accepted work/Ready/eligible merge needs no personal-review answer.
Reuse applicable actual grants. Missing owner assessment is investigation, not
a blanket human approval request. Technical checks remain automatic waits.

Preserve all original scope, explicit stops, CI/GK/feedback, designated review,
channel/window, dependency and expected-head boundaries. Reconcile unknown
sends before retrying; neither a new key nor a new execution platform clears
an uncertain receipt. Do not interrupt healthy owners or reset models/settings.
Never edit T3's own DB. On existing/migrated instances, paused source polling or
schedules stay disabled until actual explicit authority resumes them (a workflow
refactor is not such a resume); on fresh setup or explicit reconfiguration, the
user's confirmed interactive blueprint (`INTERACTIVE_SETUP.md`) directly authorizes
enabling all selected services and schedules on Day 1.

Honor the installed instance's verification execution policy. For CI/VM routing,
run full correctness test suites in CI and performance measurements/builds
on managed VMs (reuse one shared `warm_dev_vm` per region with shared compiler
cache and deletion hold; run benchmarks on isolated ephemeral VMs against Golden
Benchmark Fixtures, COMPUTE_AND_BENCHMARKS.md); never run `--workspace` full builds
or local benchmark probes on a shared devbox, while running bounded single-crate
`t3 pre-push` (OS-locked slots + `CARGO_BUILD_JOBS` + `sccache`) before `git push`
to eliminate compile/lint CI retries. Editing, static checks and evidence inspection stay
local. Before queuing an `[INBOX_HANDOFF]`, pass `t3 preflight-handoff` with 0
blockers (including final exact-head `Gate2=APPROVE` and verified `issue_updated`
on merged ticket completions). Honor each instance's `t3-workflow.json` feature switches: when
`features.standup_lint.enabled === true`, pass `t3 lint-standup` before
publishing standup/highlight drafts (passing `--strict` when
`features.standup_lint.strict === true`); when
`features.anti_pileup_sweep.enabled === true`, run fail-closed
`t3 sweep-candidates` during Maintenance (auto-settling only when
`dry_run_only !== true`); when `features.blocked_task_audit.enabled === true`,
run `t3 blocked-candidates --respect-feature-gate` during Maintenance and
escalate new long-blocked tasks in one deduplicated bundled `[INBOX_HANDOFF]`
to the Unified Hub (when `escalate_to_hub !== false`; Hub routes replies per
member via `t3 route-blocked-reply` / `t3 reconcile-blocked-dispatch`, and
Maintenance never unilaterally closes or merges business PRs). During scheduled Maintenance passes, run read-only
`t3 eval-harness` (`HARNESS_EVAL_AND_GUARDS.md`) and automatically check
upstream `workflow-kit` read-only via `t3 upgrade-plan` (`UPGRADE_PROTOCOL.md`),
notifying the project's Unified Hub via `[INBOX_HANDOFF]` before modifying local
workflow files. On CI failures, classify via `t3 classify-ci` (auto-rerun
`infra_retryable` flakes up to 2× per head SHA, escalate vote gates with a
native once schedule for any clock deadline). Register merged multi-repo
upstream commits with the standing Release Train (`RELEASE_TRAIN.md`) instead
of spawning per-owner polling timers. Preserve completed evidence and useful
healthy compile output; route not-yet-started stages appropriately.
Validate with node workflow.mjs test in the required execution environment;
targeted tests are under runtime/t3-*.test.mjs.
Tests package both t3/ and guards/ so native code is checked independently of
legacy execution modules. Instance data, credentials and native proof artifacts
stay outside the public source repository. Preserve unrelated local changes.
