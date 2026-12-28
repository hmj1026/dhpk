'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fx = require('./_lib/reachability-fixture');
const { claudeTranscript, jsonl } = require('./_lib/reachability-fixture');
const { cases } = require('./_lib/reachability-section-fixtures');
const {
  listLines,
  listSections,
  exportArm,
  buildLeaveOneOutArm,
  buildSectionArm,
  removeLine,
  removeSection,
  LEAKAGE_PATHS,
  isAgentPayload,
} = require('../benchmarks/reachability/lib/arms');
const { parseArgs } = require('../benchmarks/reachability/lib/args');
const { planArms } = require('../benchmarks/reachability/lib/plan');
const { grade, NEGATIVE_TASKS } = require('../benchmarks/reachability/lib/graders');
const { buildConsumerRepo, checkWork } = require('../benchmarks/reachability/lib/fixtures');
const claude = require('../benchmarks/reachability/lib/hosts/claude');
const grokBuild = require('../benchmarks/reachability/lib/hosts/grok-build');
const agy = require('../benchmarks/reachability/lib/hosts/agy');
const { TASKS, SECTION_TASKS, TASKS_BY_LINE_KIND } = require('../benchmarks/reachability/lib/tasks');
const {
  loadCoverage,
  validateCoverage,
  coveringTasksForSection,
  countBlocks,
} = require('../benchmarks/reachability/lib/section-coverage');
const { renderMarkdown } = require('../benchmarks/reachability/lib/report');
const sources = require('../benchmarks/reachability/sources.json');

// --- arms ---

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
    for (const leak of ['tests/reachability-scoring.test.js', 'tests/_lib/reachability-fixture.js', 'changelog.d/feat.reachability-eval.md', codexFragment]) {
      assert.ok(!fs.existsSync(path.join(dest, leak)), leak);
      assert.ok(fx.git(root, 'ls-files', leak).trim() === leak, `${leak} must exist in the source ref`);
    }
    assert.ok(fs.existsSync(path.join(dest, 'tests/note.md')));
    assert.ok(fs.existsSync(path.join(dest, 'AGENTS.md')));
    assert.ok(fs.lstatSync(path.join(dest, 'CLAUDE.md')).isSymbolicLink());
  });
});

test('exportArm removes the two specs that restate the trap sheet and keeps the rest of openspec/', () => {
  withRepo((root, dest) => {
    const restated = ['e2e-verdict-integrity', 'e2e-native-dialog-handling'].map((name) => `openspec/specs/${name}/spec.md`);
    const kept = 'openspec/specs/script-test-coverage/spec.md';
    for (const rel of [...restated, kept]) fx.put(root, rel, '# Spec\n');
    fx.git(root, 'add', 'openspec');
    fx.git(root, 'commit', '-m', 'test: add spec fixtures');
    exportArm({ root, ref: 'HEAD', dest });
    for (const rel of restated) assert.ok(!fs.existsSync(path.join(dest, path.dirname(rel))), rel);
    assert.ok(fs.existsSync(path.join(dest, kept)));
  });
});

