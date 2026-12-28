'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { ANSWER_LIMIT_MS, OUTER_LIMIT_MS, runUntilKilled } = require('./_lib/run-until-killed');
const { writeOwnedAgyInstall } = require('./_lib/agy-owned-install-fixture');
const { GROK_REFUSAL, inspectGrokSurface } = require('../scripts/lib/dhpk-install-status-grok');
const { materializeAgentsSkillsProjection } = require('../scripts/lib/agents-skills-package');
const { cursorCacheDrift } = require('../scripts/lib/dhpk-install-status');
const { LAST_UNINSTALL_RELEASE } = require('../scripts/lib/retired-install-routes');

// --- grok ---

// Behavioral tests for the `grok` status surface (#2543). Every case uses a
// stub client; no case starts a real Grok Build.

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const MODULE = path.join(ROOT, 'scripts', 'lib', 'dhpk-install-status-grok.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// A stub file that holds no text for a command means: exit 2 for that command.
const GROK_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_DIR/calls.log"
answer() {
  if [ -f "$STUB_DIR/$1.hang" ]; then
    : > "$STUB_DIR/$1.reached"
    exec /bin/cat /dev/zero >/dev/null
  fi
  if [ -f "$STUB_DIR/$1.big" ]; then exec head -c 9000000 /dev/zero; fi
  if [ -f "$STUB_DIR/$1.err" ]; then /bin/cat "$STUB_DIR/$1.err" >&2; fi
  if [ -f "$STUB_DIR/$1.out" ]; then /bin/cat "$STUB_DIR/$1.out"; exit 0; fi
  exit 2
}
case "$*" in
  '--version') answer version ;;
  'inspect --json') answer inspect ;;
  'plugin list --json') answer list ;;
