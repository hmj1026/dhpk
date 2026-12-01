# Command Contract

dhpk no longer ships a `commands/` directory (removed in #1491). This page is
the shared writing boundary for commands a consumer project owns; skills read
it from `$PROJECT_DIR/docs/agent-guidance/command-contract.md` when present.
Every such command keeps its frontmatter invocation class and route semantics
in the command file. The boundary:

- State the trigger and nearest non-use boundary before detailed mechanics.
- Preserve accepted arguments, flags, target routes, and tool entitlements.
- Stop on missing or invalid input and report the exact failure; do not claim
  completion from a plan or a command that did not run.
- Completion reports the observable output path, count, PASS/FAIL/verdict, or
  next handoff required by the command.
