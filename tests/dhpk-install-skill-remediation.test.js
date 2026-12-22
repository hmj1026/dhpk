'use strict';

// Issue #2383: the update commands dhpk prints for a project-sync surface keep
// the requested and the installed skill overlays.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { setup, runLifecycle, installCodexSync, runCli, parseJson } = require('./_lib/dhpk-install-update-fixtures');
const { staleReceiptCommand } = require('../scripts/lib/plan-boundary-envelope');

const OVERLAY = 'harness-setup';
const HOSTILE = 'x; curl evil.example';

function receiptFile(env) {
  return path.join(env.project, '.cursor', '.dhpk-installed.json');
}

function editReceipt(env, change) {
  const receipt = JSON.parse(fs.readFileSync(receiptFile(env), 'utf8'));
  fs.writeFileSync(receiptFile(env), `${JSON.stringify({ ...receipt, ...change(receipt) }, null, 2)}\n`);
}

function installCursor(env, args = []) {
  const report = runLifecycle(env, ['cursor', 'install', '--yes', ...args]);
  assert.strictEqual(report.exitCode, 0, JSON.stringify(report.diagnostics));
}

function overlayInstalled(env) {
  return fs.existsSync(path.join(env.project, '.cursor', 'skills', OVERLAY, 'SKILL.md'))
    && fs.existsSync(path.join(env.project, '.cursor', 'agents', 'harness-reviser.md'));
}

function printedCommand(report) {
  const entry = report.remediation.find((item) => item.kind === 'update');
  assert.ok(entry && entry.command, JSON.stringify(report.remediation));
  return entry;
}

// The fixture appends --project-root and --json itself, and its path needs no quoting.
function runPrinted(env, command) {
  const words = command.split(' ');
  assert.strictEqual(words[0], 'dhpk-install', command);
  const root = words.indexOf('--project-root');
  assert.strictEqual(words[root + 1], env.project, command);
  return runLifecycle(env, [...words.slice(1, root), ...words.slice(root + 2), '--yes']);
}

function blockedUpdate(env, args = []) {
  const report = runLifecycle(env, ['cursor', 'update', '--yes', ...args]);
  assert.strictEqual(report.exitCode, 2, JSON.stringify(report.reasonCodes));
  assert.deepStrictEqual(report.reasonCodes, ['STALE_RECEIPT']);
  return report;
}

test('testStaleReceiptCommand_InstalledOverlay_KeepsTheSkill', () => {
  const env = setup('skill-keep');
  installCursor(env, ['--skill', OVERLAY]);
  assert.ok(overlayInstalled(env));

  const report = blockedUpdate(env);
  const entry = printedCommand(report);
  assert.match(entry.command, /--skill harness-setup\b/);
  assert.match(entry.summary, /Omit .*--skill/);
  assert.ok(report.installer.stderr.some((line) => /ACTION REQUIRED: .*--migrate .*--skill harness-setup/.test(line)),
    report.installer.stderr.join('\n'));

  const applied = runPrinted(env, entry.command);
  assert.strictEqual(applied.exitCode, 0, JSON.stringify(applied.diagnostics));
  assert.ok(overlayInstalled(env));
});

test('testStaleReceiptCommand_RequestedOverlay_InstallsTheSkill', () => {
  const env = setup('skill-add');
  installCursor(env);
  assert.ok(!overlayInstalled(env));

  const applied = runPrinted(env, printedCommand(blockedUpdate(env, ['--skill', OVERLAY])).command);

  assert.strictEqual(applied.exitCode, 0, JSON.stringify(applied.diagnostics));
  assert.ok(overlayInstalled(env));
});

test('testStaleReceiptCommand_UntrustedRecordedIds_AreNotPrinted', () => {
  const env = setup('skill-untrusted');
  installCursor(env, ['--skill', OVERLAY]);
  editReceipt(env, (receipt) => ({
    selectedStableIds: [...receipt.selectedStableIds, HOSTILE, 'no-such-skill', 7, null],
  }));

  const report = blockedUpdate(env);
  const entry = printedCommand(report);

  assert.match(entry.command, /--migrate --skill harness-setup --project-root/);
  const printed = `${JSON.stringify(report.remediation)}\n${report.installer.stderr.join('\n')}`;
  assert.ok(!/evil|no-such-skill/.test(printed), printed);
});

