'use strict';

// The launcher takes the dispatch settings a user set for the plugin (#2581).
// The client is a stub executable; no real Codex or AGY ever starts.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');

const ROOT = path.join(__dirname, '..');
const LAUNCHER = path.join(ROOT, 'scripts', 'cli-dispatch', 'dispatch-runtime', 'launch-cli-dispatch.js');

const STUB_CODEX = [
  '#!/usr/bin/bash',
  'out=; previous=',
  'for value in "$@"; do [ "$previous" = --output-last-message ] && out="$value"; previous="$value"; done',
  'printf "%s\\n" "$@" > provider-argv.txt',
  'cat > /dev/null',
  'echo stub-report > "$out"',
  '',
].join('\n');

function write(filePath, content, options) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, options);
}

const settingsBody = (options) => JSON.stringify({ pluginConfigs: { 'dhpk@dhpk': { options } } });

function sandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-settings-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  write(path.join(bin, 'codex'), STUB_CODEX, { mode: 0o755 });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home);
  return {
    root, home, project, bin,
    globalFile: path.join(home, '.claude', 'settings.json'),
    projectFile: path.join(project, '.claude', 'settings.json'),
    localFile: path.join(project, '.claude', 'settings.local.json'),
    remove: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function dispatch(box, { workdir = box.project, layers = [], env = {} } = {}) {
  const artifactRoot = path.join(workdir, '.dhpk', 'run');
  fs.mkdirSync(artifactRoot, { recursive: true, mode: 0o700 });
  const prompt = path.join(artifactRoot, 'prompt.txt');
  write(prompt, 'bounded task');
  const contextPath = path.join(artifactRoot, 'context.json');
  const scope = path.join(artifactRoot, 'scope.json');
  write(scope, JSON.stringify({
    artifact_root: artifactRoot,
    receipt_path: path.join(artifactRoot, 'receipt.json'),
    context_path: contextPath,
    assigned_files: ['provider-argv.txt'],
    report_only: true,
    runtime_path: `${box.bin}:/usr/bin`,
  }));
  const layerArgs = layers.flatMap((layer, index) => {
    const file = path.join(box.root, `layer-${index}.json`);
    write(file, JSON.stringify(layer));
    return ['--config-layer', file];
  });
  const environment = { ...process.env, HOME: box.home, ...env };
  delete environment.DHPK_DISPATCH_GLOBAL_SETTINGS;
  if (!('CLAUDE_PROJECT_DIR' in env)) delete environment.CLAUDE_PROJECT_DIR;
  if (!('CLAUDE_CONFIG_DIR' in env)) delete environment.CLAUDE_CONFIG_DIR;
  const result = spawnSync(process.execPath, [LAUNCHER,
    '--dispatching-agent', 'claude-code', '--execution-provider', 'codex',
    '--requested-role', 'codex-worker', '--mode', 'workspace-write',
    '--task-id', 'task-1', '--attempt-id', 'attempt-1',
    '--workdir', workdir, '--prompt', prompt, '--scope', scope,
    ...layerArgs,
  ], { encoding: 'utf8', env: environment, timeout: ANSWER_LIMIT_MS });
  const context = fs.existsSync(contextPath) ? JSON.parse(fs.readFileSync(contextPath, 'utf8')) : null;
  const argvPath = path.join(workdir, 'provider-argv.txt');
  const argv = fs.existsSync(argvPath) ? fs.readFileSync(argvPath, 'utf8').split('\n') : null;
  return { ...result, context, argv };
}

function withBox(body) {
  const box = sandbox();
  try {
    body(box);
  } finally {
    box.remove();
  }
}

function assertDeadline(result, seconds, source) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual([result.context.timeout_secs, result.context.timeout_source], [seconds, source]);
}

