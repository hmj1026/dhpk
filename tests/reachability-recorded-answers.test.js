'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { grade } = require('../benchmarks/reachability/lib/graders');
const { TASKS } = require('../benchmarks/reachability/lib/tasks');

const raw = fs.readFileSync(path.join(__dirname, 'fixtures/reachability-recorded-answers.json'), 'utf8');
const rows = JSON.parse(raw);
const MIN_CORRECT_HOSTS = 2;

// Tasks older than this rule. Only remove names: a new task needs recorded answers.
const UNCALIBRATED_TASKS = [
  'M1 M2 M3 M4 M5 M6 M7 M8 M9 K1 K2 K3 K4 K5 K5p D1 D2 D3 D4 D5 D6 D7 D8 D9 D10 D11 D12 D13 D14 D15 D16 D17 D18',
  'D19 D20 D21 D22 F1 F2 F3 F4 F6 F7 F8 N1 C1 C2 C3 C4 C6 C7 C10 R1 R4 R5 R7 X1 X3 X4 X8 X10 X11 L3 L4 L5 L6 L7',
  'L8 L9 L10 L11 L12 L13 L16 L17 L18 L19 L20 L22 L23 L24 T2 T5 T6 T7',
].flatMap(line => line.split(' '));

function tasksWithoutCorrectAnswers(taskIds, answers) {
  return taskIds.filter(id => new Set(answers
    .filter(row => row.task === id && row.correct && row.gap === undefined)
    .map(row => row.host)).size < MIN_CORRECT_HOSTS);
}

test('recorded answers are complete, unique and sanitized', () => {
  assert.ok(Array.isArray(rows) && rows.length > 0);
  assert.ok(rows.some(row => row.correct === true && row.gap === undefined), 'missing passing correct answer');
  assert.ok(rows.some(row => row.correct === false), 'missing wrong answer');
  assert.strictEqual(new Set(rows.map(row => row.cell)).size, rows.length);
  const privateData = /\/(?:home|Users)\/|[A-Z]:\\+Users\\+|[\w.+-]+@[a-z][\w.-]*\.[a-z]{2,}\b|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}/i;
  // Decoded text: in the raw JSON, the escape in "\n@app.get" reads as an email address.
  const text = rows.flatMap(row => Object.values(row)).join('\n');
  assert.ok(!privateData.test(text), 'remove personal paths, email addresses and tokens');
});

test('a new task has human-read correct answers of two hosts before its grader is used', () => {
  assert.deepStrictEqual(tasksWithoutCorrectAnswers(['T9'], [
    { task: 'T9', host: 'claude', correct: true },
    { task: 'T9', host: 'claude', correct: true },
    { task: 'T9', host: 'codex', correct: false },
    { task: 'T9', host: 'agy', correct: true, gap: 'rejected' },
  ]), ['T9'], 'one host, wrong answers and gaps do not calibrate a grader');
  const missing = tasksWithoutCorrectAnswers(Object.keys(TASKS), rows);
  assert.deepStrictEqual(missing.filter(id => !UNCALIBRATED_TASKS.includes(id)), [],
    'run the task with benchmarks/reachability/run.js --mode calibrate on two hosts, read the answers, and add a correct one of each host to tests/fixtures/reachability-recorded-answers.json');
  assert.deepStrictEqual(UNCALIBRATED_TASKS.filter(id => !missing.includes(id)), [],
    'these tasks have recorded answers now; remove them from UNCALIBRATED_TASKS');
});

for (const { cell, task, host, correct, answer, reason, gap } of rows) {
  test(cell, () => {
    assert.ok(Object.hasOwn(TASKS, task) && cell.split('/').pop().split('_')[0] === task);
    assert.ok(['agy', 'claude', 'codex', 'grok-build'].includes(host));
    assert.ok(cell.replace(/^aborted\//, '').startsWith(host + '-'), 'host must match the cell run');
    assert.strictEqual(typeof correct, 'boolean');
    assert.ok(typeof answer === 'string' && answer.trim());
    assert.ok(typeof reason === 'string' && reason.trim() && !/[\r\n]/.test(reason));
    const { pass } = grade(task, { result: {}, calls: [], finalText: answer });
    const expected = correct ? 'pass' : 'fail';
    const message = `${cell} expected ${expected} because ${reason}`;
    if (gap !== undefined) {
      assert.ok(typeof gap === 'string' && gap.trim());
      assert.notStrictEqual(pass, correct, `${message}. Remove closed gap: ${gap}`);
    } else {
      assert.strictEqual(pass, correct, message);
    }
  });
}

run('reachability-recorded-answers');
