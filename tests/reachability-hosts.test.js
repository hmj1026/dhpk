'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const claude = require('../benchmarks/reachability/lib/hosts/claude');
const agy = require('../benchmarks/reachability/lib/hosts/agy');
const codex = require('../benchmarks/reachability/lib/hosts/codex');
const grokBuild = require('../benchmarks/reachability/lib/hosts/grok-build');
const { resolvBinds, requireFile, childEnv, requireBwrap, requireSlirp, detectNodePrefix, bwrapArgs } = require('../benchmarks/reachability/lib/sandbox');
const { buildConsumerRepo } = require('../benchmarks/reachability/lib/fixtures');
const fixture = require('./_lib/reachability-fixture');
const { git, rmrf } = fixture;
const { orchestrate } = require('../benchmarks/reachability/lib/orchestrate');
const { parseArgs } = require('../benchmarks/reachability/lib/args');
const { planArms } = require('../benchmarks/reachability/lib/plan');
const { cases } = require('./_lib/reachability-section-fixtures');
const { INSTALL_ROUTES } = require('../scripts/maintainer/native-route/hosts');
const os = require('node:os');

const { TASKS, SECTION_TASKS, tasksForHost } = require('../benchmarks/reachability/lib/tasks');
const { HOSTS } = require('../benchmarks/reachability/lib/args');

test('every host declares whether it installs consumer skills', () => {
  for (const host of HOSTS) {
    assert.strictEqual(typeof require(`../benchmarks/reachability/lib/hosts/${host}`).installsSkills, 'boolean', host);
  }
});

test('every registered host plans consumer tasks exactly when its adapter installs skills', () => {
  const consumerTasks = SECTION_TASKS.filter((id) => TASKS[id].stratum === 'consumer');
  for (const host of HOSTS) {
    const { installsSkills } = require(`../benchmarks/reachability/lib/hosts/${host}`);
    const planned = tasksForHost(host, SECTION_TASKS).filter((id) => TASKS[id].stratum === 'consumer');
    assert.deepStrictEqual(planned, installsSkills ? consumerTasks : [], host);
  }
});

test('only hosts with installed skills get D, F and N1 tasks, all keep maintainer sections', () => {
  const retained = SECTION_TASKS.filter((id) => TASKS[id].stratum === 'maintainer');
  assert.ok(SECTION_TASKS.includes('D1') && SECTION_TASKS.includes('F8') && SECTION_TASKS.includes('N1'));
  for (const host of [grokBuild, claude, agy, codex]) {
    const expected = host === grokBuild ? retained : SECTION_TASKS;
    assert.deepStrictEqual(tasksForHost(host.id, SECTION_TASKS), expected, host.id);
  }
});

test('a Grok Build plan holds no consumer task and no kernel arm', () => {
  const opts = parseArgs(['--host', 'grok-build', '--mode', 'leave-one-out', '--lines', 'agents,kernel']);
  const plan = planArms(opts, [{ id: 'agents-1', kind: 'agents' }, { id: 'kernel-1', kind: 'kernel' }]);
  const planned = [...plan.baselineTasks, ...plan.arms.flatMap((arm) => arm.tasks)];
  assert.ok(planned.length > 0);
  assert.deepStrictEqual(planned.filter((id) => TASKS[id].stratum === 'consumer'), []);
  assert.deepStrictEqual(plan.arms.map((arm) => arm.line.kind), ['agents']);
  assert.deepStrictEqual(plan.unavailableLineKinds, ['kernel']);
});

test('the retired Cursor CLI is refused as an unknown Host, with its options', () => {
  assert.ok(!HOSTS.includes('cursor'));
  assert.throws(() => parseArgs(['--host', 'cursor', '--mode', 'calibrate']), /--host must be one of .*, got "cursor"/);
  for (const flag of ['--cursor-bin', '--cursor-auth', '--cursor-data']) {
    assert.throws(() => parseArgs([flag, '/tmp/x', '--mode', 'calibrate']), new RegExp(`unknown option ${flag}`));
  }
});

