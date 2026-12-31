'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { withTmp, createRunAllFixture, runAll } = require('./_lib/run-all-checkout');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');
const { hasContent } = require('./_lib/poll-until');
const { makeTempDir } = require('./_lib/temp-dir');
const { memoryAdapter } = require('./_lib/memory-gh-adapter');
const { zipOf } = require('./_lib/zip-of');
const { FULL_SHARD_COUNT } = require('../scripts/lib/ci-plan');
const { main } = require('../scripts/release/full-suite-evidence');

// --- run all case timing ---

// tests/run-all.js puts the slowest case of each file, and the time of its hook
// batch, into the timing record (#2472).

const TINYTEST = JSON.stringify(path.join(__dirname, '_lib', 'tinytest.js'));
const HOOKBATCH = JSON.stringify(path.join(__dirname, '_lib', 'hookbatch.js'));
const BUSY = 'const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end); };';
const lines = (...source) => `${source.join('\n')}\n`;

const CASES = lines(
  `const { test, run } = require(${TINYTEST});`,
  BUSY,
  "test('quick', () => {});",
  "test('slow one', () => busy(300));",
  "test('last', () => {});",
  "run('cases');",
);

// The first case waits for the whole batch; the hook of the batch takes about 1 s.
const BATCHED = lines(
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  `const { test, run } = require(${TINYTEST});`,
  `const { createHookBatch } = require(${HOOKBATCH});`,
  BUSY,
  "const hook = path.join(process.env.TMPDIR, 'slow-hook.sh');",
  "fs.writeFileSync(hook, `\"${process.execPath}\" -e 'const end = Date.now() + 1000; while (Date.now() < end);'\\n`);",
  'const batch = createHookBatch();',
  "const call = batch.add({ hook, payload: '{}', cwd: process.env.TMPDIR });",
  "test('reads the batch', async () => { await batch.result(call); fs.rmSync(hook); });",
  "test('own work', () => busy(300));",
  "run('batched');",
);

// No tinytest here: the nested run is not the outer file, so it must report nothing.
const NESTED = lines(
  "const { spawnSync } = require('node:child_process');",
  `const source = ${JSON.stringify(`const { test, run } = require(${TINYTEST}); test('inner', () => {}); run('inner');`)};`,
  "const child = spawnSync(process.execPath, ['-e', source], { stdio: 'ignore' });",
  "console.log(`nested: ${child.status === 0 ? 1 : 0}/1 passed`);",
);

const INHERITED = lines(
  `const { test, run, assert } = require(${TINYTEST});`,
  "test('children see no report channel', () => {",
  "  assert.deepStrictEqual(Object.keys(process.env).filter((key) => key.startsWith('DHPK_TEST_CASE_')), []);",
  '});',
  "run('inherited');",
);

function timingOf(jobs, testFiles) {
  return withTmp(`dhpk-case-timing-j${jobs}-`, (root) => {
    createRunAllFixture(root, testFiles);
    const timingFile = path.join(root, 'timing.json');
    const result = runAll(root, [], jobs, timingFile);
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
    return Object.fromEntries(report.files.map((entry) => [entry.file, entry]));
  });
}

test('each file records its slowest case, with one worker and with two', () => {
  for (const jobs of [1, 2]) {
    const files = timingOf(jobs, { 'cases.test.js': CASES, 'inherited.test.js': INHERITED });
    const slowest = files['cases.test.js'].slowest_case;
    assert.strictEqual(slowest.name, 'slow one', `jobs=${jobs}`);
    // Date.now and hrtime round differently, so the bound stays below the 300 ms of work.
    assert.ok(slowest.duration_ms >= 250, `jobs=${jobs}: ${slowest.duration_ms}`);
    assert.strictEqual(files['cases.test.js'].batch_duration_ms, undefined);
  }
});

test('the hook batch time is reported on its own and is not part of the slowest case', () => {
  const entry = timingOf(1, { 'batched.test.js': BATCHED })['batched.test.js'];
  assert.ok(entry.batch_duration_ms >= 900, `batch ${entry.batch_duration_ms}`);
  // With the batch counted, the case that reads it would be the slowest one.
  assert.strictEqual(entry.slowest_case.name, 'own work', JSON.stringify(entry.slowest_case));
});

