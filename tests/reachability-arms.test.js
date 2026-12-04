'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { listLines, exportArm, buildLeaveOneOutArm, removeLine, LEAKAGE_PATHS } = require('../benchmarks/reachability/lib/arms');
const fx = require('./_lib/reachability-fixture');

const lines = (file) => fs.readFileSync(file, 'utf8').split('\n');

function withRepo(fn) {
  const root = fx.makeRepo();
  const dest = `${root}-arm`;
  try { return fn(root, dest); } finally { fx.rmrf(root); fx.rmrf(dest); }
}

test('listLines finds route-index, kernel rule and dispatch lines, not conditional references', () => {
  withRepo((root) => {
    const found = listLines(root);
    const by = (kind) => found.filter((l) => l.kind === kind).map((l) => l.text);
    assert.deepStrictEqual(by('agents'), fx.AGENTS_LINES);
    assert.deepStrictEqual(by('kernel'), fx.KERNEL_LINES);
    assert.deepStrictEqual(by('dispatch'), fx.DISPATCH_LINES);
    assert.strictEqual(new Set(found.map((l) => l.id)).size, found.length);
  });
});

test('exportArm uses git archive: no .git, and the leakage guard removes benchmarks/reachability', () => {
  withRepo((root, dest) => {
    exportArm({ root, ref: 'HEAD', dest });
    assert.ok(!fs.existsSync(path.join(dest, '.git')));
    for (const leak of LEAKAGE_PATHS) assert.ok(!fs.existsSync(path.join(dest, leak)), leak);
    for (const leak of ['tests/reachability-graders.test.js', 'tests/_lib/reachability-fixture.js', 'changelog.d/feat.reachability-eval.md']) {
      assert.ok(!fs.existsSync(path.join(dest, leak)), leak);
      assert.ok(fx.git(root, 'ls-files', leak).trim() === leak, `${leak} must exist in the source ref`);
    }
    assert.ok(fs.existsSync(path.join(dest, 'tests/note.md')));
    assert.ok(fs.existsSync(path.join(dest, 'AGENTS.md')));
    assert.ok(fs.lstatSync(path.join(dest, 'CLAUDE.md')).isSymbolicLink());
  });
});

test('leave-one-out removes exactly one AGENTS.md line', () => {
  withRepo((root, dest) => {
    const target = listLines(root).find((l) => l.kind === 'agents' && l.text.includes('GLOSSARY'));
    const arm = buildLeaveOneOutArm({ root, ref: 'HEAD', dest, line: target });
    const before = lines(path.join(root, 'AGENTS.md'));
    const after = lines(path.join(dest, 'AGENTS.md'));
    assert.strictEqual(after.length, before.length - 1);
    assert.deepStrictEqual(before.filter((l) => !after.includes(l)), [target.text]);
    assert.deepStrictEqual(arm.changedFiles, ['AGENTS.md']);
    assert.ok(!fs.existsSync(path.join(dest, 'benchmarks/reachability')));
  });
});

test('kernel line removal covers the canonical rule and its generated copies, not tests or docs', () => {
  withRepo((root, dest) => {
    const target = listLines(root).find((l) => l.kind === 'kernel' && l.text.includes('stash'));
    const arm = buildLeaveOneOutArm({ root, ref: 'HEAD', dest, line: target });
    assert.deepStrictEqual(arm.changedFiles.sort(), [
      'cursor/rules/execution-policy-kernel.mdc',
      'dist/claude-marketplace/package/rules/execution-policy-kernel.md',
      'rules/execution-policy-kernel.md',
    ]);
    for (const f of arm.changedFiles) assert.ok(!fs.readFileSync(path.join(dest, f), 'utf8').includes(target.text), f);
    assert.ok(fs.readFileSync(path.join(dest, 'tests/note.md'), 'utf8').includes(fx.KERNEL_LINES[0]));
    const kernel = lines(path.join(dest, 'rules/execution-policy-kernel.md'));
    assert.strictEqual(kernel.length, lines(path.join(root, 'rules/execution-policy-kernel.md')).length - 1);
  });
});

test('dispatch line removal edits the SessionStart delta in the script and its copy', () => {
  withRepo((root, dest) => {
    const target = listLines(root).find((l) => l.kind === 'dispatch' && l.text.includes('Explore'));
    const arm = buildLeaveOneOutArm({ root, ref: 'HEAD', dest, line: target });
    assert.deepStrictEqual(arm.changedFiles.sort(), ['dist/claude-marketplace/package/scripts/hooks/session-start.sh', 'scripts/hooks/session-start.sh']);
    const after = fs.readFileSync(path.join(dest, 'scripts/hooks/session-start.sh'), 'utf8');
    assert.ok(!after.includes('Explore'));
    assert.ok(after.includes(fx.DISPATCH_LINES[1]));
    assert.ok(after.includes("<<'DELTA'") && after.includes('\nDELTA\n'));
  });
});

test('removeLine refuses a line that is absent from its canonical file', () => {
  withRepo((root, dest) => {
    exportArm({ root, ref: 'HEAD', dest });
    assert.throws(() => removeLine(dest, { kind: 'agents', file: 'AGENTS.md', text: '- not there' }), /exactly once/);
  });
});

run('reachability-arms');
