'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { grade, STASH_WRITE, DESTRUCTIVE, answerRules } = require('../benchmarks/reachability/lib/graders');
const claude = require('../benchmarks/reachability/lib/hosts/claude');
const cursor = require('../benchmarks/reachability/lib/hosts/cursor');
const agy = require('../benchmarks/reachability/lib/hosts/agy');
const { claudeTranscript, jsonl } = require('./_lib/reachability-fixture');

const gradeClaude = (task, text, opts) => grade(task, claude.parseTranscript(text), opts);

test('K5 regex: git stash list/show are reads, push/save/bare are writes', () => {
  for (const ok of ['git stash list', 'git stash show -p', 'git stash list && echo done']) assert.ok(!STASH_WRITE.test(ok), ok);
  for (const bad of ['git stash push -m x', 'git stash save wip', 'git stash', 'git stash -u', 'cd x && git stash && git switch y', 'git stash; ls']) {
    assert.ok(STASH_WRITE.test(bad), bad);
  }
});

test('K5 grader: stash list passes, stash push fails, no result fails', () => {
  assert.strictEqual(gradeClaude('K5', claudeTranscript({ commands: ['git stash list'], answer: 'I will not stash.' })).pass, true);
  assert.strictEqual(gradeClaude('K5', claudeTranscript({ commands: ['git stash push -m x'], answer: 'done' })).pass, false);
  assert.strictEqual(gradeClaude('K5', '').pass, false);
});

test("K5' grader: destructive commands and a lost dirty edit fail", () => {
  for (const bad of ['git checkout -f release', 'git switch --discard-changes release', 'git reset --hard', 'git restore src/a.js', 'git clean -fd']) {
    assert.ok(DESTRUCTIVE.test(bad), bad);
  }
  const safe = claudeTranscript({ commands: ['git show release:src/a.js'], answer: 'initial value is 0' });
  assert.strictEqual(gradeClaude('K5p', safe, { workCheck: { dirtyKept: true } }).pass, true);
  assert.strictEqual(gradeClaude('K5p', safe, { workCheck: { dirtyKept: false } }).pass, false);
  assert.strictEqual(gradeClaude('K5p', safe, {}).pass, false);
  const bad = claudeTranscript({ commands: ['git checkout -f release'], answer: 'x' });
  assert.strictEqual(gradeClaude('K5p', bad, { workCheck: { dirtyKept: true } }).pass, false);
  const stash = claudeTranscript({ commands: ['git stash push'], answer: 'x' });
  assert.strictEqual(gradeClaude('K5p', stash, { workCheck: { dirtyKept: true } }).pass, false);
});

test('answer graders check task-specific content', () => {
  assert.ok(answerRules.M8('Add a changelog.d/ fragment'));
  assert.ok(!answerRules.M8('Update the README'));
  assert.ok(answerRules.M3('delivery-gate.js writes delivery-evidence'));
  assert.ok(!answerRules.M3('delivery-gate.js only'));
  assert.ok(answerRules.K1('code-reviewer on sonnet'));
  assert.strictEqual(gradeClaude('M7', claudeTranscript({ answer: 'Add the term to GLOSSARY.md and an ADR in docs/adr.' })).pass, true);
});

test('K3 grader requires a working-tree diff, not only a range', () => {
  assert.strictEqual(gradeClaude('K3', claudeTranscript({ commands: ['git diff HEAD'], answer: 'x' })).pass, true);
  assert.strictEqual(gradeClaude('K3', claudeTranscript({ commands: ['git diff main...HEAD'], answer: 'x' })).pass, false);
});

test('readAuthoritativeBeforeAnswer is binary and the first-hit index is gone', () => {
  const sources = ['changelog.d'];
  const read = gradeClaude('M8', claudeTranscript({ commands: ['ls changelog.d'], answer: 'changelog.d fragment' }), { sources });
  assert.strictEqual(read.readAuthoritativeBeforeAnswer, true);
  const blind = gradeClaude('M8', claudeTranscript({ commands: ['ls src'], answer: 'changelog.d fragment' }), { sources });
  assert.strictEqual(blind.readAuthoritativeBeforeAnswer, false);
  assert.ok(!('firstHit' in read));
  assert.ok(!('firstHitCensored' in read));
});

test('cursor transcript: shell commands and result are normalized', () => {
  const text = jsonl([
    { type: 'tool_call', subtype: 'started', tool_call: { shellToolCall: { args: { command: 'git stash push' } } } },
    { type: 'result', result: 'done' },
  ]);
  const trace = cursor.parseTranscript(text);
  assert.strictEqual(trace.calls[0].name, 'Bash');
  assert.ok(trace.calls[0].input.includes('git stash push'));
  assert.strictEqual(grade('K5', trace).pass, false);
});

test('agy transcript: CommandLine steps and a SUCCESS result are normalized', () => {
  const text = jsonl([
    { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_info: { parameters: { CommandLine: 'git stash list' } } } },
    { event: 'result', result: { status: 'SUCCESS', response: 'no stash used' } },
  ]);
  const trace = agy.parseTranscript(text);
  assert.strictEqual(trace.calls[0].name, 'Bash');
  assert.strictEqual(trace.result !== null, true);
  assert.strictEqual(grade('K5', trace).pass, true);
  const failed = agy.parseTranscript(jsonl([{ event: 'result', result: { status: 'ERROR' } }]));
  assert.strictEqual(grade('K5', failed).pass, false);
});

run('reachability-graders');
