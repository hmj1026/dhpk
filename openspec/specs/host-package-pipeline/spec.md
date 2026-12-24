# host-package-pipeline Specification

## Purpose

Assemble the Host Adapter of every compiled Host package with a Package Receipt (Cursor, AGY) in one pipeline, while each Host keeps the plan entries and compile options that define its plan fingerprint (#1242).

## Requirements

### Requirement: One pipeline assembles Host adapters

The Cursor and AGY package compile functions SHALL assemble their Host Adapter through one pipeline that owns adapter assembly (stage-root guard, render outputs, optional late-bound derived outputs). The pipeline does not publish a package; a caller that writes one into a managed projection tree does so through the artifact store. Each compile function keeps its plan entries and compile options, which differ in ways that feed the plan fingerprint (the identity of the planned outputs). Cursor takes the skill entry field list from the pipeline; AGY's plan entries carry no skill fields. The Host validator runs against the staged package whenever a stage root is provided.

#### Scenario: Validation runs only against a staged tree

- **WHEN** the adapter is validated with a stage root
- **THEN** the Host validator runs against it, and without a stage root the validator does not run

#### Scenario: Late-bound receipt

- **WHEN** a Host supplies its receipt as a derived output
- **THEN** the adapter renders it from the fingerprints of the other outputs

#### Scenario: Unknown surface is refused

- **WHEN** an adapter is requested for a surface that is not a Host package surface
- **THEN** assembly fails

### Requirement: Behavior preservation

Moving the generators onto the pipeline SHALL NOT change any byte of a generated package.

#### Scenario: Regeneration

- **WHEN** every package is regenerated from the same clean commit
- **THEN** package verification reports no difference
