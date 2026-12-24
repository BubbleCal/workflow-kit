# Cross-Project Interactive Upgrade Protocol (`Maintenance -> Unified Hub -> Maintenance`)

For an authorized update, check [Coordinate owner reports](DECISION_REPORT_INBOX.md#coordinate-owner-reports) in the active project instructions, generated prompts and bound Hub. Correct relay-only role limits. Send one quiet policy update and read back its actual run without changing decisions or starting business work.

Apply [task numbering and immediate repairs](TASK_DELIVERY.md) on assignment, before stopping or accepting delivery, and during independent raw conversation audits. Keep existing authority and service state.
Wire [initiative tracking chats](TASK_DELIVERY.md#initiative-tracking-chats) into kickoff, scope changes and existing maintenance checks. Verify the Chats group and preserve manual bindings and prior choices.
Choose a unique two-letter uppercase project `task_prefix`. Wire the guard, assignment and audit steps into actual project instructions and enabled native prompts. For existing installations set `features.repair_check.enabled` and `task_number_cutover` once within the authorized scope, backfill and verify.
Verify that project instructions and enabled assignment, review and callback producers use [task prompts](TASK_DELIVERY.md#task-prompts) from the installed kit. Reuse existing references. Check the actual recipient text for conflicting local instructions and run the offline examples. Preserve current schedules, permissions, queued work and paused services.

Every T3-native instance's **Maintenance** role (`roles.maintenance`) **automatically checks read-only for upstream `workflow-kit` updates** on its scheduled passes — and **notifies the user for approval through that project's own Unified Hub (`工作中心`) before modifying any local workflow files**.

---

For `2026-12-13-hub-inbox-clarity`, check pending menus and local reply
bindings for an existing actionable `0` before adoption. Resolve conflicts
explicitly before enabling. Carry [the defaults](DECISION_REPORT_INBOX.md#hub-inbox-defaults)
into the instance Hub, owner, discovery and enabled Maintenance instructions.
Verify read-only replay preserves pending items, drafts and their numbering.
A kit checkout alone does not enable this behavior in an existing project.

For `2026-12-14-hub-inbox-batch-cards` and `2026-12-18-hub-batch-cards-auto-top-up`,
adopt [Batch interactive HTML cards](DECISION_REPORT_INBOX.md#batch-interactive-html-cards-featureshub_inbox_batch_cards)
in the instance Hub instructions (`t3 inbox-render-batch`, `t3 inbox-top-up-plan`,
`t3 inbox-parse-batch-reply`, and `t3 inbox-replay` batch support), keeping
`active_item` aligned with the first returned slot, freezing `presented_snapshot` on every
presented card in `active_batch`, immediately topping up and re-rendering all
active cards whenever a new eligible item arrives while `len(active_batch) < batch_size`
(default 3), and queueing routine intake silently once the batch is full. Apply
[visible replies and the next batch](DECISION_REPORT_INBOX.md#visible-replies-and-the-next-batch)
after web decisions and for user-facing replies and reports.

For `2026-12-22-quality-playbook`, apply only the authorized scope. Enable
`features.quality_playbook.enabled` and wire [dispatch](QUALITY_PLAYBOOK.md#dispatch)
and review into the actual local Hub, Discovery, owner, Reviewer or Critic
and acceptance instructions. Exercise the examples on both tiers and confirm
the setting in `t3 status`. Preserve off or gate2_only modes. This flag
records policy adoption. It never grants execution authority or changes
pending menus. Leave unrelated migration receipts and commit pins untouched.

When `deferred_for_pending_menu` is true, leave the earlier notification,
option numbering and commit in place. Record the answer against its original
manifest. Advance `last_applied_commit` only in the final authorized batch,
including a partial upgrade. Then replan for the current version. Unchosen
migrations retain their normal applicability. Never translate a prior number
through the newer menu.

For `2026-12-22-independent-quality-challenge`, wire the actual dispatch,
owner, reviewer and acceptance instructions following [the installed steps](QUALITY_PLAYBOOK.md#installed-workflow).
Activation sets the installation cutover time once. Verify an old owner's
normal path, a new assignment with missing evidence, and a compared revision.
Keep local gate modes and older decision menus. No migration grants permission
to run extra agents, mutate existing decisions or change external systems.

For `2026-12-22-decision-recheck`, install [decision judgment](QUALITY_PLAYBOOK.md#when-to-challenge-a-decision)
and the [Hub return path](DECISION_REPORT_INBOX.md#return-a-choice-for-reconsideration).
Preserve the current decision channel, holds, active claims and prior menus.
Record sending before any effect. Never reclassify earlier approvals or
rerun outstanding work as an installation step.

## Structured Upgrade Manifest (`UPGRADE_MIGRATIONS.json`)

Every notable workflow update is registered in [UPGRADE_MIGRATIONS.json](UPGRADE_MIGRATIONS.json) with:
- `id`: Stable unique identifier (e.g., `2026-12-08-anti-pileup-auto-settle-sweep`).
- `introduced_in`: Kit version string.
- `title` & `summary`: Plain-language description of what problem it solves and its behavioral impact.
- `mode`:
  - **`auto_apply`**: Low-risk read-only tools or docs (applied once the user authorizes updating to the new upstream version).
  - **`decision_required`**: Changes project behavior or enables a new automated guard/sweep/refactor. Must be explicitly accepted or declined by the user with verified native human readback provenance.
- `when`: Applicability guards (`domain_profiles`, `requires_role`, `not_feature_enabled`, `agents_md_min_bytes`) so projects are **never** asked irrelevant questions.
- `default_option` & `options`: Unified numeric options (`1 / 2 / ...`) with declarative `effect` patches (`features` updates or `{"decline": true}`).

---

## Standard 5-Step Default Maintenance Upgrade Loop

1. **Default Automatic Read-Only Check (Every Scheduled Maintenance Pass)**:
   - Run a read-only upstream check (`git fetch origin <branch>` without resetting or editing local workflow files) and read remote `HEAD` (`<upstream_sha>`) plus a short commit summary (`<shortlog>`).
   - Run:
     ```sh
     node workflow.mjs t3 upgrade-plan \
       --instance <project>/.workflow/t3 \
       --target-commit <upstream_sha> \
       --commit-summary "<shortlog>"
     ```
   - `t3 upgrade-plan` automatically reads `UPGRADE_MIGRATIONS.json` directly from `<upstream_sha>` via `git show <upstream_sha>:UPGRADE_MIGRATIONS.json` (when fetched locally) so new migrations introduced in `<upstream_sha>` are visible **before** touching the local checkout, and compares against `last_applied_commit`, `last_notified_commit`, `last_notified_event_key`, `skipped_commits`, `applied_migrations`, `declined_migrations`, and `when` applicability guards.
   - If `should_notify === false` (already up to date, already skipped by user, or already notified to Hub awaiting reply), stop silently — **zero duplicate notifications**.
2. **Notify & Ask FIRST via the Project's Own Unified Hub (NEVER Native Ask in Maintenance)**:
   - **Do NOT modify local workflow files before the user approves.**
   - **Never** open a native Ask card (`ask_question`) inside the Maintenance thread.
   - Send `inbox_handoff.payload` (`[INBOX_HANDOFF]`, `kind: decision`, preflight-validated, `owner_settleable: false`, clear summary of low-risk `auto_apply` vs behavioral `decision_required` items and numeric options: `1. 全部更新` / `2. 仅更新低风险项` / `3. 暂不更新此版本` / `4. 逐项自选`) to **that project's own Unified Hub** (`inbox_handoff.target_hub_thread_id`) via `t3_thread_send(mode: "queue")`.
   - Immediately persist notification deduplication (`notified_commit`, `notified_event_key`, `notified_applicable_ids` from `plan.applicable_ids`, and `notified_menu` from `plan.inbox_handoff.menu`) via `t3 upgrade-record` so subsequent Maintenance passes wait quietly until the user answers, approval-time applicability is preserved across incremental batches, and the user's numeric/combo reply is verified against the exact menu sent.
   - Pending behavioral decisions deduplicate their `event_key` by sorted migration IDs, so an unrelated later commit never re-queues the exact same unanswered decision.
3. **User Decides in the Project's Unified Hub (`工作中心`)**:
   - The Unified Hub translates the handoff into clear natural prose with numeric options, just like ordinary task decisions.
   - When the user replies numerically (`1`, `2`, `3`, or per-item `A1+B2`), the Unified Hub forwards the user's verbatim reply and `source_message_id` back to Maintenance via `t3_thread_send(mode: "queue")`.
4. **Apply Authorized Changes & Verify**:
   - If the user chose **skip (`暂不更新此版本`)**: leave local files untouched and record `skipped_commit` (with native human readback `native_proof`) via `t3 upgrade-record`.
   - If the user chose **partial (`仅更新低风险项`)** or **full / custom update**: fast-forward the local `workflow-kit` checkout to `<upstream_sha>`, apply the accepted updates, and run `node workflow.mjs test` + `node workflow.mjs t3 status --instance <root>`.
5. **Persist Verified State Atomically (`t3 upgrade-record`)**:
   - Run:
     ```sh
     node workflow.mjs t3 upgrade-record --instance <project>/.workflow/t3 --file /tmp/upgrade-record.json
     ```
   - `t3 upgrade-record` locks the instance config, verifies `native_proof` (`t3code.mcp.t3_thread_read` proving an actual non-agent human message with exact `verbatim_text` consistent with the recorded options in the project's Hub/Maintenance thread), checks applicability (honoring the approval-time `notified_applicable_ids` snapshot), rejects conflicting option replays, performs a pure no-op without rewriting `t3-workflow.json` on exact idempotent retries, merges accepted `features` flags atomically, and records `last_applied_commit`, `applied_migrations`, `declined_migrations`, and `skipped_commits`.
   - Once no pending choices remain, Maintenance finishes quietly without sending a redundant confirmation card.
