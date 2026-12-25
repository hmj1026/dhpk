# agy-foreign-checkout-diagnostic Specification

## Purpose

Define read-only ownership diagnostics for AGY targets that cannot be safely
treated as receipt-owned package installations.

## Requirements

### Requirement: AGY target inspection is read-only and machine-readable

`dhpk-install agy-plugin status` SHALL inspect the canonical and legacy AGY
targets without creating directories, copying files, changing receipts, or
invoking AGY. With `--json`, the result MUST give the classification of the
surface and of each candidate, and `mutation.performed: false`.

#### Scenario: Status inspects a foreign target

- **WHEN** an operator runs `dhpk-install agy-plugin status --json` against an
  existing target
- **THEN** the command reports the classification and leaves the target and its
  receipt byte-identical

### Requirement: Foreign Git checkouts are classified fail-closed

Inspection SHALL classify a physical `.git` marker without a valid receipt
owned by the `agy-plugin` surface as `FOREIGN_CHECKOUT` and `BLOCKED`. The
candidate report MUST include receipt presence and validity.

#### Scenario: Foreign checkout has no receipt

- **WHEN** the target contains `.git/` and no valid `provenance.json`
- **THEN** the report is `BLOCKED` with classification `FOREIGN_CHECKOUT` and
  does not claim AGY ownership

#### Scenario: Receipt-owned target is not foreign merely because it has Git

- **WHEN** the target contains `.git/` but its valid `agy-plugin` receipt and
  fingerprints match the installed package
- **THEN** inspection reports the receipt-owned state rather than
  `FOREIGN_CHECKOUT`

### Requirement: Ownership evidence covers only what the receipt records

Inspection SHALL verify the paths recorded in the installed receipt and its
metadata against that receipt. It MUST NOT follow target symlinks or recursively
enumerate target-only trees.

#### Scenario: An owned file was modified or removed

- **WHEN** a receipt-owned target file or the receipt metadata is modified or
  missing
- **THEN** inspection reports `BLOCKED` with classification `MODIFIED_MANAGED`

#### Scenario: Target path is symlinked

- **WHEN** a receipt-owned target path or one of its ancestors is a symlink
- **THEN** that path is reported as unsafe and inspection does not read bytes
  through the link

### Requirement: Blocked reports provide an explicit owner action

The report SHALL give a remediation when inspection cannot establish a clean
receipt-owned target, directing the owner to inspect or move the target before a
clean install. The diagnostic SHALL NOT offer an automatic adoption or overwrite
command.

#### Scenario: Operator receives foreign-checkout guidance

- **WHEN** classification is `FOREIGN_CHECKOUT`
- **THEN** the remediation requires an owner action on the target, while
  `mutation.performed` remains false
