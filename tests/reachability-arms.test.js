'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  listLines, listSections, exportArm, buildLeaveOneOutArm, buildSectionArm, removeLine, removeSection, LEAKAGE_PATHS,
} = require('../benchmarks/reachability/lib/arms');
const { parseArgs } = require('../benchmarks/reachability/lib/args');
const { planArms } = require('../benchmarks/reachability/lib/plan');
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
    const codexFragment = 'changelog.d/feat.reachability-eval-codex.md';
    fx.put(root, codexFragment, 'scope: benchmarks\nnote: Add the Codex reachability host.\n');
    fx.git(root, 'add', codexFragment);
    fx.git(root, 'commit', '-m', 'test: add Codex benchmark fragment fixture');
    exportArm({ root, ref: 'HEAD', dest });
    assert.ok(!fs.existsSync(path.join(dest, '.git')));
    for (const leak of LEAKAGE_PATHS) assert.ok(!fs.existsSync(path.join(dest, leak)), leak);
    for (const leak of ['tests/reachability-graders.test.js', 'tests/_lib/reachability-fixture.js', 'changelog.d/feat.reachability-eval.md', codexFragment]) {
      assert.ok(!fs.existsSync(path.join(dest, leak)), leak);
      assert.ok(fx.git(root, 'ls-files', leak).trim() === leak, `${leak} must exist in the source ref`);
    }
    assert.ok(fs.existsSync(path.join(dest, 'tests/note.md')));
    assert.ok(fs.existsSync(path.join(dest, 'AGENTS.md')));
    assert.ok(fs.lstatSync(path.join(dest, 'CLAUDE.md')).isSymbolicLink());
  });
});

test('Codex line planning includes agents and skips kernel and dispatch; Claude still reaches all three', () => {
  withRepo((root) => {
    const codexCalibration = planArms(parseArgs(['--host', 'codex', '--mode', 'calibrate']), []);
    assert.ok(!codexCalibration.baselineTasks.includes('K1'));
    const lines = listLines(root);
    const codexOpts = parseArgs(['--host', 'codex', '--mode', 'leave-one-out', '--lines', 'agents,kernel,dispatch']);
    const codexPlan = planArms(codexOpts, lines);
    assert.ok(codexPlan.arms.some((arm) => arm.line && arm.line.kind === 'agents'));
    assert.ok(!codexPlan.arms.some((arm) => arm.line && ['kernel', 'dispatch'].includes(arm.line.kind)));
    assert.deepStrictEqual(codexPlan.unavailableLineKinds, ['kernel', 'dispatch']);

    const claudeOpts = parseArgs(['--host', 'claude', '--mode', 'leave-one-out', '--lines', 'agents,kernel,dispatch']);
    const claudePlan = planArms(claudeOpts, lines);
    assert.ok(claudePlan.arms.some((arm) => arm.line && arm.line.kind === 'kernel'));
    assert.ok(claudePlan.arms.some((arm) => arm.line && arm.line.kind === 'dispatch'));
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

test('listSections counts only outside-fence level-two headings and includes nested headings in the section', () => {
  withRepo((root) => {
    const found = listSections(root).filter((section) => section.file === fx.IMPLEMENTATION_DISPATCH_PATH);
    assert.deepStrictEqual(found.map((section) => [section.id, section.heading]), [
      ['implementation-dispatch-1', 'Orchestrator posture'],
      ['implementation-dispatch-2', 'Heading [literal] (v1)'],
      ['implementation-dispatch-3', 'Final behavior'],
    ]);
    assert.ok(found[1].text.includes('### Nested behavior'));
    assert.ok(!found.some((section) => section.heading === 'Fenced heading is content'));
  });
});

test('section removal uses each copy heading boundary, leaves tests alone and reports every edited copy', () => {
  withRepo((root, dest) => {
    const section = listSections(root).find((item) => item.heading === 'Heading [literal] (v1)');
    const arm = buildSectionArm({ root, ref: 'HEAD', dest, section });
    const expected = [
      fx.IMPLEMENTATION_DISPATCH_PATH,
      `skills/flow-guide/references/execution-bundle/${fx.IMPLEMENTATION_DISPATCH_PATH}`,
      `dist/fixture/package/${fx.IMPLEMENTATION_DISPATCH_PATH}`,
      `dist/claude-directory/package/${fx.IMPLEMENTATION_DISPATCH_PATH}`,
    ].sort();
    assert.deepStrictEqual(arm.changedFiles, expected);
    for (const rel of expected) {
      const after = fs.readFileSync(path.join(dest, rel), 'utf8');
      assert.ok(!after.includes('## Heading [literal] (v1)'), rel);
      assert.ok(after.includes('## Orchestrator posture') && after.includes('## Final behavior'), rel);
      assert.ok(!after.includes('Nested content is part of the section.'), rel);
    }
    const directoryCopy = fs.readFileSync(path.join(dest, expected.find((rel) => rel.startsWith('dist/claude-directory/'))), 'utf8');
    assert.ok(!directoryCopy.includes('Directory Plugin rewritten body.'));
    assert.ok(fs.readFileSync(path.join(dest, `tests/${fx.IMPLEMENTATION_DISPATCH_PATH}`), 'utf8').includes('## Heading [literal] (v1)'));
  });
});

test('section removal refuses a missing canonical section heading or a copy without that heading', () => {
  withRepo((root, dest) => {
    exportArm({ root, ref: 'HEAD', dest });
    assert.throws(() => removeSection(dest, { file: fx.IMPLEMENTATION_DISPATCH_PATH, heading: 'missing [heading]' }), /exactly once/);
  });
  const root = fx.makeRepo({ missingSectionCopy: true });
  const dest = `${root}-arm`;
  try {
    const section = listSections(root).find((item) => item.heading === 'Heading [literal] (v1)');
    assert.throws(() => buildSectionArm({ root, ref: 'HEAD', dest, section }), /exactly once/);
  } finally { fx.rmrf(root); fx.rmrf(dest); }
});

test('removing the last section keeps the file at one final newline', () => {
  withRepo((root, dest) => {
    const section = listSections(root).find((item) => item.heading === 'Final behavior');
    buildSectionArm({ root, ref: 'HEAD', dest, section });
    const after = fs.readFileSync(path.join(dest, fx.IMPLEMENTATION_DISPATCH_PATH), 'utf8');
    assert.ok(!after.includes('Canonical body for the last section.'));
    assert.ok(after.endsWith('\n') && !after.endsWith('\n\n'));
    assert.ok(after.includes('## Heading [literal] (v1)'));
  });
});

run('reachability-arms');
