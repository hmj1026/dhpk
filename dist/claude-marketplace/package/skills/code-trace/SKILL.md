---
name: code-trace
description: 'Trace unfamiliar code, investigate history, or pick a code-navigation tool, following symbols, callers, data flow, or when behavior changed. Not for finding the cause of a failure (use failure-diagnose), implementing a fix, reviewing a diff, or plain-text search. Output: an evidence-backed trace.'
allowed-tools: 'Read, Grep, Glob, Bash(git log:*), Bash(git show:*), Bash(git diff:*), Bash(git blame:*), Bash(cx:*), Agent'
metadata:
  dhpk-capability-id: dhpk.skill.code-trace
  dhpk-name-style: portable-family
  dhpk-invocation-class: implicit-eligible
  dhpk-next:
    PASS: none
    FAIL: none
    BLOCKED: none
    NOT_RUN: none
    UNAVAILABLE: none
---

# Code Trace

Use the smallest mode that answers the question. The default stance is
evidence-first and read-only: inspect the repository, trace the relevant
boundary, and report what remains unknown. Finding the cause of a failure
belongs to `failure-diagnose`, which builds an executed Reproduction Check first.

## Modes

| Mode | Use when | Completion criterion |
|---|---|---|
| `explore` | You need to understand an unfamiliar symbol, file, module, or flow. | Entry point, caller/callee path, evidence, assumptions, and gaps are recorded. |
| `history` | You need to know when, why, or by whom behavior changed. | Blame, timeline, original/problematic comparison, and actionable conclusion are reported. |
| `select-tool` | You need one code-navigation tool and a fallback chosen. | One intent row, executable primary call, and concrete fallback or `none` are returned. |

If `--mode` is omitted, infer one mode only when intent is unambiguous. A
request to edit a symbol first requires the repository's impact-analysis rule
before any implementation lane touches it; this skill only reports the impact.

## When NOT to Use

- Find the cause of a failure, regression, or slowdown → use `failure-diagnose`.
- Implement a confirmed change → use `flow-drive`.
- Review a proposed change → use `change-verdict`.
- Review an existing skill document or change → use `change-verdict` in its `docs` or `risk` mode.

## `explore`

1. Identify the repository root, question, entry point, and target symbol.
2. Follow the repository's CX priority: use `cx overview`, then `cx
   definition`, then `cx references` for symbol-level questions. Use the
   selected semantic fallback only when CX cannot answer.
3. Trace callers, callees, data/control transitions, and observable output
   until the relevant boundary is accounted for.
4. For `--dual`, dispatch an isolated read-only perspective with only the
   original question, repository path, and depth. Reconcile evidence after
   the primary trace; never seed the second perspective with a conclusion.
5. For `--explain --depth brief|normal|deep`, keep the response within the
   requested depth. Load `references/explore/` only for the selected branch.
6. For a data path that crosses layers, `references/explore/root-cause-tracing.md`
   gives the backward-tracing steps and `references/explore/scripts.md` the
   bundled static tracing scripts. Inspect a script's operation before running
   it, keep output bounded, and preserve its exit status; bundled scripts are
   not pre-approved.

## `history`

Use the narrowest history query that answers the question: `git blame` for
ownership, `git log --follow` for timeline, `git log -S`/`-G` for introduction,
and `git show`/`git diff` for original-versus-problematic comparison. Pin the
relevant commit range, distinguish author from committer where material, and
avoid changing refs, the index, or the worktree. Load
`references/history/commands.md` for command/report details and
`references/history/wsl-traps.md` only when the environment matches.

## `select-tool`

1. Read `references/select-tool/decision-tree.md` for the local decision table
   and tie-breakers.
2. Map the request to exactly one intent row and select its primary tool.
3. Use the named fallback only when the primary is unavailable or returns no
   useful result. Prefer CX when both CX and GitNexus are valid, except for
   GitNexus-only operations; leave GitNexus-specific semantics to its external
   package skill.
4. For a planned edit, rename, or refactor, use the local reference's impact
   timing before touching an existing symbol.

Return:

```text
Intent: <matched decision-tree row>
Primary: <exact command or MCP call>
Fallback: <exact command or MCP call, or none>
```

## Output

```markdown
## Code trace: <mode>
- Target/question: <target>
- Mode/depth: <mode and depth>
- Entry point or fixed commit: <evidence anchor>
- Flow or timeline: <ordered path>

### Evidence
- <file:line, commit, command, or tool result>

### Findings and gaps
- <conclusion, hypothesis state, or unresolved link>

### Next action
- <one handoff, or none>
```

For `explore --dual`, keep primary and independent findings separate before
the agreement/difference table.

## References

- `references/explore/` — `search-patterns.md` (search patterns), `explain.md` (explanation depth), `dual-perspective.md` (independent perspective), `root-cause-tracing.md` (backward data-path tracing), and `scripts.md` (static tracing scripts).
- `references/history/` — git command/report reference and environment traps.
- `references/select-tool/decision-tree.md` — edge cases and routing rationale.

## Verification

- [ ] Exactly one mode and requested depth are stated.
- [ ] Definitions/references were inspected at symbol or commit granularity before broad search.
- [ ] Every material conclusion has evidence; hypotheses and gaps remain labeled.
- [ ] Dual perspectives, if used, were independent and separately reported.
- [ ] No implementation, fix, refactor, commit, or destructive cleanup was performed.