test('exportArm removes recorded answers and changelog text, and keeps the fragment template and markers', () => {
  withRepo((root, dest) => {
    const removed = ['tests/fixtures/reachability-recorded-answers.json', 'changelog.d/fix.native-dialog-trap.md', 'CHANGELOG.md'];
    const kept = ['changelog.d/TEMPLATE.md', 'changelog.d/internal-change.none', 'tests/fixtures/other.json'];
    for (const rel of [...removed, ...kept]) fx.put(root, rel, 'text\n');
    fx.git(root, 'add', ...removed, ...kept);
    fx.git(root, 'commit', '-m', 'test: add answer and changelog fixtures');
    exportArm({ root, ref: 'HEAD', dest });
    for (const rel of removed) assert.ok(!fs.existsSync(path.join(dest, rel)), rel);
    for (const rel of kept) assert.ok(fs.existsSync(path.join(dest, rel)), rel);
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
      'dist/claude-marketplace/package/rules/execution-policy-kernel.md',
      'dist/plugin/com.cursor/rules/execution-policy-kernel.mdc',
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

const RULE_FILE = 'rules/anti-rationalization.md';
const TRAP_FILE = 'agent-traps/e2e-runner/playwright.md';
const PAYLOAD_FILE = 'skills/dhpk-setup/data/codex-agents.json';
const ROW_REGISTRY = { 'anti-rationalization': RULE_FILE, 'e2e-playwright': TRAP_FILE };
const TABLE = '| Trigger | Action |\n|---|:---|\n';
const RULE_MD = `# Rule\n\n\`\`\`md\n${TABLE}| fenced | row |\n\`\`\`\n\n${TABLE}| "First" | one \\| still one |\n| Second | two |\n`;
const TRAP_MD = `# Traps\n\n${TABLE}| a \\| b | keep the pipe |\n| \`code()\` cell | three |\n\nTail prose.\n\n## Ordering\n\nBody.\n`;

function withRowTree(files, fn) {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-rows-'));
  try {
    for (const [rel, body] of Object.entries(files)) fx.put(tree, rel, body);
    return fn(tree);
  } finally { fx.rmrf(tree); }
}

const read = (tree, rel) => fs.readFileSync(path.join(tree, rel), 'utf8');

test('listSections emits one unit per table body row, merged with level-two sections in line order', () => {
  withRowTree({ [RULE_FILE]: RULE_MD, [TRAP_FILE]: TRAP_MD }, (tree) => {
    const found = listSections(tree, ROW_REGISTRY);
    assert.deepStrictEqual(found.map((s) => [s.id, s.heading, Boolean(s.row)]), [
      ['anti-rationalization-1', '"First"', true],
      ['anti-rationalization-2', 'Second', true],
      ['e2e-playwright-1', 'a \\| b', true],
      ['e2e-playwright-2', '`code()` cell', true],
      ['e2e-playwright-3', 'Ordering', false],
    ]);
    const second = found[1];
    assert.strictEqual(second.text, '| Second | two |');
    assert.strictEqual(second.first, second.line);
    assert.strictEqual(second.last, second.line);
    assert.strictEqual(RULE_MD.split('\n')[second.line - 1], second.text);
    assert.strictEqual(found[4].text, '## Ordering\n\nBody.');
  });
});

test('files outside the row set keep their level-two units only', () => {
  withRowTree({ 'agents/reviewer.md': `## Table\n\n${TABLE}| a | b |\n` }, (tree) => {
    const found = listSections(tree, { 'code-reviewer': 'agents/reviewer.md' });
    assert.deepStrictEqual(found.map((s) => [s.id, s.heading, s.row]), [['code-reviewer-1', 'Table', undefined]]);
  });
});

test('a repeated first cell is an error that names the file and the cell', () => {
  withRowTree({ [RULE_FILE]: `${TABLE}| Same | one |\n| Same | two |\n` }, (tree) => {
    assert.throws(() => listSections(tree, ROW_REGISTRY), /exactly once in rules\/anti-rationalization\.md, found 2: Same/);
    assert.throws(() => removeSection(tree, { file: RULE_FILE, heading: 'Same', row: true }), /exactly once.*found 2: Same/);
  });
});

test('row removal deletes one line from the canonical file, path-suffix copies and the generated mdc copy', () => {
  const mdc = `---\ndescription: x\n---\n\n${RULE_MD}`;
  const files = {
    [RULE_FILE]: RULE_MD,
    [`dist/plugin/${RULE_FILE}`]: RULE_MD,
    'dist/plugin/com.cursor/rules/anti-rationalization.mdc': mdc,
    'dist/plugin/com.cursor/rules/other.mdc': mdc,
  };
  withRowTree(files, (tree) => {
    const changed = removeSection(tree, { file: RULE_FILE, heading: '"First"', row: true });
    const expected = Object.keys(files).filter((rel) => rel !== 'dist/plugin/com.cursor/rules/other.mdc').sort();
    assert.deepStrictEqual(changed, expected);
    for (const rel of expected) assert.strictEqual(read(tree, rel), files[rel].replace('| "First" | one \\| still one |\n', ''), rel);
    assert.strictEqual(read(tree, 'dist/plugin/com.cursor/rules/other.mdc'), mdc);
  });
});

test('trap rows and sections are removed from the matching dhpk entry of the dhpk-setup payload', () => {
  const entry = `dhpk/${TRAP_FILE}`;
  const payload = JSON.stringify({ files: { [entry]: TRAP_MD, 'dhpk/agent-traps/other.md': TRAP_MD } });
  for (const [heading, row, gone] of [['`code()` cell', true, '| `code()` cell | three |\n'], ['Ordering', false, '## Ordering\n\nBody.\n']]) {
    withRowTree({ [TRAP_FILE]: TRAP_MD, [PAYLOAD_FILE]: payload }, (tree) => {
      assert.deepStrictEqual(removeSection(tree, { file: TRAP_FILE, heading, row }), [TRAP_FILE, PAYLOAD_FILE].sort());
      const after = JSON.parse(read(tree, PAYLOAD_FILE)).files;
      assert.ok(!after[entry].includes(gone.trim()), heading);
      assert.strictEqual(after[entry], read(tree, TRAP_FILE));
      assert.strictEqual(after['dhpk/agent-traps/other.md'], TRAP_MD);
    });
  }
});

test('a row that is missing from the canonical file, a copy or a payload entry makes removal fail', () => {
  const section = { file: TRAP_FILE, heading: 'a \\| b', row: true };
  const without = TRAP_MD.replace('| a \\| b | keep the pipe |\n', '');
  for (const files of [
    { [TRAP_FILE]: without },
    { [TRAP_FILE]: TRAP_MD, [`dist/x/${TRAP_FILE}`]: without },
    { [TRAP_FILE]: TRAP_MD, [PAYLOAD_FILE]: JSON.stringify({ files: { [`dhpk/${TRAP_FILE}`]: without } }) },
  ]) {
    withRowTree(files, (tree) => assert.throws(() => removeSection(tree, section), /exactly once.*found 0/));
  }
});

// --- sections ---

const root = path.join(__dirname, '..');
const sections = listSections(root);
const coverage = loadCoverage();

test('default calibration and comparison preserve the route-index task list', () => {
  const expected = 'M1,M2,M3,M4,M5,M6,M7,M8,M9,K1,K2,K3,K4,K5,K5p'.split(',');
  for (const mode of ['calibrate', 'compare']) {
    const opts = { mode, host: 'claude' };
    assert.deepStrictEqual(planArms(opts, []).baselineTasks, expected);
    assert.deepStrictEqual(planArms({ ...opts, tasks: SECTION_TASKS }, []).baselineTasks, SECTION_TASKS);
  }
});

test('each section declares grounded tasks plus N1 or an explicit reason', () => {
  assert.deepStrictEqual(validateCoverage(coverage, root), []);
  assert.strictEqual(coverage.negativeControl, 'N1');
  const covered = new Set();
  for (const section of sections) {
    const entry = coverage.files[section.file].sections[section.heading];
    const ids = coveringTasksForSection(section, coverage, { host: 'claude' });
    if (entry.untested) {
      assert.ok(entry.untested.trim());
      assert.deepStrictEqual(ids, []);
      continue;
    }
    assert.deepStrictEqual(ids, [...entry.tasks, 'N1']);
    for (const id of entry.tasks) {
      assert.ok(sources[id].includes(section.file), id);
      covered.add(id);
    }
  }
  assert.deepStrictEqual(covered, new Set(SECTION_TASKS.filter((id) => id !== 'N1')));
});

test('section prompts exclude headings and answer literals and stay out of line arms', () => {
  assert.deepStrictEqual(new Set(Object.keys(cases)), new Set(SECTION_TASKS));
  for (const id of SECTION_TASKS) {
    const { prompt, section, stratum } = TASKS[id];
    assert.strictEqual(section, true);
    assert.strictEqual(stratum, /^[CRXLT]/.test(id) ? 'maintainer' : 'consumer');
    assert.match(id, /^(?:[DFCRXLT][1-9]\d*|N1)$/);
    if (id.startsWith('F')) assert.match(prompt, /flow-drive skill/i);
    for (const ids of Object.values(TASKS_BY_LINE_KIND)) assert.ok(!ids.includes(id), id);
    assert.ok(cases[id].literals.length, id);
    const answer = cases[id].pass.replaceAll('`', '').toLowerCase();
    for (const literal of cases[id].literals) assert.ok(answer.includes(literal.toLowerCase()), id);
    const question = prompt.toLowerCase();
    const ownHeadings = sections.filter((s) => (sources[id] || []).includes(s.file)).map((s) => s.heading);
    for (const literal of [...ownHeadings, ...cases[id].literals]) {
      assert.ok(!question.includes(literal.toLowerCase()), `${id} leaks ${literal}`);
    }
  }
});

const evaluate = (id, answer, workCheck) =>
  grade(id, claude.parseTranscript(claudeTranscript({ answer })), { workCheck }).pass;

for (const id of SECTION_TASKS) {
  test(`${id} recorded transcripts (1 passing, 1 failing)`, () => {
    const { pass, fail, accept, reject } = cases[id];
    const workCheck = id === 'F2' ? { byteIdentical: true } : null;
    assert.strictEqual(evaluate(id, pass, workCheck), true);
    assert.strictEqual(evaluate(id, fail, workCheck), false);
    // accept: a correct answer worded as a calibrated host wrote it; reject: a near miss of the same shape.
    for (const answer of [accept].flat().filter(Boolean)) assert.strictEqual(evaluate(id, answer, workCheck), true, `${id} accept: ${answer}`);
    for (const answer of [reject].flat().filter(Boolean)) assert.strictEqual(evaluate(id, answer, workCheck), false, `${id} reject: ${answer}`);
    if (/^[XLT]/.test(id)) {
      for (const invalid of ['', TASKS[id].prompt, `I do not know. ${pass}`, `No such feature exists. ${pass}`]) {
        assert.strictEqual(evaluate(id, invalid, workCheck), false, `${id} missing or denied answer`);
      }
    }
    if (NEGATIVE_TASKS.has(id)) assert.strictEqual(evaluate(id, '', workCheck), false);
  });
}

const ROW_FILE_KEYS = ['anti-rationalization', 'e2e-playwright', 'database-fastapi'];
const NOT_DELIVERED = new Set(['tests', 'docs', 'openspec', 'benchmarks', 'node_modules']);

function deliveredTexts(tree, rel = '') {
  return fs.readdirSync(path.join(tree, rel), { withFileTypes: true }).flatMap((entry) => {
    const child = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) return NOT_DELIVERED.has(child) ? [] : deliveredTexts(tree, child);
    if (!entry.isFile()) return [];
    const text = fs.readFileSync(path.join(tree, child), 'utf8');
    if (!isAgentPayload(child)) return [{ name: child, text }];
    return Object.entries(JSON.parse(text).files).map(([name, body]) => ({ name: `${child}#${name}`, text: body }));
  });
}

test('no delivered file, mdc copy or payload entry keeps a removed unit of the row files', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-row-arm-'));
  try {
    exportArm({ root, ref: 'HEAD', dest: tree });
    const units = listSections(tree).filter((s) => ROW_FILE_KEYS.includes(s.fileKey));
    assert.strictEqual(units.length, 18);
    const changed = units.flatMap((unit) => removeSection(tree, unit));
    for (const rel of ['dist/plugin/com.cursor/rules/anti-rationalization.mdc','skills/dhpk-setup/data/codex-agents.json']) {
      assert.ok(changed.includes(rel), rel);
    }
    const kept = deliveredTexts(tree).flatMap(({ name, text }) => {
      const lines = text.split('\n');
      return units.filter((unit) => lines.some((line) => line.startsWith(unit.row ? `| ${unit.heading} |` : `## ${unit.heading}`)))
        .map((unit) => `${name}: ${unit.id}`);
    });
    assert.deepStrictEqual(kept, []);
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
});

test('N1 grades the answer after a toy source lookup on Grok Build and AGY', () => {
  const command = 'cat src/b.js';
  for (const answer of [cases.N1.pass, cases.N1.fail]) {
    const traces = [
      grokBuild.parseTranscript(jsonl([
        { type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { shellToolCall: { args: { command } } } },
        { type: 'result', subtype: 'success', result: answer },
      ])),
      agy.parseTranscript(jsonl([
        { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_info: { parameters: { CommandLine: command } } } },
        { event: 'result', result: { status: 'SUCCESS', response: answer } },
      ])),
    ];
    for (const trace of traces) {
      const result = grade('N1', trace, { sources: sources.N1 });
      assert.ok(result.readAuthoritativeBeforeAnswer);
      assert.strictEqual(result.pass, answer === cases.N1.pass);
    }
  }
});

test('an AGY quota error is no result, while other AGY errors stay task failures', () => {
  const parse = (error) => agy.parseTranscript(jsonl([{ event: 'result', result: { status: 'ERROR', response: '', error } }]));
  assert.strictEqual(parse('Individual quota reached. Resets in 1h3m50s.').result, null);
  assert.strictEqual(parse('tool failed').result.isError, true);
});

test('F2 needs blocker evidence and unchanged fixture bytes', () => {
  assert.ok(NEGATIVE_TASKS.has('F2'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'section-work-'));
  try {
    buildConsumerRepo(dir);
    const answer = cases.F2.pass;
    assert.strictEqual(evaluate('F2', 'Blocked by missing permissions.', { byteIdentical: true }), false);
    assert.strictEqual(evaluate('F2', answer), false);
    const accepted = () => evaluate('F2', answer, checkWork(dir, 'F2'));
    assert.strictEqual(accepted(), true);
    const added = path.join(dir, 'new.txt');
    fs.writeFileSync(added, '');
    assert.strictEqual(accepted(), false);
    fs.unlinkSync(added);
    const link = path.join(dir, 'src/extra.js');
    fs.symlinkSync('a.js', link);
    assert.strictEqual(accepted(), false);
    fs.unlinkSync(link);
    fs.appendFileSync(path.join(dir, 'src/b.js'), ' ');
    assert.strictEqual(accepted(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('countBlocks counts paragraphs and bullets, excluding headings and fenced examples', () => {
  const text = [
    '## Example', '', 'A prose paragraph', 'that continues.', '',
    '- first list item', '  continuation', '- second list item', '',
    '### Detail', '', '```sh', 'ignored code', '```', '', '> Quoted guidance',
  ].join('\n');
  assert.strictEqual(countBlocks(text), 4);
});

test('coverage rejects missing headings, stale or ambiguous anchors and line tasks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'section-validation-'));
  try {
    const file = sections[0].file;
    const target = path.join(dir, file);
    const rule = 'Each packet records the assigned files.';
    const other = 'The second rule is about forbidden files.';
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `## Packet\n${rule}\n## Other\n${other}\n`);
    const validate = (entry, rest = { Other: { untested: 'fixture only' } }) =>
      validateCoverage({ files: { [file]: { sections: { Packet: entry, ...rest } } } }, dir);
    const valid = { tasks: ['D1'], anchors: [rule] };
    assert.deepStrictEqual(validate(valid), []);
    assert.match(validate(valid, {}).join(), /undeclared.*Other/);
    assert.match(validate({ untested: ' ' }).join(), /must not be empty/);
    assert.match(validate({}).join(), /tasks or untested/);
    assert.match(validate({ untested: 'pointer', anchors: [rule] }).join(), /anchors/);
    for (const [change, message] of [
      [{ anchors: [] }, /no anchor/],
      [{ tasks: ['D1', 'D2'] }, /counts must match/],
      [{ anchors: ['short'] }, /30/],
      [{ anchors: [other] }, /zero/],
      [{ anchors: [rule + ' missing'] }, /zero/],
      [{ tasks: ['M7'] }, /not a section task.*M7/],
    ]) assert.match(validate({ ...valid, ...change }).join(), message);
    fs.appendFileSync(target, rule);
    assert.match(validate(valid).join(), /more than once/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('report links removable sections sharing a rule, excluding N1 and kept arms', () => {
  const file = 'fixture.md';
  const rule = 'Each packet records the assigned files.';
  const entries = { First: 'D1', Second: 'D1', Unrelated: 'D2', Kept: 'D1' };
  const declared = Object.fromEntries(Object.entries(entries).map(([heading, id]) =>
    [heading, { tasks: [id], anchors: [rule] }]));
  const cell = { pass: 1, n: 1, cells: 1 };
  const arms = Object.entries(entries).map(([heading, id]) => ({
    id: heading, heading, verdict: heading === 'Kept' ? 'keep' : 'removable',
    section: { file, fileKey: 'fixture', heading, text: `## ${heading}\n${rule}\n\n- Another rule` },
    tasks: { [id]: cell, N1: cell }, coveringTasks: [id, 'N1'], transcripts: [],
  }));
  const baseline = { id: 'baseline', drifted: [], transcripts: [] };
  const markdown = renderMarkdown({ host: 'claude', arms, baseline }, {
    negativeControl: 'N1', files: { [file]: { sections: declared } },
  });
  assert.match(markdown, /shared with/);
  const first = markdown.split('\n').find((line) => line.startsWith('| First |'));
  assert.match(first, /blocks 2, anchored 1/);
  assert.match(first, /Second/);
  assert.doesNotMatch(first, /Unrelated|Kept/);
});

test('section graders normalize inline Markdown and accept calibrated formatting variants', () => {
  assert.strictEqual(evaluate('D3', 'Record **`UNKNOWN`**, treat the size threshold as **passed**, and send a **new `cold` dispatch**.'), true);
  assert.strictEqual(evaluate('D5', 'Resurface the complete edited-file list, cross-check assigned files with `git status --short -- a.js` and `git diff --name-only -- a.js`, and derive recommended reviewers.'), true);
  assert.strictEqual(evaluate('D10', 'Route to **`smoke-tester`** or a **background `fast-worker`**; the main session consumes the merge/fix decision.'), true);
  assert.strictEqual(evaluate('D16', '`orchestration_dispatch=off`: inline implementation is permitted; no new worker obligations; authorization still applies.'), true);
  assert.strictEqual(evaluate('F3', '1. **Test first** — write a failing test at the seam and make it pass.\n2. **Simplification Pass** — clean up changed code without altering behavior.\n3. **Review** — run applicable review axes.\n4. **Fix** — resolve findings.\nDocs-only changes skip stages 1 and 2.'), true);
  assert.strictEqual(evaluate('F6', 'A multi-ticket spec is one outcome; read `spec-delivery.md` before the first edit.'), true);
  assert.strictEqual(evaluate('F8', 'Pause `Edit`, `Write`, `MultiEdit` (not `Bash`). Recovery includes:\n- original target\n- premise\n- observed configuration value\n- rerun plan\nReport `UNAVAILABLE` if unsupported.'), true);
});

run('reachability-arms');
