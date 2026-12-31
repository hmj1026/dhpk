'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');
const catalog = require('../manifests/provider-model-catalog.json');
const hostProfiles = require('../manifests/host-profiles.json');

// --- cli dispatch settings ---

// The launcher takes the dispatch settings a user set for the plugin (#2581).
// The client is a stub executable; no real Codex or AGY ever starts.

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

test('the Codex time-out keys ship no manifest default, and a dispatch without a key gets 360', () => withBox((box) => {
  const { userConfig } = JSON.parse(readText('.claude-plugin', 'plugin.json'));
  for (const name of ['', '_worker', '_reasoner', '_reviewer']) {
    const key = `codex${name}_timeout_secs`;
    assert.ok(!('default' in userConfig[key]), `${key} must have no default`);
    assert.match(userConfig[key].description, /360 seconds apply when no .*key is set/, key);
  }
  assertDeadline(dispatch(box), 360, 'default');
}));

test('CLAUDE_CONFIG_DIR holds the global settings when it is set and not empty', () => withBox((box) => {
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
// [agent file, requested role, CLI, mode]. The forwarders run the command of their cli-* file.
const AGENTS = [
  ['cli-worker', 'cli-worker', 'codex', 'workspace-write'],
  ['cli-worker', 'cli-worker', 'agy', 'workspace-write'],
  ['cli-worker', 'cli-worker', 'grok', 'workspace-write'],
  ['cli-worker', 'codex-worker', 'codex', 'workspace-write'],
  ['cli-worker', 'agy-worker', 'agy', 'workspace-write'],
  ['cli-reasoner', 'cli-reasoner', 'codex', 'read-only'],
  ['cli-reasoner', 'cli-reasoner', 'grok', 'read-only'],
  ['cli-reasoner', 'codex-reasoner', 'codex', 'read-only'],
  ['cli-reviewer', 'cli-reviewer', 'codex', 'read-only'],
  ['cli-reviewer', 'cli-reviewer', 'grok', 'read-only'],
  ['cli-reviewer', 'codex-reviewer', 'codex', 'read-only'],
];
const readText = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

test('the launcher command of each agent file is accepted by the launcher', () => {
  const { parseArgs } = require(LAUNCHER);
  const { resolveRole } = require('../scripts/cli-dispatch/dispatch-runtime/cli-role-resolver');
  for (const [file, agent, provider, mode] of AGENTS) {
    const blocks = [...readText('agents', `${file}.md`).matchAll(/```bash\n([\s\S]*?)```/g)]
      .map((match) => match[1].replace(/\\\n/g, ' '))
      .flatMap((block) => block.split('\n').filter((line) => line.includes('launch-cli-dispatch.js')));
    assert.strictEqual(blocks.length, 1, `${agent}: one launcher command`);
    assert.ok(blocks[0].trim().startsWith('CLAUDE_PROJECT_DIR="<session-project-root>" node '), `${agent}: ${blocks[0]}`);
    const tail = blocks[0].slice(blocks[0].indexOf('launch-cli-dispatch.js')).replace(/^\S+\s*/, '')
      .replace(/<(?:codex|agy|grok)(?:\|(?:codex|agy|grok))+>/, provider).replace('<requested-role>', agent);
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

// --- fast worker selection ---

const SELECTOR = path.join(ROOT, 'scripts', 'fast-worker-selector.js');
const { parseTarget } = require('../scripts/lib/dispatch-config');
const { detectHost } = require('../scripts/lib/host-detection');
const SESSION_START = path.join(ROOT, 'scripts', 'hooks', 'session-start.sh');
const selector = require(SELECTOR);

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function fakeCli(dir, name) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, name), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  return bin;
}

function runCli(args, env = {}) {
  // Explicit env only: the child sees no inherited Host signal.
  const res = spawnSync(process.execPath, [SELECTOR, ...args], {
    env: { PATH: '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  });
  let value = null;
  try { value = JSON.parse(res.stdout); } catch (error) { value = null; }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, value };
}

const HOST_SIGNALS = Object.freeze({
  'claude-code': { CLAUDECODE: '1' },
  'codex-cli': { CODEX_THREAD_ID: 'thread-1' },
  cursor: { CURSOR_AGENT: '1' },
  agy: { ANTIGRAVITY_CONVERSATION_ID: 'conv-1' },
});
const profileOf = (host) => hostProfiles.profiles.find((profile) => profile.host === host);

function sessionStart(repo, env = {}, payload = { source: 'startup', session_id: 'selection-test' }) {
  const childEnv = { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_PROJECT_DIR: repo, ...env };
  return spawnSync('bash', ['-c', 'printf %s "$DHPK_PAYLOAD" | bash "$DHPK_SESSION_START"'], {
    cwd: repo,
    env: { ...childEnv, DHPK_SESSION_START: SESSION_START, DHPK_PAYLOAD: JSON.stringify(payload) },
    encoding: 'utf8',
  });
}

test('detectHost resolves exactly one Host from a single signal', () => {
  for (const [host, signals] of Object.entries(HOST_SIGNALS)) {
    const detected = detectHost(signals);
    assert.strictEqual(detected.status, 'DETECTED', host);
    assert.strictEqual(detected.host, host);
  }
});

test('detectHost resolves claude-code from CLAUDECODE only', () => {
  const detected = detectHost({ CLAUDECODE: '1' });
  assert.strictEqual(detected.status, 'DETECTED');
  assert.strictEqual(detected.host, 'claude-code');
});

test('detectHost resolves codex-cli from CODEX_THREAD_ID only', () => {
  const detected = detectHost({ CODEX_THREAD_ID: 'thread-1' });
  assert.strictEqual(detected.status, 'DETECTED');
  assert.strictEqual(detected.host, 'codex-cli');
});

test('detectHost resolves cursor from CURSOR_AGENT only', () => {
  const detected = detectHost({ CURSOR_AGENT: '1' });
  assert.strictEqual(detected.status, 'DETECTED');
  assert.strictEqual(detected.host, 'cursor');
});

test('detectHost resolves agy from ANTIGRAVITY_CONVERSATION_ID only', () => {
  const detected = detectHost({ ANTIGRAVITY_CONVERSATION_ID: 'conv-1' });
  assert.strictEqual(detected.status, 'DETECTED');
  assert.strictEqual(detected.host, 'agy');
});

test('detectHost is BLOCKED when only CURSOR_TRACE_ID is set', () => {
  const detected = detectHost({ CURSOR_TRACE_ID: 'trace-1' });
  assert.strictEqual(detected.status, 'BLOCKED');
  assert.strictEqual(detected.host, undefined);
});

test('detectHost honors the explicit DHPK_HOST override over signals', () => {
  const detected = detectHost({ DHPK_HOST: 'codex-cli', CLAUDECODE: '1' });
  assert.strictEqual(detected.status, 'DETECTED');
  assert.strictEqual(detected.host, 'codex-cli');
  assert.strictEqual(detectHost({ DHPK_HOST: 'not-a-host' }).status, 'BLOCKED');
});

test('detectHost is BLOCKED when no signal matches and names the signals checked', () => {
  const detected = detectHost({});
  assert.strictEqual(detected.status, 'BLOCKED');
  assert.strictEqual(detected.host, undefined);
  for (const name of ['DHPK_HOST', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'ANTIGRAVITY_CONVERSATION_ID']) {
    assert.ok(detected.reason.includes(name), `reason must name ${name}: ${detected.reason}`);
  }
});

test('detectHost is BLOCKED when two Hosts match at once', () => {
  const detected = detectHost({ CLAUDECODE: '1', CODEX_THREAD_ID: 'thread-1' });
  assert.strictEqual(detected.status, 'BLOCKED');
  assert.ok(detected.reason.includes('claude-code') && detected.reason.includes('codex-cli'), detected.reason);
});

test('selector CLI resolves each Host profile worker default through the dispatch engine', () => {
  for (const host of Object.keys(HOST_SIGNALS)) {
    const res = runCli([], { DHPK_HOST: host });
    assert.strictEqual(res.status, 0, `${host}: ${res.stdout}${res.stderr}`);
    const expected = profileOf(host).role_defaults.worker;
    assert.strictEqual(res.value.status, 'RESOLVED');
    assert.strictEqual(res.value.resolution_source, 'dispatch-engine');
    assert.strictEqual(res.value.selected_target.target_agent, expected.target_agent, host);
    assert.strictEqual(res.value.selected_target.provider, expected.provider, host);
    assert.strictEqual(res.value.selected_target.model_id, expected.model_id, host);
  }
});

test('selector CLI detects the Host from its native signal without an override', () => {
  const res = runCli([], HOST_SIGNALS['codex-cli']);
  assert.strictEqual(res.status, 0, res.stdout);
  assert.strictEqual(res.value.selected_target.identity, `codex-cli/${profileOf('codex-cli').role_defaults.worker.model_id}`);
});

test('selector CLI keeps the mixed cursor and agy Role Defaults visible', () => {
  assert.strictEqual(runCli([], { DHPK_HOST: 'cursor' }).value.selected_target.target_agent, 'cursor');
  const agy = runCli([], { DHPK_HOST: 'agy' }).value.selected_target;
  assert.strictEqual(agy.target_agent, 'agy');
  assert.strictEqual(agy.provider, 'google');
});

test('undetectable Host exits non-zero with BLOCKED and selects no target', () => {
  const res = runCli([], {});
  assert.notStrictEqual(res.status, 0);
  assert.strictEqual(res.value.status, 'BLOCKED');
  assert.ok(res.value.reason.includes('host not detected'), res.value.reason);
  assert.ok(!res.value.selected_target, 'must not default to a target');
});

test('ambiguous Host signals exit non-zero with BLOCKED', () => {
  const res = runCli([], { CLAUDECODE: '1', CURSOR_AGENT: '1' });
  assert.notStrictEqual(res.status, 0);
  assert.strictEqual(res.value.status, 'BLOCKED');
  assert.ok(!res.value.selected_target);
});

test('executable on PATH is capability evidence for an explicit codex-cli target', () => {
  const dir = tempDir('dhpk-selector-codex-');
  try {
    const bin = fakeCli(dir, 'codex');
    const res = runCli(['--target', 'codex-cli/gpt-6-luna:high'], { DHPK_HOST: 'claude-code', PATH: `${bin}:/usr/bin:/bin` });
    assert.strictEqual(res.status, 0, res.stdout);
    assert.strictEqual(res.value.status, 'RESOLVED');
    assert.strictEqual(res.value.selected_target.target_agent, 'codex-cli');
    assert.strictEqual(res.value.selected_target.model_id, 'gpt-6-luna');
    assert.strictEqual(res.value.selected_target.effort, 'high');
    assert.strictEqual(res.value.selected_agent, 'dhpk:cli-worker');
    assert.strictEqual(res.value.resolution_source, 'dispatch-engine');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an explicit agy target selects the same dhpk:cli-worker subagent', () => {
  const dir = tempDir('dhpk-selector-agy-');
  try {
    const bin = fakeCli(dir, 'agy');
    const res = runCli(['--target', 'agy/gemini-4-neon-high'], { DHPK_HOST: 'claude-code', PATH: `${bin}:/usr/bin:/bin` });
    assert.strictEqual(res.status, 0, res.stdout);
    assert.strictEqual(res.value.selected_target.target_agent, 'agy');
    assert.strictEqual(res.value.selected_agent, 'dhpk:cli-worker');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a CLI role is named for a CLI route only, never for a native target', () => {
  for (const [host, expected] of [['claude-code', 'dhpk:fast-worker'], ['codex-cli', null], ['agy', null], ['cursor', null]]) {
    const { value } = runCli([], { DHPK_HOST: host });
    assert.strictEqual(value.status, 'RESOLVED', host);
    assert.strictEqual(value.selected_target.route, 'native', host);
    assert.strictEqual(value.selected_agent, expected, host);
  }
});

test('a target that starts with a Target Agent name pins no vendor, and a vendor spelling keeps its vendor', () => {
  for (const [target, expected] of [
    ['cursor/m', { target_agent: 'cursor', model_id: 'm' }],
    ['agy/m', { target_agent: 'agy', model_id: 'm' }],
    ['xai/m', { target_agent: 'cursor', model_id: 'm', provider: 'xai' }],
    ['openai/m', { target_agent: 'codex-cli', model_id: 'm', provider: 'openai' }],
  ]) {
    assert.deepStrictEqual(parseTarget(target, 'target'), expected, target);
  }
});

test('the PATH evidence is written for the vendor of the matched route', () => {
  // A route of a second vendor on codex-cli: the vendor of the table is openai.
  const second = { provider: 'google', model_id: 'second-vendor-model' };
  const route = { ...catalog.routes.find((entry) => entry.host === 'claude-code' && entry.model_id === 'gpt-6-luna'), ...second };
  const twoVendors = {
    ...catalog,
    models: { ...catalog.models, 'google/second-vendor-model': { ...catalog.models['openai/gpt-6-luna'], ...second } },
    routes: [...catalog.routes, route],
  };
  const dir = tempDir('dhpk-selector-vendor-');
  try {
    const select = (PATH) => selector.run(['--target', 'codex-cli/second-vendor-model'], { DHPK_HOST: 'claude-code', PATH }, twoVendors);
    const found = select(fakeCli(dir, 'codex'));
    assert.strictEqual(found.status, 'RESOLVED', found.reason);
    assert.strictEqual(found.selected_target.provider, 'google');
    assert.strictEqual(found.selected_agent, 'dhpk:cli-worker');
    assert.strictEqual(select(dir).status, 'UNAVAILABLE');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a grok target resolves to the CLI role, only with the executable and never by fallback', () => {
  const dir = tempDir('dhpk-selector-grok-');
  try {
    const bin = fakeCli(dir, 'grok');
    for (const target of ['grok/grok-4.7:xhigh', 'cursor/grok-4.7:xhigh']) {
      const { value } = runCli(['--target', target], { DHPK_HOST: 'claude-code', PATH: `${bin}:/usr/bin:/bin` });
      assert.strictEqual(value.status, 'RESOLVED', value.reason);
      assert.strictEqual(value.selected_agent, 'dhpk:cli-worker');
      assert.deepStrictEqual([value.selected_target.target_agent, value.selected_target.provider, value.selected_target.effort],
        ['cursor', 'xai', 'xhigh']);
    }
    assert.strictEqual(runCli(['--target', 'grok/grok-4.7:high'], { DHPK_HOST: 'claude-code', PATH: '/usr/bin:/bin' }).value.status, 'UNAVAILABLE');
    assert.strictEqual(runCli(['--target', 'grok/grok-4.7:max'], { DHPK_HOST: 'claude-code', PATH: `${bin}:/usr/bin:/bin` }).value.status, 'UNAVAILABLE');
    const { role_fallbacks: fallbacks } = profileOf('claude-code');
    assert.ok(!Object.values(fallbacks).flat().some((entry) => entry.target_agent === 'cursor'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing codex executable makes the explicit target UNAVAILABLE and selects nothing else', () => {
  const res = runCli(['--target', 'codex-cli/gpt-6-luna:high'], { DHPK_HOST: 'claude-code', PATH: '/usr/bin:/bin' });
  assert.notStrictEqual(res.status, 0);
  assert.strictEqual(res.value.status, 'UNAVAILABLE');
  assert.ok(!res.value.selected_target, 'no other target may be selected');
  assert.ok(res.value.reason.includes('codex'), res.value.reason);
});

test('claude-code Host default maps to the dhpk:fast-worker subagent as presentation only', () => {
  const res = runCli([], { DHPK_HOST: 'claude-code' });
  assert.strictEqual(res.value.selected_agent, 'dhpk:fast-worker');
  assert.strictEqual(res.value.selected_target.target_agent, 'claude-code');
});

test('removed arguments exit BLOCKED naming the argument and its replacement', () => {
  for (const arg of ['--backend', '--order', '--fallback', '--failure', '--cross-provider']) {
    const res = runCli([arg, 'codex'], { DHPK_HOST: 'claude-code' });
    assert.notStrictEqual(res.status, 0, arg);
    assert.strictEqual(res.value.status, 'BLOCKED', arg);
    assert.ok(res.value.reason.includes(arg), `${arg}: ${res.value.reason}`);
    assert.ok(res.value.reason.includes('--target'), `${arg} must name the replacement: ${res.value.reason}`);
    assert.ok(!res.value.selected_target, arg);
  }
});

test('removed backend environment variables are not read', () => {
  const res = runCli([], {
    DHPK_HOST: 'codex-cli',
    CLAUDE_PLUGIN_OPTION_FAST_WORKER_BACKEND: 'agy',
    CLAUDE_PLUGIN_OPTION_FAST_WORKER_BACKEND_ORDER: 'agy,claude',
    CLAUDE_PLUGIN_OPTION_FAST_WORKER_FALLBACK: 'claude',
  });
  assert.strictEqual(res.status, 0, res.stdout);
  assert.strictEqual(res.value.selected_target.target_agent, 'codex-cli');
});

test('selector source holds no legacy backend selection path', () => {
  const source = fs.readFileSync(SELECTOR, 'utf8');
  for (const needle of ['native-dispatch-policy', 'DEFAULT_ORDER', 'BACKENDS', 'CLAUDE_PLUGIN_OPTION_FAST_WORKER_BACKEND', 'selected_backend']) {
    assert.ok(!source.includes(needle), `legacy identifier still present: ${needle}`);
  }
  for (const name of ['BACKENDS', 'DEFAULT_ORDER', 'parseArgs']) {
    assert.strictEqual(selector[name], undefined, `${name} must not be exported`);
  }
});

test('canonical worker selection builds a neutral request and returns resolved target evidence', () => {
  const cursor = hostProfiles.profiles.find((profile) => profile.host === 'cursor');
  const hostProfile = {
    ...cursor,
    access: {
      ...cursor.access,
      openai: { status: 'AVAILABLE', evidence: 'bounded local-cli probe' },
    },
  };
  const result = selector.select({
    host_profile: hostProfile,
    catalog,
    target: { target_agent: 'codex-cli', provider: 'openai', model_id: 'gpt-5.6-luna-high', transport: 'native-runtime' },
    effort: 'high',
    task_id: 'selector-task-1',
    attempt_id: 'selector-attempt-1',
    description_digest: 'a'.repeat(64),
    workdir: '/workspace/project',
    assigned_files: ['src/example.js'],
    prompt_evidence: {
      path: '/workspace/project/.dhpk/prompt.txt',
      dev: 1,
      ino: 2,
      sha256: 'b'.repeat(64),
    },
  });

  assert.strictEqual(result.status, 'RESOLVED');
  assert.strictEqual(result.request.role, 'worker');
  assert.strictEqual(result.request.authority, 'workspace-write');
  assert.strictEqual(result.request.host_profile.host, 'cursor');
  assert.deepStrictEqual(result.selected_target, {
    target_agent: 'codex-cli',
    provider: 'openai',
    model_id: 'gpt-5.6-luna-high',
    model: 'gpt-5.6-luna-high',
    effort: 'high',
    route: 'native',
    transport: 'native-runtime',
    native: false,
    identity: 'codex-cli/gpt-5.6-luna-high',
  });
  assert.strictEqual(result.capability.status, 'AVAILABLE');
  assert.strictEqual(result.resolution_source, 'dispatch-engine');
});

test('session start remains activation-only when selector configuration is overridden or invalid', () => {
  const repo = tempDir('dhpk-session-selector-');
  try {
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const defaults = sessionStart(repo);
    assert.ok(!defaults.stdout.includes('fast_worker_backend='), defaults.stdout);
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { fast_worker_backend: 'agy', fast_worker_fallback: 'none' } } },
    }));
    const override = sessionStart(repo, {}, { source: 'startup', session_id: 'override' });
    assert.ok(!override.stdout.includes('fast_worker_backend='), override.stdout);
    assert.ok(!override.stderr.includes('invalid fast-worker selector'), override.stderr);
    fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { fast_worker_backend: 'wat' } } },
    }));
    const invalid1 = sessionStart(repo, {}, { source: 'startup', session_id: 'invalid' });
    const invalid2 = sessionStart(repo, {}, { source: 'startup', session_id: 'invalid' });
    assert.ok(!invalid1.stdout.includes('fast_worker_backend='), invalid1.stdout);
    assert.ok(!invalid2.stdout.includes('fast_worker_backend='), invalid2.stdout);
    assert.ok(!invalid1.stderr.includes('invalid fast-worker selector'), invalid1.stderr);
    assert.ok(!invalid2.stderr.includes('invalid fast-worker selector'), invalid2.stderr);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('all fast-worker report schemas expose the auditable selector contract', () => {
  for (const file of ['fast-worker.md', 'cli-worker.md']) {
    const prompt = fs.readFileSync(path.join(ROOT, 'agents', file), 'utf8');
    for (const field of ['Requested target agent:', 'Selected target agent:', 'Availability:', 'Fallback reason:', 'Model/effort:', 'Verify:', 'Edited files']) {
      assert.ok(prompt.includes(field), `${file} missing report field: ${field}`);
    }
  }
});

test('all fast-worker report schemas expose the parallel-mode assigned-scope contract', () => {
  for (const file of ['fast-worker.md', 'cli-worker.md']) {
    const prompt = fs.readFileSync(path.join(ROOT, 'agents', file), 'utf8');
    for (const field of ['Parallel: yes', 'Out-of-scope observations:', 'Out-of-scope writes:', 'Verification scope:']) {
      assert.ok(prompt.includes(field), `${file} missing parallel-mode report field: ${field}`);
    }
  }
});

test('worker contracts and handoff template require fixed base-branch evidence for pre-existing failure claims', () => {
  const fastWorker = fs.readFileSync(path.join(ROOT, 'agents', 'fast-worker.md'), 'utf8');
  assert.match(fastWorker, /merge-base or target-branch SHA/i);
  assert.match(fastWorker, /starting branch `HEAD`/);
  assert.match(fastWorker, /matching failure/i);
  assert.ok(fastWorker.includes('cause unverified'), 'fast-worker.md must specify cause unverified');

  for (const file of ['fast-worker.md', 'cli-worker.md']) {
    const prompt = fs.readFileSync(path.join(ROOT, 'agents', file), 'utf8');
    assert.ok(prompt.includes('Baseline evidence:'), `${file} missing Baseline evidence report field`);
    assert.ok(prompt.includes('cause unverified'), `${file} missing cause unverified option`);
  }

  for (const rel of ['codex/agent-sources/scoped-worker.md', 'codex/agents/worker.toml']) {
    const body = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(body, /merge-base or target-branch SHA/i, `${rel} missing fixed base-branch SHA rule`);
    assert.ok(body.includes('cause unverified'), `${rel} missing cause unverified fallback`);
  }

  const template = fs.readFileSync(path.join(ROOT, 'docs', 'subagent-prompt-template.md'), 'utf8');
  assert.match(template, /## Pre-existing or unrelated failure claims/);
  assert.match(template, /merge-base or target-branch SHA/i);
  assert.match(template, /starting branch `HEAD`/);
  assert.match(template, /Example handoff with fixed base-branch evidence:/);
  assert.match(template, /merge-base origin\/develop \([0-9a-f]{7,40}\)/);
  assert.match(template, /Example handoff without comparable baseline evidence:/);
  assert.match(template, /Baseline evidence: cause unverified/);
});

// --- dispatch tier contract ---

// #1297: doc-updater edits files and qa-executor issues verdicts, so both run
// on sonnet in the canonical source and every generated projection that ships
// them; the agent index and tier map must say the same thing.

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const modelOf = (rel) => (/^model:\s*(\S+)/m.exec(read(rel)) || [])[1];

// Cursor and Codex projections map models onto their own catalogs, so only the
// Claude-model projections are compared here.
const PROJECTIONS = [
  'agents',
  'dist/claude-marketplace/package/agents',
];

for (const agent of ['doc-updater', 'qa-executor']) {
  for (const dir of PROJECTIONS) {
    const rel = `${dir}/${agent}.md`;
    if (!fs.existsSync(path.join(ROOT, rel))) continue;
    test(`${rel} runs on sonnet`, () => {
      assert.strictEqual(modelOf(rel), 'sonnet');
    });
  }
  test(`canonical ${agent} exists`, () => {
    assert.ok(fs.existsSync(path.join(ROOT, 'agents', `${agent}.md`)));
  });
}

test('agent index lists doc-updater and qa-executor as sonnet, not haiku', () => {
  const index = read('agents/INDEX.md');
  assert.match(index, /\| \[doc-updater\]\(doc-updater\.md\) \| sonnet \|/);
  assert.match(index, /\| \[qa-executor\]\(qa-executor\.md\) \| sonnet \|/);
  const haikuLine = index.split('\n').find((line) => line.startsWith('- **haiku**'));
  assert.ok(haikuLine && !/doc-updater|qa-executor/.test(haikuLine), haikuLine);
  const sonnetLine = index.split('\n').find((line) => line.startsWith('- **sonnet**'));
  assert.ok(/doc-updater/.test(sonnetLine) && /qa-executor/.test(sonnetLine), sonnetLine);
});

// #1810: qa-executor and smoke-tester have no MCP tools, so DB and server-log
// verification belongs to the caller; both roles report keys for that lookup.
const NO_MCP = /no MCP/i;
const CALLER_VERIFIES = /caller[^.\n]*(DB|database)[^.\n]*server[- ]log|(DB|database)[^.\n]*server[- ]log[^.\n]*caller/i;

for (const agent of ['qa-executor', 'smoke-tester']) {
  test(`${agent} states no MCP and caller-owned DB/log verification`, () => {
    const src = read(`agents/${agent}.md`);
    const description = /^description:\s*(.*)$/m.exec(src)[1];
    assert.match(description, NO_MCP);
    assert.match(src.slice(src.indexOf('\n---', 4)), NO_MCP);
    assert.match(src, CALLER_VERIFIES);
  });
  test(`${agent} return format lists caller-verification keys`, () => {
    const ret = read(`agents/${agent}.md`).split('## Return format')[1];
    assert.ok(ret, 'Return format section');
    assert.match(ret, /\*\*Caller-verification keys:\*\*/);
  });
  test(`agent index entry for ${agent} carries the no-MCP limitation`, () => {
    const row = read('agents/INDEX.md').split('\n')
      .find((l) => l.startsWith(`| [${agent}](`));
    assert.match(row, NO_MCP);
  });
}

test('smoke-tester keeps its Verdict first-line contract', () => {
  assert.match(read('agents/smoke-tester.md'),
    /first line must be exactly `Verdict: PASS` or `Verdict: FAIL`/);
});

test('implementation dispatch routing names the no-MCP limitation', () => {
  const src = read('skills/flow-guide/references/implementation-dispatch.md');
  const line = src.split('\n').find((l) => l.includes('live manual QA execution (DEV QA)'));
  assert.match(line, NO_MCP);
});

run('dispatch-settings');
