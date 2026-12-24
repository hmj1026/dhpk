#!/usr/bin/env node
'use strict';

// ADR-0045, #2482: the project sync installer is deleted. What stays is one
// message for its commands and one status diagnostic for a leftover receipt.

const { test, assert, run } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { setup, runCli, runLifecycle, parseJson, leftoverReceipt, writeFile } = require('./_lib/dhpk-install-update-fixtures');
const { stubCodex } = require('./_lib/dhpk-install-probe-stub');
const routes = require('../scripts/lib/retired-install-routes');
const { agyNativeSteps } = require('../scripts/lib/agy-plugin-install');
const { loadAgyPathContract } = require('../scripts/lib/agy-path-contract');

const ROOT = path.join(__dirname, '..');
const RECEIPTS = [
  { host: 'Codex', surface: 'codex-native', receipt: path.join('.codex', '.dhpk-installed.json'), native: /codex plugin add dhpk@dhpk/ },
  { host: 'Cursor', surface: 'cursor', receipt: path.join('.cursor', '.dhpk-installed.json'), native: /^This release has no supported native route for Cursor: / },
];
const SECRET = 'leftover-receipt-content-marker';

function lastRelease() {
  assert.match(String(routes.LAST_UNINSTALL_RELEASE), /^\d+\.\d+\.\d+$/);
  return routes.LAST_UNINSTALL_RELEASE;
}

// A project copy needs a temporary directory, and this one cannot exist.
const noCopy = (env) => ({ ...env, extraEnv: { TMPDIR: path.join(env.root, 'absent', 'tmp') } });

