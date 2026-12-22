'use strict';

// Issue #2411: a reader that closes the output early must not turn
// dhpk-install into an EPIPE stack trace with exit 1.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');

const CLI = path.join(__dirname, '..', 'scripts', 'dhpk-install.js');
const HAS_DEV_FULL = fs.existsSync('/dev/full');

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-2411-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { project, home };
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// `closed` names the output stream whose reader goes away. It is destroyed in
// the same tick as the spawn, long before the child can write to it.
function runCli(env, args, { closed = null, stdout = 'pipe' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: env.project,
      stdio: ['ignore', stdout, 'pipe'],
      timeout: 60000,
      env: {
        HOME: env.home,
        CODEX_HOME: path.join(env.home, '.codex'),
        XDG_STATE_HOME: path.join(env.home, '.state'),
        PATH: NODE_BASH_ONLY_PATH,
        DHPK_NO_INSTALL_HISTORY: '1',
      },
    });
    const output = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) {
      if (!child[name]) continue;
      if (name === closed) child[name].destroy();
      else child[name].on('data', (chunk) => { output[name] += chunk; });
    }
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, ...output }));
  });
}

async function assertStatusSurvivesClosedStdout(env, args, expected) {
  const open = await runCli(env, args);
  assert.strictEqual(open.status, expected, `open stdout: ${open.stdout}${open.stderr}`);
  const shut = await runCli(env, args, { closed: 'stdout' });
  assert.strictEqual(shut.stderr, '', 'closed stdout: stderr must be empty');
  assert.strictEqual(shut.status, expected, `closed stdout: signal=${shut.signal}`);
}

function strictStatusArgs(env) {
  return ['claude', 'status', '--offline', '--strict', '--json', '--project-root', env.project];
}

test('--help with a closed stdout exits 0 and prints nothing on stderr', async () => {
  await assertStatusSurvivesClosedStdout(setup('help'), ['--help'], 0);
});

test('a DRIFT status with a closed stdout keeps exit 1', async () => {
  const env = setup('drift');
  writeFile(
    path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', '0.0.1', '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'dhpk', version: '0.0.1' }),
  );
  await assertStatusSurvivesClosedStdout(env, strictStatusArgs(env), 1);
});

test('a BLOCKED status with a closed stdout keeps exit 2', async () => {
  const env = setup('blocked');
  writeFile(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), '{not json');
  await assertStatusSurvivesClosedStdout(env, strictStatusArgs(env), 2);
});

test('a usage error with a closed stderr keeps exit 64', async () => {
  const env = setup('stderr');
  const args = ['no-such-surface', 'status'];
  assert.strictEqual((await runCli(env, args)).status, 64);
  assert.strictEqual((await runCli(env, args, { closed: 'stderr' })).status, 64);
});

if (HAS_DEV_FULL) {
  test('a stream error other than EPIPE is still thrown', async () => {
    const fd = fs.openSync('/dev/full', 'w');
    try {
      const result = await runCli(setup('full'), ['--help'], { stdout: fd });
      assert.notStrictEqual(result.status, 0);
      assert.match(result.stderr, /ENOSPC/);
    } finally {
      fs.closeSync(fd);
    }
  });
}

run('dhpk-install-closed-stdout');
