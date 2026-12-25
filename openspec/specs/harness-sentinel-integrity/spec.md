# harness-sentinel-integrity Specification

## Purpose

Keep the worker liveness marker that remains after the Sentinel retirement
consistent when a subagent stops.

## Requirements

### Requirement: SubagentStop clears the liveness marker regardless of exit status

`subagent-stop-verify.sh` SHALL remove exactly one matching entry from the `.active-fast-worker` marker whenever the SubagentStop payload identifies a `fast-worker`, `codex-worker`, or `agy-worker`, independent of exit status — liveness reflects "is a dispatch of this type still running", not success.

#### Scenario: A stopped worker clears its entry

- **WHEN** a `fast-worker` stops and `.active-fast-worker` has one matching entry
- **THEN** the hook removes that entry, and the file when it is then empty

#### Scenario: Another role leaves the marker

- **WHEN** a SubagentStop payload identifies no worker role
- **THEN** the hook leaves `.active-fast-worker` unchanged
