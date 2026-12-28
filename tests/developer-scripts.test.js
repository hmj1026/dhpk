'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');
const {
  COMMANDS,
  SCHEMA,
  discoverModels,
  loadObservation,
  parseArgs,
  parseModelIds,
  statusForObservation,
} = require('../scripts/ci/discover-models');

// --- pre route ---

// Coverage for skills/flow-guide/scripts/pre-route.sh — deterministic query ->
// route-table matcher. Asserts all three documented output paths (MATCH /
// NO_MATCH / NO_QUERY) using a scratch DHPK_ROUTE_TABLE override so it never
// depends on the real route-table.json contents drifting.

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'skills', 'flow-guide', 'scripts', 'pre-route.sh');
const REAL_TABLE = path.join(ROOT, 'skills', 'flow-guide', 'references', 'route-table.json');

function mkTable() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-route-'));
  const table = path.join(tmp, 'route-table.json');
  fs.writeFileSync(
    table,
    JSON.stringify({
      schema: 'dhpk.route-table.v2',
      rules: [{
        pattern: 'fix\\s+the\\s+bug',
        label: 'bugfix',
        target: { kind: 'skill', id: 'flow-guide' },
      }],
    })
  );
  return { tmp, table };
}

function runRoute(args, env) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, ...env },
  });
}

