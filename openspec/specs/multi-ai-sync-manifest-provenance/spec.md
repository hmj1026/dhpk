# multi-ai-sync-manifest-provenance Specification

## Purpose

Define how multi-ai synchronization identifies parity-managed output and how
platform receipts scope ownership, installation, and validation evidence to
their own generated targets.

## Requirements

### Requirement: Codex sync manifest is required only for parity-managed agent output

`multi-ai-sync` SHALL require `.codex/agents/sync-manifest.json` only when the requested operation or an existing managed-state marker establishes that multi-ai parity apply owns the Codex agent output. The manifest SHALL identify its owner and schema version.

#### Scenario: Multi-ai parity apply owns Codex agents

- **WHEN** validation inspects Codex agent output created or managed by multi-ai parity apply
- **THEN** a missing, malformed, or ownership-mismatched sync manifest reports `FAIL`

#### Scenario: Parity receipt is valid

- **WHEN** parity-managed Codex agent output has a manifest with the expected owner, schema version, and managed entries
- **THEN** validation uses the receipt to verify managed output

### Requirement: Validation reports which installation contract was selected

The validation report SHALL state whether Codex was checked as a standard installation, parity-managed output, both, or `NOT_CONFIGURED`, and SHALL list the evidence used to select that contract.

#### Scenario: User investigates a missing manifest result

- **WHEN** validation completes for a configured Codex target
- **THEN** the report identifies the selected ownership contract and the marker or operation that selected it

### Requirement: Every generated platform surface has owner-scoped provenance

Generated `agent-plugin`, Portable Core (`dist/plugin/`), `codex-sync`, `cursor-plugin`, and `agy-plugin` outputs SHALL carry or reference a receipt that identifies the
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
receipt with the exact package bytes. This receipt SHALL NOT satisfy the
multi-ai parity-manifest requirement or establish ownership, installation,
discovery, or runtime support for a Codex, Cursor, AGY, Claude, or other
consumer target.

#### Scenario: Package receipt validates without parity ownership

- **WHEN** an OpenAI package receipt and its ZIP validate while no multi-ai
  parity operation or ownership marker is present
- **THEN** package validation reports its structural result independently and
  does not require or create `.codex/agents/sync-manifest.json`

#### Scenario: Package receipt is presented for a native target

- **WHEN** an OpenAI package receipt is presented as provenance for a
  native Codex projection
- **THEN** validation does not accept it as the target surface's ownership
  receipt or as evidence of installed consumer behavior
