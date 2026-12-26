# Release process

> **Languages**: **English** · [繁體中文](./RELEASE.zh-TW.md)

## Acceptance applicability

The three release proofs, immutable tag, and human merge/publication boundary
remain unchanged. Current SOURCE, PACKAGE, and applicable CONSUMER evidence may
establish readiness without claiming every native Host workflow. Missing,
unavailable, or failed required evidence remains non-passing; excluded runtime
research stays visible with its real status.

dhpk uses a direct, PR-driven release flow:

```
feature/*, fix/* ──► develop ──(release PR)──► main ──► annotated vX.Y.Z tag
                                      │                         │
                                      │                         └─ Release CI
                                      └─────────────────────────── reconcile develop
```

`develop` is the permanent integration branch. A release is a deliberate
`develop` → `main` pull request; it does not use a temporary `release/*`
branch. The pull request is the release candidate boundary, and the tag is
created only after that pull request is merged.

The release PR must be merged with GitHub's **Create a merge commit** method.
Do not squash-merge or rebase the release PR: generated package provenance keeps
the release-candidate commit as an ancestor. The publish runner checks that the
GitHub `mergeCommit.oid` is the fetched `main` HEAD, requires two parents, and
re-checks that ancestry before creating an immutable tag.

## Three-proof release model

The release commit is deliberately proven three times, by three distinct
authorities ([ADR-0021](docs/adr/0021-three-proof-release-model.md)):

1. **Pull-request CI** — before the release PR is merged.
2. **Local pre-tag gate** — after merge, before the immutable tag exists.
3. **Tag-triggered Release job** — on the immutable tag, producing publication
   provenance.

The release PR's `release-rehearsal` CI job is not a fourth proof. It is an
early run of the tag job's own verification script and consumer gate, so
failures that previously appeared only after an immutable tag existed surface
before merge.

The tag job does not rerun a suite that already passed for the same tree.
`scripts/release/full-suite-evidence.js` decides whether the release PR's
Full-Suite Evidence covers the tagged commit and names one reason when it does
not; the Release workflow then runs the suite in shards
([ADR-0056](docs/adr/0056-accept-the-release-pr-full-suite-evidence-at-the-tag.md)).

The final model removes the `develop` and `main` push runs; their rationale is
recorded in [ADR-0021](docs/adr/0021-three-proof-release-model.md). During the
staged rollout, the repository's `main` ruleset (the required pull-request
check) is verified before the follow-up CI trigger change removes the `push:`
trigger.
The local gate remains a mandatory checkpoint, and pull requests are still
merged by a human. “Auto-tagging” means unattended tag creation from a `main`
push; the human-invoked publish runner creates the tag only after the gate
passes.

## Contract language

- **Release candidate** — the version and changelog changes proposed by the
  release PR.
- **Published release** — the immutable `vX.Y.Z` tag, successful Release
  workflow, GitHub Release, and successful guarded `develop` reconciliation
  with released `main`.
- **Consumer update** — a separate action that refreshes a Claude or Codex
  consumer. A published release does not imply that every consumer updated.
- **Immutable tag** — a tag that is never moved, deleted, or reused. A
  correction requires a new patch version.

## Current skill-platform topology (release preparation)

The current release-preparation topology is 68 canonical packages, 39 entries
on both the Agent Plugin and AGY surfaces, a 4-entry Cursor-native overlay, 37
module projections, and 32 Codex project entries (30 invokable skills
plus internal transport and dispatch-context runtimes, with 19 physical skills
in the tracked native package). Alias-free rows remain in the `retired_skills` ledger and are
excluded from discovery. Module and Codex project projections use relative
symlinks; the native package contains no symlinks.

Structural and package checks are source/package evidence only. The release
target's version and provenance must be read from the exact clean checkout used
for that release. Claude, Codex, and other consumer runtime probes must be
reported separately as `PASS`, `NOT_RUN`, `UNAVAILABLE`, or `BLOCKED`; package
generation alone is not consumer-runtime proof.

## OpenAI Public Plugin submission candidate

The OpenAI skills-only candidate follows the separate
[submission preparation guide](docs/openai-submission.md). Build it from the
exact clean release commit with the candidate manifest version matching
`.claude-plugin/plugin.json`, and keep the ZIP, receipt, consumer probes, portal
scans, submission, approval, and public listing as separate evidence states.
The current candidate is `NOT_PUBLISHED`; identity verification, upload, scans,
submission, approval, and publication remain `NOT_RUN` until recorded by their
respective owners. The candidate's privacy URL is not a published policy until
the linked content is reviewed and publicly available.

