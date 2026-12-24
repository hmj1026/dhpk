'use strict';

// dhpk-setup installs the Codex subagents. Every case runs in a temporary home;
// the real ~/.codex is never read or written.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const SKILL = path.join(ROOT, 'skills', 'dhpk-setup');
const SCRIPT = path.join(SKILL, 'scripts', 'codex-agents.js');
const PAYLOAD = path.join(SKILL, 'data', 'codex-agents.json');
const RECEIPT = '.dhpk-agents.json';

function sandbox(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-setup-')));
  const env = { base, home: path.join(base, 'home'), codex: path.join(base, 'home', '.codex') };
  env.project = path.join(base, 'project dir');
  fs.mkdirSync(env.home);
  fs.mkdirSync(env.project);
  try {
    return t(env);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function cli(env, args, { script = SCRIPT, codexHome, preload } = {}) {
  const childEnv = { PATH: process.env.PATH, HOME: env.home };
  if (codexHome !== undefined) childEnv.CODEX_HOME = codexHome;
  const nodeArgs = preload ? ['--require', preload, script, ...args] : [script, ...args];
  const result = spawnSync(process.execPath, nodeArgs, { cwd: env.base, env: childEnv, encoding: 'utf8', timeout: 20000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function cliJson(env, args, options) {
  const result = cli(env, [...args, '--json'], options);
  try {
    return { ...result, report: JSON.parse(result.stdout) };
  } catch (error) {
    throw new Error(`no JSON report (exit ${result.status}): ${result.stdout}${result.stderr}`);
  }
}

function tree(dir) {
  const found = {};
  const walk = (current, relative) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) walk(absolute, name);
      else found[name] = entry.isSymbolicLink() ? 'link' : fs.readFileSync(absolute, 'utf8');
    }
  };
  walk(dir, '');
  return found;
}

function payload(file = PAYLOAD) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function readReceipt(codex) {
  return JSON.parse(fs.readFileSync(path.join(codex, RECEIPT), 'utf8'));
}

// A copy of the skill alone, with an edited payload, stands for a plugin update.
function skillCopy(env, mutate) {
  const copy = path.join(env.base, 'elsewhere', 'dhpk-setup');
  fs.rmSync(copy, { recursive: true, force: true });
  fs.cpSync(SKILL, copy, { recursive: true });
  const file = path.join(copy, 'data', 'codex-agents.json');
  if (mutate) {
    const document = payload(file);
    mutate(document);
    fs.writeFileSync(file, JSON.stringify(document));
  }
  return path.join(copy, 'scripts', 'codex-agents.js');
}

function assertRefused(result, reason) {
  assert.strictEqual(result.status, 2, result.stdout + result.stderr);
  assert.strictEqual(result.report.reason, reason);
  assert.ok(result.report.next, `${reason} must name a next step`);
}

test('payload holds every Codex agent and every dhpk supporting asset', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const agents = fs.readdirSync(path.join(ROOT, 'codex', 'agents')).filter((name) => name.endsWith('.toml'));
  const expected = {};
  for (const name of agents) expected[`agents/${name}`] = fs.readFileSync(path.join(ROOT, 'codex', 'agents', name), 'utf8');
  for (const asset of inventory.supporting_assets) {
    if (asset.destination.startsWith('dhpk/')) expected[asset.destination] = fs.readFileSync(path.join(ROOT, asset.source), 'utf8');
  }
  assert.strictEqual(agents.length, 20);
  assert.deepStrictEqual(payload().files, expected);
  assert.strictEqual(payload().version, require('../package.json').version);
});

test('plan is the default, writes nothing, and install without --yes does the same', () => sandbox((env) => {
  for (const args of [[], ['plan'], ['install'], ['uninstall']]) {
    const result = cliJson(env, args);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.ok(!fs.existsSync(env.codex), `${args.join(' ')} must not write`);
  }
  assert.strictEqual(cliJson(env, ['plan']).report.create.length, Object.keys(payload().files).length);
  assert.match(cli(env, ['plan']).stdout, /agents\/worker\.toml/);
}));

test('user scope installs, repeats without changes, reports status, and uninstalls', () => sandbox((env) => {
  const config = path.join(env.codex, 'config.toml');
  write(config, 'model = "user"\n');
  assert.strictEqual(cliJson(env, ['install', '--yes']).status, 0);
  const installed = tree(env.codex);
  const receipt = readReceipt(env.codex);
  assert.strictEqual(receipt.scope, 'user');
  assert.strictEqual(receipt.version, payload().version);
  assert.deepStrictEqual(Object.keys(receipt.files).sort(), Object.keys(payload().files).sort());
  for (const [name, digest] of Object.entries(receipt.files)) assert.strictEqual(sha256(installed[name]), digest, name);

  const again = cliJson(env, ['install', '--yes']);
  assert.strictEqual(again.status, 0);
  assert.deepStrictEqual([again.report.create, again.report.update, again.report.remove], [[], [], []]);
  assert.deepStrictEqual(tree(env.codex), installed);
  assert.strictEqual(cliJson(env, ['status']).report.state, 'CURRENT');

  const removed = cliJson(env, ['uninstall', '--yes']);
  assert.strictEqual(removed.status, 0, removed.stdout);
  assert.deepStrictEqual(tree(env.codex), { 'config.toml': 'model = "user"\n' });
  assert.ok(!fs.existsSync(path.join(env.codex, 'dhpk')));
}));

test('user scope rewrites every relative reference to an existing absolute path', () => sandbox((env) => {
  assert.strictEqual(cli(env, ['install', '--yes']).status, 0);
  const absolute = `${env.codex}/dhpk/`;
  let replaced = 0;
  for (const [name, text] of Object.entries(tree(env.codex))) {
    if (name === RECEIPT) continue;
    assert.ok(!/(?<![\w~/.-])\.codex\/dhpk\//.test(text), `${name} keeps a relative reference`);
    for (const piece of text.split(absolute).slice(1)) {
      const reference = /^[\w./<>-]*/.exec(piece)[0].replace(/\.$/, '');
      const concrete = reference.includes('<') ? path.dirname(reference.slice(0, reference.indexOf('<') + 1)) : reference;
      assert.ok(fs.existsSync(path.join(env.codex, 'dhpk', concrete)), `${name} names missing ${reference}`);
      replaced += 1;
    }
  }
  assert.ok(replaced > 20, `only ${replaced} references were rewritten`);
}));

test('CODEX_HOME may be a link chosen by the user', () => sandbox((env) => {
  const real = path.join(env.base, 'real-codex');
  const linked = path.join(env.base, 'linked-codex');
  fs.mkdirSync(real);
  fs.symlinkSync(real, linked);
  assert.strictEqual(cli(env, ['install', '--yes'], { codexHome: linked }).status, 0);
  assert.ok(fs.readFileSync(path.join(real, 'agents', 'architect.toml'), 'utf8').includes(`${linked}/dhpk/`));
}));

test('CODEX_HOME that would need TOML escaping is refused before any write', () => sandbox((env) => {
  const odd = path.join(env.base, 'co"dex');
  assertRefused(cliJson(env, ['install', '--yes'], { codexHome: odd }), 'CODEX_HOME_UNSUPPORTED');
  assert.ok(!fs.existsSync(odd));
}));

test('project scope installs below the project and keeps the references', () => sandbox((env) => {
  const args = ['install', '--yes', '--scope', 'project', '--project-root', env.project];
  assert.strictEqual(cliJson(env, args).status, 0);
  const installed = tree(path.join(env.project, '.codex'));
  delete installed[RECEIPT];
  assert.deepStrictEqual(installed, payload().files);
  assert.ok(!fs.existsSync(env.codex));
  assert.strictEqual(readReceipt(path.join(env.project, '.codex')).scope, 'project');
  const removed = cliJson(env, ['uninstall', '--yes', '--scope=project', `--project-root=${env.project}`]);
  assert.strictEqual(removed.status, 0);
  assert.deepStrictEqual(tree(path.join(env.project, '.codex')), {});
}));

test('a copy of the skill directory alone installs the same files', () => sandbox((env) => {
  assert.strictEqual(cli(env, ['install', '--yes']).status, 0);
  const original = tree(env.codex);
  fs.rmSync(env.codex, { recursive: true });
  assert.strictEqual(cli(env, ['install', '--yes'], { script: skillCopy(env) }).status, 0);
  assert.deepStrictEqual(tree(env.codex), original);
}));

test('an update changes owned files and removes the ones the new version dropped', () => sandbox((env) => {
  assert.strictEqual(cli(env, ['install', '--yes']).status, 0);
  const script = skillCopy(env, (document) => {
    document.version = '999.0.0';
    document.files['agents/worker.toml'] += '# changed\n';
    delete document.files['agents/monitor.toml'];
  });
  assert.strictEqual(cliJson(env, ['status'], { script }).report.state, 'OUTDATED');
  const result = cliJson(env, ['install', '--yes'], { script });
  assert.strictEqual(result.status, 0, result.stdout);
  assert.deepStrictEqual(result.report.update, ['agents/worker.toml']);
  assert.deepStrictEqual(result.report.remove, ['agents/monitor.toml']);
  assert.ok(!fs.existsSync(path.join(env.codex, 'agents', 'monitor.toml')));
  assert.match(fs.readFileSync(path.join(env.codex, 'agents', 'worker.toml'), 'utf8'), /# changed/);
  assert.strictEqual(readReceipt(env.codex).version, '999.0.0');
  assert.ok(!('agents/monitor.toml' in readReceipt(env.codex).files));
}));

test('an edited file and an unowned file are kept, named, and end with exit status 2', () => sandbox((env) => {
  const unowned = path.join(env.codex, 'agents', 'planner.toml');
  write(unowned, 'mine\n');
  const first = cliJson(env, ['install', '--yes']);
  assertRefused(first, 'UNOWNED_COLLISION');
  assert.deepStrictEqual(first.report.kept.map((item) => item.path), ['agents/planner.toml']);
  assert.match(first.report.next, /agents\/planner\.toml/);
  assert.strictEqual(fs.readFileSync(unowned, 'utf8'), 'mine\n');
  assert.ok(fs.existsSync(path.join(env.codex, 'agents', 'worker.toml')), 'other files are installed');

  const edited = path.join(env.codex, 'agents', 'worker.toml');
  fs.appendFileSync(edited, 'my edit\n');
  const uninstall = cliJson(env, ['uninstall', '--yes']);
  assertRefused(uninstall, 'UNOWNED_COLLISION');
  assert.deepStrictEqual(uninstall.report.kept.map((item) => item.path), ['agents/worker.toml']);
  assert.match(fs.readFileSync(edited, 'utf8'), /my edit/);
  assert.strictEqual(fs.readFileSync(unowned, 'utf8'), 'mine\n');
  assert.deepStrictEqual(Object.keys(readReceipt(env.codex).files), ['agents/worker.toml']);
  assert.match(cli(env, ['install', '--yes']).stdout, /agents\/worker\.toml/);
}));

test('an edited file that the new version dropped is kept', () => sandbox((env) => {
  assert.strictEqual(cli(env, ['install', '--yes']).status, 0);
  const edited = path.join(env.codex, 'agents', 'monitor.toml');
  fs.appendFileSync(edited, 'my edit\n');
  const script = skillCopy(env, (document) => { delete document.files['agents/monitor.toml']; });
  assertRefused(cliJson(env, ['install', '--yes'], { script }), 'UNOWNED_COLLISION');
  assert.match(fs.readFileSync(edited, 'utf8'), /my edit/);
}));

test('a regular file where a directory is needed is kept and reported', () => sandbox((env) => {
  write(path.join(env.codex, 'dhpk'), 'not a directory\n');
  const result = cliJson(env, ['install', '--yes']);
  assertRefused(result, 'UNOWNED_COLLISION');
  assert.match(result.report.next, /\bdhpk\b/);
  assert.strictEqual(fs.readFileSync(path.join(env.codex, 'dhpk'), 'utf8'), 'not a directory\n');
}));

test('absent: without a receipt status is ABSENT and uninstall changes nothing', () => sandbox((env) => {
  const status = cliJson(env, ['status']);
  assert.strictEqual(status.status, 0);
  assert.strictEqual(status.report.state, 'ABSENT');
  const uninstall = cliJson(env, ['uninstall', '--yes']);
  assert.strictEqual(uninstall.status, 0);
  assert.strictEqual(uninstall.report.state, 'ABSENT');
  assert.ok(!fs.existsSync(env.codex));
}));

test('absent: a missing payload file is BLOCKED_RESOURCE_MISSING', () => sandbox((env) => {
  const script = skillCopy(env);
  fs.rmSync(path.join(path.dirname(script), '..', 'data', 'codex-agents.json'));
  for (const args of [['plan'], ['install', '--yes'], ['status']]) {
    assertRefused(cliJson(env, args, { script }), 'BLOCKED_RESOURCE_MISSING');
  }
  assert.ok(!fs.existsSync(env.codex));
}));

test('invalid: a bad receipt is RECEIPT_INVALID before any write', () => sandbox((env) => {
  const digest = 'a'.repeat(64);
  const receipt = (files) => JSON.stringify({ schema: 'dhpk.codex-agents-receipt.v1', version: '1', scope: 'user', files });
  const bad = [
    'not json',
    JSON.stringify({ schema: 'other', version: '1', scope: 'user', files: {} }),
    receipt({ '../outside': digest }),
    receipt({ '/etc/hosts': digest }),
    receipt({ 'agents/../../x.toml': digest }),
    receipt({ 'config.toml': digest }),
    receipt({ 'agents/worker.toml': 'short' }),
  ];
  for (const text of bad) {
    write(path.join(env.codex, RECEIPT), text);
    for (const args of [['install', '--yes'], ['uninstall', '--yes'], ['status']]) {
      assertRefused(cliJson(env, args), 'RECEIPT_INVALID');
    }
    assert.deepStrictEqual(tree(env.codex), { [RECEIPT]: text });
  }
}));

test('invalid: wrong usage ends with exit status 64', () => sandbox((env) => {
  const bad = [
    ['--nope'], ['remove'], ['plan', 'install'], ['--scope', 'machine'], ['--scope'],
    ['--scope', 'project'], ['--project-root', env.project], ['status', '--yes'],
    ['--scope', 'project', '--project-root', '--yes'],
  ];
  for (const args of bad) {
    const result = cli(env, args);
    assert.strictEqual(result.status, 64, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  }
  assert.strictEqual(cli(env, ['--help']).status, 0);
  assert.ok(!fs.existsSync(env.codex));
}));

test('unavailable: a user directory that cannot be written names the project-scope command', () => sandbox((env) => {
  if (process.getuid && process.getuid() === 0) return;
  fs.mkdirSync(env.codex);
  fs.chmodSync(env.codex, 0o555);
  try {
    const result = cliJson(env, ['install', '--yes']);
    assertRefused(result, 'TARGET_NOT_WRITABLE');
    assert.match(result.report.next, /--scope project --project-root/);
    assert.deepStrictEqual(tree(env.codex), {});
    assert.ok(!fs.existsSync(path.join(env.project, '.codex')), 'the scope never changes by itself');
  } finally {
    fs.chmodSync(env.codex, 0o755);
  }
}));

test('unavailable: a write that fails or dies midway is completed by the next run', () => sandbox((env) => {
  const preload = path.join(env.base, 'fail.js');
  const inject = (failure) => fs.writeFileSync(preload, [
    "const fs = require('node:fs'); const rename = fs.renameSync; let files = 0;",
    'fs.renameSync = (from, to) => {',
    "  if (to.endsWith('.dhpk-agents.json')) return rename(from, to);",
    `  files += 1; if (files === 4) { ${failure} }`,
    '  return rename(from, to);',
    '};',
  ].join('\n'));
  const failures = [
    "throw Object.assign(new Error('injected'), { code: 'EIO' });",
    'rename(from, to); process.exit(9);',
  ];
  for (const failure of failures) {
    inject('');
    assert.strictEqual(cli(env, ['install', '--yes'], { preload }).status, 0);
    const complete = tree(env.codex);
    const script = skillCopy(env, (document) => {
      for (const name of Object.keys(document.files)) document.files[name] += '\n';
    });
    inject(failure);
    assert.notStrictEqual(cli(env, ['install', '--yes'], { script, preload }).status, 0);
    const listed = readReceipt(env.codex);
    for (const [name, text] of Object.entries(tree(env.codex))) {
      if (name === RECEIPT) continue;
      assert.ok([listed.files[name], (listed.pending || {})[name]].includes(sha256(text)), `${name} is not listed`);
    }
    assert.strictEqual(cli(env, ['install', '--yes'], { script }).status, 0);
    assert.strictEqual(cli(env, ['uninstall', '--yes'], { script }).status, 0);
    assert.deepStrictEqual(tree(env.codex), {}, `after ${failure}`);
    assert.ok(Object.keys(complete).length > 1);
  }
  inject("throw Object.assign(new Error('injected'), { code: 'EIO' });");
  assertRefused(cliJson(env, ['install', '--yes'], { preload }), 'WRITE_FAILED');
  assert.strictEqual(cli(env, ['uninstall', '--yes']).status, 0);
  assert.deepStrictEqual(tree(env.codex), {});
}));

test('unavailable: two interrupted installs of two versions leave the written file owned', () => sandbox((env) => {
  const preload = path.join(env.base, 'die.js');
  const dieAt = (condition, beforeExit) => fs.writeFileSync(preload, [
    "const fs = require('node:fs'); const rename = fs.renameSync;",
    'fs.renameSync = (from, to) => {',
    `  if (to.endsWith('.dhpk-agents.json') || !(${condition})) return rename(from, to);`,
    `  ${beforeExit} process.exit(9);`,
    '};',
  ].join('\n'));
  // The first run stops after its first file; the second before it replaces that file.
  dieAt('true', 'rename(from, to);');
  assert.strictEqual(cli(env, ['install', '--yes'], { preload }).status, 9);
  const script = skillCopy(env, (document) => {
    document.version = `${document.version}-next`;
    for (const name of Object.keys(document.files)) document.files[name] += '\n';
  });
  dieAt('fs.existsSync(to)', '');
  assert.strictEqual(cli(env, ['install', '--yes'], { script, preload }).status, 9);
  const result = cliJson(env, ['install', '--yes'], { script });
  assert.strictEqual(result.status, 0, result.stdout);
  assert.deepStrictEqual(result.report.kept, []);
}));

test('untrusted: unsafe names in the payload are refused', () =>sandbox((env) => {
  for (const name of ['../escape.toml', '/tmp/escape.toml', 'agents/../../escape.toml', 'config.toml']) {
    const script = skillCopy(env, (document) => { document.files[name] = 'x\n'; });
    assertRefused(cliJson(env, ['install', '--yes'], { script }), 'PAYLOAD_INVALID');
  }
  assert.ok(!fs.existsSync(env.codex));
}));

test('untrusted: a link at a target or below the Codex directory is TARGET_IS_LINK', () => sandbox((env) => {
  const outside = path.join(env.base, 'outside');
  write(path.join(outside, 'keep'), 'keep\n');
  const links = ['agents', 'dhpk', 'dhpk/contracts', 'agents/worker.toml', RECEIPT];
  for (const name of links) {
    fs.rmSync(env.codex, { recursive: true, force: true });
    const link = path.join(env.codex, name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(name.includes('.') ? path.join(outside, 'keep') : outside, link);
    for (const args of [['install', '--yes'], ['uninstall', '--yes'], ['status']]) {
      if (args[0] !== 'install' && name !== RECEIPT) continue;
      assertRefused(cliJson(env, args), 'TARGET_IS_LINK');
    }
    assert.deepStrictEqual(Object.keys(tree(env.codex)), [name]);
  }
  assert.deepStrictEqual(tree(outside), { keep: 'keep\n' });
}));

test('untrusted: a project .codex that is a link is refused', () => sandbox((env) => {
  const outside = path.join(env.base, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(env.project, '.codex'));
  assertRefused(cliJson(env, ['install', '--yes', '--scope', 'project', '--project-root', env.project]), 'TARGET_IS_LINK');
  assert.deepStrictEqual(tree(outside), {});
}));

test('untrusted: a project that codex-sync manages is CODEX_SYNC_ACTIVE', () => sandbox((env) => {
  write(path.join(env.project, '.codex', '.dhpk-installed.json'), '{}');
  for (const action of ['plan', 'install', 'status', 'uninstall']) {
    const yes = action === 'install' || action === 'uninstall' ? ['--yes'] : [];
    const result = cliJson(env, [action, ...yes, '--scope', 'project', '--project-root', env.project]);
    assertRefused(result, 'CODEX_SYNC_ACTIVE');
    assert.match(result.report.next, /cannot uninstall codex-sync: use dhpk \d+\.\d+\.\d+, the last release that can/);
    assert.doesNotMatch(result.report.next, /dhpk-install/);
  }
  assert.deepStrictEqual(Object.keys(tree(path.join(env.project, '.codex'))), ['.dhpk-installed.json']);
}));

test('a project root that does not exist is refused and not created', () => sandbox((env) => {
  const missing = path.join(env.base, 'missing');
  assertRefused(cliJson(env, ['install', '--yes', '--scope', 'project', '--project-root', missing]), 'PROJECT_ROOT_MISSING');
  assert.ok(!fs.existsSync(missing));
}));

test('the payload check fails on a stale payload and the generator repairs it', () => sandbox((env) => {
  const root = path.join(env.base, 'repo');
  const inventory = { supporting_assets: [{ source: 'a.md', destination: 'dhpk/a.md' }, { source: 'c.toml', destination: 'config.toml.example' }] };
  write(path.join(root, 'manifests', 'distribution-inventory.json'), JSON.stringify(inventory));
  write(path.join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  write(path.join(root, 'codex', 'agents', 'one.toml'), 'name = "one"\n');
  write(path.join(root, 'a.md'), 'a\n');
  const generator = path.join(ROOT, 'scripts', 'ci', 'gen-codex-agents-payload.js');
  const runGenerator = (mode) => spawnSync(process.execPath, [generator, mode, '--root', root], { encoding: 'utf8' }).status;
  const output = path.join(root, 'skills', 'dhpk-setup', 'data', 'codex-agents.json');
  assert.strictEqual(runGenerator('--check'), 1);
  assert.strictEqual(runGenerator('--write'), 0);
  assert.strictEqual(runGenerator('--check'), 0);
  assert.deepStrictEqual(payload(output).files, { 'agents/one.toml': 'name = "one"\n', 'dhpk/a.md': 'a\n' });
  write(path.join(root, 'a.md'), 'changed\n');
  assert.strictEqual(runGenerator('--check'), 1);
  assert.strictEqual(runGenerator('--write'), 0);
  assert.strictEqual(runGenerator('--check'), 0);
  write(path.join(root, 'codex', 'agents', 'one.toml'), "name = 'literal'\n");
  assert.notStrictEqual(runGenerator('--write'), 0);
  const { GENERATORS } = require('../scripts/ci/gen-fixpoint');
  assert.ok(GENERATORS.some((entry) => entry.args[0] === 'scripts/ci/gen-codex-agents-payload.js'));
  assert.match(require('../package.json').scripts['check:generated'], /check:codex-agents-payload/);
}));

run('dhpk-setup-codex-agents');
