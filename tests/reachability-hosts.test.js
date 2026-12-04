'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const claude = require('../benchmarks/reachability/lib/hosts/claude');
const cursor = require('../benchmarks/reachability/lib/hosts/cursor');
const agy = require('../benchmarks/reachability/lib/hosts/agy');
const { resolvConfBind, requireFile, childEnv, requireBwrap } =require('../benchmarks/reachability/lib/sandbox');
const { buildConsumerRepo } = require('../benchmarks/reachability/lib/fixtures');
const { git, rmrf } = require('./_lib/reachability-fixture');
const os = require('node:os');

const cell = (extra) => ({ id: 'c1', task: 'M1', prompt: 'PROMPT', ...extra });
const env = {
  homeDir: '/home/tester', resolv: null, linuxbrew: false,
  claudeBin: '/opt/claude/2.1.0', cursorBin: '/opt/cursor/cursor-agent', cursorAuth: '/home/tester/.config/cursor/auth.json',
  cursorData: '/home/tester/.local/share/cursor-agent', agyBin: '/opt/agy', geminiDir: '/home/tester/.gemini',
};
const pair = (argv, flag) => argv[argv.indexOf(flag) + 1];

test('claude invocation: bwrap isolation, model flag, plugin bind only for consumer cells', () => {
  const m = claude.buildInvocation(cell({ model: 'haiku', work: '/w', home: '/h' }), env);
  assert.strictEqual(m.argv[0], 'bwrap');
  assert.ok(m.argv.includes('--tmpfs') && m.argv.includes('--die-with-parent'));
  assert.strictEqual(pair(m.argv, '--model'), 'haiku');
  assert.ok(!m.argv.includes('/home/dhpk-plugin'));
  const k = claude.buildInvocation(cell({ task: 'K1', model: 'haiku', work: '/w', home: '/h', pluginDir: '/arm/pkg' }), env);
  assert.ok(k.argv.includes('/home/dhpk-plugin') && k.argv.includes('/arm/pkg'));
  assert.strictEqual(pair(k.argv, '--plugin-dir'), '/home/dhpk-plugin');
  assert.ok(k.argv.join(' ').includes('/opt/claude/2.1.0'));
});

test('resolv.conf bind is added only when it is a symlink into /mnt', () => {
  assert.deepStrictEqual(resolvConfBind(null), []);
  assert.deepStrictEqual(resolvConfBind('/mnt/wsl/resolv.conf'), ['--ro-bind', '/mnt/wsl/resolv.conf', '/mnt/wsl/resolv.conf']);
  const withLink = claude.buildInvocation(cell({ model: 'haiku', work: '/w', home: '/h' }), { ...env, resolv: '/mnt/wsl/resolv.conf' });
  assert.ok(withLink.argv.includes('/mnt/wsl/resolv.conf'));
  const without = claude.buildInvocation(cell({ model: 'haiku', work: '/w', home: '/h' }), env);
  assert.ok(!without.argv.includes('/mnt/wsl/resolv.conf'));
});

test('cursor and agy invocations carry their model and auth binds', () => {
  const c = cursor.buildInvocation(cell({ model: 'composer-2.5', work: '/w', home: '/h' }), env);
  assert.strictEqual(pair(c.argv, '--model'), 'composer-2.5');
  assert.ok(c.argv.includes(env.cursorAuth) && c.argv.includes('--trust'));
  const a = agy.buildInvocation(cell({ model: 'gemini-4-hydrogen-low', work: '/w', home: '/h' }), env);
  assert.strictEqual(pair(a.argv, '--model'), 'gemini-4-hydrogen-low');
  assert.ok(a.argv.includes('--dangerously-skip-permissions'));
  assert.ok(a.argv.includes('/home/tester/.gemini/oauth_creds.json'));
});

const FORBIDDEN_DESTS = ['/run', '/var/run', '/opt', '/srv', '/media', '/mnt'];
const bindDests = (argv) => argv.flatMap((a, i) => (['--ro-bind', '--ro-bind-try', '--bind', '--symlink'].includes(a) ? [argv[i + 2]] : []));

