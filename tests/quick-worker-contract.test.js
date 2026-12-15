'use strict';

// Contract for the quick-worker tier: the haiku literal-sweep role below
// fast-worker. The admission gate SSOT lives in agents/quick-worker.md;
// model-economics keeps one pointer, not a second per-dispatch haiku path.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, 'frontmatter block missing');
  const fields = {};
  for (const line of match[1].split('\n')) {
    const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (m) fields[m[1]] = m[2].trim();
  }
  return fields;
}

test('quick-worker frontmatter pins haiku at medium effort with write tools', () => {
  const fields = frontmatter(read('agents/quick-worker.md'));
  assert.strictEqual(fields.name, 'quick-worker');
  assert.strictEqual(fields.model, 'haiku');
  assert.strictEqual(fields.effort, 'medium');
  for (const tool of ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob']) {
    assert.ok(fields.tools.split(/,\s*/).includes(tool), `missing tool ${tool}`);
  }
});

test('quick-worker owns the admission gate and the one-shot BLOCKED rule', () => {
  const prompt = read('agents/quick-worker.md');
  for (const gate of [
    'names every target file',
    'mechanical sweep',
    'judgment about behavior',
    'deterministic command verifies',
  ]) {
    assert.ok(prompt.includes(gate), `admission gate missing: ${gate}`);
  }
  assert.ok(prompt.includes('BLOCKED'), 'missing BLOCKED');
  assert.ok(prompt.includes('needs judgment'), 'missing needs judgment reason');
  assert.ok(prompt.includes('Raise effort before changing roles'), 'missing model-economics raise-rule escalation');
  assert.ok(prompt.includes('Edit tool discipline'), 'missing Edit tool discipline citation');
  assert.ok(prompt.includes('agents/fast-worker.md'), 'missing fast-worker shared contract citation');
});

test('model-economics lists quick-worker and drops the per-dispatch haiku override', () => {
  const text = read('rules/model-economics.md');
  assert.match(text, /\| `quick-worker` \| haiku @ medium \|/);
  assert.ok(!text.includes('sonnet vs haiku boundary'), 'old boundary paragraph still present');
  assert.ok(!text.includes('A single dispatch MAY pass the `Agent` call `model: haiku`'), 'per-dispatch haiku override still present');
  assert.match(text, /admission gate[^\n]*`agents\/quick-worker\.md`|`agents\/quick-worker\.md`[^\n]*admission gate/i, 'pointer to the quick-worker admission gate missing');
  assert.ok(text.includes('do not pass `model: haiku` to a `fast-worker` dispatch'), 'explicit ban on the per-dispatch haiku override is missing');
});

test('execution-policy dispatch table routes gate-admitted mechanical edits to quick-worker by default', () => {
  const text = read('rules/execution-policy.md');
  const row = text.split('\n').find((line) => line.startsWith('| Small mechanical edit'));
  assert.ok(row, 'Small mechanical edit row missing');
  assert.ok(row.includes('inline `Edit`') && row.includes('`dhpk:fast-worker`'), row);
  assert.ok(row.includes('`dhpk:quick-worker`') && row.includes('admission gate'), row);
  assert.ok(!row.includes('only when explicitly'), 'explicit-only wording still present');
  assert.ok(/BLOCKED[^|]*once[^|]*`dhpk:fast-worker`/.test(row), 'quick-worker BLOCKED escalation to fast-worker missing');
  assert.ok(row.includes('without the `quick-worker` role'), 'unavailable-role fallback missing');
  assert.ok(text.split('\n').some((line) => line.startsWith('|') && line.includes('`fast-worker`')), 'fast-worker row must remain');
});

test('model-economics rule 2 routes admitted mechanical edits to quick-worker by default', () => {
  const rule = read('rules/model-economics.md').split('\n').find((line) => line.startsWith('2. **Never use expensive tiers'));
  assert.ok(rule, 'rule 2 missing');
  assert.ok(rule.includes('`quick-worker`') && rule.includes('admission gate'), rule);
  assert.ok(!rule.includes('only when explicitly'), 'explicit-only wording still present');
  assert.ok(/BLOCKED[^.]*once[^.]*`fast-worker`/.test(rule), 'BLOCKED escalation to fast-worker missing');
});

test('review-fix wave guidance routes admitted mechanical fixes to quick-worker by default', () => {
  const text = read('skills/flow-guide/references/implementation-dispatch.md').replace(/\s+/g, ' ');
  assert.ok(!text.includes('only when explicitly named'), 'explicit-only quick-worker rule still present');
  assert.ok(/admission gate in `agents\/quick-worker\.md` goes to `dhpk:quick-worker`/.test(text),'quick-worker default routing missing');
  assert.ok(/`RESULT: BLOCKED`[^.]{0,120}once[^.]{0,80}`fast-worker`/.test(text), 'BLOCKED escalation to fast-worker missing');
});

test('provider catalog keeps quick-worker out of dispatch-engine role aliases (native-only tier)', () => {
  const catalog = JSON.parse(read('manifests/provider-model-catalog.json'));
  assert.strictEqual(catalog.role_aliases['quick-worker'], undefined);
  assert.deepStrictEqual(catalog.role_aliases['fast-worker'], { role: 'worker', authority: 'workspace-write' });
});

test('fast-worker description does not route literal sweeps to quick-worker', () => {
  const fields = frontmatter(read('agents/fast-worker.md'));
  assert.ok(!fields.description.includes('quick-worker'), fields.description);
});

test('agents INDEX lists quick-worker under the haiku tier', () => {
  const text = read('agents/INDEX.md');
  assert.ok(text.split('\n').some((line) => line.startsWith('|') && line.includes('quick-worker')), 'INDEX row missing');
});

run('quick-worker-contract');
