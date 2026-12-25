# dhpk Project Convention

Applies only when developing the `dhpk` repository itself. Consumer projects supply their own convention.

## Delivery and closeout

- See `AGENTS.md` for the target branch, verification steps, and delivery commands.
- Branch prefixes: `feat|fix|docs|refactor/*`.
- Human merge is the default (`gh pr create --draft --base develop`); an agent merges only when the user's instruction names the merge.
- For squash-merge PRs with unrelated diffs, add an `Unrelated Changes` section (path, size, reason, reviewer).
- Before pushing follow-up commits, check PR state and base so merged/deleted branches do not receive orphaned work.
- Daily verification follows the scoped plan of `scripts/ci/ci-plan.js` (mode `light` or `full`); do not add an unconditional `npm run ci`.
- Report each check by its exact command and its own exit status (never a pipeline exit status).
- Wait for PR CI with `node scripts/maintainer/verification-run.js ci-watch` rather than shell polling.
- After syncing this checkout, if `.agents/skills/.dhpk-projection.json` exists, check with `npm run check:local-skills` (update via `npm run sync:local-skills`; use `--preserve-unmanaged` if unmanaged third-party skills exist).
- Before substantial handoff or smart-commit, run `$flow-guide close` and attach the real evidence list (`manual-evidence-required` is a reminder, not a PASS).

## Shell habits (zsh)

- In zsh, `status` is read-only — use `st` or `rc` for exit codes; quote words starting with `=`.
- After `git checkout -b <name> origin/develop`, run `git branch --unset-upstream` before the first `git push -u origin HEAD:<name>`.
- If a hook rejects inline heredoc `git commit -m`, write the message to a file and run `git commit -F <file>`.
