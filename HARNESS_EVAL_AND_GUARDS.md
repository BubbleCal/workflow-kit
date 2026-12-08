# Harness Behavioral Regression Eval, Deterministic Guards & Thin Modular Protocols

Inspired by production agent-loop engineering (Layered Harness Architecture), `workflow-kit` pairs **Layer 1 thin on-demand protocols**, **Layer 2 deterministic CLI guards**, and **Layer 4 behavioral regression evaluation** so reliability does not depend on bloated prompts alone.

---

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
