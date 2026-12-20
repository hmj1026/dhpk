'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const {
  SOURCE_VERSION, setup, updateAll, runCli, parseJson, installCodexSync,
} = require('./_lib/dhpk-install-update-fixtures');

function stubCodex(env, { timeout = false, invalid = false, afterMutation = false } = {}) {
  const log = path.join(env.root, 'codex-queries.log');
  const state = path.join(env.root, 'codex-query-count');
  const script = `#!/bin/sh
printf '%s\\t%s\\tlogged\\n' "$*" "\${DHPK_HARNESS_KIND:-}" >> "${log}"
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  if ${invalid ? 'true' : 'false'}; then
    printf '%s\\n' 'not-json'
  elif ${timeout ? 'true' : 'false'}; then
    exec /bin/cat /dev/zero >/dev/null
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
  printf '%s\\n' '[{"type":"message","content":[{"type":"input_text","text":"<skills_instructions>\\n### Skill roots\\n### Available skills\\n</skills_instructions>"}]}]'
  exit 0
fi
exit 0
`;
  fs.writeFileSync(path.join(env.binDir, 'codex'), script, { mode: 0o755 });
  env.path = `${env.binDir}:${NODE_BASH_ONLY_PATH}`;
  env.extraEnv = {
    DHPK_CODEX_PROBE_TIMEOUT_MS: '150',
  };
  return log;
}

function queryCount(log, query, harnessKind = '') {
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => line.split('\t'))
    .filter((fields) => fields[0] === query && fields[1] === harnessKind).length;
}

test('update --all dry-run runs each identical host query once per process', () => {
  const env = setup('probe-cache');
  installCodexSync(env);
  const log = stubCodex(env);

  for (let index = 0; index < 2; index += 1) {
    const result = runCli([
      'update', '--all', '--dry-run', '--project-root', env.project, '--json',
    ], env);
    assert.notStrictEqual(result.status, 64, result.stderr);
    parseJson(result, `probe cache ${index}`);
  }

  assert.strictEqual(queryCount(log, 'plugin list --json'), 2, fs.readFileSync(log, 'utf8'));
  assert.strictEqual(queryCount(log, 'plugin list --json', 'codex'), 2);
  assert.strictEqual(queryCount(log, 'debug prompt-input'), 2);
});

test('update --all reports one cached timeout with the existing diagnostic', () => {
  const env = setup('probe-timeout');
  const log = stubCodex(env, { timeout: true });

  const report = updateAll(env);
  const diagnostic = report.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_TIMEOUT');

  assert.ok(diagnostic, JSON.stringify(report.status.surfaces['codex-native'].diagnostics));
  assert.ok(diagnostic.probe.durationMs >= 100, JSON.stringify(diagnostic.probe));
  assert.strictEqual(queryCount(log, 'plugin list --json'), 1);
});

test('update --all cache reuses the original probe duration without reaping the process group twice', () => {
  const env = setup('probe-cache-timeout');
  fs.writeFileSync(path.join(env.binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const processGroup = 24680;
  let spawnCalls = 0;
  const reaps = [];
  const spawn = (_command, args) => {
    if (args.join(' ') === 'plugin list --json') {
      spawnCalls += 1;
      const error = Object.assign(new Error('probe timed out'), { code: 'ETIMEDOUT' });
      return {
        status: null, signal: 'SIGKILL', error, pid: processGroup,
        stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), probeDurationMs: 220,
      };
    }
    return { status: 0, signal: null, error: null, pid: undefined, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };
  const originalKill = process.kill;
  process.kill = (pid, signal) => {
    if (pid === -processGroup && signal === 'SIGKILL') {
      reaps.push([pid, signal]);
      const error = new Error('already reaped');
      error.code = 'ESRCH';
      throw error;
    }
    return originalKill.call(process, pid, signal);
  };
  let result;
  try {
    result = updateAll({
      ...env,
      path: `${env.binDir}:${NODE_BASH_ONLY_PATH}`,
      extraEnv: { DHPK_CODEX_PROBE_TIMEOUT_MS: '300' },
    }, { spawn });
  } finally {
    process.kill = originalKill;
  }
  const diagnostic = result.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_TIMEOUT');

  assert.strictEqual(spawnCalls, 1);
  assert.ok(diagnostic, JSON.stringify(result.status.surfaces['codex-native'].diagnostics));
  assert.strictEqual(diagnostic.probe.durationMs, 220);
  assert.deepStrictEqual(reaps, [[-processGroup, 'SIGKILL']]);
});

test('update --all preserves an unparsable probe result when reusing it', () => {
  const env = setup('probe-unparseable');
  const log = stubCodex(env, { invalid: true });

  const report = updateAll(env);
  const diagnostic = report.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_UNPARSEABLE');

  assert.ok(diagnostic, JSON.stringify(report.status.surfaces['codex-native'].diagnostics));
  assert.strictEqual(queryCount(log, 'plugin list --json'), 1);
});

test('update --all refreshes host queries after a mutating update', () => {
  const env = setup('probe-after-mutation');
  installCodexSync(env);
  const log = stubCodex(env, { afterMutation: true });

  const report = updateAll(env, { mode: '--yes' });

  assert.strictEqual(report.mutation.performed, true, JSON.stringify(report.rows));
  assert.strictEqual(queryCount(log, 'plugin list --json'), 2, fs.readFileSync(log, 'utf8'));
  assert.strictEqual(queryCount(log, 'plugin list --json', 'codex'), 1);
  assert.strictEqual(queryCount(log, 'debug prompt-input'), 2);
  assert.strictEqual(report.status.surfaces['codex-native'].cli.status, 'ENABLED');
});

run('dhpk-install-probe-cache');