test('a nested test run of a file without tinytest reports no case for that file', () => {
  const entry = timingOf(1, { 'nested.test.js': NESTED })['nested.test.js'];
  assert.strictEqual(entry.status, 'PASS');
  assert.strictEqual(entry.slowest_case, undefined);
});

// --- run all checkout lock ---

const REPO = path.join(__dirname, '..');
const LOCK_NAME = 'dhpk-test-run-all.lock';
const FIXTURES = [];
const HOLD_TEST = `
'use strict';
const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
test('fixture test waits only when requested', async () => {
  if (process.env.DHPK_LOCK_STARTED_FILE) fs.writeFileSync(process.env.DHPK_LOCK_STARTED_FILE, 'started');
  if (process.env.DHPK_LOCK_HOLD === '1') {
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!fs.existsSync(process.env.DHPK_LOCK_RELEASE_FILE)) return;
        clearInterval(timer);
        resolve();
      }, 10);
    });
  }
  assert.ok(true);
});
run('fixture-hold');
`;
const FAIL_TEST = `
'use strict';
const { test, run, assert } = require('./_lib/tinytest');
test('fixture can fail on demand', () => {
  if (process.env.DHPK_LOCK_FAIL === '1') assert.fail('requested fixture failure');
  assert.ok(true);
});
run('fixture-failure');
`;

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function makeFixture({ initializeGit = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-all-lock-'));
  FIXTURES.push(root);
  fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'tests', 'run-all.js'), path.join(root, 'tests', 'run-all.js'));
  fs.copyFileSync(path.join(REPO, 'tests', '_lib', 'tinytest.js'), path.join(root, 'tests', '_lib', 'tinytest.js'));
  for (const file of ['assertion-evidence.js', 'bounded-child-process.js', 'terminate-process-group.js', 'test-run-lock.js', 'test-schedule.js', 'host-executable.js', 'bounded-filesystem.js']) {
    const source = path.join(REPO, 'scripts', 'lib', file);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(root, 'scripts', 'lib', file));
  }
  fs.writeFileSync(path.join(root, 'tests', 'a-hold.test.js'), HOLD_TEST);
  fs.writeFileSync(path.join(root, 'tests', 'z-failure.test.js'), FAIL_TEST);

  if (initializeGit) {
    git(root, ['init', '-q']);
    git(root, ['config', 'user.name', 'Fixture']);
    git(root, ['config', 'user.email', 'fixture@example.invalid']);
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fixture']);
  }
  return root;
}