esac
exit 3
`;

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

const writeJson = (file, value) => writeFile(file, `${JSON.stringify(value)}\n`);

const AGENTS = ['architect', 'planner', 'fast-worker'];
const registered = (names) => [
  { name: 'explore', source: { type: 'builtin' } },
  ...names.map((name) => ({ name: `dhpk:${name}`, source: { type: 'plugin' } })),
];

// A project, a client stub and one installed plugin directory.
function fixture(label, { version = SOURCE_VERSION, grokManifest = true } = {}) {
  const root = makeTempDir(`dhpk-grok-${label}-`);
  const dirs = {
    root,
    project: path.join(root, 'project'),
    home: path.join(root, 'home'),
    bin: path.join(root, 'bin'),
    stub: path.join(root, 'stub'),
    plugin: path.join(root, 'installed', 'dhpk'),
  };
  for (const dir of [dirs.project, dirs.home, dirs.bin, dirs.stub]) fs.mkdirSync(dir, { recursive: true });
  writeFile(path.join(dirs.bin, 'grok'), GROK_STUB, 0o755);
  writeJson(path.join(dirs.plugin, '.claude-plugin', 'plugin.json'), {
    name: 'dhpk', version, agents: AGENTS.map((name) => `./agents/${name}.md`),
  });
  if (grokManifest) writeJson(path.join(dirs.plugin, '.grok-plugin', 'plugin.json'), { name: 'dhpk', version });
  const env = {
    HOME: dirs.home,
    PATH: `${dirs.bin}:${NODE_BASH_ONLY_PATH}`,
    STUB_DIR: dirs.stub,
    DHPK_INSTALL_HISTORY_FILE: path.join(root, 'history.jsonl'),
  };
  const fx = { ...dirs, env };
  answer(fx, 'version', 'grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]\n');
  answer(fx, 'list', '[]\n');
  inspectAnswer(fx);
  return fx;
}

function answer(fx, command, text) {
  writeFile(path.join(fx.stub, `${command}.out`), text);
}

function pluginEntry(fx, overrides = {}) {
  return {
    name: 'dhpk', scope: 'user', path: fx.plugin, enabled: true, trusted: true,
    provides: { skills: 21, agents: 0 }, ...overrides,
  };
}

function inspectAnswer(fx, { plugin = {}, agents = registered(AGENTS), plugins = null } = {}) {
  answer(fx, 'inspect', JSON.stringify({ plugins: plugins || [pluginEntry(fx, plugin)], agents }));
}

function calls(fx) {
  const log = path.join(fx.stub, 'calls.log');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
}

function inspect(fx, options = {}) {
  return inspectGrokSurface({
    projectRoot: fx.project,
    env: fx.env,
    sourceVersion: SOURCE_VERSION,
    sourceCommitSha: null,
    timeoutMs: ANSWER_LIMIT_MS,
    ...options,
  });
}

const codes = (report) => report.diagnostics.map((item) => item.code);

function assertUnavailable(report, reason) {
  assert.strictEqual(report.state, 'UNAVAILABLE', JSON.stringify(report));
  assert.strictEqual(report.installed, null);
  assert.deepStrictEqual(codes(report), ['GROK_UNAVAILABLE']);
  assert.strictEqual(report.diagnostics[0].severity, 'warning');
  assert.match(report.diagnostics[0].message, reason);
}

test('a listed plugin with every agent and the source version is CURRENT', () => {
  const fx = fixture('current');
  const report = inspect(fx);
  assert.strictEqual(report.state, 'CURRENT', JSON.stringify(report.diagnostics));
  assert.strictEqual(report.installed, true);
  assert.strictEqual(report.enabled, true);
  assert.deepStrictEqual(report.client, { version: '2.0.25' });
  assert.deepStrictEqual(report.agents, { registered: 3, expected: 3 });
  assert.strictEqual(report.scopes.user.installedVersion, SOURCE_VERSION);
  assert.strictEqual(report.scopes.user.resolvedPath, fx.plugin);
  assert.deepStrictEqual(calls(fx), ['--version', 'inspect --json', 'plugin list --json']);
});

test('a plugin of project scope is reported in the project scope', () => {
  const fx = fixture('project-scope');
  inspectAnswer(fx, { plugin: { scope: 'project' } });
  const report = inspect(fx);
  assert.strictEqual(report.scopes.project.installed, true);
  assert.strictEqual(report.scopes.user, undefined);
});

test('a dhpk directory on disk that inspect does not list is ABSENT', () => {
  const fx = fixture('absent');
  writeJson(path.join(fx.home, '.grok', 'installed-plugins', 'dhpk', '.claude-plugin', 'plugin.json'), {
    name: 'dhpk', version: SOURCE_VERSION,
  });
  inspectAnswer(fx, { plugins: [{ name: 'dhpk-stacks', path: fx.plugin, enabled: true, trusted: true }] });
  const report = inspect(fx);
  assert.strictEqual(report.state, 'ABSENT');
  assert.strictEqual(report.installed, false);
  assert.deepStrictEqual(report.diagnostics, []);
  assert.strictEqual(report.nextStep, null);
});

test('a disabled and an untrusted plugin are drift', () => {
  for (const [field, code] of [['enabled', 'PLUGIN_DISABLED'], ['trusted', 'PLUGIN_UNTRUSTED']]) {
    const fx = fixture(field);
    inspectAnswer(fx, { plugin: { [field]: false } });
    const report = inspect(fx);
    assert.strictEqual(report.state, 'DRIFT', code);
    assert.deepStrictEqual(codes(report), [code]);
    assert.strictEqual(report.diagnostics[0].severity, 'drift');
  }
});

test('another version in the manifest at the reported path is VERSION_DRIFT', () => {
  const fx = fixture('version', { version: '0.0.1' });
  const report = inspect(fx);
  assert.deepStrictEqual(codes(report), ['VERSION_DRIFT']);
  assert.match(report.diagnostics[0].message, /0\.0\.1/);
  assert.strictEqual(report.scopes.user.installedVersion, '0.0.1');
});

test('the .grok-plugin manifest gives the version before the Claude manifest does', () => {
  const fx = fixture('grok-manifest');
  writeJson(path.join(fx.plugin, '.grok-plugin', 'plugin.json'), { name: 'dhpk', version: '0.0.2' });
  assert.strictEqual(inspect(fx).scopes.user.installedVersion, '0.0.2');
});

test('a package with no .grok-plugin manifest is read from its Claude manifest', () => {
  const fx = fixture('claude-manifest', { version: '0.0.3', grokManifest: false });
  assert.strictEqual(inspect(fx).scopes.user.installedVersion, '0.0.3');
});

test('fewer registered dhpk agents than the manifest lists is AGENTS_MISSING', () => {
  const fx = fixture('agents');
  // `provides.agents` counts what the package offers, not what was registered.
  inspectAnswer(fx, { plugin: { provides: { agents: 3 } }, agents: registered(['architect']) });
  const report = inspect(fx);
  assert.deepStrictEqual(codes(report), ['AGENTS_MISSING']);
  assert.match(report.diagnostics[0].message, /1 of 3/);
  assert.deepStrictEqual(report.agents, { registered: 1, expected: 3 });
});

test('the next step is the Grok update for a copy that plugin list names', () => {
  const fx = fixture('grok-owned');
  answer(fx, 'list', JSON.stringify([{ name: 'dhpk', version: SOURCE_VERSION }]));
  assert.strictEqual(inspect(fx).nextStep.command, 'grok plugin update dhpk');
});

test('the next step is the claude status for a copy that plugin list does not name', () => {
  const fx = fixture('claude-owned');
  const { nextStep } = inspect(fx);
  assert.strictEqual(nextStep.command, `dhpk-install claude status --project-root ${fx.project}`);
});

test('a plugin list that fails keeps the state and says so in the next step', () => {
  const fx = fixture('list-failed');
  fs.rmSync(path.join(fx.stub, 'list.out'));
  const report = inspect(fx);
  assert.strictEqual(report.state, 'CURRENT');
  assert.strictEqual(report.nextStep.command, 'grok plugin list --json');
  assert.match(report.nextStep.summary, /exit 2/);
});

test('no grok on PATH is UNAVAILABLE', () => {
  const fx = fixture('no-client');
  fs.rmSync(path.join(fx.bin, 'grok'));
  assertUnavailable(inspect(fx), /not found on PATH/);
});

test('a grok inside the project is not run', () => {
  const fx = fixture('inside');
  const bin = path.join(fx.project, 'bin');
  writeFile(path.join(bin, 'grok'), GROK_STUB, 0o755);
  const report = inspect(fx, { env: { ...fx.env, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` } });
  assertUnavailable(report, /inside the project/);
  assert.deepStrictEqual(calls(fx), []);
});

