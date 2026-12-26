'use strict';

// Public CLI contract for the maintainer verification-run claim and record.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  ROOT, CLI, RECORD_DIR, childTest, reportSkipped, git, makeFixture, cleanup, commandArgs, runStart,
  runStartAsync, findRecordPath, readRecord,
} = require('./_lib/verification-run-fixture');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');
const { hasContent } = require('./_lib/poll-until');

function status(recordPath) {
  return spawnSync(process.execPath, [CLI, 'status', '--record', recordPath], {
    cwd: ROOT, encoding: 'utf8', timeout: ANSWER_LIMIT_MS,
  });
}

async function waitForStatus(fixture, recordPath, expected, timeoutMs = ANSWER_LIMIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = status(recordPath);
    if (result.stdout.trim()) {
      const parsed = JSON.parse(result.stdout.trim().split('\n').pop());
      if (parsed.status === expected) return parsed;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.fail(`record did not reach ${expected} before timeout`);
}

function counterRuns(fixture) {
  return fs.existsSync(fixture.counter) ? fs.readFileSync(fixture.counter, 'utf8').trim().split('\n').length : 0;
}

childTest('start records the command and git snapshot and persists both child output streams', async () => {
  const fixture = makeFixture();
  try {
    const result = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    const record = readRecord(result);
    const final = await waitForStatus(fixture, record.recordPath || result.response.recordPath, 'passed');
    assert.strictEqual(record.schema, 'dhpk.verification-run.v1');
    assert.deepStrictEqual(record.command, commandArgs(fixture, { delay: 20 }));
    assert.strictEqual(record.task, 'task-a');
    assert.strictEqual(record.attempt, 'attempt-a');
    assert.ok(typeof record.ownerId === 'string' && record.ownerId.length > 0);
    assert.strictEqual(record.snapshot.branch, 'main');
    assert.strictEqual(record.snapshot.head, git(fixture.repo, 'rev-parse', 'HEAD'));
    assert.ok(typeof record.snapshot.dirtyFingerprint === 'string' && record.snapshot.dirtyFingerprint.length > 0);
    assert.ok(path.relative(fixture.repo, record.recordPath || result.response.recordPath).startsWith(`${RECORD_DIR}${path.sep}`));
    assert.ok(path.relative(fixture.repo, record.logPath).startsWith(`${RECORD_DIR}${path.sep}`));
    assert.ok(Number.isInteger(record.pid) && record.pid > 0);
    assert.ok(typeof record.processStartIdentity === 'string' && record.processStartIdentity.length > 0);
    assert.strictEqual(final.status, 'passed');
    assert.strictEqual(final.exitCode, 0);
    const log = fs.readFileSync(record.logPath, 'utf8');
    assert.match(log, /fixture stdout/);
    assert.match(log, /fixture stderr/);
    assert.match(result.stdout, /fixture stdout/);
    assert.match(result.stderr, /fixture stderr/);
  } finally { cleanup(fixture); }
});

childTest('simultaneous starts for one claim launch one child and return the same record', async () => {
  const fixture = makeFixture();
  try {
    const options = { args: commandArgs(fixture, { delay: 220 }) };
    const results = await Promise.all([runStartAsync(fixture, options), runStartAsync(fixture, options)]);
    assert.deepStrictEqual(results.map((item) => item.code), [0, 0]);
    assert.strictEqual(results[0].response.recordPath, results[1].response.recordPath);
    await waitForStatus(fixture, results[0].response.recordPath, 'passed');
    assert.strictEqual(counterRuns(fixture), 1);
  } finally { cleanup(fixture); }
});

childTest('a second start waits for a delayed first record instead of reporting unknown', async () => {
  const fixture = makeFixture();
  try {
    // The preload lives outside the repository: an untracked file there would change the snapshot.
    const preload = path.join(fixture.tmp, 'slow-record.js');
    fs.writeFileSync(preload, `
'use strict';
const fs = require('node:fs');
const rename = fs.renameSync;
let blocked = false;
fs.renameSync = (from, to) => {
  if (!blocked && String(to).endsWith('record.json')) {
    blocked = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  return rename(from, to);
};
`);
    const options = { args: commandArgs(fixture, { delay: 20 }), nodeArgs: ['-r', preload] };
    const results = await Promise.all([runStartAsync(fixture, options), runStartAsync(fixture, options)]);
    assert.deepStrictEqual(results.map((item) => item.code), [0, 0]);
    assert.strictEqual(results[0].response.recordPath, results[1].response.recordPath);
    await waitForStatus(fixture, results[0].response.recordPath, 'passed');
    assert.strictEqual(counterRuns(fixture), 1);
  } finally { cleanup(fixture); }
});

childTest('a claim that never gets a record stays unknown and does not launch the command', () => {
  const fixture = makeFixture();
  try {
    const args = commandArgs(fixture, { delay: 20 });
    const first = runStart(fixture, { args });
    fs.rmSync(first.response.recordPath);
    fs.rmSync(fixture.counter);
    // Each clock read moves 4 s ahead, so the deadline passes without a real wait.
    const preload = path.join(fixture.tmp, 'fast-clock.js');
    fs.writeFileSync(preload, `
'use strict';
const now = performance.now.bind(performance);
let skew = 0;
performance.now = () => now() + (skew += 4000);
`);
    const orphaned = runStart(fixture, { args, expectSuccess: false, nodeArgs: ['-r', preload] });
    assert.strictEqual(orphaned.status, 2, orphaned.stderr || String(orphaned.error));
    assert.strictEqual(orphaned.response.status, 'unknown');
    assert.strictEqual(orphaned.response.recordPath, first.response.recordPath);
    assert.strictEqual(counterRuns(fixture), 0);
    assert.strictEqual(fs.existsSync(first.response.recordPath), false);
  } finally { cleanup(fixture); }
});

childTest('a completed claim is reused without launching the command again', async () => {
  const fixture = makeFixture();
  try {
    const first = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    const record = readRecord(first);
    await waitForStatus(fixture, first.response.recordPath, 'passed');
    const reused = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    assert.strictEqual(reused.status, 0, reused.stderr);
    assert.strictEqual(reused.response.recordPath, first.response.recordPath);
    assert.strictEqual(reused.response.reused, true);
    assert.strictEqual(counterRuns(fixture), 1);
    assert.strictEqual(record.attempt, 'attempt-a');
  } finally { cleanup(fixture); }
});

childTest('arguments after the delimiter reach the child literally without shell evaluation', async () => {
  const fixture = makeFixture();
  try {
    const payload = 'literal; $(touch SHOULD_NOT_EXIST) `echo nope`';
    const args = commandArgs(fixture, { delay: 20, capture: fixture.capture, extra: [payload] });
    const result = runStart(fixture, { args });
    const record = readRecord(result);
    await waitForStatus(fixture, result.response.recordPath, 'passed');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(fixture.capture, 'utf8')), [payload]);
    assert.strictEqual(fs.existsSync(path.join(fixture.repo, 'SHOULD_NOT_EXIST')), false);
    assert.deepStrictEqual(record.command, args);
  } finally { cleanup(fixture); }
});

