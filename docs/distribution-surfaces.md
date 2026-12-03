# Distribution surfaces — lifecycle, publication, and host limitations

> **Languages**: **English** · [繁體中文](./distribution-surfaces.zh-TW.md)

## Acceptance applicability

Structural and package evidence may complete the applicable installation
contract while native consumer observation remains a separate, triggered
obligation. Do not promote an experimental surface or rewrite `NOT_RUN`,
`UNAVAILABLE`, or `BLOCKED` as runtime success. Ownership, provenance,
coexistence, unique discovery, rollback, and publication authorization remain
unchanged.

How dhpk decides which skills and modules reach each consumer surface
(Claude plugin, `dhpk-stacks`, Codex project-local sync, Public Plugin), and what each surface can and cannot filter.

For exact installation commands, support tiers, status vocabulary, consumer
evidence, and rollback, use the [platform installation SSOT](./platform-installation.md).
The ownership and projection decision is recorded in
[ADR-0009](adr/0009-distribution-projection-and-orchestration-ownership.md).

## OpenAI submission artifact

The skills-only OpenAI submission builder is implemented. Its artifact is a
submission candidate, not an installed or published plugin. The public listing,
consumer workflows, platform scans, and marketplace publication remain separate
acceptance states; see the [submission preparation SSOT](./openai-submission.md)
for commands and the current release checklist.

Default retained Host builders use the same common entries and their bundled
child resources. Their Host-specific rows remain separate from the public
submission catalog. Cursor references the Agent-owned common entries. Physical
package membership is recorded in generated metadata, not maintained as another
count table here; it does not prove consumer discovery.
Standalone selections retain their existing selection rules; publication profile
flags are retired.

`bin/dhpk distribution openai-submission` produces a skills-only portable
package from the [accepted marketplace catalog](contracts/marketplace-catalog.md).
It uses root `plugin.json`, the public owners under `skills/`, and their
contained child resources. Host-only and withdrawn skills are excluded.

The manifest is rendered from `manifests/listing-metadata.json` (listing
metadata under `extensions["com.openai"].interface`) and the `package.json`
version; `--manifest` is an optional override that must carry the same
version. Use a clean source checkout and an output
directory outside the checkout when comparing repeated builds:

```bash
bin/dhpk distribution openai-submission generate --output /tmp/dhpk-openai-artifact --json
bin/dhpk distribution openai-submission validate --output /tmp/dhpk-openai-artifact --json
bin/dhpk distribution openai-submission verify --output /tmp/dhpk-openai-artifact --json
```

Generation validates the complete catalog before publishing `package.zip`
and its `provenance.json` sidecar. The sidecar binds source identity, selection,
archive digest and extracted file fingerprints. Replacing an output requires
a valid owner receipt: the two-file output must contain a structurally valid ZIP
and a sidecar with the expected schema, surface, archive digest and extracted
fingerprints matching that ZIP. Invalid inputs leave the previous artifact intact.
Partial `--profile`, `--skill` and `--standalone` selections are unsupported.

`PASS` from these commands records local structural evidence. Consumer
execution, official scans, portal submission and public publication remain
separate evidence states. The static catalog ceilings in
`manifests/discovery-budgets.json` likewise do not establish rendered consumer
discovery or token-budget acceptance.

## Lifecycle model

Every consumer-reachable skill and module carries exactly one lifecycle in
`manifests/distribution-inventory.json`:

| Lifecycle | Meaning |
|---|---|
| `promoted` | Broadly applicable core workflow skill. |
| `optional` | Opt-in stack-module skill or the module itself. |
| `experimental` | Not yet host-verified for its target surface (currently unused — no skill needs it yet). |
| `deprecated` | Removed from promoted publication; canonical source and migration guidance remain during a compatibility window (see [Two-stage deprecation](#two-stage-deprecation)). |

Each entry also declares its publication `surfaces`: `claude-core`,
`claude-module`, `codex-sync` (the supported `install-codex-skills.sh` path),
`codex-native` (the experimental marketplace package — see
[ADR-0006](adr/0006-codex-native-publication-artifact.md)
and [Codex native plugin package](#codex-native-plugin-package)
below), `agent-plugin`, `cursor-plugin`, `agy-plugin`, and `cursor-sync` (the
supported `install-cursor-harness.sh` project-local path). `agent-plugin`,
`cursor-plugin`, and `agy-plugin` identify the generated Agent Plugin, Cursor,
and AGY publication packages; their shared portable skill ownership and Cursor-native overlay
rules are defined below. `cursor-sync` is the Codex analog for consumer
`.cursor/` files.

Directory placement and README prose are not authoritative — the checked-in
inventory is. `scripts/ci/gen-distribution-inventory.js --write` bootstraps a
missing inventory or updates an existing v1 inventory for recognized canonical
skills (root `skills/` → `promoted`/`claude-core`, `modules/*/skills/` →
`optional`/`claude-module`, `codex-sync` added wherever `codex/skills/` already
mirrors the entry). An existing v2 inventory is curated policy: `--write`
returns nonzero before the atomic file-replacement step and leaves its bytes
unchanged. Use `--refresh-supporting-digests` for digest-only updates; intentional
v2 membership changes require a reviewed inventory edit or reconciliation
workflow. A canonical path outside the two recognized shapes fails closed and
reports the unclassified path instead of guessing ownership or surface policy.
`scripts/ci/validate-distribution.js` reconciles the checked-in file against
canonical packages, the module catalog, and per-skill Codex metadata
(`skills/<name>/agents/openai.yaml`).

The same inventory also owns Codex projection support files through
`supporting_assets`. Each mapping declares a repository source and a safe
project-local destination below `.codex/`; the installer records every materialized
file in `.dhpk-installed.json`, and `codex-runtime` validation checks that generated
agent references resolve from a clean consumer projection. This keeps review traps,
contracts, and execution policy available to Codex without carrying Claude-only
plugin-root or lifecycle mechanics into the generated TOML.

## Projection contract and rollback

Every migrated publication surface follows one direction of ownership:

```text
inventory projection_contract
  -> compileDistribution (pure immutable plan)
  -> surface adapter renders planned output only
  -> ProjectionArtifactStore stages and atomically publishes
  -> verifyDistribution(stage) returns plan/artifact-bound evidence
```

`manifests/distribution-inventory.json` owns selection, lifecycle, surface
membership, physical owner, transform, destination, verification stages, and
symlink policy. Adapters render consumer-native bytes and observe results only:
they cannot select extra entries, write files, re-own an artifact, or promote a
support tier. `ProjectionArtifactStore` is the sole writer for managed
projection trees. A failed staged write or validation leaves the previously
accepted artifact untouched; rollback uses the same CLI/store path rather than
editing generated files or canonical sources in place. The store's guarantees end
at activation verification: writes into the existing tree after verification and
before the previous-tree backup is removed are not detected and may be lost, and
there is no lock against external writers. Do not edit a projection while a sync
runs.

Symlink policy is closed and fail-closed: `forbid`, `contained-relative`, or
`declared-source-relative`. The default is `forbid`; a contained link must stay
inside its artifact owner, while a declared-source-relative link must be
relative, plan-declared, owned by the destination root, and resolve inside the
plan-bound canonical source root. The retained `codex-sync` and `cursor-sync`
compatibility routes may use the latter. Absolute or undeclared links are rejected.

Verification is stage-bound. `structural` and `package` `PASS` prove only the
checked artifact/package claims; `consumer-runtime` requires a real consumer
probe. A structural or package pass never graduates an experimental surface or
claims runtime support. Evidence verdicts remain the closed vocabulary
`PASS`, `FAIL`, `NOT_RUN`, `NOT_CONFIGURED`, `SKIP_INCOMPATIBLE`, `BLOCKED`, and
`UNAVAILABLE`.

## Published Packages and on-demand builds

Three Published Packages are committed (plus the `dhpk-stacks` companion), per
[ADR-0041](adr/0041-instruction-only-directory-plugin.md); under
[ADR-0040](adr/0040-two-published-packages.md) every other Host package is
built on demand. Do not enable both `dhpk` (Full Plugin) and
`dhpk-lite` (Directory Plugin) in the same Claude session because their skills
and subagents overlap.

| Package | Location | Audience | Acquire |
| --- | --- | --- | --- |
| Full Plugin (`dhpk`) | `dist/plugin` (Portable Core; `dist/claude-marketplace/package` until retirement) | Claude Code (Repository Marketplace) | `/plugin install dhpk@dhpk` |
| `dhpk-stacks` | `dist/stacks` (`dist/claude-marketplace/stacks-package` until retirement) | Claude Code; requires the Full Plugin | `/plugin install dhpk-stacks@dhpk` |
| Directory Plugin (`dhpk-lite`) | `dist/claude-directory/package` | Claude Code (Official Plugin Directory, instruction-only) | Official Claude Plugin Directory (`dhpk-lite`) |
| Public Plugin (`dhpk`) | `dist/plugin` for `codex plugin add`; the directory submission still uses `plugins/dhpk` until retirement | Codex and ChatGPT Work | Public Plugins Directory, or `codex plugin add dhpk@dhpk` |
| `dhpk-agent` | `dist/on-demand/dhpk-agent` | Agent Plugins 1.0.0 clients | Release archive, or `bin/dhpk distribution build agent-plugin` |
| `dhpk-cursor` | `dist/on-demand/dhpk-cursor` | Cursor | Release archive, or `bin/dhpk distribution build cursor-plugin` |
| `dhpk-agy` | `dist/on-demand/dhpk-agy` | AGY | Release archive, or `bin/dhpk distribution build agy-plugin` |

`dist/on-demand/` is ignored by Git. The release workflow builds the three
on-demand packages and attaches `dhpk-agent`, `dhpk-cursor`, and `dhpk-agy`
archives to each GitHub Release. Host surfaces stay independent: a Cursor or AGY
build never changes the Published Packages.

### Portable Core package (maintainers)

[ADR-0045](adr/0045-one-portable-core-with-per-host-extensions.md) adds
`dist/plugin/` (one shared `skills/` with a manifest per Host and the
`com.anthropic.claude-code/` and `com.cursor/` extension directories) and
`dist/stacks/`. Both are committed and written only by `npm run build`, in one
pass; `npm run build -- --check` fails on drift and `npm run build:parity`
compares them with the packages above. The Cursor root marketplace
(`.cursor-plugin/marketplace.json`) already sources `./dist/plugin`. The Claude
marketplace entries (`dhpk`, `dhpk-stacks`) source `./dist/plugin` and
`./dist/stacks`. The Codex entry
(`.agents/plugins/marketplace.json`) sources `./dist/plugin` as well; the Cursor probe is `scripts/release/portable-core-cursor-probe.js`. The
older trees stay in place until the retirement change.

Cursor CLI does not load plugin rules (the Cursor IDE does), so the build embeds
a subset of `rules/execution-policy-kernel.md` (the "Safety and authorization",
"Completion boundary", and "Evidence snapshots" sections, plus a pointer to the
full `execution-policy.mdc`) at the end of every `com.cursor/agents/*.md` body
under a generated `dhpk:rule-kernel` marker section. The build fails if an
allowlisted heading disappears. Edit the kernel source, never the section.

## Standard Agent Plugin and Cursor native ownership

The platform capability matrix gives identical portable skills one physical
publication owner: `dist/on-demand/dhpk-agent/skills/`. The standard Agent Plugin owns
that generated tree, while `dist/on-demand/dhpk-cursor/` contains only Cursor-native
rules, agents, hooks, and variables by default. Cursor provenance
records the shared stable IDs and `dist/on-demand/dhpk-agent/skills/` source; it does not
create a second `skills/` tree. A Cursor-specific copy is allowed only when an
explicit matrix row uses `projection_mode: overlay`, names the stable IDs, and
records its transform, fallback, and independent fingerprint. Update and
rollback therefore have one owner for shared portable skills and a separate
owner for Cursor-native files.

The project-local `.agents/skills` compatibility projection is a generated
adapter over that same canonical selection. The retained no-argument wrapper
supports an in-checkout compatibility tree; the external project route emits
Cursor/Codex directory-shaped `<name>/SKILL.md` packages and Antigravity direct
`<name>.md` adapters under one receipt-owned root. Its sole lifecycle receipt is
`.agents/.dhpk-installed.json`; Claude, when selected, receives a symlink
discovery adapter at `.claude/skills/<name>` that points to the generated
artifact, except for a Skill Identity that the enabled official `dhpk@dhpk`
plugin already provides, which keeps its selection but publishes no project
binding ([ADR-0039](adr/0039-claude-plugin-provision-gates-project-bindings.md)).
Claude-bound skills use the structured sibling tree under
`.agents/claude-skills`; the portable tree at `.agents/skills` keeps metadata
values as strings. Codex and Cursor project-local installers also write
receipt-owned physical skill trees and serialize non-string `metadata` values
as JSON text in YAML string scalars. These installed projections leave the
canonical source tree unchanged, and their receipts bind raw source
fingerprints separately from transformed destination fingerprints. AGY files
are self-contained by default, and sibling package references require a
passing consumer probe. It does not re-home canonical skills and it does not
make `.agents/agents` or `.agents/rules` official paths: Codex, Cursor, and AGY
keep their documented platform-native agent/rule projections.

## Claude publication and source ownership

The source checkout is the authoring tree. `scripts/ci/gen-claude-manifest.js`
derives its registered skill roots from the inventory; these roots do not
represent the installed discovery catalog. The main `dhpk@dhpk` marketplace
entry points to the Full Plugin at `dist/claude-marketplace/package` and the
`dhpk-stacks@dhpk` entry to `dist/claude-marketplace/stacks-package`, both
generated by `scripts/ci/gen-claude-marketplace-package.js` from the shared
catalog. Call Full Plugin skills as `/dhpk:<skill-name>`. Stack skills and
modules live in `dhpk-stacks`.

The instruction-only Directory Plugin (`dhpk-lite`) lives at
`dist/claude-directory/package` and is derived deterministically from the Full
Plugin with no `hooks/`, `scripts/`, `manifests/`, `userConfig`, `agents/INDEX.md`, or
external CLI agents (every catalog skill, plus the agents that need no external CLI). The 6 script-backed skills run via
`references/manual-procedure.md` (`mode: manual`), nested Specialist Reference
entry files are normalized to `REFERENCE.md` without frontmatter, and
`skill-next-map.json` is relocated to the package root. Call Directory Plugin
skills as `/dhpk-lite:<skill-name>`. Do not enable `dhpk` and `dhpk-lite` in
the same session.

The catalog owns the common public entries, folded branches/references, and
necessary Host support. Canonical totals and physical directory counts are
separate scopes and do not prove native discovery. See the
[catalog contract](./contracts/marketplace-catalog.md) and
[installation guide](./platform-installation.md).

Retirement rows remain diagnostic ledger entries rather than installed aliases;
see [retirement guidance](./skill-platform-migration.md#alias-free-retirement-ledger-0470).

## Claude userConfig metadata candidate and rollback

`scripts/ci/gen-claude-user-config.js` generates compact descriptions from
`manifests/claude-user-config-metadata.json`. It preserves the characterized
keys, types, defaults, validation-related fields, aliases, and module behavior;
the only active-manifest field it changes is description text. Guidance remains
in the canonical documentation and skills referenced by each compact pointer.

The checked-in `.claude-plugin/plugin.json` remains the legacy rollback path
until the focused contract, pointer, schema, behavior, deterministic-generation,
and consumer gates pass. Inspect a candidate without enabling it with:

```bash
node scripts/ci/gen-claude-user-config.js
node scripts/ci/gen-claude-user-config.js --check
```

Activation is explicit and gated by `DHPK_ENABLE_COMPACT_USER_CONFIG=1`; rollback
uses `--rollback` and the rollback snapshot
`manifests/claude-user-config-legacy.json` (version 0.43.0). The `claude-user-config`
category is measured separately from skill discovery, profile bundles, agents,
commands, and runtime activation. Byte/word/token reduction is structural
metadata evidence only. If the exact configured Claude probe cannot bind the
enabled `dhpk@dhpk` records from `claude plugin list --json` to the generated
manifest fingerprint, its result remains non-pass with a resume command.
The probe reads each applicable installation's `.claude-plugin/plugin.json`,
using `readFromFolder` when declared and otherwise `installPath`. Duplicate
records for one root are checked once; every distinct applicable root must
match. `PASS` describes installed-manifest binding only; no live context
reduction is claimed. Inventory fields follow the
[Claude plugin CLI reference](https://code.claude.com/docs/en/plugins/cli-reference#json-output).

## Host limitation: directory roots, not per-skill filtering

Claude Code's plugin manifest registers skill **directories**, not
individual skills — there is no field to list "these specific skills under
this directory" or to hide one skill's description while still loading its
siblings.

Consequences:

- **A skill cannot be individually hidden.** A deprecated skill's description
  remains discoverable to the host while any sibling under the same root is
  registered, even though the distribution inventory no longer classifies it as
  promoted.
- **A whole root can still disappear.** If every skill under a root becomes
  deprecated, `generateClaudeSkillRoots()` drops that root entirely — this is
  the one case where Claude's registration surface actually shrinks.
- **Stack skills are not gated by module selection.** They ship as top-level
  skills in `dhpk-stacks`; the `modules` setting controls only which modules'
  hooks and guidance activate.

This means `generatedSkillIds` (the inventory-derived "should be promoted"
set used for counts and validation in task 4) is a documentation and
count-scoping construct, not a claim about what the Claude host actually
lists. `scripts/ci/gen-claude-manifest.js --check` verifies the directory-root
set only; it cannot and does not assert per-skill hiding.

## Common selection and historical receipt compatibility

`manifests/install-profiles.json` owns the internal `common` collection. Main
publication uses the existing shared catalog and marketplace identity; it does
not create another common variant. Public `--profile` flags and tracked
minimal/full/compat-v1 artifacts are retired. Standalone generation with an
explicit `--out`, validated additive skill overlays, and module presets remain
available through their existing owners.

The formal Codex native package has a separate active `codex-native` profile
that records the exact public catalog skill IDs physically published by that package.
Native generation and release staging both require this explicit selection;
omitting it fails closed. This package provenance profile does not change the
`common` default used by the other installation surfaces. A legacy native
receipt with nested `compat-v1` identity remains recognizable only when its
selected IDs and ownership metadata match the same exact Codex package.

Historical named-profile receipts preserve their exact stored IDs, including
retired entries, for read, plan, uninstall, and recovery. Update is `BLOCKED`
before any filesystem mutation. Unannotated older receipts retain the existing
structural migration route; current receipts retain ordinary updates. No generic
live migration writer is introduced.

Receipts retain selection identity, owned roots, fingerprints, and Host support
metadata. Structural, installation, optional budget research, and native runtime
evidence remain separate. Native/model/GUI observations run for a corresponding
integration change or explicit request; unavailable or unexecuted results stay
non-pass. Installation commands and recovery detail belong to the
[installation guide](./platform-installation.md).

## Two-stage deprecation

1. Change the skill's lifecycle to `deprecated` in the distribution
   inventory, and add a `deprecation` object with the compatibility-window
   metadata `validateDistributionInventory()` requires for any `deprecated`
   entry:

   ```json
   {
     "id": "old-skill",
     "path": "skills/old-skill",
     "lifecycle": "deprecated",
     "surfaces": ["claude-core"],
     "deprecation": {
       "since": "2026-07-27",
       "compatibilityWindowEnds": "2026-10-27",
       "migrationNote": "Use new-skill instead; see docs/... for the mapping."
     }
   }
   ```

   All three `deprecation` fields (`since`, `compatibilityWindowEnds`,
   `migrationNote`) are mandatory once `lifecycle` is `deprecated` —
   `scripts/ci/validate-distribution.js` fails otherwise. The skill is
   immediately excluded from `generatedSkillIds` (promoted counts and the
   deprecated-leak validation in `validateDistributionInventory()`), while its
   canonical `SKILL.md`, references, and scripts remain untouched on disk and
   (subject to the host limitation above) may still be visible under a shared
   directory root.
2. After `compatibilityWindowEnds` has passed and a repository reference scan
   confirms nothing still points at the deprecated skill, a later reviewed
   change deletes the canonical source. `validateDistributionInventory` has no
   automatic timer — the window and reference-scan gate are enforced by human
   review of that later change, not by this repository's CI; the recorded
   `compatibilityWindowEnds` date is the human-readable gate a reviewer checks
   before approving that deletion.

### Never-activated exemption

A package that was never activated on any published surface skips both stages
and may be removed in a single reviewed change. A package qualifies only when
all three hold:

- the shipped hook manifest (`hooks/hooks.json`) declares no runtime
  registration for it,
- it ships disabled by default, and
- activation requires a documented manual consumer step.

The exempting change must record two evidence artifacts: a passing repository
reference scan, and a migration note naming any local consumer data the
deletion orphans. A package that the hook manifest registers, or that ships
enabled, does not qualify — the two-stage process above applies.

Like the compatibility window, this is a human review gate; no CI check
evaluates the three preconditions.

## Codex native plugin package

The native Codex marketplace package is a tracked, physical publication
artifact at `plugins/dhpk/`, generated by `bin/dhpk distribution codex-native generate`
from the active `codex-native` named profile — not an implicit compatibility
fallback or `lifecycle=promoted` — via `materializeNativePackage()` in
`scripts/lib/codex-native-package.js`. It is committed as part of a release
(see [ADR-0006](adr/0006-codex-native-publication-artifact.md)),
never generated fresh at install time.

**One Public Plugin tree.** The package is the Public Plugin tree: the same
skills, `plugin.json`, and `.codex-plugin/plugin.json` bytes as the OpenAI
submission ZIP (`scripts/lib/public-plugin-tree.js` builds both). Its skill set
is the public catalog (public entries and their bundled children) with no
Host-only skills; only `provenance.json`, `fingerprints.json`, and the README
files are native-package additions. `node scripts/ci/verify-platform-packages.js
--surface public-plugin` builds the tree from sources and fails when this
directory differs from it.

**Native package membership.** The inventory owns native package membership.
Flow Drive is a portable task/help instruction directory and owns no transport,
context, adapter, or runner runtime. Shared CLI dispatch support is maintained
under `scripts/cli-dispatch/` and included in native-agent packages through the
supporting-asset closure. The standalone `cli-transport` and
`cli-dispatch-context` entries retire in 0.66.2. Package
generation/provenance and actual Host discovery remain separate gates.
`codex-sync` and `codex-native` are separately published and acquired surfaces
with independent acquisition/update/verification contracts — adding an
invokable skill to one does not add it to the other. `codex-sync` is the
supported, canonical daily-use route. `codex-native` remains experimental and
must be tested only in a disposable isolated `CODEX_HOME` with no project-local
projection; runtime activation of the two surfaces is mutually exclusive.

When both surfaces expose the same public name, the consumer gate records both
source paths, versions, fingerprints, and receipt ownership. Artifact integrity
and runtime activation are separate judgments: the release integrity matrix
returns `PASS` for identical fingerprints with valid provenance, while stale,
unowned, conflicting, or precedence-invalid content follows its existing
integrity rules. Independently, `check-codex-discovery` returns runtime
`BLOCKED` with `reasonCode: DUPLICATE_CODEX_PROVIDER` for an overlapping
invokable public name across project and native surfaces only when the native
Codex plugin (`dhpk@dhpk`) is actually enabled, even when the fingerprints
match — package/artifact presence under `--native-root` alone is not treated
as an active runtime provider. It reports those names as
`duplicateInvokableNames`; an overlapping-but-inactive name is reported
separately as `inactiveDuplicateInvokableNames` and does not block. Precedence
cannot make an overlapping invokable runtime `WARN` or `PASS`.

For the executable duplicate-discovery check and its read-only remediation
steps, use [Check for duplicate Codex discovery](./platform-installation.md#check-for-duplicate-codex-discovery)
in the platform installation SSOT.

**Structural safety.** `plugins/dhpk/.codex-plugin/plugin.json` resolves its
skills via `./skills/` to the physical `plugins/dhpk/skills/` tree with zero
symlinks, and the package carries no hooks.
The Codex marketplace entry in `.agents/plugins/marketplace.json` carries only
documented fields and no per-entry `version`. This closes the two concrete failure
shapes behind issue #88 (the symlink-dependent `codex/skills/` mirror and the
parent-relative `../../codex/skills/` wrapper escape); both are enforced by
`validateNativeCandidate()` and pinned by
`tests/codex-native-package-validate.test.js`, which now asserts the
opposite of its original RED state: production manifests must PASS
structural validation, and docs must still say "experimental" (see
"Experimental status, not automatic graduation" below).

**Three independent release gates** validate the exact tracked artifact
(never a disposable temp candidate):
- SOURCE — the distribution inventory and canonical sources
  (`scripts/ci/validate-distribution.js`).
- PACKAGE — the tracked `plugins/dhpk/` artifact's layout, structural safety,
  version parity (including `provenance.json`), and deterministic-generation
  drift (`scripts/release/package-gate.js`, `bin/dhpk distribution codex-native verify`).
  When a shallow checkout lacks the provenance history required by `verify`, the
  command reports `BLOCKED` with exit code 1. Run `git fetch --unshallow` and
  repeat verification.
- CONSUMER — installs the exact tracked artifact via the real `codex` CLI
  into a sandboxed `CODEX_HOME`, deletes the source checkout, and verifies
  the installed cache contains exactly the allowlisted native skills as
  physical files (`scripts/release/consumer-gate.js`,
  `tests/codex-native-install-smoke.test.js`). Reported `UNAVAILABLE` — never
  `PASS` — when the `codex` CLI is absent; a missing or failed native probe
  never fails the supported-tier (Claude/`codex-sync`) verdict.

Every tracked skill's `plugins/dhpk/fingerprints.json` (keyed by public name) and
`plugins/dhpk/provenance.json` (source version, source commit, inventory
digest, generator version, selected stable skill IDs, and selected public names) let a reviewer audit exactly
what a release ships without secrets.

**Experimental status, not automatic graduation.** A structural PASS and a
real CONSUMER PASS are necessary evidence, not sufficient by themselves.
Native Codex marketplace support remains **experimental** until a later,
separately approved graduation decision — this document, `README.md`, and
`plugins/dhpk/README.md` continue to say so, and
`tests/codex-native-package-validate.test.js` fails loudly if that labeling
is silently dropped. The supported Codex delivery path remains
`scripts/hooks/install-codex-skills.sh`, a separate project-local sync
contract unaffected by this package (see its own tests in
`tests/install-codex-skills.test.js` for copy/symlink/update/version-fingerprint
coverage). The shell entries only parse options and exec the JS installer; a
standalone `harness-setup` package carries that installer as readable source
modules (the entry `scripts/lib/install-adapters/codex-cli.js` and its require
closure, each at most 256 KiB) under the skill's own `scripts/lib/`, with no
generated bundle (`scripts/lib/installer-modules.js`, checked by
`npm run check:installer-modules`).

**Hardened distribution evidence.** The installer contract and terminology are
defined in [basic operations](basic-operations.md#sync-codex-cli-content). A
handoff records the schema-v3 receipt summary
(created, updated, migrated, preserved, collision, pruned, and orphaned counts), the
canonical/mirror fingerprints emitted by `validate-openai-metadata.js`, and
any duplicate-surface evidence from `consumer-gate.js`. The repeatable
verification set is:

```text
node tests/install-codex-skills.test.js
node tests/install-shell-entry-parity.test.js
node tests/installer-modules.test.js
node tests/validate-openai-metadata.test.js
node tests/consumer-gate-cli.test.js
node scripts/ci/validate-openai-metadata.js --root .
node scripts/release/consumer-gate.js --version <version> --repo-root .
node tests/run-all.js
openspec validate <change> --strict --no-interactive
```

The installer and consumer checks run against temporary projects (including
shell-special paths); repository validators, the full suite, and OpenSpec
checks run against the checkout. Durable release evidence keeps absolute
private paths out.

## Temporary files the tools leave on purpose (#1323)

Product scripts clean up after themselves except where the file is evidence
the user is told to read:

- `bin/dhpk distribution <surface> preview` without `--output` writes the
  preview under a fresh `dhpk-preview-output-*` directory in `TMPDIR` and
  reports its path as `output`. A successful preview is kept for inspection and
  is the caller's to delete; a failed preview removes the directory. Pass
  `--output` to choose the location.
- `scripts/release/source-gate.js` and `package-gate.js` (via
  `scripts/lib/gate-runner.js`) write a failed step's full output to a
  `dhpk-gate-*` directory in `TMPDIR` and cite it as
  `[full output: <dir>/NN-step.log]` in the failure reason. Passing gates
  create nothing.
- The CLI dispatch request file and the `release-verify.sh` dry-run rehearsal
  directory are never kept: the transport runner removes the request after
  reading it, and `release-verify.sh` removes its scratch copy on every exit.
