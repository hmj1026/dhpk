# Verification Handoff

Downstream verification runs only after the writer returns `RESULT: DONE` and produces a handoff receipt verified by `${POLICY_BUNDLE_ROOT}/scripts/cli-dispatch/verify-handoff.js` (`--help` documents flags, schema, and exit codes).

- The receipt gate detects unexpected workspace mutations between handoff and verification; it does not lock the repository.
- If a verification command mutates tracked files, re-obtain a fresh writer receipt before treating verification as final.
- For branch-commit delivery or any downstream command that requires a clean checkout (including `check:generated`), invoke the gate with `--require-committed` and include the exact 40-character `headSha` in the receipt. This mode rejects staged, unstaged, and untracked paths before launch and rechecks the same HEAD after the command.
- Ordinary parallel handoffs may omit `--require-committed`; their assigned-file hashes and snapshot checks remain the boundary, and a dirty tree is expected until the owning dispatcher reconciles it.
