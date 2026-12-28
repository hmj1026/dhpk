# cursor-plugin-projection Specification

## Purpose

Define the dispatch contract of the `cursor-plugin` surface and the separate evidence classes for discovery and runtime. The build writes no Cursor app form (ADR-0059).

## Requirements

### Requirement: Cursor projection exposes the Provider-neutral dispatch contract

The dispatch projection of the `cursor-plugin` surface SHALL carry the same Role, authority, Effort, Transport, fallback and receipt contract as every other surface. A Cursor Host SHALL keep an explicit external target and SHALL NOT replace it with a Cursor native Model.

#### Scenario: Explicit external target

- **WHEN** a Cursor Host names a Claude Code or Codex CLI target and its policy and evidence allow it
- **THEN** the resolved target keeps that Provider and Model

#### Scenario: Denied Provider

- **WHEN** the Host policy denies the named Provider
- **THEN** resolution is `BLOCKED` without a probe

#### Scenario: Fallback is visible

- **WHEN** an explicit target is unavailable before side effects and fallback is allowed
- **THEN** the decision names the selected target and records the failed one

### Requirement: Cursor runtime evidence distinguishes projection from execution

The Cursor projection SHALL report package discovery, projection parity,
Provider availability, and actual SubAgent execution as separate evidence
classes. A valid
Cursor manifest SHALL not be treated as proof that Claude Code, Codex CLI, AGY,
or Cursor native execution is available.

#### Scenario: Static projection without runtime probe

- **WHEN** the Cursor projection validates structurally but no Provider runtime
  probe has run
- **THEN** projection validation may pass structurally but execution remains
  `NOT_RUN` or `UNAVAILABLE`

#### Scenario: Missing external runtime is explicit

- **WHEN** Cursor requests Codex CLI but the executable or authentication is
  unavailable
- **THEN** the report names the missing evidence and applies only the permitted
  fallback policy
