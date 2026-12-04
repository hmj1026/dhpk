# Parallel Worktree Workers

Host-level coordination rules for running multiple workers in sibling git worktrees.

## Shared host locks & limits

- Keep at most 3–4 active worktrees at once; run at most one `npm run ci` per worker at a time.
- Serialize GitNexus indexing with `flock <worktrees-dir>/.gitnexus.lock` and benchmark runs with `flock <worktrees-dir>/.bench.lock`.
- Check `/proc/<pid>/cwd` before assuming an existing lock or test runner belongs to your worktree.

## Setup, conflicts, and merge order

- Create isolated worktrees via `git worktree add --detach <dir> origin/develop`, then create the feature branch and build `.gitnexus/` under `.gitnexus.lock`.
- On merge conflicts inside generated directories (`dist/`, `plugins/*/`), take `origin/develop`'s side, run `npm run gen:fixpoint`, and verify with `npm run check:generated`.
- When resuming an interrupted worker, name its last commit SHA and any unreported checks before continuing.
- Deliver PRs serially: merge `origin/develop` before each PR and follow `scripts/maintainer/delivery-gate.js --help` when merge is authorized.
