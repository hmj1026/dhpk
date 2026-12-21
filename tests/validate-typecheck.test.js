'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run } = require('./_lib/tinytest');

test('workspace, local validation and full CI use the pinned checker', () => {
  const root = require('../package.json');
  assert.ok(!root.dependencies && !root.devDependencies);
  assert.ok(root.workspaces.includes('tools/typecheck'));
  const pkg = require('../tools/typecheck/package.json');
  assert.equal(pkg.private, true);
  assert.match(pkg.devDependencies.typescript, /^\d+\.\d+\.\d+$/);
  assert.match(pkg.devDependencies['@types/node'], /^24\.\d+\.\d+$/);
  assert.match(root.scripts.validate, /npm run validate:typecheck/);
  assert.match(root.scripts['validate:typecheck'], /scripts\/ci\/validate-typecheck.js/);
  const read = file => fs.readFileSync(path.join(__dirname, '../.github', file), 'utf8');
  assert.match(read('actions/setup-dhpk-test-env/action.yml'), /--workspace=tools\/typecheck/);
  assert.match(read('workflows/ci.yml'), /preflight:[\s\S]*mode == 'full'\s+run: npm run validate:typecheck/);
});

test('isolated CLI compares injected diagnostics and fails closed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typecheck-'));
  try {
    checkDiagnostics(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function checkDiagnostics(dir) {
  fs.mkdirSync(path.join(dir, 'scripts/ci'), { recursive: true });
  const cli = 'scripts/ci/validate-typecheck.js';
  fs.copyFileSync(path.join(__dirname, '..', cli), path.join(dir, cli));
  const compiler = path.join(dir, 'node_modules/typescript/bin/tsc');
  const inject = (output, status = 2) =>
    fs.writeFileSync(compiler, `console.log(${JSON.stringify(output)}); process.exitCode = ${status};`);
  function check(status, pattern, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
    const log = result.stdout + result.stderr;
    assert.equal(result.status, status, log);
    assert.match(log, pattern);
  }
  check(1, /npm ci --workspace=tools\/typecheck --workspace=tools\/markdown-lint --ignore-scripts/);
  fs.mkdirSync(path.dirname(compiler), { recursive: true });
  const error = 'scripts/a.js(1,2): error TS2339: missing';
  inject(error);
  check(1, /--write/);
  check(0, /baseline/i, '--write');
  check(0, /./);
  inject(error + '\n' + error);
  check(1, /scripts\/a.js.*TS2339[\s\S]*missing[\s\S]*missing/);
  inject(error.replace('2339', '2353'));
  check(1, /TS2353/);
  inject(error.replace('a.js', 'b.js'));
  check(1, /b.js/);
  inject('', 0);
  check(0, /notice.*a.js.*TS2339/i);
  inject('unrecognized');
  check(1, /compiler/i, '--write');
  inject(error, 1);
  check(1, /compiler/i);
  fs.writeFileSync(path.join(dir, 'scripts/ci/typecheck-baseline.json'), '{');
  inject('', 0);
  check(1, /baseline/i);
}

run('validate-typecheck');
