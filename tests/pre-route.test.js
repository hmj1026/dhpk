'use strict';

// Coverage for skills/flow-guide/scripts/pre-route.sh — deterministic query ->
// route-table matcher. Asserts all three documented output paths (MATCH /
// NO_MATCH / NO_QUERY) using a scratch DHPK_ROUTE_TABLE override so it never
// depends on the real route-table.json contents drifting.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');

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

run('pre-route');
