# consumer-post-install-validation Specification

## Applicability policy (#848/#854)

The applicable installation, structural, and package contract is the default
acceptance boundary. Native workflow, rendered discovery, context measurement,
and full Host observation are required only for an affected integration,
activation defect, or explicit native request. Required failures remain
blocking; excluded or historical `NOT_RUN`, `UNAVAILABLE`, and `BLOCKED` results
remain visible and are never synthesized as `PASS`. Ownership, compatibility,
coexistence, rollback, publication, and manual authorization requirements remain
in force.

## Purpose

Define the evidence needed to validate installed dhpk artifacts in real
consumer environments, including artifact and session identity, surface
conflicts, and optional role-specific probes.

## Requirements

### Requirement: Official Claude strict validation is consumer evidence

The consumer validation stage SHALL run `claude plugin validate <manifest> --strict` against the staged or installed Claude plugin when the official CLI is available. The result, version, command, exit code, bounded diagnostics, and normalized surface evidence SHALL be retained, and an official validation failure SHALL block consumer completion.

#### Scenario: Strict validator accepts the staged plugin

- **WHEN** the official validator exits zero for the staged plugin manifest
- **THEN** the consumer evidence records an official PASS with its normalized command, version, exit code, and continues to installed-cache checks

#### Scenario: Strict validator rejects a skill description

- **WHEN** the official validator reports a YAML/frontmatter error for any shipped skill
- **THEN** the normalized consumer verdict is BLOCKED with the affected relative paths and does not report the release complete

#### Scenario: Official CLI is unavailable

- **WHEN** the consumer environment cannot run the official Claude validator
- **THEN** normalized evidence records `NOT RUN` or the applicable unavailable state with the reason and the release cannot claim an official-validation PASS

### Requirement: Consumer checks detect stale or duplicate Codex surfaces

`scripts/ci/check-codex-discovery.js` SHALL compare the entries of a leftover
project-local Codex projection and its receipt with the native package entries,
using the discovery of `scripts/release/consumer-gate.js`. An invokable skill
name that both providers expose while `dhpk@dhpk` is enabled SHALL be `BLOCKED`
with `DUPLICATE_CODEX_PROVIDER`. A name that both sides hold with identical
content SHALL be `BLOCKED` when one provider is stale or unowned, also when the
native plugin is not enabled. The report SHALL retain the providers, paths,
fingerprints, and the integrity verdict separately from the runtime verdict.

#### Scenario: Native and leftover entries share a name

- **WHEN** the native plugin is enabled and a leftover project-local entry exposes the same invokable skill name
- **THEN** the report is `BLOCKED` with `DUPLICATE_CODEX_PROVIDER` and lists the name

#### Scenario: Native and leftover content differ

- **WHEN** a native entry and a leftover project-local entry expose the same public name with different fingerprints
- **THEN** the report retains both providers with their fingerprints

#### Scenario: A leftover entry is dangling

- **WHEN** a leftover project-local skill or agent is a dangling link
- **THEN** the integrity verdict is `BLOCKED` with redacted evidence

#### Scenario: The native plugin is not enabled

- **WHEN** an overlapping invokable skill name exists and the native plugin is not enabled
- **THEN** the name is listed as an inactive duplicate and is not a duplicate provider

#### Scenario: An identical entry is stale or unowned

- **WHEN** both sides hold a name with identical content, one provider is stale or unowned, and the native plugin is not enabled
- **THEN** the report is `BLOCKED`

#### Scenario: Activation cannot be determined

- **WHEN** the activation state is unavailable and an inactive overlapping name exists
- **THEN** the report is `WARN` with `CODEX_ACTIVATION_UNKNOWN`

### Requirement: Portable candidate consumer evidence binds exact artifact and session

Every Codex consumer session used to accept an OpenAI portable candidate SHALL
be bound to the exact delivered ZIP digest, extracted package and selection
identities, Codex version, and an observed fresh-session identifier. Evidence
SHALL record the actual probe command, discovered active sources, selected
workflow outcome, and bounded redacted diagnostics. The source checkout SHALL
be unavailable to the consumer session. A separately generated candidate,
cache presence, package-manager success, or an untyped marker SHALL NOT prove
that the delivered artifact loaded and executed.

