# codex-operational-documentation Specification

## Purpose

Define bilingual, consumer-safe Codex installation and operational guidance that
keeps checkout-root validators separate from consumer-project verification.

## Requirements

### Requirement: Codex verification commands declare their working root

Current Codex installation documentation SHALL distinguish checks that run in a
consumer project from validators that run in the dhpk source checkout. Source
validators SHALL use an explicit `DHPK_ROOT` or an equivalent absolute checkout
path rather than a consumer-relative path.

#### Scenario: Source validators are run from the dhpk checkout

- **WHEN** a user checks a consumer project with a validator of the checkout
- **THEN** the documented command resolves the validator, such as
  `scripts/ci/check-codex-discovery.js`, from `DHPK_ROOT`
- **AND** the command identifies the checkout root passed to the validator

### Requirement: Current Codex operational docs match the projection roster

A current English or Traditional Chinese operational guide that states a Codex
role count SHALL state the count that `codex/agents/*.toml` and
`codex/agent-projection-manifest.json` give; historical changelog and explicitly
historical specification text MAY retain prior counts.

#### Scenario: A current guide states role counts

- **WHEN** a current guide, such as `docs/configuration*`, states a count of
  direct, hand-maintained, or generated roles
- **THEN** each current locale of that guide states the counts of the checked-in
  projection metadata

#### Scenario: The role set changes

- **WHEN** the package-owned role set or generated-role manifest changes
- **THEN** every current guide that states a role count is updated in the same
  change
- **AND** historical documents are not treated as current operational guidance

### Requirement: Bilingual current documentation remains structurally aligned

The English and Traditional Chinese current guides SHALL preserve equivalent
verification command order, path semantics, and links to the canonical
installation guide. A locale may translate prose, but it SHALL NOT change the
working-root contract or support-status claim.

#### Scenario: English and Traditional Chinese verification blocks agree

- **WHEN** the bilingual documentation parity suite runs
- **THEN** both locale files contain the same consumer/source command boundary
  and equivalent `DHPK_ROOT` form
- **AND** the suite reports the relative file when the contract drifts
