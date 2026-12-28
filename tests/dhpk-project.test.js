'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PROFILE } = require('../scripts/lib/dhpk-project-codex');

// --- write ---

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'dhpk');

const policy = { version: 1, protected: ['locked', 'future'], writable: ['**'],
  read: ['~/shared/**'], network: ['ONE.test'], env: [], capabilities: ['build'] };

function codexPackagesHome(home) {
  const codexHome = process.env.CODEX_HOME && path.isAbsolute(process.env.CODEX_HOME)
    ? process.env.CODEX_HOME : path.join(home, '.codex');
  return path.join(codexHome, 'packages');
}

function profileFor(home) {
  return { version: 1, runtimeRead: ['/usr', codexPackagesHome(home)], network: ['one.test'], env: [],
    capabilities: { build: { a: { cache: '~/shared/cache' } } } };
}

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function fixture(callback) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'project-write-'));
  const workspace = path.join(home, 'repo');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'locked'), 'synthetic');
  const config = path.join(home, 'config', 'agent-safety');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(workspace, '.agent-safety.json'), JSON.stringify(policy));
  fs.writeFileSync(path.join(config, 'profile.json'), JSON.stringify(profileFor(home)));
  try {
    callback({ home, workspace, config });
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

test('claude --write keeps unrelated keys and adds projected deny rules', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'settings.json');
  const before = {
    permissions: { allow: ['Bash(git:*)'] },
    hooks: { PreToolUse: [] },
    unrelated: { nested: true },
  };
  fs.writeFileSync(target, JSON.stringify(before, null, 2) + '\n');
  const result = cli(['project', 'claude', '--write', target, '--agent', 'a'], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '');
  const after = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.deepStrictEqual(after.permissions.allow, before.permissions.allow);
  assert.deepStrictEqual(after.hooks, before.hooks);
  assert.strictEqual(after.unrelated.nested, true);
  assert.strictEqual(after.sandbox.failIfUnavailable, true);
  assert.ok(after.permissions.deny.some((rule) => rule.startsWith('Read(/') && rule.includes('/locked')));
  assert.ok(after.sandbox.filesystem.denyWrite.includes(path.join(workspace, 'locked')));
}));

test('codex --write keeps unrelated keys and comments in projected tables', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'config.toml');
  const unrelated = '[features]\nmulti_agent = true\n\n';
  const comment = '# operator carve-out\n';
  const carve = `"${workspace}/operator-only" = "read"\n`;
  const before = unrelated + comment
    + `default_permissions = "other-profile"\n\n`
    + `[permissions.${PROFILE}.filesystem]\n${carve}`
    + `# end table\n`;
  fs.writeFileSync(target, before);
  const beforeHash = sha256(target);
  const result = cli(['project', 'codex', '--write', target], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  const body = fs.readFileSync(target, 'utf8');
  assert.match(body, /\[features\]\nmulti_agent = true/);
  assert.match(body, /# operator carve-out/);
  assert.match(body, /# end table/);
  assert.match(body, new RegExp(`"${workspace.replace(/\\/g, '\\\\')}/operator-only" = "read"`));
  assert.match(body, new RegExp(`"${workspace.replace(/\\/g, '\\\\')}/locked" = "deny"`));
  assert.match(body, new RegExp(`default_permissions = "${PROFILE}"`));
  assert.notStrictEqual(sha256(target), beforeHash);
}));

test('claude --write onto minimal empty object', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'settings.json');
  fs.writeFileSync(target, '{}\n');
  const result = cli(['project', 'claude', '--write', target], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  const after = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.strictEqual(after.sandbox.enabled, true);
}));

test('absent PATH exits non-zero and creates no file', () => fixture(({ home, workspace }) => {
  const missing = path.join(workspace, 'nope.json');
  for (const args of [['project', 'claude', '--write', missing], ['project', 'codex', '--write', missing]]) {
    const result = cli(args, home, workspace);
    assert.notStrictEqual(result.status, 0);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(fs.existsSync(missing), false);
  }
}));

test('directory PATH exits non-zero and leaves tree unchanged', () => fixture(({ home, workspace }) => {
  const dir = path.join(workspace, 'adir');
  fs.mkdirSync(dir);
  const result = cli(['project', 'claude', '--write', dir], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(fs.readdirSync(dir).length, 0);
}));

test('symlink PATH exits non-zero and leaves link target unchanged', () => fixture(({ home, workspace }) => {
  const real = path.join(workspace, 'real.json');
  const link = path.join(workspace, 'link.json');
  fs.writeFileSync(real, '{"keep":true}\n');
  fs.symlinkSync(real, link);
  const hash = sha256(real);
  const result = cli(['project', 'claude', '--write', link], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(sha256(real), hash);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(real, 'utf8')), { keep: true });
}));

