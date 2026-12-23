# Harness Behavioral Regression Eval, Deterministic Guards & Thin Modular Protocols

Apply [task numbering and immediate repairs](TASK_DELIVERY.md) on assignment, before stopping or accepting delivery, and during independent raw conversation audits. Keep existing authority and service state.

Inspired by production agent-loop engineering (Layered Harness Architecture), `workflow-kit` pairs **Layer 1 thin on-demand protocols**, **Layer 2 deterministic CLI guards**, and **Layer 4 behavioral regression evaluation** so reliability does not depend on bloated prompts alone.

---

For [quality playbook](QUALITY_PLAYBOOK.md) adoption, use the normal
retrospective to sample comparable completed tasks. Check first-pass acceptance,
user rework, cost and missing data as described there. Inspect the actual
decision and refinement instead of scoring the presence of fields. Keep
the cadence and observation scope unchanged.

## Layer 1 — Modular Thin Sub-Protocols (`AGENTS.md` Budget: Target ≤ 12–13 KB / Hard Cap ≤ 15 KB)

Keep the root workspace `AGENTS.md` compact (**target ≤ 12–13 KB**, hard cap **≤ 15 KB / ≤ 250 lines**) so every turn stays focused on high-signal invariants:
- **Keep in root `AGENTS.md`**: Core human authorization boundaries (Layer C), standing role table, model routing policy, mandatory Review Gate summary, Loop-3 / concurrency cap summary, and a short index of on-demand sub-protocols.
- **Offload to `.workflow/t3/protocols/*.md` (loaded on demand with zero rule loss)**:
  - `pr-ops-and-votes.md`: Multi-repo `gh` CLI ops, review-channel delivery, format/community vote workflows, CI infra triage, and Release Train registration.
  - `benchmarks-and-check-first.md`: Sandbox `Tier-0` vs `Tier-1` merge criteria, Check-First live-config/telemetry audit, Golden production templates, and dual-number reporting.
  - `cloud-identity-and-vm-hygiene.md`: Auth preflight, IAM/SG `hard_blocker` escalation format, ephemeral VM & artifact self-cleanup, and warm dev VM preservation.
  - `harness-eval-and-sweep.md`: Periodic `eval-harness`, `lint-standup`, and `sweep-candidates` execution rules for Maintenance and Hub standups.

---

## Layer 2 — Deterministic CLI Guards (Instead of Prompt-Only Reminders)

### 1. Standup & Report Dual-Number Linter (`t3 lint-standup`)

Run before publishing daily/weekly standups or highlight summaries:

```sh
node workflow.mjs t3 lint-standup --file <instance>/standup-highlights-YYYY-MM-DD.md [--strict]
```

- **Per-clause dual-number enforcement**: Splits top-level independent performance clauses (keeping parenthesized groups and paired `Cold ..., Warm ... (3.5×)` comparisons intact) and blocks any performance claim that reports:
  - relative change (`%` / `×`) without same-metric absolute `before -> after` numbers (hardware specs such as `16 GiB VM` never satisfy a latency measurement),
  - explicit absolute `before -> after` without relative `%` / `×` (neutral controls labeled `control` / `flat` / `unchanged` are exempt), or
  - `CPU time` without explicit non-wall-clock / EOF qualification.
- **Static parameters ignored**: Non-delta workload parameters (e.g., `95% selectivity`, `99% recall`) are not falsely flagged.
- **Fixture & extreme-multiplier warnings** (promoted to blockers under `--strict`): Flags suspicious non-default/degenerate fixtures (`non-resident`, `legacy v0`, `toy-scale`, `<10M` rows) without caveats and `>10×` headline speedups lacking an explicit narrow-scope qualifier.

### 2. Fail-Closed Anti-Pileup Auto-Settle Sweep (`t3 sweep-candidates`)

Run during periodic Maintenance audits against a fresh `t3_thread_list` JSON snapshot:

```sh
node workflow.mjs t3 sweep-candidates \
  --threads /tmp/threads.json \
  --instance <project>/.workflow/t3 \
  [--train <instance>/services/release-train/train.json] \
  [--preserve-pattern "<project-specific-hold-regex>"]
```

