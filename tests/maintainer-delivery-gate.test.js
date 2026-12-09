'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'maintainer', 'delivery-gate.js');
const OWNER_REPO = 'hmj1026/dhpk';
const PR = 41;
const HEAD = 'a'.repeat(40);
const HEAD_LINE = `HEAD: ${HEAD}\n`;
const TITLE = 'Retro delivery guardrails';
const BODY = 'Delivery evidence is checked against this exact PR body.';
const GATE_FILE = 'scripts/maintainer/delivery-gate.js';
const FINGERPRINT_FILE = 'scripts/lib/content-fingerprint.js';
const BOUNDED_FILESYSTEM_FILE = 'scripts/lib/bounded-filesystem.js';
const GH_STUB = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GH_CALLS, JSON.stringify(args) + '\\n');
const endpoint = args[args.indexOf('api') + 1] || '';
const scenario = process.env.GH_SCENARIO || 'valid';
const head = process.env.GH_HEAD || '${HEAD}';
const body = scenario === 'non-string-body' ? null : ${JSON.stringify(BODY)};
let pullCount = 0;
if (scenario === 'gh-error') { process.stderr.write('API unavailable'); process.exit(1); }
if (endpoint.includes('/contents/')) {
  const file = endpoint.split('/contents/')[1].split('?')[0];
  if (scenario === 'contents-fail') { process.stderr.write('gh: Not Found (HTTP 404)'); process.exit(1); }
  if (scenario === 'contents-array') { process.stdout.write(JSON.stringify([{ name: file, sha: '${'8'.repeat(40)}' }])); process.exit(0); }
  if (scenario === 'contents-no-sha') { process.stdout.write(JSON.stringify({ name: file })); process.exit(0); }
  // git hash-object is the independent oracle: a matching run proves the gate's blob sha equals git's.
  const real = require('node:child_process').execFileSync('git', ['hash-object', file],
    { cwd: ${JSON.stringify(ROOT)}, encoding: 'utf8' }).trim();
  const stale = (scenario === 'stale-gate-script' && file === ${JSON.stringify(GATE_FILE)}) ||
    (scenario === 'stale-fingerprint' && file === ${JSON.stringify(FINGERPRINT_FILE)}) ||
    (scenario === 'stale-bounded-filesystem' && file === ${JSON.stringify(BOUNDED_FILESYSTEM_FILE)});
  process.stdout.write(JSON.stringify({ name: file, sha: stale ? '${'9'.repeat(40)}' : real }));
} else if (endpoint.includes('/pulls/${PR}')) {
  const all = fs.readFileSync(process.env.GH_CALLS, 'utf8').trim().split('\\n')
    .map((line) => JSON.parse(line)).filter((call) => call[0] === 'api' && call[1].includes('/pulls/${PR}'));
  pullCount = all.length;
  const changed = scenario === 'head-changes-before-merge' && pullCount > 1;
  const draftChanged = scenario === 'draft-before-merge' && pullCount > 1;
  const merged = ['merge-readback', 'no-rules-merge'].includes(scenario) && fs.existsSync(process.env.GH_MERGE_MARKER);
  process.stdout.write(JSON.stringify({
    number: ${PR}, state: merged ? 'closed' : 'open', merged,
    draft: ['draft', 'draft-conflict'].includes(scenario) || draftChanged, base: { ref: scenario === 'release-base' ? 'release/x' : 'develop' },
    head: { sha: changed ? '${'b'.repeat(40)}' : head },
    title: ${JSON.stringify(TITLE)}, body,
    review_decision: 'APPROVED', mergeable: ['conflict', 'draft-conflict'].includes(scenario) ? false : true,
    merge_commit_sha: merged ? head : null,
  }));
} else if (endpoint.includes('/branches/develop/protection')) {
  if (['modern-rules', 'modern-rules-other-check', 'protection-404', 'no-rules-behind', 'no-rules-failed-check',
    'no-rules-merge', 'no-rules-bad-compare', 'rules-pull-request-only'].includes(scenario)) {
    process.stderr.write('gh: Not Found (HTTP 404)'); process.exit(1);
  }
  process.stdout.write(JSON.stringify(scenario === 'missing-rules' ? {} : scenario === 'reviews-only-protection' ? {
    required_pull_request_reviews: { required_approving_review_count: 1 },
  } : {
    required_status_checks: { contexts: ['Validate harness assets'], checks: [{ context: 'Validate harness assets', app_id: 15368 }] },
    required_pull_request_reviews: scenario === 'classic-review-required' ? { required_approving_review_count: 1 } : null,
  }));
} else if (endpoint.includes('/rules/branches/develop')) {
  process.stdout.write(JSON.stringify(scenario === 'modern-rules' ? [{
    type: 'required_status_checks', parameters: {
      required_status_checks: [{ context: 'Validate harness assets', integration_id: 15368 }],
    },
  }] : scenario === 'modern-rules-other-check' ? [{
    type: 'required_status_checks', parameters: {
      required_status_checks: [{ context: 'Some other check', integration_id: 15368 }],
    },
  }] : scenario === 'modern-review-required' || scenario === 'rules-pull-request-only' ? [{
    type: 'pull_request', parameters: { required_approving_review_count: 1 },
  }] : []));
} else if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({ reviewDecision: scenario === 'review-needed' ? 'REVIEW_REQUIRED' : ['empty-review', 'classic-review-required', 'modern-review-required'].includes(scenario) ? '' : 'APPROVED' }));
} else if (endpoint.includes('/check-runs')) {
  let conclusion = 'success';
  let status = 'completed';
  let runHead = head;
  let appId = 15368;
  if (scenario === 'missing-check') process.stdout.write(JSON.stringify({ total_count: 0, check_runs: [] }));
  else {
    if (scenario === 'pending-check' || scenario === 'older-green-newer-pending') { status = 'in_progress'; conclusion = null; }
    if (scenario === 'failed-check' || scenario === 'no-rules-failed-check') conclusion = 'failure';
    if (scenario === 'stale-check') runHead = '${'c'.repeat(40)}';
    if (scenario === 'wrong-app') appId = 99999;
    const currentRun = {
      id: 200, name: 'Validate harness assets', status, conclusion, head_sha: runHead,
      started_at: '2026-10-29T00:00:00Z',
      app: { id: appId }, completed_at: status === 'completed' ? '2026-10-29T00:00:00Z' : null,
    };
    const checkRuns = scenario === 'older-failed-newer-green' ? [
      { ...currentRun, id: 19, conclusion: 'failure' }, currentRun,
    ] : scenario === 'older-green-newer-pending' ? [
      { ...currentRun, id: 19, status: 'completed', conclusion: 'success', completed_at: '2026-10-28T00:00:00Z' },
      currentRun,
    ] : [currentRun];
    const paginated = scenario === 'paginated-checks';
    const secondPage = endpoint.includes('page=2');
    process.stdout.write(JSON.stringify(paginated ? {
      total_count: 101,
      check_runs: secondPage ? [currentRun] : Array.from({ length: 100 }, (_, id) => ({
        ...currentRun, id: id + 1, conclusion: 'failure',
      })),
    } : { total_count: checkRuns.length, check_runs: checkRuns }));
  }
} else if (endpoint.includes('/commits/') && endpoint.includes('/status?')) {
  const state = scenario === 'pending-status' ? 'pending' : scenario === 'failed-status' ? 'failure' : 'success';
  process.stdout.write(JSON.stringify({ state, statuses: state === 'success' ? [] : [{
    state, context: 'Validate harness assets',
  }] }));
} else if (endpoint.includes('/compare/develop...')) {
  process.stdout.write(JSON.stringify(scenario === 'no-rules-bad-compare' ? { ahead_by: 1 }
    : { behind_by: scenario === 'no-rules-behind' ? 3 : 0, ahead_by: 1 }));
} else if (args[0] === 'pr' && args[1] === 'merge') {
  fs.writeFileSync(process.env.GH_MERGE_MARKER, '1');
  process.env.GH_MERGE_CALLED = '1';
  process.stdout.write('merged\\n');
} else {
  process.stderr.write('unexpected gh invocation: ' + JSON.stringify(args) + '\\n');
  process.exitCode = 91;
}
`;

function makeFixture({ scenario = 'valid', evidenceOverrides = {}, prHead = HEAD,
  localLogContent = `${HEAD_LINE}PASS: 372/372 test file(s) passed\n` } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-delivery-gate-'));
  const bin = path.join(directory, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });
  const localLog = path.join(directory, 'local.log');
  const reviewReport = path.join(directory, 'review.md');
  fs.writeFileSync(localLog, localLogContent);
  fs.writeFileSync(reviewReport, 'APPROVE: no findings\n');
  const bodySha256 = crypto.createHash('sha256').update(BODY).digest('hex');
  const evidence = {
    schema: 'dhpk.delivery-evidence.v1',
    headSha: HEAD,
    local: { headSha: HEAD, status: 'PASS', command: 'npm test -- --filter delivery', logPath: localLog },
    review: { headSha: HEAD, status: 'APPROVE', reviewers: ['reviewer-one'], reportPath: reviewReport },
    metadata: { title: TITLE, bodySha256 },
    ...evidenceOverrides,
  };
  const evidencePath = path.join(directory, 'evidence.json');
  fs.writeFileSync(evidencePath, JSON.stringify(evidence));
  const callsPath = path.join(directory, 'gh-calls.jsonl');
  const mergeMarker = path.join(directory, 'merge-called');
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
    GH_CALLS: callsPath,
    GH_MERGE_MARKER: mergeMarker,
    GH_SCENARIO: scenario,
    GH_HEAD: prHead,
  };
  const args = [CLI, '--repo', OWNER_REPO, '--pr', String(PR), '--head', HEAD, '--evidence', evidencePath];
  return { directory, evidencePath, localLog, callsPath, mergeMarker, env, args };
}

function runCli(fixture, args, env = {}) {
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...fixture.env, ...env },
    timeout: 15000,
  });
}

function runGate(fixture, extraArgs = [], env = {}) {
  return runCli(fixture, [...fixture.args, ...extraArgs], env);
}

function metadataArgs() {
  return [CLI, '--repo', OWNER_REPO, '--pr', String(PR), '--print-metadata'];
}

function calls(fixture) {
  if (!fs.existsSync(fixture.callsPath)) return [];
  return fs.readFileSync(fixture.callsPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function withFixture(options, fn) {
  const fixture = makeFixture(options);
  try { return fn(fixture); } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
}

test('local log accepts the final full-suite PASS summary', () => withFixture({
  localLogContent: `test output\n${HEAD_LINE}\nPASS: 372/372 test file(s) passed\n\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PASS/);
}));

