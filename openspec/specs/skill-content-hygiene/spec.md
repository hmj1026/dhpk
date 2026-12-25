# skill-content-hygiene Specification

## Purpose

Keep shared skill guidance single-sourced, mechanically verifiable where it
has machine-readable contracts, and readable to people who use it.

## Requirements

### Requirement: Deterministic prose rituals are script-backed

A skill or command step whose logic is fully deterministic (fixed command sequences, manifest-based detection, measurement thresholds) SHALL delegate to a script rather than restating the logic as prose. Specifically: when its runner is present, the `precommit` Skill SHALL delegate ecosystem detection and step ordering to the package-local `skills/precommit/scripts/precommit-runner.js`, with `skills/precommit/references/manual-procedure.md` as the fallback when the runner is absent; the release flow's fixed git/gh sequence SHALL run via a release-runner script; feature-verify's health probe and API-exec harness SHALL be scripts. Whether to add a test for a script follows the risk-based script testing policy.

#### Scenario: precommit prose fallback removed

- **WHEN** `skills/precommit/SKILL.md` is read after this change
- **THEN** it contains no ecosystem-detection fallback table; it is the canonical `$precommit` Skill, whose package-local `precommit-runner.js` runs with `--mode full` or `--mode fast`

#### Scenario: Release sequence scripted

- **WHEN** the release-creator flow reaches the mechanical git/gh steps
- **THEN** it invokes the release-runner script with resolved tokens; config resolution and changelog authoring remain prose/judgment

### Requirement: Skill metadata and resources retain machine-readable validation

Shared validators SHALL continue to parse skill frontmatter and check structural metadata contracts. Resource-integrity tools SHALL continue to verify that required referenced resources resolve. These checks SHALL use small fixtures for parser behavior and SHALL NOT assert the prose, headings, examples, section order, or line count of an individual skill. A `SKILL.md` over 8192 bytes SHALL fail validation unless `scripts/ci/skill-size-allowlist.json` records it, and a recorded size SHALL only shrink.

#### Scenario: Frontmatter structure is valid

- **WHEN** the skill validator reads a skill with valid frontmatter
- **THEN** it validates the machine-readable fields without enforcing a line budget

#### Scenario: An oversized SKILL.md fails

- **WHEN** a `SKILL.md` exceeds 8192 bytes and has no entry in `scripts/ci/skill-size-allowlist.json`
- **THEN** validation fails and says to move detail into `references/`

#### Scenario: Resource integrity remains enforced

- **WHEN** a shipped skill references a required resource that does not resolve
- **THEN** the shared resource-integrity validator reports the unresolved reference