childTest('a nonzero child exit is durable as failed with its exit code', async () => {
  const fixture = makeFixture();
  try {
    const result = runStart(fixture, { args: commandArgs(fixture, { delay: 20, exitCode: 7 }), expectSuccess: false });
    assert.strictEqual(result.status, 7);
    const failed = await waitForStatus(fixture, result.response.recordPath, 'failed');
    assert.strictEqual(failed.exitCode, 7);
    assert.strictEqual(JSON.parse(fs.readFileSync(result.response.recordPath, 'utf8')).status, 'failed');
  } finally { cleanup(fixture); }
});

childTest('a changed repository head creates a distinct claim for the same key', async () => {
  const fixture = makeFixture();
  try {
    const first = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    await waitForStatus(fixture, first.response.recordPath, 'passed');
    const oldHead = git(fixture.repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(fixture.repo, 'snapshot-change.txt'), 'new head\n');
    git(fixture.repo, 'add', 'snapshot-change.txt');
    git(fixture.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'new snapshot');
    const second = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    const record = readRecord(second);
    await waitForStatus(fixture, second.response.recordPath, 'passed');
    assert.notStrictEqual(record.snapshot.head, oldHead);
    assert.notStrictEqual(second.response.recordPath, first.response.recordPath);
    assert.strictEqual(counterRuns(fixture), 2);
  } finally { cleanup(fixture); }
});

childTest('a changed command creates a distinct claim for the same key and snapshot', async () => {
  const fixture = makeFixture();
  try {
    const first = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    await waitForStatus(fixture, first.response.recordPath, 'passed');
    const secondArgs = commandArgs(fixture, { delay: 20, extra: ['different-argv'] });
    const second = runStart(fixture, { args: secondArgs });
    const record = readRecord(second);
    await waitForStatus(fixture, second.response.recordPath, 'passed');
    assert.deepStrictEqual(record.command, secondArgs);
    assert.notStrictEqual(second.response.recordPath, first.response.recordPath);
    assert.strictEqual(counterRuns(fixture), 2);
  } finally { cleanup(fixture); }
});

