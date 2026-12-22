# Choosing a better solution

Treat the first correct solution as a candidate. Before delivery, actively look
for a materially better one. Optimize for the person using the result.
A reviewer must be able to see what improved and what the choice costs.

## Short instruction for project entry points

<!-- quality-defaults:start -->
Before committing to an open-ended solution, proactively propose a stronger
alternative, even if the user supplied a workable approach. Challenge one
expensive assumption. Name the operation, state, user step or risk you can
eliminate. Predict where the alternative wins and where it loses. Respect
explicit scope and keep narrow fixes small. For consequential work, get an
independent idea from the neutral problem before showing the owner plan.
Compare both on the same real case and on a second case held back from the
proposal. Adopt the winner, refine it and verify again. Explain the decisive
evidence and remaining cost. Follow local quality checks and approval rules.
<!-- quality-defaults:end -->

## When to challenge a decision

<!-- decision-check:start -->
Exercise independent judgment even after the user has chosen an option.
If an important premise looks wrong, check it and say so plainly. For a
likely misclick, material conflict with the user's goal or overlooked serious
consequence, pause only the affected action and its dependents. State the
choice, evidence, concrete impact and safer alternative. Ask one focused
question through the permitted channel. Continue unrelated work. Respect
an informed answer while facts and scope stay unchanged. Never silently
substitute your preference or repeat a routine approval request.
<!-- decision-check:end -->

Apply this to the dispatcher, Hub, original owner, direct conversations and
reviewers. At intake and immediately before an effect, compare the actual
target, version, amount, units, audience, timing, reversibility and downstream
effects with the user's objective and constraints. Verify what you can first.
A short reply, an unpopular choice or disagreement with the recommended option
is not by itself evidence of a mistake.

- **Clear and informed**. Proceed within existing authority. A low-impact
  disagreement merits at most a brief caveat alongside the result.
- **Material doubt**. Speak up before forwarding, acknowledging, closing,
  spending, publishing, destructive changes or another consequential effect.
  Identify the specific mismatch or credible unaddressed downside. Distinguish
  facts from inference and state uncertainty. Explain what waiting costs if
  relevant. Offer a safer path and one narrow choice. Keep the action parked
  until a fresh explicit answer addresses the risk. Silence, marking read,
  replay, asking a question and a timeout never count as agreement.
- **Changed or invalid authority**. Respect the existing hold, expiry,
  evidence and approval rules. An acknowledgment cannot repair a stale
  version, authorize a different target or override a hard safety requirement.
  Present the current terms through the normal route when needed.

Example: the user asked for a one-time recovery and selected an irreversible
capacity increase. Explain that the selection keeps charging every month,
give the verified amount and the cost of delaying recovery, then ask whether
the user intended the recurring increase. If the recurring cost was already
clearly discussed and accepted, proceed without asking again.

