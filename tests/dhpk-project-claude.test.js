'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'dhpk');
const policy = { version: 1, protected: ['locked', 'future'], writable: ['**'],
  read: ['~/shared/**'], network: ['ONE.test', 'two.test'], env: [], capabilities: ['build'] };
const profile = { version: 1, runtimeRead: ['/usr', '~/runtime'], network: ['one.test'], env: [],
  capabilities: { build: { a: { cache: '~/shared/cache' }, b: { state: '~/shared/b' } } } };

function fixture(callback) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'project-claude-'));
  const workspace = path.join(home, 'repo');
  try {
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'locked'), 'synthetic');
    const project = (changes = {}, exists = () => false) =>
      require('../scripts/lib/dhpk-project-claude').projectClaude({
        workspace, home, policy, profile, agent: 'a', ...changes,
      }, exists);
    callback({ project, home, workspace });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function cli(args, home, workspace) {
  return spawnSync(CLI, args, {
    cwd: workspace, encoding: 'utf8',
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config') },
  });
}

test('projects denyRead, denyWrite, credentials, Read deny rules and failIfUnavailable', () => fixture(({ project, workspace }) => {
  const settings = project();
  const { sandbox, permissions } = settings;
  assert.strictEqual(sandbox.enabled, true);
  assert.strictEqual(sandbox.failIfUnavailable, true);
  for (const name of ['locked', 'future']) {
    const target = workspace + '/' + name;
    assert.ok(sandbox.filesystem.denyRead.includes(target));
    assert.ok(sandbox.filesystem.denyWrite.includes(target));
    assert.ok(sandbox.credentials.files.some((e) => e.path === target && e.mode === 'deny'));
    assert.ok(permissions.deny.includes('Read(/' + target + ')'));
  }
  assert.ok(sandbox.filesystem.denyRead.includes('/'));
  assert.ok(sandbox.filesystem.denyWrite.includes(workspace + '/.agent-safety.json'));
  assert.deepStrictEqual(sandbox.network.allowedDomains, ['one.test']);
  assert.ok(sandbox.filesystem.allowWrite.includes(workspace));
}));

test('allowRead includes the workspace and policy.read roots', () => fixture(({ project, home, workspace }) => {
  const settings = project();
  const { allowRead } = settings.sandbox.filesystem;
  assert.ok(allowRead.includes(workspace));
  assert.ok(allowRead.includes(home + '/shared'));
}));

test('refuses narrowed writable patterns by name', () => fixture(({ project }) => {
  assert.throws(() => project({ policy: { ...policy, writable: ['src/**'] } }), /claude cannot narrow writable src\/\*\*/);
}));

test('read-only writable denies workspace writes without allowWrite', () => fixture(({ project, workspace }) => {
  const readOnlyPolicy = { ...policy, writable: [] };
  const { filesystem } = project({ policy: readOnlyPolicy }).sandbox;
  assert.deepStrictEqual(filesystem.allowWrite, []);
  assert.ok(filesystem.denyWrite.includes(workspace));
}));

test('refuses an inexpressible rule by name', () => fixture(({ project }) => {
  assert.throws(() => project({ policy: { ...policy, protected: ['**/*.pem'] } }), /\*\*\/\*\.pem/);
  assert.throws(() => project({ policy: { ...policy, protected: ['we[ir]d'] } }), /we\[ir\]d/);
}));

test('cli exits non-zero without settings for missing inputs, bad flags and bad rules', () => fixture(({ home, workspace }) => {
  const config = path.join(home, 'config', 'agent-safety');
  let result = cli(['project', 'claude', '--print'], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /agent-safety\.json/);
  fs.writeFileSync(path.join(workspace, '.agent-safety.json'), JSON.stringify(policy));
  result = cli(['project', 'claude', '--print'], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /profile\.json/);
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'profile.json'), JSON.stringify(profile));
  for (const args of [['--bogus'], ['--agent', '../x'], ['--write'], ['--print', '--policy', 'x']]) {
    result = cli(['project', 'claude', ...args], home, workspace);
    assert.notStrictEqual(result.status, 0);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /usage: dhpk project claude|--write/);
  }
  result = cli(['project', 'claude', '--print', '--agent', 'a'], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  const settings = JSON.parse(result.stdout);
  assert.strictEqual(settings.sandbox.failIfUnavailable, true);
  fs.writeFileSync(path.join(workspace, '.agent-safety.json'), JSON.stringify({ ...policy, protected: ['**/*.pem'] }));
  result = cli(['project', 'claude', '--print'], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /\*\*\/\*\.pem/);
}));

run('dhpk-project-claude');