childTest('relevant environment changes create an independent claim', async () => {
  const fixture = makeFixture();
  try {
    const args = commandArgs(fixture, { delay: 20 });
    const first = runStart(fixture, { args, env: { DHPK_TEST_JOBS: '1', NODE_ENV: 'test' } });
    await waitForStatus(fixture, first.response.recordPath, 'passed');
    const second = runStart(fixture, { args, env: { DHPK_TEST_JOBS: '2', NODE_ENV: 'test' } });
    assert.strictEqual(second.status, 0, second.stderr);
    assert.notStrictEqual(second.response.recordPath, first.response.recordPath);
    await waitForStatus(fixture, second.response.recordPath, 'passed');
    assert.strictEqual(counterRuns(fixture), 2);
  } finally { cleanup(fixture); }
});

childTest('failed runs need explicit retry with a new attempt; unknown runs cannot be retried', async () => {
  const fixture = makeFixture();
  try {
    const failed = runStart(fixture, { args: commandArgs(fixture, { delay: 20, exitCode: 5 }), expectSuccess: false });
    assert.strictEqual(failed.status, 5);
    await waitForStatus(fixture, failed.response.recordPath, 'failed');
    const noRetry = runStart(fixture, { args: commandArgs(fixture, { delay: 20, exitCode: 5 }), expectSuccess: false });
    assert.strictEqual(noRetry.status, 5);
    assert.strictEqual(noRetry.response.recordPath, failed.response.recordPath);
    assert.strictEqual(counterRuns(fixture), 1);
    const retried = runStart(fixture, {
      attempt: 'attempt-b', retry: true, args: commandArgs(fixture, { delay: 20 }),
    });
    assert.strictEqual(retried.status, 0, retried.stderr);
    assert.notStrictEqual(retried.response.recordPath, failed.response.recordPath);
    await waitForStatus(fixture, retried.response.recordPath, 'passed');
    assert.strictEqual(counterRuns(fixture), 2);
  } finally { cleanup(fixture); }
});

test('missing and corrupt status records fail safely without creating files', () => {
  const fixture = makeFixture();
  try {
    const missing = path.join(fixture.tmp, 'missing.json');
    const corrupt = path.join(fixture.tmp, 'corrupt.json');
    fs.writeFileSync(corrupt, '{not-json');
    for (const recordPath of [missing, corrupt]) {
      const result = status(recordPath);
      assert.notStrictEqual(result.status, 0);
      assert.match(result.stderr, /record|json|invalid|missing|not found/i);
      assert.strictEqual(fs.existsSync(missing), false);
      assert.strictEqual(fs.readFileSync(corrupt, 'utf8'), '{not-json');
    }
  } finally { cleanup(fixture); }
});

childTest('an unprovable running owner stays unknown and cannot be taken over', async () => {
  const fixture = makeFixture();
  try {
    const first = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    await waitForStatus(fixture, first.response.recordPath, 'passed');
    const record = JSON.parse(fs.readFileSync(first.response.recordPath, 'utf8'));
    record.status = 'running';
    record.pid = 2147483647;
    record.processStartIdentity = 'unprovable-fixture-owner';
    fs.writeFileSync(first.response.recordPath, `${JSON.stringify(record, null, 2)}\n`);
    const unknown = status(first.response.recordPath);
    assert.strictEqual(unknown.status, 2, unknown.stderr);
    assert.strictEqual(JSON.parse(unknown.stdout.trim().split('\n').pop()).status, 'unknown');
    const duplicate = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }), expectSuccess: false });
    assert.strictEqual(duplicate.status, 2, duplicate.stderr);
    assert.strictEqual(duplicate.response.status, 'unknown');
    const retry = runStart(fixture, {
      retry: true, attempt: 'attempt-b', expectSuccess: false,
      args: commandArgs(fixture, { delay: 20 }),
    });
    assert.notStrictEqual(retry.status, 0);
    assert.strictEqual(counterRuns(fixture), 1);
  } finally { cleanup(fixture); }
});

