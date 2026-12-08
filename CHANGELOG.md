# Changes

## Unreleased (`yang/t3code`)

- Add bounded single-crate pre-push guard (`guards/pre-push.mjs`, `node workflow.mjs t3 pre-push`, `runtime/t3-pre-push.test.mjs`, plus opt-in migration `2026-12-08-velocity-prepush-and-two-step-gate2` in `UPGRADE_MIGRATIONS.json`): auto-detects affected crates across root/nested Cargo workspaces (honoring `members`/`exclude`), caps affected crates (`--max-crates`, never `--workspace`), bounds concurrent local builds via OS-locked slots (`--max-slots`, `SIGKILL`-safe) + `CARGO_BUILD_JOBS` + `sccache`, and runs fmt/check/clippy/doc/module-size/Python lint locally before `git push`.
- Add Two-Step Gate 2 Pipeline (`Step 2A` pre-push code convergence `CODE_OK` + `Step 2B` exact-head final receipt `Gate2=APPROVE`, strictly rejecting `Step2A=CODE_OK` alone in `guards/handoff-preflight.mjs`), parallel Gate 1 / cloud VM environment pre-warm (`REVIEW_GATE.md`, `COMPUTE_AND_BENCHMARKS.md`), dynamic three-lane active-working concurrency model (`AUTONOMOUS_FUNNEL_AND_FOLLOWUPS.md`), and the 4-layer merged-ticket completion closed loop (`issue_updated` / `linear_updated` hard preflight blocker, Hub legacy fallback, and 24h Maintenance backfill sweep).
- Add periodic Maintenance long-blocked task audit & two-phase bundled Hub reply router (`guards/blocked-tasks.mjs`, `node workflow.mjs t3 blocked-candidates`, `t3 route-blocked-reply`, `t3 reconcile-blocked-dispatch`, plus opt-in migration `2026-12-08-maintenance-long-blocked-task-audit` in `UPGRADE_MIGRATIONS.json`): detects unhealed `failed`/`interrupted` threads, positive `idle >24h` stalls, verified continuous `APPROVED+CLEAN >24h` unmerged PRs, and `DIRTY`/`UNSTABLE`/active-vote/`Draft >48h` PRs while excluding standing services, explicit holds, external colleague PR watches, and open inbox items; bundles new items into one deduplicated `[INBOX_HANDOFF]` and routes per-member Hub replies directly to each canonical business owner with fail-closed `resend_allowed: false` reconciliation.
- Add cross-project interactive upgrade protocol (`UPGRADE_MIGRATIONS.json`, `UPGRADE_PROTOCOL.md`, `t3/upgrade.mjs`, `node workflow.mjs t3 upgrade-plan` & `t3 upgrade-record`): Maintenance automatically checks read-only for upstream updates on scheduled passes, notifies each project's own Unified Hub via `[INBOX_HANDOFF]` (`kind: decision`) before modifying local workflow files, deduplicates notifications by commit & pending migration identity, verifies native human readback proofs, and persists applied/declined/skipped state atomically with file locking.
- Add Layer 4 behavioral regression evaluation (`node workflow.mjs t3 eval-harness`, `guards/eval-harness.mjs`) tracking Reviewer model tier cohorts, deterministic guardrail compliance, and maintenance communication/intervention trends with strict `--since` windowing.
- Add Layer 2 deterministic guards (`node workflow.mjs t3 lint-standup`, `guards/standup-lint.mjs` for per-clause dual relative+absolute metrics and fixture caveats; `node workflow.mjs t3 sweep-candidates`, `guards/thread-sweep.mjs` for fail-closed Anti-Pileup Auto-Settle Sweep with explicit hold precedence).
- Document Layer 1 thin on-demand sub-protocols (`.workflow/t3/protocols/*.md`, keeping root `AGENTS.md` ≤ 12–13 KB with zero rule loss) in `HARNESS_EVAL_AND_GUARDS.md`.
- Add interactive multi-round onboarding (`INTERACTIVE_SETUP.md`, `skills/workflow-setup/SKILL.md`) and unified `node workflow.mjs t3 init` for both `code` and `general` projects.

