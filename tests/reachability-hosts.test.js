'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const claude = require('../benchmarks/reachability/lib/hosts/claude');
const cursor = require('../benchmarks/reachability/lib/hosts/cursor');
const agy = require('../benchmarks/reachability/lib/hosts/agy');
const codex = require('../benchmarks/reachability/lib/hosts/codex');
const grokBuild = require('../benchmarks/reachability/lib/hosts/grok-build');
const { resolvBinds, requireFile, childEnv, requireBwrap, requireSlirp, detectNodePrefix, bwrapArgs } = require('../benchmarks/reachability/lib/sandbox');
const { buildConsumerRepo } = require('../benchmarks/reachability/lib/fixtures');
const { git, rmrf } = require('./_lib/reachability-fixture');
const os = require('node:os');

const { TASKS, SECTION_TASKS, tasksForHost } = require('../benchmarks/reachability/lib/tasks');
const { HOSTS } = require('../benchmarks/reachability/lib/args');

test('every host declares whether it installs consumer skills', () => {
  for (const host of HOSTS) {
    assert.strictEqual(typeof require(`../benchmarks/reachability/lib/hosts/${host}`).installsSkills, 'boolean', host);
  }
});

test('every registered host plans skill tasks exactly when its adapter installs skills', () => {
  const skillTasks = SECTION_TASKS.filter((id) => TASKS[id].requiresSkill);
  for (const host of HOSTS) {
    const { installsSkills } = require(`../benchmarks/reachability/lib/hosts/${host}`);
    const planned = tasksForHost(host, SECTION_TASKS).filter((id) => TASKS[id].requiresSkill);
    assert.deepStrictEqual(planned, installsSkills ? skillTasks : [], host);
  }
});

test('only hosts with installed skills get D and F tasks, all keep maintainer sections and N1', () => {
  const retained = SECTION_TASKS.filter((id) => TASKS[id].stratum === 'maintainer' || id === 'N1');
  assert.ok(SECTION_TASKS.includes('D1') && SECTION_TASKS.includes('F8'));
  for (const host of [cursor, grokBuild, claude, agy, codex]) {
    const expected = [cursor, grokBuild].includes(host) ? retained : SECTION_TASKS;
    assert.deepStrictEqual(tasksForHost(host.id, SECTION_TASKS), expected, host.id);
  }
});

const cell = (extra) => ({ id: 'c1', task: 'M1', prompt: 'PROMPT', ...extra });
const env = {
  homeDir: '/home/tester', resolv: null, linuxbrew: false,
  claudeBin: '/opt/claude/2.1.0', cursorBin: '/opt/cursor/cursor-agent', cursorAuth: '/home/tester/.config/cursor/auth.json',
  cursorData: '/home/tester/.local/share/cursor-agent', agyBin: '/opt/agy', geminiDir: '/home/tester/.gemini',
  codexBin: '/opt/codex/bin/codex', codexAuth: '/home/tester/.codex/auth.json', codexPackage: null,
  grokBin: '/opt/grok/grok', grokAuth: '/home/tester/.grok/auth.json',
  grokRuntime: { path: '/tmp/grok-runtime/hash', name: 'hash' },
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

test('resolv.conf: the per-cell file is bound over /etc/resolv.conf, or over the symlink target (WSL); host network keeps the old bind', () => {
  assert.deepStrictEqual(resolvBinds({ resolv: null }, null), []);
  assert.deepStrictEqual(resolvBinds({ resolv: null }, '/work/resolv.conf'), ['--ro-bind', '/work/resolv.conf', '/etc/resolv.conf']);
  assert.deepStrictEqual(resolvBinds({ resolv: '/mnt/wsl/resolv.conf' }, '/work/resolv.conf'), ['--ro-bind', '/work/resolv.conf', '/mnt/wsl/resolv.conf']);
  assert.deepStrictEqual(resolvBinds({ resolv: '/mnt/wsl/resolv.conf', hostNetwork: true }, '/work/resolv.conf'), ['--ro-bind', '/mnt/wsl/resolv.conf', '/mnt/wsl/resolv.conf']);
  assert.deepStrictEqual(resolvBinds({ resolv: null, hostNetwork: true }, '/work/resolv.conf'), []);
  const withLink = claude.buildInvocation(cell({ model: 'haiku', work: '/w', home: '/h', resolvConf: '/rc/resolv.conf' }), { ...env, resolv: '/mnt/wsl/resolv.conf' });
  assert.ok(withLink.argv.some((a, i) => a === '--ro-bind' && withLink.argv[i + 1] === '/rc/resolv.conf' && withLink.argv[i + 2] === '/mnt/wsl/resolv.conf'));
  const plain = claude.buildInvocation(cell({ model: 'haiku', work: '/w', home: '/h', resolvConf: '/rc/resolv.conf' }), env);
  assert.ok(plain.argv.some((a, i) => a === '--ro-bind' && plain.argv[i + 1] === '/rc/resolv.conf' && plain.argv[i + 2] === '/etc/resolv.conf'));
});

test('N1 argv: private netns by default with the status and block fds; host network drops them', () => {
  for (const host of [claude, cursor, agy, grokBuild]) {
    const { argv } = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env);
    assert.ok(argv.includes('--unshare-net'), host.id);
    assert.strictEqual(pair(argv, '--info-fd'), '3');
    assert.strictEqual(pair(argv, '--block-fd'), '4');
    assert.ok(argv.indexOf('--unshare-net') < argv.indexOf('--'));
    assert.ok(!argv.slice(0, argv.indexOf('--')).includes('--dev'), 'outer bwrap --dev stops slirp4netns from joining the netns');
    assert.ok(argv.some((a, i) => a === '--tmpfs' && argv[i + 1] === '/dev'));
    const open = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), { ...env, hostNetwork: true }).argv;
    for (const flag of ['--unshare-net', '--info-fd', '--block-fd']) assert.ok(!open.includes(flag), `${host.id} ${flag}`);
  }
});

