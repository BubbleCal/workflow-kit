# Unified Hub (`工作中心` / Decision & Report Inbox) — standard role

Apply [task numbering and immediate repairs](TASK_DELIVERY.md) on assignment, before stopping or accepting delivery, and during independent raw conversation audits. Keep existing authority and service state.
At kickoff and scope expansion, apply [initiative tracking chats](TASK_DELIVERY.md#initiative-tracking-chats). Keep one verified Chats link per qualifying parent across assignments.

Every installed T3 instance has **one unified pinned hub conversation** (`工作中心`)
that binds **both** `roles.main` and `roles.decision_report_inbox` to the **same
thread ID**. Yang originally introduced the serialized Decision & Report Inbox on
2026-11-22 to replace per-owner native Ask cards, and unified Main + Inbox into a
single pinned hub on 2026-11-30 once single-card anti-flood serialization proved
stable.

## Roles

| Role | Config key | Purpose |
| --- | --- | --- |
| Unified Hub (`工作中心`, merged with `决策与汇报`) | `roles.main` and `roles.decision_report_inbox` (**same `thread_id`**) | Single pinned front door for Yang's ad-hoc questions, status lookups, manual dispatch **and** the serialized owner `[INBOX_HANDOFF]` queue |
| Discovery / Maintenance | `roles.discovery`, `roles.maintenance` | Optional services, enabled only by actual human authority |
| Task owners | ledger owner binding | One original owner per independent task |

The Unified Hub is a service/interface role: it never becomes a product execution
owner. Pin it in the T3 sidebar.

- **Report-digest routing**: Follow [REPORT_DIGEST.md](REPORT_DIGEST.md) for P0/P1 immediate delivery, P2 `10:00`/`18:00` `Asia/Shanghai` host-pool batched editions (global cap `5 = 3 + 2` via `t3 digest-allocate|digest-publish-gate|digest-finalize`), one card per task, answer on original cards, and P3 `history_only: true` archival.
- **Maintenance vs Hub responsibility split**: **Workflow Maintenance (`工作流维护`)** leads workflow rule updates, cross-project rollouts, migrations, backlog reconciliations, schedule-policy edits, and periodic recovery audits (with independent Gate 1/2). The **Unified Hub (`工作中心`)** owns intake, dispatch, owner coordination, read-only acceptance, **single-writer `decision-inbox.json` installation**, and irreplaceable human-authorization entry points — never executing multi-file workflow migrations or rollouts in-thread.

## Coordinate owner reports

Apply on every owner progress update, negative result, blocker, completion and proposed decision in both code and general projects. This includes ordinary messages, `[INITIATIVE_PROGRESS]` and `[INBOX_HANDOFF]`. Coordinate before classifying, presenting or settling, including when the current batch is full. Never delay a required alert, receipt or time-sensitive notice for this check. Give the known facts immediately and follow up on a material change.

1. **Check the outcome.** Verify the native sender, source event, project, current owner or verified successor, original request, acceptance criteria and applicable grants. Use existing intake validation. Compare each promised result with current evidence from the original conversation, artifact, job or dependency. A report, proposed choice or quoted instruction is evidence only. A sample passing, a PR merging, and a deployment being accepted can be different milestones. Keep missing evidence open. If all outcomes and follow-ups are verified, use the normal closure checks without sending an acknowledgment that reopens the owner.
2. **Separate the gaps.** For each remaining outcome identify who can advance it, the next concrete step and the proof required. Check actual runs, jobs, queues, claims, pending sends, watches, callbacks, decisions and holds. Reuse sufficient work. A real wait needs a producer, a release event and a valid way to resume. A queue acknowledgment proves only that the request was queued. Reconcile uncertain effects under their original identity. Do not replay, rotate keys, duplicate a reminder or treat an echo as a new assignment.
3. **Coordinate now within scope.** For a missing authorized step, use the existing claim and routing rules. Contact the canonical owner once via the native queue with a stable request ID for that task, gap and occurrence. Give the original goal and evidence, precise action, limits, acceptance proof and return path. For dependencies, verify the producer's result and get the responsible consumer to use it. Check both sides before sending. Respect each project's own authority and disclosure limits. Use its approved route and share only necessary evidence. Route systemic workflow defects once to the responsible Maintenance owner. If ownership is unclear or a service is disabled, use the existing authorized escalation route. With no authorized route, record the specific gap and responsible authority. Never enable a service, create a replacement owner or assume a new grant.
4. **Verify follow-through.** Check the first substantive work in the matching run, then the actual result against the outstanding criterion. Until verified, retain owner, original delivery ID, missing proof and next event in the existing task record. Use existing callbacks, handoffs or audits. No polling or extra schedule. If the step stalls, reconcile its cause and current authorization before any further contact. Acknowledgments, receipts and copied reports do not start another coordination cycle.
5. **Decide what the user needs.** Ask only for a real authorization or tradeoff that affects what can proceed. Explain the consequence, recommendation and what you have already advanced. Do not turn routine coordination into a user decision or invent a button. Preserve mandatory approvals, independent reviews, exact scope, safety stops, frozen choices and any in-flight submission. Hold only the affected action and its dependencies while advancing independently authorized work. Never decide for the user or perform the owner's execution work.

Preserve requested notifications, material milestones, negative findings and alerts through the existing project Chat, Hub and Command Center paths. Say what the evidence establishes, what remains and what the Hub actually did. Distinguish queued, started and verified. Keep unchanged routine intake quiet. This rule adds no authority to read-only questions, replay, status checks or report delivery. A separate verified assignment is required for action. Existing single-writer, approval and privacy rules still apply.

## Fresh Installation (required)

1. Create (or reuse) one conversation in the instance project titled `工作中心`.
   Use the instance default model for interface work, or a model Yang chooses.
   Give it Full access and pin it. Seed [the Hub contract](ROLE_PROMPTS.md#t3-native-unified-hub-工作中心-role-prompt-template) including [owner coordination](#coordinate-owner-reports).
2. Read it back natively. Bind **both** `roles.main` and
   `roles.decision_report_inbox` to that same `thread_id` in `t3-workflow.json`:

   ```json
   "roles": {
     "main": {
       "thread_id": "<hub>",
       "pinned": true,
       "merged_with_decision_report_inbox": true
     },
     "decision_report_inbox": {
       "thread_id": "<hub>",
       "pinned": true,
       "merged_with_main": true,
       "protocol_ref": "<kit>/DECISION_REPORT_INBOX.md",
       "state_ref": "<instance>/decision-inbox.json"
     }
   },
   "attention": {"decision_location": "decision_report_inbox"}
   ```

3. Initialize `<instance>/decision-inbox.json`:

   ```json
   {"schema_version": 2, "updated_at": null, "active_item": null,
    "open_decisions": [], "pending_completions": [],
    "recent_forwarded": [], "recent_settled": []}
   ```

4. `node workflow.mjs t3 status --instance <instance>` reports
   `role_topology: "unified_hub"` and `missing_standard_roles: []` (exit 0). It
   exits 2 while either role is missing or while an older split instance has not
   yet merged `main` into `decision_report_inbox`.

## Upgrading Split Instances (Auto-Merge on Upgrade — Required)

When upgrading an existing instance where `roles.main` (`工作中心`) and
`roles.decision_report_inbox` (`决策与汇报`) are two separate threads,
`node workflow.mjs t3 status --instance <instance>` exits 2 with
`role_topology: "split_legacy_upgrade_required"` and emits `upgrade_action`.
**Automatically perform this merge as part of the workflow upgrade — always
retaining the `decision_report_inbox` thread**:

1. **Retain `roles.decision_report_inbox` (`决策与汇报`) as the surviving hub**
   (never keep old `roles.main` and drop `decision_report_inbox`): all running
   task owners, protocols and scheduled prompts already send `[INBOX_HANDOFF]` to
   `roles.decision_report_inbox.thread_id`, so retaining it preserves zero-downtime
   delivery.
2. **Rename** the retained `decision_report_inbox` thread to `工作中心` (or the
   project's hub title) and keep it pinned.
3. **Retire old `roles.main`**: rename it to
   `工作中心（历史归档 · YYYY-MM-DD 已合并）`, unpin it and settle it via
   `t3_thread_organize`. Preserve its full history; do not delete it.
4. **Update `t3-workflow.json`**: point BOTH `roles.main.thread_id` and
   `roles.decision_report_inbox.thread_id` to the retained
   `decision_report_inbox` thread ID; record
   `merged_with_decision_report_inbox: true`, `merged_at`, and
   `legacy_main_thread_id: "<old-main>"`.
5. **Update instance docs** (`AGENTS.md`, `DECISION_REPORT_INBOX.md`,
   `NATIVE_EXECUTION.md`) with the unified hub intent-routing rules below.
6. **Notify the retained hub once** via `t3_thread_send(mode: "queue")` with a
   quiet `[WORKFLOW_POLICY_UPDATE]` explaining its merged role and instructing it
   NOT to alter or pop `active_item`.
7. **Verify** `node workflow.mjs t3 status --instance <instance>` exits 0 with
   `role_topology: "unified_hub"` and `missing_standard_roles: []`.

Do not move or answer existing legacy per-owner Asks during upgrade; leave genuine
unanswered ones until Yang answers or migrates them.

## Hub inbox defaults

`features.hub_inbox_clarity.enabled` and `features.hub_inbox_batch_cards.enabled`
**default to `true` across all `workflow-kit` instances** (both `code` and
`general`, including existing instances unless explicitly opted out with
`enabled: false`). In particular, **sending standalone `0` in the Hub always
re-displays the current active HTML decision card(s) read-only** (`t3 inbox-replay --render-out` + `html_render`),
and **new arrivals while `len(active_batch) < batch_size` (default 3) automatically
top up and re-render all active cards**. Apply these rules in owner, service, Hub
and enabled Maintenance instructions. Preserve project-specific mandatory reports,
deadlines and approval boundaries.

### Before sending

- Check ownership, scope, existing work and the latest evidence. Send a
  decision only when the user can change the outcome now. Explain why it
  belongs to them, what is blocked and what waiting costs. A related topic or
  an unassigned task alone is insufficient. Keep routine progress, retries,
  ordinary CI/watch updates and routine work another owner can finish out of the decision queue.
- Deliver requested answers, material negative results, failed experiments,
  hard blockers, urgent incidents and required reviews or receipts. Never
  suppress them to reduce volume. Route a verified no-choice outcome to
  history and any required report, without creating a confirmation task.
  Record the result, measured impact or lack of measurement and remaining risk.
- Coalesce updates by stable topic and revision before sending. Use one
  current record with evidence history. Reopen only for a material change.
  Bundle related nonurgent service news at its normal digest time. A mandatory
  receipt goes to its prescribed destination once, without an extra public ack.

### Final presentation after removals

After authorized retirement, diversion to a report, resolution or partial batch
processing, complete the presentation in the same turn. Card integrity and
successful replay alone do not establish that the batch is full.

1. Verify the original choices, actual authority, priority, latest heads,
   expiry, delivery evidence, signed claims and outstanding submissions.
   Check the Command Center queue and native effects separately. A local
   claim file cannot prove there is no submission in transit. Do not present
   uncertain actions. Keep decisions and presentation recovery separate.
2. On the private candidate, run `t3 inbox-top-up-plan`. Keep the surviving
   slots in their original order with exact frozen snapshots. Fill free letters
   in queue order, up to three by default. Bind `active_item` to the first
   actual entry, null only for an empty batch. Lint and freeze the new items.
3. **Before publishing the final ordinary display**, run
   `node workflow.mjs t3 inbox-check-web-cards --instance <root> --file <proposed.json> --final-batch --out <new-private-file>`.
   Require both `ok` and `final_batch.ok`. Inspect `final_batch.plan` and
   `skipped`. The plan recomputes top-up from surviving keys and eligible
   queues. On a mismatch use its proposed slots, verify and prepare the cards
   and repeat validation. Never pad with stale, in-flight or ineligible items.
   If fewer qualify, show only those. Keep disabled features disabled.
4. For external exclusions not captured locally use `--exclusions <file>`
   with a private array of `{event_key,presentation_digest,reason,evidence}`
   for each verified unavailable candidate. Use the exact current web display
   digest, reason `in_flight`, `stale` or `ineligible`, and evidence reference.
   No discretionary skips. Reconfirm every source before atomic publication.
   Stop on drift, conflicts or unverifiable eligibility. The CLI cannot verify
   actual remote facts or authorize removal. Keep the prior state safe.
5. Use the existing sole-writer publication path. Recheck the live result
   with `inbox-check-web-cards --instance <root> --final-batch` and the same
   verified exclusions, then verify replay and show all current cards using
   `html_preview` and `html_render`. Record native presentation order. On
   failure recover only the display from current state, never repeat an effect.

Intermediate private candidates keep the original integrity check without
`--final-batch`. Never publish one as a final presentation. Read-only `0`,
question-only answers, and authorized silent side-chat invalidation use their
existing separate paths. Do not clear an invalidation marker to pass this check.
Preserve signature, exposure, snapshot and reply timing checks throughout.

### Visible replies and the next batch

Command Center and the project Hub show the same verified user-facing information.
For a web question, show the stored `answer_card` with the question on the
original card and in its Hub chat context in the same turn. Never turn it
into an informational report. Also show rechecks, requested evidence and decision outcomes.
For each eligible `web_reports` publication or material correction, show its
subject, context, result, caveats, next action and relevant evidence in chat
even when the active batch is full. Use the same public content in both views.
Do not expose internal receipts, private records or signed payloads. Keep
progress answers in the original project Chat where they were requested.

Track visible delivery per surface by source event and substantive revision
(or submission and item for replies). Check the original message and existing
receipts on recovery. A web write, sync or read mark cannot suppress chat.
Chat display never marks a web item read. A replay must not repeat a delivered
reply, report or business effect. Keep routine intake and internal receipts quiet.

Apply [final presentation after removals](#final-presentation-after-removals) for authorized decisions.
After each verified web decision batch, finish reconciliation and follow-up
review first. Show what was applied, forwarded, held or remains uncertain.
Then show the current decisions in this Hub immediately, without waiting for
`0` or another intake. This overrides silence on full batches for this turn.

1. Read the latest committed project inbox. Use the normal priority, eligibility,
   live checks and `t3 inbox-top-up-plan`. Retire only verified resolved slots.
   Never unlock or offer an in-flight or uncertain action again. Preserve
   surviving letters and frozen choices. Fill vacancies up to three by default
   using the returned `next_batch_slots` order. If A was resolved, B,C,A or B,C
   may be correct. Bind `active_item` to `active_batch[0].event_key`, null if empty.
2. Apply the existing presentation validation, single-writer atomic publication
   and readback for changes. Check current bindings with `t3 inbox-replay`.
   Show all current cards inline via `html_preview` and `html_render`, including
   `queue_silently` for a full batch and `no_change` with survivors. Say when
   nothing remains only if the queues are verified empty. A pure question
   needs its visible answer and does not itself advance the batch.
3. On conflict, missing evidence, unsafe presentation or rendering failure,
   give the verified outcome and the precise display gap. Recover only the
   missing display from current state. Never replay a decision, roll back a
   receipt, present stale options or accept an unverified choice.

### Material reports in Command Center

Apply the [project Chat reporting rules](TASK_DELIVERY.md#proactive-progress-for-project-chats) before publishing initiative milestones. Respect maintenance-only scope and existing mandatory alerts.

When the user needs to see a verified result but has nothing to decide, the
Hub must publish it to Command Center in the same single-writer inbox update.
A chat reply, an archive entry or a successful sync alone does not establish
delivery. Keep the source evidence under the existing project protocol.
Keep routine progress, clean auto-closures, confidential/excluded items and
anything already delivered or pending as an actionable card out of this feed.

Upsert by stable event key into a top-level `web_reports` array in
`decision-inbox.json`. Preserve it through other inbox writes and history
rotation. Use the original receipt time and a short user-facing summary.
Never include credentials, internal paths, drafts, raw HTML or approval options.

```json
{"event_key":"sample:result:1","kind":"completion","requires_yang_action":false,
 "web_report":true,"source_refs":["sample"],"received_at":"2026-12-22T11:30:00Z","task_id":"sample",
 "title":"Search latency investigation",
 "report_context":{"subject":"Search latency after index refresh",
   "background":"Queries slowed during maintenance, so we tested whether changing the refresh strategy helps."},
 "tldr":"The reference itself was unstable. The sample cannot establish a speedup.",
 "summary":"The reference measurements moved together across trials.",
 "next_action":"Keep the acceptance threshold unchanged."}
```

#### Write an informational card

Use the same editorial standard as a decision card. Someone who has never
seen the task must understand what the work was, why it mattered, what was
verified and what is still open without expanding details. Start from the
original request and the owner's evidence. A task number, PR title, test
stage or status alone cannot supply this context.

- Set `report_context.subject` to a short descriptive title naming the
  affected feature, user problem or research question (one line, up to
  95 characters). Keep identifiers in the original `title` or `task_id`.
- Set `report_context.background` to one concrete sentence about the original
  problem, affected users or motivation (up to 120 characters). Explain
  unfamiliar shorthand. Use only facts approved for this audience.
- Give the outcome, impact and important caveat in `tldr`. Distinguish
  merged, deployed and verified. If work remains, name the next step and
  responsible party in `next_action`. Use `summary` for supporting evidence,
  short paragraphs, Markdown tables and limitations. Keep comparable units.
- Only `subject` and `background` belong in `report_context`. Keep the result
  and evidence in their existing fields. Use no draft, approval or options.
  If an actual decision is needed, use the regular decision path.
- Before every publication or edit run `t3 inbox-check-web-cards` against
  the complete candidate as for decision cards. Fix blockers and also check
  the meaning against the source. The structural check cannot tell whether a
  sentence explains the right task. Unchanged older reports remain readable.
  When enriching history add only verified context to the existing event.
  Do not change the original content, publication time, audience or references.
  Only the first context-only enrichment preserves existing read status.
  Corrected facts belong in the result fields and reopen the report as unread.
  Do not republish compacted history or infer missing evidence from IDs.

Before summarizing, preserve all policy-relevant references from the original
handoff in the required nonempty `source_refs` string array. Include all task,
issue and exclusion IDs (also those in links or removed evidence) and carry
them forward on corrections. This private field is never sent to the browser.
Do not publish when provenance is unclear or the source is excluded.

Use one compact record per event. Provide a one-line `tldr` of at most 95
characters and optional Markdown `summary`, `next_action`, and `charts` (up
to three line charts, each with `type: "line"`, title, unit, 2–60 nonempty
x_labels and 1–4 named series with matching finite numeric values). Include
the actual data behind material charts. Local files are never fetched.
Correct the same event in place. A changed result becomes unread. For
withdrawal, replace it with `{"event_key":"sample:result:1","web_report":false}`
and **retain the tombstone**. No user approval or read mark is implied.

Keep publications through outages. Never rotate by age or count. To compact a
published entry, first verify the exact entry against the live Command Center
database on its host, with a private JSON copy of the single source record.

```sh
node command-center/check-report.mjs <project-id> < private-record.json
```

Only a matching `ok: true` and unchanged source at atomic rewrite permit
removing that publication. With no host verification, retain it. Do not
compact tombstones. The committed copy survives rotation, including the read
state, and supersedes legacy records. Keep records small, review accumulated
size before the 8 MiB source or 6 MiB aggregate SSH limit and reconcile
verified entries early. Report a failed or absent delivery through the
project's existing operational exception path. Never retry by fabricating a
decision, marking read, or sending the original task again.

### When to interrupt

Keep the active question(s) pinned logically. In batch HTML card mode
(`features.hub_inbox_batch_cards`, enabled by default with `batch_size: 3` and
`auto_top_up: true`), **when `active_batch` has fewer than `batch_size` cards
(`0 / 1 / 2` for default `3`), a newly admitted actionable item immediately
tops up the batch (preserving existing slot letters and frozen snapshots) and
re-renders all active cards via `html_render`** so the user can resolve them
together. Once `active_batch` is full (`len(active_batch) >= batch_size`), queue
additional ordinary intake items silently (zero user-facing chat text) until the user
answers the current batch.
If immediate attention is essential while the batch is already full, briefly
state the new risk, deadline and needed action without replacing the current
number bindings. When no item is active, check live ownership, status and
evidence before presenting the next item. Retire obsolete requests with
evidence. Prefer urgent deadlines, then direct replies and user-owned blockers
or decisions, then results with real follow-up choices, then optional reviews.
Within a tier use deadline then arrival order. Elevate a time-critical review
when its deadline warrants it.

Start with the concrete problem and impact. Give the recommendation and its
tradeoff, the alternatives and what each number authorizes. Show the exact
draft before asking for permission to send it. For the first presentation
use positive numbers from `1` for choices, recommended first where the existing protocol permits.
Keep one actionable set of numbers per reply. A real follow-up or unrelated
question leaves the card active. [Review follow-up choices](#review-follow-up-choices)
when an answer reveals a missing alternative. End visible replies with one short line
when a card remains, for example **3 pending · Export is stalled · 0 Replay /
1 Retry the export / 2 Pause**. Never send a message just for the footer.

### Replay the current decision

1. At presentation, freeze the user-visible content, positive choices and
   their meaning, scope, owner, revision or head, any draft and bundle
   numbering on the corresponding pending item. Use `presented_snapshot`
   with `presented_options`, `presented_draft`, `presented_audience`, `presented_numbered_items`
   and `presented_revision_ids` where applicable. Refresh that snapshot only
   when actually presenting a replacement. Keep pending updates separate.
   Include `0 Replay` in the display only, never in the owner's executable choices.
2. Only a verified human message whose entire trimmed text is `0` means
   replay. Handle it before ledger answers, approvals, service replies,
   bundled routing and upgrade choices. Quotes, automated events, `00` and
   `0+1` grant nothing. Ignore invalid numeric combinations and preserve
   existing positive choices. A question mentioning zero remains a question.
3. Read the current instance with
   `node workflow.mjs t3 inbox-replay --instance <root> [--render-out <tmp.html>]`.
   - **Default behavior (unless `features.hub_inbox_batch_cards.enabled === false`)**:
     on `replay` or `replay_batch`, **always re-send the active interactive HTML
     decision card(s) inline via `html_render`** (using `--render-out <tmp.html>`
     or re-rendering the verified frozen cards via `t3 inbox-render-batch`, passing
     `recommended_height` if `html_preview` lacks host browser libraries) so
     cards that scrolled off-screen reappear right at the bottom of the chat
     ready to expand, click, and copy; do not duplicate the rendered card text
     in the chat body — append only the concise 1-line active footer.
   - **Only when `features.hub_inbox_batch_cards.enabled === false` (single-card text mode)**:
     on `replay`, show the full decision again in plain language with its
     background, impact, recommendation, links, exact draft and all labeled
     choices. Preserve original numbers, including bundle member numbers. For
     older items check the latest actual presentation in the Hub before relying
     on raw options. For example, after drafting, `1` may now authorize sending.
4. On `no_active_item`, say there is no current question. On
   `verify_presentation`, a missing draft, conflicting or stale evidence,
   check the native display read-only. Explain any uncertainty and withhold
   stale choices. Never guess, pick the queue head or silently switch items.
   Repeating `0` never writes state, forwards a message, acknowledges,
   settles, advances, triggers a watch or grants permission. Revalidate the
   current revision and authority separately for any subsequent action.

### Batch interactive HTML cards (`features.hub_inbox_batch_cards`)

`features.hub_inbox_batch_cards` (`{enabled: true, batch_size: 3, auto_top_up: true}`)
defaults to enabled for new code and general instances (`auto_top_up` defaults to
`true` whenever `auto_top_up !== false`); existing projects adopt it through
[upgrade](UPGRADE_PROTOCOL.md) (`2026-12-14-hub-inbox-batch-cards` and
`2026-12-18-hub-batch-cards-auto-top-up`).

1. **Render 1–3 (up to 5) independent cards per turn**:
   - Pop/select the highest-priority pending cards (strictly preserving
     one-PR-per-card and live PR/status refresh) and **actively rewrite** every
     card into clear plain-language prose (short title, 1–2 line TL;DR,
     structured detail sections, exact draft if any, links, and positive numeric
     options) before rendering — never feed raw technical/English owner payloads
     straight into HTML.
   - Generate the self-contained collapsible HTML page via:
     ```sh
     node workflow.mjs t3 inbox-render-batch --file <cards.json> --out <cards.html>
     ```
     Each card defaults to a compact collapsed summary with clickable option
     pills (and an automatic `Chart` / `Table` indicator pill when visuals are
     present); clicking the card expands full details, **embedded charts and
     tables**, draft, links, and an optional per-card note input; picking
     options live-builds a copyable short code (`A1 B2 C1` or `A1 C2 | B note: ...`).
   - **Never drop charts, benchmark PNGs/SVGs, or comparison tables in batch
     card mode**: whenever a decision/completion involves multi-dimension
     metrics, before/after benchmarks, trends, or owner-produced chart files,
     embed them inside that card's expanded details using `charts` (`type: "bar"`
     single/multi-series, `type: "line"` trend, or `type: "image"` with local
     absolute `path` auto-inlined as base64 data URI), `images`, `tables`
     (`headers` + `rows`), or inline `section.chart` / `section.table`.
   - Show the page inline using `html_preview` then `html_render` (if the host
     lacks headless browser libraries for `html_preview`, pass the CLI's
     `recommended_height` directly to `html_render`). Do **not** repeat the
     rendered card body text in the chat reply; include only a brief status
     note and one short active-batch footer line (including `0 Replay`).
2. **Backward-compatible ledger state (`active_item` + `active_batch`)**:
   - Keep `decision-inbox.json.active_item` pointing to `active_batch[0].event_key` (null when empty)
     and store `active_batch: [{slot, event_key, presented_at, head_sha, options}]`.
   - Freeze `presented_snapshot` on every presented card in `active_batch`
     (including `presented_title`, `presented_tldr`, `presented_sections`,
     `presented_charts`, `presented_tables`, `presented_draft`, `presented_links`,
     and `presented_options` so `0` replay can re-render the exact same rich
     interactive HTML card in one command without re-translating).
3. **Auto top-up & re-render when `len(active_batch) < batch_size` (Default Behavior)**:
   - Whenever a new eligible item enters `open_decisions` or `pending_completions`
     (and `features.hub_inbox_batch_cards.auto_top_up !== false`), run:
     ```sh
     node workflow.mjs t3 inbox-top-up-plan --instance <root>
     ```
   - **On `top_up_and_rerender` (`len(active_batch) < batch_size`, e.g. `0 / 1 / 2`
     cards currently shown for default `batch_size: 3`)**:
     - Keep every already-active slot verbatim (exact original slot letter `A` /
       `A, B` and exact frozen `presented_snapshot` — never re-letter or alter
       already-shown cards).
     - Append the newly arrived eligible item(s) into the next free slot(s)
       (`B`, `C`, ...) up to `batch_size`, actively rewrite their prose into
       clear user-language card JSON, and freeze `presented_snapshot` on each
       newly added card.
     - Persist the updated `active_item` (first entry in the returned order) and
       `active_batch` in `decision-inbox.json`, then **immediately re-render and
       display all currently active cards (`A / B` or `A / B / C`) inline via
       `t3 inbox-render-batch` + `html_render`** so the user sees the full batch
       at the bottom of the chat and can answer them together (`A1 B2 C1`).
   - **On `queue_silently` (`len(active_batch) >= batch_size` or `auto_top_up: false`)**:
     - Start agent/service ingress turns with tools first (**zero pre-tool or mid-turn commentary**; advisory on runtimes whose system harness requires tool preambles, mechanically audited via `activity` transcripts).
     - Do **not** call `html_render`, do **not** re-render the frozen `A/B/C` slots, and emit **zero user-facing queue-ack text** (end the turn with `\u200b` only).
     - Keep full queue persistence, `web_card` checks, and internal receipts (`[HUB_BATCH_RECEIPT]`, owner acks) intact. Only independently verified documented exceptions (P0 urgent alerts, explicit non-decision P1 material alerts, imminent `<2h` meeting prep, Yang-requested ad-hoc completions, `[CC_HUB_CHECK]` results, verified `[WEB_DECISION_BATCH]` replies/corrections, non-empty scheduled digest deliveries, human-initiated/steered turns, and discriminatingly linked `human_request_continuation`) may emit post-tool visible output while preserving frozen `A/B/C` slots.
   - Duplicate deliveries, in-place coalesced unpresented updates, receipt-only
     updates, silent internal syncs (`[SIDE_CHAT_SYNC]`, `[REVIEW_CARD_UPDATE]`,
     explicit `P2`/`P3` digest/history intake), and zero-option merged-PR
     auto-settles do not consume active batch slots and remain silent (`\u200b`
     only, zero `html_render`).
4. **Fail-closed batch reply parsing & replay**:
   - Parse incoming replies deterministically via:
     ```sh
     node workflow.mjs t3 inbox-parse-batch-reply --instance <root> --reply "<verbatim>"
     ```
   - On `resolve`, check [material doubt](QUALITY_PLAYBOOK.md#when-to-challenge-a-decision)
     for each slot before any effect. Keep a disputed slot and its dependents
     pending with frozen choices and ask once. In the same turn process each
     clear, independent choice (revalidating live
     head/state, forwarding to each canonical `owner_thread_id`, updating
     `decision-inbox.json` atomically), forward any per-slot `followups`, keep
     `remaining_slots` open at the head of the queue, and immediately render the
     next batch.
   - On `clarify` (e.g. a bare `1` while ≥2 cards are active) or `invalid`
     (unknown slot, out-of-range choice, duplicate slot, or reserved `0`
     combination), ask concisely without guessing or mutating state.
   - On standalone `0` (`replay`), run
     `node workflow.mjs t3 inbox-replay --instance <root> --render-out <tmp.html>`
     to validate every frozen card in `active_batch` (or single `active_item`)
     read-only and **immediately re-send the interactive HTML decision cards
     via `html_render`** (zero ledger writes, zero forwarding, zero queue
     advance) so scrolled-away cards reappear at the bottom of the thread.

### Cross-project Web Command Center (`[WEB_DECISION_BATCH]` & `web_card`)

When an instance authorizes the Workflow Command Center (`authority.web_command_center`
in `t3-workflow.json` with `enabled: true` and an Ed25519 `public_key_pem`), the
Unified Hub remains the **single writer** to `decision-inbox.json` and follows
two lightweight rules:

1. **Prepare every decision and completion at intake.** The Hub owns the only
   inbox write. Do this even when A/B/C are full. Rebuild the presentation on
   every material update and before first presentation. Keep the owner's
   evidence intact and put the reader-facing version in `web_card`. Use the
   same verified copy for chat. Never modify an existing frozen presentation.
   - Give a short title and a one-line `tldr` of at most 95 Unicode characters.
     State the actual choice or result, who is affected and the largest material
     downside alongside the benefit. Do not bury a regression in details.
   - Use titled `sections` with `text` paragraphs up to 120 characters per line
     or `bullets` up to 90 characters each. Include applicability, alternatives,
     uncertainty and evidence. Use `tables: [{title, headers, rows}]` or supported
     charts for quantitative comparisons. Show scenario, baseline, result,
     units and direction. Distinguish measured regressions from hypotheses.
   - Keep each option within 95 characters. Inherit options where possible.
     When shortening a label keep the exact choice order, number, recommendation,
     effect, conditions, recipient and scope. Never change action fields.
     Inherit links, drafts and routing from the canonical item. Do not place a
     different draft in the overlay. At first presentation freeze any legacy
     web-only draft (including an object's `text`) verbatim as `presented_draft`.
     After source drift, inherit the current options. No invented approvals.
   - Before committing a new or updated item, check the complete proposed
     inbox against the current one using
     `node workflow.mjs t3 inbox-check-web-cards --instance <root> --file <candidate.json> --out <new-private-file>`.
     On failure correct the reported rows. Only use the successful output
     with its generated source markers. Recheck that the original inbox
     has not changed, then atomically install the output as the sole writer.
     If the source moved, rebase and check again. Never stamp a stale copy.
     The CLI only writes a new file, never the live inbox.
   - Audit with `node workflow.mjs t3 inbox-check-web-cards --instance <root>`.
     Also inspect `web_card_check` from `inbox-top-up-plan`, including silent
     queueing. Repair missing or stale queued copy in the same intake turn.
     For a presentation-only backlog repair pass `--backfill` with the proposed
     full inbox. This enforces identical order, non-display content and frozen
     rows, including frozen items outside active slots. Warnings on historical
     snapshots do not permit rewriting them. Never trigger a decision or
     external delivery as a side effect of a readability repair.
2. **Verified `[WEB_DECISION_BATCH]` execution**:
   - Run `node workflow.mjs t3 web-batch-claim --instance <root> --submission-id <id>`
     on the Hub host. The ID comes from the incoming message. The command
     reads the configured Hub via local `t3 thread show` and checks the exact
     user-role envelope through the existing verifier. Only act on verified
     claim results. Never transcribe, repair or reconstruct signed JSON, use
     the latest message implicitly or retry a send based on a lookup error.
     For a verified upgrade, use the returned private `evidence_ref` verbatim.
   - If lookup fails after checking 32, 256 and 2048 messages, or the CLI is
     unavailable, stop. The Command Center operator can read the exact
     `web_submissions.signed_envelope_json` for the unique submission, project
     and Hub from the authoritative store in read-only mode. Check all three
     bindings against the request and instance, preserve the original bytes in
     a private file (0600), and transfer only to the intended Hub using an
     approved private route. The Hub runs the same command with
     `--file <original.json>` instead of `--submission-id`. Keep the original
     for any upgrade proof. Never guess on missing, ambiguous or invalid data.
   - For an **expired, never claimed** submission add `--expired-only` to
     record only expiration conflicts and unlock the cards on the next sync.
     Verify zero claims and zero sends. The guard refuses live or previously
     processed batches. Do not manually unlock, answer, mark read or resubmit.
     For interrupted work use normal verified recovery and reconcile uncertain
     sends as described below.
   - **Questions go back to Command Center.** Before any action inspect each
     claimed item individually. A `choice_num` of `question` means answer only.
     An option in `about_choice` supplies context, never authorization. Read
     `previous_answer` for follow-ups. Treat questions or ambiguous requests in
     ordinary notes the same way before any dispatch. Do not rely on punctuation
     alone or on the browser's language detection.
   - Verify relevant facts read-only. Write a private JSON file with a direct
     one-line `tldr` in the user's language (up to 95 characters) and optional
     `details` (evidence, uncertainties or next steps, up to 8,000 characters).
     If the facts are unavailable, say what remains unknown. Run
     `node workflow.mjs t3 web-batch-answer --instance <root> --submission-id <claim.submission_id> --item-id <claim.item_id> --file <answer.json>`.
     Verify success and `receipt.answer_card`. This attaches the reply to its
     [original card](#original-card-questions-and-answers).
     Do not reply only in Hub chat. During this answer step leave the original
     decision, queue position, snapshot, drafts and A/B/C slots unchanged.
     Do not forward the question, approve, settle, acknowledge, publish or
     run an upgrade. Continue with the
     next item. After an interruption a previously verified question can still
     be answered after expiry, never executed. If a request was already sent,
     reconcile it instead of replacing its outcome with an answer.
   - A subsequent verified submission acknowledges only replies already stored
     in Command Center. Never prune an undelivered answer to save space.
   - Check [material concerns](#return-a-choice-for-reconsideration) before
     acting, even on a numeric selection without a note. Resolve questions first.
   - For each remaining authorized action record `t3 web-batch-record-forward --state sending`,
     revalidate live PR/ticket state and apply exact kind-specific routing
     (forwarding the user's choice, optional `note`, and any `edited_draft` to
     the canonical `owner_thread_id` with
     `t3_thread_send(mode: "queue", clientRequestId: "web-forward:<item_id>")`,
     updating `decision-inbox.json` atomically and invalidating any resolved
     `active_batch` slot), then record `t3 web-batch-record-forward --state forwarded|settled|conflict`.
   - For any `reconcile_sending` item: inspect `owner_thread_id` read-only via
     `t3_thread_read` before recording `forwarded`, `conflict`, or `inconclusive`
     (never unlock on inconclusive evidence).
   - Before ending the turn, [review follow-up choices](#review-follow-up-choices)
     separately from answering and acting on independent items.
   - Finish with [visible replies and the next batch](#visible-replies-and-the-next-batch).
   - `service-signal-v1`, legacy `company_signal`/`doc_comment_reply`, cross-thread
     `impacted_threads`, bundled Maintenance `routing_targets`, and workflow
     upgrade cards remain read-only in Command Center V1 and are handled in Hub.

### Original-card questions and answers

Put each answer beside its question on the originating card. Never put Q&A
in `web_reports`, copy it into an independent decision, or count it as a
second pending item. Keep the existing Hub visibility rule by showing the
question and answer in the original card context in chat. Continue delivering
independent reports, alerts, rechecks and decision outcomes normally.
Read marks are per reply. They never resolve the card or imply consent.

- **Web**: use only the original verified `web-batch-answer` receipt. Preserve
  its submission, item and presentation binding. A follow-up references a
  reply on the same project, event, owner and version. Answer only. Never
  mirror a Web receipt into the native channel.
- **Direct Hub questions**: only the verified unified Hub publishes. For each
  original human message, verify its native message ID, position, time,
  the exact presentation at that position, owner and event, and the later
  visible Hub answer. Do not infer these from slot, title or ticket. Split
  multi-slot messages into the relevant verbatim question and answer excerpts.
  Keep any independently authorized sibling action on its existing path.
  Do not include instructions, raw private evidence, credentials or unrelated
  text. Apply all confidentiality rules before publication. If evidence is
  insufficient, preserve the gap for reconciliation. Never fabricate a Web
  submission, mark read or replay a choice.
- **History**: a slot change alone does not alter the binding. A changed
  digest or closed decision retains the conversation in history only.
  Follow the existing separate menu review after answering.

The Hub alone maintains a private (0600) `<instance>/web-card-qa.json`, separate
from the decision inbox and receipt state. The file contains
`{"schema_version":1,"web_card_qa":[]}`. Each immutable entry contains:

- `environment_id` and `project_id` (native, from the verified original instance),
  `hub_thread_id`, `owner_thread_id`, `event_key`,
  original `slot`, exact `presentation_digest`, and public card `title`;
- `question_message_id`, integer `question_position`, ISO `asked_at`,
  `question` (up to 4000 characters), `answer_message_id`, integer
  `answer_position`, ISO `answered_at`, one-line `tldr` (up to 95 characters),
  and `answer_verbatim` (up to 8000 characters);
- nonempty private `source_refs` with all source identifiers needed for
  exclusions, including any removed from the visible excerpts.

Append once per original question message and event. Recheck the live source
and exact baseline under the project's single-writer rules. Before installing
a new pair, validate a **separate private candidate** while the matching
version is still pending. The structural check cannot verify authorship;
the Hub must check both original messages. Keep prior entries intact.

```sh
node command-center/check-card-qa.mjs --instance "$root" --file "$candidate"
```

On success atomically install and read back only this file. The current
snapshot sync ingests it into separate storage. Do not remove unsynced
records. Before compaction, verify a private file containing exactly the
entries to remove on the active Command Center host:

```sh
node command-center/check-card-qa.mjs --stored "$project_id" --file "$subset"
```

Use the Command Center project ID for this check. Require `ok:true`, exact
pair count and unchanged source bytes before the Hub removes those entries.
Retain the source through outages. Keep below 256 KiB. If verification fails,
capacity runs out or `qa_error` persists, report the delivery gap to the
operator, keep verified source evidence and restore capacity before retrying
normal sync. Do not move answers into reports or drop decision traffic.

### Review follow-up choices

The Hub owns this separate presentation check. It never grants execution
authority. In the same turn, after verifying the answer receipt, processing
independent authorized items and reconciling uncertain sends, revisit each
answered event that is still pending. Include recovered answers and questions
recognized in notes. For a direct follow-up use the verified conversation
instead of a Web receipt. Do not repeat an answer or any sibling action.

1. Compare the actual buttons and drafts against the question, verified
   answer and the user's stated constraints. Keep the menu for a pure
   explanation or an already covered choice. Explain an infeasible request
   and the closest feasible alternative. When a new viable option emerges,
   a constraint changes or the desired combination is missing, refresh the
   menu now. Separate settled constraints from choices still open. A
   recommendation in an answer is never the user's selection.
2. Re-read the exact event, original presentation digest, owner, head,
   revisions, scope, pending queue and current delivery evidence. Respect
   stricter project controls, holds, rechecks and specialized protocols.
   Do not overwrite a newer presentation, reopen a resolved event or replace
   an item with another pending submission, active claim, sending, unknown
   or unreconciled effect. If safety or authority cannot be established,
   keep the original intact and route the concrete gap for reconciliation
   through the existing owner path this turn. Do not retry an effect.
3. Keep the same event key, queue position and assigned slot. Preserve the
   immutable original snapshot, old numbers, draft and Q&A in history.
   Rebuild the canonical title, summary, recommendation, options, action
   metadata, draft and `web_card` together. Include the substantive question
   and answer in the new presentation since prior replies stay bound to
   their old digest. Use unused positive numbers for changed meanings or
   changed drafts across all prior versions. Check what each button actually
   sends. With a single shared draft, offer only one matching send action
   and make non-sending alternatives explicit.
4. Use the project's authorized replacement procedure and normal intake
   checks. For an unpresented item validate against the current inbox. For
   frozen items keep `frozen_card_changed` intact. Where replacement is
   permitted, run three `checkWebCards` checks in private copies, using each
   successful output as the next baseline.
   - **Retire** against the exact original. Save the full item, slot, digest,
     Q&A, version and retired numbers in `presentation_history`. Remove the
     old pending row and slot from the candidate without resolving anything.
   - **Queue** the replacement under the same event, owner, head and scope
     with a fresh `task_version`. Validate the rebuilt options, matching
     draft, recommendation and `web_card`. Keep the resulting source marker.
   - **Present** against the verified queued copy. Freeze the new snapshot
     and restore the slot. Require actual `active_batch.options`, consistent
     `active_item`, unchanged unrelated rows and slots, and a new digest.
     Check replay, draft and parser results. Reject stale submissions and
     retired numbers. Verify a fresh user reply follows the new presentation.
5. Stage all checks before publication. Under the single-writer protocol
   recheck the original baseline and delivery state, then atomically install
   only the validated final version. Three file replacements are not one
   transaction. On drift, interruption or uncertain installation, read back
   the actual version and claims before proceeding. Never replay blindly.
   Do not strip live freeze fields, use backfill or bypass any required final
   comparison with the original. If the project cannot safely commit this
   transition, keep the original, record the gap and use its formal Hub
   replacement path. Verify the installed menu and present it through the
   approved channel. Record the new option or why no change was needed.
   Require a fresh choice on the new version before any action.

Example: the user accepts a Rust migration and asks for a clearer name for
`recheck_text`. If the answer suggests `allow_text_fallback`, offer “Accept
the Rust migration and request only the rename to `allow_text_fallback`”
and “Send nothing”. The proposed comment should request only the rename.
Do not keep a draft asking the author to preserve the old struct.

### Return a choice for reconsideration

Check [material doubts](QUALITY_PLAYBOOK.md#when-to-challenge-a-decision)
before dispatch, including explicit numbers with no note. Keep existing
approval, freshness and replay requirements. For an affected fresh Web
choice with `can_recheck`, before **any** effect, write a private JSON file
with a one-line `tldr` (up to 95 characters) and four concrete strings of
at most 500 characters each. Use `evidence` for the verified mismatch,
`impact` for the consequence, `recommendation` for the safer choice and
`question` for the narrow confirmation. Use the user's language.

```sh
node workflow.mjs t3 web-batch-recheck --instance "$instance" \
  --submission-id "$submission" --item-id "$item" --file "$concern"
```

Verify a nonterminal receipt with reason `decision_recheck`. This stops
that particular attempt. Keep the original item, frozen choices and draft.
Do not forward, acknowledge, settle, upgrade or apply it. Continue independent
items. Require the current concern ID and a fresh selection on that exact
presentation. Marking a warning read or asking a follow-up never clears it.
A fresh informed submission under unchanged facts needs no further check
for the same concern. Reevaluate any material change, including a new target,
draft or cost. Acknowledging a warning does not authorize other actions.

Before any authorized effect, including a local ACK or upgrade, durably
record `sending` on the item or its individual recipient as appropriate.
On a failed recheck, legacy or resumed claim, expire or reconcile through
the existing protocol using verified evidence. Never delete locks or
pretend nothing ran. Escalate any remaining doubt via the normal Hub
decision channel without executing the disputed action.

### Submission queue and waiting investigations

A submission returns HTTP 202 after the server has stored the click result
and its signed project batches together. The browser reuses unresolved
request IDs for identical retries. Queue acceptance does not confirm Hub
delivery. Each project sends in insertion order. Restart resumes only jobs
that have never started. Check unknown deliveries before any retry. Never
renew an expired envelope or reinterpret its choices.

A message beginning with `[CC_HUB_CHECK:<id>]` is an investigation for the
**project Hub**. Inspect the identified owner and live prerequisites yourself.
Do not delegate the investigation back to the stalled owner. Respect holds,
pending decisions, role boundaries and all normal authorization requirements.
If work can proceed, restore the missing follow-up or give the original owner
a concrete next step and verify the result. Otherwise name the real blocker,
responsible party and next check. Use normal decision intake when needed.
Do not treat the request as business authorization or mark the task complete
merely because a message was sent.

Return the evidence and next action in the Hub, with the exact final line
requested by the message. The waiting monitor matches a completed local
Hub run to the request and displays only the allowed outcome code. It checks
up to the latest 100 messages and 50 runs on normal scans for up to 24 hours.
If it cannot confirm the result, the UI links to the Hub and offers a manual
recheck after ten minutes. The live scan remains authoritative for stall
classification. Explicit messages to owners are separate.

### Chat progress in Command Center

Apply [proactive project reports](TASK_DELIVERY.md#proactive-progress-for-project-chats) to verified owner events, including existing manual project Chats. A read-only `[INITIATIVE_PROGRESS]` notice is evidence for this publication path only. Verify scope and current reporting period before publishing. An eligible stage result or blocker remains visible during a full batch. Reuse the original event and do not duplicate decisions. The manual progress button remains available independently.

The dashboard follows open top-level conversations in each project's
`features.side_chat_group.id`, including unpinned discussions. A recent reply is
a preview, not a newly verified report. The standard project sync reads the
group and checks for answers. It never initiates a status request.

Only **问进展** sends a fixed read-only question to the original conversation
using T3 queue mode. The chat should check its own project scope and report
changes, blockers, next steps and any need for help. If the topic is unclear,
say what is missing. Include the supplied reply marker only at the end of the
final response. Do not contact the Hub or use this request as authorization
to implement, deploy, vote, trade, send messages or change a decision.

Command Center matches the request and completed response from the same
conversation and run. It shows the result on the dashboard and in **待决 →
回复**. Marking the report read has no effect on the conversation or inbox.
Moving a chat out of the configured group removes its progress from view.
If delivery is uncertain, check the original chat before releasing the
pending request. Releasing stops collection for that request and does not
cancel the original run or send a replacement.

### Maintenance feedback

On every enabled Maintenance pass, review the new Hub dialogue since the
last verified cursor, including intervening notices and both sides of user
exchanges, even when no intervention was logged. Check for repeated requests
to restate, duplicate reminders, irrelevant decisions, unclear consequences,
missing replay labels and changed option meanings. Verify replay leaves the
same decision pending. Record coverage, gaps, examples and a concrete fix
or a reason to retain the behavior. Recheck prior fixes. Preserve an incomplete
cursor for retry and avoid a routine user notification. Keep conversation
evidence in the instance and share only general rules and synthetic tests.

## Owner rules (Codex and Antigravity)

- Carry [the registered assignment](QUALITY_PLAYBOOK.md#installed-workflow)
  through Hub and Discovery dispatch. Use the instance path for final handoffs.
  Check the real owner, task and quality tier at intake and preflight. Include
  `quality_result` for standard work and `quality_revision` for high_value or
  product. Give Yang a concise explanation of what better approach was tried
  and why the evidence changed or upheld the choice. Keep working files private.

- On [quality playbook](QUALITY_PLAYBOOK.md) projects, carry the success
  test into dispatch. At acceptance verify the actual outcome and material
  tradeoff. For high_value and product work verify the checked delivery brief
  in owner evidence. Keep private comparisons out of user cards. Preserve
  existing decision, blocker, gate receipt and historical replay semantics.

- Do not call `ask_question` / `request_user_input_async` in a task thread for
  product, review or three-category authorization choices. Use
  `request_secret` only for a literal credential or PIN.
- Send one deduplicated handoff to the Inbox with
  `t3_thread_send(mode: "queue")`, never `steer` or `restart`. Before sending,
  run `node workflow.mjs t3 preflight-handoff --file <handoff.txt> [--instance <root>]` (or the
  instance's verification CLI wrapper) and resolve all blockers (`review_gate:`
  receipts, numeric options, explicit risk/cost rationale for `opt-in` /
  default-off proposals, wall-clock vs CPU-time hygiene). Keep live PR watches,
  arm a native once schedule for any clock-based wait (e.g., vote deadline or
  review window), stay unsettled, finish independent work and end the turn.
- **Mandatory Two-Stage Cold-Start Reviewer Gate (`REVIEW_GATE.md`)**:
  every implementation, architecture, format/API, bugfix, or benchmark task
  runs its Worker on the fast/standard execution tier and MUST pass both
  **Gate 1** (design/plan + boundary/threat-model review before
  coding/benchmarking) and **Gate 2** (exact-head diff/evidence review before
  merging a PR or pushing to the Unified Hub; in Draft-CI-suppressed repos,
  validate locally while Draft, mark Ready once for a single native CI run, then
  pass Gate 2 on the exact green head before merge) via a fresh read-only
  `delegate_task(role: "review")` on the instance's frontier reasoning Reviewer
  model. Blocking findings require a reachable path and explicit consequence
  class (distinguishing false accounting, lost incident, duplicate notification,
  loss of availability, and absent evidence; Round 1 sweeps all callers;
  reviewers never waive money/data invariants). When Reviewer finds verifiable
  bugs/edge cases and **Worker agrees to fix them** (no design disagreement and
  no human approval boundary), fix directly and continue up to **5 constructive
  rounds/gate** without escalating to the Unified Hub. Only `ESCALATE` Worker vs
  Reviewer side-by-side after **Round 2** on genuine disagreement, non-converging
  stall, or a human approval boundary (never run a meta Gate 2 on a Gate 1
  escalation memo). Pure read-only research tasks require Gate 2 before
  completion. Include a `review_gate:` receipt line in every task `[INBOX_HANDOFF]`.
- Use only these four event types for task `[INBOX_HANDOFF]` messages.
  For tracked initiatives also apply the separate [read-only progress route](TASK_DELIVERY.md#proactive-progress-for-project-chats).
  Keep routine progress silent: draft PRs, CI runs,
  lint fixes, retries, VM allocation and intermediate notes.
  1. `decision`: a genuine choice that needs Yang.
  2. `completion`: a substantive result, such as a merged PR, a final benchmark
     verdict or a finished investigation. State what was done, the measured
     effect, the practical impact and the caveats.
     When an upstream PR only matters after downstream adoption (for example
     release → fork sync → consumer upgrade), its merge is a milestone. Register
     it with the standing Release Train (`RELEASE_TRAIN.md`) if installed
     instead of setting a per-owner polling timer, and report completion after
     downstream adoption (or list the propagation steps you still own). Give the
     disposition of every still-open linked PR.
     - **Post-Merge Issue-Tracker Write-Back**: Keep ticket assignment unchanged during intake/investigation. Once the PR merges into `main` with full scope complete and no explicit open acceptance gate, update linked tracker issues to `Done` + the canonical project owner as assignee (never overwriting an active teammate), verify readback, and record `issue_updated: <ID> -> Done / <Assignee>` (or `kept-open (<reason>)`) in the handoff (enforced as a hard blocker by `t3 preflight-handoff`).
  3. `review_ready`: a finished PR or document review with a recommendation for
     Yang's action.
  4. `hard_blocker`: an unrecoverable blocker. Try self-service authorized
     login first; an Inbox must bounce a bare "please log in" back to the owner.

```text
[INBOX_HANDOFF]
kind: decision | completion | review_ready | hard_blocker
event_key: <stable-unique-key>
task_id: <task / PR id>
owner_thread_id: <exact sender threadId>
title: <short subject>
background: <1-2 plain sentences>
summary: <what is blocked or completed; measured results and impact>
review_gate: <Gate1=APPROVE|ESCALATE(<ref>, r1..r5) | Gate2=APPROVE|ESCALATE(<ref>, r1..r5) — optional Step2A=CODE_OK(<sha>) cannot substitute for final Gate2=APPROVE>
issue_updated: <merged ticket completion required: <ID> -> Done / <Assignee> | kept-open (<reason>)>
options: <decision/review_ready only: 1 (recommended) / 2 with tradeoffs>
links: <PR / issue / absolute report path>
```

## Unified Hub / Inbox rules

0. **[Coordinate owner reports](#coordinate-owner-reports) first.** Then explain the verified outcome and what you did.
   Engineering Worker/Reviewer models optimize for deep technical accuracy, not
   human readability; their `[INBOX_HANDOFF]` payloads are **raw source
   material**, never final copy for the user. Run the Unified Hub on a strong
   human-communication model and **actively digest and rewrite** each incoming
   handoff into clear, natural, intuitive language instead of mechanically
   copy-pasting raw owner text, code identifiers, or rigid boilerplate:
   - Lead with the plain-language bottom line (what problem this solves, why it
     matters in production/to the user, and what decision is needed now) before
     supporting details.
   - Translate dense jargon, internal parameter names, and code-centric phrasing
     into concrete intuition, cause-and-effect, and clear tradeoffs; keep PR /
     report links as clean clickable anchors.
   - Preserve 100% factual and numerical fidelity (relative `%`/`×` deltas,
     baselines, measured costs/risks, Gate 1/2 verdicts, Worker vs Reviewer
     positions, charts/tables) — rewrite expression and structure, never alter
     or drop facts. If a raw handoff is obscure, briefly inspect the owner
     thread or cited local report read-only before rewriting (never take over
     new codebase investigation).
   - **Asymmetric fidelity**: rewrite for readability when presenting *to the
     user*; preserve the user's **verbatim wording, timestamp, and scope** when
     forwarding replies *back to the owner*.

1. Read `decision-inbox.json`. Deduplicate by `event_key` across all lists.
   Update an existing item only for a material change. For incoming
   implementation, architecture, format/API, bugfix or benchmark handoffs,
   verify `review_gate:` contains recorded cold-start frontier-Reviewer Gate 1 + Gate 2
   verdicts (`REVIEW_GATE.md`; pure research requires Gate 2); bounce any
   unreviewed handoff back to `owner_thread_id` before presenting to Yang. When
   `review_gate:` is `ESCALATE`, present Worker vs Reviewer positions and
   evidence side-by-side with numeric options (`1` / `2`).
2. Serialize only items that require a real user choice. Keep those decisions,
   reviews and blockers in `open_decisions` and actionable completions in
   `pending_completions`. Preserve mandatory routes. Use the material report
   path for important results without a choice.
   When `features.hub_inbox_batch_cards` is enabled (default `{enabled: true, batch_size: 3, auto_top_up: true}`),
   render up to `batch_size` cards inline via `t3 inbox-render-batch` +
   `html_render`, automatically topping up and re-rendering all active cards
   whenever a new eligible item arrives while `len(active_batch) < batch_size`,
   and queueing silently once the batch is full. Otherwise present one item at a
   time in the user's language, with clickable evidence.
   Follow [Hub inbox defaults](#hub-inbox-defaults) when enabled. Legacy
   projects retain their local reply bindings, notification rules and order
   (otherwise decisions before completions, FIFO within each queue).
3. On Yang's message, **always handle standalone human `0` first** (default
   behavior across all `workflow-kit` instances unless explicitly disabled with
   `features.hub_inbox_clarity.enabled === false`): run
   `node workflow.mjs t3 inbox-replay --instance <root> --render-out <tmp.html>`
   and re-display the active interactive HTML decision card(s) via `html_render`
   (strictly read-only, zero ledger writes or forwarding), then return
   immediately before any of the following actions.
   - **Ad-hoc questions, status lookups or manual task dispatch** (freeform
     requests unrelated to `active_item`): answer immediately or launch an
     independent task thread via `t3_thread_launch` (using `deep-research` for
     broad cross-repo research) **without clearing or altering `active_item`**.
     End with a 1-line footer reminding Yang which `active_item` remains at the
     head of the queue (if any).
   - **Technical follow-up question on `active_item`**: forward Yang's exact
     question to `owner_thread_id` via `t3_thread_send(mode: "queue")` so the
     canonical owner investigates and reports back; do not guess on the owner's
     behalf.
   - **Resolved decision (`1 / 2 / 2+3`)**: forward Yang's verbatim answer, its
     timestamp and its scope to `owner_thread_id` with
     `t3_thread_send(mode: "queue")`. Move the item to `recent_forwarded` with
     the receipt.
   - **Bundled Maintenance Blocked-Tasks Decision (`routing_targets` present)**:
     do **not** route business execution choices back to Maintenance. Use
     `node workflow.mjs t3 route-blocked-reply` to resolve per-member choices
     (`B1`, `A2+B1`, `1`/`2`) directly to each member's canonical
     `business_owner_thread_id` (recording `pending_dispatches` with
     `resend_allowed: false` before sending, keeping unselected members open,
     and reconciling receipts or interrupted deliveries via
     `t3 reconcile-blocked-dispatch`). True orphan PRs (`is_orphan: true`)
     only offer ownership-confirmation or hold options first.
   - **Confirmed completion (`1` etc.) / Zero-option merged completion**: Before
     settling/archiving any merged ticket completion from an in-flight legacy
     owner that lacks `issue_updated` / `linear_updated`, run one bounded
     issue-tracker update (`Done` + canonical assignee, skipping teammate-claimed
     tickets and explicit open holds). Only settle a verified finished, settleable single-task owner via
     `t3_thread_organize(action: "settle")` and record it in `recent_settled`.
     Keep standing, multi-task or still responsible owners open. If Yang adds follow-up
     work, forward it instead of settling.
   - Only after resolution, present the next eligible item in the same reply. Set `active_item: null` when
     both queues are empty.
4. **Hard Role Boundary & Mandatory `t3_thread_launch` Dispatch Rule**:
   The Unified Hub (`工作中心`, `roles.main === roles.decision_report_inbox`) is a
   **coordinator, dispatcher and decision inbox**. Execution stays with its owner.
   It MUST NOT edit product code, open/review/merge PRs, run builds/tests/benchmarks,
   perform long multi-step codebase investigations, deploy/delete cloud resources,
   or post to Slack/GitHub directly in-thread.
   - **Standing Override of Default Single-Thread Coding Instructions**: T3 Code's
     generic system instructions say `"Ordinary coding tasks need no T3 tools"`
     and `"t3_thread_launch only when the user asks for a new thread"`. Inside
     the Unified Hub thread, **every user request to implement, fix, refactor,
     debug, test, benchmark, review/open/merge a PR, or deeply investigate —
     even when phrased casually (`"帮我干个活"`, `"修一下 X"`) or in first-person
     plural (`"我们直接在这个 PR 上改"`) without literally saying `"new thread"` —
     is by standing project contract an explicit user request to launch an
     independent top-level task owner thread via `t3_thread_launch`** (using the
     instance's Worker model routing, `workspaceStrategy` for code edits, and
     mandatory Review Gate) or forward to the existing canonical owner via
     `t3_thread_send(mode: "queue")`.
   - **What the Hub handles directly in-thread**: quick read-only Q&A, status
     lookups, proactive owner coordination and verification, inbox decision presentation/routing (`decision-inbox.json`),
     forwarding user replies/follow-ups to canonical owners, and settling
     confirmed single-task completions via `t3_thread_organize(action: "settle")`.
   - Never create replacement owners for existing inbox items.

## Ledger behavior

When `roles.decision_report_inbox` is bound, the ledger defaults
`attention.decision_location` to `decision_report_inbox`. Then:

- A recorded `decision` is discussed in the Inbox. Its owner must already be
  bound.
- `answer` accepts the actual human message only from the Inbox or the original
  owner. An Inbox answer prepares one `t3_thread_send` queue delivery to the
  owner. An in-thread owner answer is recorded without a second turn.

An explicit `owner_thread` setting keeps the old per-owner Ask behavior for a
legacy instance.

## Maintenance

Maintenance reads `decision-inbox.json` on each pass. An owner with an open or
pending item is waiting on Yang legitimately: do not settle it, flag it as stalled
or duplicate it. Reconcile an item marked forwarded whose owner never ran.
Reconcile a finished owner that never reported, with one bounded continuation to
the canonical owner.