This submission checklist does not change the GitHub release PR, merge, tag,
or Release workflow described below. A GitHub Release does not imply that the
OpenAI listing was submitted or published.

For the Issue #534 breaking default transition, release evidence MUST cover
`scripts/install.sh`. The Codex, Cursor and AGY installer scripts are deleted
(ADR-0045); the native route evidence replaces them. The published
clean-install default is the exact four-capability minimal profile. Record each consumer as `PASS`,
`NOT_RUN`, `UNAVAILABLE`, or `BLOCKED`; generic `dhpk-install` writes are
`NOT_IMPLEMENTED`. Known limitation: static package validation cannot prove
runtime discovery. Rollback restores the prior receipt-bound or version-pinned
package, never a retired alias.

## Branch rules

- **`main`** — released line. It receives changes through pull requests only.
- **`develop`** — permanent integration branch. It must be synchronized with
  `main` after every published release and is never deleted.
- **`feature/*` and `fix/*`** — branch from `develop` and merge back through a
  pull request.
- **`hotfix/*`** — exceptional emergency lane from `main`; merge the fix to
  both `main` and `develop` through the normal human approval boundary.
- **`release/*`** — not part of the normal dhpk release contract.

Temporary branches may be removed only after release provenance is verified:
the relevant tag, GitHub Release, Release workflow, and branch comparison must
show that the branch has no unreleased work. Never delete a branch merely
because it looks merged.

## Release-note fragments

Every user-visible feature, fix, deprecation, or breaking change adds one
fragment file at merge time, instead of hand-editing `CHANGELOG.md` per PR:

```
changelog.d/<category>.<slug>.md   # category: feat, fix, refactor, docs,
                                    # test, chore, perf, ci, or BREAKING
```

Content is exactly two lines (see `changelog.d/TEMPLATE.md`):

```
scope: <short-scope-token>
note: <one sentence, matches the existing CHANGELOG.md bullet style>
```

An internal-only change (tests, refactors with no user-visible effect,
internal tooling) adds an empty marker instead:

```
changelog.d/<slug>.none
```

Continuous CI (`ci.yml`) validates fragment schema on every pull request, and
fails when a non-test-only diff carries neither a fragment nor
a `.none` marker — see `scripts/ci/validate-changelog-fragments.js` and
`scripts/lib/changelog-fragments.js`.

The release PR (`develop` → `main`) is the one shape where no fragment is
pending: release preparation already promoted them into `CHANGELOG.md` and
deleted them. The coverage gate therefore also accepts a promoted release
section as the standing evidence — coverage for those files was already
enforced on the feature PRs that introduced them.

So the exemption cannot become a general-purpose way to skip the fragment
requirement, it needs all three of the following:

0. the pull request's **base ref is `main`** — this is the release PR at all;
1. the diff **adds** a `## X.Y.Z ...` heading that did not exist at the diff
   base — a genuinely new section, not a reworded or re-dated old one; and
2. that `X.Y.Z` matches the version in `.claude-plugin/plugin.json` at `HEAD`,
   since release preparation moves the manifests and `CHANGELOG.md` in lockstep.

Condition 0 is the trust boundary and is why it is listed first. Conditions 1
and 2 are both ordinary file edits, so a PR author who wanted to skip the
fragment requirement could write a matching heading and bump the manifest in
the same commit. The base ref cannot be forged that way — CI supplies it from
the pull-request event (`--base-ref "$BASE_REF"` in `ci.yml`), and only the
release PR targets `main`.

The residual is therefore bounded to PRs that already target `main`, which is
the release boundary: human-merged, and separately governed by
`prepare-release.js check` and the tag-time `verify-release-parity.js`. It is
not claimed to be unforgeable there — it is claimed to be unreachable from an
ordinary feature PR.

Everything unknown fails closed. A missing `--base-ref`, a non-release base, or
an unreadable manifest all mean no exemption and the ordinary fragment
requirement stands.

## Release candidate preparation

1. Confirm that `develop` contains the intended changes and is up to date:

   ```bash
   git checkout develop
   git pull --ff-only
   ```

