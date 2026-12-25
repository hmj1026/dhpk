# codex-cli-flow-encoding Specification

## Purpose

Define the Codex main-flow guidance and the discovery of the curated Codex
roles.

## Requirements

### Requirement: Codex CLI receives instruction-based main-flow discipline

`codex/guidance.md` SHALL state the main-flow discipline for Codex. It SHALL name
where role ownership and mappings live, forbid naming an absent or retired agent
role, and report unavailable custom roles or CLI runtimes as not proven.

#### Scenario: Review discipline is advisory

- **WHEN** Codex completes an implementation wave
- **THEN** the guidance places an advisory review per completed wave and claims
  no hook or marker that enforces it

#### Scenario: A role or runtime is unavailable

- **WHEN** a custom role or CLI runtime is not observed
- **THEN** the guidance has it reported as `NOT_RUN`, `BLOCKED`, or
  `UNAVAILABLE`, not as a callable role

### Requirement: Generated roles are registered for Codex discovery

Each curated Codex role or skill with a declared direct-publication outcome
SHALL be discoverable after installation through its declared registration: role
files through `dhpk-setup`, skills through the native plugin. A capability-gated or shared-runner outcome SHALL remain explicit in the
coverage matrix and SHALL NOT require a native role file. Discovery for one
component type SHALL NOT prove another callable.

#### Scenario: New roles are available after installation

- **WHEN** `dhpk-setup` installs the roles after publication
- **THEN** directly published curated roles exist in the selected Codex agents
  directory
- **AND** a capability-gated `codex-reviewer` shared-runner outcome is not
  misreported as a missing native role or callable Codex-host target
