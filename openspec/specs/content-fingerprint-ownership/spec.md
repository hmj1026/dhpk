# content-fingerprint-ownership Specification

## Purpose

Keep the digest recipes that dhpk persists and later re-computes in one implementation each, so a writer and its verifier cannot diverge, and fail closed on a persisted tree fingerprint that does not name its recipe.

## Requirements

### Requirement: Shared digest recipes have one implementation

`scripts/lib/content-fingerprint.js` SHALL expose one named function per shared recipe and SHALL NOT merge recipes whose bytes differ: tree, canonical JSON, release content-and-mode, and receipt directory entries. A writer and a verifier of such a value SHALL use that function, except the standalone publication verifier.

#### Scenario: Writer and verifier share the function

- **WHEN** the agents-skills generator writes a tree fingerprint and later verifies it
- **THEN** both values come from the shared tree function

#### Scenario: Validators without a tree fingerprint

- **WHEN** `scripts/ci/validate-distribution.js` or `scripts/ci/check-codex-discovery.js` starts to compute a tree fingerprint
- **THEN** a test fails

#### Scenario: Standalone publication verifier

- **WHEN** its JSON digest and the shared function digest the same value
- **THEN** the two results are equal

### Requirement: Persisted fingerprints are re-computed from disk

A verifier SHALL re-compute a persisted fingerprint from the files on disk and SHALL report a difference.

#### Scenario: Agent Plugin entry drifts

- **WHEN** a `fingerprints.json` skill entry no longer matches its tree
- **THEN** validation fails and names the skill

#### Scenario: Supporting-asset digests hash bytes

- **WHEN** inventory `canonical_digest` and `projection_digest` are written and verified
- **THEN** both sides hash the file bytes through the same function

### Requirement: Receipt primitives keep their public contract

`scripts/lib/harness-receipt.js` SHALL obtain its SHA-256, canonical JSON,
and directory-fingerprint behavior from the shared module and SHALL keep the
same results for its production callers and its tests.

#### Scenario: Existing receipt contract is unchanged

- **WHEN** `tests/harness-operation-receipts.test.js` and the other harness-receipt tests run
- **THEN** they pass without edits to their expected values

### Requirement: One tree recipe identifies a directory tree

Every persisted directory-tree fingerprint outside the retained sites SHALL be computed by one recipe, `tree-merkle-v1` (a per-directory Merkle digest), defined once in `scripts/lib/content-fingerprint.js`.

#### Scenario: One recipe for every site

- **WHEN** a writer and a verifier compute the fingerprint of the same directory
- **THEN** both return the same value

### Requirement: The tree recipe has one byte layout

A leaf SHALL hash `file\0` and the file bytes. A directory SHALL hash `directory\0` and, for each child in UTF-16 code-unit order of its name, the UTF-8 name, `\0`, the child's hex digest and `\0`. Modes, empty directories and the root path SHALL NOT affect the digest. A symlink SHALL hash `link\0` and its target text, only under the record-links walk policy.

#### Scenario: Prefix-colliding names are unambiguous

- **WHEN** a tree holds file `a.md` beside directory `a/` containing `b`
- **THEN** the digest is identical whether the tree is read from disk or from an in-memory file list, and differs from a tree where `a.md` and `a/b` are swapped

#### Scenario: Empty directories and modes do not contribute

- **WHEN** an empty directory is added to a tree or a file mode changes
- **THEN** the digest is unchanged

#### Scenario: Root path does not contribute

- **WHEN** the same tree is fingerprinted at two different root paths
- **THEN** both digests are equal

### Requirement: Link nodes are limited to trees that hold links

The `link\0<target text>` node SHALL be produced only by the record-links walk policy, the walk option that reads a symlink as its target text instead of refusing it. The digest SHALL depend on the target text, never on the target's content or location. Every other tree SHALL refuse symlinks unless its caller names another walk policy.

#### Scenario: Link node over target text

- **WHEN** a tree holds a symlink whose target text is `../../skills/flow-guide`
- **THEN** its node digest equals SHA-256 of `link\0../../skills/flow-guide` and is unchanged if the target's content changes

#### Scenario: Link refused outside link-holding trees

- **WHEN** a package tree, a source tree, or the baseline walk meets a symlink
- **THEN** the walk fails naming the relative path

### Requirement: Walk policy is explicit and separate from the recipe

Symlink handling, bytecode skipping and approved-root following SHALL belong to the directory walk, not to the digest. The shared walk SHALL refuse symlinks by default, and the `fingerprintPath` of `scripts/lib/content-fingerprint.js` SHALL also skip `__pycache__` and `*.pyc`. A caller that needs another policy SHALL name it.

#### Scenario: Default walk refuses symlinks

- **WHEN** the default walk meets a symlink
- **THEN** it fails naming the relative path and returns no digest

#### Scenario: Bytecode depends on the walk

- **WHEN** a tree holds a `.pyc` file
- **THEN** that `fingerprintPath` ignores it, and a walk that keeps bytecode includes it