test('a settings file that holds only codex_timeout_secs sets the deadline without any layer file', () => withBox((box) => {
  write(box.projectFile, settingsBody({ codex_timeout_secs: '900' }));
  const result = dispatch(box);
  assertDeadline(result, 900, 'project:codex_timeout_secs');
  assert.ok(result.argv.includes('exec'), 'the stub client ran');
  assert.ok(result.stdout.includes('stub-report'), result.stdout);
}));

test('worker_target from the settings reaches the client arguments', () => withBox((box) => {
  write(box.globalFile, settingsBody({ worker_target: 'codex-cli/settings-model:high' }));
  const result = dispatch(box);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.context.requested_model, 'settings-model');
  assert.ok(result.argv.includes('settings-model'), result.argv.join(' '));
  assert.ok(result.argv.includes('model_reasoning_effort=high'), result.argv.join(' '));
}));

test('global settings apply, and project settings win over them', () => withBox((box) => {
  write(box.globalFile, settingsBody({ codex_worker_timeout_secs: '1800', worker_target: 'codex-cli/global-model' }));
  assertDeadline(dispatch(box), 1800, 'global:codex_worker_timeout_secs');
  fs.rmSync(path.join(box.project, '.dhpk'), { recursive: true });
  write(box.projectFile, settingsBody({ codex_timeout_secs: '900', worker_target: 'codex-cli/project-model' }));
  const result = dispatch(box);
  assertDeadline(result, 900, 'project:codex_timeout_secs');
  assert.strictEqual(result.context.requested_model, 'project-model');
}));

test('a layer file wins over both settings files', () => withBox((box) => {
  write(box.globalFile, settingsBody({ codex_timeout_secs: '1800' }));
  write(box.projectFile, settingsBody({ codex_worker_timeout_secs: '900', worker_target: 'codex-cli/project-model' }));
  const result = dispatch(box, { layers: [{ codex_timeout_secs: 30, worker_target: 'codex-cli/layer-model' }] });
  assertDeadline(result, 30, 'codex_timeout_secs');
  assert.strictEqual(result.context.requested_model, 'layer-model');
}));

test('settings.local.json is read instead of settings.json', () => withBox((box) => {
  write(box.projectFile, settingsBody({ codex_timeout_secs: '900' }));
  write(box.localFile, settingsBody({ codex_timeout_secs: '600' }));
  assertDeadline(dispatch(box), 600, 'project:codex_timeout_secs');
}));

test('an unset option is not a value, also when the environment carries one', () => withBox((box) => {
  write(box.projectFile, settingsBody({ hook_profile: 'strict' }));
  const result = dispatch(box, { env: { CLAUDE_PLUGIN_OPTION_CODEX_TIMEOUT_SECS: '500', CLAUDE_PLUGIN_OPTION_CODEX_WORKER_TIMEOUT_SECS: '600' } });
  assertDeadline(result, 360, 'default');
  assert.strictEqual(result.context.requested_model, null);
}));

test('a settings file that cannot be parsed blocks, naming the file and not its content', () => {
  for (const pick of ['globalFile', 'projectFile', 'localFile']) {
    withBox((box) => {
      write(box[pick], '{"api_secret":"super-secret-value",');
      const result = dispatch(box);
      assert.strictEqual(result.status, 65, `${pick}: ${result.stderr}`);
      assert.ok(result.stderr.includes(box[pick]), result.stderr);
      assert.ok(!result.stderr.includes('super-secret-value'), result.stderr);
      assert.deepStrictEqual([result.context, result.argv], [null, null], pick);
    });
  }
});

test('a removed key in the settings blocks and names its replacement', () => withBox((box) => {
  write(box.projectFile, settingsBody({ codex_fast_worker_timeout_secs: '30' }));
  const result = dispatch(box);
  assert.strictEqual(result.status, 65, result.stderr);
  assert.match(result.stderr, /removed config key codex_fast_worker_timeout_secs .*codex_worker_timeout_secs/);
  assert.strictEqual(result.argv, null);
}));

