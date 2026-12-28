'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');
const { exportPortableCore } = require('../scripts/lib/portable-core-export');
const { defaultSteps } = require('../scripts/release/package-gate');

// --- marketplace version state ---

// Installed and available dhpk version as host-registry-state.js reads them from the local
// plugin state of Claude Code.

const ROOT = path.join(__dirname, '..');
const REGISTRY = path.join(ROOT, 'scripts', 'lib', 'host-registry-state.js');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function withDir(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-version-state-')));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes a plugins directory with these install records and one marketplace. */
function writePlugins(dir, { records = [{ scope: 'user', version: '0.28.17' }], available = '0.29.0', extra = [], source = './' } = {}) {
  const location = path.join(dir, 'marketplaces', 'dhpk');
  writeJson(path.join(dir, 'installed_plugins.json'), { version: 2, plugins: { 'dhpk@dhpk': records } });
  writeJson(path.join(dir, 'known_marketplaces.json'), { dhpk: { source: { source: 'github' }, installLocation: location } });
  writeJson(path.join(location, '.claude-plugin', 'marketplace.json'), { plugins: [...extra, { name: 'dhpk', source }] });
  writeJson(path.join(location, source, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: available });
  return location;
}

function readState(pluginsDir, projectRoot = pluginsDir) {
  const result = spawnSync(process.execPath, [REGISTRY, '--mode', 'session-freshness', '--project-root', projectRoot,
    '--plugins-dir', pluginsDir, '--plugin-key', 'dhpk@dhpk', '--plugin-name', 'dhpk'], { encoding: 'utf8', timeout: ANSWER_LIMIT_MS });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('the gap names the first version part that differs', () => {
  for (const [available, gap] of [['0.28.17', 'none'], ['0.28.18', 'patch'], ['0.29.0', 'minor'], ['1.0.0', 'major'], ['0.28.16', 'ahead']]) {
    withDir((dir) => {
      writePlugins(dir, { available });
      assert.strictEqual(readState(dir), `installed=0.28.17 available=${available} gap=${gap} scope=user`);
    });
  }
});

test('the dhpk entry is selected by name from a multi-plugin marketplace', () => {
  withDir((dir) => {
    const location = writePlugins(dir, { extra: [{ name: 'other', source: './other' }], source: './core' });
    writeJson(path.join(location, 'other', '.claude-plugin', 'plugin.json'), { name: 'other', version: '9.9.9' });
    assert.match(readState(dir), /available=0\.29\.0 /);
  });
});

test('the record of the exact project wins, and one of another project never applies', () => {
  const project = path.join(ROOT, 'tests');
  const user = { scope: 'user', version: '2.0.0' };
  const cases = [
    [[user, { scope: 'project', projectPath: project, version: '3.0.0' }], /installed=3\.0\.0 .*scope=project$/],
    [[{ scope: 'project', projectPath: ROOT, version: '1.0.0' }, { scope: 'local', project_path: project, version: '3.0.0' }], /installed=3\.0\.0 .*scope=local$/],
    [[{ scope: 'project', projectPath: ROOT, version: '1.0.0' }, user], /installed=2\.0\.0 .*scope=user$/],
    [[{ scope: 'project', projectPath: '/another/project', version: '1.0.0' }, user], /installed=2\.0\.0 .*scope=user$/],
    [[{ scope: 'project', projectPath: '/another/project', version: '1.0.0' }], /^$/],
  ];
  for (const [records, expected] of cases) {
    withDir((dir) => {
      writePlugins(dir, { records });
      assert.match(readState(dir, project), expected);
    });
  }
});

test('absent or unparseable plugin state prints nothing and exits 0', () => {
  assert.strictEqual(readState('/nonexistent/dhpk/plugins'), '');
  const damages = [
    (dir) => fs.writeFileSync(path.join(dir, 'installed_plugins.json'), '{'),
    (dir) => writeJson(path.join(dir, 'installed_plugins.json'), { plugins: {} }),
    (dir, location) => fs.writeFileSync(path.join(location, '.claude-plugin', 'marketplace.json'), '{'),
    (dir, location) => fs.rmSync(path.join(location, '.claude-plugin', 'plugin.json')),
  ];
  for (const damage of damages) {
    withDir((dir) => {
      damage(dir, writePlugins(dir));
      assert.strictEqual(readState(dir), '');
    });
  }
});

// --- marketplace version resolver detection ---

// Project-file detection contracts for the laravel and phpunit family
// resolvers, exercised only through each family's public CLI
// (scripts/resolve-version.js --json) inside a fresh temporary project.
//
// Expected selectors and references are written out literally. Version
// strings deliberately carry real patch and suffix digits (v11.0.7,
// ^10.5.7, Mix ^5.0.9): an earlier scanner read those digits as extra majors
// and either asked on ordinary locks or loaded a nearby wrong reference.

const SKILLS_ROOT = path.join(__dirname, '..', 'skills');

function resolveInProject(family, files) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), `dhpk-resolver-detection-${family}-`));
  try {
    for (const [name, contents] of Object.entries(files)) {
      const text = typeof contents === 'string' ? contents : JSON.stringify(contents);
      fs.writeFileSync(path.join(project, name), text);
    }
    const script = path.join(SKILLS_ROOT, family, 'scripts', 'resolve-version.js');
    const result = spawnSync(process.execPath, [script, '--json'], { cwd: project, encoding: 'utf8' });
    let report;
    try {
      report = JSON.parse(result.stdout);
    } catch (error) {
      throw new Error(`${family} resolver did not print JSON (exit ${result.status}): ${result.stdout}${result.stderr}`);
    }
    return { status: result.status, report };
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

function assertResolved(outcome, family, selector, source, reference) {
  const { status, report } = outcome;
  const summary = JSON.stringify({ status: report.status, selector: report.selector, source: report.source });
  assert.strictEqual(status, 0, `expected exit 0, got ${status}: ${summary}`);
  assert.strictEqual(report.status, 'resolved', summary);
  assert.strictEqual(report.family, family);
  assert.strictEqual(report.selector, selector, summary);
  assert.strictEqual(report.source, source, summary);
  assert.strictEqual(report.reference, reference);
  assert.deepStrictEqual(report.loadedReferences, [reference]);
  assert.strictEqual(report.guidance, fs.readFileSync(path.join(SKILLS_ROOT, family, reference), 'utf8'));
}

function assertAsk(outcome) {
  const { status, report } = outcome;
  const summary = JSON.stringify({ status: report.status, selector: report.selector, source: report.source });
  assert.strictEqual(status, 2, `expected exit 2, got ${status}: ${summary}`);
  assert.strictEqual(report.status, 'ask', summary);
  assert.strictEqual(report.selector, null);
  assert.strictEqual(report.reference, null);
  assert.deepStrictEqual(report.loadedReferences, []);
  assert.ok(!report.guidance, 'an ask must not load guidance');
  assert.ok(typeof report.question === 'string' && report.question.length > 0, 'an ask must carry a question');
}

const laravelLock = (version) => ({ packages: [{ name: 'laravel/framework', version }], 'packages-dev': [] });
const laravelJson = (constraint) => ({ require: { 'laravel/framework': constraint } });
const phpunitLock = (version, section = 'packages') => ({ [section]: [{ name: 'phpunit/phpunit', version }] });
const phpunitJson = (constraint, section = 'require') => ({ [section]: { 'phpunit/phpunit': constraint } });

// --- laravel --------------------------------------------------------------

test('laravel: a locked v11.0.7 framework wins over a composer.json ^10.0 constraint', () => {
  const outcome = resolveInProject('laravel', {
    'composer.lock': laravelLock('v11.0.7'),
    'composer.json': laravelJson('^10.0'),
  });
  assertResolved(outcome, 'laravel', '11', 'composer.lock', 'references/11.md');
});

test('laravel: a locked v10.48.7 framework resolves 10 from the lock', () => {
  const outcome = resolveInProject('laravel', { 'composer.lock': laravelLock('v10.48.7') });
  assertResolved(outcome, 'laravel', '10', 'composer.lock', 'references/10.md');
});

test('laravel: an unsupported locked v5.8.9 framework asks and does not fall back to composer.json', () => {
  const outcome = resolveInProject('laravel', {
    'composer.lock': laravelLock('v5.8.9'),
    'composer.json': laravelJson('^10.0'),
  });
  assertAsk(outcome);
});

test('laravel: a malformed composer.lock falls back to a valid composer.json constraint', () => {
  const outcome = resolveInProject('laravel', {
    'composer.lock': '{ "packages": [ malformed',
    'composer.json': laravelJson('^10.0'),
  });
  assertResolved(outcome, 'laravel', '10', 'composer.json', 'references/10.md');
});

test('laravel: a union of a supported and an unsupported major (^9.0 || ^12.0) asks', () => {
  assertAsk(resolveInProject('laravel', { 'composer.json': laravelJson('^9.0 || ^12.0') }));
});

test('laravel: a constraint with unconsumed text around the version (banana11.0) asks', () => {
  assertAsk(resolveInProject('laravel', { 'composer.json': laravelJson('banana11.0') }));
});

test('laravel: package.json laravel-mix ^5.0.9 selects the Mix 5 reference', () => {
  const outcome = resolveInProject('laravel', {
    'package.json': { devDependencies: { 'laravel-mix': '^5.0.9' } },
  });
  assertResolved(outcome, 'laravel', 'mix', 'package.json', 'references/mix.md');
});

test('laravel: package.json laravel-mix ^6.0.49 asks instead of loading a framework or Mix 5 reference', () => {
  assertAsk(resolveInProject('laravel', {
    'package.json': { devDependencies: { 'laravel-mix': '^6.0.49' } },
  }));
});

for (const constraint of ['^5.4.9', '^5.4.7', '^5.4', '~5.4']) {
  test(`laravel: ${constraint} spans unsupported 5.x minor versions and asks`, () => {
    assertAsk(resolveInProject('laravel', { 'composer.json': laravelJson(constraint) }));
  });
}

for (const constraint of ['~5.4.9', '5.4.9']) {
  test(`laravel: ${constraint} stays within the 5.4 reference`, () => {
    assertResolved(resolveInProject('laravel', { 'composer.json': laravelJson(constraint) }),
      'laravel', '5.4', 'composer.json', 'references/5-4.md');
  });
}

// --- phpunit --------------------------------------------------------------

test('phpunit: require-dev ^10.5.7 resolves 10 from composer.json', () => {
  const outcome = resolveInProject('phpunit', { 'composer.json': phpunitJson('^10.5.7', 'require-dev') });
  assertResolved(outcome, 'phpunit', '10', 'composer.json', 'references/10.md');
});

test('phpunit: the bounded interval >=9.6 <10.0 resolves 9', () => {
  const outcome = resolveInProject('phpunit', { 'composer.json': phpunitJson('>=9.6 <10.0') });
  assertResolved(outcome, 'phpunit', '9', 'composer.json', 'references/9.md');
});

for (const constraint of ['>=9.6 <=10.0', '>=9.6 <10.1']) {
  test(`phpunit: the interval ${constraint} crosses the family boundary and asks`, () => {
    assertAsk(resolveInProject('phpunit', { 'composer.json': phpunitJson(constraint) }));
  });
}

for (const constraint of ['<=10.0', '<10.1', '>=9.6']) {
  test(`phpunit: the open-ended or upper-only constraint ${constraint} asks`, () => {
    assertAsk(resolveInProject('phpunit', { 'composer.json': phpunitJson(constraint) }));
  });
}

for (const constraint of ['latest', 'banana10.0']) {
  test(`phpunit: the unparseable constraint ${constraint} asks`, () => {
    assertAsk(resolveInProject('phpunit', { 'composer.json': phpunitJson(constraint) }));
  });
}

test('phpunit: a union of a supported and an unsupported major (^10.0 || ^8.5) asks', () => {
  assertAsk(resolveInProject('phpunit', { 'composer.json': phpunitJson('^10.0 || ^8.5') }));
});

test('phpunit: a locked 11.0.1 wins over a composer.json ^10.0 constraint', () => {
  const outcome = resolveInProject('phpunit', {
    'composer.lock': phpunitLock('11.0.1'),
    'composer.json': phpunitJson('^10.0'),
  });
  assertResolved(outcome, 'phpunit', '11', 'composer.lock', 'references/11.md');
});

test('phpunit: a malformed composer.lock falls back to a valid composer.json constraint', () => {
  const outcome = resolveInProject('phpunit', {
    'composer.lock': '{ "packages": [ malformed',
    'composer.json': phpunitJson('^9.6'),
  });
  assertResolved(outcome, 'phpunit', '9', 'composer.json', 'references/9.md');
});

test('phpunit: an unsupported locked 8.5.36 asks and does not fall back to composer.json', () => {
  const outcome = resolveInProject('phpunit', {
    'composer.lock': phpunitLock('8.5.36'),
    'composer.json': phpunitJson('^10.0'),
  });
  assertAsk(outcome);
});

test('phpunit: a packages-dev lock entry 9.6.19 resolves 9 from the lock', () => {
  const outcome = resolveInProject('phpunit', { 'composer.lock': phpunitLock('9.6.19', 'packages-dev') });
  assertResolved(outcome, 'phpunit', '9', 'composer.lock', 'references/9.md');
});

// --- version diff ---

// Coverage for scripts/version-diff.sh — read-only, advisory-only helper that
// diffs the running plugin version against .claude/dhpk-versions.json,
// surfacing config schema drift and CHANGELOG excerpts. Advisory (exit 0)
// except when no owning package manifest is reachable (non-zero).

const SCRIPT = path.join(ROOT, 'scripts', 'version-diff.sh');

function mkFixture() {
  const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'version-diff plugin '));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'version-diff-project-'));
  fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
  // The script owns its package (ADR 0038): run a copy placed inside the fixture.
  fs.mkdirSync(path.join(pluginRoot, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(pluginRoot, 'scripts', 'version-diff.sh'));
  fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
  return { pluginRoot, projectRoot };
}

