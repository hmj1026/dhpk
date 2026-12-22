'use strict';

// Remediation for a real Claude duplicate in `dhpk-install status` (#1608): a
// receipt-owned project binding beside an enabled plugin skill gets the
// Claude-targeted project update command; entries dhpk does not own and
// overlapping plugin families get manual remediation that never deletes.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { buildPackageFiles } = require('../scripts/build/build');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const publisher = require('../scripts/lib/project-agent-projection-publisher');
const {
  REPO, writeJson, writeSkill, pluginFixture, generate, TEST_PLUGIN_PROVISION, crashClaudeWithdrawalAt,
} = require('./_lib/claude-plugin-fixture');

const CLI = path.join(REPO, 'scripts', 'dhpk-install.js');
const REMEDIATION = path.join(REPO, 'scripts', 'claude-duplicate-remediation.js');

function status(fixture, args = ['status', '--all']) {
  const result = spawnSync(process.execPath, [
    CLI, ...args, '--project-root', fixture.project, '--offline', '--json',
  ], { cwd: REPO, encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  return JSON.parse(result.stdout);
}

function duplicateDiagnostics(claude) {
  return claude.diagnostics.filter((diagnostic) => diagnostic.code === 'DUPLICATE_DISCOVERY');
}

function syncedWhileInactive(label) {
  const fixture = pluginFixture(label);
  generate(fixture, ['--claude-plugin-state', 'inactive']);
  return fixture;
}

function hostTrees(project) {
  const trees = {};
  for (const relative of ['.agents/skills', '.codex', '.cursor', '.agy']) {
    const target = path.join(project, relative);
    if (fs.existsSync(target)) trees[relative] = snapshotTree(target);
  }
  return trees;
}

test('status gives an update remediation for a project binding beside an enabled plugin skill', () => {
  const fixture = syncedWhileInactive('update-remediation');
  const report = status(fixture);
  const claude = report.surfaces.claude;
  assert.strictEqual(claude.state, 'DRIFT');
  const [diagnostic] = duplicateDiagnostics(claude);
  assert.strictEqual(duplicateDiagnostics(claude).length, 1);
  assert.strictEqual(diagnostic.affectedPaths.length, 2);
  assert.match(diagnostic.message, /1 duplicate skill/);
  assert.match(diagnostic.message, /flow-guide/);
  const update = claude.remediation.find((entry) => entry.kind === 'update');
  const preview = claude.remediation.find((entry) => entry.command && entry.command.includes('--preview'));
  assert.ok(update, JSON.stringify(claude.remediation));
  assert.ok(preview, JSON.stringify(claude.remediation));
  assert.ok(preview.command.includes('claude-duplicate-remediation.js'));
  assert.strictEqual(typeof update.command, 'string');
  assert.ok(update.command.includes('claude-duplicate-remediation.js'));
  assert.ok(update.command.includes('--apply'));
  assert.ok(update.command.includes(fixture.project));
  assert.ok(!update.command.includes('--host'), 'the update must keep every Host binding in the receipt');
  assert.match(update.summary, /plugin entry stays/i);
  assert.match(update.summary, /Codex, Cursor and AGY/);
  assert.deepStrictEqual(report.remediation.filter((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js')).length, 2);
});

test('the update remediation command clears the duplicate and leaves other Host bindings and shared content unchanged', () => {
  const fixture = syncedWhileInactive('update-command');
  const update = status(fixture).surfaces.claude.remediation.find((entry) => entry.kind === 'update');
  const before = hostTrees(fixture.project);
  const result = spawnSync('sh', ['-c', update.command], { encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const after = status(fixture);
  assert.deepStrictEqual(duplicateDiagnostics(after.surfaces.claude), []);
  assert.deepStrictEqual(hostTrees(fixture.project), before);
});

test('package remediation preview is read-only and lists only receipt-owned Claude candidates', () => {
  const fixture = syncedWhileInactive('package-preview');
  const receiptPath = path.join(fixture.project, '.agents', '.dhpk-installed.json');
  const beforeReceipt = fs.readFileSync(receiptPath);
  const before = hostTrees(fixture.project);
  const result = spawnSync(process.execPath, [REMEDIATION, '--project-root', fixture.project, '--preview', '--json'], {
    encoding: 'utf8', env: fixture.env, timeout: 60000,
  });
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.state, 'PREVIEW');
  assert.ok(report.withdrawnPaths.includes('.claude/skills/flow-guide'));
  assert.deepStrictEqual(hostTrees(fixture.project), before);
  assert.deepStrictEqual(fs.readFileSync(receiptPath), beforeReceipt);
});

test('generated marketplace package exposes the remediation executable without a source checkout', () => {
  const fixture = syncedWhileInactive('physical-package');
  const foreignTarget = path.join(fixture.root, 'foreign-skill');
  fs.mkdirSync(foreignTarget, { recursive: true });
  const foreignLink = path.join(fixture.project, '.claude', 'skills', 'foreign-skill');
  fs.symlinkSync(foreignTarget, foreignLink);
  const beforeTrees = hostTrees(fixture.project);
  const receiptPath = path.join(fixture.project, '.agents', '.dhpk-installed.json');
  const packageRoot = path.join(fixture.root, 'marketplace-package');
  const generated = spawnSync(process.execPath, [
    path.join(REPO, 'scripts', 'ci', 'gen-claude-marketplace-package.js'), '--out', packageRoot,
  ], { cwd: REPO, encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(generated.status, 0, `${generated.stdout}\n${generated.stderr}`);
  const packageRemediation = path.join(packageRoot, 'scripts', 'claude-duplicate-remediation.js');
  assert.ok(fs.existsSync(packageRemediation), packageRemediation);
  const result = spawnSync(process.execPath, [packageRemediation, '--project-root', fixture.project, '--preview', '--json'], {
    encoding: 'utf8', env: fixture.env, timeout: 60000,
  });
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.strictEqual(JSON.parse(result.stdout).state, 'PREVIEW');
  const applied = spawnSync(process.execPath, [packageRemediation, '--project-root', fixture.project, '--apply', '--json'], {
    encoding: 'utf8', env: fixture.env, timeout: 60000,
  });
  assert.strictEqual(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  assert.strictEqual(fs.existsSync(path.join(fixture.project, '.claude', 'skills', 'flow-guide')), false);
  assert.strictEqual(fs.readlinkSync(foreignLink), foreignTarget);
  const afterTrees = hostTrees(fixture.project);
  for (const relative of ['.agents/skills', '.codex', '.cursor', '.agy']) assert.deepStrictEqual(afterTrees[relative], beforeTrees[relative]);
  const validation = publisher.validateRelocatableAgentsSkillsProjection({ projectRoot: fixture.project });
  assert.strictEqual(validation.ok, true, JSON.stringify(validation));
  assert.notDeepStrictEqual(fs.readFileSync(receiptPath), Buffer.alloc(0));
});

test('package remediation apply refuses a retargeted receipt-owned link without changing the receipt', () => {
  const fixture = syncedWhileInactive('package-retargeted');
  const receiptPath = path.join(fixture.project, '.agents', '.dhpk-installed.json');
  const beforeReceipt = fs.readFileSync(receiptPath);
  const linkPath = path.join(fixture.project, '.claude', 'skills', 'flow-guide');
  fs.unlinkSync(linkPath);
  fs.symlinkSync(path.join(fixture.project, 'foreign'), linkPath);
  const result = spawnSync(process.execPath, [REMEDIATION, '--project-root', fixture.project, '--apply', '--json'], {
    encoding: 'utf8', env: fixture.env, timeout: 60000,
  });
  assert.notStrictEqual(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.ok, false);
  assert.match(JSON.stringify(report), /MANAGED_CONTENT|INVALID|BLOCKED/i);
  assert.deepStrictEqual(fs.readFileSync(receiptPath), beforeReceipt);
  assert.strictEqual(fs.readlinkSync(linkPath), path.join(fixture.project, 'foreign'));
});

test('package remediation preview refuses an unsupported projection journal without touching it', () => {
  const fixture = syncedWhileInactive('package-pending-journal');
  const journalPath = path.join(fixture.project, '.agents', '.dhpk-installed.transaction.json');
  const journal = Buffer.from('{"schema":"pending-test"}\n');
  fs.writeFileSync(journalPath, journal);
  const receiptPath = path.join(fixture.project, '.agents', '.dhpk-installed.json');
  const beforeReceipt = fs.readFileSync(receiptPath);
  const result = spawnSync(process.execPath, [REMEDIATION, '--project-root', fixture.project, '--preview', '--json'], {
    encoding: 'utf8', env: fixture.env, timeout: 60000,
  });
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stdout, /PENDING_PROJECTION_JOURNAL|BLOCKED/);
  assert.deepStrictEqual(fs.readFileSync(journalPath), journal);
  assert.deepStrictEqual(fs.readFileSync(receiptPath), beforeReceipt);
});

test('package remediation preview leaves a real pending journal and its effects untouched', () => {
  const fixture = syncedWhileInactive('package-real-journal');
  assert.strictEqual(crashClaudeWithdrawalAt(fixture, 2), true);
  const journalPath = path.join(fixture.project, '.agents', '.dhpk-installed.transaction.json');
  assert.ok(fs.existsSync(journalPath), 'crash must leave a journal');
  const before = snapshotTree(path.join(fixture.project, '.agents'));
  const beforeClaude = snapshotTree(path.join(fixture.project, '.claude'));
  const result = spawnSync(process.execPath, [REMEDIATION, '--project-root', fixture.project, '--preview', '--json'], {
    encoding: 'utf8', env: fixture.env, timeout: 60000,
  });
  assert.strictEqual(result.status, 2, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.state, 'BLOCKED');
  assert.strictEqual(report.code, 'PENDING_PROJECTION_JOURNAL');
  assert.deepStrictEqual(snapshotTree(path.join(fixture.project, '.agents')), before);
  assert.deepStrictEqual(snapshotTree(path.join(fixture.project, '.claude')), beforeClaude);
});

test('withdrawal preview selects receipt-owned candidates and writes nothing', () => {
  const fixture = syncedWhileInactive('withdrawal-preview-api');
  const before = hostTrees(fixture.project);
  const beforeClaude = snapshotTree(path.join(fixture.project, '.claude'));
  const preview = publisher.previewClaudePluginBindingWithdrawal({
    projectRoot: fixture.project, stableIds: ['flow-guide', 'not-installed'],
  });
  assert.strictEqual(preview.ok, true, JSON.stringify(preview.errors));
  assert.deepStrictEqual(preview.candidates, [{ stableId: 'flow-guide', path: '.claude/skills/flow-guide' }]);
  assert.deepStrictEqual(hostTrees(fixture.project), before);
  assert.deepStrictEqual(snapshotTree(path.join(fixture.project, '.claude')), beforeClaude);
});

test('withdrawal preview refuses a real pending journal without recovering it', () => {
  const fixture = syncedWhileInactive('withdrawal-preview-journal');
  assert.strictEqual(crashClaudeWithdrawalAt(fixture, 2), true);
  const before = snapshotTree(path.join(fixture.project, '.agents'));
  const beforeClaude = snapshotTree(path.join(fixture.project, '.claude'));
  assert.throws(
    () => publisher.previewClaudePluginBindingWithdrawal({ projectRoot: fixture.project, stableIds: ['flow-guide'] }),
    (error) => error.projectionCode === 'PENDING_PROJECTION_JOURNAL',
  );
  assert.deepStrictEqual(snapshotTree(path.join(fixture.project, '.agents')), before);
  assert.deepStrictEqual(snapshotTree(path.join(fixture.project, '.claude')), beforeClaude);
});

test('package remediation apply output omits the receipt body', () => {
  const fixture = syncedWhileInactive('package-apply-output');
  const result = spawnSync(process.execPath, [REMEDIATION, '--project-root', fixture.project, '--apply', '--json'], {
    encoding: 'utf8', env: fixture.env, timeout: 60000,
  });
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.state, 'UPDATED');
  assert.deepStrictEqual(report.withdrawnPaths, ['.claude/skills/flow-guide']);
  assert.strictEqual(report.receipt, undefined);
});

test('targeted withdrawal recovers to a valid receipt from a crash at every step', () => {
  for (let step = 1; step <= 20; step += 1) {
    const fixture = syncedWhileInactive(`package-crash-step-${step}`);
    const binding = path.join(fixture.project, '.claude', 'skills', 'flow-guide');
    const originalTarget = fs.readlinkSync(binding);
    if (!crashClaudeWithdrawalAt(fixture, step)) break;
    publisher.recoverAgentsSkillsProjection({ projectRoot: fixture.project });
    assert.strictEqual(fs.existsSync(path.join(fixture.project, '.agents', '.dhpk-installed.transaction.json')), false, `step ${step}`);
    const validation = publisher.validateRelocatableAgentsSkillsProjection({ projectRoot: fixture.project });
    assert.strictEqual(validation.ok, true, `step ${step}: ${JSON.stringify(validation)}`);
    const receipt = JSON.parse(fs.readFileSync(path.join(fixture.project, '.agents', '.dhpk-installed.json'), 'utf8'));
    const flagged = receipt.entries.some((entry) => entry.stableId === 'flow-guide' && entry.claudePluginProvided === true);
    const linked = fs.existsSync(binding) || (() => { try { fs.readlinkSync(binding); return true; } catch { return false; } })();
    assert.strictEqual(linked, !flagged, `step ${step}: receipt flag and binding disagree`);
    if (linked) assert.strictEqual(fs.readlinkSync(binding), originalTarget, `step ${step}`);
  }
});

test('targeted withdrawal crash recovery leaves a valid receipt and no mixed bindings', () => {
  const fixture = syncedWhileInactive('package-crash-recovery');
  let crashed = false;
  assert.throws(() => publisher.withdrawClaudePluginBindings({
    projectRoot: fixture.project,
    stableIds: ['flow-guide'],
    pluginProvision: TEST_PLUGIN_PROVISION,
    afterStep: { after: (step) => {
      if (step === 1) {
        crashed = true;
        throw new publisher.__testing.SimulatedCrash(step);
      }
    } },
  }), (error) => error instanceof publisher.__testing.SimulatedCrash);
  assert.strictEqual(crashed, true);
  publisher.recoverAgentsSkillsProjection({ projectRoot: fixture.project });
  assert.strictEqual(fs.existsSync(path.join(fixture.project, '.agents', '.dhpk-installed.transaction.json')), false);
  const validation = publisher.validateRelocatableAgentsSkillsProjection({ projectRoot: fixture.project });
  assert.strictEqual(validation.ok, true, JSON.stringify(validation));
  const binding = path.join(fixture.project, '.claude', 'skills', 'flow-guide');
  if (fs.existsSync(binding)) assert.strictEqual(fs.readlinkSync(binding).includes('claude-skills'), true);
});

test('status gives manual remediation naming both paths for an unmanaged same-name skill beside a plugin skill', () => {
  const fixture = pluginFixture('manual-unmanaged');
  const own = writeSkill(path.join(fixture.project, '.claude', 'skills'), 'flow-guide');
  const claude = status(fixture).surfaces.claude;
  assert.strictEqual(duplicateDiagnostics(claude).length, 1);
  const manual = claude.remediation.filter((entry) => /more than once|overlapping plugins/.test(entry.summary));
  assert.strictEqual(manual.length, 1, JSON.stringify(claude.remediation));
  assert.strictEqual(manual[0].command, null);
  assert.ok(manual[0].summary.includes(own), manual[0].summary);
  assert.ok(manual[0].summary.includes(path.join(fixture.root, 'plugin', 'skills', 'flow-guide')), manual[0].summary);
  assert.ok(!claude.remediation.some((entry) => entry.kind === 'update'));
});

test('status gives no duplicate remediation when the plugin is absent', () => {
  const fixture = syncedWhileInactive('plugin-absent');
  fs.rmSync(path.join(fixture.home, '.claude', 'plugins', 'installed_plugins.json'));
  const claude = status(fixture).surfaces.claude;
  assert.deepStrictEqual(duplicateDiagnostics(claude), []);
  assert.deepStrictEqual(claude.remediation, []);
});

test('status points the update remediation at the recovery steps when the plugin catalog is unreadable', () => {
  const fixture = syncedWhileInactive('catalog-missing');
  fs.rmSync(path.join(fixture.root, 'plugin', 'provenance.json'));
  const update = status(fixture).surfaces.claude.remediation.find((entry) => entry.kind === 'update');
  assert.ok(update);
  assert.match(update.summary, /CLAUDE_PLUGIN_STATE_UNKNOWN/);
  assert.match(update.summary, /platform-installation\.md/);
  assert.match(update.summary, /0\.69\.0/);
});

test('status gives manual remediation to disable one plugin when two plugin families provide a skill', () => {
  const fixture = pluginFixture('two-plugins');
  const lite = path.join(fixture.root, 'lite-plugin');
  writeSkill(path.join(lite, 'skills'), 'flow-guide');
  writeJson(path.join(fixture.home, '.claude', 'settings.json'), {
    enabledPlugins: { 'dhpk@dhpk': true, 'dhpk-lite@claude-plugins-official': true },
  });
  writeJson(path.join(fixture.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [{ scope: 'user', installPath: path.join(fixture.root, 'plugin'), version: '1.0.0' }],
      'dhpk-lite@claude-plugins-official': [{ scope: 'user', installPath: lite, version: '1.0.0' }],
    },
  });
  const claude = status(fixture).surfaces.claude;
  const manual = claude.remediation.filter((entry) => /more than once|overlapping plugins/.test(entry.summary));
  assert.strictEqual(manual.length, 1, JSON.stringify(claude.remediation));
  assert.strictEqual(manual[0].command, null);
  assert.match(manual[0].summary, /disable/i);
  assert.match(manual[0].summary, /dhpk@dhpk/);
  assert.match(manual[0].summary, /dhpk-lite@claude-plugins-official/);
});

test('status reports version drift, not a duplicate, for one plugin installed at two scopes', () => {
  const fixture = pluginFixture('two-scope');
  const projectPlugin = path.join(fixture.root, 'project-plugin');
  writeSkill(path.join(projectPlugin, 'skills'), 'flow-guide');
  writeJson(path.join(fixture.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [
        { scope: 'user', installPath: path.join(fixture.root, 'plugin'), version: '1.0.0' },
        { scope: 'project', projectPath: fixture.project, installPath: projectPlugin, version: '2.0.0' },
      ],
    },
  });
  const claude = status(fixture).surfaces.claude;
  assert.ok(claude.diagnostics.some((diagnostic) => diagnostic.code === 'VERSION_DRIFT'), JSON.stringify(claude.diagnostics));
  assert.deepStrictEqual(duplicateDiagnostics(claude), []);
  assert.ok(!claude.remediation.some((entry) => /disable/i.test(entry.summary)), JSON.stringify(claude.remediation));
});

test('the single-surface claude report carries the same remediation as the aggregated result', () => {
  const fixture = syncedWhileInactive('single-surface');
  const all = status(fixture);
  const single = status(fixture, ['claude', 'status']);
  assert.deepStrictEqual(single.surfaces.claude.remediation, all.surfaces.claude.remediation);
  assert.deepStrictEqual(single.remediation, all.surfaces.claude.remediation);
});

test('package remediation preview succeeds for a portable-core plugin package', () => {
  const fixture = syncedWhileInactive('portable-core-preview');
  const portablePlugin = path.join(fixture.root, 'portable-plugin');
  const files = buildPackageFiles({ root: REPO, version: '1.0.0' });
  for (const [relative, entry] of files) {
    const target = path.join(portablePlugin, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.content, { mode: entry.mode });
  }
  writeJson(fixture.env.FAKE_PAYLOAD, [{
    id: 'dhpk@dhpk',
    version: '1.0.0',
    scope: 'user',
    enabled: true,
    installPath: portablePlugin,
  }]);
  const result = spawnSync(process.execPath, [REMEDIATION, '--project-root', fixture.project, '--preview', '--json'], {
    encoding: 'utf8', env: fixture.env, timeout: 60000,
  });
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.ok, true);
  assert.strictEqual(report.state, 'PREVIEW');
  assert.ok(report.withdrawnPaths.includes('.claude/skills/flow-guide'));
});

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

run('dhpk-install-status-claude-duplicate-remediation');
