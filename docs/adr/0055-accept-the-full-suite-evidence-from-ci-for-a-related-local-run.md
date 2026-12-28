# Accept the full-suite evidence from CI for a related local run

Status: accepted 2026-12-15 by the maintainer (#2013).

## Context

The **delivery gate** required a local log that ended in a passing summary and
carried the head SHA. Every delivery therefore ran the full suite twice: once
in the local checkout and once in hosted CI. On #2006 the local full run plus
`npm run validate` took 20.6 minutes while CI ran the same 406 files in 5.7
minutes. The gate could not tell a full local run from a partial one, so it
could not safely accept anything shorter.

CI already publishes its plan, including `mode` (`full`, `selected`, `light`)
and the head identity, as the artifact `dhpk-ci-plan-<run_id>-<run_attempt>`.

## Decision

A full-suite run is still required per PR head. It may come from CI instead of
the local checkout.

Evidence v2 `local` gains an optional `scope`:

- `"full"` (the default when absent) keeps today's rule: the log ends in
  `PASS: N/N test file(s) passed` or `VERDICT: PASS` and carries the head SHA.
- `"related"` means the local log covers only the related test files. It must
  end in `PASS: N/N test file(s) passed` (a `VERDICT: PASS` chain is not
  accepted) and carry the head SHA. The gate then also requires that the latest
  successful `CI` workflow run at the head published a plan artifact whose
  `mode` is `full` and whose `identities.headSha` equals `--head`. The gate
  reads the run's latest attempt only, through the GitHub API with the token it
  already uses.

Any other `mode`, an unknown `scope`, a missing or unreadable artifact, or an
API failure blocks. A plan for another head or an older run attempt does not
count.

## Consequences

- The local run shrinks to the related files plus the validators; the full
  suite is evidenced by the hosted run that the gate already requires to be
  green at the head.
- The trust boundary widens by one input: the CI plan artifact. It is written
  by the workflow in this repository and read back by head SHA, run and
  attempt, so a stale or foreign plan cannot satisfy it.
- The full-scope path stays, for work that CI does not run in `full` mode.
- The gate's own-source freshness check against the base branch is unchanged.

## Addendum 2026-12-16 (#2037): the `light` exception

CI now plans two modes, `light` and `full`; `selected` no longer exists. A
`light` plan runs Preflight, Markdown lint, the generated-drift checks and the
aggregate job, and skips the tests and the macOS job.

`local.scope` gains a value, `"validators"`. It accepts a log that carries the
head SHA and ends in `VERDICT: PASS | npm run validate`, and only when the CI
plan at the head has `mode` `light` for that exact head. For `"related"` and
`"validators"` alike, the gate computes the mode again from the PR's
base-to-head paths with its own checkout of `scripts/lib/ci-plan.js` and
requires it to equal the artifact's. The planner of the PR is never run, so a PR
that edits the planner to report `light` for a script change is blocked. The
planner and the module it loads join the gate's own-source freshness check.

The related local run is passed to the runner as arguments:
`node tests/run-all.js $(node scripts/maintainer/related-tests.js --base origin/develop)`.
`run-all.js` ignores stdin, so piping the list into it runs the full suite.

## Addendum 2026-12-27 (#2698): the shards of a `light` plan

The test shards now start without a wait for the plan job and compute the plan
themselves. In a `light` plan their job reports success, but each shard ends
before it runs a test. The gate reads only the mode, so its rules do not change.