function writePluginJson(pluginRoot, version, userConfig) {
  fs.writeFileSync(
    path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ version, userConfig: userConfig || {} }, null, 2)
  );
}

function writePins(projectRoot, pins) {
  fs.writeFileSync(path.join(projectRoot, '.claude', 'dhpk-versions.json'), JSON.stringify(pins, null, 2));
}

function runScript(pluginRoot, projectRoot, args, envRoot) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: projectRoot };
  if (envRoot !== undefined) env.CLAUDE_PLUGIN_ROOT = envRoot;
  else delete env.CLAUDE_PLUGIN_ROOT;
  return spawnSync('bash', [path.join(pluginRoot, 'scripts', 'version-diff.sh'), ...(args || [])], {
    cwd: projectRoot,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
}

function cleanup(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
});

test('missing plugin.json exits non-zero naming only the searched path', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'version-diff-sandbox-'));
  const pluginRoot = path.join(sandbox, 'outer', 'pkg');
  const projectRoot = path.join(sandbox, 'project');
  try {
    fs.mkdirSync(path.join(pluginRoot, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(pluginRoot, 'scripts', 'version-diff.sh'));
    writePins(projectRoot, { verified: [] });
    const res = runScript(pluginRoot, projectRoot);
    assert.notStrictEqual(res.status, 0, res.stderr);
    assert.ok(res.stderr.includes('plugin.json not found'), res.stderr);
    assert.ok(res.stderr.includes(path.join(fs.realpathSync(pluginRoot), '.claude-plugin', 'plugin.json')), res.stderr);
    assert.ok(!res.stderr.includes(path.join(fs.realpathSync(sandbox), 'outer', '.claude-plugin')), res.stderr);
  } finally {
    cleanup(sandbox);
  }
});

