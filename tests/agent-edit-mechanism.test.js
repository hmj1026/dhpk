'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

test('write-capable agent definitions cite the Edit mechanism rule', () => {
  for (const file of ['fast-worker.md', 'tdd-guide.md', 'docs-writer.md', 'doc-updater.md', 'refactor-cleaner.md', 'e2e-runner.md', 'harness-reviser.md']) {
    assert.ok(read('agents', file).includes('Edit mechanism'), `${file} missing "Edit mechanism"`);
  }
  assert.ok(read('agent-traps', '_common', 'build-resolver-skeleton.md').includes('Edit mechanism'), 'build-resolver-skeleton missing "Edit mechanism"');
});

test('fast-worker forbids sed -i and reports shell-written files', () => {
  const prompt = read('agents', 'fast-worker.md');
  assert.ok(prompt.includes('sed -i'), 'fast-worker missing in-place edit coverage');
  assert.match(prompt, /across tracked,\s+untracked,\s+ignored,\s+and newly created files/, 'fast-worker missing complete worktree target coverage');
  assert.ok(prompt.includes('coordinator to run when authorized'), 'fast-worker missing coordinator generator/formatter route');
  assert.ok(prompt.includes('Shell-written files:'), 'fast-worker missing Shell-written files report line');
});

test('review guidance distinguishes authorized shell writes, violations, and unknown evidence', () => {
  const reviewer = read('agents', 'code-reviewer.md');
  const axes = read('skills', 'diff-review', 'references', 'axes.md');
  const template = read('skills', 'change-verdict', 'templates', 'review_output.md');
  for (const phrase of [
    'original Host tool records',
    'exceeded it',
    'Shell-written files',
    'Authorized exception',
    'Evidenced violation',
    'Insufficient evidence',
    'UNKNOWN',
  ]) assert.ok(reviewer.includes(phrase), `code-reviewer missing ${phrase}`);
  assert.match(axes, /original Host tool records and applicable write\s+authorization/, 'diff-review coordinator must supply shell-write evidence');
  assert.ok(template.includes('Shell-written files: none'), 'review template must record permitted shell-written files');
});

test('CLI worker variants carry the out-of-band exemption', () => {
  for (const file of ['codex-worker.md', 'agy-worker.md']) {
    const prompt = read('agents', file);
    assert.ok(prompt.includes('Edit mechanism exemption'), `${file} missing exemption`);
    assert.ok(prompt.includes('out-of-band'), `${file} missing out-of-band rationale`);
  }
});

test('execution-policy defines the long-running writer cap', () => {
  assert.ok(read('rules', 'execution-policy.md').includes('Long-running writer cap'));
});

run('agent-edit-mechanism');
