'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function buildPlan(root) {
  const rawDir = path.resolve(root, '.coverage/raw');
  return {
    rawDir,
    c8: path.resolve(root, 'node_modules/.bin/c8'),
    reportArgs: [
      'report', '--temp-directory', rawDir, '--all', '--src', 'scripts',
      '--include', 'scripts/**', '--reporter=json-summary', '--reporter=text-summary',
      '--report-dir', path.resolve(root, '.coverage'),
    ],
  };
}

function main() {
  const root = process.cwd();
  const plan = buildPlan(root);
  fs.rmSync(plan.rawDir, { recursive: true, force: true });
  fs.mkdirSync(plan.rawDir, { recursive: true });

  const tests = spawnSync(process.execPath, ['tests/run-all.js'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NODE_V8_COVERAGE: plan.rawDir },
  });
  const report = spawnSync(plan.c8, plan.reportArgs, { cwd: root, stdio: 'inherit' });
  if (report.status !== 0) {
    process.stderr.write('c8 report failed; run `npm install` to install tools/test-coverage\n');
  }
  if (tests.status !== 0) return tests.status ?? 1;
  return report.status ?? 1;
}

if (require.main === module) process.exitCode = main();

module.exports = { buildPlan };