test('a manifest two levels above a non-extension scripts dir is not adopted', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'version-diff-sandbox-'));
  const vendor = path.join(sandbox, 'outer', 'vendor');
  const script = path.join(vendor, 'pkg', 'scripts', 'version-diff.sh');
  const projectRoot = path.join(sandbox, 'project');
  try {
    fs.mkdirSync(path.join(vendor, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
    fs.copyFileSync(SCRIPT, script);
    writePluginJson(vendor, '777.0.0');
    writePins(projectRoot, { verified: [{ range: '0.1.x' }] });
    const res = runPath(script, projectRoot);
    assert.notStrictEqual(res.status, 0, res.stderr);
    assert.ok(!res.stdout.includes('777.0.0'), res.stdout);
    assert.ok(res.stderr.includes('plugin.json not found'), res.stderr);
  } finally {
    cleanup(sandbox);
  }
});

test('no pin file: exits 0 with "nothing to diff against"', () => {
  const { pluginRoot, projectRoot } = mkFixture();
  try {
    writePluginJson(pluginRoot, '0.30.0');
    const res = runScript(pluginRoot, projectRoot);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stderr.includes('nothing to diff against'), res.stderr);
  } finally {
    cleanup(pluginRoot, projectRoot);
  }
});

test('running version already verified: prints OK and stops', () => {
  const { pluginRoot, projectRoot } = mkFixture();
  try {
    writePluginJson(pluginRoot, '0.30.5');
    writePins(projectRoot, { verified: [{ range: '0.30.x', note: 'checked' }] });
    const res = runScript(pluginRoot, projectRoot);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('OK'), res.stdout);
    assert.ok(res.stdout.includes('already covered'), res.stdout);
  } finally {
    cleanup(pluginRoot, projectRoot);
  }
});

