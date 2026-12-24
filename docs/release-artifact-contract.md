# Release artifact contract

This page owns release-manifest identity and consumer probe scheduling.
Development cost comparisons and rollout observations belong in local
`docs/evidence/` records.

## Data flow

The release workflow follows one explicit identity chain:

`tag checkout → SOURCE/PACKAGE gates → trusted artifact manifest → immutable GitHub Release → manifest download → exact target/provenance/bytes/modes verification → consumer evidence`

Before the manifest, the `native-routes` stage of `release-verify.sh` requires
`PASS` for `codex`, `cursor`, and `agy` in
`manifests/native-route-evidence.json` (`native-route-gate.js`) and a committed
package that matches its source (`build.js --check`). A record dated more than
30 days ago fails; `node scripts/maintainer/native-route-probe.js --host <host> --write`
writes a new one.

The manifest (`dhpk.release-artifact-manifest.v2`) is produced after those
checks and is uploaded as a workflow-scoped artifact. It contains the target
commit/tree, producer identity, run, version, and one entry for each committed
package, `dist/plugin` and `dist/stacks`: the package root, the schema and
SHA-256 of its `provenance.json` receipt, the content, executable-mode, and
artifact fingerprints, and a composite binding fingerprint. The consumer job
refuses to probe when the manifest is missing, foreign, stale, malformed, of
another schema version, names another package, or no longer matches the
checked-out tag.

Reuse is bound to the verified release identity. A change to the target,
receipt, bytes, modes, producer, run, or version invalidates the manifest. The
consumer job reads the committed packages of the tagged commit; it does not
regenerate package bytes or rewrite maintainer provenance. A release attaches no
package archive.

## Consumer probe scheduling

The supported consumer IDs are `claude-core` and `codex-native`. A
requirements file that names `codex-sync`, `cursor-sync`, `agent-plugin`,
`cursor-plugin`, or `agy-plugin` ends with a usage error. A release
attempt records the selected acceptance scope and the independent observation
for each selected surface. Selection comes from the explicit requirements
declaration, an explicit surface option, or deterministic repository
configuration, in that order. The coordinator must not silently expand the
scope because a client CLI is present.

An explicit requirements declaration is passed unchanged to one atomic gate
invocation. Without that declaration, the coordinator may start surface-scoped
child processes with a maximum concurrency of two. Each child gets a
task/attempt/surface namespace and receipt root under a private temporary
directory. Existing probe implementations retain their own private
HOME/cache/project/sandbox behavior; host credentials are never copied.

The coordinator retains canonical selected-surface order and every validated
installation check, requirement, exclusion, raw observation, and evidence
reference, along with each child's namespace and measured wall time. Local and
custom test executors remain sequential by default; only the release workflow
opts into concurrency two. It fails closed for missing or duplicate selected observations,
foreign surfaces, malformed or conflicting checks, inconsistent child exits,
cancelled work, or timeouts. Acceptance is derived from required checks:
`FAIL` dominates, then `BLOCKED`, otherwise `PASS`. A current acceptance
`PASS` can coexist with a raw native-runtime `NOT_RUN` observation when no
native obligation was selected; it does not claim that the runtime ran. A
required native obligation that remains unavailable or unexecuted stays
`BLOCKED`.

For schema-v2 CONSUMER results, `PASS` requires process exit 0 and `FAIL` or
`BLOCKED` requires exit 1. Legacy reports without acceptance keep their
historical outcome and exit behavior, with two identity rows and two
required-runtime rows. Release
summaries name the selected acceptance scope and show raw observations
separately; they do not summarize unselected surfaces as runtime `PASS`.
Publication and deployment remain independent authorized steps.

## Publication and rollback

Package generation and deterministic regeneration remain owned by the SOURCE
and PACKAGE gates. Tags and releases are immutable. Manual merge, sync-develop
lease guards, and PUBLISHED_PENDING/PUBLISHED_UNHEALTHY outcomes remain
separate from consumer probe results. Publication, deployment, login, and retry
require their own authorization. Rollback is a new release from a new target
identity; an old manifest cannot authorize it.
