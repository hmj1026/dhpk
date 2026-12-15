'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'dhpk');
const { PROFILE } = require('../scripts/lib/dhpk-project-codex');
const policy = { version: 1, protected: ['locked', 'future'], writable: ['**'],
  read: ['~/shared/**'], network: ['ONE.test'], env: [], capabilities: ['build'] };

function codexPackagesHome(home) {
  const codexHome = process.env.CODEX_HOME && path.isAbsolute(process.env.CODEX_HOME)
    ? process.env.CODEX_HOME
    : path.join(home, '.codex');
  return path.join(codexHome, 'packages');
}

function profileFor(home) {
  return { version: 1, runtimeRead: ['/usr', codexPackagesHome(home)], network: ['one.test'], env: [],
    capabilities: { build: { a: { cache: '~/shared/cache' } } } };
}

function fixture(callback) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'project-codex-'));
  const workspace = path.join(home, 'repo');
  const profile = profileFor(home);
  try {
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'locked'), 'synthetic');
    const project = (changes = {}) =>
      require('../scripts/lib/dhpk-project-codex').projectCodex({
        workspace, home, policy, profile, agent: 'a', ...changes,
      });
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

function formatToml(value) {
  return require('../scripts/lib/dhpk-project-codex').formatCodexProfile(value);
}

test('projects default_permissions and filesystem deny literals without deny_read', () => fixture(({ project, workspace }) => {
  const projection = project();
  assert.strictEqual(projection.default_permissions, PROFILE);
  for (const name of ['locked', 'future']) {
    const target = path.join(workspace, name);
    assert.strictEqual(projection.filesystem.denies[target], 'deny');
  }
  const toml = formatToml(projection);
  assert.match(toml, new RegExp(`default_permissions = "${PROFILE}"`));
  assert.match(toml, new RegExp(`"${workspace}/locked" = "deny"`));
  assert.doesNotMatch(toml, /deny_read/);
}));

test('grants allowRead roots as read and refuses narrowed writable patterns', () => fixture(({ project, home, workspace }) => {
  const { filesystem } = project();
  assert.strictEqual(filesystem.grants[':minimal'], 'read');
  assert.strictEqual(filesystem.grants[workspace], 'write');
  assert.strictEqual(filesystem.grants[home + '/shared'], 'read');
  assert.strictEqual(filesystem.grants['/usr'], 'read');
  assert.strictEqual(filesystem.grants[codexPackagesHome(home)], 'read');
  assert.throws(() => project({ policy: { ...policy, writable: ['src/**'] } }), /codex cannot narrow writable src\/\*\*/);
}));

test('grants workspace read when writable is empty and read-only policy file carve-out when writable is **', () => fixture(({ project, workspace }) => {
  const readOnly = project({ policy: { ...policy, writable: [] } });
  assert.strictEqual(readOnly.filesystem.grants[workspace], 'read');
  const policyFile = path.join(workspace, '.agent-safety.json');
  const writable = project();
  assert.strictEqual(writable.filesystem.grants[workspace], 'write');
  assert.strictEqual(writable.filesystem.grants[policyFile], 'read');
}));

test('maps workspace-root globs and refuses patterns codex cannot express', () => fixture(({ project }) => {
  const globbed = project({ policy: { ...policy, protected: ['**/*.pem', 'locked'] } });
  assert.strictEqual(globbed.workspace_roots['**/*.pem'], 'none');
  assert.throws(() => project({ policy: { ...policy, protected: ['we[ir]d'] } }), /we\[ir\]d/);
}));

test('cli exits non-zero without profile for missing inputs, bad flags, and bad rules', () => fixture(({ home, workspace }) => {
  const profile = profileFor(home);
  const config = path.join(home, 'config', 'agent-safety');
  let result = cli(['project', 'codex', '--print'], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /agent-safety\.json/);
  fs.writeFileSync(path.join(workspace, '.agent-safety.json'), JSON.stringify(policy));
  result = cli(['project', 'codex', '--print'], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /profile\.json/);
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'profile.json'), JSON.stringify(profile));
  for (const args of [['--bogus'], ['--agent', '../x'], ['--write']]) {
    result = cli(['project', 'codex', ...args], home, workspace);
    assert.notStrictEqual(result.status, 0);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /usage: dhpk project codex|--write/);
  }
  result = cli(['project', 'codex', '--print'], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /deny_read/);
  fs.writeFileSync(path.join(workspace, '.agent-safety.json'), JSON.stringify({ ...policy, protected: ['we[ir]d'] }));
  result = cli(['project', 'codex', '--print'], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /we\[ir\]d/);
}));

run('dhpk-project-codex');