'use strict';

const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
const { OWNER_REPO, PR, HEAD, OTHER_HEAD, runGate, calls, withFixture } = require('./_lib/delivery-gate-fixture');
const { deleteMergedBranch } = require('../scripts/maintainer/delivery-gate');

const deletes = (fixture) => calls(fixture).filter((args) => args.includes('DELETE'));

// In-process stand-in for the gate's gh helper, so the keep-reasons need no CLI run each.
function cleanup(ref, { repo = { full_name: OWNER_REPO }, sha = HEAD, open = [], failAt } = {}) {
  const seen = [];
  const line = deleteMergedBranch(OWNER_REPO, { head: { ref, repo } }, HEAD, (args) => {
    seen.push(args);
    const step = args.includes('DELETE') ? 'delete' : args[1].includes('/git/ref/') ? 'ref' : 'pulls';
    if (step === failAt) throw new Error('gh command failed');
    if (step === 'ref') return sha === null ? null : JSON.stringify({ object: { sha } });
    return step === 'pulls' ? JSON.stringify(open) : '';
  });
  return { line, seen, deleted: seen.filter((args) => args.includes('DELETE')) };
}

test('branch cleanup deletes an unused same-repository head and encodes each ref part', () => {
  const { line, seen } = cleanup("feature/a#b('c')&d");
  const encoded = 'feature/a%23b%28%27c%27%29%26d';
  assert.deepStrictEqual(seen, [
    ['api', `repos/${OWNER_REPO}/git/ref/heads/${encoded}`],
    ['api', `repos/${OWNER_REPO}/pulls?state=open&base=${encoded}`],
    ['api', '-X', 'DELETE', `repos/${OWNER_REPO}/git/refs/heads/${encoded}`],
  ]);
  assert.strictEqual(line, "deleted remote branch feature/a#b('c')&d");
});

test('branch cleanup keeps fork heads, moved refs, used bases and protected names with a reason', () => {
  const cases = [
    ['feature/x', { repo: { full_name: 'other/dhpk' } }, /kept.*another repository/],
    ['feature/x', { repo: null }, /kept.*another repository/],
    ['feature/x', { sha: OTHER_HEAD }, /kept.*moved/],
    ['feature/x', { open: [{ number: 7 }] }, /kept.*open pull request.*#7/],
    ...['main', 'develop', 'release/1.2.0', 'hotfix/1.2.1', 'sync/develop'].map((ref) => [ref, {}, /kept.*protected/]),
  ];
  for (const [ref, options, reason] of cases) {
    const { line, deleted } = cleanup(ref, options);
    assert.match(line, reason, ref);
    assert.deepStrictEqual(deleted, [], ref);
  }
});

test('branch cleanup reports a gone branch and refuses an invalid name without calls', () => {
  const gone = cleanup('feature/x', { sha: null });
  assert.strictEqual(gone.line, 'remote branch feature/x is already gone');
  assert.deepStrictEqual(gone.deleted, []);
  for (const ref of ['', undefined, 'a..b', 'has space', 'feature/', '../main']) {
    const { line, seen } = cleanup(ref);
    assert.match(line, /^WARNING: .*kept.*not a valid branch name/, String(ref));
    assert.deepStrictEqual(seen, [], String(ref));
  }
});

test('branch cleanup turns each API failure into a warning with the command to run', () => {
  for (const failAt of ['ref', 'pulls', 'delete']) {
    const { line, deleted } = cleanup('feature/x', { failAt });
    assert.match(line, /^WARNING: .*kept/, failAt);
    assert.ok(line.includes(`gh api -X DELETE repos/${OWNER_REPO}/git/refs/heads/feature/x`), line);
    assert.strictEqual(deleted.length, failAt === 'delete' ? 1 : 0, failAt);
  }
});

test('a failing delete keeps the confirmed merge result and exit status', () => withFixture({ scenario: 'merge-delete-fails' }, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PASS: merged head [^\n]*\nWARNING: [^\n]*kept[^\n]*gh api -X DELETE/);
  assert.strictEqual(deletes(fixture).length, 1);
}));

test('valid current evidence and required checks pass without merging by default', () => withFixture({}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PASS/);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
  assert.ok(!fs.existsSync(fixture.mergeMarker), 'default check must not mutate the remote PR');
  assert.deepStrictEqual(deletes(fixture), [], 'default check must not delete a branch');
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
  assert.deepStrictEqual(deletes(fixture), [['api', '-X', 'DELETE', `repos/${OWNER_REPO}/git/refs/heads/feature/501-test`]]);
  assert.match(result.stdout, /PASS: merged head [^\n]*\ndeleted remote branch feature\/501-test/);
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
  assert.deepStrictEqual(deletes(fixture), [], 'an unconfirmed merge must not delete a branch');
}));

run('maintainer-delivery-gate-merge');
