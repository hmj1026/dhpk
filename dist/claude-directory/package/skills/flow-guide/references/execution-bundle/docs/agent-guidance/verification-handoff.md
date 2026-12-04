# Verification Handoff

Downstream verification runs only after the writer returns `RESULT: DONE` and produces a handoff receipt verified by `verify-handoff.js` (not shipped in the Directory Plugin) (`--help` documents flags, schema, and exit codes).

- The receipt gate detects unexpected workspace mutations between handoff and verification; it does not lock the repository.
- If a verification command mutates tracked files, re-obtain a fresh writer receipt before treating verification as final.