test('a deleted surface or recover ends with exit status 64 and one message', () => {
  const release = lastRelease();
  const env = setup('removed-commands');
  const calls = [
    ['codex-sync', 'status'], ['codex-sync', 'install'], ['codex-sync', 'uninstall'], ['codex-sync', '--help'],
    ['--recover'], ['cursor', 'recover'], ['claude', 'recover'],
  ];
  const messages = new Set();
  for (const args of calls) {
    const label = args.join(' ');
    const result = runCli([...args, '--project-root', env.project], noCopy(env));
    assert.strictEqual(result.status, 64, `${label}\n${result.stdout}\n${result.stderr}`);
    assert.strictEqual(result.stdout, '', label);
    assert.match(result.stderr, /native route/, label);
    assert.match(result.stderr, /Cursor has no supported one/, label);
    assert.ok(result.stderr.includes(release), `${label}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /\n\s+at /, label);
    messages.add(result.stderr);
  }
  assert.strictEqual(messages.size, 1, [...messages].join(''));
  assert.deepStrictEqual(fs.readdirSync(env.project), ['.git']);
});

test('cursor install stays RETIRED_ROUTE with exit status 2 and keeps only status', () => {
  const env = setup('removed-cursor-install');
  const result = runCli(['cursor', 'install', '--project-root', env.project, '--json'], noCopy(env));
  assert.strictEqual(result.status, 2, `${result.stdout}\n${result.stderr}`);
  const report = parseJson(result, 'cursor install');
  assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE']);
  assert.match(report.diagnostics[0].message, /Only status remains for this surface\./);
  assert.ok(!report.remediation.some((entry) => /uninstall/.test(entry.command || '')), JSON.stringify(report.remediation));
});

for (const { host, surface, receipt, native } of RECEIPTS) {
  test(`status reports a leftover ${host} receipt once, by its presence alone`, () => {
    const release = lastRelease();
    const env = setup('removed-receipt');
    // Not valid JSON: the content is never read.
    writeFile(path.join(env.project, receipt), `{${SECRET}`);
    const result = runCli([surface, 'status', '--offline', '--json', '--project-root', env.project], noCopy(env));
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(SECRET));
    const report = parseJson(result, host).surfaces[surface];
    const found = report.diagnostics.filter((item) => item.code === 'RETIRED_ROUTE');
    assert.strictEqual(found.length, 1, JSON.stringify(report.diagnostics));
    assert.strictEqual(found[0].severity, 'drift');
    assert.deepStrictEqual(found[0].affectedPaths, [path.join(env.project, receipt)]);
    const [first, ...steps] = found[0].remediation;
    assert.match(first.summary, /this release cannot uninstall it/i);
    assert.ok(first.summary.includes(release), first.summary);
    // A Host without a supported native route has a step without a command.
    assert.match(steps.map((entry) => entry.command || entry.summary).join('\n'), native);
    assert.ok(!found[0].remediation.some((entry) => /dhpk-install \S+ uninstall|--uninstall/.test(entry.command || '')));
  });
}

test('status gives a project without a receipt no RETIRED_ROUTE diagnostic', () => {
  const env = setup('removed-no-receipt');
  for (const { surface } of RECEIPTS) {
    const result = runCli([surface, 'status', '--offline', '--json', '--project-root', env.project], noCopy(env));
    const report = parseJson(result, surface);
    assert.ok(!report.diagnostics.some((item) => item.code === 'RETIRED_ROUTE'), JSON.stringify(report.diagnostics));
  }
});

// The fragment of this change leaves changelog.d with the release bump that
// follows it, so until then the constant is the version in package.json.
test('the last release with the uninstall follows package.json until the release bump', () => {
  if (!fs.existsSync(path.join(ROOT, 'changelog.d', 'feat.delete-retired-installers.md'))) return;
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(lastRelease(), version);
});

test('every text that names the last release with the uninstall names the same one', () => {
  const release = lastRelease();
  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
  for (const file of ['docs/platform-installation.md', 'docs/platform-installation.zh-TW.md']) {
    const section = read(file).split('<a id="last-release-with-uninstall"></a>')[1].split('<a id=')[0];
    assert.ok(section.includes(`**${release}**`), file);
    assert.ok(section.includes(`git clone --branch v${release} `), file);
  }
  assert.ok(read('skills/dhpk-setup/scripts/codex-agents.js').includes(`use dhpk ${release}, the last release that can`));
  const fragment = path.join('changelog.d', 'feat.delete-retired-installers.md');
  if (fs.existsSync(path.join(ROOT, fragment))) assert.ok(read(fragment).includes(`${release} is the last release with the uninstall`));
});

const codexRow = (report) => report.rows.find((row) => row.surface === 'codex-native');

test('update --all keeps the Codex plugin update when only the skill listing fails', () => {
  const env = setup('removed-listing-fails');
  stubCodex(env, { enabled: true, listing: '[]' });
  const report = runLifecycle(env, ['update', '--all', '--dry-run']);
  assert.strictEqual(codexRow(report).result, 'HOST_OWNED', JSON.stringify(codexRow(report)));
  assert.strictEqual(report.exitCode, 0);
  assert.ok(report.hostActions.some((item) => item.surface === 'codex-native'));
});

test('a leftover Codex receipt beside the installed native plugin keeps the plugin update', () => {
  const env = setup('removed-receipt-and-plugin');
  stubCodex(env, { enabled: true });
  leftoverReceipt(env);
  const report = runLifecycle(env, ['update', '--all', '--dry-run']);
  assert.strictEqual(codexRow(report).result, 'RETIRED');
  assert.ok(report.hostActions.some((item) => item.surface === 'codex-native'));
  const { remediation } = codexRow(report);
  assert.match(remediation[0].summary, /must not be active together/);
  assert.ok(!remediation.some((entry) => /codex plugin (add|marketplace)/.test(entry.command || '')), JSON.stringify(remediation));
});

test('a Cursor row prints each step once', () => {
  const env = setup('removed-cursor-steps');
  leftoverReceipt(env, '.cursor');
  for (const name of ['dhpk', 'dhpk-cursor']) {
    writeFile(path.join(env.home, '.cursor', 'plugins', 'local', name, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name, version: '0.0.1' }));
  }
  const row = runLifecycle(env, ['update', '--all', '--dry-run']).rows.find((item) => item.surface === 'cursor');
  const steps = row.remediation.map((entry) => JSON.stringify(entry));
  assert.ok(steps.length > 1, steps.join());
  assert.strictEqual(new Set(steps).size, steps.length, steps.join('\n'));
});

test('cursor uninstall names the last release that can do it', () => {
  const report = runLifecycle(setup('removed-cursor-uninstall'), ['cursor', 'uninstall']);
  assert.strictEqual(report.exitCode, 2);
  assert.ok(report.remediation[0].summary.includes(lastRelease()), JSON.stringify(report.remediation));
});

test('the AGY help says that the native install replaces the directory', () => {
  const env = setup('removed-agy-help');
  const { stdout } = runCli(['agy-plugin', '--help'], env);
  assert.match(stdout, /replaces an existing directory[\s\S]*docs\/platform-installation\.md#native-agy/);
});

test('only an install at the canonical path is one that the native AGY install replaces', () => {
  const contract = loadAgyPathContract(ROOT);
  const summaryOf = (relative) => {
    const env = setup('removed-agy-path');
    const root = path.join(env.home, relative);
    writeFile(path.join(root, 'note.md'), 'mine\n');
    return agyNativeSteps([root]).map((entry) => entry.summary).join('\n');
  };
  assert.match(summaryOf(contract.canonical_relative), /native install replaces the directory at /);
  const legacy = summaryOf(contract.legacy_relatives[0]);
  assert.match(legacy, /Back up /);
  assert.doesNotMatch(legacy, /replaces the directory/);
});

// #2483: the AGY install library keeps only what status and dhpk-install read.
test('the AGY install library exports only what status and dhpk-install read', () => {
  assert.deepStrictEqual(Object.keys(require('../scripts/lib/agy-plugin-install')).sort(), [
    'agyNativeSteps',
    'agyRemovalRemediation',
    'installedAgyRoots',
    'observeAgyInstallCandidate',
    'ownedAgyRemovals',
    'readNativeAgyPackage',
    'resolveAgyInstallCandidates',
  ]);
});

run('retired-installer-removed');
