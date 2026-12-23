# Autonomous Validation Funnel, Auto-Followups & Capability Frontier (`AUTONOMOUS_FUNNEL_AND_FOLLOWUPS.md`)

Apply [task numbering and immediate repairs](TASK_DELIVERY.md) on assignment, before stopping or accepting delivery, and during independent raw conversation audits. Keep existing authority and service state.

Reusable protocol for installed T3-native workflow instances. When code generation gets 10–100× cheaper, the true bottleneck shifts from **writing code** to **verifying work, deciding quickly, killing non-viable bets on time, and turning completed work into high-ROI next tasks without spamming the human**.

---

Include [quality dispatch](QUALITY_PLAYBOOK.md#dispatch) in manual and
Discovery prompts on adoption. For open-ended work compare mechanisms using
the same Stage-0 checks. Pass the goal and constraints through to the owner
without prescribing the first viable implementation. At Loop 3 retain any
reusable refinement lesson locally and batch only actionable follow-ups.

## 1. Stage-0 Cheap Feasibility Funnel (Kill Early, Before Opening PRs)

Do **not** pay the full cost of an isolated worktree, PR, CI cycle, and multi-round Gate 1/2 review just to discover that an idea lacks data, liquidity, API access, or basic viability.

1. **Cheapest check first**: Before `Discovery` (or an exploration owner) registers and launches a full research/feature worktree, run a lightweight **Stage-0 feasibility probe** against hard pass/fail floors (data availability/licensing, real-world cost/fee math, minimum sample count, observable API/schema constraints).
2. **Kill at Stage 0**: Ideas that fail hard floors are logged immediately—along with the exact failing check and unlock condition—into `IMPOSSIBLE.md` and **stopped without opening a PR or worktree**.
3. **Invest full rigor in survivors**: Reserve full isolated worktrees, benchmarks, and cold-start Gate 1/2 reviews for candidates that pass Stage 0.

---

## 2. Autonomous Follow-Up Admission & Completion-Lead Relay (Loop 3)

Turn every completed task, benchmark, and production hotfix into a self-improving pipeline—without interrupting the human for routine non-irreversible follow-ups.

### A. Mandatory Completion-Lead Relay (`Loop 3`)
Before any task owner sends its final `kind: completion` `[INBOX_HANDOFF]` to the Unified Hub (`工作中心`):
1. **Audit `Unresolved` items, residual bottlenecks, and hotfix root causes** discovered during the task.
2. **Submit concrete, data-ready, non-irreversible follow-ups directly to `Discovery`** via `t3_thread_send(mode: "queue")` (including exact scope, evidence links, and acceptance criteria), and record the submission (or explicit reason none is warranted) in the handoff `summary`.
3. **Anti-Micro-Task Fragmentation**: Batch related small follow-ups into one coherent scoped lead. Never spawn a standalone task/worktree/PR for a 1-line test tweak or trivial cleanup.

### B. Discovery Autonomous Intake & Concurrency Cap (Plan A Role Split)
- **Plan A Split**:
  - **Direct human requests** typed in the Unified Hub (`工作中心`) are registered and launched directly by the Unified Hub through the same shared `workflow.mjs t3 ledger` CLI.
  - **Machine-originated leads** (Loop 3 completion follow-ups, periodic exploration slot refills, and Maintenance audit findings) route silently into **`Discovery`**.
- **Autonomous Admission**: When an instance holds standing human authority for non-irreversible autonomous admission (configured in `t3-workflow.json`), `Discovery`:
  1. Reconciles live state and deduplicates against existing active/settled tasks and open PRs;
  2. Applies the **Stage-0 feasibility check** and **anti-micro-task batching**;
  3. Enforces the instance's **active-working-only concurrency caps** (excluding standing services, `pending_completions`, release-propagation waits, explicit holds, and PRs purely `waiting` on external human review):
     - Small/conservative projects default to a single cap (`<= 4` concurrent autonomous tasks);
     - High-throughput engineering projects may enable a **dynamic three-lane model** (`bugfix_lane` + `perf_lane` + `feature_lane`, each independently capped in `t3-workflow.json`, e.g., `8 / 8 / 8` with a per-scan launch throttle such as `max_new_launches_per_scan = 5`) so long-running perf/architecture work never starves quick bugfixes or clearly scoped features. Well-defined `feature_lane` work still requires zero unresolved human design debate and escalates at Gate 1 whenever touching public APIs, breaking formats, or production regression risks;
  4. Registers via `workflow.mjs t3 ledger`, launches on the configured Worker model tier (`hard` vs `simple`), verifies native startup via `t3_thread_read`, and binds the owner (`bind_owner`)—**never asking the human to approve routine non-irreversible follow-up admissions**.
- **Strict Human-Gated Red Lines**: Follow-ups touching irreversible boundaries (production live trading/capital/risk changes, external payments/credentials, breaking/format changes, outbound external user messages, or destructive deletions) NEVER auto-execute; they remain strictly human-gated via the Unified Hub (`kind: decision`).

---

## 3. Three Validated-Velocity Signals & Default-Kill Discipline

Track three compact health signals during periodic `Maintenance` audits rather than raw PR count:

1. **Verification Signal — Hotfix / Revert Rate**:
   - Every hotfix or revert exposes a **missing automated pre-check** (for example, testing schema/migration verification only on fresh empty databases while missing sanitized real-production schema snapshots).
   - **Rule**: Every hotfix or revert MUST either include the missing regression check directly or submit a concrete Loop-3 follow-up lead to `Discovery` to close that defect class permanently.
2. **Decision & Shipping Signal — Merged-but-Undeployed Inventory**:
   - Code merged to `main` that sits undeployed accumulates integration drift and delays real-world feedback ("warehouse inventory").
   - Flag eligible merged changes accumulating across idle windows so they ship promptly under the instance's release/safety gates.
3. **Killing Signal — Default-Kill On-Time Rate**:
   - *"Code is cheap. Promises aren't."* Every exploratory feature, strategy experiment, or temporary workaround MUST declare upfront:
     - a **concrete quantitative success threshold**, and
     - an explicit **Kill Date**.
   - If the threshold is not met by the Kill Date, **kill and clean up by default** (archive evidence, stop temporary VMs/services, close stale PRs) instead of letting zombies accumulate.

---

## 4. Periodic 10× / 100× Paradigm Check & True Simplification

- **Avoid 100% 10%-tweak drift**: Reserve periodic `Discovery` / exploration slots to ask the clean-slate 10× question (*"If we redesigned this workflow/product from scratch today with current agents and zero legacy baggage, what would we build?"*) instead of spending every cycle on incremental local patches.
- **No Arbitrary Line-Count Guilliotines**: Never treat physical lines of code (LOC) as a hard pass/fail KPI. Judge refactoring and consolidation by genuine architectural simplification, deletion of redundant mechanisms, preserved safety invariants, and measured latency/resource gains.

---

## 5. Living Capability-Frontier Log (`IMPOSSIBLE.md`)

Maintain a concise `IMPOSSIBLE.md` at the workflow instance root (or repository root) recording ambitious goals that were attempted or audited and failed/blocked:
- **Goal / Task**
- **Exact Failed Check or Missing Input** (never vague hand-waving)
- **Concrete Unlock Condition** (what new model capability, dataset, or verification harness would justify retrying)
- **Last Checked** (date + artifact link)

When stronger models ship, new verified data arrives, or new verification harnesses land, `Discovery` and `Maintenance` review `IMPOSSIBLE.md` and re-activate unlocked entries with improved inputs and checks.