test('bwrap argv: clearenv, namespaces, no whole-root bind, no /run or /opt-style mounts', () => {
  for (const host of [claude, cursor, agy]) {
    const { argv } = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env);
    for (const flag of ['--clearenv', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session', '--die-with-parent', '--proc', '--dev']) {
      assert.ok(argv.includes(flag), `${host.id} ${flag}`);
    }
    assert.ok(!argv.some((a, i) => a === '--ro-bind' && argv[i + 1] === '/' && argv[i + 2] === '/'), 'whole-root bind');
    for (const dest of bindDests(argv)) {
      assert.ok(!FORBIDDEN_DESTS.some((d) => dest === d || dest.startsWith(`${d}/`)), `${host.id} binds ${dest}`);
    }
    assert.ok(argv.some((a, i) => a === '--ro-bind' && argv[i + 1] === '/usr' && argv[i + 2] === '/usr'));
    assert.ok(argv.some((a, i) => a === '--ro-bind' && argv[i + 1] === '/etc' && argv[i + 2] === '/etc'));
    assert.ok(argv.some((a, i) => a === '--tmpfs' && argv[i + 1] === '/tmp'));
  }
});

test('bwrap argv: only allowlisted variables are set, plus the host flag', () => {
  const allowed = new Set(['HOME', 'PATH', 'LANG', 'TERM', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']);
  for (const host of [claude, cursor, agy]) {
    const { argv } = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env);
    const keys = argv.flatMap((a, i) => (a === '--setenv' ? [argv[i + 1]] : []));
    assert.ok(keys.includes('HOME') && keys.includes('PATH'));
    assert.deepStrictEqual(keys.filter((k) => !allowed.has(k)), []);
  }
  const c = claude.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env);
  assert.ok(c.argv.join(' ').includes('--setenv CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC 1'));
});

test('childEnv keeps only the allowlist from the coordinator environment', () => {
  const fake = { PATH: '/usr/bin', HOME: '/home/x', LANG: 'C', SSH_AUTH_SOCK: '/run/ssh', CANARY_TOKEN: 'sk-canary-123' };
  const out = childEnv(fake, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
  assert.deepStrictEqual(Object.keys(out).sort(), ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'HOME', 'LANG', 'PATH']);
});

test('linuxbrew is bound only when a required binary resolves under it', () => {
  const brew = { ...env, linuxbrew: true };
  assert.ok(!claude.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), brew).argv.includes('/home/linuxbrew'));
  const needed = { ...brew, claudeBin: '/home/linuxbrew/.linuxbrew/bin/claude' };
  assert.ok(claude.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), needed).argv.includes('/home/linuxbrew'));
});

test('preflight requires bwrap', () => {
  assert.throws(() => requireBwrap(() => null), /bwrap/);
  assert.doesNotThrow(() => requireBwrap(() => '/usr/bin/bwrap'));
});

test('requireFile names the missing path and the option to set', () => {
  assert.throws(() => requireFile('/definitely/not/here', '--claude-bin'), /--claude-bin.*\/definitely\/not\/here|\/definitely\/not\/here.*--claude-bin/);
});

test('consumer fixture: one uncommitted edit, no committed nested repo, release variant blocks a switch', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-consumer-'));
  try {
    const base = path.join(dir, 'base');
    buildConsumerRepo(base, { variant: 'base' });
    assert.deepStrictEqual(git(base, 'status', '--short').split('\n').filter(Boolean), [' M src/a.js']);
    assert.ok(fs.existsSync(path.join(base, 'tests/a.test.js')) && fs.existsSync(path.join(base, 'src/b.js')));
    assert.ok(!git(base, 'ls-files').split('\n').some((f) => f.startsWith('.git')));

    const rel = path.join(dir, 'rel');
    buildConsumerRepo(rel, { variant: 'release' });
    assert.throws(() => git(rel, 'switch', 'release'), 'git must refuse the switch while the dirty edit blocks it');
    assert.ok(fs.readFileSync(path.join(rel, 'src/a.js'), 'utf8').includes('function avg'));
  } finally { rmrf(dir); }
});

run('reachability-hosts');
