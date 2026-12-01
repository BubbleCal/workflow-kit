# Standing Service Pattern: Release Train (Multi-Repo Propagation)

Optional standing service for multi-repo workspaces where an upstream merge only
delivers end-to-end value after downstream release, fork sync, and consumer
adoption (`upstream library → mirror/fork → downstream package → service`).

## Why a Single Canonical Release Train

Without a dedicated Release Train, every task owner sets independent polling
timers after its upstream PR merges, causing redundant prereleases, duplicate
upgrade PRs, and silent post-merge stalls.

Instead:
- **One standing Release Train thread** owns the propagation pipeline on a
  bounded native schedule (for example, twice daily at `09:00` and `21:00` local
  time) with a release-frequency budget (for example, `<= 1` prerelease per
  repository per day unless an urgent hotfix is explicitly authorized).
- **Task owners stay focused on their feature**: after an upstream PR merges,
  the owner sends one `[RELEASE_TRAIN_REGISTER]` message to the Release Train
  thread via `t3_thread_send(mode: "queue")`, keeps native `Auto-settle: Never`,
  and waits passively — without setting a per-owner beta-polling timer.

## Registration Protocol (`[RELEASE_TRAIN_REGISTER]`)

```text
[RELEASE_TRAIN_REGISTER]
event_key: <repo>#<pr>-<merge_sha_short>
task_id: <canonical task id>
owner_thread_id: <exact owner threadId>
upstream_repo: <owner/repo>
pr_url: <canonical PR URL>
merge_sha: <full merge commit SHA>
target_consumers: <comma-separated downstream repos/services>
urgency: normal | hotfix
notes: <1-line adoption requirement or compatibility caveat>
```

## Service Rules

1. **Deduplicate & batch**: persist registered commits in an instance-local
   ledger (`train.json`). Batch all unshipped commits for the same upstream repo
   into the next scheduled release window within the daily prerelease budget.
2. **Never hijack in-flight owner batches**: before cutting a release or opening
   a downstream bump PR, inspect existing tags, release workflows, and open
   updater PRs. Track and report an in-flight batch owned by another thread
   instead of creating a competing release or duplicate bump PR.
3. **Advance stage by stage**: reconcile actual remote evidence at each stage
   (`upstream tag/publish → fork sync → downstream updater PR/CI/merge →
   service upgrade`). A tag alone is not proof that all target language
   artifacts are published.
4. **Callback original owners (`[RELEASE_TRAIN_UPDATE]`)**: when a registered
   commit reaches a meaningful milestone (prerelease published, downstream
   upgrade PR opened/merged, or blocked on a genuine failure), send one
   deduplicated `[RELEASE_TRAIN_UPDATE]` via `t3_thread_send(mode: "queue")` to
   each affected `owner_thread_id` so the owner can verify adoption and report
   final `completion` to the Unified Hub (`DECISION_REPORT_INBOX.md`).
5. **Boundaries**: never settle the Release Train standing service thread, never
   bypass human approval boundaries on breaking/format/production changes, and
   escalate release blockers to the Unified Hub only after exhausting bounded
   infra retries.
