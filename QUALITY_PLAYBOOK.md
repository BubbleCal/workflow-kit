# Choosing a better solution

Treat the first correct solution as a candidate. Before delivery, actively look
for a materially better one. Optimize for the person using the result.
A reviewer must be able to see what improved and what the choice costs.

## Short instruction for project entry points

<!-- quality-defaults:start -->
Treat the first correct result as a candidate. Keep narrow fixes lightweight.
For open-ended work set a concrete success test, hard constraints and one or
two priorities. Compare a minimal change, a first-principles design and an
ambitious alternative under the same constraints. Choose one and explain the
tradeoff. Seek an independent alternative for high-impact or product work.
Review correctness and excellence separately. Use the result, refine the
weakest part, recheck it and explain when further work stops paying off.
Apply the installed project's quality playbook, review mode and permissions.
<!-- quality-defaults:end -->

## Dispatch

The Hub, Discovery or other dispatcher passes the original ask and constraints
verbatim where safe. Include the relevant local playbook, the tier and a
one-sentence success test in the owner prompt. The owner can correct the tier
after discovery. Reuse the existing owner. For a direct task the owner does
this at intake. Status lookups, recurring checks and mechanical relays stay
lightweight. Do not manufacture a redesign for a prescribed change.

Separate the **floor** (correctness, safety, compatibility, human boundaries)
from the **target** (a result an expert would prefer to the strongest reasonable
baseline). Pick one or two priorities, what may cost more, and what must never
regress. Use real context and the best existing project example. Targets guide
exploration. Only user requirements or established contracts create hard floors.

| Tier | When | Work inside the existing review cycle |
| --- | --- | --- |
| routine | Narrow repair or prescribed operation with little design freedom | Check the smallest correct change and one realistic failure or regression. A sentence in the current work record suffices. |
| standard | Meaningful implementation or analysis choices | Compare three mechanisms briefly in the plan. Refine the weakest point once. Inline evidence suffices. |
| high_value | Large impact, difficult tradeoff or expensive reversal | Require independent challenge, inexpensive discriminating evidence and the checked brief below. |
| product | Product workflows, substantial UI or architecture design | As for high_value, plus a concrete reference and competing sketches, user paths or structural designs. |

Risk and design freedom are separate. A tiny change to financial logic can
still require the strictest correctness gate. Existing review modes, models,
approval rules, holds, testing locations and execution limits always apply.
For a task already underway, apply the next relevant step without reopening
closed gates, changing pending cards or repeating valid experiments.

## Choose before building

1. Generate a minimal improvement that retains the existing design, a solution
   derived from the underlying need with the implementation removed, and an
   ambitious direction that questions one expensive assumption. Use the same
   inputs, floor and priorities for all three. A color swap or tuning three
   constants in one algorithm counts as one idea.
2. Compare the cheapest evidence that could change the choice. Start with a
   trace, sketch, counterexample or cost model. Respect Stage 0 and Gate 1
   limits on coding and benchmarks. Discard infeasible paths with a reason.
   Pick one direction, say why each other one loses, and name the cost accepted.
   Combine mechanisms only when the result beats each on the same criteria.
3. For high_value and product work obtain an independent alternative. When
   permitted and worth the cost, give a separate allowed Worker the neutral
   brief in parallel, with no preferred solution or shared drafts. A fresh
   Gate 1 reviewer's independent design can serve this purpose. Keep one
   accountable owner. Never create a duplicate task or use a reserved reviewer
   as a helper. When independent help is unavailable, compare a concrete
   external or prior independent design and disclose the limitation.

## Review without anchoring

Start the first applicable reviewer or Critic with only the original need,
constraints, success test and priorities. Give a neutral path for the second
step. The reviewer records their own solution and failure test **before**
opening the owner's plan, diff or benchmark. Keep this in one review call.
For rechecks verify the disputed point and the final artifact. In gate2_only
mode use the first available review. In off mode the owner performs the
comparison and self-check, without inventing a formal approval.

Return both findings alongside the existing verdict.

- **Correctness** assesses contract, supported failures and evidence as usual.
- **Excellence** names the weakest part and the best feasible alternative,
  expected outcome, cost and cheapest distinguishing check. Look for a
  removable step, state, abstraction or assumption. If none wins, explain why.

The owner tests or answers a material challenge. Missing required evidence
must be supplied. A preference, stretch goal or speculative speedup alone
cannot veto delivery. Never weaken correctness, demand cosmetic churn or
turn a negative experiment into a positive claim.

## Experience the result

Walk the user's actual path on the candidate. Critique the first pass and
improve the weakest point, then repeat the relevant check. If keeping the
first version, record what was tried or ruled out and why. Stop when the
floor holds and the next plausible gain no longer justifies its cost or risk.
Report an unmet floor through the existing blocker path. Include the winning
reason, material compromise and remaining limitation in normal delivery.