test('MATCH: query matching a rule prints MATCH<TAB>skill<TAB>label and exits 0', () => {
  const { tmp, table } = mkTable();
  try {
    const res = runRoute(['please fix the bug now'], { DHPK_ROUTE_TABLE: table });
    assert.strictEqual(res.status, 0, res.stderr);
    const parts = res.stdout.trim().split('\t');
    assert.deepStrictEqual(parts, ['MATCH', 'flow-guide', 'bugfix']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('NO_MATCH: query matching no rule prints NO_MATCH and exits 0', () => {
  const { tmp, table } = mkTable();
  try {
    const res = runRoute(['make me a sandwich'], { DHPK_ROUTE_TABLE: table });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), 'NO_MATCH');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('NO_QUERY: no args and no stdin prints NO_QUERY and exits 0', () => {
  // Redirect stdin from /dev/null so the script's `[ ! -t 0 ]` stdin-read
  // branch sees EOF immediately rather than blocking on the test runner's tty.
  const res = spawnSync('bash', ['-c', `bash "${SCRIPT}" < /dev/null`], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'NO_QUERY');
});

test('missing route table degrades to NO_MATCH (fail-soft)', () => {
  const res = runRoute(['please fix the bug now'], { DHPK_ROUTE_TABLE: '/no/such/table.json' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'NO_MATCH');
});

test('real create-pr route matches imperative requests but not incidental command-name mentions', () => {
  const cases = [
    ['please create a PR for this branch', true],
    ['open a pull request', true],
    ['draft PR for these commits', true],
    ['issue list: create-pr 前置檢查 git rev-list; hook noise; docs', false],
    ['audit mentions create-pr and release-creator command names', false],
  ];
  for (const [query, expected] of cases) {
    const res = runRoute([query], { DHPK_ROUTE_TABLE: REAL_TABLE });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.includes('\tcreate-pr\t'), expected, `${query}: ${res.stdout}`);
  }
});

test('flow-guide matcher uses its typed v2 route table', () => {
  const skillMatcher = path.join(ROOT, 'skills', 'flow-guide', 'scripts', 'pre-route.sh');
  const res = spawnSync('bash', [skillMatcher, 'please create a PR for this branch'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /create PR/);
  assert.match(res.stdout, /create-pr/);
});

test('specific security, bug, and Playwright routes outrank broad unit/integration matches', () => {
  const cases = [
    ['write unit tests for the changed behavior', 'tdd-workflow'],
    ['add integration tests for the endpoint', 'tdd-workflow'],
    ['close the integration coverage gap', 'tdd-workflow'],
    ['author a Playwright journey for checkout', 'e2e-runner'],
    ['fix the checkout bug and add integration tests', 'flow-guide'],
    ['run a security audit and add unit tests', 'change-verdict'],
    ['author a Playwright integration test for checkout', 'e2e-runner'],
  ];
  for (const [query, target] of cases) {
    const res = runRoute([query], {});
    assert.strictEqual(res.status, 0, res.stderr);
    const parts = res.stdout.trim().split('\t');
    assert.strictEqual(parts[0], 'MATCH', `${query}: ${res.stdout}`);
    assert.strictEqual(parts[1], target, `${query}: ${res.stdout}`);
    if (target === 'tdd-workflow' || target === 'e2e-runner') {
      assert.match(parts[2], /UNAVAILABLE/);
    }
  }
});

test('testPreRoute_explicitEmptyArgWithOpenStdin_returnsNoQueryWithoutBlocking', async () => {
  // An explicit "" argument must not fall back to stdin: under `npm run` the
  // inherited stdin stays open and the fallback `cat` would block forever.
  const child = spawn('bash', [SCRIPT, ''], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const timeout = setTimeout(() => {
    timedOut = true;
    child.stdin.destroy();
    child.kill('SIGKILL');
  }, ANSWER_LIMIT_MS);
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal }));
  });
  clearTimeout(timeout);
  assert.strictEqual(timedOut, false, `pre-route.sh blocked reading stdin: ${stderr}`);
  assert.strictEqual(result.status, 0, `${result.signal || stderr}`);
  assert.strictEqual(stdout.trim(), 'NO_QUERY');
});

// --- statusline ---

// Coverage for scripts/statusline/statusline.sh — dhpk plugin statusline.
// Runs against a scratch git repo with HOME redirected to a scratch dir (no
// ~/.claude/statusline.sh there), so the "global rich statusline" branch is
// deterministically skipped and only the dhpk prefix line is asserted.

const STATUSLINE_SCRIPT = path.join(ROOT, 'scripts', 'statusline', 'statusline.sh');

function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-repo-'));
  spawnSync('git', ['init', '-q', dir]);
  spawnSync('git', ['-C', dir, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  spawnSync('git', ['-C', dir, '-c', 'user.email=t@t.test', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return dir;
}

function mkHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-home-'));
}

const PAYLOAD = JSON.stringify({
  model: { id: 'claude-sonnet-5' },
  cwd: '/some/project',
  context_window: {},
});

function runStatusline(repo, home, env = {}) {
  return spawnSync('bash', ['-c', `printf '%s' "$DHPK_PAYLOAD" | bash "${STATUSLINE_SCRIPT}"`], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, HOME: home, DHPK_PAYLOAD: PAYLOAD, CLAUDE_PLUGIN_OPTION_HOOK_PROFILE: 'standard', ...env },
  });
}

test('clean repo: prefix line reports branch, +0 staged, ~0 modified, profile', () => {
  const repo = mkRepo();
  const home = mkHome();
  try {
    const res = runStatusline(repo, home);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '[main] +0 ~0 | profile=standard');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('modified file is reflected in the ~N modified count', () => {
  const repo = mkRepo();
  const home = mkHome();
  try {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
    spawnSync('git', ['-C', repo, 'add', 'a.txt']);
    spawnSync('git', ['-C', repo, '-c', 'user.email=t@t.test', '-c', 'user.name=test', 'commit', '-q', '-m', 'add a']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'y');
    const res = runStatusline(repo, home);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '[main] +0 ~1 | profile=standard');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('staged file is reflected in the +N staged count', () => {
  const repo = mkRepo();
  const home = mkHome();
  try {
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged\n');
    const add = spawnSync('git', ['-C', repo, 'add', 'staged.txt'], { encoding: 'utf8' });
    assert.strictEqual(add.status, 0, add.stderr);
    const res = runStatusline(repo, home);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '[main] +1 ~0 | profile=standard');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('each render uses one lock-free status for branch variants and file counts', () => {
  const home = mkHome();
  try {
    fs.writeFileSync(path.join(home, 'git'), [
      '#!/bin/sh', 'echo "$GIT_OPTIONAL_LOCKS $*" >> "$HOME/calls"',
      'printf "%s\\n" "$STATUS_OUTPUT"', 'exit "$RC"',
    ].join('\n'), { mode: 0o755 });
    for (const [header, branch] of [
      ['main...origin/main [ahead 1]', 'main'], ['HEAD (no branch)', '(detached)'],
      ['No commits yet on feat/a...origin/a', 'feat/a'], ['Initial commit on trunk', 'trunk'],
      ['', '(detached)'],
    ]) {
      const log = path.join(home, 'calls');
      fs.writeFileSync(log, '');
      const res = runStatusline(home, home, {
        PATH: home + path.delimiter + process.env.PATH, RC: header ? '0' : '128',
        STATUS_OUTPUT: '## ' + header + '\n?? other\n!! ignored\nMM both\nR  old -> new\n D gone',
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(fs.readFileSync(log, 'utf8'), '0 status --porcelain=v1 --branch --untracked-files=no\n');
      const counts = header ? '+2 ~2' : '+0 ~0';
      assert.strictEqual(res.stdout, '[' + branch + '] ' + counts + ' | profile=standard');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('all seven unmerged index states with dirty files match both Git diffs in detached HEAD', () => {
  const repo = mkRepo();
  const home = mkHome();
  try {
    const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
    git(['checkout', '-q', '--detach']);
    const hash = git(['hash-object', '-w', '--stdin'], 'base\n');
    const entries = [];
    for (let mask = 1; mask <= 7; mask++) {
      const file = 'conflict-' + mask;
      fs.writeFileSync(path.join(repo, file), 'dirty\n');
      for (const stage of [1, 2, 3]) {
        if (mask & (1 << (stage - 1))) entries.push('100644 ' + hash + ' ' + stage + '\t' + file);
      }
    }
    git(['update-index', '--index-info'], entries.join('\n') + '\n');
    const count = (...args) => git(['diff', ...args, '--name-only']).split('\n').length;
    fs.writeFileSync(path.join(home, 'git'), '#!/bin/sh\necho hit >> "$HOME/calls"\nPATH="$ORIGINAL_PATH" exec git "$@"\n', { mode: 0o755 });
    const res = runStatusline(repo, home, {
      PATH: home + path.delimiter + process.env.PATH, ORIGINAL_PATH: process.env.PATH,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '[(detached)] +' + count('--cached') + ' ~' + count() + ' | profile=standard');
    assert.strictEqual(fs.readFileSync(path.join(home, 'calls'), 'utf8'), 'hit\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('non-git render trims container names and matches exact Docker lines', () => {
  const home = mkHome();
  try {
    fs.writeFileSync(path.join(home, 'docker'), '#!/bin/sh\nprintf "web\\ndbX1\\napi\\n"\n', { mode: 0o755 });
    for (const [names, expected] of [[' web , , api\t,db.1 ', '2/3'], ['web,api', 'ok'], ['we', 'down']]) {
      const res = runStatusline(home, home, {
        PATH: home + path.delimiter + process.env.PATH, CLAUDE_PLUGIN_OPTION_DOCKER_CONTAINERS: names,
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout, '[(detached)] +0 ~0 | docker:' + expected + ' | profile=standard');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// --- health probe ---

const HEALTH_PROBE_SCRIPT = path.join(__dirname, '..', 'skills', 'feature-verify', 'scripts', 'health-probe.sh');

function fixture(codes) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-health-probe-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(tmp, 'codes'), `${codes.join('\n')}\n`);
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nhead -n 1 "$CODES_FILE"\ntail -n +2 "$CODES_FILE" > "$CODES_FILE.next"\nmv "$CODES_FILE.next" "$CODES_FILE"\n', { mode: 0o755 });
  return { tmp, bin, codesFile: path.join(tmp, 'codes') };
}

test('retries until a 2xx/3xx response and reports the successful attempt', () => {
  const f = fixture(['000', '503', '204']);
  try {
    const res = spawnSync('bash', [HEALTH_PROBE_SCRIPT, 'https://test.invalid/health'], {
      encoding: 'utf8', env: { ...process.env, PATH: `${f.bin}:${process.env.PATH}`, CODES_FILE: f.codesFile },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('reachable=true'));
    assert.ok(res.stdout.includes('attempt=3'));
    assert.ok(res.stdout.includes('http_code=204'));
  } finally { fs.rmSync(f.tmp, { recursive: true, force: true }); }
});

test('fails closed after exactly three unsuccessful attempts', () => {
  const f = fixture(['000', '500', '404', '200']);
  try {
    const res = spawnSync('bash', [HEALTH_PROBE_SCRIPT, 'https://test.invalid/health'], {
      encoding: 'utf8', env: { ...process.env, PATH: `${f.bin}:${process.env.PATH}`, CODES_FILE: f.codesFile },
    });
    assert.strictEqual(res.status, 1);
    assert.ok(res.stdout.includes('reachable=false'));
    assert.ok(res.stdout.includes('attempts=3'));
    assert.strictEqual(fs.readFileSync(f.codesFile, 'utf8').trim(), '200');
  } finally { fs.rmSync(f.tmp, { recursive: true, force: true }); }
});

// --- extract compact ---

// Coverage for skills/opsx-apply-resume/scripts/extract-compact.sh — extracts
// human-readable fields from a compact-*.json file via jq. Covers the happy
// path (populated fields, string vs object array items) and the two error
// paths (missing arg / missing file).

const EXTRACT_COMPACT_SCRIPT = path.join(ROOT, 'skills', 'opsx-apply-resume', 'scripts', 'extract-compact.sh');

function mkTmpFile(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-compact-'));
  const file = path.join(dir, 'compact.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return { dir, file };
}

function runScript(args) {
  return spawnSync('bash', [EXTRACT_COMPACT_SCRIPT, ...args], { encoding: 'utf8', timeout: 10000 });
}

test('populated compact file: extracts L0, goal, string + object list items', () => {
  const { dir, file } = mkTmpFile({
    L0: 'did the thing',
    session_goal: 'ship feature X',
    completed: ['step one', { task: 'step two' }],
    in_progress: ['step three'],
    key_decisions: [{ decision: 'use jq', reason: 'zero-dep' }],
    failed_approaches: [{ lesson: 'do not use sed for json' }],
  });
  try {
    const res = runScript([file]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('L0: did the thing'));
    assert.ok(res.stdout.includes('session_goal: ship feature X'));
    assert.ok(res.stdout.includes('  - step one'));
    assert.ok(res.stdout.includes('  - step two'));
    assert.ok(res.stdout.includes('  - step three'));
    assert.ok(res.stdout.includes('[use jq] zero-dep'));
    assert.ok(res.stdout.includes('lesson: do not use sed for json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('empty-array fields render as (none)', () => {
  const { dir, file } = mkTmpFile({ completed: [], in_progress: [], key_decisions: [], failed_approaches: [] });
  try {
    const res = runScript([file]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('L0: (未取得)'));
    const noneCount = (res.stdout.match(/\(none\)/g) || []).length;
    assert.strictEqual(noneCount, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing path argument → error, exit 1', () => {
  const res = runScript([]);
  assert.strictEqual(res.status, 1);
  assert.ok(res.stdout.includes('ERROR: no path provided'));
});

test('nonexistent file argument → error, exit 1', () => {
  const res = runScript(['/no/such/compact.json']);
  assert.strictEqual(res.status, 1);
  assert.ok(res.stdout.includes('ERROR: file not found'));
});

// --- discover models ---

test('model list parser keeps exact ids and removes headings/duplicates', () => {
  assert.deepStrictEqual(parseModelIds('Available models\nfoo-1 - Foo\nfoo-1\nbar_2\nTip: use --model'), ['foo-1', 'bar_2']);
});

test('discovery records source, version, time, ids, and explicit status', () => {
  const calls = [];
  const result = discoverModels({
    agent: 'agy', executable: 'agy', listArgs: ['models'], versionArgs: ['--version'], now: new Date('2026-09-16T00:00:00.000Z'),
    runner(command, args) {
      calls.push([command, args]);
      return args[0] === 'models'
        ? { status: 0, stdout: 'Available models\nfoo-1 - Foo\nbar-2\n', stderr: '' }
        : { status: 0, stdout: 'agy 1.0.0\n', stderr: '' };
    },
  });
  assert.strictEqual(result.schema, SCHEMA);
  assert.strictEqual(result.status, 'AVAILABLE');
  assert.strictEqual(result.agent, 'agy');
  assert.strictEqual(result.executable, 'agy');
  assert.strictEqual(result.source, 'agy models');
  assert.strictEqual(result.observed_at, '2026-09-16T00:00:00.000Z');
  assert.deepStrictEqual(result.model_ids, ['foo-1', 'bar-2']);
  assert.strictEqual(result.client_version, 'agy 1.0.0');
  assert.deepStrictEqual(calls, [
    ['agy', ['models']],
    ['agy', ['--version']],
  ]);
});

test('the retired Cursor CLI is refused as an unknown agent', () => {
  assert.deepStrictEqual(Object.keys(COMMANDS), ['claude', 'codex', 'agy']);
  assert.throws(() => parseArgs(['--agent', 'cursor']), /unsupported agent 'cursor'/);
});

test('missing observation is NOT_RUN and denied client is BLOCKED', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-model-observation-'));
  try {
    const missing = loadObservation(path.join(root, 'missing.json'));
    assert.strictEqual(missing.status, 'NOT_RUN');
    assert.strictEqual(statusForObservation({ executableFound: true, exitCode: 1, stderr: 'login required' }), 'BLOCKED');
    assert.strictEqual(statusForObservation({ executableFound: false, exitCode: 127 }), 'UNAVAILABLE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a real client exit 124 is recorded as a timeout, never as an available model list', () => {
  const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-model-discovery-124-')));
  try {
    const agy = path.join(bin, 'agy');
    fs.writeFileSync(agy, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agy 1.2.3"; exit 0; fi\necho "fixture-model - partial"\nexit 124\n', { mode: 0o755 });
    const result = discoverModels({ agent: 'agy', executable: agy, listArgs: ['models'], versionArgs: ['--version'] });
    assert.strictEqual(result.status, 'UNAVAILABLE');
    assert.deepStrictEqual(result.model_ids, []);
    assert.strictEqual(result.client_version, 'agy 1.2.3');
    assert.match(result.evidence, /timed out \(exit 124\)/);
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

run('developer-scripts');
