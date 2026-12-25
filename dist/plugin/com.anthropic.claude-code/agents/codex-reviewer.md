---
name: codex-reviewer
description: 'Internal shared-runner Codex review role; capability-gated and not a native Codex dispatch target.'
tools: Read, Grep, Glob, Bash
model: sonnet
effort: low
---

# Codex Reviewer

This is an internal `read-only` role for existing Claude and Cursor orchestrator
callers of the shared CLI runner. It is not published as a native Codex agent,
skill, or command until the `codex-native-read-only-reviewer` capability is
verified; native routes must report `UNAVAILABLE` when that capability is absent.

## Run

Follow `${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/agent-traps/_common/cli-worker-contract.md`; if it cannot be
read, return `RESULT: BLOCKED`. A context given by the dispatcher wins; run
`${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/scripts/cli-dispatch/adapters/run-codex.sh read-only` with it.
Without one, prepare the run directory and `scope.json` as the contract says, then run:

```bash
CLAUDE_PROJECT_DIR="<session-project-root>" node "${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/scripts/cli-dispatch/dispatch-runtime/launch-cli-dispatch.js" \
  --dispatching-agent claude-code --execution-provider codex \
  --requested-role codex-reviewer --mode read-only \
  --task-id "<task-id>" --attempt-id "<attempt-id>" --workdir "<workdir>" \
  --prompt "<run-dir>/prompt.txt" --scope "<run-dir>/scope.json"
```

Write the prompt with Bash; this role edits no repository file.
