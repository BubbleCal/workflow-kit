# Cross-Project Report-Digest Routing & Host-Pool Slot Protocol

This protocol governs non-blocking informational reports across all active T3 workflow projects (`project-alpha`, `project-beta`, `project-gamma`, `project-delta`, `project-epsilon`) and keeps human attention bounded without losing searchable history.

## 1. Report Tiers & Delivery Surface

| Tier | Scope | Delivery |
|---|---|---|
| **P0 / P1** | Real human decisions, urgent production/fund/data risks, actionable failures, explicit user-requested immediate answers | Deliver **immediately** on the existing Hub / Command Center channel (unchanged). |
| **P2** | Substantive non-urgent completions, milestones, periodic health/research/company digests | Batch into **10:00 / 18:00 `Asia/Shanghai`** logical editions (`YYYYMMDD-1000` / `YYYYMMDD-1800`). **One card per task** (update/consolidate in place; supersede earlier progress). **Silent when empty**. |
| **P3** | Routine heartbeats, zero-sample checks, low-signal background telemetry, superseded progress | **History only** (`history_only: true` when archived in `web_reports`; zero unread badge, zero active feed bounce-back, zero forged `read_at`, fully searchable in Command Center report history via `?report_history=1&report_archive=1`). |

- **Answer on original cards**: Replies to user questions/follow-ups attach to the existing card instead of opening new routine report cards.
- **No bulk mark-read / no physical deletion**: Archiving sets explicit `history_only: true` on `web_reports` (`read_at` remains untouched, never forged or cleared). One-time consolidation edits may carry `preserve_read_revision` (64-hex SHA-256 of the prior revision) so an intervening user read is preserved while future substantive updates still surface as unread.

## 2. Global Edition Cap, Host-Pool Partitioning & Staggered Windows

- **Hard Global Cap**: At most **5 P2 topics total per logical edition** across ALL active projects combined (`3 + 2 = 5`).
- **Unified Logical Edition Key**: Every project on every host uses the exact same logical edition key `YYYYMMDD-1000` or `YYYYMMDD-1800` in `Asia/Shanghai` (never offset keys like `1005`/`1015`).
- **Host Pools & Staggered Offsets** (`min_spacing_seconds: 180`, `slot_expiry_minutes: 90`):
  - **`host-a` pool (`host_pool_cap: 3`)**:
    - `project-alpha`: offset `+0m` (`10:00` / `18:00` CST, recurring schedules)
    - `project-beta`: offset `+5m` (`10:05` / `18:05` CST, event-armed one-shot + 6h Maintenance `cursor.json`/orphan `events/` recovery)
  - **`host-b` pool (`host_pool_cap: 2`)**:
    - `project-gamma`: offset `+10m` (`10:10` / `18:10` CST, recurring schedules)
    - `project-delta`: offset `+15m` (`10:15` / `18:15` CST, recurring schedules)
    - `project-epsilon`: offset `+20m` (daily silent `18:20` CST recovery/digest schedule on `project-epsilon` Hub; morning `10:20` one-shot armed ONLY when morning P2/overflow exists; NEVER create an evening `18:20` one-shot timer)

## 3. Two-Phase Host-Pool CLI Protocol (`t3/digest-slot.mjs`)

Each project writes **ONLY inside its own workspace** (`services/hub-digest/editions/<slot>.json`) and reads host-pool peer `policy.json`, `events/*.json`, and `editions/*.json` strictly **read-only** under a short-lived advisory host-pool lock:

1. **Allocate (`Phase 1`)**:
   ```bash
   node workflow.mjs t3 digest-allocate \
     --instance <root> --slot <YYYYMMDD-1000|1800> \
     --ranked <ranked.json> --out <alloc.json>
   ```
   - Fail-closed: corrupt/unreadable peer state returns `status: "blocked_peer_unreadable", allocated_cap: 0`.
   - Anti-starvation: ranks projects by `consecutive_missed_grants` desc -> `last_served_slot` asc -> `best_priority_rank` asc -> `oldest_received_at` asc -> `project_id` asc.
   - Deduplicates against prior `delivered`/`awaiting_readback`/`publishing` `selected_keys`.
   - Never creates extra retry schedules on recurring projects (`project-alpha`, `project-gamma`, `project-delta`) or `project-epsilon` evening (`18:20`).

2. **Publish Gate (`Phase 2a`, immediately before writing Web/chat)**:
   ```bash
   node workflow.mjs t3 digest-publish-gate --instance <root> --slot <YYYYMMDD-1000|1800>
   ```
   - Runs own `delivered`/`awaiting_readback`/`publishing` guard **BEFORE** expiry -> returns `reconcile_required` without releasing `allocated_count`.
   - Enforces `+90m` expiry (`expired_deferred`), peer in-flight deferral (`wait_peer_in_flight`), and `180s` terminal spacing (`wait_spacing`).
   - Transitions `reserved -> publishing` only when safe (`allow_publish: true`).

3. **Finalize (`Phase 2b`, immediately after publishing or reconciliation)**:
   ```bash
   node workflow.mjs t3 digest-finalize \
     --instance <root> --slot <YYYYMMDD-1000|1800> \
     --status delivered|awaiting_readback|cancelled \
     [--published-at <ISO>] [--reconciled-unsent-web --reconciled-unsent-chat]
   ```
   - **Partial-publication guard**: Because Web (`decision-inbox.json`) is written before native chat, `--status cancelled` is REJECTED unless **BOTH** `--reconciled-unsent-web` and `--reconciled-unsent-chat` are verified. If Web already published and only chat is missing, keep `allocated_count` charged, send ONLY the missing chat surface, and finalize `delivered`.

## 4. Maintenance-vs-Hub Responsibility Split

- **Workflow Maintenance (`工作流维护`)** owns workflow rule updates, cross-project rollouts, migrations, backlog reconciliations, schedule-policy edits, and periodic recovery audits (passing independent Gate 1/2).
- **Unified Hub (`工作中心`)** owns intake, dispatch, owner coordination, read-only acceptance, **single-writer `decision-inbox.json` installation**, and irreplaceable human-authorization entry points. Hubs NEVER execute multi-file workflow rollouts or migrations in-thread.
