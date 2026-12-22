'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { SOURCE_VERSION, setup, runLifecycle, installCodexSync } = require('./_lib/dhpk-install-update-fixtures');

const COUNT_ONLY = /project installation is stale \(updates=\d+, missing=\d+, retired=\d+(; missing paths=[^)]*)?\)$/;

const SURFACES = [
  { surface: 'codex-sync', hostDir: '.codex', install: installCodexSync },
  {
    surface: 'cursor',
    hostDir: '.cursor',
    install(env) {
      const result = runLifecycle(env, ['cursor', 'install', '--mode', 'copy', '--offline', '--yes']);
      assert.strictEqual(result.exitCode, 0, JSON.stringify(result.diagnostics));
    },
  },
];

function rewriteReceipt(env, hostDir, changes) {
  const file = path.join(env.project, hostDir, '.dhpk-installed.json');
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, `${JSON.stringify({ ...receipt, ...changes }, null, 2)}\n`);
}

function staleStatus(env, surface) {
  const report = runLifecycle(env, [surface, 'status', '--strict', '--offline']);
  const surfaceReport = report.surfaces[surface];
  const diagnostic = surfaceReport.diagnostics.find((entry) => entry.code === 'SURFACE_STALE');
  assert.ok(diagnostic, JSON.stringify(surfaceReport.diagnostics));
  return { exitCode: report.exitCode, surfaceReport, diagnostic };
}

function assertUnchangedContract({ exitCode, surfaceReport, diagnostic }) {
  assert.strictEqual(exitCode, 1);
  assert.strictEqual(surfaceReport.state, 'STALE');
  assert.strictEqual(diagnostic.severity, 'drift');
  assert.strictEqual(diagnostic.code, 'SURFACE_STALE');
  assert.ok(diagnostic.remediation.length > 0, JSON.stringify(diagnostic));
}

for (const { surface, hostDir, install } of SURFACES) {
  test(`${surface}: a version-only stale receipt names the reasons and both versions`, () => {
    const env = setup(`reasons-${surface}`);
    install(env);
    rewriteReceipt(env, hostDir, { plugin_version: '0.0.1' });

    const status = staleStatus(env, surface);
    assertUnchangedContract(status);
    const { diagnostic } = status;
    assert.deepStrictEqual(diagnostic.affectedPaths, []);
    assert.ok(Array.isArray(diagnostic.reasons) && diagnostic.reasons.length > 0, JSON.stringify(diagnostic));
    for (const text of [diagnostic.message, diagnostic.reasons.join('\n')]) {
      assert.ok(text.includes('receipt plugin version differs from source'), text);
      assert.ok(text.includes('"0.0.1"'), text);
      assert.ok(text.includes(`"${SOURCE_VERSION}"`), text);
    }
  });
}

test('an over-long installed version with control characters is escaped and bounded', () => {
  const env = setup('reasons-untrusted');
  installCodexSync(env);
  rewriteReceipt(env, '.codex', { plugin_version: `9\n\u001b[31m\u009b\u202e${'x'.repeat(5000)}` });

  const status = staleStatus(env, 'codex-sync');
  assertUnchangedContract(status);
  const { message, reasons } = status.diagnostic;
  for (const text of [message, ...reasons]) {
    assert.ok(!/[\u0000-\u001f\u007f-\u009f\u202e]/.test(text), JSON.stringify(text));
  }
  assert.ok(message.includes('9\\n\\u001b[31m\\u009b\\u202e'), message);
  assert.ok(message.includes('(truncated)'), message);
  assert.ok(message.length < 1000, `message was not bounded: ${message.length}`);
});

test('missing entries keep their paths and the count-only message without a reasons field', () => {
  const env = setup('reasons-missing');
  installCodexSync(env);
  const relative = 'agents/architect.toml';
  fs.rmSync(path.join(env.project, '.codex', relative));

  const status = staleStatus(env, 'codex-sync');
  assertUnchangedContract(status);
  const { diagnostic } = status;
  assert.ok(diagnostic.message.includes(relative), diagnostic.message);
  assert.ok(diagnostic.affectedPaths.includes(relative), JSON.stringify(diagnostic.affectedPaths));
  assert.match(diagnostic.message, COUNT_ONLY);
  assert.strictEqual(Object.hasOwn(diagnostic, 'reasons'), false);
});

test('absent, empty or malformed plan reasons add nothing to the diagnostic', () => {
  const { staleReasons } = require('../scripts/lib/dhpk-install-status');
  for (const reasons of [undefined, null, 'text', {}, [], [1], ['ok', null], [{ reason: 'x' }]]) {
    assert.deepStrictEqual(staleReasons(reasons, '1.0.0', '2.0.0'), [], JSON.stringify(reasons));
  }
});

test('the number and length of plan reasons are bounded', () => {
  const { staleReasons } = require('../scripts/lib/dhpk-install-status');
  const input = Array.from({ length: 500 }, (_, index) => `reason ${index} ${'y'.repeat(1000)}`);
  const result = staleReasons(input, '1.0.0', '1.0.0');
  assert.strictEqual(result.length, 11);
  assert.strictEqual(result[10], '490 more reason(s) omitted');
  assert.ok(result.every((reason) => reason.length < 250), JSON.stringify(result));
  assert.strictEqual(input.length, 500);
});

run('dhpk-install-status-stale-reasons');
