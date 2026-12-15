'use strict';

const crypto = require('node:crypto');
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

run('dhpk-project-write');