#### Scenario: Delivered candidate runs in a fresh consumer session

- **WHEN** Codex installs the delivered portable artifact and a fresh session
  performs a declared native workflow probe
- **THEN** the receipt binds that observed session and outcome to the exact ZIP,
  package selection, and Codex version

#### Scenario: Consumer evidence omits artifact or session identity

- **WHEN** a consumer result lacks the delivered ZIP digest, package identity,
  Codex version, or observed session identifier
- **THEN** the result remains non-pass and does not establish portable-candidate
  runtime acceptance

### Requirement: Optional role configuration is separate from plugin acceptance

Acceptance of the skills-only portable plugin SHALL NOT require installed dhpk
agent TOMLs, extra rules, a role-parity manifest, or project configuration
rewrites. If an optional custom-role integration is exercised, its evidence
MUST identify the configured role and observed native dispatch result
separately from plugin acceptance; static role files or an untyped marker
cannot establish named-role loading. Explicit consumer-project policy remains
authoritative, including a requirement for independent review.

#### Scenario: Consumer has no optional dhpk role files

- **WHEN** a clean consumer has the portable plugin and native Codex
  capabilities but no dhpk role projection
- **THEN** plugin acceptance can be based on the selected native skill
  workflows without installing optional role files

#### Scenario: An exercised optional role cannot load

- **WHEN** an explicitly selected custom-role probe cannot dispatch the
  configured role
- **THEN** its separate result is non-pass and does not invalidate or replace
  the artifact-bound plugin workflow evidence

### Requirement: REQ-849-01 Default selected-surface acceptance uses installation evidence

The existing `scripts/release/consumer-gate.js` public entrypoint SHALL accept
an explicit selected installation surface and SHALL derive its default
acceptance from that surface's installation contract. Ordinary installation
acceptance MUST NOT require a model invocation or native runtime probe. The
CONSUMER report SHALL preserve installation and runtime observations
separately; an installation PASS MUST NOT rewrite runtime evidence or establish
`runtimeVerified`.

#### Scenario: Installation acceptance does not graduate support

- **WHEN** an installation contract passes while native runtime evidence is
  absent or non-passing
- **THEN** the report does not claim native runtime verification, supported
  status, or a higher support tier

### Requirement: REQ-849-02 Declared consumer requirements remain required

The consumer gate SHALL accept a bounded `dhpk.consumer-requirements.v1`
requirements document through `--requirements <JSON file>`. Every entry in
`checks` declares a required obligation. An entry MUST remain required and
BLOCKED if its surface is outside the selected adapter scope or its
capability/evidence pair is unsupported. The gate MUST NOT invoke an adapter
for an out-of-scope surface or an input-selected adapter for an unsupported
pair; a selected surface's gate-owned installation check remains independent.
Only a non-native installation-contract check with
`capability: "installation-contract"` and `evidenceKind: "contract"` MAY be
satisfied by installation evidence. Native, `activation-defect`, and
`explicit-native` requirements cannot be satisfied by installation evidence.
An out-of-scope requirement SHALL remain BLOCKED regardless of authorization.
A selected requirement without a fixed adapter or with missing prerequisites
SHALL remain BLOCKED; authorization alone SHALL NOT imply a PASS. The
supported capability map is defined by REQ-850-01.

For each declared check, the CONSUMER report SHALL retain a requirement
evidence object at `surfaceResults.<surface>.requirementEvidence.checkN`, where
`N` is the check's one-based position in the input `checks` array. That object
SHALL store the validated requirement ID in its `id` field. The acceptance
check's `evidenceRef` SHALL use the stable slot path and MUST NOT embed the
requirement ID in the path.

The fixed Host mapping SHALL be checked as part of input validation:

| Consumer surface | Host |
| --- | --- |
| `claude-core` | `claude` |
| `codex-native` | `codex` |

