---
name: code-simplify
argument-hint: '[<target>]'
description: 'Use when cleaning changed code for reuse, simplicity, efficiency, and the right abstraction level without changing behavior. Not for correctness review, broad redesign, or unbounded cleanup. Output: four-angle findings, applied/skipped changes, and baseline/final test evidence.'
allowed-tools: 'Read, Grep, Glob, Edit, Bash, Agent'
metadata:
  dhpk-capability-id: dhpk.skill.code-simplify
  dhpk-name-style: portable-skill
  dhpk-invocation-class: implicit-eligible
  dhpk-next:
    PASS: none
    FAIL: none
    BLOCKED: none
    NOT_RUN: none
    UNAVAILABLE: none
---

# Code simplification

This skill performs a **Simplification Pass** over the resolved change scope.
Use `$ARGUMENTS` when a target is explicit; otherwise review the current
change. Keep fixes inside that scope and leave correctness verdicts to a
read-only review workflow such as `$change-verdict --mode code`.

## When NOT to Use

- A bug, security issue, or correctness concern needs judging: use the relevant
  review or diagnosis workflow first.
- The requested change is a feature or architecture redesign rather than a
  cleanup of existing changes.
- The target cannot be resolved, has no changes, or its baseline test fails
  without explicit acceptance of that known failure.

## Workflow

1. **Resolve the scope.** An explicit target always wins:
   - Existing file/directory: review its full contents and run
     `git diff HEAD -- "$ARGUMENTS"`; keep the path quoted after `--`.
   - Pull request number, URL, or `#number`: verify it and gather
     `gh pr diff "$ARGUMENTS"`.
   - Branch or commit ref: verify it, identify its upstream or repository
     default branch, compute `git merge-base <target> <base>`, then gather the
     target diff with `git diff <merge-base>...<target>`.
   - Anything else is `BLOCKED`; never fall back to the current branch for an
     invalid explicit target.

   Without an explicit target, try `git diff @{upstream}...HEAD`, then
   `git diff main...HEAD`, then `git diff HEAD~1`. If the worktree is dirty or
   the range is empty, also include `git diff HEAD`. Stop with `nothing to
   simplify` when the resolved scope has no changes.
2. **Establish the baseline.** Resolve the repository’s relevant test command,
   run it before editing, and record the exact command and result. Stop when it
   fails unless the caller explicitly accepts that known failure.
3. **Review four angles.** When the resolved diff is small, review all four angles in one pass.
   Otherwise, when the Host has a sub-agent tool, launch four
   read-only review agents in one message, one per angle, each given the
   resolved diff and its angle only. Without that tool, review all four angles
   in one pass yourself. Complete any angle an agent did not return, and record
   an angle that remains unreviewed. Each finding records `file`, `line`, a
   one-line summary, its concrete cost, and the named replacement (the helper,
   simpler form, cheaper alternative, or deeper fix).

   | Angle | Look for |
   | --- | --- |
   | Reuse | New code reimplementing something the codebase has; search shared and utility modules and files next to the change, and name the helper to call |
   | Simplification | Redundant or derivable state, copy-paste with slight variation, deep nesting, dead code left behind |
   | Efficiency | Repeated computation or I/O, independent work run sequentially, blocking work on startup or hot paths, long-lived closures that keep a large enclosing scope alive |
   | Altitude | Symptom patches or special cases layered on shared infrastructure where a simpler change to the underlying mechanism is the root fix |

4. **Apply safely.** Deduplicate findings at the same line or mechanism. Apply
   only behavior-preserving findings inside the resolved scope. Skip findings
   that change intended behavior, require out-of-scope files, or are false
   positives, and record each reason.
5. **Handle heavy cleanup explicitly.** A file over 800 lines, cross-file
   deduplication, or a multi-module dead-code sweep needs a documented scoped
   process. Work in small, evidence-backed batches within the current scope;
   defer out-of-scope design decisions with a concrete handoff to the caller.
6. **Close the loop.** Run the exact baseline test command again. A failing
   final test leaves the task incomplete and the result `BLOCKED`; do not claim
   the cleanup is safe.

## Output

Use the following report and record the actual execution mode:

```markdown
Simplification pass: PASS
Simplification pass · <branch> · <sha>

## Refactoring Summary

Execution Mode: parallel angle agents | single-pass | mixed

## Angles

- Reuse: reviewed
- Simplification: reviewed
- Efficiency: reviewed
- Altitude: reviewed

### Applied

- [file:line] <summary> — Cost: <concrete cost> — Fix: <change>

### Skipped

- [file:line] <summary> — Reason: <behavior change | out of scope | false positive>

## Test Results

- Baseline: PASS/FAIL — `<command>`
- Final: PASS/FAIL/NOT_RUN — `<same command>`
```

The first two lines are the record the delivery gate verifies: write
`Simplification pass: PASS` only when every angle is `reviewed` and the final
test passes, put the PR head branch and head commit sha in the header line, and
copy each `behavior change` finding's summary into the PR body. Record any
missing evidence. Parallel angle agents are
the default when the Host supports them; single-pass is the fallback.
Return control to the caller after delivering findings and verification.

## Verification

- [ ] Scope resolution and fallback order are recorded; invalid explicit input
      did not silently become the current branch.
- [ ] Baseline and final use the exact same test command, with failures and
      accepted known failures stated explicitly.
- [ ] Reuse, Simplification, Efficiency, and Altitude were each reviewed, or
      each missing angle is named in incomplete evidence.
- [ ] Every applied change is behavior-preserving and in scope; every skipped
      finding has a reason.
- [ ] Heavy cleanup has a documented bounded process and deferred work is
      handed back to the caller.

## References

- `references/refactor-contract.md` — finding, execution, heavy-cleanup, and
  handoff details used when the inline workflow needs the extended contract.
- Native `git`, `gh`, `rg`, file reads, and the repository’s test command are
  the portable scope and verification tools.
