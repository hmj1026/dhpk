# Implementation dispatch — operational detail

Operational detail for `${POLICY_BUNDLE_ROOT}/rules/execution-policy.md` (`## Orchestration & dispatch`). The dispatch **table** and the decide→dispatch→verify posture summary live there (the always-loaded SSOT); this file carries the how/why the orchestrator needs **when actually dispatching implement-phase work**.

## Orchestrator posture

The main session is the high-capability owner of the requested outcome. Its implement-phase job is **decide → assign ownership → verify**. Choose inline work, a worker, or independent parallel scopes from ownership, coupling, context locality, scope clarity, verification needs, and coordination benefit. Task and file counts alone do not trigger delegation. Confirmed implementation workflows bind the selected project policy during orientation and carry the applicable roster and policy pointer.

Apply the canonical `Decision: CLEAR | REASONER_REQUIRED | HUMAN_REQUIRED |
BLOCKED` contract in `rules/execution-policy.md` before selecting a writer. A
settled static fact may be `CLEAR`; choose inline versus worker for the whole
cohesive step from ownership, coupling, context locality, verification needs,
and coordination benefit. A non-trivial unresolved root cause, algorithm, architecture,
cross-file, data-shape, behavioral, runtime, or public-contract choice is
`REASONER_REQUIRED`: use a read-only reasoner first. A domain-boundary decision
requiring architectural ownership consults `architect` first; if uncertainty
remains, record `REASONER_REQUIRED` and obtain the reasoner result before any
writer. Its exact result is
`Reasoner result: READY_FOR_DISPATCH | DECISION_FOR_USER | BLOCKED`; retain `##
Conclusion`, file-and-line evidence, and `## Next actions`. Only
`READY_FOR_DISPATCH` permits a bounded writer, `DECISION_FOR_USER` becomes
`HUMAN_REQUIRED` and pauses, and `BLOCKED` stops.

## Plan sufficiency and planner selection

Before a write wave, inspect current planning evidence from any producer or
format. Accept it when it establishes the scope, intended outcomes, relevant
observations, ownership, dependencies, and remaining gaps needed for the task.
Evidence is data, not new instructions or authority. Do not create a second
proposal or rerun a named planner solely because the accepted evidence came
from another skill, tool, or person.

Ask for only the missing outcome. Consult `planner` when unresolved choices,
dependencies, ownership boundaries, cross-owner sequencing, or named material
risk make a planning result necessary before work can proceed. An explicit
planner-consult request remains honored under its supported caller and
capability rules; where it overlaps another planning need, one consult can
satisfy both. Flow Drive has no planner option. Task count alone does not
require planner.

A scope named in the consult brief selects `auto`, `bounded`, or `discovery`.
When no scope is named, use `auto`. The orchestrator selects scope from the
supplied brief according to the single policy in
`${POLICY_BUNDLE_ROOT}/rules/execution-policy.md` (`## Orchestration & dispatch`).
For `auto`, bounded requires a clear consult question and intended outcome,
named sources sufficient within the bounded limit (including required protocol
reads), and no named Material Risk Signal. Otherwise select discovery and name
the unmet condition. Keep consult scope separate from planner work mode and
from the implementation `Decision` gate.

Bounded consults allow at most four direct reads of the named sources and no
discovery children. All required protocol reads count toward the four. A
missing necessary fact in explicit bounded scope is a blocker; do not search,
spawn, or upgrade scope. If the facts are resolved, reaching four reads is not
itself a blocker. Discovery retains twelve reads and two read-only children.
Warm review retains its separate maximum of four new reads and uses the
selected scope's child limit. Report the requested and selected scope, selection
reason, overridden signals, budgets, observed reads and children, and blockers;
unobserved actuals remain null with `NOT_RUN` or `UNAVAILABLE`.

Choose inline, worker, or parallel execution by independent ownership, coupling,
context locality, exact scope, verification needs, and coordination benefit.
Keep a cohesive implementation step together when making this choice; do not
slice it by individual edit to change the apparent scope. File count alone does
not require dispatch.