test('running version marked incompatible: prints warning and stops', () => {
  const { pluginRoot, projectRoot } = mkFixture();
  try {
    writePluginJson(pluginRoot, '0.29.1');
    writePins(projectRoot, { verified: [], incompatible: [{ range: '0.29.x', note: 'broken hook' }] });
    const res = runScript(pluginRoot, projectRoot);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('INCOMPATIBLE'), res.stdout);
  } finally {
    cleanup(pluginRoot, projectRoot);
  }
});

test('unverified version: reports config schema diff, changelog excerpt, and draft snippet', () => {
  const { pluginRoot, projectRoot } = mkFixture();
  try {
    writePluginJson(pluginRoot, '0.31.0', {
      known_key: { description: 'still valid' },
      brand_new_key: { description: 'added in 0.31' },
    });
    fs.writeFileSync(
      path.join(pluginRoot, 'CHANGELOG.md'),
      '# Changelog\n\n## 0.31.0\n- new feature\n\n## 0.30.0\n- old stuff\n'
    );
    fs.writeFileSync(
      path.join(projectRoot, '.claude', 'settings.json'),
      JSON.stringify({ pluginConfigs: { 'dhpk@dhpk': { options: { known_key: true, renamed_key: true } } } })
    );
    writePins(projectRoot, { verified: [{ range: '0.30.x', note: 'checked' }] });
    const res = runScript(pluginRoot, projectRoot);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('NOT covered by any verified range'), res.stdout);
    assert.ok(res.stdout.includes('renamed_key'), res.stdout);
    assert.ok(res.stdout.includes('brand_new_key'), res.stdout);
    assert.ok(res.stdout.includes('## 0.31.0'), res.stdout);
    assert.ok(!res.stdout.includes('## 0.30.0'), res.stdout);
    assert.ok(res.stdout.includes('Draft verified-entry'), res.stdout);
    assert.ok(res.stdout.includes('realpath .claude/dhpk-versions.json'), res.stdout);
    assert.ok(res.stdout.includes('Write tool refuses symlinks'), res.stdout);
    assert.ok(res.stdout.includes('"range": "0.31.x"'), res.stdout);
  } finally {
    cleanup(pluginRoot, projectRoot);
  }
});

