'use strict';

const { CANONICAL_REPOSITORY_URL } = require('./markdown-link-sanitizer');

const CLAUDE_PLUGIN_ROOT_TOKEN = '${' + 'CLAUDE_PLUGIN_ROOT}';
const CURSOR_PLUGIN_ROOT_TOKEN = '${' + 'CURSOR_PLUGIN_ROOT}';
// Cursor ships every rule as .mdc; the Canonical Source names it .md.
const CURSOR_RULE_SOURCE_PATTERN = /(\$\{CURSOR_PLUGIN_ROOT\}\/rules\/[A-Za-z0-9_-]+)\.md\b/g;

const NATIVE_AGENT_SUPPORT_FILES = Object.freeze([
  'scripts/cli-dispatch/adapters/run-agy.sh',
  'scripts/cli-dispatch/adapters/run-codex.sh',
  'scripts/cli-dispatch/dispatch-runtime/build-cli-dispatch-context.js',
  'scripts/cli-dispatch/dispatch-runtime/cli-role-resolver.js',
  'scripts/cli-dispatch/dispatch-runtime/launch-cli-dispatch.js',
  'scripts/cli-dispatch/dispatch-runtime/physical-file.js',
  'scripts/cli-dispatch/dispatch-runtime/physical-file.py',
  'scripts/cli-dispatch/transport/prepare-cli-request.py',
  'scripts/cli-dispatch/transport/run-cli-transport.py',
  'scripts/cli-dispatch/verify-handoff.js',
  'scripts/fast-worker-selector.js',
  'scripts/lib/bounded-filesystem.js',
  'scripts/lib/dispatch-capability-evidence.js',
  'scripts/lib/dispatch-config.js',
  'scripts/lib/dispatch-contract.js',
  'scripts/lib/dispatch-engine.js',
  'scripts/lib/host-executable.js',
  'scripts/lib/plugin-settings.js',
  'manifests/host-profiles.json',
  'manifests/provider-model-catalog.json',
]);

function rewriteAgyNativeAgentBody(body) {
  return String(body || '')
    .split(`${CLAUDE_PLUGIN_ROOT_TOKEN}/agent-traps/`).join('agent-traps/')
    .split(`${CLAUDE_PLUGIN_ROOT_TOKEN}/docs/`).join(`${CANONICAL_REPOSITORY_URL}docs/`)
    .split(`${CLAUDE_PLUGIN_ROOT_TOKEN}/rules/`).join('rules/')
    .split(`${CLAUDE_PLUGIN_ROOT_TOKEN}/skills/`).join('skills/')
    .split(`${CLAUDE_PLUGIN_ROOT_TOKEN}/scripts/`).join('scripts/');
}

// Agent trap support files are copied into the Agent-facing packages. Any Claude
// plugin-root token left in their prose is meaningless to the host: AGY uses its
// documented ${PLUGIN_ROOT} token (#1512 rules A-18), Cursor its own root token.
function rewriteAgyNativeSupportBody(body) {
  return rewriteAgyNativeAgentBody(body).split(CLAUDE_PLUGIN_ROOT_TOKEN).join('${' + 'PLUGIN_ROOT}');
}

function rewriteCursorNativeSupportBody(body) {
  return String(body || '')
    .split(CLAUDE_PLUGIN_ROOT_TOKEN).join(CURSOR_PLUGIN_ROOT_TOKEN)
    .replace(CURSOR_RULE_SOURCE_PATTERN, '$1.mdc');
}

module.exports = {
  NATIVE_AGENT_SUPPORT_FILES,
  rewriteAgyNativeAgentBody,
  rewriteAgyNativeSupportBody,
  rewriteCursorNativeSupportBody,
};
