'use strict';

// Exercise the generated srt settings with a real launcher when it is already
// available. The test never installs srt or changes the host environment.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');

function findExecutable(name) {
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* not in this directory */ }
  }
  return null;
}

function userNamespacesAvailable() {
  if (!findExecutable('unshare')) return false;
  const result = spawnSync('unshare', ['-Ur', 'true'], { encoding: 'utf8', timeout: 10000 });
  return result.status === 0;
}

const srtPath = findExecutable('srt');
const namespacesAvailable = userNamespacesAvailable();
let skipReason = null;
if (!srtPath) skipReason = 'srt was not found on PATH';
else if (!namespacesAvailable) skipReason = 'unprivileged user namespaces are unavailable';
else if (fs.existsSync('/tmp/claude')) skipReason = '/tmp/claude exists and srt projection must refuse it';

if (skipReason) {
  console.log(`SKIP - ${skipReason}`);
  console.log('dhpk-project-srt-canary: 0/0 passed (skipped)');
  process.exit(0);
}

test('live srt denies a protected canary file from generated settings', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-srt-canary-'));
  const workspace = path.join(temporaryRoot, 'workspace');
  const xdg = path.join(temporaryRoot, 'xdg');
  const home = path.join(temporaryRoot, 'home');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  try {
    fs.writeFileSync(path.join(workspace, '.agent-safety.json'), `${JSON.stringify({
      version: 1,
      protected: ['secret.txt'],
      writable: [],
      read: [],
      network: [],
      env: [],
      capabilities: [],
    }, null, 2)}\n`);
    fs.writeFileSync(path.join(workspace, 'allowed.txt'), 'visible\n');
    fs.writeFileSync(path.join(workspace, 'secret.txt'), 'classified\n');

    // The pinned launcher executes its vendored apply-seccomp inside the sandbox.
    const packageRoot = path.resolve(fs.realpathSync(srtPath), '../..');
    const runtimeRead = ['/usr', '/lib', '/lib64', '/bin', '/sbin', packageRoot]
      .filter((name) => fs.existsSync(name));
    fs.mkdirSync(path.join(xdg, 'agent-safety'), { recursive: true });
    fs.writeFileSync(path.join(xdg, 'agent-safety', 'profile.json'), `${JSON.stringify({
      version: 1,
      network: [],
      env: [],
      capabilities: {},
      runtimeRead,
    }, null, 2)}\n`);

    const projected = spawnSync('bash', [path.join(ROOT, 'bin', 'dhpk'), 'project', 'srt', '--print'], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg },
    });
    assert.strictEqual(projected.status, 0, `projection failed: ${projected.stderr}`);
    const settingsPath = path.join(temporaryRoot, 'srt-settings.json');
    fs.writeFileSync(settingsPath, projected.stdout);
    assert.doesNotThrow(() => JSON.parse(projected.stdout), 'projection output must be JSON');

    const live = spawnSync(srtPath, [
      '--settings', settingsPath,
      '-c', 'test "$(cat allowed.txt)" = visible && ! cat secret.txt >/dev/null && echo canary-denied',
    ], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
        XDG_CONFIG_HOME: xdg,
      },
    });
    assert.strictEqual(live.status, 0, `srt canary failed: ${live.stdout}\n${live.stderr}`);
    assert.match(live.stdout, /^canary-denied$/m);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

run('dhpk-project-srt-canary');