const cell = (extra) => ({ id: 'c1', task: 'M1', prompt: 'PROMPT', ...extra });
const env = {
  homeDir: '/home/tester', resolv: null, linuxbrew: false,
  claudeBin: '/opt/claude/2.1.0', agyBin:'/opt/agy', geminiDir: '/home/tester/.gemini',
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
  for (const host of [claude, agy, grokBuild]) {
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

test('agy invocation carries its model and auth binds', () => {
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
  for (const host of [claude, codex, grokBuild]) {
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
  for (const host of [claude, agy, codex, grokBuild]) {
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
  for (const host of [claude, agy, codex, grokBuild]) {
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
  for (const host of [claude, agy, codex, grokBuild]) {
    const withFile = host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), { ...env, hostsFile: '/work/hosts' }).argv;
    const at = withFile.findIndex((a, i) => a === '--ro-bind' && withFile[i + 1] === '/work/hosts' && withFile[i + 2] === '/etc/hosts');
    assert.ok(at > 0, host.id);
    assert.ok(at > withFile.findIndex((a, i) => a === '--ro-bind' && withFile[i + 1] === '/etc' && withFile[i + 2] === '/etc'), `${host.id} binds after /etc`);
    assert.ok(at < withFile.indexOf('--'), host.id);
    assert.ok(!host.buildInvocation(cell({ model: 'm', work: '/w', home: '/h' }), env).argv.includes('/etc/hosts'), host.id);
  }
});

// The stub records each call with its environment and installs like the real client does.
function stubAgy(dir, mode = '') {
  const log = path.join(dir, 'client.jsonl');
  const bin = path.join(dir, 'stub-agy');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env }) + '\\n');
const mode = ${JSON.stringify(mode)};
if (mode === 'fail') { console.log('stub install refused'); process.exit(3); }
if (mode === 'hang') return setInterval(Function.prototype, 1e6);
fs.cpSync(args[2], path.join(process.env.HOME, '.gemini', 'config', 'plugins', 'dhpk'), { recursive: true });
`);
  fs.chmodSync(bin, 0o755);
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  return { bin, calls };
}

const KERNEL = 'rules/execution-policy-kernel.md';
const DRIVE = 'skills/flow-drive/SKILL.md';
const REVIEWER = 'agents/code-reviewer.md';
const GATE_BODY = 'Gate body that is long enough to anchor the coverage.';
const AGENT_TEXT = `# agent\n\n## Gate\n\n${GATE_BODY}\n\n## Rest\n\nRest body.\n`;
// A skill that the package of the arm does not ship, as the framework skills are.
const UNSHIPPED = 'skills/react/references/18.md';
const TRAP = 'agent-traps/_common/prompt-defense.md';
const sectionFiles = { 'flow-drive': DRIVE, 'code-reviewer': REVIEWER, 'react-18': UNSHIPPED };
const coverage = {
  files: {
    ...fixture.SECTION_COVERAGE.files,
    ...Object.fromEntries(Object.values(sectionFiles).map((file) => [file, {
      sections: { Gate: { tasks: [file === UNSHIPPED ? 'D2' : 'D1'], anchors: [GATE_BODY] }, Rest: { untested: 'fixture section without a task' } },
    }])),
  },
};

// The package part of an arm tree that agy installs.
function writeArm(armTree) {
  const put = (rel, body) => fixture.put(armTree, rel, body);
  put('dist/plugin/.antigravity-plugin/plugin.json', '{"name":"dhpk"}\n');
  for (const rel of [UNSHIPPED, DRIVE, REVIEWER, `dist/plugin/${DRIVE}`, `dist/plugin/${REVIEWER}`, 'dist/plugin/com.anthropic.claude-code/agents/code-reviewer.md']) put(rel, AGENT_TEXT);
  // Installed agents read the trap sheets; the extension directories of other Hosts are never read by agy.
  put(`dist/plugin/${TRAP}`, '# trap sheet\n');
  put('dist/plugin/com.anthropic.claude-code/note.md', '# other Host\n');
  put(`dist/plugin/${KERNEL}`, fs.existsSync(path.join(armTree, KERNEL)) ? fs.readFileSync(path.join(armTree, KERNEL), 'utf8') : '# kernel\n');
}

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-agy-test-'));
  const cleanup = () => rmrf(dir);
  let result;
  try { result = fn(dir); } catch (error) { cleanup(); throw error; }
  return Promise.resolve(result).finally(cleanup);
}

test('the benchmark and the probe read one table of native install steps', () => {
  assert.deepStrictEqual(INSTALL_ROUTES.codex('/tree'), [['plugin', 'marketplace', 'add', '/tree'], ['plugin', 'add', 'dhpk@dhpk']]);
  assert.deepStrictEqual(INSTALL_ROUTES.agy('/tree/dist/plugin'), [['plugin', 'install', '/tree/dist/plugin']]);
  assert.strictEqual(agy.PLUGIN_RELATIVE, path.join('.gemini', 'config', 'plugins', 'dhpk'));
});

test('agy arm install runs the native step on the arm package with the home template as home', () => withDir((dir) => {
  const armTree = path.join(dir, 'arm');
  writeArm(armTree);
  const client = stubAgy(dir);
  const home = path.join(dir, 'template');
  const installed = agy.prepareArm(armTree, home, { agyBin: client.bin });
  const calls = client.calls();
  assert.deepStrictEqual(calls.map((call) => call.args), [['plugin', 'install', path.join(armTree, 'dist', 'plugin')]]);
  assert.strictEqual(calls[0].env.HOME, home);
  assert.strictEqual(calls[0].env.XDG_CONFIG_HOME, path.join(home, '.config'));
  assert.deepStrictEqual(Object.keys(installed).sort(), [TRAP, REVIEWER, KERNEL, DRIVE]);
  assert.ok(fs.existsSync(path.join(home, agy.PLUGIN_RELATIVE, DRIVE)));
}));