test('a client of another product is UNAVAILABLE and is asked nothing more', () => {
  const fx = fixture('other-product');
  answer(fx, 'version', 'grok-cli 1.0.0\n');
  assertUnavailable(inspect(fx), /not Grok Build/);
  assert.deepStrictEqual(calls(fx), ['--version']);
});

test('a failed command is UNAVAILABLE with the cleaned end of the error text', () => {
  const fx = fixture('failed');
  fs.rmSync(path.join(fx.stub, 'inspect.out'));
  writeFile(path.join(fx.stub, 'inspect.err'), `${'x'.repeat(5000)}\u001b[31mbroken config\u202e token=abc123\n`);
  const report = inspect(fx);
  assertUnavailable(report, /inspect --json.*exit 2.*broken config/);
  const { message } = report.diagnostics[0];
  assert.doesNotMatch(message, /\u001b|\u202e|abc123|\n/);
  assert.ok(message.length < 600, `${message.length}`);
});

test('an answer that is not JSON is UNAVAILABLE', () => {
  const fx = fixture('not-json');
  answer(fx, 'inspect', 'not json\n');
  assertUnavailable(inspect(fx), /not JSON/);
});

test('an answer without an expected field is UNAVAILABLE and names the field', () => {
  const fx = fixture('fields');
  const entry = pluginEntry(fx);
  const cases = [
    [{ agents: [] }, /"plugins"/],
    [{ plugins: [] }, /"agents"/],
    [{ plugins: [{ ...entry, enabled: 'yes' }], agents: [] }, /"plugins\[\]\.enabled"/],
    [{ plugins: [{ ...entry, trusted: undefined }], agents: [] }, /"plugins\[\]\.trusted"/],
    [{ plugins: [{ ...entry, path: 'relative' }], agents: [] }, /"plugins\[\]\.path"/],
  ];
  for (const [payload, reason] of cases) {
    answer(fx, 'inspect', JSON.stringify(payload));
    assertUnavailable(inspect(fx), reason);
  }
});

