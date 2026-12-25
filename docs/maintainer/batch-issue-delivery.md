# Batch issue delivery

dhpk maintainers only; not shipped to consumers. This runbook describes how to deliver several `ready-for-agent` issues as one batch with the mechanisms the dhpk package already contains. It is documentation, not a skill, and it adds no rule: each fact below is owned by the source it links to. Stages connect by exit condition. A stage may be completed with any tool that produces its exit condition, and none requires a specific one; the commands named below are this repository's current means.

## Critical journeys

Check the [journey contracts and owner suites](../../scripts/maintainer/journeys.json) for the command to run.
For a PR into `develop` that changes or deletes existing lines in a listed suite, removes it or
renames it, add a line such as `Journey contract: Preserve uninstall coverage after moving the fixture.`
The delivery gate requires non-empty text on that same line. Additions alone need no declaration.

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
- A worker's verification list comes from `node scripts/maintainer/related-tests.js --base origin/develop` ([`scripts/maintainer/related-tests.js`](../../scripts/maintainer/related-tests.js)), which lists the test files that refer to the changed files.
- When the merge gate requires a PR head not to be behind the target branch and the batch's PRs merge one at a time, open each issue's PR only when its turn to merge comes, in merge order. Otherwise every merge leaves the other open PRs behind and forces a rebase and a CI rerun. Before its turn, a worker may commit and push its branch when the batch instruction names those steps; it just does not open the PR ([Batch Ledger and Context Reset](../../skills/flow-guide/references/implementation-dispatch.md#batch-ledger-and-context-reset)).

Exit condition: each issue has its own worktree with its work confined to its assigned files, and no file is shared between concurrently running workers. The work is committed when the batch instruction asks for delivery.

## Handoff acceptance

- Create an evidence directory outside the tracked files, for example under `.scratchpad`. Use that directory for verification and merge.
- Require the writer's `RESULT: DONE`. Run `node scripts/maintainer/delivery-run.js verify --root <writer-repo> --repo <owner/name> --issue <n> --head <writer-sha> --evidence <dir> [--extra-file <path>=<reason> ...]`. On a committed branch, the SHA the writer reports binds the content, so the command builds the receipt and the writer does not write one. The scope comes from the repository paths under Key interfaces of the issue's trusted Agent Brief and its corrections; a path that ends in `/` covers the files below it, a root file is written as `./NAME`, and `changelog.d/` files, generated paths, managed skill resource copies and their manifests need no name. For any other changed file, post a brief correction or pass `--extra-file` with the reason, which is recorded in `<dir>/scope.json`. Verification checks cleanliness and that scope, runs related tests into `<dir>/local.log`, then runs `npm run validate` and `npm run check:generated`.
- For a dirty worktree without a commit, run `verify-handoff.js` with the [writer's receipt](../agent-guidance/verification-handoff.md).
- The test list comes from `node scripts/maintainer/related-tests.js --base origin/develop` ([`scripts/maintainer/related-tests.js`](../../scripts/maintainer/related-tests.js)); `delivery-run verify` runs that selection before the repository validators.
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

## Delivery evidence v2

Use `dhpk.delivery-evidence.v2` and keep the local, metadata and review head, status and reviewer fields shown by the gate's `--help`. List one or two consecutive reports in `review.rounds`, starting with `{"round":1,"reportPath":"review-r1.md"}`. Keep reports inside the evidence directory. Release, sync, Dependabot and valid Brief-exempt PRs retain v1.

`local.scope` is optional. `"full"` (the default) needs a full local run: `npm test` ending in `PASS: N/N test file(s) passed`, or a chain ending in `VERDICT: PASS`. `"related"` accepts a run of the related test files only: `node tests/run-all.js $(node scripts/maintainer/related-tests.js --base origin/develop)` (pass the files as arguments; `run-all.js` ignores stdin), whose log must end in `PASS: N/N test file(s) passed` and carry the head SHA. With `"related"` the gate also requires the latest successful `CI` run at the head to have published a plan artifact (`dhpk-ci-plan-<run_id>-<run_attempt>`) with `mode` `full` for that head, so the full suite still runs once per head, in CI. `"validators"` accepts a log that carries the head SHA and ends in `VERDICT: PASS | npm run validate`, and requires the plan artifact at the head to have `mode` `light`. For both plan-bound scopes the gate computes the mode again from the PR's base-to-head paths with its own checkout and blocks unless it equals the artifact's, so fetch the PR head first (`git fetch origin pull/<number>/head`). See [ADR 0055](../adr/0055-accept-the-full-suite-evidence-from-ci-for-a-related-local-run.md).

Generate each review report skeleton from the issue's effective Agent Brief with `node scripts/maintainer/delivery-gate.js --print-report-template --repo <owner/name> --round <k> --issue <n> --branch <name> --head <sha>`, replace the verdict line and every placeholder, then validate it with `node scripts/maintainer/delivery-gate.js --repo <owner/name> --check-report <file> --round <k> --issue <n> --branch <name> --head <sha>` before the gate run. The check reuses the gate parser, refuses any leftover placeholder with its line number, and names the expected line on failure. Round 2 verifies fixes only. The final report must approve the exact PR head.

Validate a Simplification Pass report offline before evidence generation with `node scripts/maintainer/delivery-gate.js --check-simplification <file> --branch <name> --head <sha> [--pr-body <file>]`. Without `--pr-body`, the body is empty and a behavior-change finding is refused.

The merge step uses `<dir>/local.log`, the review reports, and when present `simplify.md` to write `<dir>/evidence.json` in schema v2. It validates the log, reports, and head before the gate run and rejects v1 branches or Brief-exempt PRs. If a light CI plan, no related tests, or lack of merge authority prevents this flow, write evidence directly with `node scripts/maintainer/delivery-gate.js --write-evidence <dir> --repo <owner/name> --pr <number> --head <sha> --reviewers <a,b> --scope <full|related|validators>`. Then run `node scripts/maintainer/delivery-gate.js --repo <owner/name> --pr <number> --head <sha> --evidence <dir>/evidence.json` without `--execute`. When the batch instruction names the merge of this pull request, run the same command with `--execute` to merge it. After the merge readback, `--execute` also deletes the merged remote branch, or prints why it keeps it.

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
