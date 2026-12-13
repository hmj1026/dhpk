'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const policy = { version: 1, protected: ['locked', 'future'], writable: ['src/**'],
  read: ['~/shared/**'], network: ['ONE.test', 'two.test'], env: [], capabilities: ['build'] };
const profile = { version: 1, runtimeRead: ['/usr', '~/runtime'], network: ['one.test'], env: [],
  capabilities: { build: { a: { cache: '~/shared/cache' }, b: { state: '~/shared/b' } } } };

function fixture(callback) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'project-srt-'));
  const workspace = path.join(home, 'repo');
  try {
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'locked'), 'synthetic');
    fs.symlinkSync('locked', path.join(workspace, 'alias'));
    const project = (changes = {}, exists = () => false) =>
      require('../scripts/lib/dhpk-project-srt').projectSrt({
        workspace, home, policy, profile, agent: 'a', ...changes,
      }, exists);
    callback({ project, home, workspace });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('projects literal walk, missing paths, runtime, joint grants and network', () => fixture(({ project, home, workspace }) => {
  const { filesystem, network } = project();
  assert.deepStrictEqual(network, { allowedDomains: ['one.test'], deniedDomains: [] });
  assert.deepStrictEqual(filesystem.allowRead, [workspace, '/usr', home + '/runtime', home + '/shared/cache']);
  assert.deepStrictEqual(filesystem.allowWrite, [workspace + '/src', home + '/shared/cache']);
  assert.ok(filesystem.denyRead.includes('/'));
  for (const name of ['alias', 'locked', 'future']) {
    for (const key of ['denyRead', 'denyWrite']) {
      assert.ok(filesystem[key].some((entry) => entry.literal && entry.path === workspace + '/' + name));
    }
  }
  for (const name of ['/tmp/claude', '/private/tmp/claude', workspace + '/.agent-safety.json']) {
    assert.ok(filesystem.denyWrite.some((entry) => entry.literal && entry.path === name));
  }
}));

test('refuses implicit srt read when /tmp/claude exists', () => fixture(({ project }) => {
  assert.throws(() => project({}, (name) => name === '/tmp/claude'), /\/tmp\/claude.*sandbox-utils\.js/);
}));

test('refuses unsupported rules by name', () => fixture(({ project }) => {
  assert.throws(() => project({ policy: { ...policy, protected: ['**/*.pem'] } }), /\*\*\/\*\.pem/);
  assert.throws(() => project({ policy: { ...policy, network: ['one.test:443'] } }),
    /projector does not yet project ports.*one\.test:443/);
  assert.throws(() => project({ policy: { ...policy, read: [] } }), /shared\/cache/);
}));

test('CLI refuses an unsupported shared domain by name without printing settings', () => fixture(({ home, workspace, project }) => {
  const common = { version: 1, network: ['internal'], env: [] };
  const policy = { ...common, protected: [], writable: [], read: [], capabilities: [] };
  const profile = { ...common, runtimeRead: [], capabilities: {} };
  if (fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude')) {
    return assert.throws(() => project({ policy, profile, agent: undefined }), /internal/);
  }
  fs.mkdirSync(home + '/agent-safety');
  fs.writeFileSync(home + '/agent-safety/profile.json', JSON.stringify(profile));
  fs.writeFileSync(workspace + '/.agent-safety.json', JSON.stringify(policy));
  const result = spawnSync(path.resolve(__dirname, '../bin/dhpk'), ['project', 'srt'],
    { cwd: workspace, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home }, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /internal/);
}));

test('CLI names the rejected glob without partial output and rejects --write', () => fixture(({ home, workspace }) => {
  fs.mkdirSync(home + '/agent-safety');
  fs.writeFileSync(home + '/agent-safety/profile.json', JSON.stringify(profile));
  fs.writeFileSync(workspace + '/.agent-safety.json', JSON.stringify({ ...policy, protected: ['**/*.pem'] }));
  for (const args of [['--print'], ['--write', 'example']]) {
    const result = spawnSync(path.resolve(__dirname, '../bin/dhpk'), ['project', 'srt', ...args],
      { cwd: workspace, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home }, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    const blocked = fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude');
    assert.match(result.stderr, args[0] === '--write' ? /--write/ : blocked ? /\/tmp\/claude/ : /\*\*\/\*\.pem/);
  }
}));

test('default print reads the home profile and scopes resources to the selected agent', () => fixture(({ home, workspace }) => {
  fs.mkdirSync(home + '/.config/agent-safety', { recursive: true });
  fs.writeFileSync(home + '/.config/agent-safety/profile.json', JSON.stringify(profile));
  fs.writeFileSync(workspace + '/.agent-safety.json', JSON.stringify(policy));
  for (const args of [[], ['--agent', 'a']]) {
    const result = spawnSync(path.resolve(__dirname, '../bin/dhpk'), ['project', 'srt', ...args],
      { cwd: workspace, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: '' }, encoding: 'utf8' });
    if (fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude')) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /\/tmp\/claude/);
      continue;
    }
    assert.equal(result.status, 0, result.stderr);
    const { allowRead } = JSON.parse(result.stdout).filesystem;
    assert.equal(allowRead.includes(home + '/shared/cache'), args.length > 0);
  }
}));

run('dhpk-project-srt');