test('a manifest that cannot be read at the reported path is UNAVAILABLE', () => {
  const fx = fixture('manifest');
  writeFile(path.join(fx.plugin, '.grok-plugin', 'plugin.json'), 'not json');
  assertUnavailable(inspect(fx), /\.grok-plugin/);
  writeJson(path.join(fx.plugin, '.grok-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  writeJson(path.join(fx.plugin, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  assertUnavailable(inspect(fx), /"agents"/);
  fs.rmSync(path.join(fx.plugin, '.claude-plugin'), { recursive: true });
  assertUnavailable(inspect(fx), /\.claude-plugin/);
});

test('an answer over the size limit is UNAVAILABLE', () => {
  const fx = fixture('too-large');
  writeFile(path.join(fx.stub, 'inspect.big'), '');
  assertUnavailable(inspect(fx), /inspect --json.*larger than 8388608 bytes/);
});

// The step of each diagnostic code, as `status` completes it.
function stepsByCode(fx) {
  const report = JSON.parse(cli(fx, ['grok', 'status', '--json']).stdout);
  return Object.fromEntries(report.surfaces.grok.diagnostics.map((item) => [item.code, item.remediation[0]]));
}

test('a disabled or untrusted copy of Grok Build gets the step that repairs it', () => {
  const fx = fixture('grok-disabled', { version: '0.0.1' });
  answer(fx, 'list', JSON.stringify([{ name: 'dhpk' }]));
  inspectAnswer(fx, { plugin: { enabled: false, trusted: false } });
  const steps = stepsByCode(fx);
  assert.strictEqual(steps.PLUGIN_DISABLED.command, 'grok plugin enable dhpk');
  assert.strictEqual(steps.PLUGIN_UNTRUSTED.command, null);
  assert.match(steps.PLUGIN_UNTRUSTED.summary, /\/plugins.*docs\/platform-installation\.md#grok-build/);
  assert.strictEqual(steps.VERSION_DRIFT.command, 'grok plugin update dhpk');
  const update = cli(fx, ['update', '--all', '--dry-run', '--json']);
  const row = JSON.parse(update.stdout).rows.find((item) => item.surface === 'grok');
  assert.match(row.reason, /grok plugin enable dhpk/);
});

test('a disabled or untrusted copy of Claude Code keeps the pointer to Claude Code', () => {
  const fx = fixture('claude-disabled');
  inspectAnswer(fx, { plugin: { enabled: false, trusted: false } });
  const steps = stepsByCode(fx);
  for (const code of ['PLUGIN_DISABLED', 'PLUGIN_UNTRUSTED']) {
    assert.match(steps[code].command, /^dhpk-install claude status /, code);
  }
});

test('verify --upgrade-plan shows the step of missing agents beside an older version', () => {
  for (const [label, list, step] of [
    ['plan-grok', [{ name: 'dhpk' }], /^grok plugin update dhpk$/],
    ['plan-claude', [], /^dhpk-install claude status /],
  ]) {
    for (const version of [SOURCE_VERSION, '0.0.1']) {
      const fx = fixture(`${label}-${version}`, { version });
      answer(fx, 'list', JSON.stringify(list));
      inspectAnswer(fx, { agents: registered([]) });
      const result = cli(fx, ['verify', '--upgrade-plan', '--json']);
      assert.strictEqual(result.status, 1, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.ok(report.classified.upgradeRequired.some((item) => item.code === 'AGENTS_MISSING'), result.stdout);
      assert.strictEqual(report.upgradePlan.verdict, 'CHANGES_PENDING', result.stdout);
      const steps = report.upgradePlan.steps.filter((item) => item.surface === 'grok');
      assert.strictEqual(steps.length, 1, result.stdout);
      assert.match(steps[0].command, step);
    }
  }
});

test('a client that does not answer in time is UNAVAILABLE', () => {
  const fx = fixture('timeout');
  writeFile(path.join(fx.stub, 'inspect.hang'), '');
  const { result } = runUntilKilled({
    limitMs: 500,
    run: (timeoutMs) => inspect(fx, { timeoutMs }),
    killed: (report) => /timed out/.test(report.reason || ''),
    reached: () => fs.existsSync(path.join(fx.stub, 'inspect.reached')),
  });
  assertUnavailable(result, /timed out/);
});

test('offline starts no client', () => {
  const fx = fixture('offline');
  assertUnavailable(inspect(fx, { offline: true }), /--offline/);
  assert.deepStrictEqual(calls(fx), []);
});

test('the module holds no path of a Grok directory', () => {
  const source = fs.readFileSync(MODULE, 'utf8');
  assert.doesNotMatch(source, /\.grok(?![-\w])|installed-plugins|GROK_HOME/);
});

function cli(fx, args, env = fx.env) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: fx.project, env, encoding: 'utf8', timeout: OUTER_LIMIT_MS,
  });
  assert.strictEqual(result.error, undefined, result.stderr);
  return result;
}

test('grok status prints the client version and the agent count', () => {
  const fx = fixture('cli-status');
  inspectAnswer(fx, { agents: registered(['architect']) });
  const json = cli(fx, ['grok', 'status', '--json']);
  assert.strictEqual(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.strictEqual(report.surfaces.grok.client.version, '2.0.25');
  assert.deepStrictEqual(report.surfaces.grok.agents, { registered: 1, expected: 3 });
  assert.strictEqual(report.summary.verdict, 'DRIFT');
  assert.strictEqual(report.plan, null);
  assert.ok(report.surfaces.grok.remediation.some((entry) => /claude status/.test(entry.command)));
  const text = cli(fx, ['grok', 'status', '--strict']);
  assert.strictEqual(text.status, 1, text.stderr);
  assert.match(text.stdout, /grok=2\.0\.25 agents=1\/3/);
  assert.match(text.stdout, /\[AGENTS_MISSING\]/);
});

test('grok status without a client is not ABSENT and passes strict', () => {
  const fx = fixture('cli-unavailable');
  fs.rmSync(path.join(fx.bin, 'grok'));
  const result = cli(fx, ['grok', 'status', '--strict', '--json']);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).summary.verdict, 'UNAVAILABLE');
  assert.match(cli(fx, ['grok', 'status']).stdout, /verdict=UNAVAILABLE[\s\S]*not found on PATH/);
});

