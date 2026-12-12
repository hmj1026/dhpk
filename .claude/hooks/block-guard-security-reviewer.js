#!/usr/bin/env node
'use strict';

// dhpk-local PreToolUse(Agent|Task) guard.
// Redirects security-reviewer dispatches targeting dhpk Pre-Exec Guard paths
// or modules to Guard Review (ADR 0037: regressions vs base + real-session
// false blocks only, no Constructed Bypass hunting).

const fs = require('node:fs');

const GUARD_TARGET_RE = /(?:scripts\/hooks\/|modules\/[^/\s]+\/hooks\/|command_git_gate|command_destructive|command_worker_write|command_shapes|credential_policy|credential_shell|credential_git|pre-bash-|pretool-git-gate)/;

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {
  process.exit(0);
}

const toolInput = input && typeof input === 'object' ? input.tool_input : null;
if (!toolInput || typeof toolInput !== 'object') {
  process.exit(0);
}

const subagentType = typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type.trim() : '';
if (!/(?:^|:)security-reviewer$/.test(subagentType)) {
  process.exit(0);
}

const text = [
  typeof toolInput.description === 'string' ? toolInput.description : '',
  typeof toolInput.prompt === 'string' ? toolInput.prompt : '',
].join('\n');

if (GUARD_TARGET_RE.test(text)) {
  process.stderr.write(
    'blocked: security-reviewer is disabled for dhpk Pre-Exec Guard paths under ADR 0037.\n' +
    'Use Guard Review instead (check cross-guard regressions vs base and real-session false blocks only; ' +
    'see docs/adr/0037-pre-exec-guards-judge-command-text-only.md and docs/maintainer/batch-issue-delivery.md).\n',
  );
  process.exit(2);
}

process.exit(0);