test('unknown flag prints usage to stderr and exits 0 (advisory-only design)', () => {
  const { pluginRoot, projectRoot } = mkFixture();
  try {
    writePluginJson(pluginRoot, '0.30.0');
    const res = runScript(pluginRoot, projectRoot, ['--bogus']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stderr.includes('usage:'), res.stderr);
  } finally {
    cleanup(pluginRoot, projectRoot);
  }
});

test('foreign CLAUDE_PLUGIN_ROOT does not select the package', () => {
  const { pluginRoot, projectRoot } = mkFixture();
  const { pluginRoot: foreign, projectRoot: foreignProject } = mkFixture();
  try {
    writePins(projectRoot, { verified: [{ range: '0.1.x' }] });
    writePluginJson(pluginRoot, '0.5.0');
    writePluginJson(foreign, '999.0.0');
    const res = runScript(pluginRoot, projectRoot, [], foreign);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(!res.stdout.includes('999.0.0'), res.stdout);
    assert.ok(res.stdout.includes('0.5.0'), res.stdout);
  } finally {
    cleanup(pluginRoot, projectRoot, foreign, foreignProject);
  }
});

test('missing plugin.json message no longer names CLAUDE_PLUGIN_ROOT', () => {
  const { pluginRoot, projectRoot } = mkFixture();
  try {
    writePins(projectRoot, { verified: [] });
    const res = runScript(pluginRoot, projectRoot);
    assert.ok(!res.stderr.includes('CLAUDE_PLUGIN_ROOT'), res.stderr);
  } finally {
    cleanup(pluginRoot, projectRoot);
  }
});

