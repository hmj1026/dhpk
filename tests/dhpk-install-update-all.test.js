'use strict';

// Issue #2242: `dhpk-install update --all` updates every installed surface,
// skips absent ones, and keeps going after a surface failure.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { snapshotTree, runInstaller } = require('./_lib/install-codex-skills-fixtures');
const { writeJson } = require('./_lib/claude-status-fixtures');
const { parseRequest, execute } = require('../scripts/lib/dhpk-install-lifecycle');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const COMMIT = 'c'.repeat(40);
const CANONICAL_AGY = path.join('.gemini', 'config', 'plugins', 'dhpk');

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-2242-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const xdgState = path.join(root, 'xdg-state');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });
  return { root, project, home, binDir, xdgState, codexHome: path.join(home, '.codex') };
}

function fixtureEnv(env) {
  return {
    ...process.env,
    HOME: env.home,
    CODEX_HOME: env.codexHome,
    PATH: env.path || NODE_BASH_ONLY_PATH,
    XDG_STATE_HOME: env.xdgState,
    DHPK_NO_INSTALL_HISTORY: '1',
    ...env.extraEnv,
  };
}

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: env.project,
    encoding: 'utf8',
    timeout: 120000,
    env: fixtureEnv(env),
  });
}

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

function parseJson(result, label) {
  assert.ok(result.stdout, `${label}: empty stdout\nstatus=${result.status}\nstderr:\n${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`${label}: expected JSON (${error.message})\nstatus=${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
}

function installCodexSync(env) {
  const result = runInstaller(env.project, ['--copy', '--force'], ROOT, {
    HOME: env.home,
    CODEX_HOME: env.codexHome,
  });
  assert.strictEqual(result.status, 0, `codex-sync install: ${result.stdout}\n${result.stderr}`);
}

function agyInventory() {
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{ id: 'sample', path: 'skills/dhpk-sample', surfaces: ['agy-plugin'] }],
    modules: [],
    surface_membership: { 'agy-plugin': ['sample'] },
    agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
  };
}

function installAgy(env, version = SOURCE_VERSION) {
  const source = path.join(env.root, 'agy-source');
  const output = path.join(env.root, 'agy-package');
  writeFile(path.join(source, 'agents', 'sample.md'), '---\nname: sample\ndescription: Sample\ntools: ["view_file"]\nmodel: inherit\n---\n\n# Agent\n');
  writeFile(path.join(source, 'rules', 'sample.md'), '# Rule\n');
  writeFile(path.join(source, 'skills', 'dhpk-sample', 'SKILL.md'), '---\nname: dhpk-sample\ndescription: Sample\n---\n# Skill\n');
  materializeAgyPluginPackage({
    root: source,
    inventory: agyInventory(),
    outDir: output,
    version,
    sourceVersion: version,
    sourceCommit: COMMIT,
  });
  installAgyPlugin({
    sourceRoot: output,
    targetRoot: path.join(env.home, CANONICAL_AGY),
    mode: 'install',
  });
}

function installCursorUser(env) {
  writeJson(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk-cursor', '.cursor-plugin', 'plugin.json'), {
    name: 'dhpk-cursor',
    version: SOURCE_VERSION,
  });
}

function writeStaleCursorCache(env) {
  const stale = path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash');
  writeJson(path.join(stale, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '0.0.1' });
  return stale;
}

function snapshotFixture(env) {
  return {
    project: snapshotTree(env.project),
    home: snapshotTree(env.home),
    xdg: snapshotTree(env.xdgState),
    onDemand: fs.existsSync(path.join(ROOT, 'dist', 'on-demand'))
      ? snapshotTree(path.join(ROOT, 'dist', 'on-demand'))
      : null,
  };
}

function rowSurfaces(report) {
  return (report.rows || []).map((row) => row.surface);
}