test('invalid merge leaves file byte-identical', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'settings.json');
  fs.writeFileSync(target, 'not json\n');
  const hash = sha256(target);
  const result = cli(['project', 'claude', '--write', target], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(sha256(target), hash);
}));

test('srt --write rejects and does not create target', () => fixture(({ home, workspace }) => {
  const absent = path.join(workspace, 'srt-out.json');
  const result = cli(['project', 'srt', '--write', absent], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /project srt does not support --write/);
  assert.strictEqual(fs.existsSync(absent), false);
}));

test('--print writes nothing to disk', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'settings.json');
  fs.writeFileSync(target, '{"static":1}\n');
  const hash = sha256(target);
  const result = cli(['project', 'claude', '--print'], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('sandbox'));
  assert.strictEqual(sha256(target), hash);
}));

test('F1 claude --write unions arrays without dropping existing deny entries', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'settings.json');
  const before = {
    permissions: { deny: ['Bash(rm:*)'] },
    sandbox: { filesystem: { denyWrite: ['/opt/x'] } },
  };
  fs.writeFileSync(target, JSON.stringify(before, null, 2) + '\n');
  const result = cli(['project', 'claude', '--write', target, '--agent', 'a'], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  const after = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.ok(after.permissions.deny.includes('Bash(rm:*)'));
  assert.ok(after.sandbox.filesystem.denyWrite.includes('/opt/x'));
  assert.ok(after.permissions.deny.some((rule) => rule.startsWith('Read(/')));
}));

test('F2 codex --write inserts default_permissions before the first table', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'config.toml');
  fs.writeFileSync(target, '[features]\nx = 1\n');
  const result = cli(['project', 'codex', '--write', target], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  const body = fs.readFileSync(target, 'utf8');
  const defaultIdx = body.indexOf('default_permissions');
  const featuresIdx = body.indexOf('[features]');
  assert.ok(defaultIdx !== -1 && featuresIdx !== -1);
  assert.ok(defaultIdx < featuresIdx, 'default_permissions must precede the first table header');
}));

test('F2 codex --write with CRLF keeps CRLF on inserted lines', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'config.toml');
  fs.writeFileSync(target, '[features]\r\nx = 1\r\n', { encoding: 'utf8' });
  const result = cli(['project', 'codex', '--write', target], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  const body = fs.readFileSync(target, 'utf8');
  assert.match(body, /\r\n/);
  assert.ok(body.indexOf('default_permissions') < body.indexOf('[features]'));
}));

test('F2 codex default_permissions before filesystem when that table is last', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'config.toml');
  fs.writeFileSync(target, `[other]\r\ny = 1\r\n\r\n[permissions.${PROFILE}.filesystem]\r\n"legacy" = "read"\r\n`);
  const result = cli(['project', 'codex', '--write', target], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  const body = fs.readFileSync(target, 'utf8');
  assert.ok(body.indexOf('default_permissions') < body.indexOf('[other]'));
}));

test('F3 codex --write refuses multiline double-quoted strings unchanged', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'config.toml');
  const body = 'note = """\ndefault_permissions = "z"\n"""\n';
  fs.writeFileSync(target, body);
  const hash = sha256(target);
  const result = cli(['project', 'codex', '--write', target], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(sha256(target), hash);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), body);
}));

test('F3 codex --write refuses multiline single-quoted strings unchanged', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'config.toml');
  const body = "note = '''\ndefault_permissions = 'z'\n'''\n";
  fs.writeFileSync(target, body);
  const hash = sha256(target);
  const result = cli(['project', 'codex', '--write', target], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(sha256(target), hash);
}));

test('codex --write stderr names default_permissions replacement', () => fixture(({ home, workspace }) => {
  const target = path.join(workspace, 'config.toml');
  fs.writeFileSync(target, `default_permissions = "other-profile"\n[features]\nx = 1\n`);
  const result = cli(['project', 'codex', '--write', target], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, /default_permissions.*other-profile.*dhpk-agent-safety/);
}));

