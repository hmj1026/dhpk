'use strict';

// Running a Claude duplicate remediation: the update command that `status`
// (scripts/lib/dhpk-install-status.js) gives, the package remediation
// executable, and the receipt-owned binding withdrawal under it.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { buildPackageFiles } = require('../scripts/build/build');
const { snapshotTree } = require('./_lib/snapshot-tree');
const publisher = require('../scripts/lib/project-agent-projection-publisher');
const {
  REPO, REMEDIATION, writeJson, status, duplicateDiagnostics, syncedWhileInactive,
  TEST_PLUGIN_PROVISION, crashClaudeWithdrawalAt,
} = require('./_lib/claude-plugin-fixture');

function hostTrees(project) {
  const trees = {};
  for (const relative of ['.agents/skills', '.codex', '.cursor', '.agy']) {
    const target = path.join(project, relative);
    if (fs.existsSync(target)) trees[relative] = snapshotTree(target);
  }
  return trees;
}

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

run('dhpk-install-claude-duplicate-remediation-run');