- **Fail-closed hold & evidence guarantees**:
  - Rejects missing or non-object JSON files for required hold sources (`decision-inbox.json`, `t3-workflow.json`, and explicit `--train`).
  - Excludes all standing services discovered from `t3-workflow.json`, pinned threads, non-`completed`/`done` threads (bare `idle` is never treated as completed), any thread in `active_item` / `open_decisions` / `pending_completions`, any explicit hold (`confidential_no_standup: true`, `owner_settleable: false`, `auto-archived-private`, `settled: false`, or matching `preserve_patterns` in either thread metadata or inbox history), active Release Train items, open/draft or unknown/`null`-state PRs (checking both `openPullRequestCount` and `pullRequests`), any positive watch across `watching` / `activeWatchCount` / per-PR `watching: true`, and non-empty or missing background task evidence.
- **Verified auto-settle criteria**: Only threads passing every guard AND backed by a positive closure signal (`release_train_completed`, `archived_readonly_review_or_delegate`, or `inbox_resolved_closure`) enter `settle_candidates`; ambiguous completed threads are separated into `manual_review_candidates`.

### 3. Long-Blocked Task Auditor & Two-Phase Bundled Hub Reply Router (`t3 blocked-candidates`)

Run during scheduled Maintenance passes (gated on `features.blocked_task_audit.enabled === true` when invoked with `--respect-feature-gate`):

```sh
node workflow.mjs t3 blocked-candidates \
  --threads /tmp/threads.json \
  --instance <project>/.workflow/t3 \
  [--prs /tmp/prs.json] \
  [--schedules /tmp/schedules.json] \
  [--state-file <instance>/reports/maintenance/blocked-audit-observations.json] \
  [--respect-feature-gate]
```

- **Four deterministic blocker rules**:
  - **(a) `thread_failed_or_interrupted`**: Unsettled non-active thread in `failed`/`interrupted` state (or `latestTerminalStatus` failed on the current `latestRunId`) without recovery or a newer queued/starting/completed run.
  - **(b) `thread_idle_stalled_24h`**: Unsettled thread with positive `status == "idle"` (never `"waiting"`), not snoozed, not `blockedOnThreadWait`, no active schedule, `pendingBackgroundTasks == []` (missing/null goes to `incomplete_evidence`), and 0 progress >= `idle_hours` (default `24h`, excluding healthy actively watched open PRs awaiting review).
  - **(c) `pr_approved_clean_unmerged_24h`**: Authored open non-draft PR continuously `APPROVED + CLEAN` >= `approved_clean_hours` (default `24h`), requiring transition proof (`approvedAndCleanSince`, OR all three of `approvedAt` + `checksCompletedAt` + `cleanSince`/`mergeStateChangedAt`; missing proof stays in `tracking_approved_clean`, and any newer CI check completion or mergeability transition resets the continuous window).
  - **(d) `pr_stalled_48h` & Active Vote Checks**: Authored open PR stalled >= `pr_stalled_hours` (default `48h`) in `DIRTY`/`CONFLICTING`, `UNSTABLE`, or `Draft`, plus active-pending vote checks gated behind `isVoteActivelyPending` (`format-waived` label and `voteStatus: "waived"` suppress all three vote signals): `pr_vote_deadline_reached`, `pr_vote_missing_deadline_wake` (requiring a PR-specific enabled `once` wake aligned to `voteDeadline`), and `pr_format_spec_vote_48h`.
- **Strict exclusions & coverage gates**:
  - Excludes all standing services from `t3-workflow.json`, pinned/settled threads, subagents (`relationshipToParent == "subagent"` / `isDelegate`; ordinary forks are NOT excluded), explicit holds, external colleagues' PR watches (requiring positive ownership evidence when no GitHub login is configured), and open items in `decision-inbox.json` (`active_item` / `open_decisions` / `pending_completions`; resolved `recent_forwarded` entries with `settled: false` do NOT suppress later independent failures, and per-PR matching ensures an open PR A never hides sibling PR B on the same owner).
  - Orphan PR classification runs only when full thread coverage is proven (`threads_scope == "all"`, `nextCursor == null`, and deduped count equals native `total`), while PRs linked to excluded/held owners are retained before the orphan pass.
- **Anti-spam bundled reporting & two-phase Hub routing**:
  - Bundles new blockers into **one deduplicated `[INBOX_HANDOFF]` (`kind: decision`, `owner_settleable: false`, stable `event_key` from `period_key` + sorted `member_id` fingerprint)** passing `t3 preflight-handoff --task-type exempt`. Maintenance never merges or closes business PRs unilaterally; true orphan PRs offer ownership-confirmation options only.
  - The Unified Hub routes per-member replies (`B1`, `A2+B1`, or `1`/`2`) directly to each member's canonical **`business_owner_thread_id`** via `t3 route-blocked-reply` (persisting `pending_dispatches` with `resend_allowed: false` before sending so interrupted deliveries require readback reconciliation via `t3 reconcile-blocked-dispatch` before any retry, while unselected members remain open).

