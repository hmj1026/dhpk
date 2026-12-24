'use strict';

// Packaging exclusion: benchmarks/reachability/ must not reach any packaged surface.
// Convention (same as benchmarks/issue-534/): package generators copy from explicit
// allowlists, so a benchmark directory ships only if a generator names it.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const NEEDLE = 'benchmarks/reachability';
const PACKAGED_ROOTS = ['dist', 'distribution', 'codex', 'cursor', 'plugins'];

const tracked = () => execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 << 20 }).split('\0').filter(Boolean);

// Literal path-segment match: only a segment exactly equal to `reachability` offends.
const isReachabilitySegmentOffender = (f) => PACKAGED_ROOTS.includes(f.split('/')[0]) && f.split('/').includes('reachability');

test('no tracked file under a packaged root lives in or is named after the benchmark', () => {
  const offenders = tracked().filter(isReachabilitySegmentOffender);
  assert.deepStrictEqual(offenders, []);
});

test('reachability packaging check matches path segments, not substrings', () => {
  assert.strictEqual(isReachabilitySegmentOffender('dist/scripts/ci/_lib/foo-reachability.js'), false);
  assert.strictEqual(isReachabilitySegmentOffender('plugins/x/trap-sheet-reachability.js'), false);
  assert.strictEqual(isReachabilitySegmentOffender('dist/benchmarks/reachability/x.js'), true);
  assert.strictEqual(isReachabilitySegmentOffender('codex/benchmarks/reachability/x.js'), true);
  assert.strictEqual(isReachabilitySegmentOffender('benchmarks/reachability/x.js'), false);
  assert.strictEqual(isReachabilitySegmentOffender('dist//a?*(/reachability'), true);
  assert.strictEqual(isReachabilitySegmentOffender(''), false);
});

test('no packaged file references the benchmark directory', () => {
  const offenders = [];
  for (const f of tracked()) {
    if (!PACKAGED_ROOTS.includes(f.split('/')[0])) continue;
    const full = path.join(ROOT, f);
    let stat;
    try { stat = fs.lstatSync(full); } catch { continue; }
    if (!stat.isFile() || stat.size > 2 << 20) continue;
    if (fs.readFileSync(full, 'latin1').includes(NEEDLE)) offenders.push(f);
  }
  assert.deepStrictEqual(offenders, []);
});

test('package manifests and inventories do not list the benchmark', () => {
  for (const rel of ['manifests', 'modules']) {
    const files = tracked().filter((f) => f.startsWith(`${rel}/`));
    for (const f of files) {
      if (!fs.lstatSync(path.join(ROOT, f)).isFile()) continue;
      assert.ok(!fs.readFileSync(path.join(ROOT, f), 'utf8').includes(NEEDLE), f);
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!JSON.stringify(pkg.files || []).includes('benchmarks'), 'package.json files must not ship benchmarks');
});

test('the arm leakage guard names the benchmark directory', () => {
  const { LEAKAGE_PATHS } = require('../benchmarks/reachability/lib/arms');
  assert.ok(LEAKAGE_PATHS.includes(NEEDLE));
  assert.ok(LEAKAGE_PATHS.includes('tests/_lib/reachability-*.js'));
  assert.ok(LEAKAGE_PATHS.includes('tests/fixtures/reachability-*'));
  assert.ok(LEAKAGE_PATHS.includes('changelog.d/*.*.md'));
  assert.ok(LEAKAGE_PATHS.includes('CHANGELOG.md'));
});

run('reachability-packaging');
