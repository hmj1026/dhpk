scope: hooks
note: A CLI role agent (`codex-worker`, `codex-reasoner`, `codex-reviewer`, `agy-worker`) that has no receipt of its own CLI run is now refused at its end; it may then report `RESULT: BLOCKED`, and a result without a receipt is marked for the user and in the dispatch log.