### Requirement: Golden vectors pin the recipe

A fixture of golden vectors SHALL be checked in and consumed by the Node test. The vectors SHALL include a link node, nested directories, `a.md` beside `a/`, a name containing a supplementary character beside a name in U+E000 to U+FFFF, an empty file, binary bytes, an empty directory, and a root with no files.

#### Scenario: Vectors are reproduced from disk

- **WHEN** the Node function fingerprints each vector tree
- **THEN** it returns the recorded digest

#### Scenario: Sort order matches UTF-16 code units

- **WHEN** a directory holds names `U+10000` and `U+FFFD`
- **THEN** the recipe orders `U+10000` before `U+FFFD` and returns the recorded digest

### Requirement: Persisted tree fingerprints name their algorithm

A receipt that stores a tree fingerprint SHALL record `fingerprint_algorithm`, and an Agent Plugin package SHALL record `fingerprintAlgorithm` in `provenance.json`, with value `tree-merkle-v1`. No such record SHALL be written without the marker. `.dhpk-installed.json` SHALL carry it beside `generatorVersion` under `receiptFingerprint`.

#### Scenario: The shared projection writes a receipt

- **WHEN** the shared projection writes a receipt
- **THEN** it carries `fingerprint_algorithm: "tree-merkle-v1"`

#### Scenario: Unknown algorithm fails closed

- **WHEN** a verifier reads a package or receipt whose algorithm field holds an unrecognized value
- **THEN** verification fails and names the field and the value

### Requirement: Retained sites keep their recipes

The `scripts/lib/harness-receipt.js` directory fingerprint (which includes modes), the release artifact manifest content and mode fingerprints, the `prepare-release` rollback digest and the Claude marketplace generator comparison SHALL keep their own recipes and values.

#### Scenario: Retained sites keep their recipes

- **WHEN** the characterization tests for these four sites run
- **THEN** each returns its pinned value for the fixture

### Requirement: Legacy tree recipes do not exist

Apart from the retained sites, the repository SHALL contain exactly one persisted directory-tree recipe, `tree-merkle-v1`. `scripts/lib/content-fingerprint.js` SHALL NOT export a flat file-set recipe (`fileSetFingerprintCodeUnit`, `fileSetFingerprintLocale`, `fileSetFingerprintTerminated`) or the legacy Merkle recipe (`merkleFingerprint`). No verifier SHALL accept a value computed by a removed recipe. Tests SHALL assert pinned literal digests, not a removed recipe.

#### Scenario: Removed recipes are gone

- **WHEN** the exports of `scripts/lib/content-fingerprint.js` are listed
- **THEN** none of the removed names appears

#### Scenario: Pinned digests replace oracles

- **WHEN** the fingerprint tests run
- **THEN** each former oracle comparison asserts a literal digest, and a test fails if that digest changes

### Requirement: Persisted records without a recognized marker fail closed

A verifier SHALL fail closed when an Agent Plugin `provenance.json`, an agents-skills receipt, or a project projection receipt or manifest lacks its algorithm field or holds another value than `tree-merkle-v1`, and SHALL NOT try another recipe. The diagnostic SHALL name the field and the value or its absence, and state the 0.70.0 boundary (records from 0.69.x or later) with both remedies: upgrade through 0.69.x, or reinstall.

#### Scenario: Package without provenance fails

- **WHEN** a package verifier runs on a package whose `provenance.json` is absent or has no `fingerprintAlgorithm`
- **THEN** verification fails, names the field, and states both remediation paths

#### Scenario: Old generator version fails

- **WHEN** the agents-skills generator reads a receipt with version `1.0.0`, or the publisher reads a receipt with version `2.0.0` outside its uninstall and adopt paths
- **THEN** it fails with the version-boundary diagnostic

### Requirement: Which marker-less records are accepted

The only marker-less records that a verifier SHALL accept are the agents-skills receipt of the precondition in `agents-skills-compatibility` and, by the publisher, a `2.0.0` project receipt on uninstall or explicit adopt, and a `1.1.0`, `2.0.0` or `2.1.0` projection manifest on explicit adopt. Explicit adopt of a `2.0.0` or `2.1.0` manifest with a wrong marker SHALL fail without changing a file.

#### Scenario: Adopt refuses a wrong manifest marker

- **WHEN** explicit adopt reads a `2.0.0` or `2.1.0` project projection manifest whose `fingerprint_algorithm` is present and not `tree-merkle-v1`
- **THEN** adopt fails with `LEGACY_UNBOUND`, names the field, and changes no file

### Requirement: Read gates accept only the current generator version

The `agents-skills-package` and `project-agent-projection-publisher` generators SHALL accept only their `GENERATOR_VERSION` in their read gates, except for the publisher paths that "Which marker-less records are accepted" names.

#### Scenario: Another generator version is read

- **WHEN** one of these generators reads a receipt of another generator version that no stated precondition admits
- **THEN** it fails with the version-boundary diagnostic