test('local log blocks a FAIL summary and reports its path and summary line', () => withFixture({
  localLogContent: `test output\n${HEAD_LINE}FAIL: 2/372 test file(s) failed\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.ok(`${result.stdout}${result.stderr}`.includes(fixture.localLog));
  assert.match(`${result.stdout}${result.stderr}`, /FAIL: 2\/372 test file\(s\) failed/);
}));

test('local log blocks a FAIL summary even if its final line later claims PASS', () => withFixture({
  localLogContent: `${HEAD_LINE}FAIL: 2/372 test file(s) failed\nPASS: 372/372 test file(s) passed\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /FAIL: 2\/372 test file\(s\) failed/);
}));

test('local log blocks when its final nonempty line has no recognized summary', () => withFixture({
  localLogContent: `${HEAD_LINE}PASS: 372/372 test file(s) passed\nverification ended\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /verification ended/);
}));

test('local log accepts a chained VERDICT PASS summary', () => withFixture({
  localLogContent: `chained command output\n${HEAD_LINE}VERDICT: PASS | /tmp/chained.log\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}));

test('local log blocks any chained VERDICT FAIL summary even if a later line says PASS', () => withFixture({
  localLogContent: `${HEAD_LINE}VERDICT: FAIL | tests failed | /tmp/chained.log\nVERDICT: PASS | /tmp/later.log\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /VERDICT: FAIL \| tests failed \| \/tmp\/chained\.log/);
}));

test('local log blocks PASS 0/0', () => withFixture({
  localLogContent: `${HEAD_LINE}PASS: 0/0 test file(s) passed\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
}));