test('Grok Build invocation uses its mounted binary, capped-model flags, auth copy and runtime binds', () => {
  const m = grokBuild.buildInvocation(cell({ model: 'composer-2.5', work: '/w', home: '/h' }), env);
  const at = m.argv.lastIndexOf('/home/tester/.grok/bin/grok');
  assert.ok(at > 0 && m.argv[at - 1] === '--');
  const args = m.argv.slice(at + 1);
  assert.deepStrictEqual(args, ['-p', 'PROMPT', '-m', 'composer-2.5', '--output-format', 'stream-json', '--always-approve', '--trust', '--cwd', '/tmp/work', '--no-memory',
    '--no-subagents', '--disable-web-search', '--tools', 'Shell,Read,Grep,Glob,Write,StrReplace,Delete',
    '--disallowed-tools', 'use_tool,search_tool,CallMcpTool,GetMcpTools,FetchMcpResource,XSearch,Execute']);
  assert.throws(() => grokBuild.buildInvocation(cell({ prompt: '-unsafe', model: 'composer-2.5', work: '/w', home: '/h' }), env), /prompt.*-unsafe/);
  assert.ok(m.argv.some((arg, i) => arg === '--ro-bind' && m.argv[i + 1] === env.grokBin && m.argv[i + 2] === '/home/tester/.grok/bin/grok'));
  assert.ok(m.argv.some((arg, i) => arg === '--ro-bind' && m.argv[i + 1] === env.grokRuntime.path && m.argv[i + 2] === '/home/tester/.grok/runtime/hash'));
  assert.ok(!m.argv.includes(env.grokAuth), 'the host credential is copied into the fake home, never mounted');
  assert.ok(!m.argv.includes('/home/tester/.grok'));
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-grok-home-'));
  try {
    const auth = path.join(root, 'host-auth.json');
    const home = path.join(root, 'home');
    fs.writeFileSync(auth, '{"token":"synthetic"}');
    fs.mkdirSync(home);
    grokBuild.prepareHome(home, { ...env, grokAuth: auth });
    assert.strictEqual(fs.readFileSync(path.join(home, '.grok/auth.json'), 'utf8'), '{"token":"synthetic"}');
    assert.strictEqual(fs.statSync(path.join(home, '.grok/auth.json')).mode & 0o777, 0o600);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('N1 preflight: slirp4netns is required unless --allow-host-network, which warns loudly', () => {
  assert.throws(() => requireSlirp(() => null), /slirp4netns.*--allow-host-network/);
  assert.deepStrictEqual(requireSlirp(() => '/usr/bin/slirp4netns'), { slirpBin: '/usr/bin/slirp4netns', hostNetwork: false });
  const warnings = [];
  assert.deepStrictEqual(requireSlirp(() => null, { allowHostNetwork: true, warn: (m) => warnings.push(m) }), { slirpBin: null, hostNetwork: true });
  assert.ok(warnings.length === 1 && /WARNING/.test(warnings[0]) && /loopback/.test(warnings[0]));
  const quiet = [];
  requireSlirp(() => '/usr/bin/slirp4netns', { allowHostNetwork: true, warn: (m) => quiet.push(m) });
  assert.deepStrictEqual(quiet, []);
});

test('N2: the node prefix is refused when it is the real home, contains it, or sits inside it', () => {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-node-'));
  const put = (rel) => { const file = path.join(base, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); return file; };
  try {
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    for (const rel of ['home/bin/node', 'home/.local/bin/node', 'home/.nvm/versions/node/v26/bin/node']) {
      assert.throws(() => detectNodePrefix(put(rel), home), /real home/, rel);
    }
    // prefix is an ancestor of the home (home = <base>/opt/node/sub, node = <base>/opt/node/bin/node)
    const nested = path.join(base, 'opt', 'node', 'sub');
    fs.mkdirSync(nested, { recursive: true });
    assert.throws(() => detectNodePrefix(put('opt/node/bin/node'), nested), /real home/);
    const ok = put('cellar/node/26.1.0/bin/node');
    assert.strictEqual(detectNodePrefix(ok, home), path.join(base, 'cellar', 'node', '26.1.0'));
    const viaLink = path.join(base, 'bin-link');
    fs.symlinkSync(path.join(home, 'bin', 'node'), viaLink);
    assert.throws(() => detectNodePrefix(viaLink, home), /real home/, 'a symlink into the home is judged by its real path');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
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

test('agy starts the agent through a nested bwrap with a private /dev and never binds the host pts', () => {
  const a = agy.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env).argv;
  const bin = '/home/tester/.local/bin/agy';
  const nested = a.indexOf('bwrap', 1);
  assert.ok(nested > 0, 'nested bwrap present');
  assert.deepStrictEqual(a.slice(nested, nested + 7), ['bwrap', '--die-with-parent', '--dev-bind', '/', '/', '--dev', '/dev']);
  assert.strictEqual(a[nested + 7], '--');
  assert.strictEqual(a[nested + 8], bin);
  assert.ok(nested < a.lastIndexOf(bin));
  const tty = a.indexOf('/dev/tty');
  assert.ok(tty > a.indexOf('/dev') && tty < nested, '/dev/tty is bound after the outer --tmpfs /dev');
  assert.strictEqual(a[tty - 1], '--dev-bind');
  assert.ok(!a.some((x) => /^\/dev\/(pts|ptmx)/.test(x)), 'host pts and ptmx stay unbound');
});

test('other hosts hold no /dev/tty bind and no nested bwrap', () => {
  for (const host of [claude, cursor, codex, grokBuild]) {
    const argv = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env).argv;
    assert.ok(!argv.includes('/dev/tty'), host.id);
    assert.strictEqual(argv.indexOf('bwrap', 1), -1, host.id);
  }
});

test('codex invocation uses the mounted CLI, required flags, model and option separator', () => {
  const m = codex.buildInvocation(cell({ model: 'gpt-6-luna', work: '/w', home: '/h' }), env);
  const bin = '/home/tester/.codex/bin/codex';
  const at = m.argv.lastIndexOf(bin);
  const args = m.argv.slice(at + 1);
  assert.ok(at > 0 && m.argv[at - 1] === '--');
  assert.strictEqual(args[0], 'exec');
  for (const flag of ['--json', '--ephemeral', '--skip-git-repo-check', '--trust', '--dangerously-bypass-approvals-and-sandbox']) {
    assert.strictEqual(args.filter((arg) => arg === flag).length, 1, flag);
  }
  assert.ok(!args.includes('--ignore-user-config'), '--ignore-user-config conflicts with --trust in codex-cli');
  assert.strictEqual(pair(args, '-m'), 'gpt-6-luna');
  assert.strictEqual(pair(args, '-C'), '/tmp/work');
  assert.strictEqual(args[args.length - 2], '--');
  assert.strictEqual(args[args.length - 1], 'PROMPT');
  assert.ok(m.argv.some((arg, i) => arg === '--bind' && m.argv[i + 1] === '/h' && m.argv[i + 2] === env.homeDir));
  assert.ok(!m.argv.includes(env.codexAuth), 'the host auth file is copied into the fake home, never mounted directly');

  const packageEnv = { ...env, codexPackage: '/opt/codex/standalone/current' };
  const packaged = codex.buildInvocation(cell({ model: 'gpt-6-luna', work: '/w', home: '/h' }), packageEnv);
  assert.ok(packaged.argv.some((arg, i) => arg === '--ro-bind'
    && packaged.argv[i + 1] === packageEnv.codexPackage
    && packaged.argv[i + 2] === '/home/tester/.codex/packages/standalone/current'));
  assert.ok(packaged.argv.includes('/home/tester/.codex/packages/standalone/current/bin/codex'));
});

const FORBIDDEN_DESTS = ['/run', '/var/run', '/opt', '/srv', '/media', '/mnt'];
const bindDests = (argv) => argv.flatMap((a, i) => (['--ro-bind', '--ro-bind-try', '--bind', '--symlink'].includes(a) ? [argv[i + 2]] : []));

test('bwrap argv: clearenv, namespaces, no whole-root bind, no /run or /opt-style mounts', () => {
  for (const host of [claude, cursor, agy, codex, grokBuild]) {
    const { argv } = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env);
    for (const flag of ['--clearenv', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--new-session', '--die-with-parent', '--proc']) {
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

test('bwrap argv: only allowlisted variables are set, plus the host flags', () => {
  const grokFlags = { GROK_DISABLE_AUTOUPDATER: '1', GROK_CLAUDE_HOOKS_ENABLED: '0', GROK_CURSOR_HOOKS_ENABLED: '0' };
  const flags = { claude: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, 'grok-build': grokFlags };
  for (const host of [claude, cursor, agy, codex, grokBuild]) {
    const { argv } = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env);
    const keys = argv.flatMap((a, i) => (a === '--setenv' ? [argv[i + 1]] : []));
    const extra = flags[host.id] || {};
    assert.deepStrictEqual(keys.sort(), ['HOME', 'LANG', 'PATH', 'TERM', ...Object.keys(extra)].sort(), host.id);
    for (const [key, value] of Object.entries(extra)) assert.strictEqual(pair(argv, key), value);
  }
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
  const codexBinary = { ...brew, codexBin: '/home/linuxbrew/.linuxbrew/bin/codex' };
  assert.ok(codex.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), codexBinary).argv.includes('/home/linuxbrew'));
  const grokBinary = { ...brew, grokBin: '/home/linuxbrew/.linuxbrew/bin/grok' };
  assert.ok(grokBuild.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), grokBinary).argv.includes('/home/linuxbrew'));
  const codexPackage = { ...brew, codexPackage: '/home/linuxbrew/.linuxbrew/share/codex' };
  assert.ok(codex.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), codexPackage).argv.includes('/home/linuxbrew'));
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

test('bwrapArgs binds env.hostsFile over /etc/hosts after the /etc bind for every host, and nothing when it is unset', () => {
  for (const host of [claude, cursor, agy, codex, grokBuild]) {
    const withFile = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), { ...env, hostsFile: '/work/hosts' }).argv;
    const at = withFile.findIndex((a, i) => a === '--ro-bind' && withFile[i + 1] === '/work/hosts' && withFile[i + 2] === '/etc/hosts');
    assert.ok(at > 0, host.id);
    assert.ok(at > withFile.findIndex((a, i) => a === '--ro-bind' && withFile[i + 1] === '/etc' && withFile[i + 2] === '/etc'), `${host.id} binds after /etc`);
    assert.ok(at < withFile.indexOf('--'), host.id);
    assert.ok(!host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env).argv.includes('/etc/hosts'), host.id);
  }
});

run('reachability-hosts');