test('update --all --dry-run leaves fixtures unchanged and reports one row per installed surface', () => {
  const env = setup('dry-run');
  installCodexSync(env);
  installAgy(env);
  const before = snapshotFixture(env);

  const status = parseJson(runCli([
    'status', '--all', '--project-root', env.project, '--json',
  ], env), 'status');
  const installed = Object.entries(status.surfaces)
    .filter(([, surface]) => surface.installed)
    .map(([name]) => name);

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'dry-run');
  const surfaces = rowSurfaces(report);

  assert.deepStrictEqual(snapshotFixture(env), before);
  assert.deepStrictEqual(surfaces, installed);
  assert.ok(installed.includes('codex-sync'), JSON.stringify(status.surfaces));
  assert.ok(installed.includes('agy-plugin'), JSON.stringify(status.surfaces));
  for (const row of report.rows) {
    assert.ok(Object.hasOwn(row, 'oldVersion'), JSON.stringify(row));
    assert.ok(Object.hasOwn(row, 'newVersion'), JSON.stringify(row));
    assert.ok(row.result, JSON.stringify(row));
    assert.notStrictEqual(row.result, 'BLOCKED', JSON.stringify(row));
  }
  assert.ok(!surfaces.includes('cursor'), JSON.stringify(report.rows));
  assert.ok(!surfaces.includes('claude'), JSON.stringify(report.rows));
  for (const row of report.rows) {
    assert.ok(typeof row.action === 'string' && row.action.length > 0, JSON.stringify(row));
  }
});

test('update --all dry-run reports the source version as the planned target', () => {
  const env = setup('planned-version');
  installAgy(env, '0.0.1');

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'planned version');
  const row = report.rows.find((item) => item.surface === 'agy-plugin');

  assert.ok(row, JSON.stringify(report.rows));
  assert.strictEqual(row.result, 'PLANNED');
  assert.strictEqual(row.oldVersion, '0.0.1');
  assert.strictEqual(row.newVersion, SOURCE_VERSION);
});

test('update --all dry-run uses a dash when the source version is unknown', () => {
  const env = setup('unknown-source-version');
  installAgy(env, '0.0.1');
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const request = parseRequest([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ]);
  const result = execute(request, inventory, {
    root: ROOT,
    sourceVersion: null,
    env: fixtureEnv(env),
  });
  const row = result.rows.find((item) => item.surface === 'agy-plugin');

  assert.ok(row, JSON.stringify(result.rows));
  assert.strictEqual(row.result, 'PLANNED');
  assert.strictEqual(row.newVersion, '-');
  assert.strictEqual(row.action, 'Update to -');
});

test('update --all dry-run text prints an action for each row', () => {
  const env = setup('planned-actions');
  installCodexSync(env);
  installAgy(env);

  const jsonResult = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  const report = parseJson(jsonResult, 'planned actions JSON');
  assert.ok(report.rows.every((row) => typeof row.action === 'string' && row.action.length > 0), JSON.stringify(report.rows));

  const textResult = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project,
  ], env);
  assert.notStrictEqual(textResult.status, 64, textResult.stderr);
  const lines = textResult.stdout.trim().split('\n');
  assert.strictEqual(lines[0], 'surface\toldVersion\tnewVersion\tresult\tplannedAction');
  for (const row of report.rows) {
    const line = lines.find((item) => item.startsWith(`${row.surface}\t`));
    assert.ok(line, `${row.surface}: missing text row`);
    assert.ok(line.split('\t')[4], `${row.surface}: missing text action (${line})`);
  }
});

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
  installCodexSync(env);
  const log = stubCodex(env, { timeout: true });

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'probe timeout');
  const diagnostic = report.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_TIMEOUT');

  assert.ok(diagnostic, JSON.stringify(report.status.surfaces['codex-native'].diagnostics));
  assert.ok(diagnostic.probe.durationMs >= 100, JSON.stringify(diagnostic.probe));
  assert.strictEqual(queryCount(log, 'plugin list --json'), 1);
});

