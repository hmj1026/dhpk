'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { claudeTranscript, jsonl } = require('./_lib/reachability-fixture');
const { grade, NEGATIVE_TASKS } = require('../benchmarks/reachability/lib/graders');
const { buildConsumerRepo, checkWork } = require('../benchmarks/reachability/lib/fixtures');
const claude = require('../benchmarks/reachability/lib/hosts/claude');
const grokBuild = require('../benchmarks/reachability/lib/hosts/grok-build');
const agy = require('../benchmarks/reachability/lib/hosts/agy');
const { planArms } = require('../benchmarks/reachability/lib/plan');
const { TASKS, SECTION_TASKS, TASKS_BY_LINE_KIND } = require('../benchmarks/reachability/lib/tasks');
const { listSections, removeSection, exportArm, isAgentPayload } = require('../benchmarks/reachability/lib/arms');
const { loadCoverage, validateCoverage, coveringTasksForSection, countBlocks } = require('../benchmarks/reachability/lib/section-coverage');
const { renderMarkdown } = require('../benchmarks/reachability/lib/report');
const sources = require('../benchmarks/reachability/sources.json');
const { cases } = require('./_lib/reachability-section-fixtures');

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

run('reachability-sections');
