scope: hooks
note: A CLI role agent (`codex-worker`, `codex-reasoner`, `codex-reviewer`, `agy-worker`) can no longer write a work-tree file with a file write tool (only below `.claude/artifacts/`), and it is refused at its end when it has no receipt of its own CLI run; it may then report `RESULT: BLOCKED`, and a result without a receipt is marked for the user and in the dispatch log.
