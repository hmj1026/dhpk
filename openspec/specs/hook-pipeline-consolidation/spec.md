# hook-pipeline-consolidation Specification

## Purpose

TBD - created by archiving change consolidate-hooks-delegation-verdicts. Update Purpose after archive.

## Requirements

### Requirement: PreToolUse Bash gates merge into one warn-only git-gate script

The `PreToolUse` `Bash` matcher in `hooks/hooks.json` SHALL run `scripts/hooks/pre-bash-dispatch.sh`, which runs the security guard and then one Git branch-safety gate, `scripts/hooks/pretool-git-gate.sh`. The gate SHALL warn by default, SHALL take the command from the payload with a single `extract_tool_input command` call, and SHALL NOT replace the guard's hard blocks for destructive commands.

#### Scenario: Single payload parse feeds the gate

- **WHEN** `pretool-git-gate.sh` runs on a `Bash` tool call
- **THEN** it calls `extract_tool_input command` exactly once

#### Scenario: The hard-block surface is independent of the git gate

- **WHEN** a destructive command (a recursive `rm` of a root or top-level directory, `curl|sh`, `chmod 777`) is evaluated
- **THEN** `pre-bash-dispatch.sh` hard-blocks it, whatever the `branch_safety` mode

### Requirement: Merged git gate emits combined output under both block and warn modes

The gate's mode SHALL be `warn`, `block` or `off`, set by `branch_safety` or `DHPK_BRANCH_SAFETY`. In `block` mode a fired protected-branch check SHALL write a stderr message and exit with status 2; in `warn` mode it SHALL emit at most one `systemMessage` JSON object per invocation and SHALL NOT block.

#### Scenario: A fired check in block mode exits 2

- **WHEN** the mode is `block` and a gated git command targets a protected branch
- **THEN** `pretool-git-gate.sh` writes the block message to stderr and exits with status 2

#### Scenario: A fired check in warn mode produces one systemMessage

- **WHEN** the mode is `warn` and a gated git command targets a protected branch
- **THEN** `pretool-git-gate.sh` emits exactly one JSON object with a `systemMessage` and exits with status 0

#### Scenario: The kill switch is honored

- **WHEN** the mode is `off`
- **THEN** the protected-branch check does not run

### Requirement: Merged git gate preserves branch-safety dedup state and timeout

In `warn` mode the gate SHALL keep a per-session dedup state file so that a repeated warning is not re-emitted within the same session. `block` mode SHALL NOT be deduplicated.

#### Scenario: Protected-branch warning is not repeated within a session

- **WHEN** the protected-branch check has already warned once in the current session for the same branch and protected list
- **THEN** a subsequent `Bash` call in the same session does not re-emit the protected-branch warning, per the dedup state file

### Requirement: PostToolUse Edit advisories merge into one async advisory script

`scripts/hooks/post-edit-advisory.sh` SHALL be the one advisory script for file edits; it is not wired by default, and a consumer may register it on `PostToolUse` `Edit|Write|MultiEdit`. It SHALL extract `file_path` from the tool payload once and evaluate both the CRLF-normalization trigger (`*.sh` files) and the root-manifest lockfile-reminder trigger against that single extracted value.

#### Scenario: Single file_path extraction feeds both triggers

- **WHEN** `post-edit-advisory.sh` runs on an `Edit`/`Write`/`MultiEdit` tool call
- **THEN** it extracts `file_path` and both the CRLF trigger and the manifest-lockfile trigger evaluate against that value

#### Scenario: .sh file with CRLF line endings is normalized

- **WHEN** the edited `file_path` matches `*.sh` and the file has CRLF line endings
- **THEN** `post-edit-advisory.sh` normalizes them to LF and reports it

#### Scenario: Root manifest file triggers lockfile reminder

- **WHEN** the edited `file_path` is a root-level manifest file covered by the lockfile-sync reminder
- **THEN** `post-edit-advisory.sh` reports the lockfile-sync reminder, independent of whether the CRLF trigger also fired

### Requirement: Merged advisory script always exits 0

`post-edit-advisory.sh` SHALL always exit with status 0 regardless of which advisories fire, consistent with its role as a non-blocking, asynchronous notification script.

#### Scenario: Neither trigger fires

- **WHEN** the edited `file_path` matches neither the CRLF trigger nor the manifest-lockfile trigger
- **THEN** `post-edit-advisory.sh` exits 0 with no advisory emitted

#### Scenario: Both triggers fire

- **WHEN** the edited `file_path` matches both the CRLF trigger and the manifest-lockfile trigger
- **THEN** `post-edit-advisory.sh` reports both advisories and still exits 0

### Requirement: Superseded hook scripts are fully removed with every reference cleaned up

The four scripts superseded by this consolidation — `pretool-sentinel-gate.sh`, `pretool-branch-safety.sh`, `post-write-crlf-fix.sh` and `post-edit-manifest-guard.sh` — SHALL NOT return: hook wiring in `hooks/hooks.json`, tests and documentation such as `docs/hook-extension.md` SHALL use the replacement scripts.

#### Scenario: hooks.json no longer registers the superseded scripts

- **WHEN** this change is complete
- **THEN** `hooks/hooks.json` contains no `PreToolUse`/`PostToolUse` entry naming `pretool-sentinel-gate.sh`, `pretool-branch-safety.sh`, `post-write-crlf-fix.sh`, or `post-edit-manifest-guard.sh`

#### Scenario: Tests are retargeted, not left pointing at deleted scripts

- **WHEN** a test previously exercised one of the four superseded scripts (e.g. `tests/pretool-branch-safety-dedup.test.js`)
- **THEN** the test is retargeted to the merged replacement script (`pretool-git-gate.sh` or `post-edit-advisory.sh`) rather than left failing or silently removed without a replacement assertion

#### Scenario: Documentation is synced to the merged script names

- **WHEN** `docs/hook-extension.md` is checked after this change
- **THEN** it names `pretool-git-gate.sh` and `post-edit-advisory.sh` in place of the four superseded scripts, with no residual reference to the deleted filenames

### Requirement: Default-off Stop advisory hooks merge into one gated dispatcher

The three default-off async Stop hooks (`stop-completion-evidence.sh`, `stop-graduation-scan.sh`, `stop-dispatch.sh`) SHALL merge into a single async gated dispatcher `scripts/hooks/stop-advisory-dispatch.sh` that evaluates each advisory's existing enable-gate and runs only the enabled ones. `hooks/hooks.json` Stop wiring SHALL shrink accordingly (`stop-review-reminder.sh` stays separate as the sync sentinel reminder). Each merged advisory's kill-switch SHALL remain independently settable; superseded scripts SHALL be deleted with every reference (wiring, tests, docs) retargeted and no dangling filename references remaining.

#### Scenario: All-off default emits nothing

- **WHEN** none of the three advisory gates is enabled and a Stop event fires
- **THEN** `stop-advisory-dispatch.sh` exits 0 quickly with no advisory output

#### Scenario: Independent gates honored

- **WHEN** only the graduation-scan gate is enabled
- **THEN** the dispatcher runs the graduation scan and skips the other two advisories entirely

#### Scenario: No dangling references to superseded Stop scripts

- **WHEN** this change is complete
- **THEN** `hooks/hooks.json`, tests, and docs contain no reference to the three superseded Stop script filenames, and each advisory's behavior has a retargeted test
