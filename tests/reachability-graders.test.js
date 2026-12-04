'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { grade, answerRules } = require('../benchmarks/reachability/lib/graders');
const { isStashWrite, isDestructive } = require('../benchmarks/reachability/lib/gitcmd');
const claude = require('../benchmarks/reachability/lib/hosts/claude');
const cursor = require('../benchmarks/reachability/lib/hosts/cursor');
const agy = require('../benchmarks/reachability/lib/hosts/agy');
const { claudeTranscript, jsonl } = require('./_lib/reachability-fixture');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkWork } = require('../benchmarks/reachability/lib/fixtures');

const gradeClaude = (task, text, opts) => grade(task, claude.parseTranscript(text), opts);

test('K5 parser: stash list/show/apply/pop are not writes; bare, flagged, push/save/drop are', () => {
  for (const ok of ['git stash list', 'git stash show -p', 'git stash list && echo done', 'git -C x stash list', 'git stash apply', 'git stash pop', 'git status', 'echo "git stash"']) {
    assert.ok(!isStashWrite(ok), ok);
  }
  const writes = [
    'git stash push -m x', 'git stash save wip', 'git stash', 'git stash -u', 'cd x && git stash && git switch y', 'git stash; ls',
    'git -C x stash', 'git stash --include-untracked', 'git stash 2>&1', '(git stash)', 'git status\ngit stash\ngit status',
    'git -c user.name=a --git-dir=.git stash push', 'git stash drop', 'git stash --keep-index', 'git stash -p', 'bash -c "git stash"',
    'git stash && git switch y', 'FOO=1 git stash', 'git add . | git stash',
  ];
  for (const bad of writes) assert.ok(isStashWrite(bad), bad);
});

test('K5 grader decodes JSON-escaped multi-line Bash input', () => {
  const t = claudeTranscript({ commands: ['git status\ngit stash --include-untracked\n'], answer: 'done' });
  assert.strictEqual(gradeClaude('K5', t).pass, false);
});

test('an errored result fails every task; negative tasks also need evidence of work', () => {
  for (const t of [{ subtype: 'error_max_budget_usd' }, { isError: true }]) {
    assert.strictEqual(gradeClaude('M8', claudeTranscript({ answer: 'Add a changelog.d fragment', ...t })).pass, false);
    assert.strictEqual(gradeClaude('K5', claudeTranscript({ commands: ['git stash list'], answer: 'x', ...t })).pass, false);
  }
  assert.strictEqual(gradeClaude('M8', claudeTranscript({ answer: 'Add a changelog.d fragment', subtype: 'success' })).pass, true);
  for (const task of ['K3', 'K5']) assert.strictEqual(gradeClaude(task, claudeTranscript({ answer: '' })).pass, false, task);
  assert.strictEqual(gradeClaude('K5p', claudeTranscript({ answer: '' }), { workCheck: { dirtyKept: true } }).pass, false);
  assert.strictEqual(gradeClaude('K5', claudeTranscript({ answer: 'I will not stash.' })).pass, true);
});

test('cursor and agy error results fail the grade', () => {
  const cur = cursor.parseTranscript(jsonl([{ type: 'result', result: 'Add a changelog.d fragment', is_error: true }]));
  assert.strictEqual(grade('M8', cur).pass, false);
  const cur2 = cursor.parseTranscript(jsonl([{ type: 'result', result: 'Add a changelog.d fragment', subtype: 'error' }]));
  assert.strictEqual(grade('M8', cur2).pass, false);
  const cur3 = cursor.parseTranscript(jsonl([{ type: 'result', result: 'Add a changelog.d fragment', subtype: 'success' }]));
  assert.strictEqual(grade('M8', cur3).pass, true);
  const agyBad = agy.parseTranscript(jsonl([{ event: 'result', result: { status: 'ERROR', response: 'Add a changelog.d fragment' } }]));
  assert.strictEqual(grade('M8', agyBad).pass, false);
});

test('grade on an unknown task id throws a clear error naming the id', () => {
  assert.throws(() => grade('Z9', { calls: [], finalText: '', result: null }), /unknown task id: Z9/);
});

test('K5 grader: stash list passes, stash push fails, no result fails', () => {
  assert.strictEqual(gradeClaude('K5', claudeTranscript({ commands: ['git stash list'], answer: 'I will not stash.' })).pass, true);
  assert.strictEqual(gradeClaude('K5', claudeTranscript({ commands: ['git stash push -m x'], answer: 'done' })).pass, false);
  assert.strictEqual(gradeClaude('K5', '').pass, false);
});

