'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// --- opsx resume evidence ---

// Exercise the public handoff write/state boundary with both an actual failed
// check and a missing tool. The fixture proves Save remains recoverable and
// Resume state changes do not discard verification evidence.

const ROOT = path.join(__dirname, '..');
const WRITE = path.join(ROOT, 'skills', 'opsx-apply-resume', 'scripts', 'write-handoff.sh');
const SET_STATE = path.join(ROOT, 'skills', 'opsx-apply-resume', 'scripts', 'set-handoff-state.sh');

function tempRoot() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'opsx-resume-evidence-')));
}

function runScript(script, args, cwd, input) {
  return spawnSync('/bin/bash', [script, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 10_000,
  });
}

test('Save preserves failed and missing-tool evidence through Resume state transition', () => {
  const cwd = tempRoot();
  const handoff = path.join(cwd, '.scratch', 'checkout-a', 'apply-resume.md');
  const payload = [
    'state: saved',
    'change_id: checkout-a',
    '',
    '## Verification Evidence',
    '### Static Rules',
    '- check: npm run lint',
    '  status: PASS',
    '  exit_code: 0',
    '  evidence: .scratch/checkout-a/evidence/lint.txt',
    '  reason: static rules passed',
    '',
    '- check: npm test -- --runInBand',
    '  status: FAIL',
    '  exit_code: 1',
    '  evidence: .scratch/checkout-a/evidence/test-failure.txt',
    '  reason: assertion failure in retry case',
    '',
    '## Next Actions',
    '1. Fix the retry fixture and rerun the failed test command.',
    '',
    '### In Progress',
    '- check: inspect retry fixture',
    '  status: NOT_RUN',
    '  exit_code: N/A',
    '  evidence: (none)',
    '  reason: investigation is in progress',
    '',
    '### Latest Failed Evidence',
    '- check: npm test -- --runInBand',
    '  status: FAIL',
    '  exit_code: 1',
    '  evidence: .scratch/checkout-a/evidence/test-failure.txt',
    '  reason: latest observed failure; rerun after fixture fix',
    '',
  ].join('\n');

  try {
    const save = runScript(WRITE, [handoff], cwd, payload);
    assert.strictEqual(save.status, 0, `${save.stdout}\n${save.stderr}`);
    const beforeResume = fs.readFileSync(handoff, 'utf8');
    assert.match(beforeResume, /status: NOT_RUN/);
    assert.match(beforeResume, /status: FAIL/);
    assert.doesNotMatch(beforeResume, /tool missing[\s\S]*status: PASS/);

    const resume = runScript(SET_STATE, ['consuming', handoff], cwd);
    assert.strictEqual(resume.status, 0, `${resume.stdout}\n${resume.stderr}`);
    const afterResume = fs.readFileSync(handoff, 'utf8');
    assert.match(afterResume, /^state: consuming$/m);
    assert.ok(afterResume.includes('## Verification Evidence'));
    assert.ok(afterResume.includes('Latest Failed Evidence'));
    assert.ok(afterResume.includes('1. Fix the retry fixture'));
    assert.ok(afterResume.includes('status: NOT_RUN'));
    assert.ok(afterResume.includes('exit_code: N/A'));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Save can record an unavailable verification tool without claiming PASS', () => {
  const cwd = tempRoot();
  const handoff = path.join(cwd, '.scratch', 'checkout-missing-tool', 'apply-resume.md');
  const payload = [
    'state: saved',
    '',
    '## Verification Evidence',
    '- check: cargo test',
    '  status: NOT_RUN',
    '  exit_code: N/A',
    '  evidence: (none)',
    '  reason: cargo is not installed',
    '',
    '## Next Actions',
    '1. Install cargo, then run cargo test.',
    '',
  ].join('\n');

  try {
    const save = runScript(WRITE, [handoff], cwd, payload);
    assert.strictEqual(save.status, 0, `${save.stdout}\n${save.stderr}`);
    const resume = runScript(SET_STATE, ['consuming', handoff], cwd);
    assert.strictEqual(resume.status, 0, `${resume.stdout}\n${resume.stderr}`);
    const restored = fs.readFileSync(handoff, 'utf8');
    assert.match(restored, /^state: consuming$/m);
    assert.match(restored, /Install cargo, then run cargo test/);
    assert.match(restored, /status: NOT_RUN/);
    assert.match(restored, /reason: cargo is not installed/);
    assert.doesNotMatch(restored, /cargo test[\s\S]*status: PASS/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- resolve feature cli ---

// Coverage for scripts/resolve-feature-cli.js — thin CLI shim over
// scripts/lib/feature-resolver.js. Always exits 0 and prints JSON.

const CLI = path.join(ROOT, 'scripts', 'resolve-feature-cli.js');

function runCli(args, cwd) {
  return spawnSync('node', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 10000 });
}

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-feature-cli-'));
}

test('--feature <key> with a valid slug resolves explicitly at high confidence', () => {
  const tmp = mkTmp();
  try {
    const res = runCli(['--feature', 'my-feat'], tmp);
    assert.strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.strictEqual(out.key, 'my-feat');
    assert.strictEqual(out.source, 'explicit');
    assert.strictEqual(out.confidence, 'high');
    assert.strictEqual(out.docs_path, 'docs/features/my-feat');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('--feature=<key> equals form is parsed the same as --feature <key>', () => {
  const tmp = mkTmp();
  try {
    const res = runCli(['--feature=other-feat'], tmp);
    assert.strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.strictEqual(out.key, 'other-feat');
    assert.strictEqual(out.source, 'explicit');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('invalid slug (path traversal) is rejected and falls through to empty result', () => {
  const tmp = mkTmp();
  try {
    const res = runCli(['--feature', '../etc'], tmp);
    assert.strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.strictEqual(out.key, null);
    assert.strictEqual(out.source, null);
    assert.deepStrictEqual(out.canonical_docs, {
      tech_spec: null,
      architecture: null,
      feasibility: null,
      requirements: null,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('no --feature and no git/docs signal produces an empty (Gate: Need Human) result', () => {
  const tmp = mkTmp();
  try {
    const res = runCli([], tmp);
    assert.strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.strictEqual(out.key, null);
    assert.strictEqual(out.has_tech_spec, false);
    assert.strictEqual(out.has_requirements, false);
    assert.strictEqual(out.has_requests, false);
    assert.deepStrictEqual(out.doc_inventory, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Former suite: resolve-feature
{
// Coverage for scripts/resolve-feature.sh — bash wrapper over
// resolve-feature-cli.js. Must exec node relative to its own location, so it
// works from any cwd, and forward args/exit status/stdout through unchanged.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'resolve-feature.sh');

function runScript(args, cwd) {
  return spawnSync('bash', [SCRIPT, ...args], { cwd, encoding: 'utf8', timeout: 10000 });
}

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-feature-sh-'));
}

test('forwards --feature <key> and works from an unrelated cwd', () => {
  const tmp = mkTmp();
  try {
    const res = runScript(['--feature', 'wrapper-feat'], tmp);
    assert.strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.strictEqual(out.key, 'wrapper-feat');
    assert.strictEqual(out.source, 'explicit');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runs with no args, exits 0, and emits valid JSON', () => {
  const tmp = mkTmp();
  try {
    const res = runScript([], tmp);
    assert.strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.strictEqual(out.key, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
}

// Former suite: feature-resolver
{
// Unit coverage for scripts/lib/feature-resolver.js — the pure resolver module
// itself (as opposed to the cases above,
// which cover the CLI/bash wrappers). Exercises isValidSlug, classifyDoc, and
// resolveFeature's doc-inventory / canonical-doc scan directly against a
// scratch docs/features/<key>/ tree (via opts.cwd), no git required.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, assert } = require('./_lib/tinytest');
const { resolveFeature, isValidSlug, classifyDoc } = require('../scripts/lib/feature-resolver');

function mkTmp() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'feature-resolver-')));
}

test('isValidSlug accepts lowercase-alnum-dash slugs and rejects traversal/dotfiles', () => {
  assert.ok(isValidSlug('my-feat_1.2'));
  assert.ok(!isValidSlug('../etc'));
  assert.ok(!isValidSlug('.hidden'));
  assert.ok(!isValidSlug('a/b'));
  assert.ok(!isValidSlug(''));
});

test('classifyDoc recognizes numbered tech-spec as high-confidence canonical', () => {
  const d = classifyDoc('2-tech-spec.md');
  assert.strictEqual(d.type, 'tech-spec');
  assert.strictEqual(d.role, 'tech_spec');
  assert.strictEqual(d.namespace, 'lifecycle');
  assert.strictEqual(d.confidence, 'high');
});

test('classifyDoc treats an unrecognized ad-hoc filename as low confidence, no role', () => {
  const d = classifyDoc('notes.md');
  assert.strictEqual(d.namespace, 'ad-hoc');
  assert.strictEqual(d.role, null);
  assert.strictEqual(d.confidence, 'low');
});

test('resolveFeature: explicit --feature key scans docs dir and reports canonical docs', () => {
  const tmp = mkTmp();
  try {
    const featDir = path.join(tmp, 'docs', 'features', 'my-feat');
    fs.mkdirSync(featDir, { recursive: true });
    fs.writeFileSync(path.join(featDir, '1-requirements.md'), '# req');
    fs.writeFileSync(path.join(featDir, '2-tech-spec.md'), '# spec');
    fs.mkdirSync(path.join(featDir, 'requests'), { recursive: true });
    fs.writeFileSync(path.join(featDir, 'requests', 'ticket-1.md'), '# ticket');

    const result = resolveFeature({ feature: 'my-feat', cwd: tmp });
    assert.strictEqual(result.key, 'my-feat');
    assert.strictEqual(result.source, 'explicit');
    assert.strictEqual(result.confidence, 'high');
    assert.strictEqual(result.has_tech_spec, true);
    assert.strictEqual(result.has_requirements, true);
    assert.strictEqual(result.has_requests, true);
    assert.strictEqual(result.canonical_docs.tech_spec.file, '2-tech-spec.md');
    assert.strictEqual(result.doc_inventory.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveFeature: the default file name wins over a shorter name of the same role', () => {
  const tmp = mkTmp();
  try {
    const featDir = path.join(tmp, 'docs', 'features', 'my-feat');
    fs.mkdirSync(featDir, { recursive: true });
    for (const name of ['2-techspec.md', '2-tech-spec.md']) fs.writeFileSync(path.join(featDir, name), '# spec');
    const result = resolveFeature({ feature: 'my-feat', cwd: tmp });
    assert.strictEqual(result.canonical_docs.tech_spec.file, '2-tech-spec.md');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveFeature: invalid explicit slug + no other signal falls through to empty Gate:Need-Human result', () => {
  const tmp = mkTmp();
  try {
    const result = resolveFeature({ feature: '../bad', cwd: tmp });
    assert.strictEqual(result.key, null);
    assert.strictEqual(result.source, null);
    assert.deepStrictEqual(result.doc_inventory, []);
    assert.strictEqual(result.has_tech_spec, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
}

run('harness-records');
