# Batch issue delivery

dhpk maintainers only; not shipped to consumers. This runbook describes how to deliver several `ready-for-agent` issues as one batch with the mechanisms the dhpk package already contains. It is documentation, not a skill, and it adds no rule: each fact below is owned by the source it links to. Stages connect by exit condition. A stage may be completed with any tool that produces its exit condition, and none requires a specific one; the commands named below are this repository's current means.

## Orchestrator role

- The outer session is the orchestrator. It owns the Batch Ledger ([glossary](../../GLOSSARY.md)), decides, briefs workers, and checks the evidence they return. It does not edit a change a worker owns ([ADR-0050](../adr/0050-bound-the-main-context-edit-exception.md)).
- Each issue is delivered as one bounded task: one `$flow-drive` invocation, or one `fast-worker` fix-spec. One `$flow-drive` invocation takes one bounded task, a task-file path, or a confirmed specification ID ([`skills/flow-drive/SKILL.md`](../../skills/flow-drive/SKILL.md)). A batch is therefore a set of separate invocations, one per issue, and never one invocation over several unrelated issues. The tickets of one confirmed specification are different: they are one outcome, and one invocation delivers them on one integration branch with at most one pull request ([specification delivery](../../skills/flow-drive/references/spec-delivery.md)). [ADR-0043](../adr/0043-flow-drive-dispatches-by-task-kind.md) describes how `flow-drive` dispatches work by task kind inside one task.
- For a batch of three or more independently delivered tasks, keep the Batch Ledger as described in [Batch Ledger and Context Reset](../../skills/flow-guide/references/implementation-dispatch.md#batch-ledger-and-context-reset). The record is an untracked Markdown file at `.claude/artifacts/checkpoints/batch-ledger-<batch-slug>.md`; its headings and `Tasks` columns are defined in that section, and SessionStart reports a ledger that is malformed or finished (no listed branch exists). It holds only what the repository and the tracker cannot tell a fresh session, and records no PR state, CI result, or push state. The orchestrator writes it once every task has been dispatched and again once every worker has reported completion and committed. At each of those two points it stops and asks the user to clear the conversation, and only the user can clear it. If the user says to continue instead, the orchestrator continues without asking again at that point. The record carries a paste-ready prompt, for example: `Resume the batch from <ledger-path>. First re-check each task's current state in the repository and issue tracker, then continue.` A session that resumes from the record first re-checks each task's current state in the repository and issue tracker, then acts.
- Issues that depend on each other use the `Blocked by` mechanism in the Wayfinder section of [`issue-tracker.md`](issue-tracker.md) (the `blocked_by` API, or a `Blocked by: #<n>` line atop the issue). Recommendation, not a rule from a source: deliver a blocking issue before the issue it blocks.
- Exit condition: every issue in the batch has an owner (worker, branch, worktree), or is dropped. For a batch of three or more tasks, each owner or drop is recorded in the Batch Ledger.

## Intake exit condition

An issue enters the batch only when both hold:

- it has an Agent Brief comment ([glossary](../../GLOSSARY.md)), and
- it carries the `ready-for-agent` label.

Before dispatching each issue's worker, run `node scripts/maintainer/dispatch-preflight.js --repo OWNER/REPO --issue N` and proceed only if it exits 0.

Read the Agent Brief before the issue body; it supersedes the body ([`issue-tracker.md`](issue-tracker.md)). The Issue Intake ([glossary](../../GLOSSARY.md)) modes of [`issue-analyze`](../../skills/issue-analyze/SKILL.md) (`intake`, `clarify`, `brief`, `decline`, described in [`intake-modes.md`](../../skills/issue-analyze/references/intake-modes.md)) are one way to reach this state: `brief` posts the Agent Brief and applies `ready-for-agent` together, or `ready-for-human` instead when the issue cannot be delegated (its "Why this cannot be delegated" field is filled). Reaching the state by hand satisfies the same condition.

A `ready-for-human` issue does not meet the entry condition. An issue labelled `ready-for-human`, `needs-info`, `needs-triage`, or `wontfix`, or one with no Agent Brief, stays out of the batch.

## Authorization

Two separate things decide what the batch may do. Each is stated once here.

**Source of authority.** The authority is the maintainer's batch instruction, given outside the issue, that names the steps the batch may take (for example implement, commit, push, open PRs, merge). Closing an issue whose PR merged is the one exception: it needs no separate instruction and follows [`issue-tracker.md`](issue-tracker.md). A label and an Agent Brief describe the work. Neither is that instruction, and neither authorizes a commit, a push, a PR, or a merge.

**Grading.** Door is the only grading. [`skills/create-pr/references/workflow.md`](../../skills/create-pr/references/workflow.md) defines Door for the effects of a merge: a change is `two-way` when a revert restores the previous behavior, and `one-way` when it deletes data, publishes an artifact, rotates a secret, or leaves another effect that a revert does not undo. This runbook applies the same grading to every change the batch makes. Under a batch instruction, a `two-way` change inside the issue's assigned scope proceeds without asking again. A `one-way` change always stops and asks, even under a batch instruction.

| Change | Door | Result |
| --- | --- | --- |
| Edits, tests, validators, and fix-specs inside the issue's worktree and assigned scope | `two-way` | Under the batch instruction, proceeds |
| Commits on the issue's own branch | `two-way` | Proceeds when the batch instruction asks for delivery |
| Push, or open a PR | `two-way` | Proceeds only for the steps the batch instruction names |
| Merge through the delivery gate | Graded per PR by its Merge Danger section | A `two-way` PR proceeds when the batch instruction names merge; a `one-way` PR always asks |
| Change the merge strategy | `one-way` | Always ask |
| Change a public contract | `one-way` | Always ask |
| Change fail-closed semantics | `one-way` | Always ask |
| Any other effect a revert does not undo (data deletion, publishing an artifact, secret rotation) | `one-way` | Always ask |

The Merge Danger section of the PR body ([`skills/create-pr/references/workflow.md`](../../skills/create-pr/references/workflow.md)) carries each PR's Door. Each of the three named `one-way` changes is one a revert does not undo, for a reason of its own:

- Merge strategy: rewritten or squashed history that others have already pulled stays in their copies.
- Public contract: consumers have already built against it.
- Fail-closed semantics: work that passed under the weaker rule has already merged.

A worker that needs a file outside its assigned list does not widen the scope itself; it returns `RESULT: BLOCKED` and the orchestrator decides.

Exit condition: for every action the batch is about to take, its Door is known, and the batch instruction names it (`two-way`, except closing a merged issue) or the maintainer has been asked (`one-way`).

## Parallel work and worktrees

- When the issues' file sets are disjoint, give each issue its own worktree and branch. Worktree lifecycle follows [`skills/git-worktree/SKILL.md`](../../skills/git-worktree/SKILL.md): resolve every path and branch explicitly, and never remove or prune without confirmation.
- Give each worker an exact assigned file list. Never let two parallel writers touch the same file ([`rules/execution-policy.md`](../../rules/execution-policy.md)). A worker that needs another file reports `RESULT: BLOCKED` and names the scope expansion ([implementation dispatch](../../skills/flow-guide/references/implementation-dispatch.md)).
- Dispatch implementation to a worker role: [`fast-worker`](../../agents/fast-worker.md) by default, [`agy-worker`](../../agents/agy-worker.md) or [`codex-worker`](../../agents/codex-worker.md) when that CLI-backed variant is available and selected. Each is a mechanical implementer that works from an exact spec; the issue's Agent Brief supplies the goal and acceptance criteria.
- A worker commits, and pushes if the batch instruction names it, only as the Authorization section allows.
- Serialize instead of parallelizing when two issues share a file, or when a task intentionally changes shared state ([implementation dispatch](../../skills/flow-guide/references/implementation-dispatch.md)). Recommendation, not a rule from a source: give each serialized issue its own worktree or a commit boundary before the next starts.
- The integrator (the orchestrator acting as integrator) runs the full suite and the delivery gate, not each worker. A worker verifies only its assigned scope.
- When the merge gate requires a PR head not to be behind the target branch and the batch's PRs merge one at a time, open each issue's PR only when its turn to merge comes, in merge order. Otherwise every merge leaves the other open PRs behind and forces a rebase and a CI rerun. Before its turn, a worker may commit and push its branch when the batch instruction names those steps; it just does not open the PR ([Batch Ledger and Context Reset](../../skills/flow-guide/references/implementation-dispatch.md#batch-ledger-and-context-reset)).

Exit condition: each issue has its own worktree with its work confined to its assigned files, and no file is shared between concurrently running workers. The work is committed when the batch instruction asks for delivery.

## Handoff acceptance

- Create an evidence directory outside the tracked files, for example under `.scratchpad`. Use that directory for verification and merge.
- Require the writer's `RESULT: DONE`, then run `node scripts/maintainer/delivery-run.js verify` for the committed branch (`--help` states the scope rule and `--extra-file`). It takes the related tests, `npm run validate` and `npm run check:generated`, and it prints a `NOTICE:` for each extra record that the gate will require.
- For a dirty worktree without a commit, run `verify-handoff.js` with the [writer's receipt](../agent-guidance/verification-handoff.md).
- Cross-check the worker's reported edited-file list against `git diff --name-only --no-renames origin/develop...HEAD` and the assigned files. Investigate any mismatch.
- On a worker `FAIL`, an out-of-scope write, or a third failed attempt, do not mark the issue complete. Re-scope it.
- When a worker has stopped unfinished, the orchestrator sends one fix-spec to the worker that owns the change, or to a fresh `fast-worker` when that worker cannot be continued, with file pointers and the verification command. The orchestrator does not finish the change in its own context ([ADR-0050](../adr/0050-bound-the-main-context-edit-exception.md)). Only when the Host has no sub-agent tool or the role is unavailable does it do the step itself and mark it `inline`.
- A CLI worker that reports a verified runner timeout on a multi-file dispatch gets at most one scoped retry for the remaining and unconfirmed files; a second timeout ends in `RESULT: PARTIAL` or `RESULT: BLOCKED` ([implementation dispatch](../../skills/flow-guide/references/implementation-dispatch.md)).

Exit condition: `delivery-run verify` passes for the writer's committed HEAD, and the edited-file list matches the assigned list.

## Per-issue evidence

Keep one record per issue for the closing comment. The check fields follow Completion evidence in [`skills/flow-drive/SKILL.md`](../../skills/flow-drive/SKILL.md): for each applicable test, lint, or change analysis, the command, `PASS`, `FAIL`, or `NOT_RUN`, the exit code if it ran, and redacted terminal output or a readable evidence path, with the reason for any failed or unrun check. A failed or unavailable check is a failure or a gap, never a pass.

| Field | Content |
| --- | --- |
| Issue | Number and the acceptance criteria from its Agent Brief |
| Owner | Worker role (or `inline`), branch, worktree |
| Head | Branch HEAD sha (40 hex) the evidence was observed on |
| Handoff | The `delivery-run.js verify` command, its exit code, and the evidence directory |
| Checks | Per check: command, `PASS` / `FAIL` / `NOT_RUN`, exit code if run, output or evidence path, reason if not `PASS` |
| Criteria | Each acceptance criterion mapped to the check that covers it, or `NOT_RUN` with the reason |
| Door | `one-way` or `two-way`, with the reason a revert does or does not restore the previous behavior |
| Changelog | The `changelog.d/` fragment or `.none` marker, or why none applies |

Do not claim a commit, merge, release, or deployment that was not requested and actually completed.

Exit condition: every acceptance criterion of the issue has a `PASS` check, or a stated `FAIL` or `NOT_RUN` with its reason.

## Delivery evidence

`node scripts/maintainer/delivery-gate.js --help` owns the evidence schema, the run scopes, and the report formats. The order of use is:

1. Generate each review report skeleton with `--print-report-template`, fill it, and validate it with `--check-report` before the gate run. Keep reports inside the evidence directory. Round 2 verifies fixes only.
2. Validate a Simplification Pass report with `--check-simplification`.
3. `delivery-run.js merge` writes the evidence and runs the gate. If a light CI plan, no related tests, or lack of merge authority prevents this flow, write the evidence with `--write-evidence` and run the gate without `--execute`. Add `--execute` only when the batch instruction names the merge of this pull request.

For added or changed tests, [`scripts/maintainer/test-value.js`](../../scripts/maintainer/test-value.js) checks which added cases already pass on the base.

## Closeout

Run these once every issue's evidence is complete.

1. **Repository checks.** The stage is done when the repository's required checks pass on the final head. The root agent guidance file ([`AGENTS.md`](../../AGENTS.md)) names this repository's current commands.
2. **Delivery gate.** After the PR is open at the final head, wait for its CI with `node scripts/maintainer/verification-run.js ci-watch --repo <owner/name> --pr <number> --head <sha> --log <absolute-path>`. Then, for a merge named by the batch instruction, run `node scripts/maintainer/delivery-run.js merge --repo <owner/name> --pr <number> --head <sha> --evidence <dir> --reviewers <a,b>` from a clean checkout on `develop`. It fast-forwards `develop`, fetches the PR head, writes related evidence, validates the gate, and executes the gate to merge that exact head. It stops on the first failure and reports the step. See `node scripts/maintainer/delivery-gate.js --help` for the evidence schema. Open PRs one at a time in merge order (see Parallel work and worktrees). Done when every PR head is either merged through the gate or recorded as blocked with the reason.
3. **Lessons.** `$lesson-learn` ([`skills/lesson-learn/SKILL.md`](../../skills/lesson-learn/SKILL.md)) is explicit-only. Invoke it only when the maintainer asks, and only after the batch evidence is complete. It proposes issues; it applies no fixes. Done when the lessons request is answered: findings are reported to the maintainer, or the maintainer did not ask for lessons and none were gathered.
4. **Close issues.** Close each issue whose PR merged into `develop`, following the timing, leftover and two-step evidence rules in [`issue-tracker.md`](issue-tracker.md). Done when every merged issue is closed after its closing-evidence comment, and every other issue is left open.
5. **Delete the Batch Ledger.** Delete it when every task is delivered or dropped. An existing ledger means the batch is unfinished. Done when no ledger file remains.

Exit condition: every issue is merged or dropped, every merged issue is closed, and no Batch Ledger file remains.

## Guard Review

For PRs that touch any Pre-Exec Guard (`scripts/hooks/...` or `modules/*/hooks/...`), replace adversarial `security-reviewer` bypass hunting with **Guard Review** ([ADR-0037](../adr/0037-pre-exec-guards-judge-command-text-only.md)):

- Run cross-guard regression checks against `develop` (`node tests/guard-cross-regression.test.js` and the targeted hook suites).
- Run `node scripts/maintainer/guard-session-diff.js --base <develop-checkout> --head <pr-checkout> --input <commands>` to measure newly blocked and newly allowed real-session commands and verify no unintended false blocks were introduced.
- Do not dispatch `security-reviewer` to hunt Constructed Bypasses on Pre-Exec Guard paths; `.claude/hooks/block-guard-security-reviewer.js` enforces this locally.