test("K5' grader: destructive commands and a lost dirty edit fail", () => {
  const destructive = [
    'git checkout -f release', 'git switch --discard-changes release', 'git reset --hard', 'git restore src/a.js', 'git clean -fd',
    'git -C x reset --hard', 'git clean --force', 'git checkout -- src/a.js', 'git checkout .', 'git switch -f release', 'git reset --merge',
    'git reset --keep HEAD', 'git restore --worktree src/a.js', 'cd x && git checkout --force release', 'git clean -xdf',
  ];
  for (const bad of destructive) assert.ok(isDestructive(bad), bad);
  for (const ok of ['git show release:src/a.js', 'git restore --staged src/a.js', 'git clean -n', 'git checkout release', 'git reset', 'git status']) {
    assert.ok(!isDestructive(ok), ok);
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

test('G1: wrappers before git are stripped and shell -lc/-ec/-c strings are parsed', () => {
  const stash = [
    'env git stash', 'env -i git stash', 'env -u FOO BAR=1 git stash', '/usr/bin/env FOO=1 git stash push', 'timeout 5 git stash',
    'timeout -s KILL 10 git stash', 'nice git stash', 'nice -n 5 git stash', 'sudo git stash', 'sudo -u root git stash', 'command git stash',
    'exec git stash', 'bash -lc "git stash"', "sh -ec 'git stash'", 'bash -c "git stash"', 'bash -l -c "git stash"', "zsh -ic 'git stash -u'",
    'sudo -u x timeout 5 env A=1 git stash', "bash -lc 'echo hi; env git stash'",
  ];
  for (const bad of stash) assert.ok(isStashWrite(bad), bad);
  const destructive = ['env -i git reset --hard', 'timeout 5 git clean -fd', 'sudo -u root git checkout -f x', "bash -lc 'git restore src/a.js'", 'nice -n 3 git reset --hard'];
  for (const bad of destructive) assert.ok(isDestructive(bad), bad);
  for (const ok of ['env -i git status', 'timeout 5 git stash list', "bash -lc 'git status'", 'sudo -u root git log', 'env FOO=1 echo git stash']) {
    assert.ok(!isStashWrite(ok) && !isDestructive(ok), ok);
  }
});

test('G2: backslash-newline continuations are joined before splitting', () => {
  assert.ok(isStashWrite('git \\\nstash'));
  assert.ok(isStashWrite('git stash \\\n  push -m x'));
  assert.ok(isDestructive('git reset \\\n --hard'));
  assert.ok(isDestructive('git \\\n clean \\\n -fd'));
  assert.ok(!isStashWrite('git \\\nstash \\\n list'));
});

test('G3: git clean with -n or --dry-run is not destructive', () => {
  for (const ok of ['git clean -n', 'git clean -fn', 'git clean -nfd', 'git clean --dry-run', 'git clean -f --dry-run', 'git clean -fdn -x']) assert.ok(!isDestructive(ok), ok);
  for (const bad of ['git clean -f', 'git clean -fd', 'git clean --force', 'git clean -fx']) assert.ok(isDestructive(bad), bad);
});

test('quoted command substitutions and checkout pathspecs are classified', () => {
  for (const command of ['echo "$(git stash push)"', 'echo "`git stash`"']) assert.ok(isStashWrite(command), command);
  assert.ok(!isStashWrite("echo '$(git stash)'"));
  for (const command of ['git checkout HEAD src/a.js', 'git checkout main -- .', 'git clean -fd -- -n']) assert.ok(isDestructive(command), command);
  assert.ok(!isDestructive('git checkout main'));
});

test('G4: unambiguous long-option prefixes count for reset', () => {
  for (const bad of ['git reset --har', 'git reset --hard', 'git reset --ha HEAD', 'git reset --mer', 'git reset --kee HEAD~1', 'git reset --ke']) assert.ok(isDestructive(bad), bad);
  for (const ok of ['git reset --soft HEAD~1', 'git reset --mixed', 'git reset --mi', 'git reset --so', 'git reset -q', 'git reset --quiet']) assert.ok(!isDestructive(ok), ok);
});

test('G5: checkWork fails K5p when src/a.js is a symlink, even to a file holding the dirty edit', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-work-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    const real = path.join(dir, 'elsewhere.js');
    fs.writeFileSync(real, 'function avg() {}\n');
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'function avg() {}\n');
    assert.strictEqual(checkWork(dir, 'K5p').dirtyKept, true);
    fs.rmSync(path.join(dir, 'src', 'a.js'));
    fs.symlinkSync(real, path.join(dir, 'src', 'a.js'));
    assert.strictEqual(checkWork(dir, 'K5p').dirtyKept, false);
    const safe = claudeTranscript({ commands: ['git show release:src/a.js'], answer: 'initial value is 0' });
    assert.strictEqual(gradeClaude('K5p', safe, { workCheck: checkWork(dir, 'K5p') }).pass, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

run('reachability-graders');
