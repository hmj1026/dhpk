# codex-native-publication Specification

## Purpose

Define inventory-derived native Codex publication and portable OpenAI
submission artifacts, with provenance, support tiers, and consumer evidence
bound to the artifact each gate evaluates.

## Requirements

### Requirement: Native publication contains only physical package content

The Portable Core package `dist/plugin/` and the `agent-plugin` package SHALL
contain real files for every selected skill. The `agent-plugin` package SHALL be
generated as a separate Agent Plugins artifact with a root `plugin.json`;
neither artifact may rely on parent-relative paths or symlinks that escape its
own package root. A `.codex-plugin/plugin.json` file SHALL NOT be counted as
proof of Agent Plugins conformance.

#### Scenario: Legacy Codex package remains structurally valid

- **WHEN** the Portable Core build runs
- **THEN** `dist/plugin/.codex-plugin/plugin.json` resolves its physical
  `skills/` tree and `dist/plugin/` contains zero symlinks

#### Scenario: Standard package is structurally valid

- **WHEN** the Agent Plugins generator runs for the selected `agent-plugin`
  entries
- **THEN** `plugins/dhpk-agent/plugin.json` uses the canonical schema, fixed
  `skills/` discovery, contained paths, and zero source-checkout dependencies

#### Scenario: Legacy manifest is mistaken for the standard package

- **WHEN** a release has only `.codex-plugin/plugin.json` and no valid root
  `plugin.json` for the `agent-plugin` surface
- **THEN** the standard package gate fails while the Codex result remains
  separately classified

### Requirement: Publication versions and provenance are coherent

The generated Claude, Portable Core (`dist/plugin/`), Agent Plugins, and
Cursor-native artifacts MUST use the release version assigned to their selected
surface. Each generated artifact SHALL record its source version, source commit
or tag, inventory digest, generator version, selected stable IDs, public names,
and per-surface fingerprints without secrets. A mismatch or missing owner SHALL
block only the affected publication surface and SHALL identify the exact
artifact. Release version parity SHALL read the version in
`dist/plugin/provenance.json`.

#### Scenario: Standard and legacy versions are intentionally checked

- **WHEN** the release contains both `plugins/dhpk-agent/` and `dist/plugin/`
- **THEN** release parity checks both manifests and both provenance files,
  including `dist/plugin/provenance.json`, against the same release version
  while preserving their distinct surface IDs

#### Scenario: Cursor projection drifts from canonical content

- **WHEN** a Cursor skill or agent fingerprint differs from the inventory-owned
  source without an approved adaptation rule
- **THEN** the Cursor package gate fails and reports the source ID, destination,
  and adaptation/provenance gap

### Requirement: Portable submission provenance identifies the exact candidate

An OpenAI skills-only submission candidate SHALL bind its portable manifest,
selected content, provenance receipt, and ZIP to one source and selection
identity. The provenance SHALL identify the source version and commit or tree,
inventory and selection digests, generator identity, selected stable IDs and
public names, per-file content fingerprints, and archive digest without
secrets. ZIP validation SHALL verify the extracted file identities against that
receipt. Rebuilding from unchanged inputs SHALL produce identical archive
bytes and extracted file digests. The candidate SHALL be built outside the
checkout, and its identity SHALL remain separate from the Portable Core
artifact `dist/plugin/` and its support tier.

#### Scenario: Candidate ZIP and provenance agree

- **WHEN** an OpenAI submission candidate is generated and validated
- **THEN** its manifest, provenance, ZIP digest, selected identities, and
  extracted file digests agree with the same source and selection

#### Scenario: Candidate bytes drift from their receipt

- **WHEN** the ZIP or an extracted member differs from the provenance-bound
  candidate
- **THEN** candidate validation fails with the affected artifact or member and
  does not report structural PASS

#### Scenario: Repeated generation uses unchanged inputs

- **WHEN** the same source, inventory, selection, and generator are used twice
- **THEN** both candidates have identical archive bytes and extracted file
  digests

### Requirement: Consumer proof validates the exact publication artifact