test('the refusal keeps its text when the commands come from the registry', () => {
  assert.strictEqual(GROK_REFUSAL, 'dhpk-install has only `status` for Grok Build. Grok Build manages its plugins itself: '
    + '`grok plugin update dhpk`, `grok plugin uninstall dhpk`; `grok inspect` shows what it loads.');
});

test('every other action is refused with the Grok commands and starts no client', () => {
  const fx = fixture('cli-refused');
  const refused = [
    ['install'], ['update'], ['uninstall'], ['plan'], ['verify'], ['enable'],
    ['update', '--reset', '--yes'], ['install', '--scope', 'user'],
  ];
  for (const args of refused) {
    const result = cli(fx, ['grok', ...args]);
    assert.strictEqual(result.status, 64, `${args}: ${result.stdout}`);
    for (const command of ['grok plugin update dhpk', 'grok plugin uninstall dhpk', 'grok inspect']) {
      assert.ok(result.stderr.includes(command), `${args}: ${result.stderr}`);
    }
  }
  const help = cli(fx, ['grok', '--help']);
  assert.strictEqual(help.status, 0, help.stderr);
  assert.match(help.stdout, /actions: status\n[\s\S]*grok plugin update dhpk/);
  assert.deepStrictEqual(calls(fx), []);
});

test('update --all changes nothing for Grok and prints the step', () => {
  const fx = fixture('cli-update-all');
  answer(fx, 'list', JSON.stringify([{ name: 'dhpk' }]));
  for (const flags of [['--dry-run'], ['--yes'], ['--reset', '--dry-run']]) {
    const result = cli(fx, ['update', '--all', ...flags, '--json']);
    assert.strictEqual(result.status, 0, `${flags}: ${result.stderr}${result.stdout}`);
    const report = JSON.parse(result.stdout);
    const row = report.rows.find((item) => item.surface === 'grok');
    assert.strictEqual(row.result, 'HOST_OWNED', JSON.stringify(row));
    assert.match(row.reason, /grok plugin update dhpk/);
    assert.ok(report.hostActions.some((item) => item.surface === 'grok' && /grok plugin update dhpk/.test(item.action)));
    assert.strictEqual(report.mutation.performed, false);
  }
  const text = cli(fx, ['update', '--all', '--yes']);
  assert.match(text.stdout, /host-owned\tgrok\t.*grok plugin update dhpk/);
  const allowed = new Set(['--version', 'inspect --json', 'plugin list --json']);
  assert.deepStrictEqual(calls(fx).filter((call) => !allowed.has(call)), []);
});

test('testInspectGrok_CliIsVersionManagerShim_ReasonCodeShown', () => {
  const fx = fixture('shim');
  fs.rmSync(path.join(fx.bin, 'grok'));
  fs.writeFileSync(path.join(fx.bin, 'grok'), '#!/bin/sh\n# asdf-plugin: grok 1\nexit 0\n', { mode: 0o755 });
  assertUnavailable(inspect(fx), /\(host-cli-version-manager-shim\): grok on PATH is a shim of a version manager/);
});