childTest('same-command retry needs a distinct attempt and preserves original evidence', async () => {
  const fixture = makeFixture();
  try {
    const args = commandArgs(fixture, { delay: 20, exitCode: 6 });
    const first = runStart(fixture, { args, expectSuccess: false });
    assert.strictEqual(first.status, 6);
    const firstRecord = readRecord(first);
    const originalBytes = fs.readFileSync(first.response.recordPath);
    const originalLog = fs.readFileSync(firstRecord.logPath);
    const sameAttempt = runStart(fixture, { args, retry: true, expectSuccess: false });
    assert.notStrictEqual(sameAttempt.status, 0);
    assert.strictEqual(counterRuns(fixture), 1);
    const retry = runStart(fixture, { args, retry: true, attempt: 'attempt-b', expectSuccess: false });
    assert.strictEqual(retry.status, 6);
    const retryRecord = readRecord(retry);
    assert.strictEqual(retryRecord.status, 'failed');
    assert.strictEqual(retryRecord.attempt, 'attempt-b');
    assert.notStrictEqual(retry.response.recordPath, first.response.recordPath);
    assert.notStrictEqual(retryRecord.logPath, firstRecord.logPath);
    assert.deepStrictEqual(fs.readFileSync(first.response.recordPath), originalBytes);
    assert.deepStrictEqual(fs.readFileSync(firstRecord.logPath), originalLog);
    assert.strictEqual(counterRuns(fixture), 2);
    const reused = runStart(fixture, { args, expectSuccess: false });
    assert.strictEqual(reused.status, 6);
    assert.strictEqual(reused.response.recordPath, retry.response.recordPath);
    assert.strictEqual(counterRuns(fixture), 2);
  } finally { cleanup(fixture); }
});

childTest('different bytes with unchanged dirty flags create a distinct claim', () => {
  const fixture = makeFixture();
  try {
    const file = path.join(fixture.repo, 'dirty.txt');
    fs.writeFileSync(file, 'one');
    const first = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    const firstRecord = readRecord(first);
    fs.writeFileSync(file, 'two');
    const second = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    const secondRecord = readRecord(second);
    assert.notStrictEqual(secondRecord.snapshot.dirtyFingerprint, firstRecord.snapshot.dirtyFingerprint);
    assert.notStrictEqual(second.response.recordPath, first.response.recordPath);
    assert.strictEqual(counterRuns(fixture), 2);
  } finally { cleanup(fixture); }
});

test('a symlinked evidence directory is rejected without writing through it', () => {
  const fixture = makeFixture();
  try {
    const outside = path.join(fixture.tmp, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(fixture.repo, 'docs', 'evidence'), { recursive: true });
    fs.symlinkSync(outside, path.join(fixture.repo, RECORD_DIR));
    const result = runStart(fixture, { expectSuccess: false });
    assert.notStrictEqual(result.status, 0);
    assert.deepStrictEqual(fs.readdirSync(outside), []);
    assert.strictEqual(counterRuns(fixture), 0);
  } finally { cleanup(fixture); }
});

