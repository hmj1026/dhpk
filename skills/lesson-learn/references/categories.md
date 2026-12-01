# Finding categories

Classify each candidate into exactly one category. Use `noise` for a candidate
that is not a correction, reminder, or avoidable failure.

| Category | Signal in the session | Typical proposal |
| --- | --- | --- |
| `navigation` | The agent searched long or read the wrong files before finding the right one. | A navigation pointer in the steering file or a codemap. |
| `automated-check` | The agent made a mistake a linter, type check, test, or hook could catch; or an existing check was unwired or broken. | A deterministic check (lint rule, hook, CI job). Prefer a check over a written rule. |
| `coding-standard` | A reviewer missed a judgment-level mistake, or the user corrected style or design. | A reviewer rule or trap-sheet entry. Mechanical violations go to `automated-check`. |
| `steering-file` | An instruction in `AGENTS.md`/`CLAUDE.md` was ignored, contradicted, or belongs elsewhere. | Move, shorten, or delete the instruction. |
| `tool-economy` | An expensive or repeated tool call, a blocked command retried, or output that flooded context. | A cheaper command shape, a script, or a guard message fix. |
| `no-op` | A steering instruction that never changed behavior across the window. | Delete the instruction. |
| `information-access` | The agent lacked a log, service, or doc it needed. | Read-only access or a pointer to the source. |
| `missed-dispatch` | The user had to tell the agent to use a sub-agent, or the agent did broad search, bulk edits, or review in the main context. | A dispatch rule in the relevant skill or role, with the trigger condition taken from the evidence. |

For `missed-dispatch`, record the task kind (search, implementation, review,
root cause), the number of `agent_call` events before the reminder
(`prevAgentCalls`), and which role should have received the work.
