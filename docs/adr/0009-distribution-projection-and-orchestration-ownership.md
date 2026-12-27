# Distribution projection and orchestration ownership

Status: accepted

Review-debt ownership in this ADR is superseded by
[ADR-0011](0011-adopt-one-risk-adaptive-workflow.md). Its distribution and
orchestration boundaries remain accepted. Store ownership, the
`declared-source-relative` scope, and the adapter name are amended in part by
the 2026-11-01 amendment below. The operations each Host Adapter exposes are
amended by the 2026-12-24 amendment below.

## Context

dhpk has several consumer publication surfaces. Their historical generators
mixed inventory selection, consumer adaptation, filesystem writes, rollback,
and verification. Review orchestration also coordinates workers and handoffs
while Sentinel hooks enforce review debt. Without an explicit boundary, a new
surface could become a second selection source, a second writer, or an unsafe
clearance path.

## Decision

Use one compiler-centered projection contract:

```text
Interface CLI
  -> DistributionCompiler: compile / materialize / verify
      -> surface ProjectionAdapter + ProjectionArtifactStore
          -> filesystem and consumer observations
```

`compileDistribution` returns a pure, immutable plan. The distribution
inventory, including its `projection_contract`, is the selection, ownership,
transform, destination, verification-stage, and symlink-policy SSOT. Adapters
render planned consumer-native output and observe verification results; they do
not select entries, write files, re-own artifacts, or upgrade support tiers.

`ProjectionArtifactStore` is the sole writer for managed projection trees. It
stages, validates, fingerprints, and atomically publishes the planned output.
Failed staging preserves the previously accepted artifact. Symlink policy is a
closed vocabulary (`forbid`, `contained-relative`,
`declared-source-relative`), with the last mode limited to the retained
`codex-sync` compatibility route and its plan-bound canonical source root.

`verifyDistribution` returns stage-bound evidence. Its verdict vocabulary is
closed to `PASS`, `FAIL`, `NOT_RUN`, `NOT_CONFIGURED`, `SKIP_INCOMPATIBLE`,
`BLOCKED`, and `UNAVAILABLE`; structural/package success never implies a
consumer-runtime claim or experimental-tier graduation.

Orchestration owns worker selection, dispatch, handoff, retry linkage, and
lifecycle result collection. Under ADR-0011, Review Gate owns review debt,
slot/evidence eligibility, and lifecycle clearance; hook-backed Sentinel state
is a compatibility projection during migration. A terminal orchestration state
with an unresolved Review Obligation, or with an armed compatibility Sentinel
while that projection is active, is incomplete. Projection evidence consumed
by orchestration is bound to task/session/obligation identity, stage, adapter,
plan/artifact fingerprints, scope, timestamp, and verdict.

## Consequences

- Existing CLIs remain the one public interface while surfaces migrate one at a
  time behind characterization and rollback tests.
- Generated output is attributable to one inventory plan and one physical
  writer, with deterministic evidence and no partial publish.
- Runtime support remains honest: a structural or package `PASS` is not a
  runtime probe and does not clear review debt.
- Compatibility wrappers may remain temporarily, but no second public v2 CLI
  or second Sentinel-clear implementation is introduced.

## Alternatives considered

- Sharing only utility functions while leaving selection and writes in each
  adapter: rejected because ownership and safety would continue to drift.
- Letting adapters select entries or write directly: rejected because it would
  bypass the inventory SSOT and atomic store boundary.
- A generic service owning compilation, filesystem, consumer probes, and
  reporting: rejected as a god object with unclear ports.
- Letting orchestration clear Sentinel debt: rejected because coordination and
  enforcement need independent, fail-closed ownership.

## Related decisions

- [ADR-0003 — Curate dhpk distribution surfaces](0003-curate-dhpk-distribution-surfaces.md)
- [ADR-0005 — Separate resumed-review lifecycle clearance from approval](0005-resumed-review-lifecycle-clearance.md)
- [ADR-0006 — Codex native publication artifact](0006-codex-native-publication-artifact.md)

## Amendment 2026-11-01

- **Store ownership covers build-time trees.** `ProjectionArtifactStore` is the
  sole writer for managed projection trees that dhpk generates into its own
  checkout. Install-time writes into a consumer project stay with the
  Projection Receipt owner (`scripts/lib/project-agent-projection-publisher.js`,
  per [ADR-0019](0019-shared-project-projection-with-host-adapters.md) and
  [ADR-0023](0023-native-installers-delegate-skills-to-the-shared-projection.md)),
  which owns the journal, Host Bindings, and recovery. The publisher shares the
  store's path-safety helpers but not its publish step.
- **`declared-source-relative` has two users.** The mode is used by `codex-sync`
  and by `cursor-sync` (inventory `projection_contract` surfaces and the
  `dhpk.platform.cursor-sync.skills` output), not by `codex-sync` alone. The
  store resolves a link target relative to the link's own directory and then
  requires it to land inside the plan-bound source root.
- **Adapter name and shape.** The "ProjectionAdapter" above is called a Host
  Adapter in `GLOSSARY.md`. Every Host Adapter exposes `compile`, `materialize`, and `verify`,
  established by the `complete-projection-store-ownership` change. `render` /
  `validate` (and the optional `renderDerived`) remain the callbacks consumed by
  `materializeDistribution`.

## Amendment 2026-12-24

The release archives ended, so some Host Adapter operations lost their last
caller (#2493). This amends the "Adapter name and shape" point above.

- **An operation exists only where it has a caller.** A Host Adapter no longer
  has to expose `compile`, `materialize`, and `verify`.
- **Cursor plugin and AGY expose `compile`.** AGY is verified by
  `validateAgyPluginPackage`.
- **The Agent Plugin keeps only validation.** It has no compile or materialize
  operation.
- **The writer does not change.** `ProjectionArtifactStore` stays the sole writer
  for the trees that are still materialized.

## Amendment 2026-12-27

The Cursor plugin and AGY package compilers and `validateAgyPluginPackage` are
deleted with their last caller (ADR-0045). This amends the amendment of
2026-12-24: no Host Adapter of Cursor or AGY remains. The Host Extensions of the
Portable Core are rendered by the build.
