'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const { consumerVerifyReport, formatConsumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');
const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function inspectClaude({ registryVersion, cliVersion, folderVersion, broken, failed }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-version-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const installPath = path.join(home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', registryVersion || 'none');
  const folderPath = folderVersion === undefined ? null : path.join(root, 'dist', 'plugin');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  if (folderPath) fs.mkdirSync(folderPath, { recursive: true });

  if (registryVersion !== null) {
    writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: { 'dhpk@dhpk': [{ scope: 'user', version: registryVersion, installPath }] },
    });
  }
  const cliRecord = { id: 'dhpk@dhpk', scope: 'user', version: cliVersion, installPath };
  if (folderPath) {
    cliRecord.readFromFolder = folderPath;
    cliRecord.folderVersion = folderVersion;
  }
  if (broken) fs.writeFileSync(path.join(home, '.claude/plugins/installed_plugins.json'), '{');
  const payload = JSON.stringify({ plugins: registryVersion === null || cliVersion === undefined ? [] : [cliRecord] });
  const listing = folderPath ? `dhpk@dhpk\nVersion: ${folderVersion}\nRead from: ${folderPath}\nScope: user` : '';
  const fakeClaude = path.join(bin, 'claude');
  fs.writeFileSync(fakeClaude, `#!/bin/sh
if [ "$3" = "--json" ]; then
  ${failed ? 'exit 1' : 'echo "$JSON_LIST"'}
else
  echo "$TEXT_LIST"
fi
`);
  fs.chmodSync(fakeClaude, 0o755);

  try {
    const result = spawnSync(process.execPath, [CLI, 'claude', 'status', '--project-root', project, '--json'], {
      cwd: project,
      encoding: 'utf8',
      timeout: 10000,
      env: { JSON_LIST: payload, TEXT_LIST: listing, HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    assert.strictEqual(result.error, undefined, result.stderr);
    assert.strictEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('statusClaudeVersionDrift_ReportsSourcesAndClassifiesFolderCurrentAsRegistryBehind', () => {
  const report = inspectClaude({ registryVersion: '0.102.0', cliVersion: '0.102.0', folderVersion: SOURCE_VERSION });
  const diagnostic = report.diagnostics.find(({ code }) => code === 'VERSION_DRIFT');
  assert.ok(diagnostic, JSON.stringify(report.diagnostics));
  const verify = consumerVerifyReport(report, { upgradePlan: true });
  assert.strictEqual(verify.exitCode, 0, JSON.stringify(verify.classified));
  assert.strictEqual(verify.structural.verdict, 'CURRENT');
  assert.deepStrictEqual(verify.structural.reasonCodes, []);
  assert.strictEqual(verify.classified.pendingConsumerActions.length, 1);
  assert.strictEqual(verify.classified.pendingConsumerActions[0].actionOwner, 'consumer');
  assert.match(formatConsumerVerifyReport(verify), /pendingConsumerActions [(]1[)]:[\s\S]*marketplace update dhpk/);
  assert.ok(verify.upgradePlan.steps.some(step => step.hostSide));
  assert.ok(diagnostic.message.includes(`source ${SOURCE_VERSION}`));
  assert.strictEqual(diagnostic.driftKind, 'REGISTRY_BEHIND_FOLDER');
  assert.deepStrictEqual(diagnostic.versionSources, [
    { source: 'registry', version: '0.102.0', path: diagnostic.versionSources[0].path },
    { source: 'CLI install path', version: '0.102.0', path: diagnostic.versionSources[1].path },
    { source: 'folder', version: SOURCE_VERSION, path: diagnostic.versionSources[2].path },
  ]);
  for (const { version, path: sourcePath } of diagnostic.versionSources) {
    assert.ok(diagnostic.message.includes(version));
    assert.ok(diagnostic.message.includes(sourcePath));
  }
});

test('statusClaudeVersionDrift_ReportsStaleCacheWithoutFolderEvidence', () => {
  const report = inspectClaude({ registryVersion: '0.102.0', cliVersion: '0.102.0' });
  const diagnostic = report.diagnostics.find(({ code }) => code === 'VERSION_DRIFT');
  assert.ok(diagnostic, JSON.stringify(report.diagnostics));
  assert.ok(diagnostic.message.includes(`source ${SOURCE_VERSION}`));
  assert.strictEqual(diagnostic.driftKind, 'STALE_CACHE');
  const verify = consumerVerifyReport(report);
  assert.strictEqual(verify.exitCode, 1);
  assert.strictEqual(verify.classified.upgradeRequired[0].actionOwner, 'consumer');
});

test('statusClaudeVersionDrift_ReportsStaleCacheWhenFolderIsBehindSource', () => {
  const report = inspectClaude({ registryVersion: '0.102.0', cliVersion: '0.102.0', folderVersion: '0.102.0' });
  const diagnostic = report.diagnostics.find(({ code }) => code === 'VERSION_DRIFT');
  assert.ok(diagnostic, JSON.stringify(report.diagnostics));
  assert.strictEqual(diagnostic.driftKind, 'STALE_CACHE');
  const verify = consumerVerifyReport(report);
  assert.strictEqual(verify.exitCode, 1);
  assert.strictEqual(verify.classified.upgradeRequired[0].actionOwner, 'consumer');
});

test('statusClaudeVersionDrift_NonStringVersionDoesNotClaimRegistryBehindFolder', () => {
  const report = inspectClaude({ registryVersion: '0.102.0', cliVersion: 102, folderVersion: SOURCE_VERSION });
  const diagnostic = report.diagnostics.find(({ code }) => code === 'VERSION_DRIFT');
  assert.ok(diagnostic, JSON.stringify(report.diagnostics));
  assert.strictEqual(diagnostic.driftKind, 'STALE_CACHE');
  const verify = consumerVerifyReport(report);
  assert.strictEqual(verify.exitCode, 1);
  assert.strictEqual(verify.classified.upgradeRequired[0].actionOwner, 'consumer');
  assert.strictEqual(diagnostic.versionSources.find(({ source }) => source === 'CLI install path').version, null);
});

test('absence, invalid registry and failed JSON probe retain their severity', () => {
  assert.strictEqual(inspectClaude({ registryVersion: null }).surfaces.claude.state, 'ABSENT');
  const invalid = inspectClaude({ registryVersion: '0.102.0', broken: true });
  assert.ok(invalid.diagnostics.some(d => d.code === 'INVALID_CLAUDE_REGISTRY' && d.message.includes('JSON')));
  const failed = inspectClaude({ registryVersion: '0.102.0', failed: true });
  assert.ok(failed.diagnostics.some(d => d.code === 'CLAUDE_JSON_PROBE_FAILED'));
  assert.ok(failed.diagnostics.some(d => d.driftKind === 'STALE_CACHE'));
  assert.strictEqual(consumerVerifyReport(failed).exitCode, 2);
});

for (const [name, versions] of [
  ['registry alone', { registryVersion: '99.0.0' }],
  ['loaded folder', { registryVersion: SOURCE_VERSION, cliVersion: SOURCE_VERSION, folderVersion: '99.0.0' }],
]) {
  test(`newer Claude version from ${name} requires updating the checkout`, () => {
    const status = inspectClaude(versions);
    const verify = consumerVerifyReport(status, { upgradePlan: true });
    assert.strictEqual(verify.exitCode, 1);
    const finding = verify.classified.upgradeRequired.find(item => item.code === 'VERSION_DRIFT');
    assert.strictEqual(finding.driftKind, 'NEWER_THAN_SOURCE');
    assert.strictEqual(finding.severity, 'drift');
    assert.strictEqual(finding.actionOwner, 'consumer');
    assert.ok(finding.message.includes(`source ${SOURCE_VERSION}`));
    assert.match(finding.message, /update the dhpk source checkout/i);
    assert.doesNotMatch(finding.message, /disagrees across sources/);
    assert.match(finding.remediation[0].summary, /update the dhpk source checkout/i);
    assert.doesNotMatch(JSON.stringify([finding, verify.upgradePlan]), /marketplace update/);
  });
}

run('dhpk-install-claude-version-drift');
