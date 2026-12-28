'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  REPO,
  CLI,
  REMEDIATION,
  writeJson,
  writeSkill,
  pluginFixture,
  status,
  duplicateDiagnostics,
  syncedWhileInactive,
} = require('./_lib/claude-plugin-fixture');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshotTree } = require('./_lib/snapshot-tree');
const {
  SOURCE_VERSION,
  writeFile,
  writeJson: writeJsonSettingsSymlink,
  setupClaudeEnv,
  makeProject,
  runClaudeStatus,
  claudeSurface,
} = require('./_lib/claude-status-fixtures');

// --- claude skills directory alias ---

// The `.claude/skills` directory symlink to `.agents/skills`: Claude duplicate
// remediation converts it to per-skill links, and `status`, `codex-sync` and
// the installer entry report it.

function aliasFixture(label) {
  const fixture = syncedWhileInactive(label);
  const skills = path.join(fixture.project, '.claude', 'skills');
  fs.rmSync(skills, { recursive: true, force: true });
  fs.symlinkSync('../.agents/skills', skills);
  writeSkill(path.join(fixture.project, '.agents', 'skills'), 'local-skill');
  return fixture;
}

function minimalAlias(label) {
  const fixture = pluginFixture(label);
  fs.mkdirSync(path.join(fixture.project, '.agents', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(fixture.project, '.claude'), { recursive: true });
  fs.symlinkSync('../.agents/skills', path.join(fixture.project, '.claude', 'skills'));
  return fixture;
}

function runJson(args, env, timeout = 120000) {
  const result = spawnSync(process.execPath, args, { cwd: REPO, encoding: 'utf8', env, timeout });
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch (_) {
    report = null;
  }
  return { ...result, report };
}

test('directory symlink duplicate remediation previews and applies per-skill links', () => {
  const fixture = aliasFixture('directory-alias');
  const before = fs.readlinkSync(path.join(fixture.project, '.claude', 'skills'));
  const report = status(fixture);
  const claude = report.surfaces.claude;
  const commands = claude.remediation.filter((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js'));
  assert.strictEqual(commands.length, 2, JSON.stringify(claude.remediation));
  assert.ok(commands.every((entry) => entry.summary.includes('--replace-tracked-symlink')));
  assert.ok(commands.every((entry) => entry.summary.includes('no longer appears in Claude automatically')));
  assert.strictEqual(report.remediation.filter((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js')).length, 2);
  const previewCmd = commands.find((entry) => entry.command.includes('--preview'));
  const previewRun = spawnSync('sh', ['-c', previewCmd.command], { encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(previewRun.status, 0, `${previewCmd.command}\n${previewRun.stdout}\n${previewRun.stderr}`);
  const preview = JSON.parse(previewRun.stdout);
  assert.strictEqual(preview.mode, 'directory-symlink');
  assert.strictEqual(preview.state, 'PREVIEW');
  assert.ok(['tracked', 'untracked', 'unknown'].includes(preview.tracking), JSON.stringify(preview));
  assert.ok(preview.excluded.some((entry) => entry.name === 'flow-guide'), JSON.stringify(preview.excluded));
  assert.ok(preview.retained.some((entry) => entry.name === 'local-skill' && entry.reason === 'project-owned'));
  assert.ok(preview.retained.some((entry) => entry.reason === 'receipt-owned'), JSON.stringify(preview.retained.map((entry) => entry.name)));
  assert.strictEqual(preview.receipt, undefined);
  assert.strictEqual(fs.readlinkSync(path.join(fixture.project, '.claude', 'skills')), before);
  const applyCmd = commands.find((entry) => entry.command.includes('--apply'));
  const applyRun = spawnSync('sh', ['-c', applyCmd.command], { encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(applyRun.status, 0, `${applyRun.stdout}\n${applyRun.stderr}`);
  const applied = JSON.parse(applyRun.stdout);
  assert.strictEqual(applied.state, 'UPDATED');
  assert.strictEqual(applied.receipt, undefined);
  const skills = path.join(fixture.project, '.claude', 'skills');
  const stat = fs.lstatSync(skills);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
  assert.strictEqual(fs.existsSync(path.join(skills, 'flow-guide')), false);
  assert.ok(fs.lstatSync(path.join(skills, 'local-skill')).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(path.join(skills, 'local-skill')), '../../.agents/skills/local-skill');
  const after = status(fixture);
  assert.deepStrictEqual(duplicateDiagnostics(after.surfaces.claude), []);
});

test('directory conversion keeps a plugin skill that contains files the receipt does not list', () => {
  const fixture = aliasFixture('directory-unknown');
  fs.writeFileSync(path.join(fixture.project, '.agents', 'skills', 'flow-guide', 'notes.txt'), 'extra\n');
  const preview = runJson([REMEDIATION, '--project-root', fixture.project, '--preview', '--json'], fixture.env, 60000);
  assert.strictEqual(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const kept = preview.report.retained.find((entry) => entry.name === 'flow-guide');
  assert.ok(kept && kept.reason === 'unknown-files', JSON.stringify(preview.report));
  assert.ok(!preview.report.excluded.some((entry) => entry.name === 'flow-guide'));
  const apply = runJson([REMEDIATION, '--project-root', fixture.project, '--apply', '--json'], fixture.env, 60000);
  assert.strictEqual(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const link = path.join(fixture.project, '.claude', 'skills', 'flow-guide');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(link), '../../.agents/skills/flow-guide');
  assert.strictEqual(fs.readFileSync(path.join(fixture.project, '.agents', 'skills', 'flow-guide', 'notes.txt'), 'utf8'), 'extra\n');
});

test('a git-tracked skills directory symlink is replaced only with the opt-in flag', () => {
  const fixture = aliasFixture('directory-tracked');
  const link = path.join(fixture.project, '.claude', 'skills');
  const original = fs.readlinkSync(link);
  assert.strictEqual(spawnSync('git', ['init'], { cwd: fixture.project, encoding: 'utf8' }).status, 0);
  assert.strictEqual(spawnSync('git', ['add', '--', '.claude/skills'], { cwd: fixture.project, encoding: 'utf8' }).status, 0);
  const refused = runJson([REMEDIATION, '--project-root', fixture.project, '--apply', '--json'], fixture.env, 60000);
  assert.strictEqual(refused.status, 2, `${refused.stdout}\n${refused.stderr}`);
  assert.strictEqual(refused.report.code, 'TRACKED_SYMLINK_REQUIRES_OPT_IN');
  assert.strictEqual(fs.readlinkSync(link), original);
  const applied = runJson([
    REMEDIATION, '--project-root', fixture.project, '--apply', '--replace-tracked-symlink', '--json',
  ], fixture.env, 60000);
  assert.strictEqual(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  assert.ok(fs.lstatSync(link).isDirectory() && !fs.lstatSync(link).isSymbolicLink());
});

test('directory conversion refuses absent, invalid, unreadable, and unknown plugin state without writing', () => {
  const absent = pluginFixture('directory-absent');
  fs.mkdirSync(path.join(absent.project, '.claude'), { recursive: true });
  const absentRun = runJson([REMEDIATION, '--project-root', absent.project, '--preview', '--json'], absent.env, 60000);
  assert.strictEqual(absentRun.report && absentRun.report.mode, undefined);

  const broken = minimalAlias('directory-broken');
  const brokenLink = path.join(broken.project, '.claude', 'skills');
  fs.rmSync(brokenLink);
  fs.symlinkSync('../.agents/missing-skills', brokenLink);
  const brokenRun = runJson([REMEDIATION, '--project-root', broken.project, '--preview', '--json'], broken.env, 60000);
  assert.strictEqual(brokenRun.status, 2);
  assert.strictEqual(brokenRun.report.code, 'INVALID_SKILLS_LINK');
  assert.ok(Array.isArray(brokenRun.report.errors) && brokenRun.report.errors.length > 0, JSON.stringify(brokenRun.report));
  assert.strictEqual(fs.readlinkSync(brokenLink), '../.agents/missing-skills');

  const outside = minimalAlias('directory-outside');
  const outsideDir = path.join(outside.root, 'outside-skills');
  fs.mkdirSync(outsideDir);
  const outsideLink = path.join(outside.project, '.claude', 'skills');
  fs.rmSync(outsideLink);
  fs.symlinkSync(outsideDir, outsideLink);
  const outsideRun = runJson([REMEDIATION, '--project-root', outside.project, '--apply', '--json'], outside.env, 60000);
  assert.strictEqual(outsideRun.status, 2);
  assert.strictEqual(outsideRun.report.code, 'PATH_ESCAPE');
  assert.ok(Array.isArray(outsideRun.report.errors) && outsideRun.report.errors.length > 0, JSON.stringify(outsideRun.report));
  assert.strictEqual(fs.readlinkSync(outsideLink), outsideDir);

  const unreadable = minimalAlias('directory-unreadable');
  const unreadableDir = path.join(unreadable.project, '.claude');
  const unreadableLink = path.join(unreadableDir, 'skills');
  fs.chmodSync(unreadableDir, 0);
  try {
    const unreadableRun = runJson([REMEDIATION, '--project-root', unreadable.project, '--apply', '--json'], unreadable.env, 60000);
    assert.strictEqual(unreadableRun.status, 2);
    assert.strictEqual(unreadableRun.report.code, 'SKILLS_LINK_UNREADABLE');
    assert.ok(Array.isArray(unreadableRun.report.errors) && unreadableRun.report.errors.length > 0, JSON.stringify(unreadableRun.report));
  } finally {
    fs.chmodSync(unreadableDir, 0o755);
  }
  assert.ok(fs.lstatSync(unreadableLink).isSymbolicLink());

  const unknown = aliasFixture('directory-unknown-plugin');
  fs.writeFileSync(path.join(unknown.root, 'bin', 'claude'), `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
  const unknownLink = path.join(unknown.project, '.claude', 'skills');
  const unknownBefore = fs.readlinkSync(unknownLink);
  const unknownRun = runJson([REMEDIATION, '--project-root', unknown.project, '--apply', '--json'], unknown.env, 60000);
  assert.strictEqual(unknownRun.status, 2, `${unknownRun.stdout}\n${unknownRun.stderr}`);
  assert.strictEqual(unknownRun.report.code, 'CLAUDE_PLUGIN_STATE_UNKNOWN');
  assert.ok(Array.isArray(unknownRun.report.errors) && unknownRun.report.errors.length > 0, JSON.stringify(unknownRun.report));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(unknownRun.report, 'reason'), false);
  assert.strictEqual(fs.readlinkSync(unknownLink), unknownBefore);
});

test('directory conversion reports missing and corrupt receipts through the publisher blocked shape', () => {
  const missing = minimalAlias('directory-missing-receipt');
  const missingReceipt = path.join(missing.project, '.agents', '.dhpk-installed.json');
  const missingLink = path.join(missing.project, '.claude', 'skills');
  const missingBefore = fs.readlinkSync(missingLink);
  const missingRun = runJson([REMEDIATION, '--project-root', missing.project, '--preview', '--json'], missing.env, 60000);
  assert.strictEqual(missingRun.status, 2, `${missingRun.stdout}\n${missingRun.stderr}`);
  assert.strictEqual(missingRun.report.state, 'BLOCKED');
  assert.strictEqual(missingRun.report.code, 'MISSING_RECEIPT');
  assert.ok(Array.isArray(missingRun.report.errors) && missingRun.report.errors.length > 0, JSON.stringify(missingRun.report));
  assert.strictEqual(fs.existsSync(missingReceipt), false);
  assert.strictEqual(fs.readlinkSync(missingLink), missingBefore);

  const corrupt = aliasFixture('directory-corrupt-receipt');
  const corruptReceipt = path.join(corrupt.project, '.agents', '.dhpk-installed.json');
  const corruptLink = path.join(corrupt.project, '.claude', 'skills');
  const corruptBefore = fs.readlinkSync(corruptLink);
  fs.writeFileSync(corruptReceipt, '{\n');
  const corruptBytes = fs.readFileSync(corruptReceipt);
  const corruptRun = runJson([REMEDIATION, '--project-root', corrupt.project, '--apply', '--json'], corrupt.env, 60000);
  assert.strictEqual(corruptRun.status, 2, `${corruptRun.stdout}\n${corruptRun.stderr}`);
  assert.strictEqual(corruptRun.report.code, 'INVALID_RECEIPT');
  assert.ok(Array.isArray(corruptRun.report.errors) && corruptRun.report.errors.length > 0, JSON.stringify(corruptRun.report));
  assert.deepStrictEqual(fs.readFileSync(corruptReceipt), corruptBytes);
  assert.strictEqual(fs.readlinkSync(corruptLink), corruptBefore);
});

test('git tracking stays unknown or untracked when git is missing or the project is outside a work tree', () => {
  const tracking = require('../scripts/lib/claude-skills-alias');
  const fixture = minimalAlias('inspect-git');
  const hiddenGit = { ...fixture.env, PATH: path.join(fixture.root, 'missing-bin') };
  assert.deepStrictEqual(tracking.gitTrackingOfSkillsLink(fixture.project, hiddenGit), {
    state: 'unknown', reason: 'GIT_UNAVAILABLE',
  });
  assert.deepStrictEqual(tracking.gitTrackingOfSkillsLink(fixture.project, fixture.env), { state: 'untracked' });
});

test('status keeps its current directory-alias output when the plugin is disabled', () => {
  const fixture = aliasFixture('directory-status-disabled');
  writeJson(path.join(fixture.home, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': false } });
  const claude = status(fixture).surfaces.claude;
  const commands = claude.remediation.filter((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js'));
  assert.strictEqual(commands.length, 0, JSON.stringify(claude.remediation));
});

test('bounded-child-process exports a generic git runner and no longer knows the skills path', () => {
  const bounded = require('../scripts/lib/bounded-child-process');
  const source = fs.readFileSync(path.join(REPO, 'scripts', 'lib', 'bounded-child-process.js'), 'utf8');
  assert.strictEqual(source.includes('.claude/skills'), false);
  assert.strictEqual(bounded.gitTrackingOfSkillsLink, undefined);
  assert.strictEqual(typeof bounded.runGit, 'function');
  const fixture = minimalAlias('inspect-rungit');
  const listed = bounded.runGit(fixture.project, ['ls-files', '--error-unmatch', '--', '.claude/skills'], fixture.env);
  assert.strictEqual(typeof listed.status, 'number');
  assert.strictEqual(typeof listed.stderr, 'string');
  assert.ok(listed.error === null || listed.error === undefined || typeof listed.error === 'object');
});

// --- status claude settings symlink ---

// #1615: Claude Code reads a symlinked settings.json, so status follows a symlink
// for the three Claude settings layers (user, project, local) when the target is a
// regular file within the size limit. Registry and receipt files stay strict.

const DUPLICATE_CLI = path.join(__dirname, '..', 'scripts', 'ci', 'check-duplicate-discovery.js');
const MAX_BYTES = 4 * 1024 * 1024;

const LAYERS = Object.freeze([
  { label: 'user', file: (fx) => path.join(fx.home, '.claude', 'settings.json') },
  { label: 'project', file: (fx) => path.join(fx.project, '.claude', 'settings.json') },
  { label: 'local', file: (fx) => path.join(fx.project, '.claude', 'settings.local.json') },
]);

function setup(label) {
  const env = setupClaudeEnv(label);
  const project = makeProject(env.root, 'proj');
  writeJsonSettingsSymlink(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { 'dhpk@dhpk': [{ scope: 'user', version: SOURCE_VERSION, enabled: true }] },
  });
  return { ...env, project, ssot: path.join(env.root, 'ssot') };
}

function link(fx, layer, target) {
  const file = layer.file(fx);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file);
}

function statusSettingsSymlink(fx) {
  return claudeSurface(runClaudeStatus(['--project-root', fx.project, '--offline'], fx), 'status');
}

function settingsDiagnostics(claude, label) {
  return claude.diagnostics.filter((d) => d.code === 'INVALID_CLAUDE_SETTINGS' && (!label || d.scope === label));
}

for (const layer of LAYERS) {
  test(`${layer.label} settings symlink to a regular file is read through the link`, () => {
    const fx = setup(`1615-follow-${layer.label}`);
    const target = path.join(fx.ssot, 'settings.json');
    writeJsonSettingsSymlink(target, { enabledPlugins: { 'dhpk@dhpk': false } });
    link(fx, layer, target);
    const claude = statusSettingsSymlink(fx);
    assert.deepStrictEqual(settingsDiagnostics(claude), []);
    assert.strictEqual(claude.scopes.user.enabled, false, 'enabledPlugins from the link target must take effect');
  });
}

test('status through symlinked settings performs zero filesystem writes', () => {
  const fx = setup('1615-zero-write');
  const target = path.join(fx.ssot, 'settings.json');
  writeJsonSettingsSymlink(target, { enabledPlugins: { 'dhpk@dhpk': true } });
  for (const layer of LAYERS) link(fx, layer, target);
  const before = snapshotTree(fx.root);
  const claude = statusSettingsSymlink(fx);
  assert.deepStrictEqual(settingsDiagnostics(claude), []);
  assert.strictEqual(snapshotTree(fx.root), before);
});

const FAILURES = Object.freeze([
  {
    name: 'broken symlink',
    make: (fx) => path.join(fx.ssot, 'missing.json'),
    message: /symlink target does not exist/,
  },
  {
    name: 'symlink to a directory',
    make: (fx) => { const dir = path.join(fx.ssot, 'dir'); fs.mkdirSync(dir, { recursive: true }); return dir; },
    message: /symlink target is not a regular file/,
  },
  {
    name: 'symlink loop',
    make: (fx) => { fs.mkdirSync(fx.ssot, { recursive: true }); const loop = path.join(fx.ssot, 'loop.json'); fs.symlinkSync(loop, loop); return loop; },
    message: /symlink loop/,
  },
  {
    name: 'symlink to an oversized file',
    make: (fx) => { const big = path.join(fx.ssot, 'big.json'); writeFile(big, Buffer.alloc(MAX_BYTES + 1, 0x20)); return big; },
    message: new RegExp(`file exceeds ${MAX_BYTES} bytes`),
  },
  {
    name: 'symlink to invalid JSON',
    make: (fx) => { const bad = path.join(fx.ssot, 'bad.json'); writeFile(bad, '{ not json'); return bad; },
    message: /JSON/,
  },
  {
    name: 'symlink to a non-object enabledPlugins',
    make: (fx) => { const bad = path.join(fx.ssot, 'bad-enabled.json'); writeJsonSettingsSymlink(bad, { enabledPlugins: ['dhpk@dhpk'] }); return bad; },
    message: /enabledPlugins must be an object/,
  },
]);

for (const failure of FAILURES) {
  test(`${failure.name} yields INVALID_CLAUDE_SETTINGS naming the cause`, () => {
    for (const layer of LAYERS) {
      const fx = setup(`1615-fail-${layer.label}`);
      link(fx, layer, failure.make(fx));
      const claude = statusSettingsSymlink(fx);
      const diagnostics = settingsDiagnostics(claude, layer.label);
      assert.strictEqual(diagnostics.length, 1, `${layer.label}: ${JSON.stringify(claude.diagnostics)}`);
      assert.match(diagnostics[0].message, failure.message, `${layer.label}: ${diagnostics[0].message}`);
      assert.strictEqual(claude.state, 'BLOCKED');
    }
  });
}

test('a non-link settings file that is not regular keeps its own message', () => {
  const fx = setup('1615-dir');
  fs.mkdirSync(path.join(fx.project, '.claude', 'settings.json'), { recursive: true });
  const diagnostics = settingsDiagnostics(statusSettingsSymlink(fx), 'project');
  assert.strictEqual(diagnostics.length, 1);
  assert.match(diagnostics[0].message, /path is not a regular file/);
});

test('a symlinked installed_plugins.json is still refused', () => {
  const fx = setup('1615-registry');
  const registry = path.join(fx.home, '.claude', 'plugins', 'installed_plugins.json');
  const moved = path.join(fx.ssot, 'installed_plugins.json');
  writeFile(moved, fs.readFileSync(registry));
  fs.rmSync(registry);
  fs.symlinkSync(moved, registry);
  const claude = statusSettingsSymlink(fx);
  const refusal = claude.diagnostics.find((d) => d.code === 'INVALID_CLAUDE_REGISTRY');
  assert.ok(refusal, JSON.stringify(claude.diagnostics));
  assert.match(refusal.message, /path is a symlink/);
});

function runDuplicateDiscovery(project, home) {
  const bin = path.join(path.dirname(project), 'bin');
  const result = spawnSync(process.execPath, [
    DUPLICATE_CLI, '--project-root', project, '--home', home, '--host', 'claude', '--offline',
  ], { encoding: 'utf8', env: { ...process.env, HOME: home, PATH: bin }, timeout: 20000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  return JSON.parse(result.stdout).hosts.claude.baseline.duplicates;
}

test('duplicate-discovery observation reads symlinked settings the same way status does', () => {
  const root = makeTempDir('dhpk-dup-1615-');
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const plugin = path.join(root, 'plugin');
  writeFile(path.join(plugin, 'skills', 'flow-guide', 'SKILL.md'), '# flow-guide\n');
  writeFile(path.join(project, '.claude', 'skills', 'flow-guide', 'SKILL.md'), '# flow-guide\n');
  writeJsonSettingsSymlink(path.join(project, '.agents', '.dhpk-installed.json'), { entries: [{ name: 'flow-guide', stableId: 'flow-guide' }] });
  writeJsonSettingsSymlink(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': true } });
  writeJsonSettingsSymlink(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'dhpk@dhpk': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] },
  });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  assert.strictEqual(runDuplicateDiscovery(project, home).length, 1, 'enabled plugin overlaps the project skill');

  const target = path.join(root, 'ssot', 'settings.json');
  writeJsonSettingsSymlink(target, { enabledPlugins: { 'dhpk@dhpk': false } });
  fs.symlinkSync(target, path.join(project, '.claude', 'settings.json'));
  assert.strictEqual(runDuplicateDiscovery(project, home).length, 0, 'the linked file disables the plugin');
});

run('dhpk-install-claude-symlinks');