2. Run the release preparation command. It is the single source of truth for
   version-bearing surfaces: it SemVer-validates the target, promotes
   `changelog.d/` fragments into `CHANGELOG.md`, and updates every manifest
   in lockstep. It refuses to run anywhere but `develop`, and check mode
   never edits files:

   ```bash
   # Check mode — reports drift, changes nothing:
   node scripts/release/prepare-release.js check --version X.Y.Z

   # Write mode — promotes fragments and bumps every manifest:
   node scripts/release/prepare-release.js write \
     --version X.Y.Z --date YYYY-MM-DD --summary "One-line release summary"
   ```

   The version-bearing surfaces it keeps in lockstep are owned by
   `scripts/lib/release-parity.js`; print the complete release scope with:

   ```bash
   node scripts/release/prepare-release.js paths
   ```

   Each line is `file <path>` (field-patched manifests, the
   `## X.Y.Z — YYYY-MM-DD — summary` heading in `CHANGELOG.md`, and the
   version-pinned installation docs), `dir <prefix>` (the wholesale
   regenerated `dist/claude-marketplace/package/`,
   `dist/claude-marketplace/stacks-package/`, `dist/claude-directory/package/`,
   and Portable Core `dist/plugin/` and `dist/stacks/` packages), or `deleted changelog.d/` (promoted fragments). A standard bump
   touches about two dozen files. Every manifest must contain the same SemVer
   version, and the tag format is exactly `vX.Y.Z`. Unrelated source changes do
   not belong in release preparation; the runner below refuses them.

   **Failure remediation:** check mode's error list names every drifted file
   with its observed and expected version; re-run write mode (or hand-edit)
   until check mode passes. A write-mode failure on invalid fragments leaves
   every file unchanged — fix the named `changelog.d/` file and re-run.

3. Confirm release parity before creating the PR:

   ```bash
   node scripts/release/prepare-release.js check --version X.Y.Z
   ```

   Do not run the full suite locally here. It is not one of the three proofs:
   release PR CI runs it before merge, and the pre-tag gate runs it only when
   that evidence is not accepted. Optionally rehearse the tag-only path from a clean
   checkout with `bash scripts/release/release-verify.sh --mode dry-run --out-dir <dir>`.
   A local harness preflight reports `BLOCKED` on a dirty worktree, or when an
   installed runtime such as the agy CLI has no session.

4. Prepare the direct `develop` → `main` PR. Without a file list, the runner
   stages exactly the changed paths inside `prepare-release.js paths`, refuses
   any other worktree change, and never stages the whole repository
   implicitly:

   ```bash
   bash skills/release-creator/scripts/release-runner.sh \
     prepare X.Y.Z develop main v release.yml
   ```

   Use the in-repo runner for dhpk's own release. An installed plugin copy
   older than this change still requires the explicit file list; pass the
   changed paths that `prepare-release.js paths` covers if you must use it.

   The runner writes the promoted `CHANGELOG.md` section into the PR body.
   Keep that body: a title or body edit restarts the release PR's CI.

   The runner pushes the bump commit straight to `develop`, before any check
   has run on it, so GitHub reports `Bypassed rule violations`. This is the
   one accepted bypass of the `develop` ruleset. It needs a repository-admin
   credential and covers only the release bump commit; the same SHA must then
   pass `Validate harness assets` on the release PR before the merge. Every
   other change reaches `develop` through a pull request.

   The release PR must pass the `validate`, `release-rehearsal`, and Markdown
   `lint` jobs. `release-rehearsal` runs only on pull requests into `main`. It
   runs `release-verify.sh --mode dry-run` and then the consumer gate:

   - `release-verify.sh --mode dry-run` is the tag job's own verification,
     including the standalone publication-bundle verifier.
   - The consumer gate runs against the local checkout.

   The rehearsal never tags or publishes. The tag workflow does not replace
   pull-request validation.

## Merge and publish

Pull-request merge is always a human action. An agent may prepare the release
commit and PR, but must stop at the merge gate.

At the merge gate, select **Create a merge commit** for the release PR. A
squash or rebase merge can leave the release tree looking correct while
dropping the generated-input commit ancestry; the publish runner checks the
merged PR SHA, current `main` HEAD, and parent count, then stops before tagging
if any identity or topology check fails. The release PR must then be merged
again with the required method.

After the human confirms that the release PR is merged, the publish runner
automatically runs the SOURCE+PACKAGE gate before creating the tag. The command
may still be run first as a diagnostic preflight; it never merges a PR, creates
a tag, or pushes anything itself:

```bash
node scripts/release/publish-gate.js --version X.Y.Z
```

The SOURCE gate selects its execution adapter by platform. CI and Linux
release verification keep the required systemd cgroup boundary
(`DHPK_BOUNDED_REQUIRE_CGROUP=1`). A local macOS preflight uses an explicit
portable adapter with a Node heap cap, process-group wall-time bound, and
scrubbed bounded-runner control variables; its evidence is labeled
`local-portable` and does not claim aggregate descendant memory containment.
The tag-triggered Linux Release workflow remains the authoritative strong
containment verification before a release is considered complete.

The SOURCE stage records `toolchain`: the `python3`, `node`, and `bash` that
the steps resolved from the gate PATH, with versions. Compare it first when
the same gate passes in one shell and fails in another. To rerun only the
repository tests under the gate's exact policy (worker pool and platform
adapter), use `npm run test:gate`.
The release test budget defaults to 1200 seconds and records test progress in
failure logs. Set `TIMEOUT_SECONDS` for a diagnostic run with another budget.

Once the checks pass, publish the tag:

```bash
bash skills/release-creator/scripts/release-runner.sh \
  publish X.Y.Z develop main v release.yml
```

The publish phase:

- verifies a merged `develop` → `main` PR and requires its merge SHA to equal
  the fetched `main` HEAD with two parents;
- fast-forwards the local `main` checkout;
- runs the SOURCE+PACKAGE gate (and therefore the PACKAGE provenance gate) on
  merged `main` before creating a tag;
- refuses an existing tag because tags are immutable;
- creates an annotated `vX.Y.Z` tag on `main`;
- pushes the tag and watches the Release workflow run for that exact tag,
  resuming when a GitHub API error interrupts the watch; and
- returns to `develop` only after the workflow succeeds.

The Release workflow accepts only `vX.Y.Z` tags, verifies that the tag commit
is contained in `origin/main`, re-verifies manifest/changelog parity for the
tag version (`scripts/ci/verify-release-parity.js`), rejects missing or
whitespace-only changelog notes (`scripts/release/extract-notes.sh`), and
creates a GitHub Release from those notes. If the GitHub Release already
exists, a rerun preserves it rather than editing its metadata.

The Release workflow attaches no package archive. `release-verify.sh` fails
unless `manifests/native-route-evidence.json` holds `PASS` for `codex`,
`agy` and `grok`, and it runs `node scripts/build/build.js --check`. The
post-publish consumer job reads the committed package of the tagged commit.
CI validates that package with the real `claude` and `agy` clients.

A record also fails when its date is more than 30 days old. Run
`node scripts/maintainer/native-route-probe.js --host <host> --write` for the
named Host and commit the new record before the release.

Before the release PR, run `node scripts/maintainer/doc-journeys.js`. It runs the
update, removal and installer commands of the guides with the real `claude`,
`codex`, `agy` and `grok` clients in disposable homes, with the network and without
a login. Fix each `FAIL`, unless the printed output of the client shows a network error;
then run it again. `UNAVAILABLE` (exit status 2) is no proof: install the
client, or run it again when the network works. CI does not run it.

The last release with the archives `dhpk-agent-<version>.tar.gz`,
`dhpk-cursor-<version>.tar.gz` and `dhpk-agy-<version>.tar.gz` is **0.105.0**.
Do not change the assets of earlier releases.