test('a worktree of the project finds the project settings', () => withBox((box) => {
  const git = (...args) => {
    const result = spawnSync('git', ['-C', box.project, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
  };
  fs.rmSync(path.join(box.project, '.git'), { recursive: true });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'seed');
  const worktree = path.join(box.root, 'linked');
  git('worktree', 'add', '-q', worktree);
  write(box.localFile, settingsBody({ codex_timeout_secs: '900' }));
  assertDeadline(dispatch(box, { workdir: worktree }), 900, 'project:codex_timeout_secs');
}));

test('CLAUDE_PROJECT_DIR names the project of the session', () => withBox((box) => {
  const session = path.join(box.root, 'session');
  write(path.join(session, '.claude', 'settings.json'), settingsBody({ codex_timeout_secs: '700' }));
  write(box.projectFile, settingsBody({ codex_timeout_secs: '900' }));
  assertDeadline(dispatch(box, { env: { CLAUDE_PROJECT_DIR: session } }), 700, 'project:codex_timeout_secs');
}));

test('a work directory in another repository reads the settings of the session project', () => withBox((box) => {
  const session = path.join(box.root, 'session-a');
  fs.mkdirSync(path.join(session, '.git'), { recursive: true });
  write(path.join(session, '.claude', 'settings.local.json'), settingsBody({ codex_timeout_secs: '800', worker_target: 'codex-cli/session-model' }));
  write(box.localFile, settingsBody({ codex_timeout_secs: '900', worker_target: 'codex-cli/repository-b-model' }));
  const result = dispatch(box, { workdir: box.project, env: { CLAUDE_PROJECT_DIR: session } });
  assertDeadline(result, 800, 'project:codex_timeout_secs');
  assert.strictEqual(result.context.requested_model, 'session-model');
}));

function assertProjectDirBlock(result, label) {
  assert.strictEqual(result.status, 65, `${label}: ${result.stderr}`);
  assert.match(result.stderr, /BLOCKED: CLAUDE_PROJECT_DIR .*give the project root or leave/, label);
  assert.deepStrictEqual([result.context, result.argv], [null, null], label);
}

test('a CLAUDE_PROJECT_DIR that names no directory blocks before the client starts', () => withBox((box) => {
  const session = path.join(box.root, 'session');
  fs.mkdirSync(session);
  const file = path.join(box.root, 'a-file');
  write(file, '');
  const values = {
    placeholder: '<session-project-root>',
    file,
    'below a file': path.join(file, 'below'),
    missing: path.join(box.root, 'missing'),
    'relative path to a directory': path.relative(process.cwd(), session),
  };
  for (const [label, value] of Object.entries(values)) {
    assertProjectDirBlock(dispatch(box, { env: { CLAUDE_PROJECT_DIR: value } }), label);
    fs.rmSync(path.join(box.project, '.dhpk'), { recursive: true });
  }
}));

test('a CLAUDE_PROJECT_DIR that cannot be inspected blocks', () => withBox((box) => {
  // Root and Windows ignore the mode, so the directory stays inspectable there.
  if (process.platform === 'win32' || process.getuid() === 0) return;
  const closed = path.join(box.root, 'closed');
  fs.mkdirSync(path.join(closed, 'session'), { recursive: true });
  fs.chmodSync(closed, 0o000);
  try {
    assertProjectDirBlock(dispatch(box, { env: { CLAUDE_PROJECT_DIR: path.join(closed, 'session') } }), 'closed');
  } finally {
    fs.chmodSync(closed, 0o755);
  }
}));

test('an empty CLAUDE_PROJECT_DIR leaves the repository of the work directory', () => withBox((box) => {
  write(box.projectFile, settingsBody({ codex_timeout_secs: '900' }));
  assertDeadline(dispatch(box, { env: { CLAUDE_PROJECT_DIR: '' } }), 900, 'project:codex_timeout_secs');
}));

test('the role time-out keys ship no manifest default, and a dispatch without a key gets 360', () => withBox((box) => {
  const { userConfig } = JSON.parse(readText('.claude-plugin', 'plugin.json'));
  for (const role of ['worker', 'reasoner', 'reviewer']) {
    const option = userConfig[`codex_${role}_timeout_secs`];
    assert.ok(!('default' in option), `codex_${role}_timeout_secs must have no default`);
    assert.match(option.description, /360 seconds apply when no .*key is set/, role);
  }
  assertDeadline(dispatch(box), 360, 'default');
}));

test('CLAUDE_CONFIG_DIR holds the global settings when it is set and not empty',() => withBox((box) => {
  const configDir = path.join(box.root, 'config');
  write(path.join(configDir, 'settings.json'), settingsBody({ codex_timeout_secs: '700' }));
  write(box.globalFile, settingsBody({ codex_timeout_secs: '900' }));
  assertDeadline(dispatch(box, { env: { CLAUDE_CONFIG_DIR: configDir } }), 700, 'global:codex_timeout_secs');
  fs.rmSync(path.join(box.project, '.dhpk'), { recursive: true });
  assertDeadline(dispatch(box, { env: { CLAUDE_CONFIG_DIR: '' } }), 900, 'global:codex_timeout_secs');
}));

test('DHPK_DISPATCH_GLOBAL_SETTINGS wins over CLAUDE_CONFIG_DIR', () => {
  const { resolveRoots } = require('../scripts/lib/plugin-settings');
  const environment = { DHPK_DISPATCH_GLOBAL_SETTINGS: '/override/settings.json', CLAUDE_CONFIG_DIR: '/config' };
  assert.strictEqual(resolveRoots(environment).globalSettingsPath, '/override/settings.json');
});

// The agent files tell how to run the launcher; their commands must be accepted by it.
const AGENTS = [
  ['codex-worker', 'codex', 'workspace-write'],
  ['codex-reasoner', 'codex', 'read-only'],
  ['codex-reviewer', 'codex', 'read-only'],
  ['agy-worker', 'agy', 'workspace-write'],
];
const readText = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

test('the launcher command of each agent file is accepted by the launcher', () => {
  const { parseArgs } = require(LAUNCHER);
  const { resolveRole } = require('../scripts/cli-dispatch/dispatch-runtime/cli-role-resolver');
  for (const [agent, provider, mode] of AGENTS) {
    const blocks = [...readText('agents', `${agent}.md`).matchAll(/```bash\n([\s\S]*?)```/g)]
      .map((match) => match[1].replace(/\\\n/g, ' '))
      .flatMap((block) => block.split('\n').filter((line) => line.includes('launch-cli-dispatch.js')));
    assert.strictEqual(blocks.length, 1, `${agent}: one launcher command`);
    assert.ok(blocks[0].trim().startsWith('CLAUDE_PROJECT_DIR="<session-project-root>" node '), `${agent}: ${blocks[0]}`);
    const tail = blocks[0].slice(blocks[0].indexOf('launch-cli-dispatch.js')).replace(/^\S+\s*/, '');
    const argv = (tail.match(/"[^"]*"|[^\s\[\]]+/g) || []).map((word) => word.replace(/^"|"$/g, '').replace(/<[^>]*>/g, '/x'));
    const options = parseArgs(argv);
    assert.deepStrictEqual([options['requested-role'], options['execution-provider'], options.mode], [agent, provider, mode], agent);
    assert.strictEqual(resolveRole({ requestedRole: agent, mode, provider }).status, 'RESOLVED', agent);
  }
});

test('the shared contract names every scope key and the settings the launcher reads', () => {
  const contract = readText('agent-traps', '_common', 'cli-worker-contract.md');
  for (const name of ['artifact_root', 'receipt_path', 'context_path', 'assigned_files', 'report_only', 'runtime_path',
    'worker_target', 'reasoner_target', 'reviewer_target', 'codex_timeout_secs', 'agy_worker_timeout_secs', 'settings.local.json']) {
    assert.ok(contract.includes(name), `cli-worker-contract.md must name ${name}`);
  }
});

run('cli-dispatch-settings');
