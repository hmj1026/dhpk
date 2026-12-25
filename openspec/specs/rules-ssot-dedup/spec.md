# rules-ssot-dedup Specification

## Purpose

TBD - created by archiving change do-flags-and-harness-consolidation. Update Purpose after archive.

## Requirements

### Requirement: tool-routing decision tree drift is reconciled

`rules/tool-routing.md` SHALL hold the project's compact tool-routing card. The `code-trace` reference `skills/code-trace/references/select-tool/decision-tree.md` SHALL own tool selection for that skill and SHALL state that project instructions retain precedence. The route action of `flow-guide` SHALL parse its flags into one route result and SHALL report a retired routing flag (worker, reasoner, architect, OpenSpec, or Codex) as a blocking diagnostic instead of applying it.

#### Scenario: Flags produce one normalized route

- **WHEN** a route query includes worker, reasoner, architect, OpenSpec, or Codex flags
- **THEN** the parser emits one route result that is blocked with a diagnostic for each retired flag

### Requirement: Opsx save and resume preserve live worktree state without implicit commit

The opsx handoff contract SHALL treat the live worktree and task artifacts as the source of truth. Commit, memory posting, precommit, and optional providers SHALL be explicit gates; changing sessions SHALL not be described as reverting or deleting uncommitted files.

#### Scenario: Resume without commit

- **WHEN** a user starts a new session with uncommitted task artifacts still present in the worktree
- **THEN** resume reads those artifacts and does not require or imply a commit

#### Scenario: Optional provider is unavailable

- **WHEN** compact, memory, or precommit capability is absent
- **THEN** the handoff records the unavailable optional gate and still preserves the live-state handoff

#### Scenario: User explicitly requests a commit

- **WHEN** the user authorizes a commit as a separate action
- **THEN** the workflow may run the commit gate without making it a prerequisite for saving or resuming