test('a reset of an unavailable Grok does not call it absent and does not fail', () => {
  const fx = fixture('cli-reset-unavailable');
  fs.rmSync(path.join(fx.bin, 'grok'));
  const result = cli(fx, ['update', '--all', '--reset', '--dry-run', '--json']);
  assert.strictEqual(result.status, 0, result.stderr);
  const row = JSON.parse(result.stdout).rows.find((item) => item.surface === 'grok');
  assert.strictEqual(row.reasonCode, 'GROK_UNAVAILABLE', JSON.stringify(row));
  assert.notStrictEqual(row.result, 'ABSENT');
});

// --- agy legacy cursor cache ---

// Issue #2241: status of a legacy AGY install and of the Cursor marketplace
// cache, which is distinguishable from a stale install when the only drift is
// host-owned.

const PROBE = path.join(ROOT, 'scripts', 'release', 'consumer-platform-probe.js');
const LEGACY = path.join('.gemini', 'antigravity-cli', 'plugins', 'dhpk');

function writeFileCursorCache(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-2241-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, project, home, codexHome: path.join(home, '.codex') };
}

function runCli(args, env, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      HOME: env.home,
      CODEX_HOME: env.codexHome,
      PATH: extraEnv.PATH || NODE_BASH_ONLY_PATH,
      XDG_STATE_HOME: path.join(path.dirname(env.home), 'xdg-state'),
      ...extraEnv,
    },
  });
}

function statusReport(surface, env, extraEnv = {}) {
  const res = runCli([surface, 'status', '--project-root', env.project, '--offline', '--json'], env, extraEnv);
  assert.ok(res.stdout, `${surface} status produced no stdout: ${res.stderr}`);
  return JSON.parse(res.stdout).surfaces[surface];
}

function remediationCommands(surface) {
  return (surface.remediation || []).map((entry) => entry.command).filter(Boolean);
}

function remediationText(surface) {
  return (surface.remediation || []).map((entry) => `${entry.summary}\n${entry.command || ''}`).join('\n');
}

function installLegacyAgy(env) {
  const target = writeOwnedAgyInstall(path.join(env.home, LEGACY), { version: SOURCE_VERSION });
  return { target };
}

function cursorCacheFile(home, version) {
  const file = path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash', '.claude-plugin', 'plugin.json');
  writeFileCursorCache(file, `${JSON.stringify({ name: 'dhpk', version })}\n`);
}

test('legacy receipt-owned AGY status remediation offers no command, not even a migration', () => {
  const env = setup('agy-legacy');
  const { target } = installLegacyAgy(env);
  const report = statusReport('agy-plugin', env);
  assert.strictEqual(report.state, 'STALE', JSON.stringify(report.diagnostics));
  assert.ok(report.diagnostics.some((entry) => entry.code === 'RETIRED_ROUTE'), JSON.stringify(report.diagnostics));
  assert.deepStrictEqual(remediationCommands(report), []);
  const text = remediationText(report);
  assert.ok(text.includes(`Back up ${target}`) && text.includes(LAST_UNINSTALL_RELEASE), text);
});

test('absent AGY install suggests no migrate command', () => {
  const env = setup('agy-absent');
  const report = statusReport('agy-plugin', env);
  assert.strictEqual(report.state, 'ABSENT');
  assert.ok(!remediationCommands(report).some((command) => /migrate/.test(command)), JSON.stringify(report.remediation));
  assert.doesNotMatch(remediationText(report), /migrate/);
});

test('invalid AGY receipt stays INVALID_RECEIPT and suggests no migrate', () => {
  const env = setup('agy-invalid');
  const { target } = installLegacyAgy(env);
  writeFileCursorCache(path.join(target, 'provenance.json'), '{not-json}\n');
  const report = statusReport('agy-plugin', env);
  assert.strictEqual(report.state, 'BLOCKED');
  assert.ok(report.diagnostics.some((entry) => entry.code === 'INVALID_RECEIPT'), JSON.stringify(report.diagnostics));
  assert.ok(!report.diagnostics.some((entry) => entry.code === 'LEGACY_MIGRATED_LINK'), JSON.stringify(report.diagnostics));
  assert.ok(!remediationCommands(report).some((command) => /migrate/.test(command)), JSON.stringify(report.remediation));
});

