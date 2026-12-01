# Shared Compute, Build Cache & Golden Benchmark Fixtures

Standard execution and evaluation hygiene for workspaces that run builds or
performance measurements on cloud/managed VMs (`correctness_ci_performance_vm_v1`).

## 1. Single Shared `warm_dev_vm` per Region + Shared Compiler Cache

- **Reuse one canonical `warm_dev_vm` per cloud/region** for interactive builds,
  remote compilation, and debugging rather than spinning up duplicate per-task
  devboxes.
- **Auto-stop, never auto-delete**: tag the shared devbox with
  `role="warm_dev_vm"` and `preserve_on_cleanup=true`. Cloud hygiene services
  may **stop** an idle `warm_dev_vm` (e.g., idle > 2 hours) to save compute
  cost, but MUST place a deletion hold on it so its disk and warm checkout stay
  intact.
- **Shared remote compiler cache (`sccache` / equivalent)**: configure a
  region-local shared cache prefix on both `warm_dev_vm` and isolated benchmark
  VMs so cold builds reuse compiled artifacts safely across tasks.
- **Isolated ephemeral VMs for benchmarks**: performance measurements still run
  on dedicated, isolated VMs to prevent noisy-neighbor interference. Owners
  autonomously delete temporary benchmark VMs (plus attached volumes/security
  groups) after archiving verified results, preserving shared/frozen datasets
  and `warm_dev_vm`.

## 2. Golden Benchmark Fixture Registry

To avoid recurring toy-scale or non-representative benchmark rejections, every
performance-sensitive workspace SHOULD maintain a versioned fixture registry
(e.g., `workloads.json` with stable template IDs) covering its 2–4 core
production shapes:

1. **Production Storage & Topology Parity**: match real storage tiers (object
   store + metadata store + local NVMe cache vs local disk), separate client
   driver where applicable, and production cgroup memory limits.
2. **Production Scale & Modifiers**: size datasets to representative multi-segment
   scale (not micro-fixtures that fit entirely in L3/page cache) and include
   realistic query modifiers (filters, deletion masks, cold vs warm cache,
   concurrency).
3. **Comparable AB/BA & Relative Metrics**: run baseline and candidate on the
   same isolated hardware/commit-adjacent conditions; lead every report and
   `[INBOX_HANDOFF]` with **relative `%` or `×`** wall-clock end-to-end latency,
   peak RSS, and QPS alongside absolute numbers. Never present raw CPU time as
   end-to-end latency.
4. **Universal Fast-Path Guard**: verify that claimed fast paths still trigger
   under realistic production modifiers (filters, deletes, wide projections,
   multi-segment tails, hybrid queries) and document any fallback boundary.
