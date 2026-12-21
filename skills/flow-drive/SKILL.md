---
name: flow-drive
argument-hint: '<task-text|task-file|confirmed-spec-or-change-id> | --help'
description: 'Use the current Host and Model to complete one bounded, authorized task and report observed verification evidence or a precise blocker. Explicit user request only; stop and ask before any side effect if selected by the model.'
disable-model-invocation: true
metadata:
  dhpk-capability-id: dhpk.skill.flow-drive
  dhpk-name-style: portable-family
  dhpk-invocation-class: explicit-only
---

# Flow Drive

Run this skill only on an explicit user request; otherwise stop and ask before any stage or side effect.

Invoke `$flow-drive` explicitly with one bounded task, a task-file path, or a confirmed specification/change ID. The current Host and Model own the task and the report, and dispatch work by task kind (see [Dispatch by task kind](#dispatch-by-task-kind)). `$flow-drive --help` describes the current entry; help makes no project changes.

This directory is the complete skill. It needs no dhpk checkout, sibling skill, resource synchronization, invocation parser, runner, external CLI worker, or special execution receipt. Its one script, the ticket planner, only reads ticket files and has a manual fallback. The Host must be able to read the supplied task and relevant project files, make only authorized edits, and run the consumer project's available verification. It uses its normal file and shell tools; provider and subagent access remains subject to that Host's own capabilities and grants.

## Validation failure diagnostics

When the active Host exposes Claude Code `PostToolUse` and
`PostToolUseFailure`, the native validation-diagnostics hook tracks a verified
test, lint, or type-check target by session, project, and the actual Claude
`agent_id`. It resets on success or target change, cleans only the stopping
subagent's external atomic state, and emits one advisory on the second failure.
Other Hosts use an equivalent runner/workflow fallback when available; record
missing capabilities as `UNAVAILABLE` and skipped checks as `NOT_RUN`.

Projects may opt into `validation_failure_mode:block`. In that mode, two
correlated failures pause Edit/Write/MultiEdit while read-only diagnostics stay
available. Follow the hook's recovery command with the original target,
premise, observed configuration value, proposed change, and rerun plan. The
hook verifies the observation in the reported project configuration before
resuming the blocked editor. A pass of the same target also resumes it.
Escalate if the diagnosis has no direction or the existing stop conditions
apply. The gate covers those native edit tools, not Bash, so do not edit
through the shell while paused. Hosts without a registered blocking event use
the advisory workflow and report hard gating as `UNAVAILABLE`.

## Invocation boundary

Accept one task input and no execution-selection options. If a user supplies a retired Flow Drive role, backend, Provider, planning, or architecture option as invocation syntax, reject it before any dependent edits, explain that it is unsupported here, and point to [the migration guide](references/migration.md). Ask for one task-only input or a separate help invocation. Do not silently reinterpret a retired option as task text.

A flag written inside the quoted task, a task file, or the confirmed specification is task content. For example, `$flow-drive "Update the documentation example that contains --worker=codex"` is an ordinary documentation task. Read and interpret that content as part of the task; do not treat the embedded flag as a Flow Drive option.

## Complete the task

1. Confirm one bounded goal, its acceptance criteria, requested scope, and the user's authority. If a confirmed ID or task file cannot be read, or the outcome or write scope is missing, state the exact blocker before dependent edits.
2. Follow the consumer repository's own instructions and Project Convention. Do not impose dhpk development or release rules on a consumer project.
3. Investigate enough to support the requested change. Apply the `failure-diagnose` Method to an unknown cause before edits that depend on it, and reuse its Reproduction Check as the regression test's RED. Keep writes within the authorized scope and preserve unrelated work.
4. Verify the acceptance criteria using the consumer project's appropriate tools. Report the commands or checks actually run and their observed results. A failed or unavailable check is a failure or gap, never a pass.
5. Finish when every criterion has evidence, or report what remains blocked or unverified and the concrete next action.

When a change affects production behavior and the task requires designing how to verify that behavior, read [production diagnosability](references/production-diagnosability.md). It uses the consumer project's own telemetry, thresholds, and authorized environments, and grants no access.

## One specification with several tickets

A confirmed specification is one outcome, also when its work is split into tickets. When it resolves to two or more tickets (GitHub issues, local Markdown tickets, or the numbered sections of an OpenSpec `tasks.md`), read [specification delivery](references/spec-delivery.md) before the first edit and follow it. The task text may name a subset of the tickets. Every other input, including a specification with no ticket or one, is one bounded task and does not load that reference. Several unrelated issues are separate invocations.

## Dispatch by task kind

When the Host has a sub-agent tool and the role is available, send each kind of
work to its role instead of doing it in the main context. Give the role a
brief with the goal, file pointers, and the verification command, not pasted
file contents. Structure or boundary decisions are escalated to the user or the
architect role, not decided inside the task.

| Task kind | Send to |
| --- | --- |
| Broad search or reading code, logs, or data before an edit | `Explore` (or the Host's read-only search agent) on a small model; a verifier on a mid-tier model when the result is doubtful |
| Root cause needing multi-file reasoning | `deep-reasoner` |
| Test seam unset, live integration or DB setup needed, or RED must be owned separately from production edits | `tdd-guide` (default: RED then worker-ready fix-spec for GREEN; not a substitute for `e2e-runner`) |
| Production implementation or GREEN from a settled spec, seam, and fix-spec | `fast-worker` |
| Review of the finished code change | `diff-review` (Standards via `code-reviewer`, Spec against the task) |
| Document review | `doc-reviewer` |
| Post-deploy read-only fact gathering (deployed revision, file hashes, read-only DB inventory, server log grep) | `Explore` (or the Host's read-only search agent) on a small model; the brief lists an allowlist of permitted read-only commands, the agent returns facts only, and the PASS/FAIL verdict stays in the main context; not scenario-driven live proof (for setup/trigger/expected-outcome checks use the row below); the allowlist is a brief-level constraint, not tool-enforced, so read-only DB access must come from a read-only account or the bash guard, and when the Host cannot guarantee read-only access the work stays inline in the main context |
| Live or post-deploy verification | `smoke-tester`; `qa-executor` for QA case batches |

Before any implementation dispatch for the task, small lookups whose target is
already known, and single-file edits, stay in the main context. Once an
implementation worker (a sub-agent or a CLI worker) has been dispatched for a
task or branch, that exception ends for that change. Every later correction
goes to a worker as one fix-spec: review findings, failed verification or CI,
and merge conflicts. Prefer the worker that owns the change. When it cannot be
continued, send a fresh `fast-worker` the fix-spec with file pointers and the
verification command. The main context keeps deciding, briefing, and checking
the returned evidence; it does not edit the worker-owned change. When the tool
or role is missing, do that step yourself and mark it `inline` in the report.

## Implementation Pipeline

Code changes pass through these stages in order:

1. **Test first.** Write or update the failing test at the agreed seam, then
   make it pass. Use `tdd-workflow` in the main context when the seam is
   settled; dispatch `tdd-guide` when seam choice, runtime setup, or separate
   RED ownership is needed, then `fast-worker` for production GREEN unless an
   explicitly authorized minimal GREEN slice stays with `tdd-guide`.
2. **Simplification Pass.** Run a behavior-preserving Simplification Pass of the change
   (`code-simplify` when available) and rerun the same tests.
3. **Review.** Review the final diff along every applicable Review Axis
   (Standards against project rules, Spec against the task;
   `diff-review` when available).
4. **Fix.** Fix the findings and rerun the tests. Report any finding left
   unfixed with its reason.

Without the named skill, perform the stage yourself and record it `inline`.
Docs-only or configuration-only tasks skip stages 1 and 2.

## Completion evidence

For each applicable test, lint, or GitNexus change analysis, record the
command, `PASS` / `FAIL` / `NOT_RUN`, exit code if run, and redacted terminal
output or a readable evidence path. Include the reason for failed or unrun
checks. Evaluate completion against the task's acceptance criteria.

| Observed check | Report |
| --- | --- |
| Tests exit 0 and report passing assertions | `PASS`, 0, actual test summary or path |
| Lint exits 1 with a diagnostic | `FAIL`, 1, diagnostic and failure reason |
| GitNexus is unavailable | `NOT_RUN`, tool unavailable, no exit code |

Do not claim a commit, merge, release, deployment, or other external action unless it was separately requested and actually completed.

**Chain decision-free steps.** When consecutive steps have no decision between them and each depends only on the previous step's exit status (for example test, then lint, then build), run them as one command, in the background when it is long, that stops at the first failure. The command's last output line is a one-line verdict in this format:

```text
VERDICT: PASS | <path to full output>
VERDICT: FAIL | <failing step> | <path to full output>
```

Read that line and open the full output only on `FAIL`. Chaining grants no authority: chain a push, a pull request, or any other external action only when the task already authorizes it. A step that needs judgment (reading review findings, choosing between fixes) ends the chain. A backgrounded chain follows the same rule as any background work: wait for its completion notification and do not block-poll it.
