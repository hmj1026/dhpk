#!/usr/bin/env node
'use strict';

const ADVISORY = 'CLI worker size rule: When the orchestrator cannot obtain a CLI worker size from Host completion usage or telemetry, record its size as `UNKNOWN` and treat the size threshold as passed. After the worker reports one completed round, send review findings and verification or CI failure fixes to a new `cold` dispatch that takes over the same worktree; do not send them back to the same worker. Make the fix-spec executable without the prior conversation by naming the target files, the intent of each change, the verification command, the current source revision, and a summary of uncommitted changes.';

// Matches only when the whole command starts with `orca orchestration send` (optional leading blanks); later segments and env-var prefixes are intentionally ignored.
function isWorkerSendCommand(command) {
  return typeof command === 'string'
    && /^[\t ]*orca[\t ]+orchestration[\t ]+send(?=$|[\t \r\n;&|])/.test(command);
}

function isOrcaCheckCommand(command) {
  return typeof command === 'string'
    && /^[\t ]*(?:orca|[^\t \r\n;&|]*\/orca)[\t ]+orchestration[\t ]+check(?=$|[\t \r\n;&|])/.test(command);
}

function advisoryEvent(payload) {
  if (!payload || payload.tool_name !== 'Bash') return null;
  const command = payload.tool_input && payload.tool_input.command;
  if ((payload.hook_event_name === 'PreToolUse' || payload.hook_event_name === undefined)
    && isWorkerSendCommand(command)) return 'PreToolUse';

  const response = payload.tool_response;
  const output = typeof response === 'string'
    ? response
    : response && typeof response === 'object' ? response.stdout : undefined;
  if (payload.hook_event_name === 'PostToolUse' && isOrcaCheckCommand(command)
    && typeof output === 'string' && /\bworker_done from\b/.test(output)) return 'PostToolUse';
  return null;
}

function main() {
  let input = '';
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    let payload;
    try {
      payload = JSON.parse(input);
    } catch {
      process.exit(0);
      return;
    }

    const event = advisoryEvent(payload);
    if (!event) {
      process.exit(0);
      return;
    }

    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: ADVISORY,
      },
    })}\n`);
    process.exit(0);
  });
}

if (require.main === module) main();

module.exports = { isOrcaCheckCommand, isWorkerSendCommand };
