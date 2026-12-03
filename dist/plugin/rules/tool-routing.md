---
trigger: model_decision
description: Tool routing reference card
---
# Tool Routing — gitnexus / cx / claude-mem / Read / Grep

SSOT for code exploration in dhpk-using projects. This file is the compact reference card consumable directly from a project's `CLAUDE.md`.

> Tools mentioned (`cx`, `gitnexus`, `claude-mem`) are external — each project decides whether to install them. dhpk does not bundle them. The decision tree below degrades gracefully (fall back to `Grep` / `Read` if the primary tool is not installed).

## Decision tree

| Intent | Primary | Fallback |
|---|---|---|
| What breaks if I edit X? | `gitnexus_impact({target, direction:"upstream"})` | `cx references` |
| Where is X defined? | `cx definition --name X` | `gitnexus_query` |
| File overview (>200 lines) | `cx overview <file>` | `cx definition` for selected functions |
| File <100 lines, full read needed | `Read` (after `cx overview` confirms) | — |
| Find callers | `cx references --name X` | `gitnexus_impact upstream` |
| Global rename / refactor | `gitnexus_rename` | `cx references` → scoped Edit (never *blind* find-and-replace) |
| Pre-commit scope check | `gitnexus_detect_changes()` | `git diff --stat` |
| Explore unfamiliar module | `cx overview <dir>` | `gitnexus_query` |
| Past decisions (cross-session) | claude-mem `smart_search` / `search` | `get_observations([IDs])` |
| Plain text / comments / docs | `Grep` | — |

## Tie-breakers

1. **cx > gitnexus** when both apply (cheaper, local, no MCP round-trip)
2. `gitnexus` is the hard rule for `impact` / `detect_changes` / `rename` (when installed)
3. `claude-mem` skips current session (already in scrollback); only for past-session decisions
4. `Read` is the floor — only when nothing else fits
5. Multi-repo GitNexus index: always pass the `repo` parameter to `gitnexus_impact` / `gitnexus_query` calls — omitting it errors with "Multiple repositories indexed" and costs a retry cycle

## Investigation order & perspective depth

- **Path-first**: before reading code detail, locate the entry point, trace the call chain (A→B→C), and map data flow (input→transform→output). Analysing logic without its execution context produces local-reasoning misdiagnosis. (codebase-exploration, root-cause-investigation, gitnexus-exploring)
- **Single vs dual perspective**: default to single-perspective (cx / gitnexus_query / codebase-exploration) for clear errors with a stack trace. Escalate to the `codebase-exploration --dual` mode, issue-analyze + Codex, or gitnexus_context only when findings are uncertain, contradictory, or intermittent, or the decision spans multiple modules. (codebase-exploration, issue-analyze, gitnexus-debugging)
- **Parallel exploration**: when independent directions materially affect the conclusion (e.g. frontend + backend + data, or several module boundaries), assess whether dispatching up to 3 Explore agents in one turn will reduce uncertainty. Give each explicit non-overlapping scope and the cx tool-priority block; consolidate before the next round. Do not dispatch for a single-file patch or symbol lookup. (harness-fill, flow-guide)

## Result trust & fallback

When these tools are installed, a `gitnexus_*` or `cx` result is evidence only when all four hold; otherwise record it as unresolved and use the fallback. An empty result is never "no callers" or "no change". `Grep` supplements, never replaces, the required `gitnexus_impact` gate or the unresolved record; `not found` / `UNKNOWN` go through recovery first.

