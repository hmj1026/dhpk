# release-version-parity Specification

## Purpose

TBD - created by archiving change harden-dhpk-release-contracts. Update Purpose after archive.

## Requirements

### Requirement: One target version governs every release surface

Release preparation SHALL establish one SemVer target `X.Y.Z`. The Claude plugin manifest, the Portable Core Codex manifest (`dist/plugin/.codex-plugin/plugin.json`), the Portable Core provenance version (`dist/plugin/provenance.json`), Codex marketplace descriptor, native AGY package manifest (`plugins/dhpk-agy/plugin.json`), AGY provenance `sourceVersion` (`plugins/dhpk-agy/provenance.json`), changelog release heading, staged package metadata, and release documentation SHALL agree with that target.

#### Scenario: One manifest drifts

- **WHEN** any version-bearing manifest differs from the target version
- **THEN** the SOURCE or PACKAGE gate fails with every mismatched file and observed value

#### Scenario: Native AGY package lags the target

- **WHEN** Claude/Codex/Agent/Cursor manifests match `X.Y.Z` but `plugins/dhpk-agy/plugin.json` or `plugins/dhpk-agy/provenance.json` still declare a previous version
- **THEN** the SOURCE or PACKAGE gate fails and names the AGY files and observed values

#### Scenario: Portable Core provenance lags the target

- **WHEN** `dist/plugin/.codex-plugin/plugin.json` matches `X.Y.Z` but the version in `dist/plugin/provenance.json` declares a previous version
- **THEN** the SOURCE or PACKAGE gate fails and names `dist/plugin/provenance.json` and the observed value

### Requirement: Branch and tag versions match the target

A standard release branch SHALL use the repository's documented release naming convention for the target version, and the published tag SHALL be exactly `vX.Y.Z` on the authorized `main` commit.

#### Scenario: Tag version disagrees with manifests

- **WHEN** the workflow receives tag `v0.31.1` but staged manifests declare `0.31.0`
- **THEN** publication fails before creating or updating the GitHub release

#### Scenario: Tag commit is not on authorized main

- **WHEN** a release tag points to a commit that is not the approved release commit on `main`
- **THEN** release governance fails and no complete release verdict is emitted

### Requirement: Version validation has check and write modes

The release preparation tool SHALL provide a non-mutating check mode and a deterministic write mode. Write mode SHALL update only declared release metadata and changelog outputs; it SHALL report every changed file. Write mode SHALL regenerate the native AGY package rather than field-patching it, the same as other native packages.

#### Scenario: Operator runs check mode

- **WHEN** release metadata drifts and check mode runs
- **THEN** it exits non-zero with a proposed correction list and does not modify files

### Requirement: Release parity is part of standard CI

The standard validation stack SHALL verify current manifest parity continuously, while the release workflow SHALL additionally verify branch, changelog, staged package, and tag parity for the target version.

#### Scenario: Pull request introduces manifest mismatch

- **WHEN** a PR changes one release manifest version without the other declared version surfaces
- **THEN** CI fails before the release workflow is reached