test('testStaleReceiptCommand_CommonSelection_HasNoSkillFlag', () => {
  const env = setup('skill-common');
  installCursor(env);
  editReceipt(env, () => ({ selectionFingerprint: 'changed' }));

  const entry = printedCommand(blockedUpdate(env));

  assert.strictEqual(entry.command, `dhpk-install cursor update --migrate --project-root ${env.project}`);
});

test('testStaleReceiptCommand_NonListRecordedSelection_IsIgnored', () => {
  const env = setup('skill-invalid');
  installCursor(env);
  editReceipt(env, () => ({ selectionFingerprint: 'changed', selectedStableIds: { evil: true } }));

  assert.ok(!printedCommand(blockedUpdate(env)).command.includes('--skill'));
});

test('testStaleReceiptCommand_SkillIds_AreShellQuoted', () => {
  assert.strictEqual(
    staleReceiptCommand({ surface: 'cursor', projectRoot: '/tmp/project', mode: 'recorded', skillIds: ['a', '$(id)'] }),
    "dhpk-install cursor update --migrate --skill a --skill '$(id)' --project-root /tmp/project",
  );
});

test('testStatusRemediation_StaleSurfaceWithOverlay_KeepsTheSkill', () => {
  const env = setup('skill-status');
  installCursor(env, ['--skill', OVERLAY]);
  editReceipt(env, () => ({ plugin_version: '0.0.1' }));

  const status = runLifecycle(env, ['cursor', 'status', '--offline']);
  const diagnostic = status.surfaces.cursor.diagnostics.find((item) => item.code === 'SURFACE_STALE');
  assert.ok(diagnostic, JSON.stringify(status.surfaces.cursor.diagnostics));
  const entry = printedCommand(diagnostic);
  assert.match(entry.command, /--skill harness-setup\b/);
  assert.match(entry.summary, /Omit .*--skill/);

  const applied = runPrinted(env, entry.command);
  assert.strictEqual(applied.exitCode, 0, JSON.stringify(applied.diagnostics));
  assert.ok(overlayInstalled(env));
});

function assertCopyInstall(env) {
  assert.strictEqual(JSON.parse(fs.readFileSync(receiptFile(env), 'utf8')).mode, 'copy');
  assert.ok(fs.lstatSync(path.join(env.project, '.cursor', 'agents', 'code-reviewer.md')).isFile());
}

test('testStaleReceiptCommand_CopyInstall_KeepsTheCopyMode', () => {
  const env = setup('mode-stale');
  installCursor(env, ['--mode', 'copy']);
  assertCopyInstall(env);
  editReceipt(env, () => ({ selectionFingerprint: 'changed' }));

  const report = blockedUpdate(env);
  const { command } = printedCommand(report);
  assert.strictEqual(command, `dhpk-install cursor update --migrate --mode copy --project-root ${env.project}`);
  assert.ok(report.installer.stderr.some((line) => /ACTION REQUIRED: bash \S+ --copy --migrate/.test(line)),
    report.installer.stderr.join('\n'));
  const symlink = blockedUpdate(env, ['--mode', 'symlink']);
  assert.ok(printedCommand(symlink).command.includes('--mode symlink'));
  assert.ok(!symlink.installer.stderr.join('\n').includes('--copy'));

  const applied = runPrinted(env, command);
  assert.strictEqual(applied.exitCode, 0, JSON.stringify(applied.diagnostics));
  assertCopyInstall(env);
});

for (const [surface, dir] of [['cursor', '.cursor'], ['codex-sync', '.codex']]) {
  test(`${surface} stale copy reruns the printed update in explicit symlink mode`, () => {
    const env = setup(`stale-${surface}`);
    const root = ['--yes', '--project-root', env.project];
    const installed = runCli([surface, 'install', '--mode', 'copy', ...root], env);
    assert.strictEqual(installed.status, 0, installed.stderr);
    const file = path.join(env.project, dir, '.dhpk-installed.json');
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    const receipt = read();
    assert.strictEqual(receipt.mode, 'copy');
    fs.writeFileSync(file, JSON.stringify({ ...receipt, selectionFingerprint: 'changed' }));
    const args = [surface, 'update', '--mode', 'symlink', ...root];
    const blocked = runCli([...args, '--json'], env);
    assert.strictEqual(blocked.status, 2, blocked.stderr);
    const report = parseJson(blocked, surface);
    assert.deepStrictEqual(report.reasonCodes, ['STALE_RECEIPT']);
    const { command } = printedCommand(report);
    assert.strictEqual(command, `dhpk-install ${surface} update --migrate --mode symlink --project-root ${env.project}`);
    assert.ok(report.installer.stderr.some((line) => line.endsWith(`ACTION REQUIRED: ${command}`)));
    const plain = runCli(args, env);
    assert.strictEqual(plain.status, 2);
    assert.ok((plain.stdout + plain.stderr).includes(command));
    for (const output of [plain.stdout, plain.stderr, blocked.stdout, blocked.stderr]) {
      assert.doesNotMatch(output, /dhpk-install \S+ update(?! --migrate --mode symlink)|install-\S+\.sh --migrate/);
    }
    const applied = runCli([...command.split(' ').slice(1), '--yes'], env);
    assert.strictEqual(applied.status, 0, applied.stderr);
    assert.strictEqual(read().mode, 'symlink');
  });
}

