# harness-component-gate Specification

## Purpose

Require a recorded justification before a harness component is added.

## Requirements

### Requirement: Adding a component requires a documented justification

`skills/flow-guide/references/component-addition-policy.md` SHALL require that a
change adding a new reviewer agent or a new hook first record, in the relevant
INDEX or hook header, why the existing components cannot cover the need.

#### Scenario: A new reviewer agent is proposed

- **WHEN** a change adds a reviewer agent
- **THEN** the relevant INDEX records why an existing reviewer cannot cover the new concern, before the agent is wired

#### Scenario: An addition lacks justification

- **WHEN** a new reviewer agent or hook is added with no recorded justification
- **THEN** the change is rejected in review