test('local log blocks a PASS count mismatch', () => withFixture({
  localLogContent: `${HEAD_LINE}PASS: 3/5 test file(s) passed\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
}));

test('local log accepts CRLF line endings ending in a valid PASS line', () => withFixture({
  localLogContent: `test output\r\nHEAD: ${HEAD}\r\nPASS: 372/372 test file(s) passed\r\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}));

test('local log blocks an empty or whitespace-only log', () => withFixture({
  localLogContent: ' \n\t\n',
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
}));

test('local log blocks the NOT RUN partial-pass summary', () => withFixture({
  localLogContent: `${HEAD_LINE}PASS: 10/10 executed test file(s) passed (0 failed; 3 NOT RUN due to dirty-tree precondition)\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
}));

test('local log blocks a FAIL summary with a name list and remainder suffix', () => withFixture({
  localLogContent: `${HEAD_LINE}FAIL: 12/372 test file(s) failed: a.test.js, b.test.js (+10 more)\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
}));

const OTHER_HEAD = 'b'.repeat(40);
const SUMMARIES = Object.freeze({
  'PASS: N/N': 'PASS: 372/372 test file(s) passed\n',
  'VERDICT: PASS': 'VERDICT: PASS | /tmp/chained.log\n',
});

function blockedOutput(result) {
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  return `${result.stdout}${result.stderr}`;
}