test('missing agy binary keeps the AGY runtime probe UNAVAILABLE', () => {
  const env = setup('agy-unavailable');
  const sourceRoot = path.join(env.root, 'probe-source');
  const projectRoot = path.join(env.root, 'probe-project');
  fs.mkdirSync(sourceRoot, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  writeFileCursorCache(path.join(sourceRoot, 'skills', 'dhpk-probe', 'SKILL.md'), '---\nname: dhpk-probe\ndescription: Sample\n---\n# Skill\n');
  materializeAgentsSkillsProjection({
    root: sourceRoot,
    sourceRoot,
    projectRoot,
    inventory: {
      schema: 'dhpk.distribution-inventory.v2',
      skills: [{
        id: 'probe',
        name: 'dhpk-probe',
        path: 'skills/dhpk-probe',
        lifecycle: 'promoted',
        surfaces: ['agy-plugin'],
      }],
      surface_membership: { 'agy-plugin': ['probe'] },
      project_agent_projection: {
        schema: 'dhpk.project-agent-projection.v1',
        scope: 'project',
        owner: 'dhpk.project-agent-projection',
        managed_root: '.agents/skills',
        receipt: '.agents/.dhpk-installed.json',
        profiles: {
          'portable-core': {
            version: 'portable-core-v1',
            compatibility_mode: 'portable-core',
            stable_ids: ['probe'],
            hosts: ['agy'],
          },
        },
        hosts: {
          agy: {
            surface: 'agy-plugin',
            evidence_source: 'entry_surfaces',
            shape: 'project-skill-direct-file',
            transform: { id: 'agy-project-direct-file', version: '1' },
          },
          claude: {
            surface: 'claude-core',
            evidence_source: 'entry_surfaces',
            shape: 'project-skill-directory',
            transform: { id: 'claude-project-skill', version: '1' },
          },
          codex: {
            surface: 'codex-sync',
            evidence_source: 'entry_surfaces',
            shape: 'project-skill-directory',
            transform: { id: 'codex-project-skill', version: '1' },
          },
          cursor: {
            surface: 'cursor-plugin',
            evidence_source: 'entry_surfaces',
            shape: 'project-skill-directory',
            transform: { id: 'cursor-project-skill', version: '1' },
          },
        },
        dependencies: {},
      },
    },
    profileId: 'portable-core',
    requestedHosts: ['agy'],
  });
  const probe = spawnSync(process.execPath, [
    PROBE, '--platform', 'agy-project', '--package-root', projectRoot, '--execute',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH, HOME: env.home },
  });
  assert.strictEqual(probe.status, 0, `${probe.stdout}\n${probe.stderr}`);
  const payload = JSON.parse(probe.stdout);
  assert.strictEqual(payload.status, 'UNAVAILABLE', JSON.stringify(payload));
  const report = statusReport('agy-plugin', env, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(report.state, 'ABSENT');
  assert.ok(!remediationCommands(report).some((command) => /migrate/.test(command)));
});

test('foreign or modified AGY targets never receive a migrate suggestion', () => {
  const foreignEnv = setup('agy-foreign');
  const foreign = path.join(foreignEnv.home, LEGACY);
  fs.mkdirSync(path.join(foreign, '.git'), { recursive: true });
  writeFileCursorCache(path.join(foreign, 'plugin.json'), '{"name":"foreign"}\n');
  const foreignReport = statusReport('agy-plugin', foreignEnv);
  assert.strictEqual(foreignReport.state, 'BLOCKED');
  assert.ok(foreignReport.diagnostics.some((entry) => entry.code === 'FOREIGN_CHECKOUT'), JSON.stringify(foreignReport.diagnostics));
  assert.ok(!remediationCommands(foreignReport).some((command) => /migrate/.test(command)), JSON.stringify(foreignReport.remediation));

  const modifiedEnv = setup('agy-modified');
  const { target } = installLegacyAgy(modifiedEnv);
  fs.appendFileSync(path.join(target, 'agents', 'sample.md'), '\n# local edit\n');
  const modifiedReport = statusReport('agy-plugin', modifiedEnv);
  assert.strictEqual(modifiedReport.state, 'BLOCKED');
  assert.ok(modifiedReport.diagnostics.some((entry) => entry.code === 'MODIFIED_MANAGED'), JSON.stringify(modifiedReport.diagnostics));
  assert.ok(!remediationCommands(modifiedReport).some((command) => /migrate/.test(command)), JSON.stringify(modifiedReport.remediation));
});

function cacheManifest(home, hash, content) {
  const file = path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', hash, '.claude-plugin', 'plugin.json');
  writeFileCursorCache(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

function localManifest(home, relative, version) {
  writeFileCursorCache(path.join(home, '.cursor', 'plugins', 'local', relative), JSON.stringify({ version }));
}

test('a drifted Cursor cache gives one warning with the exact shape', () => {
  const { home } = setup('cache-shape');
  assert.deepStrictEqual(cursorCacheDrift(home, '1.0.0'), []);
  const manifest = cacheManifest(home, 'abc123', { version: '0.1.0' });
  const [warning, ...rest] = cursorCacheDrift(home, '1.0.0');
  assert.deepStrictEqual(rest, []);
  assert.deepStrictEqual(
    [warning.code, warning.path, warning.cache_version, warning.ssot_versions],
    ['cursor_marketplace_hash_cache_drift', manifest, '0.1.0', ['1.0.0']],
  );
  assert.match(warning.message, /Do not hand-delete the hash cache/);
  cacheManifest(home, 'abc123', { version: '1.0.0' });
  assert.deepStrictEqual(cursorCacheDrift(home, '1.0.0'), []);
});

test('local package versions join the expected versions, sorted', () => {
  const { home } = setup('cache-local');
  localManifest(home, path.join('dhpk-agent', 'plugin.json'), '2.0.0');
  localManifest(home, path.join('dhpk-cursor', '.cursor-plugin', 'plugin.json'), '1.5.0');
  localManifest(home, path.join('dhpk', '.cursor-plugin', 'plugin.json'), '1.2.0');
  cacheManifest(home, 'matches-local', { version: '2.0.0' });
  const stale = cacheManifest(home, 'stale', { version: '0.9.0' });
  assert.deepStrictEqual(
    cursorCacheDrift(home, '1.0.0').map((item) => [item.path, item.ssot_versions]),
    [[stale, ['1.0.0', '1.2.0', '1.5.0', '2.0.0']]],
  );
  // A local package alone defines the expected versions.
  assert.deepStrictEqual(cursorCacheDrift(home, null).map((item) => item.path), [stale]);
});

test('without any expected version no cache warns', () => {
  const { home } = setup('cache-no-version');
  cacheManifest(home, 'abc123', { version: '0.1.0' });
  for (const version of [undefined, null, '', 7]) assert.deepStrictEqual(cursorCacheDrift(home, version), []);
});

test('drifted caches are listed in code-point order; hidden and unusable ones are skipped', () => {
  const { home } = setup('cache-order');
  const second = cacheManifest(home, 'a', { version: '0.2.0' });
  const first = cacheManifest(home, 'M', { version: '0.1.0' });
  const third = cacheManifest(home, 'z', { version: '0.3.0' });
  cacheManifest(home, '.hidden', { version: '0.1.0' });
  cacheManifest(home, 'broken', '{not json');
  cacheManifest(home, 'list', '[1, 2]');
  cacheManifest(home, 'missing-version', { name: 'dhpk' });
  cacheManifest(home, 'empty-version', { version: '' });
  cacheManifest(home, 'numeric-version', { version: 3 });
  fs.mkdirSync(path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'no-manifest'), { recursive: true });
  assert.deepStrictEqual(cursorCacheDrift(home, '1.0.0').map((item) => item.path), [first, second, third]);
});

test('Cursor cache drift beside a leftover receipt names no write of it', () => {
  const env = setup('cursor-cache-retired');
  writeFileCursorCache(path.join(env.project, '.cursor', '.dhpk-installed.json'), '{}\n');
  cursorCacheFile(env.home, '0.0.1');
  const report = statusReport('cursor', env);
  assert.strictEqual(report.state, 'STALE', JSON.stringify(report.diagnostics));
  assert.ok(report.diagnostics.some((entry) => entry.code === 'CACHE_DRIFT' && entry.scope === 'user' && entry.severity === 'notice'), JSON.stringify(report.diagnostics));
  assert.ok(report.diagnostics.some((entry) => entry.code === 'RETIRED_ROUTE'), JSON.stringify(report.diagnostics));
  assert.ok(!remediationCommands(report).some((command) => /cursor (update|install)/.test(command)), JSON.stringify(report.remediation));
});

run('dhpk-install-status-grok');
