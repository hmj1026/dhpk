# Finding Categories & Repository Audit

Classify each **Signal Candidate** (or repository/git finding) into exactly one
category. Use `noise` for a Signal Candidate that is not a correction, reminder,
or avoidable failure. Category describes *what went wrong*; it is orthogonal to
**Enforcement Level** (`L1`–`L4` in [`enforcement-ladder.md`](enforcement-ladder.md)),
which decides *how strongly* to prevent recurrence.

| Category | Signal in the session or repository | Typical direction |
| --- | --- | --- |
| `navigation` | The agent searched long or read the wrong files before finding the right one. | A navigation pointer in the steering file or a codemap. |
| `automated-check` | The agent made a mistake a linter, type check, test, or hook could catch; an existing check was unwired or broken; or the repo lacks guardrails. | A deterministic check (`L1`–`L3`: architecture, lint/type/CI, or test). Prefer a check over a written rule. |
| `coding-standard` | A reviewer missed a judgment-level mistake, or the user corrected style or design. | Route judgment calls to the reviewer / coding standards; mechanical syntax/API rules go to `automated-check` (`L2`). |
| `steering-file` | An instruction in `AGENTS.md`/`CLAUDE.md` (repo or user-global) was ignored, contradicted, bloated, or belongs elsewhere. | Escalate ignored rules via `Repeat-Mistake Rule`, shorten, or move to reviewer/docs. |
| `tool-economy` | An expensive or repeated tool call, a blocked command retried, or output that flooded context. | A cheaper command shape, a script, or a guard message fix. |
| `no-op` | A steering instruction that never changed behavior across the window, or a rule whose mistake can no longer happen. | Delete the instruction (`drop`). |
| `information-access` | The agent lacked a log, service, or doc it needed. | Read-only access or a pointer to the source. |
| `missed-dispatch` | The user had to tell the agent to use a sub-agent, or the agent did broad search, bulk edits, or review in the main context. | A dispatch rule in the relevant skill or role, with the trigger condition taken from the evidence. |

For `missed-dispatch`, record the task kind (search, implementation, review,
root cause), the number of `agent_call` events before the reminder
(`prevAgentCalls`), and which role should have received the work.

## Repository Guardrail Audit

Before proposing new checks, inspect the repository's own check scripts
(`package.json`, build-tool `lint`/`check`/`test` targets, pre-commit hooks, and
CI workflows):

- An existing check that is unwired or silently broken is a high-value
  `automated-check` finding — fix or wire it instead of reinventing a new tool.
- A repository with no guardrail at all (no pre-commit hook and no CI job running
  lint, typecheck, or tests) is itself an `automated-check` finding, not a
  neutral default.

## Implementation vs Review Context-Pressure Routing

Implementation agents carry the highest context pressure (exploration, editing,
debugging). Review agents receive a bounded diff and carry the lowest pressure.
Route genuine judgment-level `coding-standard` rules (`L4`) to the reviewer /
the repository's coding-standards document or reviewer rules rather than always-loaded
`AGENTS.md` / `CLAUDE.md`.

## Steering File & Writing Hygiene (Repo + User-Global)

Inspect both the repository `AGENTS.md` / `CLAUDE.md` (including any
`Repeat-mistake rules` table) and user-global steering files for bloat, no-ops,
and misplaced standards. Keep always-loaded steering files minimal and
pointer-based, following `writing-for-agents` principles when drafting or
pruning prose.