A requirements document that names `codex-sync`, `cursor-sync`,
`agent-plugin`, `cursor-plugin`, or `agy-plugin` SHALL be refused by that name.

The accepted trigger values are `new-host`, `loader-change`,
`role-registration-change`, `tool-mapping-change`, `activation-defect`, and
`explicit-native`. A known activation defect or explicit native request remains
required until resolved or the support scope changes explicitly. An
unrequested optional Host may be excluded with a reason; a declared check is
never silently excluded. The complete field, bound, and output contract is in
the [consumer acceptance contract](../../../docs/contracts/consumer-acceptance.md).

#### Scenario: Requirements identify one installation contract

- **WHEN** a bounded requirements file selects `claude-core` and declares a
  `contract` check for `installation-contract` with the matching Host
- **THEN** the selected adapter runs once and the requirement uses the actual
  `claude-core` installation status
- **AND** its acceptance `evidenceRef` uses
  `surfaceResults.claude-core.requirementEvidence.check1`, whose evidence
  value retains the validated input ID
- **AND** `--surface claude-core` is accepted only when it exactly matches the
  one-surface requirements scope

#### Scenario: Unsupported native check remains blocked without an adapter

- **WHEN** a selected `codex-native` check requests an unsupported native
  capability and declares authorization
- **THEN** the requirement remains BLOCKED and acceptance is BLOCKED
- **AND** the gate invokes no native adapter, even when CI or
  `DHPK_CONSUMER_PROBE_EXECUTE` is set

#### Scenario: Declared check is outside the requested adapter scope

- **WHEN** a requirements file declares a check for a surface not included in
  its selected adapter scope
- **THEN** the check remains in `requiredChecks` as BLOCKED with a scope reason
- **AND** no adapter for that surface is invoked

#### Scenario: Unsupported capability cannot pass by installation coincidence

- **WHEN** a declared check uses an unsupported capability or a mismatched
  capability/evidence kind
- **THEN** it remains required and non-passing even if an unrelated installation
  observation passed
- **AND** no arbitrary command, adapter path, executable, or model selection is
  accepted from the requirements file

### Requirement: REQ-850-01 Conditional consumer checks use fixed capability adapters

The consumer gate SHALL evaluate each declared requirement against a finite
surface, capability, and effective evidence-kind map. Every declared check
remains required. Only the existing `installation-contract`/`contract` pair
may use the selected installation record, and the gate has no other capability
adapter and no native adapter. No requirements field may select a command,
executable, adapter path, or model.

Applicability SHALL remain distinct from authorization. The `explicit-native`
trigger SHALL force effective evidence kind `native` even when the requested
kind is `contract`. Every requirement outside the installation pair SHALL
remain BLOCKED without a native call, and installation evidence cannot satisfy
a native check.

#### Scenario: Native work is not authorized

- **WHEN** a selected requirement resolves to effective evidence kind `native`
  and authorization is false
- **THEN** the requirement remains BLOCKED and no native command is invoked,
  even when CI or an inherited execute variable is present

### Requirement: REQ-849-05 Unscoped consumer acceptance follows configured local markers

When neither `--surface` nor `--requirements` supplies an explicit scope, the
consumer gate SHALL select only the surfaces configured by the repository's
local target markers. It MUST NOT infer configured scope from `PATH`, installed
CLI presence, CI, or ambient execution variables. These markers establish
configured delivery scope only; they do not establish that the corresponding
host or client is installed. An unrequested, unconfigured surface SHALL appear
in `excludedChecks` with status `NOT_CONFIGURED`, a reason naming its absent
marker, and no adapter call.
The required `scope.configuration` check is only a missing-scope result when
an unscoped run has no configured target; it is not a hidden required Host.
When any configured surface is selected, absent optional surfaces stay
excluded independently of that surface's installation result.

The default-scope marker map is owned by the [consumer acceptance contract](../../../docs/contracts/consumer-acceptance.md)
and applies the repository-local configured-scope principle in
[ADR-0002](../../../docs/adr/0002-scope-validation-to-configured-platforms.md).
An explicit `--surface` or requirements-file scope SHALL override marker
discovery and run the requested adapter. The selected adapter's result, not
marker presence, SHALL determine whether its installation prerequisites are
satisfied.