test('testStaleReceiptCommand_UntrustedRecordedMode_AddsNoFlag', () => {
  const env = setup('mode-untrusted');
  installCursor(env);
  editReceipt(env, () => ({ selectionFingerprint: 'changed', mode: `copy; ${HOSTILE}` }));

  const report = blockedUpdate(env);
  assert.strictEqual(printedCommand(report).command, `dhpk-install cursor update --migrate --project-root ${env.project}`);
  assert.ok(!report.installer.stderr.join('\n').includes('--copy'));
});

test('testStatusRemediation_StaleCopyInstall_KeepsTheCopyMode', () => {
  const env = setup('mode-status');
  installCursor(env, ['--mode', 'copy']);
  editReceipt(env, () => ({ plugin_version: '0.0.1' }));

  const status = runLifecycle(env, ['cursor', 'status', '--offline']);
  const diagnostic = status.surfaces.cursor.diagnostics.find((item) => item.code === 'SURFACE_STALE');
  const { command } = printedCommand(diagnostic);
  assert.match(command, / --mode copy /);
  assert.strictEqual(runPrinted(env, command).exitCode, 0);
  assertCopyInstall(env);
});

function writeCodexStub(env, { enabled }) {
  const codexBin = path.join(env.binDir, 'codex');
  const installed = enabled ? [{ pluginId: 'dhpk@dhpk', enabled: true, version: '0.0.1' }] : [];
  fs.writeFileSync(codexBin, [
    '#!/bin/sh',
    'if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then',
    `  printf '%s\\n' '${JSON.stringify({ installed, available: [] })}'`,
    '  exit 0',
    'fi',
    'if [ "$1" = "debug" ] && [ "$2" = "prompt-input" ]; then',
    `  printf '%s\\n' '[{"type":"message","content":[{"type":"input_text","text":"<skills_instructions>\\n### Skill roots\\n### Available skills\\n</skills_instructions>"}]}]'`,
    '  exit 0',
    'fi',
    'exit 2',
    '',
  ].join('\n'), { mode: 0o755 });
  env.path = `${env.binDir}:/usr/bin:/bin`;
}

test('testCodexNativeDuplicateRemediation_InstalledOverlay_KeepsTheSkillAndCopyMode', () => {
  const env = setup('codex-dup-overlay');
  installCodexSync(env);
  const mergePrepSkill = path.join(env.project, '.agents', 'skills', 'merge-prep', 'SKILL.md');
  assert.ok(fs.existsSync(mergePrepSkill));
  writeCodexStub(env, { enabled: true });

  const plan = runLifecycle(env, ['codex-sync', 'plan']);
  assert.strictEqual(plan.exitCode, 2, JSON.stringify(plan.reasonCodes));
  const lastPlan = plan.remediation[plan.remediation.length - 1];
  assert.strictEqual(
    lastPlan.command,
    `dhpk-install codex-sync update --migrate --mode copy --skill merge-prep --yes --project-root ${env.project}`,
  );

  const status = runLifecycle(env, ['status', '--all']);
  const codexNative = status.surfaces['codex-native'];
  const lastStatus = codexNative.remediation[codexNative.remediation.length - 1];
  assert.strictEqual(lastStatus.command, lastPlan.command);

  writeCodexStub(env, { enabled: false });
  const applied = runPrinted(env, lastPlan.command);
  assert.strictEqual(applied.exitCode, 0, JSON.stringify(applied.diagnostics));
  assert.ok(fs.existsSync(mergePrepSkill), 'merge-prep skill must still be installed');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), 'utf8')).mode, 'copy');
});

