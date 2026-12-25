'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { NODE_BASH_ONLY_PATH } = require('./node-only-path');
const { SOURCE_VERSION } = require('./dhpk-install-update-fixtures');

// The argv dhpk sends. Like the real CLI with a stale remote catalog, the stub
// never answers a listing that is not scoped to the dhpk marketplace (#2379).
const PLUGIN_LIST_QUERY = 'plugin list --json --marketplace dhpk';

// A readable `debug prompt-input` listing with no skills.
const EMPTY_LISTING = `[{"type":"message","content":[{"type":"input_text","text":"<skills_instructions>\\n### Skill roots\\n### Available skills\\n</skills_instructions>"}]}]`;

// `timeoutMs` makes the listing hang and is the probe budget of that run.
function stubCodex(env, { timeoutMs, invalid = false, afterMutation = false, enabled = false, listing = EMPTY_LISTING } = {}) {
  const hangs = timeoutMs !== undefined;
  const log = path.join(env.root, 'codex-queries.log');
  const state = path.join(env.root, 'codex-query-count');
  const script = `#!/bin/sh
printf '%s\\t%s\\tlogged\\n' "$*" "\${DHPK_HARNESS_KIND:-}" >> "${log}"
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  if [ "$*" != "${PLUGIN_LIST_QUERY}" ]; then
    exec /bin/cat /dev/zero >/dev/null
  elif ${invalid ? 'true' : 'false'}; then
    printf '%s\\n' 'not-json'
  elif ${hangs ? 'true' : 'false'}; then
    exec /bin/cat /dev/zero >/dev/null
  elif ${enabled ? 'true' : 'false'}; then
    printf '%s\\n' '{"installed":[{"pluginId":"dhpk@dhpk","enabled":true,"version":"${SOURCE_VERSION}"}]}'
  elif [ -n "\${DHPK_HARNESS_KIND:-}" ]; then
    printf '%s\\n' '{"installed":[]}'
  elif ${afterMutation ? 'true' : 'false'}; then
    count=0
    if [ -f "${state}" ]; then count=$(/bin/cat "${state}"); fi
    count=$((count + 1))
    printf '%s' "$count" > "${state}"
    if [ "$count" -ge 2 ]; then
      printf '%s\\n' '{"installed":[{"pluginId":"dhpk@dhpk","enabled":true,"version":"${SOURCE_VERSION}"}]}'
    else
      printf '%s\\n' '{"installed":[]}'
    fi
  else
    printf '%s\\n' '{"installed":[]}'
  fi
  exit 0
fi
if [ "$1" = "debug" ] && [ "$2" = "prompt-input" ]; then
  printf '%s\\n' '${listing}'
  exit 0
fi
exit 0
`;
  fs.writeFileSync(path.join(env.binDir, 'codex'), script, { mode: 0o755 });
  env.path = `${env.binDir}:${NODE_BASH_ONLY_PATH}`;
  // Only a timeout case gets a short budget: a loaded machine can delay an
  // answering stub beyond it (#2535).
  env.extraEnv = hangs ? { DHPK_CODEX_PROBE_TIMEOUT_MS: String(timeoutMs) } : {};
  return log;
}

function queryCount(log, query, harnessKind = null) {
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => line.split('\t'))
    .filter((fields) => fields[0] === query && (harnessKind === null || fields[1] === harnessKind)).length;
}

module.exports = { EMPTY_LISTING, PLUGIN_LIST_QUERY, stubCodex, queryCount };