- **Fresh**: index status reports up to date.
- **Right target**: the returned file is the expected one; pass a file path or symbol UID (the index's unique id) to `gitnexus_impact` / `gitnexus_context` so a same-name symbol is not bound.
- **Covered**: the target and its caller files are indexed (files over the size cap or in `.gitnexusignore` are absent).
- **Complete**: no `UNKNOWN`, ambiguous, `partial`, `truncated`, or not-found state; low-confidence edges (`confidence` field in `gitnexus_impact` output) are non-exhaustive.

Fallbacks:

- `cx lang list` shows `[missing]`: cx cannot see that language, so `no matches` means nothing. Use `Grep` / `Read`.
- Dynamic dispatch (framework routes, string-keyed handlers, `obj.x = function`) and cross-language calls: the graph cannot resolve them, so still run `gitnexus_impact` and record `UNKNOWN` / `0` as unresolved, then confirm callers with `Grep`.
- `gitnexus_detect_changes` must be reconciled with `git diff --stat`; a changed file missing from it is unresolved.
- Non-Latin (e.g. CJK) concept search: use `Grep` unless the index is known to support it.

Coverage: pin the size threshold in the `.gitnexus/run.cjs` wrapper or CI env (`GITNEXUS_MAX_FILE_SIZE=<kb>` or `analyze --max-file-size <kb>`; default 512 KB, cap 32768 KB) and list vendor/bundled output in `.gitnexusignore`.

Rebuild: prefer `node .gitnexus/run.cjs analyze --skip-agents-md` (the flag keeps your AGENTS.md/CLAUDE.md GitNexus block intact). Without the wrapper, and only if the project already uses gitnexus, bootstrap with `bunx` / `pnpm dlx gitnexus@latest analyze --skip-agents-md` (`npx` crashes on npm 11).

## gitnexus_impact timing

Run **at planning time** (once the target symbol is identified) **and** immediately before Edit/Write. Planning catches blast radius early; pre-edit is the final gate. Append-only exemption → `${POLICY_BUNDLE_ROOT}/rules/execution-policy.md` Glossary.

```
gitnexus_impact({ repo: "<repo>", target: "<symbol>", direction: "upstream" })
```

## claude-mem at planning start

Before spawning Explore agents:

```
claude-mem smart_search "<module or key function name>"
```

The session-start hook (if claude-mem ships one) auto-matches context but doesn't replace a targeted query. No results → proceed without blocking.

## Sub-agent prompts

Sub-agents do NOT inherit these rules. Include only tool-compatible guidance
from your project's sub-agent prompt template (or the selected bundle at
`${POLICY_BUNDLE_ROOT}/docs/subagent-prompt-template.md`). Select source-reading
and database instructions from the recipient's callable tools and task scope.
The packet author supplies required evidence the recipient cannot obtain.
Never require shell commands or child-agent dispatch unless the matching tool
is available and authorized.

## Safe read-only Bash routing

Pre-execution guards judge command text only (ADR-0037 `Text Guard Scope`): keep targets and repository selection visible as literals so `pre-bash-guard` can verify safety without resolving runtime expansions.

| Need | Preferred Bash form | Avoid (blocked or unproven) |
|---|---|---|
| Read / inspect a known file | Explicit literal path, or visible literal assignment earlier in the same command (`f=path/file; head -n 40 "$f"`) | Unset `$VAR` expansions, wildcards, or `$(...)` in target paths |
| Search a directory in a git repo | `git grep -n PATTERN -- <dir>` | Recursive `grep -r` / `rg` without full credential exclusions |
| Inspect another checkout / repo | `git -C <literal-path> <subcommand>` | `cd <dir> && git ...` or `GIT_DIR=` / `GIT_WORK_TREE=` |
| Diff / inspect a ref without altering index | `git diff --stat <A> <B>` or `git worktree add --detach <dir> <ref>` | `GIT_INDEX_FILE=... git read-tree` with diff/content commands |
| Filter `git diff` stat/names from a list file | `git diff --stat <A> <B> --pathspec-from-file=<non-protected-file>` | `--pathspec-from-file` on content-printing diff (`-p` / default) |

## Scratch scripts

When a multi-line script needs Bash to launch an interpreter, use the Host's
file-writing tool to save it in the authorized scratch directory. Invoke the
interpreter as a separate Bash call with the explicit script path (for example,
`python3 /absolute/scratch/check.py`). The guard can treat an interpreter's
stdin heredoc as shell text, so pass the file path for scripts containing
language-specific syntax.

## Top anti-patterns

- Read large file to find one function → use `cx definition`
- `Grep "function X"` to locate definition → use `cx definition` (AST > regex)
- *Blind* find-and-replace for renaming → use `gitnexus_rename`, or `cx references` + scoped Edit when gitnexus is absent
- `gitnexus_query` for plain text (error messages) → use `Grep`
- `mem-search` for current session content → already in scrollback

## Not in scope

- **Carries no worked examples or sub-agent prompt boilerplate** — this file is the compact decision card only.
- **Not a general coding-style guide** — covers tool selection for code exploration/navigation and Bash routing for read-only commands and scratch scripts.