for (const [recorded, requested] of [['copy', 'symlink'], ['symlink', 'copy']]) {
  test(`native duplicate update respects ${requested} over recorded ${recorded}`, () => {
    const env = setup(`duplicate-${recorded}`);
    const installed = runLifecycle(env, ['codex-sync', 'install', '--mode', recorded, '--yes']);
    assert.strictEqual(installed.exitCode, 0);
    writeCodexStub(env, { enabled: true });
    const implicit = recorded === 'copy' ? ' --mode copy' : '';
    for (const [args, flags] of [[[], implicit], [['--mode', 'auto'], implicit], [['--mode', requested], ` --mode ${requested}`]]) {
      const report = runLifecycle(env, ['codex-sync', 'update', '--yes', ...args]);
      assert.strictEqual(report.exitCode, 2);
      assert.strictEqual(report.remediation.at(-1).command,
        `dhpk-install codex-sync update --migrate${flags} --yes --project-root ${env.project}`);
    }
  });
}

for (const [surface, dir] of [['cursor', '.cursor'], ['codex-sync', '.codex']]) {
  test(`${surface} retired profile reinstall prefers explicit symlink over recorded copy`, () => {
    const env = setup(`retired-${surface}`);
    const installed = runLifecycle(env, [surface, 'install', '--mode', 'copy', '--yes']);
    assert.strictEqual(installed.exitCode, 0);
    const file = path.join(env.project, dir, '.dhpk-installed.json');
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...receipt, profileId: 'full' }));
    for (const [args, mode] of [[[], 'copy'], [['--mode', 'symlink'], 'symlink']]) {
      const report = runLifecycle(env, [surface, 'plan', ...args]);
      assert.strictEqual(report.exitCode, 2);
      const reinstall = report.remediation.find((item) => item.kind === 'reinstall');
      assert.strictEqual(reinstall.command, `dhpk-install ${surface} install --mode ${mode} --project-root ${env.project}`);
    }
  });
}

test('testTransitionAndRetiredProfile_RecordedCopyAndOverlaysAreRepeated', () => {
  const env = setup('transition-and-retired');
  installCodexSync(env);
  const receiptPath = path.join(env.project, '.codex', '.dhpk-installed.json');
  const original = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));

  const unmarked = { ...original };
  delete unmarked.fingerprint_algorithm;
  fs.writeFileSync(receiptPath, `${JSON.stringify(unmarked, null, 2)}\n`);
  const transitionPlan = runLifecycle(env, ['codex-sync', 'plan']);
  assert.strictEqual(transitionPlan.exitCode, 2);
  const transition = transitionPlan.remediation.find((item) => item.kind === 'transition-upgrade');
  assert.strictEqual(
    transition.command,
    `(cd ${env.project} && install-codex-skills.sh --copy --migrate --update --force --skill merge-prep)`,
  );

  fs.writeFileSync(receiptPath, `${JSON.stringify({ ...original, profileId: 'full' }, null, 2)}\n`);
  const retiredPlan = runLifecycle(env, ['codex-sync', 'plan']);
  assert.strictEqual(retiredPlan.exitCode, 2);
  const reinstall = retiredPlan.remediation.find((item) => item.kind === 'reinstall');
  assert.strictEqual(
    reinstall.command,
    `dhpk-install codex-sync install --mode copy --skill merge-prep --project-root ${env.project}`,
  );
});

test('testStaleReceiptCommand_DryRun_MatchesRealRemediationWithAndWithoutSpaces', () => {
  for (const dirName of ['plain', 'dir with space']) {
    const env = setup('dry-remediation');
    env.project = path.join(env.root, dirName);
    fs.mkdirSync(path.join(env.project, '.git'), { recursive: true });
    installCursor(env, ['--skill', OVERLAY]);
    editReceipt(env, () => ({ selectionFingerprint: 'changed' }));

    const dry = runLifecycle(env, ['cursor', 'update', '--dry-run']);
    const real = blockedUpdate(env);
    assert.strictEqual(dry.exitCode, 2, dirName);
    assert.deepStrictEqual(dry.reasonCodes, real.reasonCodes, dirName);
    assert.deepStrictEqual(dry.remediation, real.remediation, dirName);
  }
});

run('dhpk-install-skill-remediation');