for (const [form, summary] of Object.entries(SUMMARIES)) {
  test(`local log (${form}) without a HEAD line blocks as a missing head line`, () => withFixture({
    localLogContent: `test output\n${summary}`,
  }, (fixture) => {
    assert.match(blockedOutput(runGate(fixture)), /no HEAD: line/);
  }));

  test(`local log (${form}) from another commit blocks and lists both shas`, () => withFixture({
    localLogContent: `HEAD: ${OTHER_HEAD}\n${summary}`,
  }, (fixture) => {
    const output = blockedOutput(runGate(fixture));
    assert.match(output, /does not match/);
    assert.ok(output.includes(OTHER_HEAD) && output.includes(HEAD), output);
  }));

  test(`local log (${form}) from a dirty tree blocks as dirty`, () => withFixture({
    localLogContent: `HEAD: ${HEAD} (dirty)\n${summary}`,
  }, (fixture) => {
    assert.match(blockedOutput(runGate(fixture)), /dirty/);
  }));

  test(`local log (${form}) with a clean matching HEAD line passes`, () => withFixture({
    localLogContent: `HEAD: ${HEAD}\n${summary}`,
  }, (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  }));
}

test('local log with several HEAD lines blocks when any one does not match', () => withFixture({
  localLogContent: `HEAD: ${HEAD}\nHEAD: ${OTHER_HEAD}\nHEAD: ${HEAD}\nPASS: 372/372 test file(s) passed\n`,
}, (fixture) => {
  const output = blockedOutput(runGate(fixture));
  assert.ok(output.includes(OTHER_HEAD), output);
}));

test('local log with several matching HEAD lines passes', () => withFixture({
  localLogContent: `HEAD: ${HEAD}\nHEAD: ${HEAD}\nPASS: 372/372 test file(s) passed\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}));

test('local log blocks an unparsable HEAD line fail-closed', () => {
  for (const line of [`HEAD: ${HEAD.slice(1)}`, 'HEAD: ', `HEAD: ${HEAD} (clean)`, `HEAD: ${HEAD.toUpperCase()}`]) {
    withFixture({ localLogContent: `${line}\nPASS: 372/372 test file(s) passed\n` }, (fixture) => {
      assert.match(blockedOutput(runGate(fixture)), /unparsable HEAD: line/, line);
    });
  }
});

test('an indented HEAD line is not the required head line', () => withFixture({
  localLogContent: `  HEAD: ${HEAD}\nPASS: 372/372 test file(s) passed\n`,
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /no HEAD: line/);
}));

test('an indented HEAD line with another sha is ignored beside a valid column-0 line', () => withFixture({
  localLogContent: `HEAD: ${HEAD}\n    HEAD: ${OTHER_HEAD}\nPASS: 372/372 test file(s) passed\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}));

