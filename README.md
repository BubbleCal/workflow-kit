# workflow-kit

By default across all `workflow-kit` instances, sending standalone **`0`** in the Hub immediately re-displays the active interactive HTML decision card(s) read-only (`t3 inbox-replay --render-out` + `html_render`, zero state mutations) so scrolled-away cards reappear cleanly at the bottom of the chat. All instances also use [quiet inbox, collapsible batch HTML cards (`A1 B2 C1`), and automatic top-up re-render while `< 3` cards are active](DECISION_REPORT_INBOX.md#hub-inbox-defaults) by default.

![You work through the hub. Maintenance flags blockers, discovery finds tasks, and each task owner works with a reviewer before delivery.](docs/workflow-architecture.png)

> **T3-native workflow (`main` branch):** `t3/` provides a small contract/authority/receipt index;
> `guards/` provides shared business checks. T3 owns all execution, waiting and
> attention. *(The legacy Codex-runtime branch is preserved on [`codex`](https://github.com/BubbleCal/workflow-kit/tree/codex).)*
>
> For a **brand-new project** (both `code` and `general` non-code domains),
> start with **[INTERACTIVE_SETUP.md](INTERACTIVE_SETUP.md)** (and optional agent skill
> [skills/workflow-setup/SKILL.md](skills/workflow-setup/SKILL.md)): the setup agent
> inspects the workspace first and runs a **multi-round interactive interview** to enable
> your chosen services, schedules, model routing, review gates, verification policy, and
> approval boundaries on Day 1 via `node workflow.mjs t3 init`.
>
> Core operating specs: [T3_NATIVE_WORKFLOW.md](T3_NATIVE_WORKFLOW.md), [REVIEW_GATE.md](REVIEW_GATE.md),
> [AUTONOMOUS_FUNNEL_AND_FOLLOWUPS.md](AUTONOMOUS_FUNNEL_AND_FOLLOWUPS.md), [DECISION_REPORT_INBOX.md](DECISION_REPORT_INBOX.md),
> [HARNESS_EVAL_AND_GUARDS.md](HARNESS_EVAL_AND_GUARDS.md), [UPGRADE_PROTOCOL.md](UPGRADE_PROTOCOL.md),
> and [General domain profile](GENERAL_DOMAIN_PROFILE.md). Legacy Codex runtime instructions
> below do not apply to a T3-native instance.

## 新项目快速配置（T3-Native 交互式安装）

在全新项目的 T3 对话中直接发送下面这段话，Agent 会先自动探测你的仓库、可用模型和连接器，然后**通过多轮简洁交互提问**帮你决定要开启哪些服务、模型、审查门禁、测试策略和审批红线，确认后一次性配好并直接启用（不再默认全部关闭）：

```text
请读取 workflow-kit 的 INTERACTIVE_SETUP.md，为当前项目配置 T3-native 工作流。
先静默探测项目目录、Git 仓库、可用模型和工具连接器，再通过多轮交互提问帮我定制要开启的服务、定时巡检、模型路由、Review Gate、验证策略和人工审批边界；待我确认最终蓝图后，直接执行 t3 init、创建并启用我选中的常驻服务与计划、向置顶工作中心发送 `[HUB_ROLE_CONTRACT]` 初始化契约，并生成带工作中心硬角色边界（只派发不亲自改代码，干活一律 `t3_thread_launch` 开独立执行线程）的精简 AGENTS.md。
```

T3-native CLI 入口：

```sh
node workflow.mjs t3 init --instance <project>/.workflow/t3 --file spec.json
node workflow.mjs t3 status --instance <project>/.workflow/t3
node workflow.mjs t3 inbox-replay --instance <project>/.workflow/t3
node workflow.mjs t3 inbox-render-batch --file cards.json --out cards.html
node workflow.mjs t3 inbox-top-up-plan --instance <project>/.workflow/t3
node workflow.mjs t3 inbox-parse-batch-reply --instance <project>/.workflow/t3 --reply "A1 B2 C1"
node workflow.mjs t3 ledger --instance <project>/.workflow/t3 --file operation.json
node workflow.mjs t3 pre-push --cwd <worktree> --base origin/main --dry-run
node workflow.mjs t3 lint-standup --file <instance>/standup-highlights-YYYY-MM-DD.md
node workflow.mjs t3 sweep-candidates --threads threads.json --instance <project>/.workflow/t3
node workflow.mjs t3 blocked-candidates --threads threads.json --instance <project>/.workflow/t3 --respect-feature-gate
node workflow.mjs t3 eval-harness --instance <project>/.workflow/t3
node workflow.mjs t3 upgrade-plan --instance <project>/.workflow/t3 --target-commit <sha>
node workflow.mjs t3 upgrade-record --instance <project>/.workflow/t3 --file record.json
node workflow.mjs test
```

> Migration preparation from legacy Codex instances is separate. Read
> [T3_MIGRATION.md](T3_MIGRATION.md) and [T3_ATTENTION.md](T3_ATTENTION.md).
> This branch does not switch a running Codex workflow to T3.

0.9.0 supports task difficulty assessment before conversation creation, with a centrally configured model/effort mapping. See [MODEL_SELECTION.md](MODEL_SELECTION.md). Existing conversations keep their selected models.

0.8.1 adds scoped calendar preparation acceptance and automatic scheduling by discovery, plus a shared inbox gate that admits only real user decisions, requested answers and important completion.

0.8.0 completes the removal of the delivery coordinator in native instances. Each original task owner handles its authorized delivery; the main conversation handles user decisions and completion archival, and optional discovery includes authorized calendar preparation scheduling. Read [OWNER_DELIVERY.md](OWNER_DELIVERY.md).

# Independent Workflow Kit

0.7.0 新增持久化的一次性和固定周期调度，支持漏触发合并、忙碌时合并/跳过、暂停/取消和每轮独立验收。它复用原任务负责人和原生队列；使用方法见 [SCHEDULES.md](SCHEDULES.md)。

0.7 completes paused native-layout migration, keeps one execution owner per independent task, and supports optional delivery/maintenance as ordinary tasks. Existing installations preserve their layout, original owners and receipts during upgrade; do not run init over existing state. See REACTIVE.md.

0.7.0 使用主对话、可选的后台发现 Agent，以及按需建立的普通任务负责人。自主探索是自带的普通任务，和开发、研究、项目工作包共用目标、计划、原生队列、证据和验收机制。

- 主对话可以直接讨论、调查、接收工作和处理决策。需要独立执行的任务进入统一账本。
- 后台发现 Agent 只读取已启用来源的变化，关联已有任务或登记候选。Linear、Slack、Notion 分别可选，默认全部关闭。
- 探索负责人读代码、论文、博客或运行获准的实验，输出发现、没有可行动发现，或证据不足。探索不占用发现 Agent。
- 大项目可以登记子工作包、依赖和多个 PR。反馈到具体负责人，项目负责人承担集成验收；单个 PR 合并不代表项目完成。

后台 Node 程序使用 Codex 原生 queue 提交事件，App 管理会话、执行和审批。它不直连 App Server，不恢复会话、不启动回合、不改模型或权限。队列接收与实际执行分开验证。没有 npm 依赖，需要支持 node:sqlite 的 Node.js；本版验证环境为 Node.js 26.4.0。

## 旧版 Codex 运行时安装（Legacy）

填写两个占位符后，在目标 Mac 的 Codex 中发送（仅用于旧版 Codex 运行时，T3 新项目请使用上方交互式安装）：

```text
请在当前 Mac 为下面的项目安装这份独立工作流，完成原生绑定和验证。
项目名称：<项目名称>
项目目录：<实际绝对路径>

读 README.md、START-HERE.md、ROLE_PROMPTS.md、WORK_TASKS.md、DISCOVERY.md、POLICY.md，以及项目适用的 AGENTS.md。先核验已有实例；不要覆盖已有账本或另建重复实例。默认使用 native 布局，不安装旧四角色或十分钟触发器。

复用当前对话为主对话，并核验项目归属和 cwd。保留我选择的模型、推理和权限。Linear、Slack、Notion 来源默认全部关闭；仅按我另行给出的来源范围启用。只有启用来源时，这条安装请求才授权创建一个独立的后台发现对话。

新执行对话创建前评估完整任务难度，使用 MODEL_SELECTION.md 的默认难度映射；把这条安装请求记录为该映射的授权。已有更具体的任务模型选择优先，不调整现有对话。

初始化自带探索任务并保留为草稿。为该项目建立任务范围、预算和验收后再执行。候选发现不是实施授权。不要把安装请求当成创建任意执行对话的许可；我给出一次性自动建任务授权时，保存它的实际范围和原文，之后按规则复用，不重复确认。

运行隔离测试、doctor，并按 REACTIVE.md 核验当前电脑原生队列空闲和忙碌消费；如需测试对话，此请求授权创建一个只做队列验证的临时对话，验证后归档。核验后安装并启动本地原生队列服务。不要用产品任务、外部发言、合并或云资源创建做安装测试。

完成后给出主对话链接、实例目录、角色和来源实际状态、自带探索任务编号、验证证据，以及未启用的选项。不要把队列接收、旧版本证据或保存的 binding 当成当前环境实际执行成功。
```

## 命令入口

```sh
node workflow.mjs init --name project-b --project-root '/absolute/project'
node workflow.mjs bind --file observations/native-bindings.json
node workflow.mjs runtime init
node workflow.mjs doctor
node workflow.mjs task list
node workflow.mjs sources list
node workflow.mjs test
```

安装只要求已核验的主对话；不需要 registry.json、decisions.json 或旧四个角色。所有本地实例数据均被 Git 忽略，各电脑、项目和授权独立。

任务协议见 [WORK_TASKS.md](WORK_TASKS.md)，来源协议见 [DISCOVERY.md](DISCOVERY.md)，队列验证和执行见 [REACTIVE.md](REACTIVE.md)。旧实例迁移见 [START-HERE.md](START-HERE.md)。历史四角色安装说明保存在 [LEGACY_INSTALL.md](LEGACY_INSTALL.md)，仅用于显式的 init --legacy。

本版实现和验证了本地任务/发现协议与连接器读取计划，未配置真实 Linear、Slack、Notion 账号或进行线上来源采集验收。启用每个来源时仍须验证当前工具权限、范围和分页。历史原生队列实测范围见 [NATIVE_QUEUE_VALIDATION.md](NATIVE_QUEUE_VALIDATION.md)。