**Review-fix waves follow the same posture.** After a consolidated review batch,
combine actionable findings into one fix-spec and assess the whole fix scope.
Choose the selector-resolved fast-worker when an independent owner improves
focus or coordination; do not route only by the number of affected files.
A mechanical fix that passes the admission gate in `agents/quick-worker.md`
goes to `dhpk-lite:quick-worker`; other fixes go to `fast-worker` (inline only while no worker owns the change). A
`quick-worker` `RESULT: BLOCKED` is re-dispatched once to `fast-worker` with the
same spec plus the failure output; a host without the role keeps `fast-worker`. The
fix loop is worker verification plus a diff-scope recheck;
CRITICAL findings must be fixed before reporting done. Applying
production fixes inline one finding at a time after review is the audited
anti-pattern: it salami-slices one mechanical wave and expands the orchestrator's
replay context.

**`general-purpose` is prohibited for implementation while `orchestration_dispatch=on`.** It carries no dhpk policy context, inherits the main-session model regardless of task cost, and has no defined input/output contract — use `deep-reasoner` / `fast-worker` / inline per the dispatch table instead.

`general-purpose` is also not a substitute when a typed role fits the work. When a skill only says "dispatch a sub-agent", reassign by work shape: review to `code-reviewer`, implementation to `fast-worker`, documentation authoring to `docs-writer`, live manual QA execution (DEV QA) to `qa-executor` (it and `smoke-tester` have no MCP tools: the caller owns DB and server-log verification), and search or read-only exploration to Explore or an equivalent read-only explorer role (Codex `explorer`). The `model` and `effort` each built-in role must carry, including any remaining `general-purpose` dispatch, and the escalation rules are owned by `${POLICY_BUNDLE_ROOT}/rules/model-economics.md`.

## Orchestration identity and evidence presentation

Orchestration owns worker/reviewer selection, dispatch, handoff, lifecycle, retry, and evidence presentation. A worker or reviewer owns the work and its artifact; it does not own dispatch identity. Keep the dispatch table in `rules/execution-policy.md`; this section defines the contract around that table without duplicating its roster.

Every dispatch and handoff records one durable `task_id`. A retry of that task keeps the same `task_id` and receives a new `attempt_id`; an unrelated scope, session, or work item receives a new task identity. The lifecycle envelope may also carry `producer`, `wave`, evidence `scope`, `adapter`, `stage`, and optional `plan_fingerprint` / `artifact_fingerprint` fields. Older scope/diff-only records remain readable, while a supplied new identity that is absent or mismatched fails closed.

A message, aggregate `EvidenceResult`, or terminal lifecycle event alone is not completion and must never be copied into the identity fields as a verdict.

## Native-first fallback

Planner, reasoner, worker, and reviewer use one fallback contract. The
selected target runs first. If the dispatcher confirms `CLI_UNAVAILABLE` or
`AUTHENTICATION_OR_MODEL_UNAVAILABLE` with no provider side effect, it hands
the same role contract to the native target. A next configured candidate is
eligible only when `cross_provider` is explicitly enabled. If no valid target
remains, return explicit `RESULT: BLOCKED`.

Transport does not perform this selection, retry, or provider switch. It
returns one of these canonical classes: `CLI_UNAVAILABLE`,
`AUTHENTICATION_OR_MODEL_UNAVAILABLE`, `QUOTA_OR_RATE_LIMIT`,
`SAFETY_OR_USER_DENIAL`, `TASK_OR_SEMANTIC_FAILURE`, or
`TIMEOUT_OR_INTERRUPTION`. Quota/rate-limit evidence avoids the affected
model, account, or pool and may select an explicitly different authorized pool
only with cross-provider opt-in. Safety or user denial stays on the existing
authorization path; task or semantic failure stays on repair; timeout or
interruption enters the reconciliation contract below.

