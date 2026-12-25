# codex-install-materialization Specification

## Purpose

Define deterministic, reversible Codex projection materialization, including
receipt reconciliation, managed-target safety, and source filtering.

## Requirements

### Requirement: Projection evidence is deterministic and reversible

Every reconciliation SHALL report source/destination paths, ownership
classification, version/schema, fingerprints, and counts for updated, skipped,
collided, and retired entries. Planning reports SHALL be JSON-serializable and
SHALL not write receipt or projection state. Provenance drift SHALL be part of
that evidence and SHALL not be hidden by a historical `current` reconciliation
record. Any explicit repair SHALL retain the existing rollback-addressable
transaction behavior and SHALL not claim success after an incomplete update.

#### Scenario: Metadata-only provenance plan preserves all state

- **WHEN** an operator requests a JSON plan for a receipt with only version or
  fingerprint drift
- **THEN** the report exposes the current and recorded provenance needed for
  remediation, adds no path delta solely for metadata drift, and the receipt,
  projection, and transaction metadata remain byte-identical

#### Scenario: Existing collision behavior is preserved

- **WHEN** provenance drift is present together with an unowned or changed
  destination collision
- **THEN** the plan remains non-current, preserves the collision, and requires
  the existing fingerprint-bound adoption flow rather than overwriting it

#### Scenario: Ignored Python bytecode is not materialized

- **WHEN** a source skill contains an ignored `__pycache__/` directory or `.pyc`
  file and the installer runs in `--copy` mode
- **THEN** no corresponding bytecode path exists in the consumer projection
- **AND** ordinary distributable files in that skill are still copied

#### Scenario: Ignored bytecode does not alter source evidence

- **WHEN** ignored bytecode is added, changed, or removed without changing
  distributable source files
- **THEN** the receipt source fingerprint remains stable
- **AND** update reconciliation does not report a source change caused only by
  that bytecode

#### Scenario: Destination ownership detects legacy bytecode

- **WHEN** a pre-remediation receipt records a managed copy whose destination
  contains ignored Python bytecode
- **THEN** ownership validation accepts the complete legacy destination
  fingerprint
- **AND** update replaces the managed destination with a clean projection
- **AND** consumer validation uses complete destination integrity so stale or
  changed bytecode cannot be treated as an equivalent projection

#### Scenario: Migration completes with collisions

- **WHEN** a migration updates managed entries but skips two unowned collisions
- **THEN** the receipt/evidence records both counts, the skipped paths, and the
  exact follow-up command

#### Scenario: Reconciliation fails midway

- **WHEN** a required source or receipt check fails before all managed entries
  are processed
- **THEN** the installer exits non-zero, reports the incomplete state, and does
  not mark the receipt as fully current

#### Scenario: Planning is read-only

- **WHEN** an operator requests a JSON plan for a stale projection
- **THEN** the report includes the complete evidence needed for an owner
  decision and the projection and receipt hashes remain unchanged