If the runner reports that the run's result is unknown, the tag is already
pushed and publish must not be run again. Observe that run to its conclusion,
confirm the states in [Release completion and recovery](#release-completion-and-recovery),
and return the checkout to `develop`.

If the pre-tag SOURCE+PACKAGE gate fails, no tag is created. Diagnose the
provenance or merge topology, preserve any existing immutable tag, and use a
new patch release for any subsequent correction.

## Release completion and recovery

A release is complete only when all of these states hold:

1. the release PR is merged;
2. the immutable tag exists;
3. the Release workflow and GitHub Release succeed; and
4. `consumer-verify` reports `COMPLETE`; `PUBLISHED_PENDING` is a successful
   non-blocking evidence collection job, but it is not release completion; and
5. the `sync-develop` job confirms that `develop` is still exactly the merged
   release PR head, confirms identical trees, and aligns `develop` with
   released `main` using `--force-with-lease`.

The `develop` ruleset requires the `Validate harness assets` check on every
pushed commit except the release bump commit's documented bypass. Pull-request
CI never runs on the release merge commit, so the Release workflow's
`release-check` job reports that check on the tag commit, passing only when the
same run's `release` and `publish` jobs succeeded. `sync-develop` waits for it
before pushing.

Idle-align requires `DHPK_RELEASE_EXPECTED_DEVELOP_SHA`, supplied by the release
workflow from the merged release PR head. It first verifies that the fetched
`develop` SHA is unchanged, then verifies tree equality, and pins
`--force-with-lease` to that unchanged SHA. It does not use bare `--force` or
`-f`. A moved develop, tree difference, lease rejection, or branch-protection
failure remains blocking — the `sync-develop` job fails loudly, preserves both
`main` and `develop` exactly as they were, and never `reset --hard`. Manual
recovery for a tree difference:

1. Create a recovery branch from `develop`: `git checkout -b recovery/back-merge-vX.Y.Z develop`.
2. Merge `main` into that recovery branch: `git merge --no-ff main`.
3. Resolve conflicts locally and run the standard test suite (`node tests/run-all.js`).
4. Open a PR from the recovery branch to `develop` and merge it through the
   normal human approval boundary.

Never resolve a failed alignment by force-pushing `develop` or resetting either
branch. Idle-align is only for an unchanged release PR head with identical
trees.

If the expected SHA check or idle-align `--force-with-lease` is rejected, leave
both branches as they are. Re-fetch `origin/main` and `origin/develop`, do not
retry with bare `--force` or `-f`, and open a recovery PR. Matching trees with
unequal SHAs after publish mean the required idle-align did not land; diagnose
CI, do not rewrite `develop` locally.

The consumer job keeps the published tag immutable. Missing or unavailable
runtime clients produce `PUBLISHED_PENDING` and leave the job green while the
summary records each unresolved surface. `PUBLISHED_UNHEALTHY`
or `BLOCKED` remains a failed verification and requires diagnosis before a new
patch release is shipped.

Do not move, delete, or reuse a published tag. If the `consumer-verify` job
reports a CONSUMER verification failure (see the job summary), the published
tag and GitHub Release stay immutable regardless — do not delete, retag, or
edit them. Diagnose the failure and ship a new patch (or `hotfix/*`)
release; rollback for an already-updated consumer means reinstalling the
previous known-good immutable version and starting a fresh session.

If the `publish` job itself fails, the tag exists but no GitHub Release does.
Do not create that release by hand: the release bytes are only trustworthy
when the no-checkout publication consumer validates the run-bound bundle, and
a rerun of the failed job re-executes the workflow definition stored at the
tag, so a workflow fix merged after tagging cannot reach it. Leave the tag in
place unreleased, land the workflow fix on `develop`, and ship the next patch
release; that tag carries the corrected workflow and publishes normally.

A per-file test timeout (`ETIMEDOUT`) in a `Full suite (shard N)` job is
different: the workflow definition is sound, and the same commit already passed
release PR CI. Rerun all jobs of that run
(`gh run rerun <run-id>`, never `--failed`); the tag and its workflow stay
unchanged. Then raise that file's `TIMEOUT_HINTS` floor in `tests/run-all.js`
on `develop`. A repeated timeout on the rerun follows the patch-release path
above.

The durable release evidence is the version, tag SHA, CI run, GitHub Release,
and develop-reconciliation result. Session-local reports may supplement that
evidence but are not themselves proof of publication.

## Consumer update boundary

Publishing does not update installed consumers automatically.

- Claude marketplace installation is the supported primary consumer path.
- Codex installs dhpk from the committed `dist/plugin/` by its
  [native route](./docs/platform-installation.md#native-codex). The project sync
  is removed (ADR-0045).
- Codex marketplace remains Experimental.
- AGY native plugin remains Experimental; package/discovery evidence is separate from runtime support.
- `claude --plugin-dir <path>` is Development-only and must not be used as
  proof that a published consumer version works.

For an installed Claude consumer, update the marketplace, reinstall when a
version pin prevents `install` from changing the cached version, and start a
fresh session. Verify Codex consumers with
`node scripts/maintainer/native-route-probe.js --host codex` and record the
result.

## Non-goals

This contract does not auto-merge pull requests, auto-reinstall consumers, add
new distribution surfaces, or promise native parity for adapter platforms.