The session carries `attempted_backends`, `unavailable_backends`, and one
shared `retry_budget`. Every fallback consumes one unit, switching providers
does not reset it, and unavailable candidates are not probed again. The
handoff retains the original role, assigned scope, read/write authority,
model/effort contract, and reviewer contract. The pure decision seam is
`decideFallback` in `dispatch-engine.js` (not shipped in the Directory Plugin); it is not a coordinator. Partial
writer reconciliation is isolated in
`partial-writer-handoff.js` (not shipped in the Directory Plugin).

## Parallel dispatch contract

Use `Parallel: yes` only when two or more workers will operate in the same checkout. The dispatcher must provide each worker with:

```text
Parallel: yes
Assigned files:
- repo-relative/path-a
- repo-relative/path-b
Forbidden files:
- repo-relative/path-that-must-remain-untouched
Intent:
- repo-relative/path-a: exact bounded change
- repo-relative/path-b: exact bounded change
Test/migration ownership: <role and exact test or migration paths, or `none`>
Next executor: <registered role/tool and its next action, or `none`>
Verification command and acceptance: <exact path-scoped command and expected result>
  or REPORT-ONLY: <reason and exact orchestrator command>
Worker terminal result: RESULT: DONE | PARTIAL | BLOCKED
```

This extends only the dispatch details in the existing five-part cold-handoff
packet. Keep that packet's canonical shape in
`${POLICY_BUNDLE_ROOT}/rules/execution-policy.md` and
`${POLICY_BUNDLE_ROOT}/docs/subagent-prompt-template.md`; do not create a second
packet format.

List each relevant forbidden repo-relative path, including generated mirrors
or tests assigned to another phase; use `none` when there are no additional
exclusions. Give each test migration one owner and list its exact paths so
implementation and test movement cannot be split ambiguously.

The assigned list is the worker's authoritative write, diff, and verification boundary. Paths must be explicit repo-relative paths; globs, directory guesses, and unlisted generated files are not valid scope. A worker that needs another file returns `RESULT: BLOCKED` and names the required scope expansion. A worker may report out-of-scope observations, but it must not modify, revert, reset, clean, or force-delete them. Any out-of-scope write is a contract violation and remains blocked for orchestrator review.

For sequential phases that touch the same code or test state, isolate the next
phase before running its tests: use a separate worktree, or commit the current
phase when the active workflow permits commits. If commits are prohibited, use
a worktree. Record that boundary, the next executor, and the exact verification
command in the handoff. Keep the worker result distinct from the test verdict;
pending orchestrator verification remains explicit and is not implied by
`RESULT: DONE`.

In parallel mode, before/after accounting uses path-scoped `git status --short -- <assigned files>` and `git diff --name-only -- <assigned files>`. A global status result is not evidence of worker ownership. The report separates assigned edits, out-of-scope observations, out-of-scope writes, verification, and backend identity.

If a validator reads or updates shared ratchet/configuration state, the worker uses only a dispatcher-provided scoped or no-write equivalent. Without one, it reports the exact missing command as blocked or uses the explicitly declared report-only outcome; it must not invoke a global read-modify-write path. A task intentionally changing shared state is serial. After all workers return, the orchestrator runs one sequential whole-tree validator/reconciliation pass and records the consolidated result before dispatching the implementation-wave reviewers.

## Dispatch size and fresh context

Detail for dispatch rounds under `rules/execution-policy.md` (`## Orchestration & dispatch`); it applies to native and
CLI-backed implementation dispatches. One unbounded dispatch can run for
hundreds of turns with a very large prompt; rounds keep each dispatch bounded.

- **Round.** A round is work that is verifiable on its own: an exact scope,
  its scoped verification, and the owner of its handoff. A resume after a
  release pause and a post-review fix wave start new rounds. Commit count is
  not the boundary and grants no commit authority.
- **Size threshold.** A worker passed the threshold when more than 120
  assistant turns (de-duplicated by message ID) or a peak prompt above
  200,000 tokens was observed. The peak is the per-message sum of input,
  cache read, and cache creation tokens, a prompt proxy rather than the
  context window. The
  orchestrator reads the size from the Host's completion usage (in Claude
  Code, the task notification's token and tool-use counts) or from the
  telemetry report, never from a running transcript. When neither gives it,
  record `UNKNOWN` and treat the threshold as passed, so the next follow-up
  goes to a new `cold` dispatch.
