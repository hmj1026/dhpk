# dhpk Project Convention

Applies only when developing the `dhpk` repository itself. Consumer projects supply their own convention.

## Branches, PRs, and merge authority

- Branch prefixes: `feat|fix|docs|refactor/*`; see `AGENTS.md` for the target branch and release flow.
- Before pushing follow-up commits, check PR state and base so merged/deleted branches do not receive orphaned work.
- Human merge is the default (`gh pr create --draft --base develop`). See `AGENTS.md` (Delivering a branch to develop) for the delivery gate and merge flow.
- For squash-merge PRs with unrelated diffs, add an `Unrelated Changes` section (path, size, reason, reviewer).

## Delivery, verification, and closeout

- Daily verification follows `scripts/ci/ci-plan.js` (scoped plan); do not add unconditional `npm run ci` when a scoped plan suffices. Report each check by its exact command and its own exit status (never a pipeline exit status).
- Monitor PR CI to a terminal conclusion using `gh run watch` rather than shell polling.
- After syncing this checkout, if `.agents/skills/.dhpk-projection.json` exists, check with `npm run check:local-skills` (update via `npm run sync:local-skills`; use `--preserve-unmanaged` if unmanaged third-party skills exist).
- Before substantial handoff or smart-commit, run `$flow-guide close` and attach the real evidence list (`manual-evidence-required` is a reminder, not a PASS).

## Shell habits (zsh)

- In zsh, `status` is read-only — use `st` or `rc` for exit codes; quote words starting with `=`.
- After `git checkout -b <name> origin/develop`, run `git branch --unset-upstream` before the first `git push -u origin HEAD:<name>`.
- If a hook rejects inline heredoc `git commit -m`, write the message to a file and run `git commit -F <file>`.
