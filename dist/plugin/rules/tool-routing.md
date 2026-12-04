---
trigger: model_decision
description: Tool routing reference card
---
# Tool Routing

External navigation tools (`cx`, `gitnexus`, `claude-mem`) are optional; fall back gracefully to `Grep` + `Read` when unavailable.

## Decision tree

| Need | Primary | Fallback |
|---|---|---|
| File outline / symbol list | `cx overview <file>` | `Read` |
| Symbol definition / callers in one file | `cx definition` / `cx references` | `Grep` + `Read` |
| Cross-file blast radius before edit | `gitnexus` `impact` (upstream) | `Grep` (only after confirming index state) |
| Concept / execution flow | `gitnexus` `query` / `context` | `Grep` + `Read` |
| Pre-commit graph diff | `gitnexus` `detect_changes` | `git diff` |
| Safe cross-file symbol rename | `gitnexus` `rename` | Never blind find-and-replace |
| Cross-session past decisions | `claude-mem` `mem-search` | Scrollback / `docs/adr/` |

## Tie-breakers

1. Use `cx` for single-file structure and `gitnexus` for cross-file call/impact graphs.
2. Always pass explicit `repo` / `--repo .` when multiple repositories are indexed in GitNexus.
3. Query `claude-mem` once at planning start for prior decisions, not mid-edit.
4. Use `Grep` directly for literals, prose, config keys, and non-code files (which have no call-graph symbol).
5. Prefer direct file reads over shell pipelines (`cat`, `grep`, `sed`) so read-only hooks stay quiet.

## Investigation order & trust

- Start from the named file/path first; expand to callers only when needed. Cap parallel `Explore` dispatches at 3.
- Verify four trust properties on every graph result: **Fresh** (not stale), **Right target** (matched intended symbol/file), **Covered** (not `risk: UNKNOWN`), and **Complete** (neither `partial: true` nor `truncated: true`).
- Treat `cx [missing]` or CJK/non-ASCII misses as inconclusive and confirm with `Grep` + `Read`.
- For GitNexus recovery and stale-index steps, see `docs/agent-guidance/gitnexus.md`.