## 0.7.1

- Complete paused native-layout migrations with one owner per independent unfinished task; retain completed work and historical candidate records without granting execution.
- Add verified scope release, setup-only provisioning during a pause, and receipt-bound owner transfers that preserve jobs, task IDs and original acceptance.
- Run optional delivery and maintenance as ordinary native-queue tasks with immutable batches, existing cadence and no legacy control sender.
- Preserve scoped assigned-user, professional Slack and project-chat discovery alongside optional Notion intake; never revive the legacy trigger for a paused native instance.

## 0.7.0

- Add durable one-time and fixed-interval runtime schedules with explicit timezone/offset semantics and user-source authorization.
- Coalesce missed triggers, preserve original timing anchors, and support coalesce/skip overlap, pause, resume and cancellation.
- Reuse ordinary task contracts and shared native owner queues; save independent cycle identities, execution proofs and acceptance results.
- Preserve accepted work and uncertain receipts, task holds and existing native schedule sources.
- Allow exploration reports from any actual shared-wake member, with current scheduled run identity.

## 0.6.4

- Accept exact native duplicate-CI dispositions and scoped post-merge handoffs through the existing coordinator progress path.
- Bind post-merge progress to the recorded native decision, scoped acceptance, original head/generation and verified merge SHA while preserving parent successors.
- Reject conflicting identity aliases and evidence from another task, head, merge or decision without rewriting immutable batches.

## 0.6.3

- Preserve same-source applicable CI proof across metadata observations without renewing its original timestamps or accepting changed check surfaces.
- Include already registered PR artifacts in native polling when their task and original owner match, without amending contracts or bypassing holds and exclusions.

## 0.6.2

- Keep read-only PR review targets outside authored-delivery lifecycle actions while retaining findings and review refresh ownership.
- Bind native CI triage handoffs to exact consumed lifecycle sources without changing immutable batches or replaying work.
- Preserve source-task acceptance and reject mismatched heads, owners, native decisions and automatic source acknowledgement.

## 0.6.1

- Add configurable automatic-maintenance intervals, grouped pending inputs and stable per-slot report keys.
- Enforce the interval when work is reserved, sent and begun; preserve running work and already accepted receipts.


## 0.6.0

- Keep independent task contracts while coalescing a shared owner into one durable native queue message.
- Add atomic group cutover, fresh unarchived bindings, and evidenced inheritance of an already running turn.
- Route control batches and existing native schedule events through the same queue, retaining original times and per-cycle acceptance.
- Distinguish proven pre-enqueue rejection from an uncertain send; preserve existing unknown effects for explicit reconciliation.
- Support verified App deep links for unloaded conversations, with one open request per existing receipt and no message replay.
- Scale full GitHub reads to the monitored source count, honor shared rate-limit resets, and stop polling user-excluded PRs without limiting engineering concurrency.


- Preserve the upstream ordinary-work catalog and optional source discovery in the same release.

## 0.5.0 — ordinary exploration and optional discovery

- Default to a verified main conversation and optional source-only discovery, without mandatory legacy roles or registry files.
- Seed an ordinary exploration draft; share acceptance, canonical ownership, native queue, revisable plans and evidence-based completion with other work.
- Add project work packages, dependency admission, multiple PR contracts and direct child report/completion events.
- Add independently optional scoped Linear, Slack and Notion read plans, durable pagination, candidate deduplication and explicit standing acceptance/creation policies.
- Preserve native queue execution proofs and receipts across partial scans, scope invalidation, restart and legacy layout migration.
- Validate with isolated native CLI and connector fixtures; real source access is verified during each installation, not claimed by this release.


## 0.4.0