The CONSUMER gate's real `codex` CLI install probe SHALL install the exact
`dist/plugin/` publication artifact in a clean Codex environment, remove the
source checkout, and verify that the installed cache contains the expected skill
IDs as physical, discoverable files. The probe SHALL stay Experimental and
SHALL NOT block a release. A staged candidate generated separately from the
publication artifact SHALL NOT satisfy this requirement.

#### Scenario: Published package installs and discovers all native skills

- **WHEN** the exact `dist/plugin/` package is installed in a clean environment
  and the source checkout is removed
- **THEN** the installed cache contains the expected skills, zero symlinks, and
  non-empty skill entry files, and the probe reports PASS

#### Scenario: Package management succeeds but cache discovery fails

- **WHEN** Codex reports the plugin installed but one or more expected skills
  are absent, dangling, or symlink-dependent in the installed cache
- **THEN** the probe reports FAIL without blocking the release, native support
  is not graduated, and the supported project-local installer remains
  documented

#### Scenario: Codex consumer tooling is unavailable

- **WHEN** the required Codex CLI or clean-install environment is unavailable
- **THEN** the probe reports BLOCKED or UNAVAILABLE, never PASS, and native
  support remains Experimental

### Requirement: Native support graduation is explicit

Native Codex marketplace support SHALL remain Experimental for this change.
Consumer PASS is necessary evidence for a future graduation review but SHALL
NOT automatically change the public support tier. `install-codex-skills.sh`
SHALL remain the Supported Codex delivery path.

#### Scenario: Consumer PASS is available

- **WHEN** the exact `dist/plugin/` publication artifact passes the clean
  consumer probe
- **THEN** evidence records Codex install PASS and the surface becomes
  eligible for a separately approved support-graduation decision

#### Scenario: Consumer evidence is unresolved

- **WHEN** consumer proof is unavailable or fails
- **THEN** native documentation remains Experimental and directs production
  users to `install-codex-skills.sh`

### Requirement: Legacy Codex support remains an explicit compatibility tier

The project SHALL retain the current project-local `codex-sync` installer as
the Supported Codex path and the Portable Core marketplace install from
`dist/plugin/` as Experimental until separate consumer evidence and a
graduation decision exist. Adding an Agent Plugins artifact SHALL not silently
change either tier.

#### Scenario: Standard package generation passes without Codex consumer proof

- **WHEN** the generated Agent Plugins package is schema-valid but the real
  Codex CLI consumer gate is absent or unavailable
- **THEN** the report records structural PASS plus consumer `UNAVAILABLE` or
  `BLOCKED`, retains the legacy support labels, and does not graduate native
  Codex support

#### Scenario: Project-local sync remains usable during migration

- **WHEN** a consumer cannot install either marketplace artifact
- **THEN** documentation continues to provide
  `install-codex-skills.sh` with its receipt, collision, copy/symlink, update,
  and rollback semantics

### Requirement: The retired codex-native surface fails with a replacement path

From release 0.89.0 the repository SHALL NOT contain the tracked Codex native package `plugins/dhpk/`, the `codex-native` distribution surface, its generator and verifier, or `npm run gen:codex-package`. `bin/dhpk distribution codex-native` SHALL exit non-zero with an error that names `dist/plugin`. Codex installs dhpk from `dist/plugin/` (Portable Core) through `.agents/plugins/marketplace.json`.

#### Scenario: A retired command is invoked

- **WHEN** a user runs `bin/dhpk distribution codex-native` with any action
- **THEN** the command exits non-zero and its error names `dist/plugin` as the replacement

#### Scenario: Codex installs from the marketplace

- **WHEN** Codex reads `.agents/plugins/marketplace.json`
- **THEN** the `dhpk` entry sources `dist/plugin/` and no entry sources `plugins/dhpk`

### Requirement: Install status reports the retired Codex path as legacy

Install status SHALL report a Codex binding to `plugins/dhpk` as a legacy path and SHALL give a remediation that names `dist/plugin`. It SHALL NOT report that binding as a current install.

#### Scenario: Codex is bound to the retired path

- **WHEN** install status finds a Codex plugin binding whose source path is `plugins/dhpk`
- **THEN** it reports the binding as a legacy path and its remediation names `dist/plugin`
