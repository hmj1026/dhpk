# multi-ai-sync-manifest-provenance Specification

## Purpose

Define how platform receipts scope ownership, installation, and validation
evidence to their own generated targets.

## Requirements

### Requirement: Every generated platform surface has owner-scoped provenance

Generated `agent-plugin`, Portable Core (`dist/plugin/`), `cursor-plugin`, and `agy-plugin` outputs SHALL carry or reference a receipt that identifies the
owning generator, schema version, source commit/version, inventory digest,
selected stable IDs, public names, transformations, and output fingerprints.
A receipt for one surface SHALL not authorize mutation or parity claims for
another.

#### Scenario: Standard package receipt is valid

- **WHEN** the Agent Plugins package is generated from the current inventory
- **THEN** its provenance names the standard generator, package root, selected
  IDs, version, inventory digest, and fingerprints, and validation passes

#### Scenario: Cursor receipt is used for Codex output

- **WHEN** a Cursor receipt is presented to validate a Portable Core Codex
  projection
- **THEN** validation reports an ownership mismatch and does not claim parity

### Requirement: OpenAI submission provenance owns only its package

The `openai-submission` receipt SHALL bind only its portable package. It SHALL
identify the source version and Git commit/tree, inventory and canonical
selection digests, selected stable IDs, packaged file fingerprints, ZIP
archive digest, and extracted-file fingerprints. Validation SHALL compare the
receipt with the exact package bytes. This receipt SHALL NOT establish
ownership, installation,
discovery, or runtime support for a Codex, Cursor, AGY, Claude, or other
consumer target.

#### Scenario: Package receipt validates on its own

- **WHEN** an OpenAI package receipt and its ZIP validate with no other
  ownership record present
- **THEN** package validation reports its structural result independently

#### Scenario: Package receipt is presented for a native target

- **WHEN** an OpenAI package receipt is presented as provenance for a
  native Codex projection
- **THEN** validation does not accept it as the target surface's ownership
  receipt or as evidence of installed consumer behavior