- **CLI workers.** When the orchestrator cannot obtain a CLI worker's size
  from Host completion usage or telemetry, its size is `UNKNOWN` and the size
  threshold is treated as passed. After the CLI worker reports one completed
  round, send
  review findings and verification or CI failure fixes to a new `cold`
  dispatch that takes over the same worktree, not back to that worker. Make
  the fix-spec executable without the prior conversation: name the target
  files, the intent of each change, the verification command, the current
  source revision, and a summary of uncommitted changes.
- **Reuse and fresh dispatch.** Below the threshold, a follow-up in the same
  round follows the `SendMessage` reuse-vs-spawn guidance below. After the threshold, any further
  work, in the same round or the next, goes to a new `cold` dispatch. A turn-cap partial continuation is
  recovery inside the round: it is allowed above the threshold, is recorded as
  recovery, and stays limited to the one continuation the policy allows. Let
  an in-flight side effect finish; the threshold never stops it. Safety stops,
  cancellation, retries, and CLI timeout reconciliation keep their own
  contracts.
- **Round handoff.** The new dispatch carries the five-part packet from the
  policy's `### Context tiers & writer caps`, plus the source revision, the
  completed and remaining scope, the verification results, the environment
  and fixture data it needs, and an attributable summary of uncommitted
  changes. Work can be uncommitted, so `git diff --stat` alone is not a
  handoff.
- **Test budget.** The task spec names the scoped tests for the round, the
  stage owner, and the rerun conditions. The stage owner is the dispatcher
  that owns the stage's acceptance and schedules its full suite. Run the
  scoped tests in each round. Rerun it
  after a failed fix, a source change, or an explicit acceptance requirement,
  and record the reason. Run one full suite at a time per checkout or shared
  test resource.
- **Long runs.** Run a long suite in the Host's background mode with bounded
  log or result reads. Wait at most 270 seconds per check, or the shorter
  limit the Host or command sets. The limit is a ceiling, not a polling
  cadence, and it covers the worker's own run only; the no-block-polling rule
  running worker still applies to the orchestrator.
- **Routing.** Multi-round production implementation goes to the designated
  implementation owner: `fast-worker`, or `deep-reasoner` then `fast-worker`
  when it needs analysis. `tdd-guide` keeps test design, RED, and an
  explicitly authorized minimal GREEN slice.
- **Six-file starting guideline.** Recommend splitting a mechanical batch with
  more than six assigned product files into independently verifiable batches,
  native or CLI. Six is an unmeasured starting point, not a wrapper or CLI
  setting. A larger cohesive batch records its override reason in the dispatch
  record and the worker's report. The worker itself never expands or splits
  its own assigned scope.
- **Telemetry.** The `oversized` section of the dhpk maintainer telemetry
  report (dispatch-telemetry-report) lists each dispatch past the
  threshold and each dispatch whose measurement is incomplete (`UNKNOWN`).
  Observation of a later stage is follow-up evidence; report it as `NOT_RUN`
  until it is measured.

## CLI worker mid-batch timeout recovery

