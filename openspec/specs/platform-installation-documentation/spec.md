# platform-installation-documentation Specification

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

Define the bilingual installation documentation source of truth for supported Host routes, compatibility procedures, consumer validation, and unpublished marketplace preparation.

## Requirements

### Requirement: One bilingual installation guide is the documentation SSOT

The project SHALL maintain `docs/platform-installation.md` and
`docs/platform-installation.zh-TW.md` as the canonical installation and
operations guides for Codex and Cursor. Every README or explanatory document
that mentions Codex, Cursor, plugin installation, marketplace publication,
update, or rollback SHALL either contain only surface-specific context or link
to the relevant canonical section. No secondary document may publish a
contradictory command list.

#### Scenario: A user starts from the root README

- **WHEN** a user follows the Codex or Cursor installation link in
  `README.md` or `README.zh-TW.md`
- **THEN** the link reaches the canonical guide and the user can identify the
  exact surface, prerequisites, install route, verification, update, and
  rollback steps

### Requirement: Claude clean installation selects the common collection

The bilingual installation guide SHALL document `bash scripts/install.sh` as
the recommended Claude clean-install route and identify the existing
`dhpk@dhpk` marketplace plugin as the main installation. Its default selection
SHALL be the public entries in `common`. The guide SHALL state that
`minimal`, `full`, and `compat-v1` are not public selection choices and
that the retired public `--profile` option is rejected. It SHALL keep structural
generation evidence separate from fresh-session consumer discovery.

A receipt that names a retired profile SHALL retain its exact stored selection
metadata, including retired IDs, for read-only plan, uninstall, and recovery.
Updating such a receipt SHALL return `BLOCKED` before filesystem mutation.
Current common receipts and the existing unannotated structural route SHALL
retain their ordinary receipt-owned update behavior. Retired selections SHALL
not be automatically migrated or materialized.

#### Scenario: Claude clean install is documented

- **WHEN** a user follows the recommended Claude route
- **THEN** the guide identifies `dhpk@dhpk`, the `common` selection, dry-run, install, and fresh-session verification
- **AND** unobserved runtime evidence remains `NOT_RUN`

#### Scenario: A historical named-profile receipt is inspected or removed

- **WHEN** plan, uninstall, or recovery reads a receipt with a retired named profile
- **THEN** it preserves the exact stored IDs and metadata, including retired IDs, without materializing them

#### Scenario: An update targets a historical named-profile receipt

- **WHEN** update encounters a receipt for a retired named profile
- **THEN** it returns `BLOCKED` before any filesystem mutation

#### Scenario: Generic distribution writer is unavailable

- **WHEN** a reader looks for a generic `dhpk-install` write path
- **THEN** the guide marks it `BLOCKED` and `NOT_IMPLEMENTED` and routes to host-specific adapters

### Requirement: Codex installation paths are explicit and evidence-scoped

The canonical guide SHALL document the native Codex route: marketplace
installation of the Portable Core package `dist/plugin/` through
`.agents/plugins/marketplace.json` with `codex plugin marketplace add` and
`codex plugin add dhpk@dhpk`, then `$dhpk-setup` for the subagents. It SHALL
document prerequisites, exact command syntax, update and removal, discovery
verification, and the support tier. It SHALL state that the Codex project sync
is removed (ADR-0045) and point to the last release that can uninstall it.

#### Scenario: Native Codex setup is documented

- **WHEN** a user follows the Codex route in the guide
- **THEN** the route installs `dist/plugin/` and the guide gives the `$dhpk-setup` step, the update commands, and the removal commands

#### Scenario: Native Codex CLI is unavailable

- **WHEN** the user cannot run the real `codex` CLI or the marketplace route is
  not supported by that version
- **THEN** the guide marks the native result `UNAVAILABLE`/`BLOCKED` and does
  not claim installation success

#### Scenario: Runtime has not been observed

- **WHEN** package validation passes but no named-role probe ran
- **THEN** the guide labels runtime `NOT_RUN` rather than claiming PASS

### Requirement: Cursor installation is documented as unverified

The canonical guide SHALL state that this release has no supported native route
for Cursor. It SHALL describe the local package copied from `dist/plugin/` to
`~/.cursor/plugins/local` as not verified by a release gate, with its
reload, update, and removal steps, and SHALL say how to remove the retired
`dhpk-agent` and `dhpk-cursor` directories by hand.