test('a CRLF log with a valid column-0 HEAD line passes', () => withFixture({
  localLogContent: `output\r\nHEAD: ${HEAD}\r\nVERDICT: PASS | /tmp/chained.log\r\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}));

test('--help documents the HEAD line requirement for both success forms', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /"HEAD: <40-hex sha>"/);
  assert.match(result.stdout, /"\(dirty\)"|\(dirty\)/);
  assert.match(result.stdout, /either summary form/i);
});

test('valid current evidence and required checks pass without merging by default', () => withFixture({}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PASS/);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
  assert.ok(!fs.existsSync(fixture.mergeMarker), 'default check must not mutate the remote PR');
}));

test('draft PR passes read-only validation and reports its draft status', () => withFixture({ scenario: 'draft' }, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PASS/);
  assert.match(result.stdout, /draft/i);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
  assert.ok(!fs.existsSync(fixture.mergeMarker), 'read-only draft validation must not merge');
}));

test('draft PR blocks execute with a ready instruction and never merges', () => withFixture({ scenario: 'draft' }, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /draft/i);
  assert.match(`${result.stdout}${result.stderr}`, /ready/i);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
  assert.ok(!fs.existsSync(fixture.mergeMarker), 'a draft PR must not merge');
}));

test('draft PR still blocks read-only validation when another gate fails', () => withFixture({
  scenario: 'draft-conflict',
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /mergeability|conflict/i);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
}));

test('missing, pending, failed, stale, and wrong-app required checks block without merging', () => {
  for (const scenario of [
    'missing-check', 'pending-check', 'failed-check', 'stale-check', 'wrong-app', 'older-green-newer-pending',
    'pending-status', 'failed-status',
  ]) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture);
      assert.notStrictEqual(result.status, 0, `${scenario} should block`);
      assert.match(`${result.stdout}${result.stderr}`, /required|check|status/i, `${scenario}: ${result.stdout}${result.stderr}`);
      assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'), `${scenario} must not merge`);
    });
  }
});

test('without live develop rules the project baseline check and an up-to-date base still apply (#1275)', () => {
  for (const scenario of ['missing-rules', 'protection-404']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, scenario + result.stderr + result.stdout);
      const endpoints = calls(fixture).filter((args) => args[0] === 'api').map((args) => args[1]);
      assert.ok(endpoints.some((endpoint) => endpoint.includes(`/compare/develop...${HEAD}`)), `${scenario} must verify the branch is current with develop`);
      assert.ok(endpoints.some((endpoint) => endpoint.includes(`/commits/${HEAD}/check-runs`)), `${scenario} must still verify the baseline check`);
    });
  }
});

test('without live rules, a branch behind develop or a failing baseline check blocks', () => {
  for (const [scenario, reason] of [['no-rules-behind', /behind develop/], ['no-rules-failed-check', /required check not successful/]]) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture, ['--execute']);
      assert.notStrictEqual(result.status, 0, scenario);
      assert.match(`${result.stdout}${result.stderr}`, reason, scenario);
      assert.ok(!fs.existsSync(fixture.mergeMarker), `${scenario} must not merge`);
    });
  }
});

test('live rules that omit the harness check still block closed', () => withFixture({ scenario: 'modern-rules-other-check' }, (fixture) => {
  const result = runGate(fixture);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /Validate harness assets rule missing/);
  assert.ok(!fs.existsSync(fixture.mergeMarker));
}));

test('any live rule, even without a status check, disables the baseline and blocks closed', () => {
  for (const scenario of ['reviews-only-protection', 'rules-pull-request-only']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture, ['--execute']);
      assert.notStrictEqual(result.status, 0, scenario);
      assert.match(`${result.stdout}${result.stderr}`, /required|rule|protection/i, scenario);
      const endpoints = calls(fixture).filter((args) => args[0] === 'api').map((args) => args[1]);
      assert.ok(!endpoints.some((endpoint) => endpoint.includes('/compare/')), `${scenario} must not take the baseline path`);
      assert.ok(!fs.existsSync(fixture.mergeMarker), scenario);
    });
  }
});

test('baseline execute rechecks the base before merging and merges the exact head', () => withFixture({ scenario: 'no-rules-merge' }, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const all = calls(fixture);
  const compares = all.filter((args) => args[0] === 'api' && args[1].includes(`/compare/develop...${HEAD}`));
  assert.strictEqual(compares.length, 2, 'the pre-merge recheck must compare again');
  const mergeIndex = all.findIndex((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.ok(mergeIndex > all.lastIndexOf(compares[1]), 'merge must follow the second compare');
  assert.ok(all[mergeIndex].includes('--match-head-commit'));
}));

test('a malformed develop comparison blocks in baseline mode', () => withFixture({ scenario: 'no-rules-bad-compare' }, (fixture) => {
  const result = runGate(fixture);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /develop comparison unavailable/);
}));

test('local and review evidence need exact current heads and existing nonempty pointers', () => {
  const variants = [
    { local: { headSha: 'd'.repeat(40) } },
    { review: { headSha: 'e'.repeat(40) } },
    { local: null },
    { review: null },
    { local: { logPath: '/no/such/local-log' } },
    { review: { reportPath: '/no/such/review-report' } },
    { local: { status: 'FAIL' } },
    { review: { reviewers: [] } },
    { metadata: { bodySha256: null } },
  ];
  for (const override of variants) {
    const base = makeFixture();
    try {
      const evidence = JSON.parse(fs.readFileSync(base.evidencePath, 'utf8'));
      for (const [section, fields] of Object.entries(override)) {
        evidence[section] = fields === null ? null : { ...evidence[section], ...fields };
      }
      fs.writeFileSync(base.evidencePath, JSON.stringify(evidence));
      const result = runGate(base);
      assert.notStrictEqual(result.status, 0, JSON.stringify(override));
      assert.match(`${result.stdout}${result.stderr}`, /evidence|local|review|pointer/i);
      assert.ok(!fs.existsSync(base.mergeMarker));
    } finally { fs.rmSync(base.directory, { recursive: true, force: true }); }
  }
});

test('PR title and full body digest must match the delivery evidence', () => withFixture({
  evidenceOverrides: { metadata: { title: 'wrong', bodySha256: '0'.repeat(64) } },
}, (fixture) => {
  const result = runGate(fixture);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /title|body|digest|metadata/i);
  assert.ok(!fs.existsSync(fixture.mergeMarker));
}));

test('--print-metadata returns the REST body digest and its output passes read-only validation', () => withFixture({}, (fixture) => {
  const printed = runCli(fixture, metadataArgs());
  assert.strictEqual(printed.status, 0, printed.stderr + printed.stdout);
  const metadata = JSON.parse(printed.stdout);
  assert.deepStrictEqual(metadata, {
    title: TITLE,
    bodySha256: crypto.createHash('sha256').update(BODY).digest('hex'),
  });
  assert.strictEqual(printed.stdout.trim(), JSON.stringify(metadata), 'stdout must contain one JSON object');

  const evidence = JSON.parse(fs.readFileSync(fixture.evidencePath, 'utf8'));
  evidence.metadata = metadata;
  fs.writeFileSync(fixture.evidencePath, JSON.stringify(evidence));
  const validated = runGate(fixture);
  assert.strictEqual(validated.status, 0, validated.stderr + validated.stdout);
  assert.match(validated.stdout, /PASS/);
}));

test('--print-metadata rejects execute, head, and evidence options', () => withFixture({}, (fixture) => {
  for (const extra of [
    ['--execute'],
    ['--head', HEAD],
    ['--evidence', fixture.evidencePath],
  ]) {
    const result = runCli(fixture, [...metadataArgs(), ...extra]);
    assert.strictEqual(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr, /BLOCKED:.*--print-metadata/i);
  }
}));

test('--print-metadata blocks when the REST PR body is not a string', () => withFixture({ scenario: 'non-string-body' }, (fixture) => {
  const result = runCli(fixture, metadataArgs());
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr, /BLOCKED:.*body.*string/i);
}));

test('delivery gate help documents the exact REST body digest mode', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /--print-metadata/);
  assert.match(result.stdout, /REST API/);
  assert.match(result.stdout, /no added newline/);
});

test('PR head must remain the requested commit', () => withFixture({ prHead: 'f'.repeat(40) }, (fixture) => {
  const result = runGate(fixture);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /head|sha|commit/i);
  assert.ok(!fs.existsSync(fixture.mergeMarker));
}));

test('execute rechecks gates, uses only the exact normal merge command, then verifies merged head', () => withFixture({ scenario: 'merge-readback' }, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const mergeCalls = calls(fixture).filter((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.deepStrictEqual(mergeCalls, [[
    'pr', 'merge', String(PR), '--repo', OWNER_REPO, '--merge', '--match-head-commit', HEAD,
  ]]);
  assert.ok(fs.existsSync(fixture.mergeMarker));
  assert.ok(calls(fixture).filter((args) => args[0] === 'api' && args[1].includes(`/pulls/${PR}`)).length >= 2,
    'execution must refresh PR state and independently read it back');
}));

test('execute blocks if the PR head changes during its immediate pre-merge refresh', () => withFixture({
  scenario: 'head-changes-before-merge',
}, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /head|sha|commit/i);
  assert.ok(!fs.existsSync(fixture.mergeMarker));
}));

test('execute blocks if the PR becomes draft during its immediate pre-merge refresh', () => withFixture({
  scenario: 'draft-before-merge',
}, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /draft/i);
  const pullReads = calls(fixture).filter((args) => args[0] === 'api' && args[1].includes(`/pulls/${PR}`));
  assert.strictEqual(pullReads.length, 2, 'execute must validate the initial state and pre-merge refresh');
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
}));

test('production check-run reruns, pagination, and effective modern rules are accepted', () => {
  for (const scenario of ['older-failed-newer-green', 'paginated-checks', 'modern-rules', 'empty-review']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, scenario + result.stderr);
    });
  }
});

test('conflicting, unapproved, unavailable API, and unprotected PRs block', () => {
  for (const scenario of ['conflict', 'review-needed', 'gh-error', 'classic-review-required', 'modern-review-required']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture, ['--execute']);
      assert.notStrictEqual(result.status, 0, scenario);
      assert.ok(!fs.existsSync(fixture.mergeMarker), scenario);
    });
  }
});

test('merge command success without independently observed merged state stays blocked', () => withFixture({}, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /readback pending/);
  assert.ok(fs.existsSync(fixture.mergeMarker));
}));

test('unsafe or duplicate CLI arguments never reach gh', () => withFixture({}, (fixture) => {
  for (const args of [['--admin'], ['--repo', 'other/repo'], ['--pr', '-1'], ['--execute', '--execute']]) {
    const result = runGate(fixture, args);
    assert.notStrictEqual(result.status, 0);
    assert.deepStrictEqual(calls(fixture), []);
  }
}));

test('an empty review report blocks as invalid evidence after only the PR read and gate source lookups', () => withFixture({}, (fixture) => {
  const evidence = JSON.parse(fs.readFileSync(fixture.evidencePath, 'utf8'));
  fs.writeFileSync(evidence.review.reportPath, '  ');
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr, /^BLOCKED: invalid evidence pointer/);
  // The staleness check (#1818) runs first, so only the PR read and the source lookups precede the evidence block.
  assert.deepStrictEqual(calls(fixture).map((args) => args[1].replace(/\?.*$/, '')), [
    `repos/${OWNER_REPO}/pulls/${PR}`,
    `repos/${OWNER_REPO}/contents/${GATE_FILE}`,
    `repos/${OWNER_REPO}/contents/${FINGERPRINT_FILE}`,
    `repos/${OWNER_REPO}/contents/${BOUNDED_FILESYSTEM_FILE}`,
  ]);
}));

test('--help prints usage, flags, evidence schema, and exit codes with exit 0', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0, result.stderr);
  for (const text of ['--repo', '--pr', '--head', '--evidence', '--execute', 'dhpk.delivery-evidence.v1', 'bodySha256', 'reviewers', 'Exit codes:']) {
    assert.ok(result.stdout.includes(text), `help missing ${text}`);
  }
  assert.match(result.stdout, /read-only validation accepts draft PRs/i);
  assert.match(result.stdout, /--execute requires a nondraft PR/i);
  assert.match(result.stdout, /last nonempty line/i);
  assert.match(result.stdout, /FAIL:.*VERDICT: FAIL/i);
  assert.ok(!result.stdout.includes(ROOT), 'help must not leak the checkout path');
});

test('a gate source that differs from the base branch blocks before any other validation, with and without --execute', () => {
  for (const [scenario, file] of [
    ['stale-gate-script', GATE_FILE],
    ['stale-fingerprint', FINGERPRINT_FILE],
    ['stale-bounded-filesystem', BOUNDED_FILESYSTEM_FILE],
  ]) {
    for (const extra of [[], ['--execute']]) {
      withFixture({ scenario }, (fixture) => {
        const result = runGate(fixture, extra);
        const output = `${result.stdout}${result.stderr}`;
        assert.strictEqual(result.status, 2, `${scenario}: ${output}`);
        assert.match(result.stderr, /^BLOCKED: /);
        assert.ok(output.includes(file), `${scenario} must name ${file}`);
        assert.ok(output.includes('9'.repeat(40)), `${scenario} must show the base sha`);
        assert.match(output, /[a-f0-9]{40}/);
        assert.match(output, /synced with the base branch/);
        const all = calls(fixture);
        assert.ok(!all.some((args) => args[0] === 'pr'), `${scenario} must not reach pr commands`);
        assert.ok(!all.some((args) => args[0] === 'api' && /check-runs|protection|compare/.test(args[1])),
          `${scenario} must stop before other validation`);
        assert.ok(!fs.existsSync(fixture.mergeMarker));
      });
    }
  }
});

test('a failed or sha-less contents lookup blocks closed', () => {
  for (const scenario of ['contents-fail', 'contents-no-sha']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture, ['--execute']);
      assert.strictEqual(result.status, 2, `${scenario}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /^BLOCKED: /);
      assert.ok(result.stderr.includes(GATE_FILE), `${scenario} must name the file`);
      assert.ok(!fs.existsSync(fixture.mergeMarker));
    });
  }
});

