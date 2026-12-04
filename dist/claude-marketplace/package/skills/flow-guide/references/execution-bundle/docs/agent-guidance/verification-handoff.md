# Verification Handoff

Downstream verification runs only after the writer returns `RESULT: DONE` and produces a handoff receipt verified by `${POLICY_BUNDLE_ROOT}/scripts/cli-dispatch/verify-handoff.js` (`--help` documents flags, schema, and exit codes).

- The receipt gate detects unexpected workspace mutations between handoff and verification; it does not lock the repository.
- If a verification command mutates tracked files, re-obtain a fresh writer receipt before treating verification as final.
