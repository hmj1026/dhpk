# harness-flow-doc-accuracy Specification

## Purpose

TBD - created by archiving change script-test-backfill-and-harness-fixes. Update Purpose after archive.

## Requirements

### Requirement: README hook-chain descriptions match the wired hooks

Shipped docs that describe the hook chain per lifecycle event — `README.md`, `README.zh-TW.md`, and `docs/hook-extension.md` — SHALL name the hooks actually wired for that event in `hooks/hooks.json`, and SHALL NOT describe a hook that a consumer must register itself as wired by default.

#### Scenario: A wired hook is described

- **WHEN** `hooks/hooks.json` wires a hook for a lifecycle event
- **THEN** the docs that describe that event's chain name it

#### Scenario: An unwired hook is described as opt-in

- **WHEN** a shipped hook such as `stop-advisory-dispatch.sh` is not in `hooks/hooks.json`
- **THEN** the docs present it as a hook that a consumer registers, not as part of the default chain
