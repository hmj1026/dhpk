# edit-tool-discipline Specification

## Purpose

TBD - created by archiving change dhpk-advice-fe13512c-fixes. Update Purpose after archive.

## Requirements

### Requirement: Repo file edits use Edit/Write; Bash is last-resort and reported

Repo file edits SHALL be made with the file-edit tools rather than shell redirections (python heredocs, `tee`). Writer roles SHALL be refused visible shell writes inside the worktree by the Bash guard. A permitted last-resort shell write SHALL be reported by the writer, so that the file stays in the reviewer scope.

#### Scenario: A shell-written file is reported

- **WHEN** a repo file is written through Bash under a permitted exception
- **THEN** the writer's report lists it as shell-written, and it is reviewed with the other edited files

#### Scenario: Edit/Write is the default path

- **WHEN** a repo file edit can be expressed with the Edit or Write tool
- **THEN** it is made with that tool, not with a Bash-based write

### Requirement: CJK/fullwidth document edits copy old_string verbatim from Read output

When editing a document containing CJK text or fullwidth punctuation (，（）——, etc.), the Edit tool's `old_string` argument SHALL be copied verbatim from the immediately preceding Read tool's output for that region, never retyped or reconstructed from memory. Fullwidth punctuation characters are visually similar to, but distinct from, their halfwidth ASCII counterparts, and a reconstructed `old_string` that substitutes one for the other fails to match silently or edits the wrong occurrence.

#### Scenario: old_string is copied from Read output

- **WHEN** editing a CJK/fullwidth-punctuation document
- **THEN** the `old_string` passed to Edit is copied verbatim from the preceding Read output, not retyped from memory
