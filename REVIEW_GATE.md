# Mandatory Two-Stage Cold-Start Reviewer Gate (`Gate 1` + `Gate 2`)

Standard task-level quality & architecture gate for every installed workflow instance.

## Core Design

Every independent task keeps **one top-level Owner (Worker)** conversation — owning its workspace/worktree, PR watches, remote resources, and the sole reporting channel to the Unified Hub (`工作中心`) — running on the instance's **fast/standard execution model tier** (e.g., `gpt-6.2-sol` / `high`), paired with a **mandatory, independent, cold-start Reviewer** running on the instance's **strongest frontier reasoning model tier** (e.g., `gpt-6.2-astra` / `xhigh`).

- **Fast Worker, Frontier Reviewer, Fresh Eyes**:
  - **T3 Code instances**: launch new task Workers on the configured fast/standard execution model (`t3-workflow.json -> model_policy.task_workers`), and launch each Gate 1 / Gate 2 review (and re-check) as a **new read-only `delegate_task(role: "review")`** explicitly targeting the instance's frontier reasoning model (`model_policy.gate_reviewers`). Never reuse a prior reviewer thread (`t3_thread_send`), and never pass the Owner's defensive chat history.
  - **Codex instances**: launch each review and re-check as a **new read-only cold-start subagent (`spawn_agent`)** on the configured frontier reasoning model, passing only the concise brief, artifacts/diff/evidence, and any prior round's blocking findings.
  - Preserve existing already-running task owners' models without interruption while still invoking the frontier Reviewer model for upcoming Gate 1 / Gate 2 reviews.
- **Universal coverage**: **ALL** implementation, architecture, format/API, bugfix, and benchmark/experiment tasks MUST pass **both `Gate 1` and `Gate 2`** (no Gate-1 bypass for small fixes or exploratory spikes).
  - Pure read-only Q&A/status lookups in the Unified Hub and standing maintenance/cleanup/digest services are exempt.
  - Pure read-only research/survey tasks (no code or benchmark execution) pass `Gate 2` (frontier Reviewer) before sending `completion` to the Unified Hub.

---

## The Two Mandatory Gates

### Gate 1 · Design & Experiment Plan Review (Before Coding / Benchmarking)
Run **before** writing non-trivial code, opening PRs, or launching benchmark jobs. The Owner writes a concise design/plan brief (≤ 1 page) and launches a cold-start Reviewer to audit:
1. **Architectural & Cross-Repo Fit**: Does the file layout, data structure, API, or wire design align cleanly with existing repository conventions (avoiding redundant sidecars, ad-hoc wrappers, or duplicated state)?
2. **Production Grounding (Check-First)**: Are deployment shapes, memory limits, storage tiers, index types, and target query workloads verified read-only rather than guessed?
3. **Necessity & Scope**: Is any default-off `opt-in` flag or breaking/format version genuinely justified? Does the benchmark plan cover realistic baselines and modifiers?

### Gate 2 · Delivery & Evidence Review (Before Hub Handoff or PR Ready)
Run **before** sending `[INBOX_HANDOFF]` (`decision` / `completion` / `review_ready`) to the Unified Hub (`工作中心`), marking a PR Ready, or requesting external review. The Owner supplies the exact diff/commit SHA, CI/test receipts, and benchmark reports to a fresh cold-start Reviewer to audit:
1. **Correctness & Edge Cases**: Logic bugs, concurrency/memory safety, error handling, lifecycle/cleanup integrity, and fast-path preservation under realistic modifiers.
2. **Evidence & Metric Rigor**: Exact-head CI verified, managed-VM benchmark comparable, wall-clock EOF latency / RSS / QPS led with relative `%` / `×` changes, zero unexplained invariant-violating anomalies.
3. **Human-Decision Readiness**: Complies with the instance's human authorization boundaries; if proposing `opt-in` / default-off or format changes, explicitly documents concrete costs/unverified risks and old-reader failure behavior.

---

## Verdict, Convergence & Escalation (Hard Cap: 2 Rounds per Gate)

Each Reviewer returns exactly one verdict:
- **`APPROVE`**: Zero blocking issues. Owner proceeds past Gate 1 to implementation/benchmarking, or past Gate 2 to Hub handoff / Ready PR.
- **`REVISE`**: Concrete, verifiable blocking issues listed by file/line or evidence gap. Owner fixes them and launches **Round 2** as a **new** cold-start Reviewer with the updated artifact and prior checklist.
- **`ESCALATE`**: Substantive architectural/product disagreement remains after **Round 2** (or triggers a human authorization boundary). Stop iterating immediately and send `[INBOX_HANDOFF]` (`kind: decision`) to the Unified Hub presenting **Worker vs Reviewer positions and evidence side-by-side** for Yang's numeric choice (`1` / `2`).

**Strict Anti-Patterns**:
- Never exceed **2 rounds per gate**.
- Never appease a Reviewer by slapping on an unjustified default-off `opt-in` flag.
- Never self-approve or push a task `[INBOX_HANDOFF]` to the Unified Hub without recorded `Gate 1` & `Gate 2` receipts.

---

## Required Handoff Receipt (`[INBOX_HANDOFF]`)

Every task `[INBOX_HANDOFF]` sent to the Unified Hub MUST include:
```text
review_gate: Gate1=APPROVE(<ref>, r1) | Gate2=APPROVE(<ref>, r1) — <1-line key risk verified/cleared>
```
*(Or `ESCALATE(<ref>, r2)` summarizing both Worker and Reviewer positions.)*

The Unified Hub MUST check for `review_gate:` on incoming implementation/experiment handoffs and bounce any unreviewed handoff back to `owner_thread_id` before presenting to the user.