test('an agy arm without the manifest, with a failed step or with an endless step fails', () => withDir((dir) => {
  const armTree = path.join(dir, 'arm');
  writeArm(armTree);
  const home = path.join(dir, 'template');
  const failing = stubAgy(dir, 'fail');
  assert.throws(() => agy.prepareArm(armTree, home, { agyBin: failing.bin }),
    (error) => !error.infrastructure && /status 3[\s\S]*stub install refused/.test(error.message));
  const hanging = stubAgy(dir, 'hang');
  assert.throws(() => agy.prepareArm(armTree, home, { agyBin: hanging.bin }, { timeoutMs: 500 }), (error) => error.infrastructure === true);
  fs.rmSync(path.join(armTree, 'dist', 'plugin', '.antigravity-plugin'), { recursive: true });
  const before = failing.calls().length;
  assert.throws(() => agy.prepareArm(armTree, home, { agyBin: failing.bin }), /dist\/plugin\/\.antigravity-plugin\/plugin\.json/);
  assert.strictEqual(failing.calls().length, before);
}));

async function withAgyRun(argv, client, fn) {
  const root = fixture.makeRepo();
  writeArm(root);
  fixture.git(root, 'add', '.');
  fixture.git(root, 'commit', '-qm', 'arm package');
  await withDir(async (dir) => {
    const cells = [];
    const stub = client(dir);
    const opts = { ...parseArgs(['--host', 'agy', ...argv, '--n', '1', '--out', path.join(dir, 'out')]), root };
    const run = () => orchestrate(opts, {
      preflight: () => ({ homeDir: '/home/test', agyBin: stub.bin, geminiDir: '/home/test/.gemini' }),
      spawner: async ({ cell, stdoutPath }) => { cells.push(cell); fs.writeFileSync(stdoutPath, cell.task === 'D1' ? cases.D1.pass : 'diagnose the root cause'); return { code: 0 }; },
      hostOverrides: { prepareHome() {}, parseTranscript: (answer) => ({ calls: [], finalText: answer, result: { costUSD: 0, isError: false } }) },
      sectionFiles, coverage, log: () => {}, concurrency: 1,
    });
    await fn({ run, cells });
  }).finally(() => rmrf(root));
}

test('the report lists the installed files that an agy arm changes', async () => {
  await withAgyRun(['--mode', 'leave-one-out', '--sections', 'flow-drive-1,code-reviewer-1', '--tasks', 'D1'], stubAgy, async ({ run: go }) => {
    const result = await go();
    assert.strictEqual(result.exitCode, 0);
    const diffs = Object.fromEntries(result.report.arms.map((arm) => [arm.id, arm.installedDiff]));
    assert.deepStrictEqual(diffs, { 'flow-drive-1': [DRIVE], 'code-reviewer-1': [REVIEWER] });
  });
});

test('an agy kernel arm lists the kernel rule of the installed plugin', async () => {
  await withAgyRun(['--mode', 'leave-one-out', '--lines', 'kernel-1', '--tasks', 'K2'], stubAgy, async ({ run: go }) => {
    const result = await go();
    assert.strictEqual(result.exitCode, 0);
    assert.deepStrictEqual(result.report.arms.map((arm) => arm.installedDiff), [[KERNEL]]);
  });
});

test('an arm that agy does not receive is listed and starts no cell while the other arm runs', async () => {
  const argv = ['--mode', 'leave-one-out', '--sections', 'flow-drive-1,react-18-1', '--tasks', 'D1,D2'];
  await withAgyRun(argv, stubAgy, async ({ run: go, cells }) => {
    const result = await go();
    assert.strictEqual(result.exitCode, 0);
    assert.deepStrictEqual(result.report.arms.map((arm) => arm.id), ['flow-drive-1']);
    assert.deepStrictEqual(result.report.notDelivered, [{ id: 'react-18-1', file: UNSHIPPED, section: 'Gate' }]);
    assert.deepStrictEqual(cells.map((cell) => `${cell.arm}:${cell.task}`), ['baseline:D1', 'flow-drive-1:D1']);
  });
});

test('an agy run with no delivered arm or with a failed install starts no cell', async () => {
  const compare = ['--mode', 'compare', '--arm-compare', 'HEAD', '--tasks', 'D1'];
  await withAgyRun(compare, stubAgy, async ({ run: go, cells }) => {
    await assert.rejects(go(), /no selected arm is delivered on agy/);
    assert.strictEqual(cells.length, 0);
  });
  await withAgyRun(compare, (dir) => stubAgy(dir, 'fail'), async ({ run: go, cells }) => {
    await assert.rejects(go(), /arm baseline cannot be built[\s\S]*stub install refused/);
    assert.strictEqual(cells.length, 0);
  });
});

run('reachability-hosts');
