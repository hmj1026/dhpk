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
  assert.throws(() => project({
    policy: { ...policy, network: ['internal:443'] },
    profile: { ...profile, network: ['internal'] },
  }), /invalid srt domain internal/);
  assert.throws(() => project({ policy: { ...policy, read: [] } }), /shared\/cache/);
}));

test('intersects network grants without widening either side', () => fixture(({ project }) => {
  const host = 'one.test';
  const tls = 'one.test:443';
  const http = 'one.test:80';
  for (const [rules, grants, expected] of [
    [[], [tls], []],
    [[tls], [], []],
    [[host], [host], [host]],
    [[tls], [host], [tls]],
    [[host], [tls], [tls]],
    [['ONE.test:443'], [tls], [tls]],
    [[tls], [http], []],
    [[tls], ['two.test:443'], []],
    [['[::1]'], ['[::1]'], ['[::1]']],
    [['[::1]'], ['[::1]:443'], ['[::1]:443']],
    [[tls, http], [host], [tls, http]],
    [[host, tls], [host, tls], [host, tls]],
  ]) {
    const { allowedDomains } = project({
      policy: { ...policy, network: rules },
      profile: { ...profile, network: grants },
    }).network;
    assert.deepStrictEqual(allowedDomains, expected, JSON.stringify({ rules, grants }));
    for (const entry of allowedDomains) {
      assert.match(entry, /^(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+|\[[a-f0-9:.]+\])(?::[1-9]\d{0,4})?$/);
    }
  }
}));

function printNetwork({ home, workspace }, rule, grant) {
  fs.mkdirSync(home + '/agent-safety', { recursive: true });
  fs.writeFileSync(home + '/agent-safety/profile.json', JSON.stringify({ ...profile, network: [grant] }));
  fs.writeFileSync(workspace + '/.agent-safety.json', JSON.stringify({ ...policy, network: [rule] }));
  return spawnSync(path.resolve(__dirname, '../bin/dhpk'), ['project', 'srt', '--print'],
    { cwd: workspace, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home }, encoding: 'utf8' });
}

test('CLI refuses a symlinked profile.json without printing settings', () => fixture((paths) => {
  if (fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude')) {
    console.log('SKIP profile check because /tmp/claude or /private/tmp/claude exists');
    return;
  }
  fs.mkdirSync(paths.home + '/agent-safety');
  fs.symlinkSync('../profile-target.json', paths.home + '/agent-safety/profile.json');
  const result = printNetwork(paths, 'one.test:443', 'one.test:443');
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /cannot load profile\.json/);
}));

test('CLI prints a port shared by policy and profile', () => fixture((paths) => {
  if (fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude')) {
    console.log('SKIP port projection because /tmp/claude or /private/tmp/claude exists');
    return;
  }
  const result = printNetwork(paths, 'one.test:443', 'one.test:443');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepStrictEqual(JSON.parse(result.stdout).network.allowedDomains, ['one.test:443']);
}));

test('CLI rejects malformed network entries on either side without output', () => fixture((paths) => {
  const blocked = fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude');
  for (const [value, message] of [
    ['one.test:0', /invalid port/],
    ['one.test:65536', /invalid port/],
    ['::1', /bracketed IPv6/],
    ['https://one.test', /optional port/],
    ['one.test/path', /optional port/],
    ['*.test', /optional port/],
  ]) {
    for (const pair of [[value, 'one.test'], ['one.test', value]]) {
      const result = printNetwork(paths, ...pair);
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, blocked ? /\/tmp\/claude/ : message);
    }
  }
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
