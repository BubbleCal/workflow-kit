# Mandatory Two-Stage Cold-Start Reviewer Gate (`Gate 1` + `Gate 2`)

Standard task-level quality & architecture gate for every installed workflow instance.

Use [task prompts](TASK_DELIVERY.md#task-prompts) for review requests. Preserve the independent review boundary. A stopped or unavailable review leaves the corresponding gate open.

## Quality at the existing gates

When independent challenges are enabled, require the owner to collect a
blind proposal from a permitted independent source before design. This
precedes Gate 1. Verify what the trial would falsify and how the held-back
case differs. At delivery inspect both outcomes and what changed. A read-only
reviewer never writes evidence or supplies a retroactive challenge.

When [QUALITY_PLAYBOOK.md](QUALITY_PLAYBOOK.md) is in force, provide only
the neutral brief and instructions for opening the plan in the first review
prompt. Form an independent approach and failure test before reading the
owner's choice. Then perform the normal full review. For open designs, Gate 1
compares three mechanisms against the same floor, target and priorities.
Step 2A checks the actual experience, refinement and stopping reason. Require
the design and delivery `t3 quality-check` results on high_value and product
work and verify the artifact and evidence independently. Step 2B checks drift.
Report **Correctness** and **Excellence** separately with one existing verdict.
A better idea needs a concrete mechanism, benefit, cost and test. Keep purely
subjective advice non-blocking. Preserve all existing risk gates and exemptions.

## Core Design

Every independent task keeps **one top-level Owner (Worker)** conversation — owning its workspace/worktree, PR watches, remote resources, and the sole reporting channel to the Unified Hub (`工作中心`) — running on the instance's configured **Worker model tier** (`t3-workflow.json -> model_policy.task_workers`), paired with a **mandatory, independent, cold-start Reviewer** running on the instance's configured **strong Reviewer tier** (`t3-workflow.json -> model_policy.gate_reviewers`, supporting cross-provider adversarial review and hard/simple tiering).

- **Cost-Efficient Worker, Strong Reviewer, Fresh Eyes**:
  - **T3 Code instances**: launch new task Workers on the configured Worker tier (`t3-workflow.json -> model_policy.task_workers`), and launch each Gate 1 / Gate 2 review (and re-check) as a **new read-only `delegate_task(role: "review")`** explicitly targeting the configured Reviewer tier (`model_policy.gate_reviewers.hard` / `hard_fallback` for Tier-1 hard tasks, `model_policy.gate_reviewers.simple` for Tier-2 simple tasks). Never reuse a prior reviewer thread (`t3_thread_send`), and never pass the Owner's defensive chat history.
  - **Strict Helper-Subagent Guard**: Workers MUST NOT spawn frontier Reviewer-tier (`gpt-6.2-astra`) subagents for ordinary helper/exploration tasks — reserve frontier Reviewer models strictly for formal Gate 1 / Gate 2 reviews.
  - **Codex instances**: launch each review and re-check as a **new read-only cold-start subagent (`spawn_agent`)** on the configured Reviewer model, passing only the concise brief, artifacts/diff/evidence, and any prior round's blocking findings.
  - Preserve existing already-running task owners' models without interruption while invoking the configured Reviewer tier for upcoming Gate 1 / Gate 2 reviews.
- **Risk-Tiered Coverage & Anti-Micro-Task Fragmentation**:
  - **Tier 1 · High-Risk / Irreversible Boundaries (Mandatory `Gate 1` + `Gate 2` on `model_policy.gate_reviewers.hard`, falling back to `hard_fallback` on quota limits)**: ALL changes touching any of the **4 irreversible boundaries**—(1) live execution, order signing/submission, cash/wallet/collateral ledger, risk budgets, or `KILL_LIVE`/live-control; (2) database schema/migrations, retention/pruning, backup/archive publication, or release/deploy infrastructure; (3) alerting, monitoring, and fault visibility (`ops.py`, `verify/`, `alert_triage/`, gameday monitor); (4) leak-free data collection, replay fidelity, forward Paper protocol integrity, or strategy/model promotion & benchmarks—as well as any non-trivial feature, architecture, or format/API change MUST pass **both `Gate 1` and `Gate 2`**.
  - **Tier 2 · Simple / Low-Risk Fast Lane (`model_policy.gate_reviewers.simple`)**: Simple tasks (small CI/ops/script patches, routine lightweight offline audits, pure documentation/comment updates, and small test/bugfix patches that strictly do NOT weaken any safety, security, accounting, or data assertion) use the configured `simple` Reviewer tier. Pure documentation/comment updates and non-safety-weakening small test fixes may skip `Gate 1`, batch with related work, and pass a **single-round cold-start `Gate 2`** review (record `Gate1=EXEMPT(tier2_low_risk) | Gate2=APPROVE(<ref>, r1)`).
  - **Anti-Micro-Task Fragmentation**: Do **NOT** split a 1-line unit-test fix or tightly coupled micro-experiment into a standalone T3 task, worktree, PR, and full review cycle; batch related small non-live fixes/experiments into one scoped task/PR.
  - Pure read-only Q&A/status lookups in the Unified Hub and standing maintenance/cleanup/digest services are exempt (`--task-type exempt`).
  - Pure read-only research/survey tasks (no code or benchmark execution) pass `Gate 2` (frontier Reviewer) before sending `completion` to the Unified Hub.

---

## The Two Mandatory Gates

### Gate 1 · Design & Experiment Plan Review (Before Coding / Benchmarking)
Run **before** writing non-trivial code, opening PRs, or launching benchmark jobs. The Owner writes a concise design/plan brief (≤ 1 page) and launches a cold-start Reviewer to audit:
1. **Architectural & Cross-Repo Fit**: Does the file layout, data structure, API, or wire design align cleanly with existing repository conventions (avoiding redundant sidecars, ad-hoc wrappers, or duplicated state)?
2. **Production Grounding (Check-First)**: Are deployment shapes, memory limits, storage tiers, index types, and target query workloads verified read-only rather than guessed?
3. **Necessity & Scope**: Is any default-off `opt-in` flag or breaking/format version genuinely justified? Does the benchmark plan cover realistic baselines and modifiers?
4. **Boundary & Threat-Model Statement**: Explicitly record the **asset at risk**, **supported actors**, **data guarantees**, at least **one realistic operational fault**, and the **specific operation that can cause loss**. For an exclusive wallet, list all internal writers and the trust assumption on the finalized RPC when increasing spendable capacity. Treat any stricter threat model as a design proposal with explicit cost and owner rather than silently rewriting the contract.
5. **Parallel Cloud VM Environment Pre-Warm**: After launching Gate 1 or an architecture review request, owners MAY concurrently wake the shared `warm_dev_vm` or provision an isolated benchmark VM, warm dependency caches, and prepare public baseline datasets. **Hard boundary**: formal candidate-branch benchmark/verification execution STILL blocks until `Gate 1 APPROVE`, and ephemeral VMs MUST be cleaned up immediately if Gate 1 rejects or redirects.

### Gate 2 · Delivery & Evidence Review (Before Merge or Hub Handoff)
Run **before** merging a PR to `main`, sending `[INBOX_HANDOFF]` (`decision` / `completion` / `review_ready`) to the Unified Hub (`工作中心`), or requesting external review:
- **Two-Step Gate 2 Pipeline (Eliminates Serial CI × Review-Round Multiplication Without Weakening Gates)**:
  - **Step 2A (Pre-Push / Parallel Code Convergence)**: After completing implementation and passing bounded single-crate pre-push checks (`node workflow.mjs t3 pre-push`), **BEFORE pushing heavy remote CI (or in parallel with first Draft CI)**, launch a cold-start Reviewer on the exact local diff + pre-push evidence. Iterate locally on `REVISE` findings until code converges to **`Step2A=CODE_OK(<tree_sha>)`** (0 blocking code findings), then push once for full remote CI.
  - **Step 2B (Exact-Head Final Receipt Verification)**: Once remote CI is green on `<green_head>`:
    - If `git diff <step2a_tree> <green_head>` is empty (byte-identical code tree), run a lightweight cold-start Reviewer verification confirming exact-head green CI, benchmark/verification evidence alignment, and zero unauthorized changes → **`Gate2=APPROVE(<ref>, rN)`**.
    - If **any** code changed after Step 2A (e.g., to fix CI), Step 2B MUST review all newly changed code diff normally — never skip reviewing new code.
  - **Strict Preflight Rule**: `t3 preflight-handoff` strictly requires final exact-head `Gate2=APPROVE` (or `Gate2=ESCALATE`); `Step2A=CODE_OK` alone is ALWAYS rejected.
- **CI Sequence (Draft-CI-Suppressed vs Draft-CI-Enabled Repos)**:
  - In repositories that suppress Draft CI (e.g., `.github/workflows/ci.yml` with `draft == false`), do **not** require Gate 2 before marking Ready or run repeated manual Draft `workflow_dispatch` loops. Instead: complete local scoped/full validation while Draft → **mark the PR Ready ONCE** to trigger a single native CI run and watch natively (`watch_pull_request`, rerunning classified `infra_retryable` failures only within the existing limit in `CI_FAILURES.md`) → complete **independent Gate 2 review on that exact green-CI head before merge/handoff**. Reuse applicable exact-head evidence rather than repeating identical runs.
  - In repositories where Draft CI runs automatically, Gate 2 runs before marking a PR Ready, merging, or sending `[INBOX_HANDOFF]`.
  - For **read-only reports** (research/survey/audit deliverables without code changes), verify cited state, claims, denominators, and safety boundaries before `completion`.

The Owner supplies the exact diff/commit SHA, CI/test receipts, and benchmark/evidence reports to a fresh cold-start Reviewer to audit:
1. **Correctness & Edge Cases**: Logic bugs, concurrency/memory safety, error handling, lifecycle/cleanup integrity, and fast-path preservation under realistic modifiers.
2. **Blocking Threshold & Consequence Classification**:
   - Every **blocking** finding MUST include a reachable path from an accepted/supported input, credible operational fault, or pinned dependency behavior to a concrete wrong outcome under the contract. A synthetic/unit fixture may establish that path; mark production frequency `unknown` unless observed. A malformed input can block if it reaches a supported parser and changes a monetary outcome.
   - Explicitly distinguish five consequence classes: **false accounting**, **lost incident**, **duplicate notification**, **loss of availability**, and **absent evidence**.
   - Mark low-impact attribution nuisance and out-of-contract assumptions as **advisory** (non-blocking) unless concrete evidence changes their consequence.
   - **Non-Waivable Red Line**: Reviewers MUST NEVER waive real-money/financial or data-safety invariants.
3. **Evidence & Metric Rigor**: Exact-head CI verified, managed-VM benchmark comparable, wall-clock EOF latency / RSS / QPS led with relative `%` / `×` changes, zero unexplained invariant-violating anomalies.
4. **Human-Decision Readiness**: Complies with the instance's human authorization boundaries; if proposing `opt-in` / default-off or format changes, explicitly documents concrete costs/unverified risks and old-reader failure behavior.

---

## Verdict, Convergence & Escalation

Each Reviewer returns exactly one verdict:
- **`APPROVE`**: Zero blocking issues. Owner proceeds past Gate 1 to implementation/benchmarking, or past Gate 2 to exact-head merge / Hub handoff (or Ready PR where Draft CI runs automatically).
- **`REVISE`**: Concrete, verifiable blocking issues listed by file/line or evidence gap (each meeting the reachable-path and consequence-classification rules above).
  - **When Worker AGREES with the findings (constructive convergence)**: fix directly and launch the next **new** cold-start Reviewer round with the updated artifact and prior checklist. **Do NOT escalate unanimous bugfixes to the Unified Hub** (up to the configured constructive sanity cap per gate — default **3 rounds/gate** in `t3-workflow.json -> model_policy.gate_reviewers.max_unanimous_fix_rounds_per_gate`; escalate early only if the same blocking issue repeats without converging).
- **`ESCALATE`**: **Substantive architectural/product disagreement** between Worker and Reviewer remains after **Round 2**, a blocking issue fails to converge, or a human authorization boundary is triggered. Stop iterating immediately and send `[INBOX_HANDOFF]` (`kind: decision`) to the Unified Hub presenting **Worker vs Reviewer positions and evidence side-by-side** for the user's numeric choice (`1` / `2`). Do **not** run a meta Gate 2 on a Gate 1 escalation memo.

**Convergence & Caller-Sweep Rules**:
- **First-round full caller sweep**: Round 1 review MUST inspect **all callers** of the disputed decision in one pass rather than surfacing sibling callers one round at a time.
- **Scoped follow-up rounds**: Later rounds recheck only the original failure, affected callers, and newly introduced consequential regressions.
- **Permutation bundling & residual nuisance**: Group permutations with the same underlying effect into one finding; present any residual nuisance with its observed impact and explicit owner rather than blocking on cosmetic attribution.
- Keep agreed repairs within the configured **3-round constructive cap per gate**, use the existing escalation on substantive disagreement or cap exhaustion, and never waive financial or data-safety invariants.

**Strict Anti-Patterns**:
- Never escalate to the Unified Hub merely because Round 2 found a concrete bug that the Worker already agrees to fix.
- Never exceed **2 rounds** on an unresolved design/product disagreement or the configured **3 constructive fix rounds per gate** without escalating.
- Never spawn frontier Reviewer-tier (`gpt-6.2-astra`) subagents for ordinary Worker helper/exploration work outside formal Gate 1 / Gate 2 reviews.
- Never appease a Reviewer by slapping on an unjustified default-off `opt-in` flag.
- Never treat physical line count (LOC) as a hard pass/fail gate; judge simplification by real reduction of architectural complexity and deletion of redundant designs/mechanisms alongside preserved safety invariants and measured performance gains.
- Never block on out-of-contract assumptions or low-impact attribution nuisance without a contract-level consequence path, and never waive real-money or data-safety invariants.
- Never self-approve or push a task `[INBOX_HANDOFF]` to the Unified Hub without recorded `Gate 1` & `Gate 2` receipts (except a genuine `Gate1=ESCALATE` `kind: decision` before coding).

---

## Required Handoff Receipt (`[INBOX_HANDOFF]`)

Every task `[INBOX_HANDOFF]` sent to the Unified Hub MUST include:
```text
review_gate: Gate1=APPROVE(<ref>, r1) | Gate2=APPROVE(<ref>, r1) — <1-line key risk verified/cleared>
```
*(When using Two-Step Gate 2, you may record `Gate1=APPROVE(<ref>, r1) | Step2A=CODE_OK(<sha>) | Gate2=APPROVE(<ref>, r2)` — final `Gate2=APPROVE` is mandatory and `Step2A=CODE_OK` alone fails preflight. Tier-2 pure docs / non-safety-weakening small test fixes use `Gate1=EXEMPT(tier2_low_risk) | Gate2=APPROVE(<ref>, r1)`; pre-coding escalations use `Gate1=ESCALATE(<ref>, r2)` on `kind: decision`.)*

The Unified Hub MUST check for `review_gate:` on incoming implementation/experiment handoffs and bounce any unreviewed handoff back to `owner_thread_id` before presenting to the user.