#### Scenario: Unscoped run selects configured surfaces without probing PATH

- **WHEN** the consumer gate receives neither `--surface` nor
  `--requirements`, a repository has configured-surface markers, and other
  consumer CLIs happen to be available on `PATH`
- **THEN** only surfaces whose local target markers exist are selected
- **AND** an unrequested surface without its marker is excluded as
  `NOT_CONFIGURED` with the absent-marker reason
- **AND** no adapter for that unconfigured surface runs

#### Scenario: Marker presence does not claim a client is installed

- **WHEN** a local target marker configures a consumer surface but its host
  client is unavailable
- **THEN** the configured surface remains selected
- **AND** its adapter reports the actual unavailable or missing-prerequisite
  result without treating the marker as proof of client installation

#### Scenario: Explicit scope overrides absent markers

- **WHEN** `--surface` or a requirements scope explicitly selects a surface
  whose local marker is absent
- **THEN** the requested adapter runs
- **AND** the adapter's observed result determines the required check outcome
  rather than automatic `NOT_CONFIGURED` exclusion

#### Scenario: No configured target leaves an explicit blocker

- **WHEN** an unscoped run finds none of the configured-scope markers
- **THEN** no surface adapter runs and each unconfigured optional surface is
  excluded as `NOT_CONFIGURED` with its absent-marker reason
- **AND** acceptance contains a required `scope.configuration` check with
  `surface: "consumer-scope"`, `status: "BLOCKED"`, and `evidenceRef: null`
- **AND** the gate does not return a vacuous or synthetic PASS

#### Scenario: Absent optional Host does not create a missing-scope check

- **WHEN** an unscoped run selects at least one configured surface whose
  installation check passes while another optional surface has no marker
- **THEN** the absent optional surface remains excluded as
  `NOT_CONFIGURED`
- **AND** no required Host or `scope.configuration` check is added

### Requirement: Consumer gate verifies receipt fingerprints only by tree-merkle-v1

The consumer gate SHALL compare each receipt `destination_fingerprint` with a value computed by `tree-merkle-v1`, the only algorithm a receipt may name. It SHALL keep its approved-root symlink resolution and complete (bytecode-keeping) view as walk policy. It SHALL report a receipt or native package whose algorithm field is absent or unrecognized as a failed fingerprint check that names the field and value and the 0.70.0 version boundary. It SHALL NOT verify an entry with a legacy recipe; an entry that carries the entry-level marker `fingerprint_algorithm: legacy` SHALL be reported as a failed fingerprint check for that entry. Digests of single files used for consumer identity records SHALL keep their current value.

#### Scenario: New receipt verifies

- **WHEN** the gate inspects an installation whose receipt names `tree-merkle-v1` and whose destinations are unchanged
- **THEN** every entry fingerprint matches and the result is PASS

#### Scenario: Marker-less receipt fails

- **WHEN** the gate inspects a receipt with no `fingerprint_algorithm`
- **THEN** the result is a failed fingerprint check naming the field and the version boundary

#### Scenario: Native package without provenance fails

- **WHEN** the gate inspects a native package whose `provenance.json` is missing or has no `fingerprintAlgorithm`
- **THEN** the result is a failed fingerprint check naming the field

#### Scenario: Edited destination fails

- **WHEN** a managed destination file is edited after install
- **THEN** the gate reports a fingerprint mismatch for that entry

#### Scenario: Entry-level legacy marker fails

- **WHEN** a `tree-merkle-v1` receipt holds an entry with `fingerprint_algorithm: legacy`
- **THEN** the gate reports a failed fingerprint check for that entry

#### Scenario: Unknown algorithm fails

- **WHEN** the receipt names an unrecognized algorithm
- **THEN** the gate result is a failed fingerprint check naming the field and value

#### Scenario: Identity digests keep their value

- **WHEN** the gate fingerprints a single file for a consumer identity record
- **THEN** the digest equals the value produced before this change