function mkDistFixture() {
  // dist/plugin layout: <root>/.claude-plugin/plugin.json and
  // <root>/com.anthropic.claude-code/scripts/version-diff.sh, no CHANGELOG.md.
  const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'version-diff dist '));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'version-diff-project-'));
  const extDir = path.join(pluginRoot, 'com.anthropic.claude-code');
  fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(extDir, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(extDir, 'scripts', 'version-diff.sh'));
  fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
  return { pluginRoot, projectRoot, script: path.join(extDir, 'scripts', 'version-diff.sh') };
}

function runPath(script, projectRoot, envRoot) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: projectRoot };
  if (envRoot !== undefined) env.CLAUDE_PLUGIN_ROOT = envRoot;
  else delete env.CLAUDE_PLUGIN_ROOT;
  return spawnSync('bash', [script], { cwd: projectRoot, env, encoding: 'utf8', timeout: 10000 });
}

test('dist/plugin layout: manifest one level above the extension dir, no changelog', () => {
  const { pluginRoot, projectRoot, script } = mkDistFixture();
  try {
    writePluginJson(pluginRoot, '0.31.0', { brand_new_key: { description: 'added' } });
    writePins(projectRoot, { verified: [{ range: '0.30.x', note: 'checked' }] });
    const before = fs.readFileSync(path.join(projectRoot, '.claude', 'dhpk-versions.json'), 'utf8');
    const res = runPath(script, projectRoot);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('running 0.31.0 is NOT covered'), res.stdout);
    assert.ok(res.stdout.includes('brand_new_key'), res.stdout);
    assert.ok(/changelog excerpt is unavailable/i.test(res.stdout), res.stdout);
    assert.ok(res.stdout.includes('"range": "0.31.x"'), res.stdout);
    assert.strictEqual(fs.readFileSync(path.join(projectRoot, '.claude', 'dhpk-versions.json'), 'utf8'), before);
  } finally {
    cleanup(pluginRoot, projectRoot);
  }
});

test('dist/plugin layout with no manifest reachable exits non-zero naming searched paths', () => {
  const { pluginRoot, projectRoot, script } = mkDistFixture();
  try {
    fs.rmSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
    writePins(projectRoot, { verified: [] });
    const res = runPath(script, projectRoot);
    assert.notStrictEqual(res.status, 0, res.stderr);
    assert.ok(res.stderr.includes(path.join(fs.realpathSync(pluginRoot), '.claude-plugin', 'plugin.json')), res.stderr);
  } finally {
    cleanup(pluginRoot, projectRoot);
  }
});

test('dist/plugin layout: foreign CLAUDE_PLUGIN_ROOT does not select the package', () => {
  const { pluginRoot, projectRoot, script } = mkDistFixture();
  const { pluginRoot: foreign, projectRoot: foreignProject } = mkFixture();
  try {
    writePins(projectRoot, { verified: [{ range: '0.1.x' }] });
    writePluginJson(pluginRoot, '0.5.0');
    writePluginJson(foreign, '999.0.0');
    const res = runPath(script, projectRoot, foreign);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(!res.stdout.includes('999.0.0'), res.stdout);
    assert.ok(res.stdout.includes('0.5.0'), res.stdout);
  } finally {
    cleanup(pluginRoot, projectRoot, foreign, foreignProject);
  }
});

// --- verify staged package version ---

// Coverage for scripts/ci/verify-staged-package-version.js — PACKAGE-gate
// version parity for the tracked Portable Core artifact at dist/plugin/
// (task 3.2). Uses an isolated --repo-root fixture rather than the real repo
// tree so the test does not depend on (and does not spuriously fail against)
// the current release version.

const CLI = path.join(ROOT, 'scripts', 'ci', 'verify-staged-package-version.js');

