# Flow Drive dispatches by task kind

Status: accepted (single-file main-context edit rule amended by [ADR-0050](0050-bound-the-main-context-edit-exception.md); post-deploy fact-gathering route added by the 2026-12-09 amendment, tickets of one specification by the 2026-12-17 amendment below)

Partially supersedes [ADR-0029](0029-native-flow-drive-and-shared-cli-dispatch-support.md):
the rule that the current Host and Model perform every step of the task.

## Context

ADR-0029 made Flow Drive a self-contained instruction entry in which the
current Host and Model do all of the work. A `$lesson-learn` run over 2026-11
sessions (local evidence report) covered 578 Claude Code and Codex sessions. It found 53 user
reminders in 48 sessions asking the agent to dispatch sub-agents. 29 of them
were pastes of the same model-routing table. 26 came before any sub-agent had
been used. The reminders cluster by task kind: broad search and log or database reading,
live verification after a deploy, document review, multi-step
implementation, and code review.

## Decision

Flow Drive keeps one task input, no execution-selection options, and a
complete copyable directory. Inside that boundary, the Host dispatches work by
task kind when it has a sub-agent tool and the named role is available:

| Task kind | Role |
| --- | --- |
| Broad search, code, log, or data reading before an edit | `Explore` (or the Host's read-only search agent) on a small model |
| Root cause that needs multi-file reasoning | `deep-reasoner` |
| Implementation from a settled spec | `fast-worker` |
| Code review of the finished change | `diff-review` axes (`code-reviewer` for Standards) |
| Document review | `doc-reviewer` |
| Live or post-deploy verification | `smoke-tester`, or `qa-executor` for QA batches |

When a role or the sub-agent tool is unavailable, the current Host performs
that step itself and reports the step as `inline`. Code changes follow the
Implementation Pipeline: test-first build, behavior-preserving
simplification, review along every applicable Review Axis, then fixes.

The Flow Drive table is a standalone summary for a self-contained skill. Where
it differs from the shared execution policy's implementation-dispatch rules,
the execution policy wins.

## Consequences

- The routing table no longer has to be pasted per session; a later
  `$lesson-learn` run over the same signals measures whether reminders drop.
- Flow Drive still needs no sibling skill at runtime: the table names roles,
  and every row has an inline fallback.
- Retired invocation options stay retired. The dispatch choice is made by the
  Host from task kind, not by caller flags.

## Amendment 2026-12-09

- **Post-deploy read-only fact gathering has its own route (#1808).** Collecting
  facts from a deployed target (deployed revision, file hashes, read-only DB
  inventory, server log grep) goes to `Explore` (or the Host's read-only search
  agent) on a small model. The brief lists an allowlist of read-only commands,
  the agent returns facts only, and the PASS/FAIL verdict stays in the main
  context. This is distinct from scenario-driven live proof, which stays with
  `smoke-tester` or `qa-executor`. The allowlist is a brief-level constraint,
  not tool-enforced; when the Host cannot guarantee read-only access, the work
  stays inline.

## Amendment 2026-12-17

- **Tickets of one specification are dispatched as parts of one outcome (#2060).**
  Independent tickets may run in parallel, at most three at a time, each in its
  own worktree, and only when their files do not overlap. Each passes the
  Implementation Pipeline; the integrated result is then reviewed once along both
  Review Axes. The dispatch table and its inline fallback apply inside each
  ticket. Without commit authority or a sub-agent tool, tickets run one at a time.
