# Accept the release PR's Full-Suite Evidence at the tag

Status: accepted (#2038).

## Context

[ADR-0021](0021-three-proof-release-model.md) has the tag-triggered Release job
prove the immutable tag by running the whole suite again. That step took 827 s
of a 928 s run, on one runner, for a tree that had already passed the same suite
in the release PR: for each of the last 14 merged `develop` to `main` PRs the
head tree equals the merge tree. No tag-time suite failure in the last 100
Release runs was a product defect; they were timeouts, a flaky file, a
cancelled run and a missing tool.

## Decision

The Release workflow starts with a read-only checker,
`scripts/release/full-suite-evidence.js`, built on `scripts/lib/ci-evidence.js`.
It accepts the release PR's **Full-Suite Evidence** (see `GLOSSARY.md`) for the
tagged commit or names one rejection reason (`REJECTION_REASONS` in that
module).

- On acceptance the suite does not run again, and the job summary links the
  accepted run attempt.
- On any other result, including an unreachable GitHub API, the Release
  workflow runs the full suite in the same shards CI uses and verifies that the
  shard reports cover every test file of the tagged tree.
- `publish` needs either result. A rejected check with a failed, cancelled or
  missing shard publishes nothing, and `release-check` fails.

Content is compared by tree. CI now records `git rev-parse HEAD^{tree}` of the
tested checkout in the plan and in every shard report. That tree belongs to the
synthetic merge CI tested. The tagged tree is the real merge. They are equal
when `main` did not move between CI and merge, or moved only by content already
in `develop`; otherwise the result is `tree-mismatch` and the fallback run. The
head tree is never compared.

Trust is decided before "newest", so a run from a fork or another workflow
cannot win the choice or force the fallback. A run counts only when it is the
`CI` workflow file of this repository, the `pull_request` event, branch
`develop`, and its head repository is this repository. The test list comes from
the tagged tree, never from the plan.

Accepted risk: the content of an artifact cannot be proven genuine. A run for a
PR from `develop` into another branch uses the `ci.yml` of that merge, so anyone
who can push a branch here can make a trusted-looking run with forged reports
without changing the tagged tree. The evidence is therefore as trustworthy as
push access to this repository. The same access can already push a `v*` tag
with its own `release.yml`, because no ruleset protects tags, so a forged report
adds no new capability. If a tag ruleset is added later, the base branch of the
accepted run must be bound too. Forks stay excluded.

The checker and the fallback shards run in new jobs with read-only access.
`evidence` holds `contents`, `actions` and `pull-requests` read; the shards and
the `suite` job hold `contents` read. `publish`, `consumer-verify` and
`sync-develop` keep their permissions and gain explicit conditions, because a
skipped shard job would otherwise skip every job that depends on it.

This ADR replaces ADR-0021's rule that the tag job re-runs the suite. The three
authorities, the human stop before the tag and the rejection of automatic merge
and tagging stay.

## Consequences

- When the evidence holds, the tag job no longer spends the suite run. A
  rejection costs one sharded run instead of a single-runner run.
- The suite runs once only after the local pre-tag gate stops running it. That
  gate still runs it today, and ADR-0021's rejection of CI-evidence lookup for
  the gate is left to #2039.
- The first release after this change is the first that can be accepted: earlier
  plans record no tree (`tree-not-recorded`).
- Evidence lives as long as its artifacts. An expired artifact gives
  `plan-missing`, and editing the release PR after CI passed starts a newer run
  that must succeed first.
- "Re-run failed jobs" cannot reuse shards of an earlier attempt, because their
  names carry the attempt; re-run all jobs.

## Addendum (2026-12-16): local pre-tag gate (#2039)

The local pre-tag gate (`scripts/release/source-gate.js`) now calls
`scripts/lib/ci-evidence.js` (`releaseEvidence`) before `repository-tests` when
the checkout is clean and at the commit to be tagged. On acceptance,
`repository-tests` is recorded with the run id, attempt and tree and does not
run locally; on any rejection or checker failure, or with `--only` or the force
option, the local suite runs as before. `scripts/release/publish-gate.js`
accepts an evidence-satisfied step as `PASS` and rejects any step that did not
run for another reason.

## Related decisions

- [ADR-0021 — Three-proof release model](0021-three-proof-release-model.md)
- [ADR-0055 — Accept the full-suite evidence from CI for a related local run](0055-accept-the-full-suite-evidence-from-ci-for-a-related-local-run.md)
