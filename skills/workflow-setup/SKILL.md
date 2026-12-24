---
name: workflow-setup
description: Interactively configure, initialize, or tune a T3-native workflow-kit instance for a new or existing project through multi-round Q&A so chosen services, schedules, model routing, review gates, and approval boundaries are enabled immediately on Day 1.
---

# Interactive T3 Workflow Setup Skill

Use this skill whenever the user asks to set up, install, initialize, or reconfigure a T3 workflow on a new or existing project (e.g. "帮我配置工作流", "初始化工作流", "给这个新项目接入 workflow-kit", "调整工作流配置").

## Core Mandate

- **NEVER** silently dump a bare, "everything off by default" workflow shell.
- **ALWAYS** inspect the workspace first (Phase 0), then run an **adaptive multi-round interactive interview** (2–4 short rounds + blueprint confirmation) using `ask_question` (or concise numbered options with recommended defaults) so the workflow launches on Day 1 in the exact shape the user wants.
- Once the user confirms the final blueprint, treat that confirmation as verified Day-1 human authorization (`setup_interview` provenance) and immediately create the selected service threads, run `node <workflow-kit>/workflow.mjs t3 init`, arm native T3 schedules, and generate a concise tailored project `AGENTS.md` (≤ 15 KB / ≤ 250 lines).

## Procedure

1. Read `INTERACTIVE_SETUP.md` in the `workflow-kit` repository (`main` branch) and follow it step by step:
   - **Phase 0 (Silent Discovery)**: Detect git repos, languages/build/CI, existing `AGENTS.md` or `.workflow/t3/t3-workflow.json`, available T3 providers & models via `orchestrator_capabilities`, and available CLI/MCP connectors (`gh`, Linear, Slack, Notion).
   - **Phase 1 (Adaptive Q&A — 2–4 Rounds)**:
     - Round 1: Domain profile (`code` vs `general`), starting preset (`full_autonomous` / `lightweight` / `custom`), language, repo scope.
     - Round 2: Standing services to enable immediately (`Discovery` + sources/cadence/concurrency/Loop 3, `Maintenance` + cadence, `Daily Standup`, `Architecture Steward`, `Release Train`, `Meeting Prep`).
     - Round 3: Model routing (from live `orchestrator_capabilities`), Review Gate mode (`gate1_and_gate2` / `gate2_only` / `off`), and Verification policy (`local_and_ci` / `ci_only` / `ci_and_managed_vm` / `not_applicable`).
     - Round 4: Human approval boundaries (customizable categories) and PR automation (`auto_ready`, `auto_rerun_ci`, `auto_merge`, optional Slack review channel).
     - Conditional Round (only if needed): Missing exact scopes for enabled connectors (channel IDs, Linear team, repo list).
   - **Phase 2 (Confirm & Provision)**:
     - Install [owner coordination](../../DECISION_REPORT_INBOX.md#coordinate-owner-reports) in both code and general Hub prompts and project instructions. Verify the actual seeded contract on the bound Hub.
     - Show a 1-screen **Configuration Blueprint** and let the user confirm or adjust.
     - On confirmation: create & pin `工作中心` (immediately seeding it with the `[HUB_ROLE_CONTRACT]` message from `INTERACTIVE_SETUP.md` so it dispatches work via `t3_thread_launch` instead of coding in-thread) + enabled service threads, record `<instance>/setup-interview.json`, run `node <workflow-kit>/workflow.mjs t3 init --instance <root>/.workflow/t3 --file <spec.json>`, verify `t3 status` exits 0 (`role_topology: "unified_hub"`), arm native `schedule_task` schedules for enabled services, and write a tailored workspace `AGENTS.md` that embeds the Hub's exact `threadId`, Hard Role Boundary, and mandatory `t3_thread_launch` dispatch override near the top.
2. **Existing Instance Safety**: If `.workflow/t3/t3-workflow.json` already exists, enter **Reconfiguration Mode** — show the current settings, interview only about what the user wants to add/change/enable, preserve existing ledger/tasks/owners, and never overwrite `t3-workflow.sqlite` or `decision-inbox.json`.
