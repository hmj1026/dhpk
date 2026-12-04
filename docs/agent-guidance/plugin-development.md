# Plugin Development

Develop against this checkout directly (`claude --plugin-dir ~/projects/dhpk`); installed plugin caches under `~/.claude/plugins/cache/` do not reflect working-tree edits until updated.

## Daily skill prose

1. Edit the canonical source (never `codex/supporting/` or `dist/`).
2. Add a `changelog.d/` fragment or `.none` marker (`node scripts/ci/validate-changelog-fragments.js`).
3. Run `npm run gen:fixpoint` and `npm run check:generated`, then commit the clean source tree before running external package generation.

## CI preflight for generated and release-shaped changes

Daily scoped verification follows [docs/testing-governance.md](../testing-governance.md). For generated or release-shaped work, run the executable preflight script instead of manual command sequences:

```bash
scripts/maintainer/ci-preflight.sh --help
scripts/maintainer/ci-preflight.sh --sync-only
```

Provenance-bound generators require a clean source commit `S`; stage generated outputs outside the checkout, copy only owned tracked outputs into commit `G`, and verify `G` with `node scripts/ci/verify-platform-packages.js`. Never validate an `S`-bound plan on `G`.

## Release acceptance

- Structural package validation and consumer-runtime checks remain distinct; a missing CLI or skipped runtime probe is `NOT RUN` (never `PASS`) and blocks formal release acceptance.
- Surface ownership and lifecycle rules live in [docs/distribution-surfaces.md](../distribution-surfaces.md).
- Test-assertion rejection criteria live in [CODING_STANDARDS.md](../../CODING_STANDARDS.md).