test('update --all cache reuses the original probe duration without reaping the process group twice', () => {
  const env = setup('probe-cache-timeout');
  fs.writeFileSync(path.join(env.binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const request = parseRequest([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ]);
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
    result = execute(request, inventory, {
      root: ROOT,
      sourceVersion: SOURCE_VERSION,
      env: {
        ...fixtureEnv(env),
        PATH: `${env.binDir}:${NODE_BASH_ONLY_PATH}`,
        DHPK_CODEX_PROBE_TIMEOUT_MS: '300',
      },
      spawn,
    });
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
  installCodexSync(env);
  const log = stubCodex(env, { invalid: true });

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  const report = parseJson(result, 'unparseable probe');
  const diagnostic = report.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_UNPARSEABLE');

  assert.ok(diagnostic, JSON.stringify(report.status.surfaces['codex-native'].diagnostics));
  assert.strictEqual(queryCount(log, 'plugin list --json'), 1);
});

test('update --all refreshes host queries after a mutating update', () => {
  const env = setup('probe-after-mutation');
  installCodexSync(env);
  const log = stubCodex(env, { afterMutation: true });

  const result = runCli([
    'update', '--all', '--yes', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'probe after mutation');

  assert.strictEqual(report.mutation.performed, true, JSON.stringify(report.rows));
  assert.strictEqual(queryCount(log, 'plugin list --json'), 2, fs.readFileSync(log, 'utf8'));
  assert.strictEqual(queryCount(log, 'plugin list --json', 'codex'), 1);
  assert.strictEqual(queryCount(log, 'debug prompt-input'), 2);
  assert.strictEqual(report.status.surfaces['codex-native'].cli.status, 'ENABLED');
});

test('update --all host action gives Cursor drift a quoted purge command', () => {
  const env = setup('cursor-action');
  env.project = path.join(env.root, "project's root");
  fs.mkdirSync(path.join(env.project, '.git'), { recursive: true });
  installCursorUser(env);
  writeStaleCursorCache(env);

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'Cursor cache action');
  const item = report.hostActions.find((action) => action.surface === 'cursor');
  const quotedProject = `'${env.project.replace(/'/g, "'\\''")}'`;

  assert.ok(item, JSON.stringify(report.hostActions));
  assert.match(item.action, /dhpk-install cursor update --reset --purge --yes --project-root/);
  assert.ok(item.action.includes(`--project-root ${quotedProject}`), item.action);
});

test('update --all --yes keeps the stale Cursor cache host-owned', () => {
  const env = setup('cursor-update-all');
  installCursorUser(env);
  const stale = writeStaleCursorCache(env);

  const result = runCli([
    'update', '--all', '--yes', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'Cursor update all');
  const row = report.rows.find((item) => item.surface === 'cursor');

  assert.strictEqual(row.result, 'HOST_OWNED', JSON.stringify(row));
  assert.ok(fs.existsSync(stale), stale);
});

test('update --all without dry-run keeps the existing four-column header', () => {
  const env = setup('non-dry-header');
  const result = runCli([
    'update', '--all', '--yes', '--project-root', env.project,
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  assert.strictEqual(result.stdout.split('\n')[0], 'surface\toldVersion\tnewVersion\tresult');
});

test('update --all skips an absent surface and continues after a failing surface', () => {
  const env = setup('continue');
  installCodexSync(env);
  installAgy(env);
  fs.writeFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), '{not-json\n');

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'continue');
  const bySurface = Object.fromEntries((report.rows || []).map((row) => [row.surface, row]));

  assert.ok(!rowSurfaces(report).includes('cursor'), JSON.stringify(report.rows));
  assert.ok(bySurface['codex-sync'], JSON.stringify(report.rows));
  assert.strictEqual(bySurface['codex-sync'].reasonCode, 'INVALID_RECEIPT');
  assert.ok(['BLOCKED', 'FAILED'].includes(bySurface['codex-sync'].result), JSON.stringify(bySurface['codex-sync']));
  assert.match(bySurface['codex-sync'].action, /^No action/);
  assert.ok(bySurface['agy-plugin'], JSON.stringify(report.rows));
  assert.notStrictEqual(bySurface['agy-plugin'].result, 'BLOCKED', JSON.stringify(bySurface['agy-plugin']));
});

test('package.json exposes setup:update', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.scripts['setup:update'], 'node scripts/dhpk-install.js update --all');
});

run('dhpk-install-update-all');