Remove the direct App Server client and RPC test fixture. Submit event and inbox messages only through `codex queue`, without resume, remote endpoints, session-control calls or model/permission overrides. Require actual idle and busy desktop-consumption evidence before activation; distinguish queue acceptance from receiver execution and preserve uncertain sends.

Keep goal contracts, revisable plans, source ingestion and existing action/CI/review guards. Add native-tool receiver proofs, safe schema-2 migration with backups and paused old tasks, and receipt-preserving recovery. Fix a pre-existing concurrent JSON log rewrite in the collector test fixture using append-only records; production collection stays parallel.

Real desktop tests covered idle consumption, busy turn preservation followed by queued consumption, and current-turn proof verification. The temporary test conversation was archived after completion. See NATIVE_QUEUE_VALIDATION.md for the evidence boundary.

## 0.3.1

Recognize verified absence of hosted CI for exact current repository/head/base with complete empty provider surfaces, an unprotected/rule-free base and matching local validation. Unknown or nonempty checks remain blocked; preserve Gatekeeper, semantic feedback and ordinary merge gates. Include the0.3.0 reactive runtime without changing existing task modes.

## 0.3.0

Add an opt-in reactive runtime for existing instances: durable source events, bounded coalescing, direct owner wakeups, per-task shadow/active/paused/legacy modes, native Codex RPC observation, GitHub polling, immediate inbox delivery and a macOS service entry point. Existing tasks stay on their current driver until explicit cutover.

Separate authorized goal contracts from replaceable implementation plans. Preserve superseded plans and action receipts; invalidate waits and stale action contexts when facts change. Keep original owners, native model/permission settings, complete semantic feedback, CI, review windows and merge guards. Shared scope locks and uncertain-send reconciliation prevent a second driver from replaying work.

Include event/plan/driver regression coverage, a subprocess RPC fixture and portable CLI integration. Real deployment latency and target-host desktop interoperation require verification; no measured performance benefit is claimed. See REACTIVE.md for migration and limitations.

## 0.2.22

Connect authenticated human admission to durable immediate dispatcher intents, guarded native call preparation/claim and existing transport receipts. Coalesce busy service work, persist actual plan coverage watermarks, retain late inputs and uncertain sends, and preserve pure-answer/machine exclusions and all engineering ownership rules.

## 0.2.21

Enforce durable user exclusions for exact stages, scopes and PRs. Preserve explicit skipped state separately from passed work, independent successors, actual dependencies, completed history and active/uncertain receipts. Recheck scope at prepare/claim/final delivery; only a new actual user source lifts an exclusion.

## 0.2.20

Admit canonical terminal-owner continuation recovery to urgent non-human priority immediately. Preserve human precedence, the protected result slot, retry rotation, fixed batches and all existing guarded-resume checks; generic recovery and diagnostics retain their priorities.

## 0.2.19

Recognize the observed exact Gatekeeper approval-with-non-blocking-risk header. Preserve full semantic feedback at prepare, claim and final delivery, latest current-head verdict, CI and normal merge gates. Unknown, conditional, quoted, dismissed or negative verdicts still block.

## 0.2.18

Rotate the protected result slot by prior first-non-human opportunities. An unprocessed batch-tail result keeps its original eligibility instead of repeatedly losing to newer arrivals. Preserve human precedence, ordinary diagnostic rotation, immutable batches and progress-before-ACK guards.

## 0.2.11

Require remaining assessment obligations to stay on the source task; unrelated unfinished goals cannot satisfy its cleanup requirement.

## 0.2.10

Recognize the existing completed-assessment envelope using thread_id for its owner. Prioritize and require task/owner-bound progress without rewriting source payloads or dropping cleanup; preserve generic thread targets and version-1 contracts.

## 0.2.9

Preserve verified merged facts beyond metadata expiry and allow exact-source same-PR refresh closure with fresh head/merge evidence and task-bound progress. Retire only that watch, preserving unfinished parents, immutable batches and external action receipts.

## 0.2.8