function runner(root, args = [], env = {}) {
  const child = spawn(process.execPath, [path.join(root, 'tests', 'run-all.js'), ...args], {
    cwd: root,
    env: { ...process.env, DHPK_TEST_JOBS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, closed };
}

function lockPath(root) {
  return path.join(git(root, ['rev-parse', '--absolute-git-dir']), LOCK_NAME);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(file, processHandle, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hasContent(file)) return;
    if (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) {
      const result = await processHandle.closed;
      throw new Error(`runner exited before creating ${path.basename(file)}: ${result.stderr || result.stdout}`);
    }
    await delay(10);
  }
  throw new Error(`timed out waiting for ${file}`);
}

async function waitForExit(processHandle, timeoutMs = 15000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('runner did not exit in time')), timeoutMs);
  });
  try {
    return await Promise.race([processHandle.closed, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function killRunner(processHandle) {
  if (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') processHandle.child.kill('SIGKILL');
    else process.kill(-processHandle.child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function releaseFixture(releaseFile) {
  fs.writeFileSync(releaseFile, 'release');
}

test('a full run rejects a second full run while subsets and direct files remain runnable', async () => {
  const root = makeFixture();
  const started = path.join(root, '.git', 'started');
  const release = path.join(root, '.git', 'release');
  const secondStarted = path.join(root, '.git', 'second-started');
  const first = runner(root, [], {
    DHPK_LOCK_HOLD: '1',
    DHPK_LOCK_STARTED_FILE: started,
    DHPK_LOCK_RELEASE_FILE: release,
  });
  try {
    await waitForFile(started, first);
    assert.ok(fs.existsSync(lockPath(root)), 'the active full run owns a checkout lock');

    const second = runner(root, [], { DHPK_LOCK_STARTED_FILE: secondStarted });
    const rejected = await waitForExit(second);
    assert.strictEqual(rejected.code, 2);
    assert.match(rejected.stderr, new RegExp(`pid ${first.child.pid}`));
    assert.match(rejected.stderr, /started at \d{4}-\d{2}-\d{2}T/);
    assert.strictEqual(fs.existsSync(secondStarted), false, 'the rejected run starts no tests');

    const subset = runner(root, ['tests/a-hold.test.js']);
    assert.strictEqual((await waitForExit(subset)).code, 0);
    const direct = spawnSync(process.execPath, [path.join(root, 'tests', 'a-hold.test.js')], {
      cwd: root,
      env: { ...process.env, DHPK_TEST_JOBS: '1' },
      encoding: 'utf8',
      timeout: ANSWER_LIMIT_MS,
    });
    assert.strictEqual(direct.status, 0, direct.stderr);

    const statusBefore = git(root, ['status', '--short']);
    assert.strictEqual(statusBefore, '');
  } finally {
    releaseFixture(release);
  }
  assert.strictEqual((await waitForExit(first)).code, 0);
  assert.strictEqual(fs.existsSync(lockPath(root)), false, 'normal completion releases the lock');
});

test('a full run without a git directory removes its fallback lock from TMPDIR', async () => {
  const root = makeFixture({ initializeGit: false });
  const isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-all-test-tmp-'));
  FIXTURES.push(isolatedTmpDir);

  const result = await waitForExit(runner(root, [], { TMPDIR: isolatedTmpDir }));
  assert.strictEqual(result.code, 0, result.stderr);
  assert.deepStrictEqual(
    fs.readdirSync(isolatedTmpDir).filter((entry) => entry.startsWith('dhpk-run-all-')),
    [],
    'normal completion removes the fallback lock from the isolated TMPDIR'
  );
});

test('stale locks are cleared and separate worktrees can run independently', async () => {
  const root = makeFixture();
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  fs.writeFileSync(lockPath(root), `${JSON.stringify({ pid: dead, startTime: '2000-01-01T00:00:00.000Z' })}\n`);
  const staleRun = runner(root);
  assert.strictEqual((await waitForExit(staleRun)).code, 0);
  assert.strictEqual(fs.existsSync(lockPath(root)), false, 'the stale lock was replaced and released');

  const secondRoot = `${root}-worktree`;
  FIXTURES.push(secondRoot);
  git(root, ['worktree', 'add', '--detach', secondRoot, 'HEAD']);
  const firstStarted = path.join(root, '.git', 'worktree-one-started');
  const firstRelease = path.join(root, '.git', 'worktree-one-release');
  const secondGitDir = git(secondRoot, ['rev-parse', '--absolute-git-dir']);
  const secondStarted = path.join(secondGitDir, 'worktree-two-started');
  const secondRelease = path.join(secondGitDir, 'worktree-two-release');
  const first = runner(root, [], {
    DHPK_LOCK_HOLD: '1',
    DHPK_LOCK_STARTED_FILE: firstStarted,
    DHPK_LOCK_RELEASE_FILE: firstRelease,
  });
  const second = runner(secondRoot, [], {
    DHPK_LOCK_HOLD: '1',
    DHPK_LOCK_STARTED_FILE: secondStarted,
    DHPK_LOCK_RELEASE_FILE: secondRelease,
  });
  try {
    await Promise.all([waitForFile(firstStarted, first), waitForFile(secondStarted, second)]);
    assert.ok(fs.existsSync(lockPath(root)));
    assert.ok(fs.existsSync(lockPath(secondRoot)));
  } finally {
    releaseFixture(firstRelease);
    releaseFixture(secondRelease);
  }
  assert.strictEqual((await waitForExit(first)).code, 0);
  assert.strictEqual((await waitForExit(second)).code, 0);
});

test('failure and signal exits release the full-run lock', async () => {
  const root = makeFixture();
  const failed = runner(root, [], { DHPK_LOCK_FAIL: '1' });
  const failedResult = await waitForExit(failed);
  assert.strictEqual(failedResult.code, 1);
  assert.strictEqual(fs.existsSync(lockPath(root)), false, 'failure exit releases the lock');

  const started = path.join(root, '.git', 'signal-started');
  const release = path.join(root, '.git', 'signal-release');
  const signaled = runner(root, [], {
    DHPK_TEST_JOBS: '2',
    DHPK_LOCK_HOLD: '1',
    DHPK_LOCK_STARTED_FILE: started,
    DHPK_LOCK_RELEASE_FILE: release,
  });
  try {
    await waitForFile(started, signaled);
    assert.ok(fs.existsSync(lockPath(root)), 'the signal test starts with an owned lock');
    signaled.child.kill('SIGTERM');
    fs.writeFileSync(release, 'release');
    const result = await waitForExit(signaled);
    assert.ok(result.code !== 0 || result.signal, `the signal terminates the full run: ${JSON.stringify(result)}`);
    assert.strictEqual(fs.existsSync(lockPath(root)), false, 'signal exit releases the lock');
  } finally {
    releaseFixture(release);
    killRunner(signaled);
  }
});

process.on('exit', () => {
  for (const root of FIXTURES) fs.rmSync(root, { recursive: true, force: true });
});

// --- run all claude cli preflight ---

// CI installs the Claude CLI only on a shard that runs a suite which starts it.
// Run-all names those suites, and it must stop such a shard when the CLI is missing.

const MARKER = 'the suite ran';

function fixture() {
  const root = fs.realpathSync(makeTempDir('dhpk-run-all-claude-cli-'));
  fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'));
  fs.cpSync(path.join(REPO, 'scripts', 'lib'), path.join(root, 'scripts', 'lib'), { recursive: true });
  for (const file of ['tests/run-all.js', 'tests/_lib/tinytest.js']) fs.copyFileSync(path.join(REPO, file), path.join(root, file));
  for (const name of ['frontmatter', 'unrelated']) {
    fs.writeFileSync(path.join(root, 'tests', `${name}.test.js`), [
      "const { test, run } = require('./_lib/tinytest');",
      `test('case', () => console.log(${JSON.stringify(MARKER)}));`,
      `run('${name}');`,
      '',
    ].join('\n'));
  }
  return root;
}

// `claude` is the exit status of a fake CLI, which comes first on PATH.
function runSuite(root, name, { claude, required = '1' }) {
  fs.writeFileSync(path.join(root, 'bin', 'claude'), `#!/bin/sh\nexit ${claude}\n`, { mode: 0o755 });
  return spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js'), path.join('tests', `${name}.test.js`)], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`, DHPK_TEST_JOBS: '1', DHPK_REQUIRE_CLAUDE_CLI: required },
  });
}

test('a required CLI that does not work stops the run before a suite that starts it', () => {
  const result = runSuite(fixture(), 'frontmatter', { claude: 127 });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /run-all Claude CLI preflight: .*claude-code-cli-version\.txt/);
  assert.ok(!result.stdout.includes(MARKER), result.stdout);
});

test('the run goes on when the CLI works, when it is not required, and for other suites', () => {
  const root = fixture();
  for (const [name, options] of [
    ['frontmatter', { claude: 0 }],
    ['frontmatter', { claude: 127, required: '' }],
    ['unrelated', { claude: 127 }],
  ]) {
    const result = runSuite(root, name, options);
    assert.strictEqual(result.status, 0, `${name} ${JSON.stringify(options)}: ${result.stderr}`);
    assert.ok(result.stdout.includes(MARKER), result.stdout);
  }
});

// The preflight passes for this CLI, so only the guard of the suite itself can stop a silent skip.
test('frontmatter fails when a required CLI answers --version and then cannot run', () => {
  const bin = fs.realpathSync(makeTempDir('dhpk-frontmatter-claude-cli-'));
  for (const [required, status] of [['1', 1], ['', 0]]) {
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n[ "$1" = --version ] && /bin/rm "$0"\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, [path.join(__dirname, 'frontmatter.test.js')], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, PATH: bin, DHPK_REQUIRE_CLAUDE_CLI: required },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.strictEqual(result.status, status, output);
    assert.match(output, required ? /'claude plugin validate --strict' is required here/ : /skipping official strict validation: 'claude plugin validate --strict'/);
  }
});

test('--needs-claude-cli prints one output line for a shard, and some CI shards need the CLI', () => {
  const answers = Array.from({ length: FULL_SHARD_COUNT }, (_, index) => {
    const result = spawnSync(process.execPath, [
      path.join(__dirname, 'run-all.js'), '--needs-claude-cli', '--shard-index', String(index), '--shard-count', String(FULL_SHARD_COUNT),
    ], { cwd: REPO, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /^needed=(true|false)\n$/);
    return result.stdout.trim();
  });
  const needed = answers.filter((answer) => answer === 'needed=true').length;
  assert.ok(needed === 1 || needed === 2, `two suites start the CLI, but ${needed} shards need it`);
});

// --- full suite evidence ---

const CLI = path.join(__dirname, '..', 'scripts', 'release', 'full-suite-evidence.js');
const COMMIT = 'a'.repeat(40);
const URL = 'https://github.com/hmj1026/dhpk/actions/runs/700';
const ACCEPTED = { accepted: true, run: { id: 700, attempt: 2, url: URL }, pull: { number: 33, headSha: 'c'.repeat(40) }, tree: 'b'.repeat(40) };
const REJECTED = { accepted: false, reason: 'tree-not-recorded', detail: 'CI plan x records no tested tree' };

function withFiles(body) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-full-suite-evidence-'));
  try {
    return body({ output: path.join(directory, 'output'), summary: path.join(directory, 'summary') });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function runMain(args, result) {
  const seen = [];
  let stdout = '';
  const code = main(args, {
    evidence: (input) => { seen.push(input); return result; }, github: {}, root: '/checkout', out: { write: (text) => { stdout += text; } },
  });
  return { code, seen, stdout };
}

test('an accepted result exits 0, writes accepted=true and links the run attempt in the summary', () => withFiles(({ output, summary }) => {
  const { code, seen, stdout } = runMain(['--repo', 'hmj1026/dhpk', '--commit', COMMIT, '--github-output', output, '--summary', summary], ACCEPTED);
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(seen.map(({ repo, commit, root }) => ({ repo, commit, root })), [{ repo: 'hmj1026/dhpk', commit: COMMIT, root: '/checkout' }]);
  assert.strictEqual(fs.readFileSync(output, 'utf8'), 'accepted=true\n');
  assert.ok(fs.readFileSync(summary, 'utf8').includes(`(${URL}/attempts/2)`));
  assert.match(stdout, /^accepted: /);
}));

test('a rejected result exits 1, names the reason, and writes no accepted output', () => withFiles(({ output, summary }) => {
  const { code, stdout } = runMain(['--repo', 'hmj1026/dhpk', '--commit', COMMIT, '--github-output', output, '--summary', summary], REJECTED);
  assert.strictEqual(code, 1);
  assert.match(stdout, /^rejected: tree-not-recorded: /);
  assert.ok(!fs.existsSync(output), 'no output may say accepted');
  assert.match(fs.readFileSync(summary, 'utf8'), /tree-not-recorded/);
}));

test('a plan value with a newline and a workflow command prints as one line in the log and the summary', () => withFiles(({ summary }) => {
  const repo = 'hmj1026/dhpk';
  const page = (endpoint) => `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=1`;
  const hostile = `${'c'.repeat(40)}\n::error::x`;
  const pull = { merged_at: 'x', base: { ref: 'main' }, head: { ref: 'develop', sha: 'c'.repeat(40), repo: { full_name: repo } }, merge_commit_sha: COMMIT, number: 1 };
  const ci = { id: 7, name: 'CI', head_sha: 'c'.repeat(40), status: 'completed', conclusion: 'success', run_attempt: 1, path: '.github/workflows/ci.yml',
    event: 'pull_request', head_branch: 'develop', repository: { full_name: repo }, head_repository: { full_name: repo } };
  const github = memoryAdapter({
    json: {
      [page(`repos/${repo}/commits/${COMMIT}/pulls`)]: [pull],
      [page(`repos/${repo}/actions/runs?head_sha=${'c'.repeat(40)}`)]: { total_count: 1, workflow_runs: [ci] },
      [page(`repos/${repo}/actions/runs/7/artifacts`)]: { total_count: 1, artifacts: [{ id: 9, name: 'dhpk-ci-plan-7-1', expired: false }] },
    },
    bytes: { [`repos/${repo}/actions/artifacts/9/zip`]: zipOf({ 'ci-plan.json': JSON.stringify({ identities: { headSha: hostile } }) }) },
  });
  let stdout = '';
  const code = main(['--repo', repo, '--commit', COMMIT, '--summary', summary], { github, out: { write: (text) => { stdout += text; } } });
  assert.strictEqual(code, 1);
  assert.strictEqual(stdout.trimEnd().split('\n').length, 1, stdout);
  assert.ok(/^rejected: plan-invalid: /.test(stdout));
  const written = fs.readFileSync(summary, 'utf8');
  assert.ok(!/^::/m.test(written) && !/^::/m.test(stdout), 'no line may start a workflow command');
}));

test('missing, malformed or unknown arguments exit 2 without asking GitHub', () => {
  const bad = [[], ['--repo', 'hmj1026/dhpk'], ['--repo', 'nope', '--commit', COMMIT], ['--repo', 'hmj1026/dhpk', '--commit', 'abc'],
    ['--repo', 'hmj1026/dhpk', '--commit', COMMIT, '--extra', 'x'],
    ['--repo', 'other/repo', '--repo', 'hmj1026/dhpk', '--commit', COMMIT], ['--repo', 'hmj1026/dhpk', '--commit', COMMIT, '--summary']];
  for (const args of bad) {
    const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: path.dirname(process.execPath) } });
    assert.strictEqual(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /usage: node scripts\/release\/full-suite-evidence\.js/);
  }
});

// --- test reduction baseline ---

test('writes test line counts, hook size, and script coverage', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-reduction-baseline-'));
  const script = path.resolve(__dirname, '../scripts/ci/test-reduction-baseline.js');

  try {
    const fixtures = {
      'tests/a.test.js': 'one\ntwo\n',
      'tests/nested/helper.js': 'unterminated line',
      'tests/fixtures/excluded.js': 'fixture\n',
      'tests/not-javascript.txt': 'ignored\n',
      'scripts/validate/test-hooks.sh': '#!/bin/bash\n\ntrue\n',
      '.coverage/coverage-summary.json': JSON.stringify({
        total: { lines: { total: 4, covered: 3, pct: 75 } },
        [path.join(root, 'scripts/example.js')]: { lines: { pct: 75 } },
        [path.join(root, 'scripts/uncovered.js')]: { lines: { pct: 0 } },
        [path.join(root, 'scripts-other/excluded.js')]: { lines: { pct: 0 } },
      }),
    };
    for (const [file, contents] of Object.entries(fixtures)) {
      const destination = path.join(root, file);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, contents);
    }

    execFileSync(process.execPath, [script], { cwd: root });
    const baseline = JSON.parse(fs.readFileSync(path.join(root, 'docs/evidence/test-reduction-baseline.json'), 'utf8'));
    assert.deepEqual(baseline, {
      tests: {
        fileCount: 2,
        totalLines: 3,
        linesByFile: { 'tests/a.test.js': 2, 'tests/nested/helper.js': 1 },
      },
      hookTestLines: 3,
      scriptCoverage: {
        lines: { total: 4, covered: 3, pct: 75 },
        linePctByFile: { 'scripts/example.js': 75, 'scripts/uncovered.js': 0 },
      },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('exits 2 with guidance when the coverage summary is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-reduction-baseline-missing-'));
  const script = path.resolve(__dirname, '../scripts/ci/test-reduction-baseline.js');

  try {
    const result = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.ok(result.stderr.includes('run `npm run coverage` first'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('run-all-records');