- **UI**. Study a strong reference and name the behavior worth borrowing.
  Compare distinct interaction models. Render and personally inspect the
  target viewport sizes with representative long, empty and failure states.
  Perform the key action and verify the result. For responsive work include
  mobile and desktop, touch and keyboard where applicable. Record captures,
  browser, viewport and limitations. A simulation cannot establish device access.
- **Code**. Reread the whole diff. Try deleting an abstraction or state,
  making an invalid state unrepresentable, and checking sibling callers.
  Demonstrate the behavior with a realistic counterexample.
- **Performance**. Estimate a physical or algorithmic lower bound. Identify
  avoidable work. Compare the strongest reasonable control and shipped
  baseline on the same workload, resources and correctness target. Explain
  the remaining gap and tail or memory cost. Preserve local benchmark rules.
- **General and research**. Compare the strongest contrary explanation or
  no-action option. Seek disconfirming primary evidence. Show what would
  change the recommendation, uncertainty and the cost of being wrong.
  Keep the domain's Critic, approval and execution boundaries intact.

## Working evidence

Use the existing private task report. High_value and product owners run the
following from the kit with one small JSON brief. Standard work may reuse
the checker. Run design before Gate 1 or choosing a direction, and delivery
before Step 2A or equivalent acceptance. Bind delivery to the actual staged
tree, report revision or artifact digest supplied independently by the
reviewer. Recheck changed artifacts. Step 2B retains exact-head verification.
A clean structural check grants no approval and cannot establish truth.

```sh
node workflow.mjs t3 quality-check --stage brief --file "$report"
node workflow.mjs t3 quality-check --stage design --file "$report"
node workflow.mjs t3 quality-check --stage delivery --file "$report" --revision "$artifact"
```

Only share the neutral `brief` projection first. Check it for hints and private
data. The command reads one local file and reports missing fields. Keep each
value short. Evidence can point to existing results. Reviewers open and check
the references. Use the primary domain for the checker and apply all relevant
checks above. Example with synthetic UI observations follows.

```json
{
  "tier": "product", "domain": "ui",
  "problem": "Find the one stalled task that needs intervention on a phone.",
  "floor": "Preserve explicit holds, evidence and all approval boundaries.",
  "target": "Identify the next safe action from the first screen.",
  "priorities": ["time to identify the blocker", "confidence in the action"],
  "reference": "The existing incident queue puts reason and next action together.",
  "options": {
    "conservative": "Add a reason column to the project list.",
    "first_principles": "Group by who can unblock the task and show the next action inline.",
    "ambitious": "Prepare a single reviewed batch of eligible interventions."
  },
  "choice": "first_principles",
  "why": "A column scrolls off screen. Batch review costs more for a single task.",
  "tradeoff": "Project grouping moves behind a filter.",
  "independent_alternative": "Reviewer proposed an exception-only inbox. It hid legitimate external waits.",
  "revision": "demo-v2",
  "weakness": "A long title pushed the reason below the fold.",
  "refinement": "Moved the reason before the title and verified it stays visible.",
  "evidence": "The held row stayed inert and the eligible row showed its next step.",
  "render": "Inspected 390x844 and 1440x900 captures in WebKit.",
  "interaction": "Expanded the blocker and returned without losing the filter.",
  "stress_case": "Long titles, zero eligible tasks and failed sync.",
  "stop": "Further compression would hide evidence needed to act."
}
```

For code replace the UI checks with `simplification`. For performance supply
`baseline` and `lower_bound` at design, then `comparison` and `remaining_gap`.
For general work supply `counterevidence`. Product work keeps `reference`.
A routine check, if used, needs tier, domain, problem and floor, then revision
and evidence at delivery. Keep private notes out of customer copy and public PRs.

## Examples to reuse and challenge

- A dashboard that lists every waiting task still makes the reader reconstruct
  ownership. Place the reason, next actor and safe action together. Test a hold
  beside a genuinely stalled item. If the job is comparison, retain a table.
- A retry can hide an inconsistent state. Prefer a single transition that
  prevents duplicate effects when callers race. A narrow guard can win when
  ownership cannot change and compatibility is the binding constraint.
- Fewer storage requests may still slow the tail. Compare wall time at the
  real concurrency before choosing coalescing. Include read amplification.
- A persuasive research memo can hide its weakest assumption. Show the
  strongest contrary evidence next to the decision it would reverse.

During existing retrospectives, keep a local example when feedback changes a
future choice. Record the scenario, rejected approach, better result, evidence
and limits. Promote only reusable, de-identified lessons through normal kit
review. Keep user data, source paths and project-specific taste in the instance.

Use existing work records to compare like tiers and domains before and after
adoption. Report the number with observed first-pass acceptance, the denominator
with known outcomes, user-requested rework rounds and extra elapsed time or
tokens where available. Separate new scope from rework. Silence and missing
telemetry are unknown. If effort rises without better outcomes, simplify the
least useful step. No new scans, agents, schedules or user acknowledgements.
