'use strict';

require('./_lib/ungated-installer');

// The `.claude/skills` directory symlink to `.agents/skills`: Claude duplicate
// remediation converts it to per-skill links, and `status`, `codex-sync` and
// the installer entry report it.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  REPO, CLI, REMEDIATION, writeJson, writeSkill, pluginFixture, status, duplicateDiagnostics, syncedWhileInactive,
} = require('./_lib/claude-plugin-fixture');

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

test('codex-sync plan and install report an enabled directory alias and leave it unchanged', () => {
  const fixture = minimalAlias('directory-codex');
  const link = path.join(fixture.project, '.claude', 'skills');
  const original = fs.readlinkSync(link);
  const plan = runJson([CLI, 'codex-sync', 'plan', '--project-root', fixture.project, '--json'], fixture.env);
  assert.ok(plan.report, `${plan.stdout}\n${plan.stderr}`);
  assert.ok(plan.report.reasonCodes.includes('CLAUDE_SKILLS_DIRECTORY_ALIAS'), JSON.stringify(plan.report.reasonCodes));
  const diagnostic = plan.report.diagnostics.find((entry) => entry.code === 'CLAUDE_SKILLS_DIRECTORY_ALIAS');
  assert.match(diagnostic.message, /no longer appears in Claude automatically/);
  assert.ok(plan.report.remediation.some((entry) => entry.command && entry.command.includes('--preview')));
  assert.ok(plan.report.remediation.some((entry) => entry.command && entry.command.includes('--apply')));
  assert.strictEqual(fs.readlinkSync(link), original);
  const installed = runJson([
    CLI, 'codex-sync', 'install', '--project-root', fixture.project, '--yes', '--json',
  ], fixture.env, 180000);
  assert.ok(installed.report, `${installed.stdout}\n${installed.stderr}`);
  assert.ok(installed.report.reasonCodes.includes('CLAUDE_SKILLS_DIRECTORY_ALIAS'), JSON.stringify(installed.report.reasonCodes));
  assert.strictEqual(installed.report.ok, true, `${installed.stdout}\n${installed.stderr}`);
  assert.strictEqual(fs.readlinkSync(link), original);
  const disabled = minimalAlias('directory-disabled');
  writeJson(path.join(disabled.home, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': false } });
  const disabledPlan = runJson([CLI, 'codex-sync', 'plan', '--project-root', disabled.project, '--json'], disabled.env);
  assert.ok(disabledPlan.report, `${disabledPlan.stdout}\n${disabledPlan.stderr}`);
  assert.ok(!disabledPlan.report.reasonCodes.includes('CLAUDE_SKILLS_DIRECTORY_ALIAS'));
  assert.ok(!disabledPlan.report.reasonCodes.includes('CLAUDE_PLUGIN_STATE_UNKNOWN'));
  const invalid = minimalAlias('directory-invalid-settings');
  fs.writeFileSync(path.join(invalid.home, '.claude', 'settings.json'), '{\n');
  const invalidPlan = runJson([CLI, 'codex-sync', 'plan', '--project-root', invalid.project, '--json'], invalid.env);
  assert.ok(invalidPlan.report.reasonCodes.includes('CLAUDE_PLUGIN_STATE_UNKNOWN'), JSON.stringify(invalidPlan.report.reasonCodes));
  assert.strictEqual(fs.readlinkSync(path.join(invalid.project, '.claude', 'skills')), '../.agents/skills');
  assert.ok(!invalidPlan.report.remediation.some((entry) => entry.command && entry.command.includes('--apply')));
});

function gitTrackingModule() {
  try {
    return require('../scripts/lib/claude-skills-alias');
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND') return require('../scripts/lib/bounded-child-process');
    throw error;
  }
}

function wrapExport(mod, name, counter) {
  const original = mod[name];
  mod[name] = function wrapped(...args) {
    counter.count += 1;
    return original.apply(this, args);
  };
  return () => { mod[name] = original; };
}

test('one codex-sync plan with an alias and an enabled plugin classifies and tracks git once', () => {
  const fixture = minimalAlias('directory-once');
  const boundedFs = require('../scripts/lib/bounded-filesystem');
  const tracking = gitTrackingModule();
  const classifyCalls = { count: 0 };
  const gitCalls = { count: 0 };
  const restoreClassify = wrapExport(boundedFs, 'classifyClaudeSkillsLink', classifyCalls);
  const restoreGit = wrapExport(tracking, 'gitTrackingOfSkillsLink', gitCalls);
  try {
    const { execute } = require('../scripts/lib/dhpk-install-lifecycle');
    const report = execute({
      surface: 'codex-sync', action: 'plan', scope: 'project', mode: 'symlink',
      projectRoot: fixture.project, yes: true, dryRun: true,
    }, null, { root: REPO, env: fixture.env });
    assert.ok(report.reasonCodes.includes('CLAUDE_SKILLS_DIRECTORY_ALIAS'), JSON.stringify(report.reasonCodes));
    assert.strictEqual(classifyCalls.count, 1, `classify calls ${classifyCalls.count}`);
    assert.strictEqual(gitCalls.count, 1, `git calls ${gitCalls.count}`);
  } finally {
    restoreClassify();
    restoreGit();
  }
});

test('the directory-alias inspection returns one finding with remediation when a source root is supplied', () => {
  const fixture = minimalAlias('directory-finding');
  const { inspectClaudeSkillsDirectoryAlias } = require('../scripts/lib/install-adapters/project-sync');
  const finding = inspectClaudeSkillsDirectoryAlias({
    projectRoot: fixture.project, env: fixture.env, root: REPO,
  });
  assert.ok(finding);
  assert.strictEqual(finding.code, 'CLAUDE_SKILLS_DIRECTORY_ALIAS');
  assert.strictEqual(typeof finding.message, 'string');
  assert.strictEqual(finding.tracked, false);
  assert.strictEqual(finding.tracking.state, 'untracked');
  assert.strictEqual(finding.link.kind, 'alias');
  assert.ok(Array.isArray(finding.remediation));
  assert.ok(finding.remediation.some((entry) => entry.command && entry.command.includes('--preview')));
  assert.ok(finding.remediation.some((entry) => entry.command && entry.command.includes('--apply')));
});

test('directory-alias inspection stays silent for absent, real, and non-alias skills paths', () => {
  const { inspectClaudeSkillsDirectoryAlias } = require('../scripts/lib/install-adapters/project-sync');
  const absent = pluginFixture('inspect-absent');
  fs.mkdirSync(path.join(absent.project, '.claude'), { recursive: true });
  assert.strictEqual(inspectClaudeSkillsDirectoryAlias({ projectRoot: absent.project, env: absent.env, root: REPO }), null);

  const real = pluginFixture('inspect-real');
  fs.mkdirSync(path.join(real.project, '.claude', 'skills'), { recursive: true });
  assert.strictEqual(inspectClaudeSkillsDirectoryAlias({ projectRoot: real.project, env: real.env, root: REPO }), null);

  const other = pluginFixture('inspect-other');
  fs.mkdirSync(path.join(other.project, '.agents', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(other.project, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(other.project, 'other-skills'), { recursive: true });
  fs.symlinkSync('../other-skills', path.join(other.project, '.claude', 'skills'));
  assert.strictEqual(inspectClaudeSkillsDirectoryAlias({ projectRoot: other.project, env: other.env, root: REPO }), null);

  const plan = runJson([CLI, 'codex-sync', 'plan', '--project-root', other.project, '--json'], other.env);
  assert.ok(plan.report, `${plan.stdout}\n${plan.stderr}`);
  assert.ok(!plan.report.reasonCodes.includes('CLAUDE_SKILLS_DIRECTORY_ALIAS'));
  assert.ok(!plan.report.remediation.some((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js')));
});

test('directory-alias inspection keeps invalid links and unreadable plugin state from throwing', () => {
  const { inspectClaudeSkillsDirectoryAlias } = require('../scripts/lib/install-adapters/project-sync');
  const broken = minimalAlias('inspect-broken');
  const brokenLink = path.join(broken.project, '.claude', 'skills');
  fs.rmSync(brokenLink);
  fs.symlinkSync('../.agents/missing-skills', brokenLink);
  assert.strictEqual(inspectClaudeSkillsDirectoryAlias({ projectRoot: broken.project, env: broken.env }), null);

  const outside = minimalAlias('inspect-outside');
  const outsideDir = path.join(outside.root, 'outside-skills');
  fs.mkdirSync(outsideDir);
  const outsideLink = path.join(outside.project, '.claude', 'skills');
  fs.rmSync(outsideLink);
  fs.symlinkSync(outsideDir, outsideLink);
  assert.strictEqual(inspectClaudeSkillsDirectoryAlias({ projectRoot: outside.project, env: outside.env }), null);

  const unreadable = minimalAlias('inspect-unreadable');
  const unreadableDir = path.join(unreadable.project, '.claude');
  fs.chmodSync(unreadableDir, 0);
  try {
    assert.strictEqual(inspectClaudeSkillsDirectoryAlias({ projectRoot: unreadable.project, env: unreadable.env }), null);
  } finally {
    fs.chmodSync(unreadableDir, 0o755);
  }

  const invalid = minimalAlias('inspect-invalid-registry');
  fs.writeFileSync(path.join(invalid.home, '.claude', 'plugins', 'installed_plugins.json'), '{\n');
  const finding = inspectClaudeSkillsDirectoryAlias({ projectRoot: invalid.project, env: invalid.env, root: REPO });
  assert.ok(finding);
  assert.strictEqual(finding.code, 'CLAUDE_PLUGIN_STATE_UNKNOWN');
  assert.match(finding.message, /Claude plugin state could not be read/);
});

test('git tracking stays unknown or untracked when git is missing or the project is outside a work tree', () => {
  const tracking = gitTrackingModule();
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

test('direct installer entry prints the alias finding once and quotes remediation paths', () => {
  const fixture = minimalAlias('directory-cli');
  const spaced = path.join(fixture.root, 'project with spaces');
  fs.renameSync(fixture.project, spaced);
  fixture.project = spaced;
  const { installerEnv, runCaptured } = require('../scripts/lib/install-adapters/codex-cli');
  const env = installerEnv({
    host: 'codex', pluginRoot: REPO, projectRoot: fixture.project, mode: 'symlink', plan: true, baseEnv: fixture.env,
  });
  const result = runCaptured(env);
  const aliasLines = String(result.stderr || '').split('\n').filter((line) => line.includes('CLAUDE_SKILLS_DIRECTORY_ALIAS'));
  assert.strictEqual(aliasLines.length, 1, result.stderr);
  const { inspectClaudeSkillsDirectoryAlias } = require('../scripts/lib/install-adapters/project-sync');
  const finding = inspectClaudeSkillsDirectoryAlias({
    projectRoot: fixture.project, env: fixture.env, root: REPO,
  });
  assert.ok(finding.remediation.every((entry) => entry.command.includes(`'${fixture.project}'`) || entry.command.includes(fixture.project)));
  assert.ok(finding.remediation.some((entry) => entry.command.includes(`'${fixture.project}'`)));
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

run('dhpk-install-claude-skills-directory-alias');