test('a directory-style (array) contents response blocks closed', () => withFixture({ scenario: 'contents-array' }, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr, /^BLOCKED: gate source is stale or unverifiable/);
  assert.ok(!fs.existsSync(fixture.mergeMarker));
}));

test('the contents lookup uses the PR base ref, URL-encoded', () => withFixture({ scenario: 'release-base' }, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  const endpoints = calls(fixture).filter((args) => args[0] === 'api').map((args) => args[1]);
  for (const file of [GATE_FILE, FINGERPRINT_FILE, BOUNDED_FILESYSTEM_FILE]) {
    assert.ok(endpoints.includes(`repos/${OWNER_REPO}/contents/${file}?ref=release%2Fx`), `missing encoded lookup for ${file}`);
  }
}));

test('matching gate sources look up all checked files on the PR base ref and still pass', () => withFixture({}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const endpoints = calls(fixture).filter((args) => args[0] === 'api').map((args) => args[1]);
  for (const file of [GATE_FILE, FINGERPRINT_FILE, BOUNDED_FILESYSTEM_FILE]) {
    assert.ok(endpoints.includes(`repos/${OWNER_REPO}/contents/${file}?ref=develop`), `missing lookup for ${file}`);
  }
}));

test('GATE_SOURCES matches the full repo-internal require.cache closure when required', () => {
  const probe = `
    const path = require('node:path');
    const gate = require(${JSON.stringify(CLI)});
    const root = ${JSON.stringify(ROOT)};
    const loaded = Object.keys(require.cache)
      .map((file) => path.relative(root, file).split(path.sep).join('/'))
      .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split('/').includes('node_modules'));
    process.stdout.write(JSON.stringify({ GATE_SOURCES: gate.GATE_SOURCES, loaded }));
  `;
  const result = spawnSync(process.execPath, ['-e', probe], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0, `requiring delivery-gate.js must not run CLI or fail: ${result.stderr}`);
  assert.strictEqual(result.stderr, '', `requiring delivery-gate.js must not write to stderr: ${result.stderr}`);
  const { GATE_SOURCES, loaded } = JSON.parse(result.stdout);
  assert.ok(Array.isArray(GATE_SOURCES), 'GATE_SOURCES must be exported as an array');
  const gateSet = new Set(GATE_SOURCES);
  const loadedSet = new Set(loaded);
  assert.strictEqual(GATE_SOURCES.length, gateSet.size, 'GATE_SOURCES must not contain duplicates');
  const missingFromGateSources = loaded.filter((file) => !gateSet.has(file)).sort();
  const extraInGateSources = GATE_SOURCES.filter((file) => !loadedSet.has(file)).sort();
  assert.deepStrictEqual(
    { missingFromGateSources, extraInGateSources },
    { missingFromGateSources: [], extraInGateSources: [] },
    `GATE_SOURCES must match repo-internal require.cache closure: missing=[${missingFromGateSources.join(', ')}], extra=[${extraInGateSources.join(', ')}]`,
  );
});

test('--help documents the base-branch staleness check', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.match(result.stdout, /synced with the base branch/);
});

run('maintainer-delivery-gate');