test('F4 atomicWrite removes temp file when rename fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-write-atomic-'));
  const target = path.join(dir, 'config.toml');
  fs.writeFileSync(target, '[features]\nx = 1\n');
  const { atomicWrite } = require('../scripts/lib/dhpk-project-host-merge');
  const rename = fs.renameSync;
  fs.renameSync = () => {
    throw new Error('injected rename failure');
  };
  try {
    assert.throws(() => atomicWrite(target, 'x\n'), /injected rename failure/);
    const temps = fs.readdirSync(dir).filter((name) => name.startsWith('.dhpk-project-write-'));
    assert.strictEqual(temps.length, 0);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '[features]\nx = 1\n');
  } finally {
    fs.renameSync = rename;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- claude ---

const policyClaude = { version: 1, protected: ['locked', 'future'], writable: ['**'],
  read: ['~/shared/**'], network: ['ONE.test', 'two.test'], env: [], capabilities: ['build'] };
const profile = { version: 1, runtimeRead: ['/usr', '~/runtime'], network: ['one.test'], env: [],
  capabilities: { build: { a: { cache: '~/shared/cache' }, b: { state: '~/shared/b' } } } };

function fixtureClaude(callback) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'project-claude-'));
  const workspace = path.join(home, 'repo');
  try {
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'locked'), 'synthetic');
    const project = (changes = {}, exists = () => false) =>
      require('../scripts/lib/dhpk-project-claude').projectClaude({
        workspace, home, policy: policyClaude, profile, agent: 'a', ...changes,
      }, exists);
    callback({ project, home, workspace });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('projects denyRead, denyWrite, credentials, Read deny rules and failIfUnavailable', () => fixtureClaude(({ project, workspace }) => {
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

test('allowRead includes the workspace and policy.read roots', () => fixtureClaude(({ project, home, workspace }) => {
  const settings = project();
  const { allowRead } = settings.sandbox.filesystem;
  assert.ok(allowRead.includes(workspace));
  assert.ok(allowRead.includes(home + '/shared'));
}));

test('refuses narrowed writable patterns by name', () => fixtureClaude(({ project }) => {
  assert.throws(() => project({ policy: { ...policyClaude, writable: ['src/**'] } }), /claude cannot narrow writable src\/\*\*/);
}));

test('read-only writable denies workspace writes without allowWrite', () => fixtureClaude(({ project, workspace }) => {
  const readOnlyPolicy = { ...policyClaude, writable: [] };
  const { filesystem } = project({ policy: readOnlyPolicy }).sandbox;
  assert.deepStrictEqual(filesystem.allowWrite, []);
  assert.ok(filesystem.denyWrite.includes(workspace));
}));

test('refuses an inexpressible rule by name', () => fixtureClaude(({ project }) => {
  assert.throws(() => project({ policy: { ...policyClaude, protected: ['**/*.pem'] } }), /\*\*\/\*\.pem/);
  assert.throws(() => project({ policy: { ...policyClaude, protected: ['we[ir]d'] } }), /we\[ir\]d/);
}));

test('cli exits non-zero without settings for missing inputs, bad flags and bad rules', () => fixtureClaude(({ home, workspace }) => {
  const config = path.join(home, 'config', 'agent-safety');
  let result = cli(['project', 'claude', '--print'], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /agent-safety\.json/);
  fs.writeFileSync(path.join(workspace, '.agent-safety.json'), JSON.stringify(policyClaude));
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
    assert.match(result.stderr, /usage: dhpk project claude/);
  }
  result = cli(['project', 'claude', '--print', '--agent', 'a'], home, workspace);
  assert.strictEqual(result.status, 0, result.stderr);
  const settings = JSON.parse(result.stdout);
  assert.strictEqual(settings.sandbox.failIfUnavailable, true);
  fs.writeFileSync(path.join(workspace, '.agent-safety.json'), JSON.stringify({ ...policyClaude, protected: ['**/*.pem'] }));
  result = cli(['project', 'claude', '--print'], home, workspace);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /\*\*\/\*\.pem/);
}));

// --- codex ---

function fixtureCodex(callback) {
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

function formatToml(value) {
  return require('../scripts/lib/dhpk-project-codex').formatCodexProfile(value);
}

test('projects default_permissions and filesystem deny literals without deny_read', () => fixtureCodex(({ project, workspace }) => {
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

test('grants allowRead roots as read and refuses narrowed writable patterns', () => fixtureCodex(({ project, home, workspace }) => {
  const { filesystem } = project();
  assert.strictEqual(filesystem.grants[':minimal'], 'read');
  assert.strictEqual(filesystem.grants[workspace], 'write');
  assert.strictEqual(filesystem.grants[home + '/shared'], 'read');
  assert.strictEqual(filesystem.grants['/usr'], 'read');
  assert.strictEqual(filesystem.grants[codexPackagesHome(home)], 'read');
  assert.throws(() => project({ policy: { ...policy, writable: ['src/**'] } }), /codex cannot narrow writable src\/\*\*/);
}));

test('grants workspace read when writable is empty and read-only policy file carve-out when writable is **', () => fixtureCodex(({ project, workspace }) => {
  const readOnly = project({ policy: { ...policy, writable: [] } });
  assert.strictEqual(readOnly.filesystem.grants[workspace], 'read');
  const policyFile = path.join(workspace, '.agent-safety.json');
  const writable = project();
  assert.strictEqual(writable.filesystem.grants[workspace], 'write');
  assert.strictEqual(writable.filesystem.grants[policyFile], 'read');
}));

test('maps workspace-root globs and refuses patterns codex cannot express', () => fixtureCodex(({ project }) => {
  const globbed = project({ policy: { ...policy, protected: ['**/*.pem', 'locked'] } });
  assert.strictEqual(globbed.workspace_roots['**/*.pem'], 'none');
  assert.throws(() => project({ policy: { ...policy, protected: ['we[ir]d'] } }), /we\[ir\]d/);
  assert.throws(() => project({ policy: { ...policy, protected: ['sec*/**'] } }), /codex cannot enforce glob sec/);
}));

test('cli exits non-zero without profile for missing inputs, bad flags, and bad rules', () => fixtureCodex(({ home, workspace }) => {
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
    assert.match(result.stderr, /usage: dhpk project codex/);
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

// --- srt ---

const policySrt = { version: 1, protected: ['locked', 'future'], writable: ['src/**'],
  read: ['~/shared/**'], network: ['ONE.test', 'two.test'], env: [], capabilities: ['build'] };

function fixtureSrt(callback) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'project-srt-'));
  const workspace = path.join(home, 'repo');
  try {
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'locked'), 'synthetic');
    fs.symlinkSync('locked', path.join(workspace, 'alias'));
    const project = (changes = {}, exists = () => false) =>
      require('../scripts/lib/dhpk-project-srt').projectSrt({
        workspace, home, policy: policySrt, profile, agent: 'a', ...changes,
      }, exists);
    callback({ project, home, workspace });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('projects literal walk, missing paths, runtime, joint grants and network', () => fixtureSrt(({ project, home, workspace }) => {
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

test('refuses implicit srt read when /tmp/claude exists', () => fixtureSrt(({ project }) => {
  assert.throws(() => project({}, (name) => name === '/tmp/claude'), /\/tmp\/claude.*sandbox-utils\.js/);
}));

test('refuses unsupported rules by name', () => fixtureSrt(({ project }) => {
  assert.throws(() => project({ policy: { ...policySrt, protected: ['**/*.pem'] } }), /\*\*\/\*\.pem/);
  assert.throws(() => project({
    policy: { ...policySrt, network: ['internal:443'] },
    profile: { ...profile, network: ['internal'] },
  }), /invalid srt domain internal/);
  assert.throws(() => project({ policy: { ...policySrt, read: [] } }), /shared\/cache/);
}));

test('intersects network grants without widening either side', () => fixtureSrt(({ project }) => {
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
      policy: { ...policySrt, network: rules },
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
  fs.writeFileSync(workspace + '/.agent-safety.json', JSON.stringify({ ...policySrt, network: [rule] }));
  return spawnSync(path.resolve(__dirname, '../bin/dhpk'), ['project', 'srt', '--print'],
    { cwd: workspace, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home }, encoding: 'utf8' });
}

test('CLI refuses a symlinked profile.json without printing settings', () => fixtureSrt((paths) => {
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

test('CLI prints a port shared by policy and profile', () => fixtureSrt((paths) => {
  if (fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude')) {
    console.log('SKIP port projection because /tmp/claude or /private/tmp/claude exists');
    return;
  }
  const result = printNetwork(paths, 'one.test:443', 'one.test:443');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepStrictEqual(JSON.parse(result.stdout).network.allowedDomains, ['one.test:443']);
}));

test('CLI rejects malformed network entries on either side without output', () => fixtureSrt((paths) => {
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

test('CLI refuses an unsupported shared domain by name without printing settings', () => fixtureSrt(({ home, workspace, project }) => {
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

test('CLI names the rejected glob without partial output and rejects --write', () => fixtureSrt(({ home, workspace }) => {
  fs.mkdirSync(home + '/agent-safety');
  fs.writeFileSync(home + '/agent-safety/profile.json', JSON.stringify(profile));
  fs.writeFileSync(workspace + '/.agent-safety.json', JSON.stringify({ ...policySrt, protected: ['**/*.pem'] }));
  for (const args of [['--print'], ['--write', 'example']]) {
    const result = spawnSync(path.resolve(__dirname, '../bin/dhpk'), ['project', 'srt', ...args],
      { cwd: workspace, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home }, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    const blocked = fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude');
    assert.match(result.stderr, args[0] === '--write' ? /--write/ : blocked ? /\/tmp\/claude/ : /\*\*\/\*\.pem/);
  }
}));

test('default print reads the home profile and scopes resources to the selected agent', () => fixtureSrt(({ home, workspace }) => {
  fs.mkdirSync(home + '/.config/agent-safety', { recursive: true });
  fs.writeFileSync(home + '/.config/agent-safety/profile.json', JSON.stringify(profile));
  fs.writeFileSync(workspace + '/.agent-safety.json', JSON.stringify(policySrt));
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

run('dhpk-project');