The canonical status taxonomy SHALL be shared by all installation sections:
`PASS`, `FAIL`, `NOT_RUN`, `NOT_CONFIGURED`, `SKIP_INCOMPATIBLE`, `BLOCKED`,
and `UNAVAILABLE`. Definitions SHALL distinguish a failed applicable check,
an unexecuted check, an absent configuration, a policy-backed incompatibility,
and unavailable tooling.

#### Scenario: Cursor local package is documented

- **WHEN** a user follows the Cursor link in the guide
- **THEN** the guide gives the copy, reload, update, and removal steps and states that the route is not verified

#### Scenario: A retired Cursor package is installed

- **WHEN** a `dhpk-agent` or `dhpk-cursor` directory is still installed
- **THEN** the guide tells the user to remove it by hand

### Requirement: AGY installation and evidence boundaries are documented

The bilingual canonical guides SHALL document the native AGY route,
`agy plugin install dist/plugin`, with its update and removal commands, the
`~/.gemini/config/plugins/dhpk/` target, prerequisites, and exact verification
commands. The guides SHALL state that the custom AGY installer is removed
(ADR-0045). The guides SHALL keep package validation, `agy plugins
list`, `agy agents`, and bounded read-only Subagent runtime evidence separate,
and SHALL use `UNAVAILABLE`/`NOT_RUN` rather than claiming runtime support when
the AGY CLI is absent or the probe was not executed.

#### Scenario: The AGY CLI is unavailable

- **WHEN** a maintainer validates the package but `agy` is unavailable
- **THEN** the guide records structural evidence separately and labels consumer
  discovery `UNAVAILABLE` and runtime `NOT_RUN`

#### Scenario: The AGY target already holds files

- **WHEN** a custom AGY install or the user's own files are at the target
- **THEN** the guide instructs the user to back up the directory and move it
  away before the native install, which replaces it without a question

### Requirement: Installation docs disclose prerequisites and status vocabulary

Every installation section SHALL list required client/version/OS/tooling
assumptions, the exact evidence command or UI observation, and the meaning of
`PASS`, `NOT_RUN`, `NOT_CONFIGURED`, `SKIP_INCOMPATIBLE`, `BLOCKED`, and
`UNAVAILABLE`. A package manifest, marketplace listing, receipt, or generated
file alone SHALL never be described as a runtime consumer proof.

#### Scenario: Cursor is not installed on the maintainer host

- **WHEN** documentation is updated without a live Cursor consumer probe
- **THEN** the release evidence records the structural/package result and
  `NOT_RUN`/`UNAVAILABLE` consumer status with a rerun case

#### Scenario: Installation command changes upstream

- **WHEN** a Codex or Cursor client changes its CLI/UI install route
- **THEN** maintainers update the canonical guide first, update linked package
  READMEs, and fail the documentation drift check until all references agree

### Requirement: Bilingual installation documentation receives human review

A change to an installation route or support claim SHALL update the canonical
English and Traditional Chinese guides together. A human reviewer SHALL check
that both guides describe the same current route, that secondary guides link to
the canonical guide, and that the changed links resolve. Automated checks MAY
validate link targets and file presence; they MUST NOT gate prose wording,
headings, examples, or line snapshots.

#### Scenario: An installation route changes

- **WHEN** a route, command, or support boundary changes in the canonical guide
- **THEN** a human review confirms equivalent English and Traditional Chinese guidance and checks affected cross-links

#### Scenario: A secondary guide keeps an obsolete route

- **WHEN** a secondary guide still links to an obsolete installation command after the canonical guide changes
- **THEN** the human documentation review identifies the affected file and canonical replacement section

#### Scenario: All explanatory files link to the SSOT

- **WHEN** affected documents have current surface-specific instructions or a canonical-guide link and both language variants agree
- **THEN** human review confirms the cross-file links and language parity

### Requirement: Marketplace preparation does not retire current installation routes

The bilingual guides SHALL distinguish the portable OpenAI submission candidate from a published daily installation route. They SHALL identify the candidate as unpublished until platform publication is verified, preserve current compatibility installation instructions, and disclose that no one-time legacy-installation cutover executor has shipped. Local developer installation and static package validation MUST NOT imply platform approval or publication.

#### Scenario: A consumer follows the guide before publication

- **WHEN** the candidate has not been published in the platform directory
- **THEN** the guide describes the preparation and developer route and retains current compatibility procedures without claiming the cutover has shipped
