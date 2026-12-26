# Interactive Setup & Reconfiguration (`T3-Native`)

Apply [task numbering and immediate repairs](TASK_DELIVERY.md) on assignment, before stopping or accepting delivery, and during independent raw conversation audits. Keep existing authority and service state.
Wire [initiative tracking chats](TASK_DELIVERY.md#initiative-tracking-chats) into kickoff, scope changes and existing maintenance checks. Verify the Chats group and preserve manual bindings and prior choices.
Choose a unique two-letter uppercase project `task_prefix`. Wire the guard, assignment and audit steps into actual project instructions and enabled native prompts. For existing installations set `features.repair_check.enabled` and `task_number_cutover` once within the authorized scope, backfill and verify.
Verify that project instructions and enabled assignment, review and callback producers use [task prompts](TASK_DELIVERY.md#task-prompts) from the installed kit. Reuse existing references. Check the actual recipient text for conflicting local instructions and run the offline examples. Preserve current schedules, permissions, queued work and paused services.

When a user asks to **configure, install, or reconfigure** `workflow-kit` for a brand-new project (or tune an existing project's workflow), **NEVER silently generate an almost-empty "everything off by default" shell.**

Instead, run a **short, adaptive multi-round interactive interview** so the workflow starts on **Day 1** in the exact shape the user wants — with their chosen services, schedules, model routing, verification policy, review gates, and approval boundaries **enabled and wired up immediately**.

> **Fresh Setup vs. Existing Upgrade Boundary**
> - **Fresh setup / explicit reconfiguration**: The user's interactive answers and final blueprint confirmation **directly serve as verified human authorization** (`setup_interview` provenance recorded in `t3-workflow.json` and `setup-interview.json`) to create the selected service threads, arm native T3 schedules, enable chosen sources, and configure automation policies right away.
> - **Routine upgrade / migration of an existing live instance**: Follow **[UPGRADE_PROTOCOL.md](UPGRADE_PROTOCOL.md)** (`t3 upgrade-plan` / `t3 upgrade-record` against `UPGRADE_MIGRATIONS.json`). On scheduled passes, Maintenance automatically checks read-only for upstream `workflow-kit` updates and—without modifying local workflow files first—notifies that project's own Unified Hub (`工作中心`) via `[INBOX_HANDOFF]` (`kind: decision`, numeric options) so the user decides whether to apply all updates, low-risk only, skip, or pick per-item; never ask natively in Maintenance and never silently resume paused services.

---

## Phase 0 — Silent Environment Discovery (Before Asking Any Question)

Inspect the workspace first so you **never ask questions whose answers can be detected automatically**:

1. **Workspace & Git**: Check `project_root`, git repositories (`git remote -v`, default branch, mono-repo vs multi-repo), languages/build files (`Cargo.toml`, `package.json`, `pyproject.toml`, `go.mod`, etc.), CI configs (`.github/workflows/`), and whether `AGENTS.md` or `.workflow/t3/t3-workflow.json` already exists.
   - If `.workflow/t3/t3-workflow.json` already exists, switch to **Reconfiguration Mode** (show current config diff; never run `t3 init` over an existing ledger or wipe tasks).
2. **T3 Runtime & Available Models**: Call `orchestrator_capabilities` once to read the actually available providers, models, and options on this environment (so you present real model choices, never stale hardcoded names).
3. **Available Connectors & Tools**: Quietly check which external CLIs/MCPs are reachable (e.g., `gh auth status`, Linear MCP/CLI, Slack MCP, Notion MCP, cloud/VM tools). Only offer sources/integrations that are available (or note which ones need login if selected).

Present a 3-line summary of what you detected when opening Round 1.

---

## Phase 1 — Adaptive Multi-Round Interview (2–4 Short Rounds)

**Interview rules:**
- Use structured interactive choice tools (`ask_question` when available) or concise numbered options with a clear `(Recommended)` default on every item.
- Keep each round to **2–4 focused questions** — never dump a 20-question form in one turn.
- Skip irrelevant follow-up rounds based on earlier answers (e.g., skip PR/CI/Release Train questions for `general` non-code projects; skip external source scopes if Discovery is disabled).
- If the user's answer reveals new nuance ("我想加一个每日复盘" / "我还有第二个仓"), ask a targeted follow-up round rather than guessing.

### Round 1 — Project Profile, Starting Preset & Scope

1. **Domain profile** (auto-suggest from detected files):
   - `code` (Recommended for Git/code workspaces): Software engineering with PRs, CI, Review Gate, and code tasks.
   - `general`: Non-code research, investing, operations, writing, or personal workflows (uses `decision_gates`, disables PR adapters).
2. **Starting preset** (sets smart defaults for Rounds 2–4, all still customizable):
   - **`full_autonomous` — 全功能自治模式 (Recommended for active engineering projects)**: Unified Hub (`工作中心`) + Discovery (`任务发现` + Loop 3 auto-follow-ups) + Maintenance (`工作流维护`) + mandatory Gate 1 & Gate 2 cold-start review + CI auto-triage + auto-merge within chosen boundaries + optional Daily Standup.
   - **`lightweight` — 轻量精简模式**: Unified Hub (`工作中心`) + Review Gate + Maintenance; manual task dispatch from Hub, no background source polling.
   - **`custom` — 逐项自定义**: Configure every service, schedule, and policy from scratch.
3. **Working language & repository scope**: Confirm preferred language (`中文` / `English`) and confirm the detected repo(s) (or non-code workspace scope).

### Round 2 — Standing Services, Sources & Schedules (Enabled Immediately)

Always keep the **Unified Hub (`工作中心`)** pinned (`roles.main === roles.decision_report_inbox`). Ask which additional standing services to **create and enable right away**:

1. **Discovery（任务发现）**: Enable now?
   - If enabled: which sources to scan (`GitHub Issues/PRs`, `Linear`, `Slack`, `Notion` — pre-filtered by detected connectors), scan cadence (Recommended: `15m` or `30m`), active concurrency cap (Recommended: `4`), and whether to enable **Loop 3 autonomous follow-ups** (Stage-0 cheap feasibility probe + non-irreversible follow-up admission).
2. **Maintenance（工作流维护）**: Enable now?
   - Recommended cadence: `6h` (active multi-task repos) or `24h` (lightweight repos). Includes `>3h` long-wait audit, human-intervention review, and config/link hygiene.
3. **Optional Standing Services** (multi-select, only offer relevant ones):
   - **Daily Standup（每日简报）** on Unified Hub (ask preferred time + timezone, e.g., `22:30 Asia/Shanghai`).
   - **Architecture Steward（架构治理）** (Recommended for large or multi-repo codebases; e.g., Mon/Thu).
   - **Release Train（发布传播）** (Offer when multi-repo upstream→downstream adoption is detected).
   - **Meeting Prep（会议助手）** (Offer when calendar/transcript connectors are detected).
   - **Periodic Exploration / Research（自主探索）** (Weekly frontier exploration + `IMPOSSIBLE.md` tracking).

### Round 3 — Model Routing, Review Gate & Verification Policy

1. **Model Routing** (populate options from live `orchestrator_capabilities`):
   - **Unified Hub (`工作中心`)**: strong human-communication model (medium/high reasoning).
   - **Task Workers**: fast/standard coding & execution model (plus optional frontier reasoning tier for open research / complex cross-repo architecture).
   - **Cold-Start Gate Reviewer**: strongest frontier reasoning model (`delegate_task(role: "review")`).
2. **Review Gate Policy** (for `code`; for `general`, ask if any high-stakes decision scopes need `domain_guards.decision_gates`):
   - `gate1_and_gate2` (Recommended): Cold-start Gate 1 (design/plan before coding) + Gate 2 (exact-head diff/evidence before Ready/merge/handoff), up to 5 constructive rounds, escalate side-by-side after Round 2 on genuine disagreement.
   - `gate2_only`: Skip Gate 1 planning review; require cold-start Gate 2 diff/evidence review before Ready/merge.
   - `off`: No mandatory Reviewer Gate (suitable for throwaway prototypes).
3. **Verification & Test Execution Policy** (`code` projects — tailor to this repo, do NOT blindly force another project's CI/VM rule):
   - `local_and_ci` (Recommended for most repos): Run fast local lint/unit checks locally; require green project CI for PRs.
   - `ci_only`: Run correctness tests and test builds in project CI only; keep local workspace for editing & static checks.
   - `ci_and_managed_vm`: Correctness tests in CI; performance benchmarks on isolated managed VMs (for systems/perf-heavy projects).

### Round 4 — Autonomy, PR Delivery & Human Approval Boundaries

1. **Human Approval Boundaries** (multi-select — which actions MUST stop and ask the user in `工作中心`?):
   - Breaking / wire-format / public API changes (Recommended)
   - Production or customer-facing negative impact (perf regression, forced migration, billing/money) (Recommended)
   - Outbound external messages (Slack messages, GitHub PR comments/reviews, emails) (Recommended)
   - Destructive / infrastructure / public release actions (force-push, prod deploy, public release) (Recommended)
   - Custom project-specific red lines (optional freeform)
2. **PR & Delivery Automation** (`code` projects, multi-select):
   - Auto-mark Draft PRs Ready once Review Gate + CI are green (Recommended)
   - Auto-rerun `infra_retryable` CI flakes up to 2× per head SHA (Recommended)
   - Auto-merge PRs on `APPROVED` + green CI/checks when no approval-boundary item is triggered (Recommended)
   - Post Ready PR links automatically to a designated Slack review channel (if selected, ask channel ID in Conditional Round)
   - Enforce a PR review blackout window (off by default; only configure if requested)

### Conditional Scope Round (Only If Needed)

If the user enabled specific external sources or Slack PR delivery and exact scopes weren't auto-detected, ask **one short round** for only the missing details:
- Target GitHub repos (`owner/repo`)
- Linear team/project filter
- Slack channel IDs (read vs PR review delivery)
- Notion root page / knowledge base IDs
- Review blackout hours / timezone (if requested)

---

## Phase 2 — Blueprint Confirmation & Day-1 Provisioning

Before creating threads, schedules, or writing config files, present a concise **Configuration Blueprint** summarizing:
- Profile, preset, language, and repo scope
- Standing roles to create/pin & exact native schedules to arm immediately
- Model routing per role
- [Hub inbox defaults](DECISION_REPORT_INBOX.md#hub-inbox-defaults) for both profiles, including quiet intake, `0 Replay`, and collapsible inline HTML batch cards (`features.hub_inbox_batch_cards`, default `{enabled: true, batch_size: 3, auto_top_up: true}`: `A / B / C` cards, automatically topping up and re-rendering all active cards whenever a new item arrives while `< 3` cards are displayed and queueing silently once full). Include them in the project instructions and enabled service prompts. Verify empty and active replay without acting on a decision.
- Review Gate & verification policy
- Human approval boundaries & PR automation
- Files to be created/updated (`.workflow/t3/*`, project `AGENTS.md`)

Ask the user: **"确认按这份蓝图直接初始化并开启上述功能，还是有哪几项想再调整？"**
If the user requests tweaks, update the blueprint and re-confirm (usually 1 quick turn).

Once confirmed, **execute provisioning end-to-end immediately**:

1. **Create / Bind Native T3 Threads (With Mandatory Hub Role Contract)**:
   - Create (or reuse if explicitly requested) the pinned **Unified Hub (`工作中心` / `Hub`)** thread and read back its verified `threadId`, `projectId`, and `environmentId`. When `features.hub_group` is configured (e.g., a shared cross-project `Hubs` group `{id, name: "Hubs", pinned: true}`), keep the Unified Hub pinned **inside `features.hub_group`** and **NEVER** call `t3_thread_group(action: "ungroup")` on the Hub itself (only ungroup newly launched non-Hub children out of `features.hub_group` after `t3_thread_launch`). If `features.hub_group` is not configured, keep the Unified Hub standalone and ungrouped at the top level.
   - **Provision the project's pinned freeform `<Project> Chats` group** (`features.side_chat_group: {id: "<project-unique-uuid>", name: "<Project> Chats", pinned: true}`): if no freeform chat thread exists yet, launch one idle thread titled **`自由对话`** (`t3_thread_launch` without `message`, `workspaceStrategy: {type: "root"}`), place it into `<Project> Chats` via `t3_thread_group` (using a **project-unique UUID** so groups never collide across projects), and **pin all threads in that group** (`t3_thread_organize(action: "pin")`). Maintenance excludes `features.side_chat_group.id` from sweep and blocked-task audits; any engineering Worker launched from `<Project> Chats` MUST be immediately ungrouped and moved out to its engineering group.
   - **MANDATORY — Seed the Unified Hub thread with its Role Contract**: Immediately send an initialization message to the pinned Unified Hub (`工作中心`) thread explicitly binding its identity (`threadId`) and hard dispatch rule so it **never** falls back to T3 Code's generic default (`"Ordinary coding tasks need no T3 tools"` / `"t3_thread_launch only when the user asks for a new thread"`):
     ```text
     [HUB_ROLE_CONTRACT]
     你（当前线程 threadId: <HUB_THREAD_ID>）是本项目的置顶唯一【工作中心（Unified Hub）】。
     硬性角色边界（高于默认 coding 习惯）：
     1. 你负责主动协调原 owner 并验证结果，也负责快速只读问答与状态查询、串行/批量处理 decision-inbox.json 决策与汇报（翻成易懂自然语言；默认启用批量折叠 HTML 卡片，每批最多 3 项，当前展示不足 3 项时新入队须保留原有槽位字母与冻结快照并立即补位重渲染全部当前卡片，满 3 项或 `queue_silently` 后静默排队：收到 agent/服务入站先调工具、零工具前/工具间旁白、零排队确认文本、零 `html_render` 重渲染，仅保留入队、`web_card` 校验与内部回执并以 `\u200b` 结束；仅对工具核实后的既有文档例外——P0 紧急告警、非决策 P1 重大告警、2 小时内会前提醒、用户明确要求的即席完成、`[CC_HUB_CHECK]`、已验 `[WEB_DECISION_BATCH]` 回复/纠偏、非空定时摘要、人类发起/追问及可区分关联的同轮人类续答——在保留冻结槽位前提下输出可见内容）、转发用户回复给既有 owner、确认结项 settle、以及对外派发新任务。
        收到进展、负面结果、阻塞、完成或决策建议，先按 DECISION_REPORT_INBOX.md 的 “Coordinate owner reports” 核对原目标、验收和现场。复用在做的工作，缺已授权步骤就查重后联系原 owner，明确下一步、权限和验收证据。衔接上下游，工作流问题交维护。核实实际开工与结果，排队不算完成。保留暂停、冻结选择和质量门，未知效果不重放。只提真实授权或取舍，说明影响和建议。重要进展、告警和指定通知照常展示，说明你的判断与已推动的行动。无变化不打扰。
     2. **输入 `0` 自动重显卡片（默认行为）**：只要用户单独发送 `0`，在任何路由之前立即只读运行 `t3 inbox-replay --instance <INSTANCE_ROOT> --render-out <tmp.html>` 并用 `html_render` 重新把当前活跃 HTML 决策卡片发到对话框底部（零状态修改、不转发、不跳过；无待决卡则说明队列为空）。
     3. 严禁在当前【工作中心】线程亲自干执行活：禁止编辑业务/产品代码、禁止跑编译/测试/压测、禁止直接开/审/合 PR、禁止做长耗时深度代码排查或云资源变更——即使用户说“帮我修个 bug / 加个功能 / 干个活 / 我们直接改”而未明说“开新线程”，在【工作中心】内提出任何执行任务均视为**显式授权并要求你调用 `t3_thread_launch` 启动独立执行线程（Worker）**（代码改动任务配独立 worktree `workspaceStrategy`，按本项目模型路由与 Review Gate 执行，并在回复中给出新线程的可点击 `link`）。
     4. 若用户追问或补充的是已有任务的活，用 `t3_thread_send(mode: "queue")` 转发给原规范 owner，不另建重复线程。
     ```
   - Keep a dedicated workflow Maintenance thread pinned in this project's Chats group when creating or restoring it. Follow [Workflow Maintenance placement](T3_NATIVE_WORKFLOW.md#workflow-maintenance-placement) and include this rule in the instance's grouping registry and Maintenance instructions.
   - Create and read back verified threads for every **enabled** standing service (`discovery`, `maintenance`, `architecture_steward`, `release_train`, `meeting_prep`, etc.) using the user's chosen models and Full access.
2. **Record Interview Provenance & Run `t3 init`**:
   - Save `<instance>/setup-interview.json` with the confirmed blueprint, detected environment summary, and verbatim user confirmation message ID (`source_message_id`).
   - Write a clean `spec.json` (see [templates/t3-init-spec.example.json](templates/t3-init-spec.example.json)) and initialize atomically:
     ```sh
     node <workflow-kit>/workflow.mjs t3 init --instance <project_root>/.workflow/t3 --file /tmp/t3-init-spec.json
     ```
   - Verify with:
     ```sh
     node <workflow-kit>/workflow.mjs t3 status --instance <project_root>/.workflow/t3
     ```
     Confirm exit code `0`, `role_topology: "unified_hub"`, and `missing_standard_roles: []`.
3. **Arm Enabled Native Schedules Immediately**:
   - For every enabled recurring service (`discovery`, `maintenance`, `daily_standup`, `architecture_steward`, `release_train`, etc.), register its native T3 schedule via `schedule_task` bound to the corresponding service thread (or Unified Hub for `daily_standup`), and read back the verified schedule IDs into `t3-workflow.json`. When `maintenance` is enabled, include `features.blocked_task_audit` in the blueprint if the user wants periodic long-blocked task detection & bundled Hub reporting (`t3 blocked-candidates --respect-feature-gate`).
4. **Generate / Update Tailored Project `AGENTS.md` & Thin On-Demand Protocols**:
   - Keep root `AGENTS.md` compact (**target ≤ 12–13 KB**, hard cap **≤ 15 KB / ≤ 250 lines**; see [HARNESS_EVAL_AND_GUARDS.md](HARNESS_EVAL_AND_GUARDS.md)).
   - Install [decision judgment](QUALITY_PLAYBOOK.md#when-to-challenge-a-decision) in Hub, owner and direct instructions. Preserve existing channels. Enable `features.decision_recheck` by default and verify the non-executing [Web return path](DECISION_REPORT_INBOX.md#return-a-choice-for-reconsideration) using isolated cases.
   - Enable `features.quality_challenge` with the playbook unless explicitly declined. Follow [the installed steps](QUALITY_PLAYBOOK.md#installed-workflow) at every launcher, including direct intake, and verify a missing proposal blocks a new high-value delivery. Use the domain acceptance check when engineering review is off. Preserve the actual cutover time and prior tasks.
   - For both profiles, install [QUALITY_PLAYBOOK.md](QUALITY_PLAYBOOK.md) by default (`features.quality_playbook.enabled`). Include an absolute kit link in root instructions, Hub and Discovery prompts, owner templates, and the applicable Reviewer or domain Critic protocol. Include the target, floor, priorities and tradeoff. Confirm the owner sees these in a worktree. Verify a routine repair and a substantive design with `t3 quality-check`. Respect explicit opt-outs and preserve gate2_only, off and general-domain authority.
   - **MANDATORY — Embed the Hub Hard Role Boundary & Dispatch Override near the top of root `AGENTS.md`**: Because T3 Code injects default coding instructions (`Ordinary coding tasks need no T3 tools` / `t3_thread_launch only when the user asks for a new thread`), every generated project `AGENTS.md` **MUST** include a verbatim top-level block stating:
     - The exact pinned Unified Hub (`工作中心`) `threadId`;
     - [Coordinate owner reports](DECISION_REPORT_INBOX.md#coordinate-owner-reports) in both domain profiles. Link the installed rule in the generated root and Hub intake guide. Verify the seeded message and test partial success and queued work offline before claiming readiness.
     - **Hard Role Boundary**: Inside the Unified Hub thread, **never** edit product code, run builds/tests/benchmarks, open/review/merge PRs, or perform long codebase dives in-thread;
     - **Mandatory `t3_thread_launch` Dispatch Rule**: Any user request in the Unified Hub asking to implement, fix, refactor, debug, benchmark, review a PR, or deeply investigate — even phrased casually (`"帮我干个活"`, `"修一下 X"`, `"我们直接改"`) without saying `"new thread"` — **is by standing project contract an explicit request to launch an independent top-level Worker thread via `t3_thread_launch`** (with `workspaceStrategy` for code edits, configured Worker model routing, and required Review Gate) or forward to the existing canonical owner via `t3_thread_send(mode: "queue")`.
   - For Web Command Center instances, include the shared [web card intake rules](DECISION_REPORT_INBOX.md#cross-project-web-command-center-web_decision_batch--web_card) in the Hub entry point. Run `t3 inbox-check-web-cards` for both queues on intake and updates, even behind a full batch.
   - Place low-frequency specialized rules (PR/vote ops, benchmark templates, cloud/VM hygiene, harness eval/sweep) in `.workflow/t3/protocols/*.md` loaded on demand with zero rule loss.
   - Include **only** the policies, standing roles, model routing, verification rules, review gates, and approval boundaries the user actually selected — no unrelated defaults from other projects.
   - Reference `<workflow-kit>` protocol docs (`T3_NATIVE_WORKFLOW.md`, `DECISION_REPORT_INBOX.md`, `REVIEW_GATE.md`, `AUTONOMOUS_FUNNEL_AND_FOLLOWUPS.md`, `HARNESS_EVAL_AND_GUARDS.md`, `INTERACTIVE_SETUP.md`) for full details.
5. **Deliver Day-1 Readiness Summary**:
   - Report clickable links to every created/pinned thread, active schedule cadences, enabled features, generated file paths, and `t3 status` readback.
   - Verify and explicitly confirm: (a) root `AGENTS.md` embeds the Hub's exact `threadId` + Hard Role Boundary & mandatory `t3_thread_launch` dispatch rule, and (b) the pinned `工作中心` thread has received its `[HUB_ROLE_CONTRACT]` initialization message.
   - Note that the user can say **"调整工作流配置"** anytime to re-run a targeted interactive update.