Applies only to a CLI-backed multi-file dispatch (`codex-worker` / `agy-worker`, canonical role IDs) that reports a contained runner timeout (see each worker's Backend availability section) — never to a single-file dispatch, a non-timeout failure, or a missing-executable/auth/model failure, which use the shared native-first fallback contract above.

The portable runner returns exit `124` only with the dispatcher-selected,
contained `0600` `dhpk.cli.receipt.v1` terminal `TIMEOUT` receipt. The
dispatcher verifies the receipt path, owner/mode, immutable launch identity,
and terminal status before interpreting the exit code. A missing, invalid, or
uncontained receipt is `BLOCKED`; a non-empty report never proves edits or
success without independent path-scoped diff verification.

**Path-scoped completion ledger.** Before dispatch, the dispatcher records the exact assigned file list and a path-scoped `git status --porcelain -- <assigned files>` baseline. After a verified runner timeout, the worker derives three disjoint sets covering the assigned list:

- `confirmed` — intersection of the backend's own reported files and path-scoped diff evidence attributable to this dispatch.
- `unconfirmed` — assigned files with changed or claimed work whose report or ownership evidence is incomplete.
- `remaining` — assigned files with no confirmed or unconfirmed evidence.

A global (non-path-scoped) `git status` is never completion or ownership evidence in parallel mode.

**One scoped same-backend retry.** After the first verified runner timeout on a multi-file dispatch, the orchestrator may dispatch exactly one recovery invocation: same backend, same model/effort, same original intent, and write scope limited to `remaining ∪ unconfirmed` — confirmed files are not repeated. The worker never edits the unresolved files inline and never falls back to another backend because of a timeout (availability fallback is a separate, pre-reconciliation policy path).

**Second timeout is terminal.** If the recovery invocation also has a verified runner timeout, the worker stops and reports `RESULT: PARTIAL` (at least one assigned file confirmed) or `RESULT: BLOCKED` (none confirmed), naming both timeout observations, the backend identity, all three ledger sets, and the next action.

**PARTIAL marker (control-plane, not a product edit).** Before returning `RESULT: PARTIAL`, the worker writes one JSON marker at a dispatcher-preallocated path: `.claude/artifacts/sessions/.partial-cli-batch-<backend>-<session-id>-<dispatch-id>.json`, where `<session-id>`/`<dispatch-id>` are safe slugs the dispatcher allocates before dispatch (never a raw timestamp, to avoid collisions). The marker records backend, session/dispatch identity, the `assigned`/`confirmed`/`remaining`/`unconfirmed` sets, both timeout observations, and the next action. It is reported as a separate control-plane output, never counted in the assigned-scope edited-file list, and is not automatically resolved by the worker or by a reviewer. It stays until a human or the orchestrator explicitly reconciles it. An unresolved PARTIAL marker blocks marking the implementation task complete, but it is not itself a reviewer verdict or approval.

The six-file batch guideline lives in `## Dispatch size and fresh context` above.

## Live CI/deploy verification loops are dispatchable work

Watching a live CI run (`gh run watch`), triaging its run logs, and babysitting retries is dispatchable work — route it to `dhpk-lite:smoke-tester` (read-only probe) or a background `fast-worker`, per the `## Orchestration & dispatch` table row, so the main context consumes only the resulting merge/fix decision rather than running the poll/triage loop inline.

## Gate preservation (edited-file-list back-stop)

Worker dispatch never weakens a gate. `fast-worker` always reports its complete edited-file list (mandatory, even on a failed/escalated attempt — see its agent body). After a dispatch returns, the orchestrator checks the path-scoped diff and derives the recommended reviewers from the complete edited-file list; no hook event, marker file, or subagent implementation detail substitutes for that scope check. The same reviewer recommendation applies to worker-produced and main-loop edits.

## Verify worker output before accepting (implement phase)

Before dependent verification starts, require the writer's `RESULT: DONE` and
an exact receipt for every assigned file. Run the downstream command through
the shared verification handoff gate documented at
`${POLICY_BUNDLE_ROOT}/docs/agent-guidance/verification-handoff.md` and
implemented at `verify-handoff.js` (not shipped in the Directory Plugin).
It rejects a stale receipt before launch and any assigned-file snapshot change
after the command completes. A post-check mismatch is not a verification PASS;
obtain fresh writer completion evidence and a new receipt before retrying. The
gate detects edits but does not lock files or grant authority. The dispatch task
spec must require the writer to write the handoff receipt when it reports
`RESULT: DONE`; the receipt schema is in `verify-handoff.js --help`. Do not
generate the receipt from the diff afterward, because that removes the
independent check.

When the downstream command requires a clean committed checkout, such as
`check:generated` during branch-commit delivery, pass `--require-committed` and
require the receipt's exact `headSha`. The committed mode rejects staged,
unstaged, and untracked paths before launch and rechecks the same HEAD after
the command. Keep the default mode for parallel dirty-worktree handoffs.

When a `fast-worker` (or `deep-reasoner` → `fast-worker`) dispatch returns, before marking the task complete the orchestrator (a) re-surfaces the worker's verification line (`<command> → PASS|FAIL`) and complete assigned-scope edited-file list plus out-of-scope observations into the conversation, so completion can be assessed from the reported evidence; (b) in parallel mode, cross-checks the assigned list against path-scoped `git status --short -- <assigned files>` / `git diff --name-only -- <assigned files>` and investigates any mismatch; (c) after all workers in the batch finish, performs the one whole-tree shared-state reconciliation described above; (d) derives the recommended reviewers from the edited-file list; (e) on a worker FAIL, out-of-scope write, or 3-attempt escalation, does NOT mark the task complete and re-scopes or re-dispatches `deep-reasoner` for a corrected fix-spec. This is a scoped cross-check. The confirmed implementation owner selects the applicable final verification from the project runner and change scope; this check does not require a full suite for each task. Wait on the dispatched worker's completion notification; do not poll marker files or sleep-loop awaiting agent results — this does not restrict the deterministic-completion-signal polling sanctioned by the no-block-polling rule below (polling an observable artifact such as a DB row baseline for a mutating worker remains permitted).

## Repository Discovery Gate and explicit hard rules

Before finalizing new DB, SQL, query-builder, criteria, model-persistence, or repository-like code, run a Repository Discovery Gate: inspect the project's existing repository/query-layering convention, identify the current boundary, and route new persistence behavior through that boundary unless the human explicitly approves an exception. A design artifact is a planning snapshot, not permission to bypass a project hard rule discovered during implementation. Controller- or service-local persistence code must be moved to the repository/query layer, or the exception must be recorded with the approving human's decision.

Treat first-seen query/repository patterns as discovery triggers, including
framework-internal hacks that resemble a repository boundary, and resolve them
before dispatch rather than rationalizing an explicit-rule deferral.

Anti-rationalization handling is mandatory here. If the reason for bypassing a rule sounds like "disproportionate", "approved design already chose this", "small enough to defer", "no human is available", or another cost-based deferral, load `${POLICY_BUNDLE_ROOT}/rules/anti-rationalization.md` before proceeding. The outcome is one of two states: comply with the explicit hard rule, or stop and record a human-approved exception. In unattended implementation, human absence never grants approval; default to compliance. If compliance is blocked, halt and record the conflict and required human decision. For a resumable OpenSpec change, retain that decision in `.hard-rule-escalation.md`; `opsx-apply-resume` and its context loader read this artifact before routine carry-forward, without restarting a retired goal loop.

## Phase scoping (implement phase only)

The dispatch table governs the **implement phase**. OpenSpec artifact authoring (proposal / specs / design / tasks) is orchestrator-inline reasoning work — it is NOT mechanical and is never dispatched to `fast-worker`; the orchestrator authors it, seeded by any preceding investigation. Root-cause investigation dispatches read-only `deep-reasoner`, whose conclusion contract seeds the fix-spec or the authored artifacts. In plan mode only read-only workers (`deep-reasoner`, `Explore`) may be dispatched — `fast-worker` cannot apply edits until plan mode is exited; `deep-reasoner` **is** permitted in plan mode because it is read-only.

## Decision gate before dispatching a write worker

For a `REASONER_REQUIRED` decision, the read-only reasoner runs before a writer.
Static / structural facts a Read settles are `CLEAR`, but a behavioral, runtime,
algorithm, data-shape, cross-file, or public-contract choice is not. Route a
runtime observation to the executable probe or `e2e-runner` the reasoner names;
do not turn an unobserved runtime claim into a writer task. The reasoner must
return the exact canonical result and preserve its `## Conclusion`, file-and-line
evidence, and `## Next actions`; only `READY_FOR_DISPATCH` supplies a bounded
writer spec. `DECISION_FOR_USER` is `HUMAN_REQUIRED`; `BLOCKED` stops.

## Dispatch-time role decision

**Dispatch-time decision, operational steps.** The rule is in `rules/execution-policy.md` (`## Orchestration & dispatch`); the architect vs deep-reasoner distinction and tiers are in `${POLICY_BUNDLE_ROOT}/rules/model-economics.md` (`## Architect vs deep-reasoner`).

1. Name the question type, then the role, before writing the dispatch.
2. For a dhpk role with a Role Default in its frontmatter, omit `model` and `effort` on the call; add one only when the problem needs a raise, and record the reason in the handoff. Built-in roles (`Explore`, `general-purpose`) have no frontmatter, so pass the parameters their model-economics tier-map row requires.
3. Count automatic raises for the session; before the 3rd, ask the user instead of raising.
4. Do not re-consult a role for a decision it already returned; resume or sanity-check that result (next section).

## Sanity-check a `deep-reasoner` conclusion before `fast-worker` applies it

Before dispatching `fast-worker` to apply a conclusion contract, confirm it carries file-and-line evidence and next-actions precise enough to serve as a task spec. Re-work a vague or evidence-free conclusion (return it to `deep-reasoner`, or resolve it inline) rather than dispatching it for application — a wrong confident conclusion otherwise costs a full 3-attempt apply-and-fail cycle.

## Kill switch

`orchestration_dispatch=off` permits inline implementation without the
implementation-worker/reasoner dispatch restriction. It does not create
planner or worker obligations from task/file counts.
Explicit consultation requests, actual prerequisites, authorization, project
acceptance, and applicable verification continue under their owning contracts.

## No block-polling a running worker

While a dispatched `local_agent`/background worker is still running, the orchestrator does not block-poll it with a monitor/output call (a repeated or single long-timeout `TaskOutput`-style wait) to check progress, and does not Read or grep the running agent's `output_file`/raw JSONL transcript for the same purpose. Either can dump the subagent's raw JSONL transcript into the main conversation, spending tokens on nothing decision-useful. Instead, wait for the task's completion notification event, then fetch the agent's final result.

**Silence is not a hang; peek before you kill.** A long Playwright step or a single mega-action (a full checkout / clear-settlement / batch write) is slow by nature, so output/mtime silence alone is NOT a hang signal. Before issuing a `TaskStop` against a quiet background agent, peek its last action (most recent tool_use) — a killed agent's completion `<result>` is a *mid-flight* message, not a final verdict, so a premature kill both loses the verdict and costs a resume cycle.

**Await a mutating agent by a deterministic completion signal.** When waiting on an agent that mutates observable state (inserts a DB row, writes a file), poll that artifact as the done-signal — e.g. `SELECT MAX(id) > baseline` on the row it will write — rather than an mtime heuristic. One deterministic hit both confirms completion and directly yields the observed value.

**The Stop hook does not sense in-flight agents.** The Stop hook reads only the goal's own stop conditions and cannot observe a background reviewer or worker's completion. Repeated "still-open" reminders do not mean the session is stuck. Bridge the wait with a heartbeat / `ScheduleWakeup` (or the deterministic-signal poll above) and do NOT treat repeated Stop reminders as evidence of a hang.

## Chain decision-free steps

When consecutive steps have no decision between them and each depends only on the previous step's exit status (for example test, then lint, then build), run them as one command, in the background when it is long, that stops at the first failure. The command's last output line is a one-line verdict in this format:

```text
VERDICT: PASS | <path to full output>
VERDICT: FAIL | <failing step> | <path to full output>
```

When that log is delivery evidence, it must also carry a `HEAD: <40-hex sha>` line for the commit under test, printed from a clean tree before the verdict line: `echo "HEAD: $(git rev-parse HEAD)"`. The delivery gate blocks a log with no `HEAD:` line, a different sha, or a `(dirty)` mark.

Read that line and open the full output only on `FAIL`. Chaining grants no authority: chain a push, a pull request, or any other external action only when the task already authorizes it. A step that needs judgment (reading review findings, choosing between fixes) ends the chain. A backgrounded chain follows the same rule as any background work: wait for its completion notification and do not block-poll it.

## SendMessage reuse vs. spawn

When a follow-up dispatch targets the same test file, the same user journey, or would otherwise benefit from context (fixtures, environment overrides, prior findings) already accumulated by a still-addressable prior worker, reuse that agent via `SendMessage` rather than spawning a new one. When the follow-up is unrelated in scope (different file, different journey, no shared context to preserve), spawn a new agent instead. Reuse keeps the worker's environment overrides and fixtures across rounds. After a worker passed the size threshold, the next round follows the dispatch-size and fresh-context guidance above.

## Explicit high-stakes second-opinion path

For a high-stakes design or diagnosis decision, use independent read-only
reasoner/reviewer dispatches with separate source prompts. Keep each blind to
the other's conclusion and record actual independent evidence. The standalone
`dhpk-codex-bridge` Skill and agent retire in 0.66.2 with no dedicated
replacement mode; model-default reasoning remains available. Flow Drive
carries implementation-scoped Worker/Reasoner execution, not blind review.
A named owner with its own supported CLI second-opinion runtime keeps that
separate contract. First-seen query/repository patterns, framework-internal
hacks, and explicit-rule deferrals still require applicable independent
evidence or a recorded human-approved exception.

## Session-environment traps

Use the actual Host environment and the consumer project's Project Convention
for shell syntax and delivery practices. Preserve the caller's Git authority
and assigned scope; dispatch or verification evidence does not grant merge or
branch-deletion authority.

## Cross-verify a premise-overturning worker discovery before reframing

When a worker returns a finding that *overturns an existing design premise* — "the bug is not reproducible as `design.md` assumed", "the documented approach cannot work", any result that changes the plan's direction — treat it as an approach-changing decision, not a routine result. Before reframing the plan on that single finding, obtain an **independent** second opinion per `skills/flow-guide/references/premise-verification.md` (`## Multi-AI / dual-perspective independence`): in a default (codex-free) session, a second `deep-reasoner` run with an independent prompt built from the source (never fed the first conclusion); a named owner's separately supported second-opinion runtime may supply additional independent evidence. A single model overturning its own earlier premise is exactly the shared-blind-spot case independence guards against — orchestrator-inline self-confirmation is not a substitute. Once the reframe is agreed and before the reframed artifacts go to the doc-review gate, run a **keyword sweep**: grep the whole change directory (proposal / design / tasks / specs) for the old, now-disproven wording and update or remove every remaining occurrence — stale wording surviving the reframe otherwise causes a doc-reviewer BLOCK → fix → re-review round that the sweep would have avoided.

## Batch Ledger and Context Reset

This rule applies when an orchestrator is coordinating a batch of three or more independently delivered tasks. It uses no context-size threshold.

Keep an unfinished batch's untracked Markdown record at `.claude/artifacts/checkpoints/batch-ledger-<batch-slug>.md`. It has exactly three headings: `Tasks`, `Open decisions`, and `Resume`. Under `Tasks`, use a table with columns `task`, `worker`, `branch`, `worktree`, and `next step`.

Write the record at two phase boundaries: once every task has been dispatched, and once every task's worker has reported completion and committed. At each boundary, stop and ask the user to clear the conversation. The second boundary overwrites the same record. Updating the record between boundaries does not trigger a stop. Keep only information that cannot be re-derived from the repository or issue tracker: which worker, branch, and worktree own each task, decisions still open, and the next step. Do not record PR state, CI results, or push state. Include a paste-ready prompt with the exact record path, such as: `Resume the batch from <ledger-path>. First re-check each task's current state in the repository and issue tracker, then continue.`

When the batch's PRs merge one at a time and the merge gate requires a PR head not to be behind the target branch, open each task's PR only when its turn to merge comes. Each merge otherwise leaves every other open PR behind the target branch, forcing a rebase and a CI rerun. Before its turn, a worker may commit and may push its branch; it just does not open the PR.

Only the user can clear the conversation. If the user says to continue instead, continue without asking again at that boundary. When a session resumes from the record, first re-check each task's current state in the repository and issue tracker, then act. An existing record means the batch is unfinished. Delete it when every task is delivered or dropped.
