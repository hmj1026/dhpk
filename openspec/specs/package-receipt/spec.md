# package-receipt Specification

## Purpose

Give the Package Receipt, the source and ownership record that ships with a Host package, a checked shape: the build writes it for the committed packages, and the readers that decide ownership or a fingerprint recipe from it fail closed.

## Requirements

### Requirement: One owner for the Package Receipt format

`scripts/lib/platform-provenance.js` SHALL define the `provenance.json` requirements of each receipt surface (Agent Plugin, Cursor, AGY): the fingerprint recipe marker, the schema and the package root. The AGY installed-copy ownership check and the Agent Plugin validator SHALL read these receipts through it.

#### Scenario: Foreign owner or surface

- **WHEN** an AGY receipt names the owner or the surface of another package
- **THEN** reading fails and names the mismatch

### Requirement: A surface receipt names its inventory

The surface receipt check SHALL require a SHA-256 `inventoryDigest`. When a receipt has an `installation` record, its `fingerprints.inventory` SHALL equal that digest.

#### Scenario: Installation names another inventory

- **WHEN** `installation.fingerprints.inventory` differs from `inventoryDigest`
- **THEN** the check reports the mismatch

### Requirement: The build writes a receipt for each committed package

The build SHALL write `provenance.json` into `dist/plugin/` and `dist/stacks/` with a schema and the path and SHA-256 of every other file; `dist/plugin/` also records `sourceVersion`. Verification of the `dist/plugin/` receipt SHALL fail on a missing, changed or unlisted file.

#### Scenario: A packaged file changes

- **WHEN** a file under `dist/plugin/` no longer matches its recorded digest
- **THEN** verification fails and names the file

#### Scenario: No receipt

- **WHEN** a Portable Core package holds no regular `provenance.json`
- **THEN** verification fails

### Requirement: Fail-closed reading

Reading a receipt through the owner module SHALL fail when `provenance.json` is missing or unparseable, when a required common or surface field is missing or malformed, or when a surface that requires the fingerprint recipe marker has a missing or unknown one. Unknown fields SHALL be ignored.

#### Scenario: Tampered digest

- **WHEN** an installed AGY receipt's fingerprint for a file does not match the file's content
- **THEN** the copy is classified as owned and changed, and the file is named

#### Scenario: Ownership without metadata

- **WHEN** an installed AGY copy has a valid `provenance.json` but a missing or damaged `fingerprints.json`
- **THEN** ownership is still proven and the copy is classified as owned and changed, not unowned

#### Scenario: Missing recipe marker

- **WHEN** `provenance.json` has no `fingerprintAlgorithm` on a surface that requires it
- **THEN** reading fails with the version-boundary diagnostic

#### Scenario: Installed receipt bytes change

- **WHEN** an installed AGY copy's `provenance.json` or `fingerprints.json` differs in any byte from what its receipt implies
- **THEN** the copy is classified as owned and changed