childTest('signal termination and spawn failure return a nonzero wrapper exit', () => {
  const fixture = makeFixture();
  try {
    const signaled = runStart(fixture, {
      args: [process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")'], expectSuccess: false,
    });
    assert.strictEqual(signaled.status, 1);
    assert.strictEqual(readRecord(signaled).status, 'failed');
    const missing = runStart(fixture, {
      args: [path.join(fixture.tmp, 'does-not-exist')], expectSuccess: false,
    });
    assert.strictEqual(missing.status, 1);
    assert.strictEqual(readRecord(missing).status, 'failed');
  } finally { cleanup(fixture); }
});

childTest('arbitrary environment changes invalidate reuse without persisting raw environment values', () => {
  const fixture = makeFixture();
  try {
    const args = [process.execPath, '-e', 'process.exit(process.env.VERIFICATION_FIXTURE_SECRET === "private-first" ? 0 : 9)'];
    const first = runStart(fixture, { args, env: { VERIFICATION_FIXTURE_SECRET: 'private-first' } });
    const second = runStart(fixture, {
      args, env: { VERIFICATION_FIXTURE_SECRET: 'private-second' }, expectSuccess: false,
    });
    assert.strictEqual(second.status, 9);
    assert.notStrictEqual(second.response.recordPath, first.response.recordPath);
    const firstRecord = readRecord(first);
    const secondRecord = readRecord(second);
    assert.match(firstRecord.envDigest, /^[a-f0-9]{64}$/);
    assert.notStrictEqual(firstRecord.envDigest, secondRecord.envDigest);
    assert.deepStrictEqual(Object.keys(secondRecord.environment).sort(), ['DHPK_TEST_JOBS', 'NODE_ENV']);
    const persisted = fs.readFileSync(second.response.recordPath, 'utf8');
    assert.strictEqual(persisted.includes('private-second'), false);
    assert.strictEqual(persisted.includes('VERIFICATION_FIXTURE_SECRET"'), false);
  } finally { cleanup(fixture); }
});

childTest('source drift during a successful command becomes unknown and cannot be reused as passed', async () => {
  const fixture = makeFixture();
  try {
    const source = path.join(fixture.repo, 'source.txt');
    const ready = path.join(fixture.tmp, 'ready');
    fs.writeFileSync(source, 'BAD');
    git(fixture.repo, 'add', 'source.txt');
    git(fixture.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'source');
    // Half the answer limit: the child ends by itself before runStartAsync gives up on the CLI.
    const args = [process.execPath, '-e',
      'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], "ready"); const deadline = Date.now() + Number(process.argv[3]); const poll = () => { if (fs.readFileSync(process.argv[2], "utf8") === "GOOD") process.exit(0); if (Date.now() >= deadline) process.exit(8); setTimeout(poll, 10); }; poll();',
      ready, source, String(ANSWER_LIMIT_MS / 2)];
    const pending = runStartAsync(fixture, { args });
    const deadline = Date.now() + ANSWER_LIMIT_MS;
    while (!hasContent(ready) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(hasContent(ready), 'child did not start');
    fs.writeFileSync(source, 'GOOD');
    const result = await pending;
    assert.strictEqual(result.code, 2);
    assert.strictEqual(result.response.status, 'unknown');
    assert.strictEqual(result.response.exitCode, 0);
    assert.strictEqual(result.response.sourceChanged, true);
    fs.writeFileSync(source, 'BAD');
    const reused = runStart(fixture, { args, expectSuccess: false });
    assert.strictEqual(reused.status, 2);
    assert.strictEqual(reused.response.recordPath, result.response.recordPath);
    assert.strictEqual(reused.response.reused, true);
  } finally { cleanup(fixture); }
});

test('requiring verification-run exports readRecord without running the CLI', () => {
  const source = `const api = require(${JSON.stringify(CLI)}); process.stdout.write(JSON.stringify({ readRecord: typeof api.readRecord }));`;
  const result = spawnSync(process.execPath, ['-e', source], { cwd: ROOT, encoding: 'utf8', timeout: ANSWER_LIMIT_MS });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '{"readRecord":"function"}');
  assert.strictEqual(result.stderr, '');
});

test('preflight CLI serializes real helper stages and propagates a checker failure', () => {
  const fixture = makeFixture();
  try {
    for (const [relative, exitCode] of [
      ['scripts/ci/validate-changelog-fragments.js', 0],
      ['tests/codex-skill-metadata.test.js', 7],
      ['scripts/ci/catalog.js', 0],
    ]) {
      const file = path.join(fixture.repo, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `console.log('fixture checker'); process.exit(${exitCode});\n`);
    }
    const result = spawnSync(process.execPath, [CLI, 'preflight', '--root', fixture.repo,
      '--base', git(fixture.repo, 'rev-parse', 'HEAD'), '--base-ref', 'develop'], {
      cwd: ROOT, encoding: 'utf8', timeout: ANSWER_LIMIT_MS,
    });
    assert.strictEqual(result.status, 7, result.stderr || result.stdout);
    const response = JSON.parse(result.stdout.trim());
    assert.strictEqual(response.status, 'failed');
    assert.strictEqual(response.exitCode, 7);
    assert.deepStrictEqual(response.stages.map(({ name }) => name), ['changelog', 'metadata']);
    assert.match(response.stages[0].stdout, /fixture checker/);
  } finally { cleanup(fixture); }
});

test('ci-watch CLI performs a nonblocking missing-run lookup through the real helper', () => {
  const fixture = makeFixture();
  try {
    const bin = path.join(fixture.tmp, 'bin');
    const trace = path.join(fixture.tmp, 'gh-calls.jsonl');
    const log = path.join(fixture.tmp, 'ci-watch.log');
    const head = 'a'.repeat(40);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n');
const endpoint = args.find((value) => value.startsWith('repos/')) || '';
if (args[0] !== 'api') process.exit(91);
if (endpoint.includes('/pulls/42')) console.log(JSON.stringify({
  number: 42, created_at: '2026-10-28T09:00:00Z',
  base: { ref: 'develop', repo: { full_name: 'acme/widget' } },
  head: { sha: '${head}', ref: 'feature/cli', repo: { id: 9001 } }
}));
else if (endpoint.includes('/actions/workflows/ci.yml/runs')) console.log(JSON.stringify({ total_count: 0, workflow_runs: [] }));
else process.exit(92);
`, { mode: 0o755 });
    const result = spawnSync(process.execPath, [CLI, 'ci-watch', '--repo', 'acme/widget',
      '--pr', '42', '--head', head, '--log', log, '--wait-seconds', '0'], {
      cwd: ROOT, encoding: 'utf8', timeout: ANSWER_LIMIT_MS,
      env: { ...process.env, PATH: `${bin}${path.sep === '/' ? ':' : ';'}${process.env.PATH}` },
    });
    assert.strictEqual(result.status, 2, result.stderr || result.stdout);
    const response = JSON.parse(result.stdout.trim().split('\n').pop());
    assert.strictEqual(response.status, 'blocked');
    assert.strictEqual(response.exitCode, 2);
    const calls = fs.readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(calls.some((args) => args.some((arg) => arg.includes('/actions/workflows/ci.yml/runs'))));
    assert.ok(calls.every((args) => args[0] === 'api'));
  } finally { cleanup(fixture); }
});

test('an unsupported platform refuses to launch the child and records why (#1257)', () => {
  const fixture = makeFixture();
  try {
    // Pretend to be another non-Linux platform so the case also runs on Linux CI.
    const preload = path.join(fixture.tmp, 'platform.js');
    fs.writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'freebsd' });\n");
    const result = spawnSync(process.execPath, ['-r', preload, CLI, 'start', '--root', fixture.repo,
      '--task', 'task-a', '--attempt', 'attempt-a', '--key', 'phpunit-fast', '--', ...commandArgs(fixture, { delay: 20 })], {
      cwd: ROOT, encoding: 'utf8', timeout: ANSWER_LIMIT_MS,
    });
    assert.strictEqual(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /^verification-run: process identity unavailable on freebsd; refusing to start /m);
    const record = JSON.parse(fs.readFileSync(findRecordPath(fixture), 'utf8'));
    assert.strictEqual(record.status, 'unknown');
    assert.strictEqual(record.unknownReason, 'unsupported-platform');
    assert.strictEqual(record.processStartIdentity, null);
    assert.strictEqual(counterRuns(fixture), 0, 'the child must not be launched');
    assert.ok(!fs.existsSync(path.join(path.dirname(findRecordPath(fixture)), 'output.log')));
  } finally { cleanup(fixture); }
});

test('process identity results tell an unsupported platform from an unreadable /proc', () => {
  const { processIdentityResult } = require(CLI);
  const darwin = processIdentityResult(process.pid, { platform: 'darwin' });
  assert.strictEqual(darwin.reason, 'unsupported-platform');
  assert.match(darwin.detail, /darwin/);
  const denied = processIdentityResult(process.pid, {
    platform: 'linux', readFile: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
  });
  assert.strictEqual(denied.reason, 'identity-read-failed');
  assert.match(denied.detail, /\/proc.*EACCES/);
  assert.notStrictEqual(denied.detail, darwin.detail);
  assert.strictEqual(processIdentityResult(0, { platform: 'linux' }).reason, 'invalid-pid');
  const zombie = processIdentityResult(42, { platform: 'linux', readFile: () => '42 (node) Z 1' });
  assert.strictEqual(zombie.reason, 'process-exited');
  const stat = `42 (no de) S ${Array.from({ length: 30 }, (_, i) => i + 2).join(' ')}`;
  const live = processIdentityResult(42, {
    platform: 'linux', readFile: (file) => (file.endsWith('boot_id') ? 'boot-1\n' : stat),
  });
  assert.deepStrictEqual(live, { identity: 'boot-1:20' });
});

test('records with and without unknownReason both stay readable', () => {
  const { readRecord: read } = require(CLI);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-verification-record-'));
  try {
    const base = { schema: 'dhpk.verification-run.v1', ownerId: 'o', status: 'unknown', recordPath: '/r', attempt: 'a' };
    for (const record of [base, { ...base, unknownReason: 'unsupported-platform' }]) {
      const file = path.join(tmp, `${record.unknownReason || 'legacy'}.json`);
      fs.writeFileSync(file, JSON.stringify(record));
      assert.deepStrictEqual(read(file), record);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

reportSkipped('maintainer-verification-run');
run('maintainer-verification-run');