### 4. Bounded Single-Crate Pre-Push Verification (`t3 pre-push`)

Run before `git push` triggers remote CI on Rust/Python changes (eliminates avoidable compile/lint CI retries without ever running `--workspace` locally):

```sh
node workflow.mjs t3 pre-push --cwd <worktree> --base origin/main [--max-crates 6] [--max-slots 2] [--jobs 4] [--dry-run]
```

- Auto-detects affected crates across root or nested Cargo workspaces (honoring `[workspace] members` and `exclude`), fails closed if affected crates exceed `--max-crates`, bounds concurrent local builds with OS-locked slots (`--max-slots`, `SIGKILL`-safe) + `CARGO_BUILD_JOBS`, auto-enables `sccache` when installed, and runs `cargo fmt --check`, `cargo check -p <crate> --tests`, `cargo clippy -p <crate> --no-deps --tests -- -D warnings`, rustdoc lint (`RUSTDOCFLAGS="-D warnings"`), optional repo `ci/check_module_size.py`, and `ruff` checks on changed `.py` files.

### 5. Issue-Tracker Completion Four-Layer Closed Loop

Never rely on agent memory to keep issue trackers synchronized after PR merges:
1. **Owner Closeout + Hard Preflight (`t3 preflight-handoff --file <handoff.txt> --instance <root>`)**: Keep ticket assignee unchanged during intake/investigation (anti-collision). Once a PR merges into `main` and full issue scope is complete (no explicit open acceptance gate), the owner updates every linked tracker issue's `assignee` (to the canonical project owner, without overwriting another active teammate) and `state = Done`, verifies readback, and fills `issue_updated: <ID> -> Done / <Assignee>` (or `kept-open (<reason>)`) for each linked ticket. When `--instance` / `--workflow-config` is supplied, `t3 preflight-handoff` honors `features.velocity_prepush_two_step_gate2` (enforcing as a hard Blocker when enabled and leaving opted-out/unmigrated instances unaffected; `--exempt-ticket` supports explicit confidential holds).
2. **Unified Hub Legacy Fallback**: If an in-flight legacy owner sends a merged ticket completion missing `issue_updated`, the Hub executes one bounded tracker update before auto-settling.
3. **Periodic Maintenance 24h Backfill Sweep**: On scheduled passes, Maintenance cross-checks PRs merged in the past 24 hours against linked tracker issues and backfills missed `Done` / assignee updates (strictly skipping explicit open holds, teammate-claimed tickets, and confidential exemptions).
4. **Prompt & Protocol Templates**: Embed the post-merge write-back rule in every new `bugfix` / `perf` / `feature` owner launch prompt.

---

## Layer 4 — Lightweight Behavioral Regression Evaluation (`t3 eval-harness`)

Run during scheduled Maintenance passes (e.g. 6h / weekly) to measure whether harness and model-routing changes actually improve real outcomes:

```sh
node workflow.mjs t3 eval-harness \
  --instance <project>/.workflow/t3 \
  [--threads /tmp/threads.json] \
  [--since YYYY-MM-DD] \
  [--reviewer-cutover 2026-12-08T00:00:00Z] \
  [--expected-provider <provider-id> --legacy-provider <old-provider-id>] \
  [--output <instance>/reports/maintenance/<pass>/eval-harness.json]
```

Measures three regression dimensions deterministically from local instance artifacts:
1. **Reviewer tier cohorts (`reviewer_tiers`)**: Compares `baseline_cohort` vs `current_cohort` (split by `--reviewer-cutover` or `t3-workflow.json`) on Gate 1/2 first-pass rate, average rounds, escalation rate, and Gatekeeper/human rejection rate (marking cohorts with `<5` samples as `collecting_baseline`).
2. **Deterministic guardrail compliance (`guardrail_compliance`)**: Tracks configured provider-routing hygiene, Check-First & `preflight-handoff` breach rate, `lint-standup` dual-number compliance across standups, Release Train adoption rate, VM cleanup disclosure rate, and optional thread pileup count.
3. **Communication & report quality (`communication_quality`)**: Aggregates chronological avoidable-intervention rates across `reports/maintenance/*/checkpoint.json` & `intervention-cases.json` (honoring `--since`), plus categorized human pushback patterns.