Use the existing decision channel. A side chat may state an objection
directly. A project owner uses the Hub when required. Keep the original
instructions and evidence, and record the concern against the specific
decision and revision. If independent items are safe, continue them.
If an effect might already have happened, reconcile it before any retry.
Do not represent uncertainty as an unexecuted action. After an informed
choice recheck the premises at execution and reopen only for a material
change. The [Web return path](DECISION_REPORT_INBOX.md#return-a-choice-for-reconsideration)
does not create a second approval gate for ordinary work.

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
3. For high_value and product work obtain **one independent proposal before
   the owner commits to a design**. Give a permitted independent Worker or
   the domain Critic only the generated challenger object. No shared draft,
   owner preference, proposed diff, solution path or held-back example.
   The owner records the returned proposal and its source. The independent
   participant does not write to the instance. Do not repurpose a reserved
   Gate reviewer for proposal generation. If helpers are unavailable or
   prohibited, test a concrete independently developed reference design and
   state the limitation. Never call self-critique independent review.
4. Set a small exploration budget in the original plan. One mechanism,
   one deciding check and one held-back case usually suffice. Prefer a
   counterexample or a sketch over a second implementation. When the proposal
   and baseline are equivalent, ask what could be removed or borrow a
   different mechanism from a comparable system. Never invent a straw man.
   If the original is still strongest, keep it and say what could overturn it.

## Review without anchoring

The pre-design proposal above is separate from the formal review verdict.
Run formal Gate 1 where configured only after design evidence is ready.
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

## Make the alternative compete

Do this before accepting the first feasible direction. A user request for a
specific implementation remains binding. If an alternative exceeds scope,
present the opportunity and its evidence without silently expanding the task.
An owner should bring Yang a better choice without waiting to be asked.

| Domain | Candidate to beat | Move worth trying | Concrete disqualifier |
| --- | --- | --- | --- |
| UI | Add another dashboard filter | Show the next authorized intervention next to the blocker, without navigation | A paused task looks actionable, or a long name hides the reason |
| Code | Retry a timed-out mutation | Eliminate a second send right with a durable transition | A crash after the first effect can still create a duplicate |
| Performance | Tune request concurrency | Remove a read or pass using information already in memory | The tail regresses under production concurrency at the same recall |
| Research | Repeat the strongest consensus | Explain the evidence under a contrary hypothesis or the no-action case | Independent primary evidence rules the alternative out |

For example, a mobile queue may be asynchronous while two large submitted
cards still push the next task off screen. Try compact, expandable receipt
rows. Compare time to next action and a held-back case with an uncertain
delivery. Preserve visible recovery controls if collapsing that case hides
risk. The useful innovation is removing work from the user's path.

Report the result as a short decision. State the new idea, the decisive
observation and what was adopted or rejected. A proposal can improve the
original by exposing a failure even if the alternative loses. Do not require
novelty, a numerical win or an extra approval.

## Installed workflow

For instances with `features.quality_challenge.enabled`, the owner uses the
following commands from the kit. Hub and Discovery include the absolute kit
and instance paths, original scope, tier, success test and canonical task ID
in each dispatch, including direct requests and follow-ups. The owner runs
start after binding and before designing. Use the same task ID and original
owner thread ID on every step. When registering a native task include
`quality_tier`. Keep one canonical owner. Do not change role permissions.

```sh
qcheck() { node workflow.mjs t3 quality-check --instance "$instance" "$@"; }
qcheck --stage start --file intake.json
qcheck --stage challenge --file independent.json
qcheck --stage design --file plan.json
qcheck --stage delivery --file report.json --revision "$artifact"
qcheck --stage acceptance --file handoff-fields.json
node workflow.mjs t3 quality-summary --instance "$instance"
```

- **Start** uses `task_id`, `owner_thread_id`, `tier`, `domain`, `problem` and
  `floor`. Add `target` and `priorities` for non-routine work and `failure_case`
  for high_value or product. Share **only** the returned `challenger` object
  after checking for sensitive text or hints in the question itself.
- **Routine** ends here with the normal focused verification. **Standard**
  compares mechanisms inline. Include `quality_result` in the final handoff
  with the alternative, decisive observation and tradeoff. No additional
  files or helpers for either tier. Use `--file -` for JSON on stdin.
- **Challenge** for high_value and product uses the IDs, `brief_id`,
  `source_kind` (worker, critic or reference), `source_ref` and the answer's
  `assumption`, `mechanism`, `prediction`, `cost`, `test` and `loses_if`.
  References require `limitation`. Select the held-back case independently.
  Freeze the proposal before revealing the plan. Keep reference evidence
  available for inspection. Do not fabricate a challenger or measurements.
- **Design** extends intake with the three options, choice, why, tradeoff and
  domain fields below, plus `comparison_method` and `held_back_case`. Declare
  the baseline, common inputs and what would switch the choice. A changed
  design must pass this stage again. Respect pre-coding and benchmark gates.
- **Delivery** extends design with the evidence below. Use the exact recorded
  mechanism in `independent_alternative`. Add `trial` with `owner_result`,
  `challenger_result`, `held_back_result`, `decision` (adopt, retain or combine),
  `effect` (changed, failure_found or confirmed), `decision_reason` and
  `evidence_ref`. Combining requires `combination_result` versus both parents.
  Use measured results or clearly labeled qualitative evidence. If a safe
  comparison is impossible, report the gap through the existing decision or
  blocker route. Never authorize production experiments via these checks.
- **Acceptance** checks the IDs and `quality_revision` or `head_sha` (equal if
  both present). Include the revision in completion and review_ready handoffs.
  Run delivery again for the final verified head when the staged tree becomes
  a commit. A report may use its immutable artifact digest. The reviewer or
  domain lead checks the actual revision, sources, independence and substance.
  In off mode the owner performs that verification. The normal handoff CLI
  and native complete report check this evidence automatically. Use standalone
  acceptance for direct work or domain paths without engineering preflight.
  A structural pass alone grants no authority.
- **Feedback** is optional after a known user outcome. Use the same IDs,
  revision, `source_ref`, boolean `first_pass`, integer `rework_rounds` and
  optional `extra_minutes`, `extra_tokens` in `--stage feedback`. Record one
  observation per assignment. Summaries count assignments by tier and domain,
  separating proposal outcomes from user outcomes. Unknown costs have zero
  samples. No new scheduled collection or publication.

Records in `<instance>/quality-evidence/` are private and scoped to the project,
owner and task. Identical repeats are safe. Start and challenge are immutable.
Keep live identity distinct from a new task. A pre-cutover task with no record
may use its verified native creation time. Never backdate a record or fill it
from a completed review. Decisions, emergency blockers and routine exempt
service chores keep their normal channels. Unresolved final handoffs must
supply the instance path. Existing verification, CI and approval rules remain.

## Standalone checks and base report example

Without an instance, `quality-check --stage brief|design|delivery` still checks
a file read-only. Use this for drafting and legacy work. It does not register
a task or create a delivery receipt. The following synthetic UI example
shows the base report. For recorded work extend it with the fields above.
See [the runnable comparison](docs/quality-example.mjs) for the complete flow.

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
