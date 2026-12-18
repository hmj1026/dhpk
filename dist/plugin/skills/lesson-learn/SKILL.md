---
name: lesson-learn
description: 'Run an evidence-based retrospective over agent session logs (Claude Code and Codex) for a date range or single/current session, audit repository guardrails and Repeat-Mistake Rules, and propose ranked environment improvements using the four-level Enforcement Ladder. Use when asked to learn from past sessions, run a session retrospective, find repeated corrections, or audit missed sub-agent dispatch. Not for: reviewing a diff, diagnosing one failure, or applying fixes. Output: a ranked report or session findings with evidence and proposed issues. Explicit user request only; stop and ask before any side effect if selected by the model.'
argument-hint: '[--since=<YYYY-MM-DD> --until=<YYYY-MM-DD> [--project=<dir>]] | [--session=<id|current>] [--write]'
allowed-tools: 'Bash(node ${CLAUDE_SKILL_DIR}/scripts/extract.js:*), Bash(git log:*), Bash(git show:*), Read, Grep, Glob, Write, Agent'
disable-model-invocation: true
metadata:
  dhpk-capability-id: dhpk.skill.lesson-learn
  dhpk-name-style: portable-skill
  dhpk-invocation-class: explicit-only
  dhpk-next:
    PASS: none
    FAIL: none
    BLOCKED: none
    NOT_RUN: none
    UNAVAILABLE: none
---

# Lesson Learn

Run this skill only on an explicit user request; otherwise stop and ask before any stage or side effect.

Find what the user had to correct, repeat, or remind the agent about, audit the
repository's guardrails and `Repeat-mistake rules` table, and turn repeated
patterns into ranked proposals on the **Enforcement Ladder**
([`references/enforcement-ladder.md`](references/enforcement-ladder.md)). Every
finding cites the session, repository audit, or git history it came from.

## Modes and Scope

- **Single-session mode** (default with no arguments, `--session=current`, or
  `--session=<id>`): review the active conversation directly, or extract one
  past session with `--session=<id>`. Output ranked **Session Findings** in
  chat by default; write files and list proposed issues only when `--write` is
  passed or the user asks. Do not present single-session findings as
  cross-session trends.
- **Window mode** (`--since=<YYYY-MM-DD> --until=<YYYY-MM-DD> [--project=<dir>]`):
  extract across the date window, require at least two independent evidence rows
  to promote a **Proposal** (single-session-only clusters stay
  **Observations**), write the Markdown report and JSON sidecar to
  `docs/evidence/` (ask for the report directory if absent), and list proposed
  issues awaiting approval.

## Workflow

1. **Scope.** Select Single-session mode or Window mode from arguments; confirm
   the report directory when writing files.
2. **Extract and Repo Audit.**
   - *Session extraction*: skip `extract.js` for `--session=current` (or
     no-argument invocation). For Window mode or `--session=<id>`, run:
     `node ${CLAUDE_SKILL_DIR}/scripts/extract.js (--since=<d> --until=<d> [--project=<dir>] | --session=<id>) --out=<scratch-dir>`.
     It streams Claude Code transcripts and Codex rollouts, skips claude-mem
     observer sessions, redacts secrets, and writes `sessions.jsonl` and
     `candidates.jsonl`. When the script is absent, follow
     [the Manual Procedure](references/manual-procedure.md) and report
     `mode: manual`. Record its JSON summary. In Window mode, if the
     candidate ratio exceeds 5%, report that and narrow the window before
     classifying. Guard Blocks use the date of the first refusal in scope;
     other candidates use the transcript modification time.
   - *Repo Audit* (read-only; in Window mode, optionally run in a parallel
     read-only sub-agent): inspect repo lint/test/CI/pre-commit configs per
     [`references/categories.md`](references/categories.md), inspect repo
     `AGENTS.md`/`CLAUDE.md` (including any `Repeat-mistake rules` table) and
     user-global steering files, and check `git log` for reverts or repeated
     rework in the window when inside a git repository.
3. **Classify.** Follow [`references/classify-protocol.md`](references/classify-protocol.md):
   split Signal Candidates into at most 8 batches for fast read-only
   sub-agents, then send doubtful clusters to one stronger verifier. Skip
   batching in single-session mode when candidates are small. Without a
   sub-agent tool, classify sequentially and label the report
   `dispatch: inline-sequential`.
4. **Apply Enforcement Ladder and Rank.** Map each cluster to one category in
   [`references/categories.md`](references/categories.md) and the highest
   working **Enforcement Level** (`L1` architecture → `L2` type/lint/CI →
   `L3` behavior-test → `L4` rule/doc) in
   [`references/enforcement-ladder.md`](references/enforcement-ladder.md).
   Justify why higher levels cannot work, route `L4` judgment rules to the
   reviewer over `AGENTS.md`, check `Repeat-mistake rules` (`add` /
   `escalate` / `drop`), and attach `Proof / Acceptance`. Rank Window-mode
   Proposals by `rows × distinct evidence sources × cost`, and Single-session
   Findings by Enforcement Level and severity.
5. **Report.** In Single-session mode without `--write`, output ranked
   **Session Findings** directly in chat. Otherwise write the Markdown report
   and backward-compatible JSON sidecar (`repoAudit` + extended `proposals[]`)
   to the agreed directory, preserving all existing fields.
6. **Propose issues.** When writing a report (or asked in single-session mode),
   list the issues you would open and stop for user approval. Only after
   approval, create each with `gh issue create --label needs-triage`.

## When NOT to Use

- Reviewing a finished change: use `diff-review` or `change-verdict`.
- Diagnosing one reproducible failure: use `failure-diagnose`.
- Applying a fix: proposals become issues; implementation is a separate task.

## Output

- **Single-session (chat)**: `Scope → Repo Audit summary → ranked Session Findings (category, Enforcement Level, why-not-higher, target, change, proof/acceptance, evidence) → Repeat-mistake rule actions`.
- **Window / `--write` report**: `Scope → extraction & Repo Audit summary → Guard Block Recovery → ranked Proposals → Observations → proposed issues awaiting approval`.
  Quote only redacted excerpts. Report extraction skips and any unclassified batch as `NOT_RUN`.

### Guard Block Recovery

When `guardBlocks` is present, report the Guard Block total and affected
session count under the extraction summary, and build one Markdown table from
`guardBlocks.byReason`:

| Reason | Guard Blocks | Recovered | Re-blocked | Abandoned | Unmatched | Recovery turns total | Recovery turns median |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |

Recovery turns count assistant turns from refusal to the first successful read
within the five-turn window. Show `—` for a `null` median. Copy `guardBlocks`
unchanged into the JSON sidecar, including zero totals and `null` medians.

## Verification

- [ ] Extraction summary (when `extract.js` ran) and Repo Audit summary are present.
- [ ] Every Proposal includes Category, Enforcement Level, higher-level justification, Proof/Acceptance, and ≥2 independent evidence rows (or `scope: single-session` for Session Findings).
- [ ] No unredacted secret, token, or email appears in the output.
- [ ] No issue was created before the user approved the list.