Reuse unresolved covering recovery records when the same idle turn has a smaller task set. Preserve immutable scope, new-task/new-turn detection and explicit dispositions; do not rewrite existing duplicates or in-flight work.

## 0.2.7

Prioritize owned terminal results immediately alongside urgent operational work, preserving human precedence, retry rotation and progress/ACK guards. Avoid the thirty-minute aging prerequisite that delayed new deliverables behind old diagnostics.

## 0.2.6

Reconcile unbound recovery diagnostics against unique same-task/owner/preflight continuations with actual execution proof. Require complete task coverage and current-generation evidence; preserve unfinished goals, original source acknowledgement and active jobs.

## 0.2.5

Collect exact-head individual CI checks/statuses and triage new failures before draft/readiness transitions. Deduplicate unchanged failures after task-bound repair or typed-wait disposition; preserve existing owners, required merge checks and closed-PR handling.

## 0.2.4

Rotate unprocessed non-human inputs within equal aged priority using completed-batch history. Preserve human order, in-flight batches and receipts. Distinguish recovery queue admission gaps from offered-but-unhandled recovery in health evidence.

## 0.2.3

Allow ordinary completed-task archival with fresh verified terminal notLoaded evidence. Reuse existing quiescence checks without waking the owner; preserve active/unknown refusal, whole-goal acceptance, pending obligations and unfinished-parent protection.

## 0.2.2

Accept retained designated approval with fresh GitHub acceptance and applicable-rule evidence. Preserve real review identity/commit, complete material-feedback checks, required CI and conditional-head merge. Revoked approval, stale evidence and unsatisfied current-push requirements remain blocked.

## 0.2.1

Add optional release-provenance policy: reject manual mirror PR delivery, require published upstream and automatic-sync evidence for declared consumer pin changes, and require a concrete release-first successor for obsolete mirror PRs. Existing owners and ordinary ungoverned changes are preserved.

## 0.2.0

Add durable PR lifecycle obligations, universal owned-result dispositions, typed expiring waits, action priority with aging, and cached invariant reconciliation. Activation preserves in-flight batch contracts; optional external delivery remains disabled by default.

## 0.1.9

Apply explicit human coordinator model and effort changes at an idle batch boundary through supported native arguments. Preserve other roles and distinguish requested Fast mode from applied settings.

## 0.1.8

Carry explicit execution model and effort preferences into native creation arguments while preserving immutable actions and existing chats. Keep unsupported Fast-tier requests distinct from applied native settings.

## 0.1.7

Retire resolved unsent health alerts before a due recheck replaces their generation disposition. Preserve in-flight batches and later genuine escalations.

## 0.1.6

Add an optional, independently bound outcomes page with scoped create/update guards, duplicate checks and separate delivery, evidence and adoption fields. No live bindings are packaged.

## 0.1.5

Allow ordinary continuation of an unloaded terminal owner with fresh matching native evidence while preserving job, hold, approval, permission and deduplication checks. Document shared scheduler/backend availability and supported recovery.

## 0.1.4

Persist all-author PR feedback and current-head semantic dispositions. Gate enabled PR delivery/merge on complete feedback, deduplicate existing repair routes and preserve active owners. Add a read-only paginated gh collector; optional integrations remain opt-in.

## 0.1.3

Use a ten-minute dispatcher by default for new instances. Preserve the five-minute coordinator work budget and stable watchdog identity buckets. Existing native schedules are not changed by pulling source updates.

## 0.1.2

Add a complete copy-ready installation prompt directly to README. Make it the canonical installation-request entry point and retain START-HERE as the detailed procedure. Runtime behavior is unchanged.

## 0.1.1

Retire resolved recovery health notifications before maintenance admission and before final send authorization. Preserve immutable evidence, active batches, legacy deduplication and future recovery generations. No role, model, permission or scheduler changes.

## 0.1.0

Initial independent macOS/Codex runtime package with per-instance project/chat bindings, empty state, disabled optional external delivery and inherited model preferences.
