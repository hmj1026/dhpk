'use strict';

// Coverage for scripts/version-diff.sh — read-only, advisory-only helper that
// diffs the running plugin version against .claude/dhpk-versions.json,
// surfacing config schema drift and CHANGELOG excerpts. Advisory (exit 0)
// except when no owning package manifest is reachable (non-zero).

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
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

run('version-diff');
