# Internalize missing mechanisms as modes of existing skills

Status: accepted

## Context

Maintainers handle issues with mechanisms the package does not contain: a state
machine for new issues, a written brief for unattended work, a way to ask a
reporter for missing facts, and a way to decline a request with a recorded
reason. They exist only in individual environments, so a different machine or
Host cannot reproduce them. The package holds only the label meanings in
`docs/maintainer/issue-tracker.md` and the read-only `issue-analyze` skill.

## Decision

When the package lacks a mechanism, it is internalized as a version of its own
and added as a mode of an existing skill of the same nature. No skill is added.
Outside material is design input only; the delivered files name no outside
skill, skill set, or tool, and mode names differ from the names of any source.

Applied here, `issue-analyze` gains the modes `intake`, `clarify`, `brief`, and
`decline`, selected by the first positional argument (see the **Issue Intake**
and **Agent Brief** entries in `GLOSSARY.md`).

- Each mode runs alone, does not require another mode, and does not invoke one.
  The caller composes them.
- Each mode's instructions live in its own section of one shared reference
  file, `references/intake-modes.md`, read only when a mode is selected (shared
  rules plus the selected section). `SKILL.md` carries the mode table and the
  selection rule.
- `issue-analyze` therefore writes to the tracker. Its maximum effect authority
  becomes `external-write` and it stays explicit-only. Its default behavior,
  `--triage`, and `intake` without a number keep `read-only` as their own action
  authority.
- Modes that write ask for confirmation first and post only a comment whose
  first line is the AI disclaimer.

## Consequences

- Trade-off against single responsibility: `issue-analyze` was a read-only
  analyzer and now also edits labels and posts comments. The alternatives were
  one new skill per step, which raises the skill count and the per-skill
  routing cost for steps that are each a few lines, or leaving the mechanisms
  outside the package. Per-action authority and per-mode references keep the
  read-only paths read-only and keep their loaded text unchanged.
- Mode detail shares one reference file per skill instead of one file per mode,
  because Claude holds the published core package for review above 512 files
  (see [ADR-0040](0040-two-published-packages.md)). The threshold still holds
  although [ADR-0045](0045-one-portable-core-with-per-host-extensions.md)
  superseded ADR-0040's package topology: ADR-0045 changes only topology and
  install routes, and the Directory Plugin conformance check still enforces
  512 files. On 2026-12-09 the `fileCount` reported by `npm run check:generated`
  was 513 with one reference file per mode and 510 with the shared file.
- Closing an issue stays with the two-step procedure in
  `docs/maintainer/issue-tracker.md`; no mode closes an issue.
- The same rule applies to the next missing mechanism: look for an existing
  skill of the same nature before adding one.
