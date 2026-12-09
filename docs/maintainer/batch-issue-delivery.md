# Batch issue delivery

dhpk maintainers only; not shipped to consumers. This runbook describes how to deliver several `ready-for-agent` issues as one batch with the mechanisms the dhpk package already contains. It is documentation, not a skill, and it adds no rule: each fact below is owned by the source it links to. Stages connect by exit condition. A stage may be completed with any tool that produces its exit condition, and none requires a specific one.

## Orchestrator role

- The outer session is the orchestrator. It owns the Batch Ledger, decides, briefs workers, and checks the evidence they return. It does not edit a change a worker owns ([ADR-0050](../adr/0050-bound-the-main-context-edit-exception.md)).
- Each issue is delivered as one bounded task: one `$flow-drive` invocation, or one `fast-worker` fix-spec. One `$flow-drive` invocation takes one bounded task, a task-file path, or a confirmed specification ID ([`skills/flow-drive/SKILL.md`](../../skills/flow-drive/SKILL.md), [ADR-0043](../adr/0043-flow-drive-dispatches-by-task-kind.md)). A batch is therefore a set of separate invocations, one per issue, and never one invocation over several issues.
- For a batch of three or more independently delivered tasks, keep the Batch Ledger and follow the clear-conversation boundaries in [Batch Ledger and Context Reset](../../skills/flow-guide/references/implementation-dispatch.md#batch-ledger-and-context-reset). The ledger holds only what the repository and the tracker cannot tell a fresh session: which worker, branch, and worktree own each task, open decisions, and the next step. It records no PR state, CI result, or push state.
- Exit condition: every issue in the batch has an owner (worker, branch, worktree) written in the ledger, or is recorded there as dropped.

## Intake exit condition

An issue enters the batch only when both hold:

- it has an Agent Brief comment, and
- it carries the `ready-for-agent` label.

Read the Agent Brief before the issue body; it supersedes the body ([`issue-tracker.md`](issue-tracker.md)). The Issue Intake modes of [`issue-analyze`](../../skills/issue-analyze/SKILL.md) (`intake`, `clarify`, `brief`, `decline`, described in [`intake-modes.md`](../../skills/issue-analyze/references/intake-modes.md)) are one way to reach this state: `brief` posts the Agent Brief and applies `ready-for-agent` together. Reaching it by hand satisfies the same condition.

An issue labelled `ready-for-human`, `needs-info`, `needs-triage`, or `wontfix`, or one with no Agent Brief, stays out of the batch. Labels record state only; they grant no authorization (see the next section).

## Authorization

Door is the only grading used here. The definition is in [`skills/create-pr/references/workflow.md`](../../skills/create-pr/references/workflow.md): a change is `two-way` when a revert restores the previous behavior, and `one-way` when it deletes data, publishes an artifact, rotates a secret, or leaves another effect a revert does not undo.

Neither a label nor an Agent Brief authorizes a commit or a merge. Both are the maintainer's own instruction for the batch, given outside the issue.

| Change | Door | Authorization |
| --- | --- | --- |
| Edit the files in the assigned scope, inside that issue's worktree | `two-way` | Authorized by default once the issue meets the intake exit condition |
| Run the project's tests, linters, and validators for the assigned scope | `two-way` | Authorized by default |
| Apply a fix-spec (review finding, failed verification or CI, merge conflict) to a worker-owned change | `two-way` | Authorized by default; send it to a worker ([ADR-0050](../adr/0050-bound-the-main-context-edit-exception.md)) |
| Edit a file outside the assigned scope | `two-way` | The worker stops with `RESULT: BLOCKED`; the orchestrator widens the assigned list or declines |
| Commit, push, or open a PR | `two-way` | Only on the maintainer's instruction; not granted by a label or an Agent Brief |
| Merge a PR | graded per PR in its Merge Danger section | Only on the maintainer's instruction, through the delivery gate; not granted by a label or an Agent Brief |
| Change the merge strategy | `one-way` | Always ask |
| Change a public contract | `one-way` | Always ask |
| Change fail-closed semantics | `one-way` | Always ask |
| Any other effect a revert does not undo (data deletion, publishing, secret rotation) | `one-way` | Always ask |

Exit condition: for every action the batch is about to take, its Door is known and, where the table says so, the maintainer's instruction exists.

## Parallel work and worktrees

- When the issues' file sets are disjoint, give each issue its own worktree and branch. Worktree lifecycle follows [`skills/git-worktree/SKILL.md`](../../skills/git-worktree/SKILL.md): resolve every path and branch explicitly, and never remove or prune without confirmation.
- Give each worker an exact assigned file list. Never let two parallel writers touch the same file ([`rules/execution-policy.md`](../../rules/execution-policy.md)). A worker that needs another file reports `RESULT: BLOCKED` and names the scope expansion ([implementation dispatch](../../skills/flow-guide/references/implementation-dispatch.md)).
- Dispatch implementation to a worker role: [`fast-worker`](../../agents/fast-worker.md) by default, [`agy-worker`](../../agents/agy-worker.md) or [`codex-worker`](../../agents/codex-worker.md) when that CLI-backed variant is available and selected. Each is a mechanical implementer that works from an exact spec; the issue's Agent Brief supplies the goal and acceptance criteria.
- Serialize instead of parallelizing when two issues share a file, or when a task intentionally changes shared state ([implementation dispatch](../../skills/flow-guide/references/implementation-dispatch.md)). Serialized issues each still get their own worktree or a commit boundary between them.
- The integrator runs the full suite and the delivery gate, not each worker. A worker verifies only its assigned scope.
- PRs open one at a time, in merge order. When the merge gate requires a PR head not to be behind the target branch, a worker may commit and push its branch before its turn but does not open the PR until the PR ahead of it has merged ([Batch Ledger and Context Reset](../../skills/flow-guide/references/implementation-dispatch.md#batch-ledger-and-context-reset)).

Exit condition: each issue has a branch with its own committed work in its own worktree, with no file shared between concurrently running workers.

## Handoff acceptance

- Require the writer's `RESULT: DONE` and a handoff receipt for every assigned file, written by the writer, not rebuilt from the diff afterward ([implementation dispatch](../../skills/flow-guide/references/implementation-dispatch.md), [`docs/agent-guidance/verification-handoff.md`](../agent-guidance/verification-handoff.md)).
- Accept a committed handoff with `node scripts/cli-dispatch/verify-handoff.js --root <writer-repo> --handoff <receipt.json> --assigned-file <path> [--assigned-file <path> ...] --require-committed -- <command> [args...]`. The flag requires a clean worktree and a receipt `headSha` equal to the writer checkout's HEAD before and after the downstream command. Run `node scripts/cli-dispatch/verify-handoff.js --help` for the receipt schema and exit codes. A mismatch is not a pass; obtain fresh writer evidence and a new receipt.
- Cross-check the worker's reported edited-file list against path-scoped `git status --short -- <assigned files>` and `git diff --name-only -- <assigned files>`. Investigate any mismatch.
- On a worker `FAIL`, an out-of-scope write, or a third failed attempt, do not mark the issue complete. Re-scope it.
- When a worker has stopped unfinished, the orchestrator takes the task back; it does not edit the worker-owned change itself. Send one fix-spec to the worker that owns the change, or, when that worker cannot be continued, to a fresh `fast-worker` with file pointers and the verification command ([ADR-0050](../adr/0050-bound-the-main-context-edit-exception.md)). When no sub-agent tool or role is available, do the step and mark it `inline`.
- A CLI worker that reports a verified runner timeout on a multi-file dispatch gets at most one scoped retry for the remaining and unconfirmed files; a second timeout ends in `RESULT: PARTIAL` or `RESULT: BLOCKED` ([implementation dispatch](../../skills/flow-guide/references/implementation-dispatch.md)).

Exit condition: the issue's branch HEAD matches a verified receipt, the downstream command exited 0, and the edited-file list matches the assigned list.

## Per-issue evidence

Keep one record per issue for the closing comment. The check fields follow Completion evidence in [`skills/flow-drive/SKILL.md`](../../skills/flow-drive/SKILL.md): for each applicable test, lint, or change analysis, the command, `PASS`, `FAIL`, or `NOT_RUN`, the exit code if it ran, and redacted terminal output or a readable evidence path, with the reason for any failed or unrun check. A failed or unavailable check is a failure or a gap, never a pass.

| Field | Content |
| --- | --- |
| Issue | Number and the acceptance criteria from its Agent Brief |
| Owner | Worker role (or `inline`), branch, worktree |
| Head | Branch HEAD sha (40 hex) the evidence was observed on |
| Handoff | The `verify-handoff.js` command, its exit code, and whether `--require-committed` was used |
| Checks | Per check: command, `PASS` / `FAIL` / `NOT_RUN`, exit code if run, output or evidence path, reason if not `PASS` |
| Criteria | Each acceptance criterion mapped to the check that covers it, or `NOT_RUN` with the reason |
| Door | `one-way` or `two-way`, with the reason a revert does or does not restore the previous behavior |
| Changelog | The `changelog.d/` fragment or `.none` marker, or why none applies |

Do not claim a commit, merge, release, or deployment that was not requested and actually completed.

Exit condition: every acceptance criterion of the issue has a `PASS` check, or a stated `FAIL` or `NOT_RUN` with its reason.

## Closeout

Run these once every issue's evidence is complete.

1. **Changelog.** Confirm each non-test-only change has a `changelog.d/` fragment or `.none` marker, and run `node scripts/ci/validate-changelog-fragments.js`.
2. **Integrator checks.** On the integrating checkout, run the full suite and the validators the repository requires.
3. **Delivery gate.** Run [`scripts/maintainer/delivery-gate.js`](../../scripts/maintainer/delivery-gate.js) from a checkout in sync with the PR base branch (`develop`); it blocks when its own script differs from the base branch on GitHub. Open PRs one at a time in merge order. Validation is read-only; `--execute` merges the exact head after a second validation, so use it only on the maintainer's merge instruction. Run `node scripts/maintainer/delivery-gate.js --help` for the evidence schema.
4. **Lessons.** `$lesson-learn` ([`skills/lesson-learn/SKILL.md`](../../skills/lesson-learn/SKILL.md)) is explicit-only. Invoke it only when the maintainer asks, and only after the batch evidence is complete. It proposes issues; it applies no fixes.
5. **Close issues.** A merge into `develop` leaves `Closes #N` issues open. Close each issue in the two steps in [`issue-tracker.md`](issue-tracker.md): stream the closing evidence as a comment, then `gh issue close <n> --reason completed` with no inline comment.
6. **Delete the Batch Ledger.** Delete it when every task is delivered or dropped. An existing ledger means the batch is unfinished.

Exit condition: every issue is merged or dropped, closed or left open on the maintainer's instruction, and no Batch Ledger file remains.
