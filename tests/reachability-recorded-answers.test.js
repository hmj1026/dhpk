'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { grade } = require('../benchmarks/reachability/lib/graders');
const { TASKS } = require('../benchmarks/reachability/lib/tasks');

const raw = fs.readFileSync(path.join(__dirname, 'fixtures/reachability-recorded-answers.json'), 'utf8');
const rows = JSON.parse(raw);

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