function fixtureRepo({ provenanceVersion = '9.9.9' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-verify-staged-version-'));
  const pkgDir = path.join(root, 'dist', 'plugin');
  fs.mkdirSync(path.join(pkgDir, '.codex-plugin'), { recursive: true });
  const manifestPath = path.join(pkgDir, '.codex-plugin', 'plugin.json');
  const manifest = Buffer.from(JSON.stringify({ name: 'dhpk', skills: './skills/' }));
  fs.writeFileSync(manifestPath, manifest);
  fs.writeFileSync(path.join(pkgDir, 'provenance.json'), JSON.stringify({
    schema: 'dhpk.portable-core-package.v1',
    sourceVersion: provenanceVersion,
    files: [{
      path: '.codex-plugin/plugin.json',
      sha256: crypto.createHash('sha256').update(manifest).digest('hex'),
    }],
  }));
  return root;
}

test('passes when the tracked Portable Core provenance matches the target version', () => {
  const root = fixtureRepo();
  try {
    const res = spawnSync('node', [CLI, '--version', '9.9.9', '--repo-root', root], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /9\.9\.9/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a non-semver target version', () => {
  const res = spawnSync('node', [CLI, '--version', 'not-semver'], { encoding: 'utf8' });
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /semver/i);
});

test('fails when the tracked provenance sourceVersion drifts from the target', () => {
  const root = fixtureRepo({ provenanceVersion: '9.9.8' });
  try {
    const res = spawnSync('node', [CLI, '--version', '9.9.9', '--repo-root', root], { encoding: 'utf8' });
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /provenance sourceVersion.*9\.9\.8/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('against the real tracked repo, the tracked Portable Core version matches the current release', () => {
  const claudePlugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  // The CLI reads <root>/dist/plugin; hand it a bytecode-free export so hook
  // bytecode in a live checkout does not fail the check (ADR 0047).
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-verify-staged-real-'));
  try {
    fs.mkdirSync(path.join(root, 'dist'));
    fs.cpSync(exportPortableCore(), path.join(root, 'dist', 'plugin'), { recursive: true });
    const res = spawnSync('node', [CLI, '--version', claudePlugin.version, '--repo-root', root], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The package gate's staged-package-version step, built for an explicit env
// (CI runs set CI=1, so the tests never rely on the ambient value). The fixture
// has no scripts/ tree, so the CLI path is pointed at the real script and the
// fixture is passed as --repo-root.
function stagedStepResult(root, env) {
  const step = defaultSteps(root, '9.9.9', env).find((s) => s.name === 'staged-package-version');
  const args = [CLI, ...step.args.slice(1), '--repo-root', root];
  return { step, res: spawnSync('node', args, { encoding: 'utf8' }) };
}

function plantBytecode(root) {
  const cacheDir = path.join(root, 'dist', 'plugin', 'com.anthropic.claude-code', 'scripts', 'hooks', '_lib', '__pycache__');
  fs.mkdirSync(cacheDir, { recursive: true });
  const pyc = path.join(cacheDir, 'helper.cpython-312.pyc');
  fs.writeFileSync(pyc, 'bytecode');
  return { cacheDir, pyc };
}

test('testPackageGate_bytecodeInLiveDirWithoutCI_stagedStepPassesAndLeavesLiveDirUntouched', () => {
  const root = fixtureRepo();
  try {
    const { cacheDir, pyc } = plantBytecode(root);
    const { step, res } = stagedStepResult(root, {});
    assert.ok(step.args.includes('--bytecode-free-export'), 'local step validates an export');
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.ok(fs.existsSync(cacheDir), '__pycache__ directory still present');
    assert.ok(fs.existsSync(pyc), '.pyc still present');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testPackageGate_bytecodeInLiveDirWithCI_stagedStepFailsOnRealDirectory', () => {
  const root = fixtureRepo();
  try {
    plantBytecode(root);
    const { step, res } = stagedStepResult(root, { CI: '1' });
    assert.ok(!step.args.includes('--bytecode-free-export'), 'CI step validates the real directory');
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /unlisted file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testPackageGate_nonBytecodeFileChanged_stagedStepFailsInBothModes', () => {
  const root = fixtureRepo();
  try {
    plantBytecode(root);
    fs.writeFileSync(path.join(root, 'dist', 'plugin', '.codex-plugin', 'plugin.json'), '{"name":"changed"}');
    for (const env of [{}, { CI: '1' }]) {
      const { res } = stagedStepResult(root, env);
      assert.notStrictEqual(res.status, 0, `env ${JSON.stringify(env)} must fail`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testBytecodeFreeExport_rootWithoutPackage_reportsSameErrorAsWithoutFlag', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-verify-staged-empty-'));
  try {
    const plain = spawnSync('node', [CLI, '--version', '9.9.9', '--repo-root', root], { encoding: 'utf8' });
    const flagged = spawnSync('node', [CLI, '--version', '9.9.9', '--repo-root', root, '--bytecode-free-export'], { encoding: 'utf8' });
    assert.notStrictEqual(flagged.status, 0);
    assert.strictEqual(flagged.status, plain.status);
    assert.strictEqual(flagged.stderr, plain.stderr);
    assert.match(flagged.stderr, /manifest not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('marketplace-version');
