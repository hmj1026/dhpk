'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { BODY, VALID_BRIEF, runGate, calls, withFixture } = require('./_lib/delivery-gate-fixture');

test('feature PRs into develop require a trusted passing brief for every Closes issue', () => {
  const pullBody = 'Closes #501\nCloses #502';
  withFixture({ pullBody }, (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
    const commentEndpoints = calls(fixture).filter((args) => args[0] === 'api' && args.some((arg) =>
      arg.includes('/issues/') && arg.includes('/comments'))).flatMap((args) => args);
    assert.ok(commentEndpoints.some((value) => value.includes('/issues/501/comments')));
    assert.ok(commentEndpoints.some((value) => value.includes('/issues/502/comments')));
  });
});

test('Closes #501, fixes #502 refuses the unbriefed second issue', () => {
  withFixture({ scenario: 'brief-missing-502', pullBody: 'Closes #501, fixes #502' }, (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /issue 502.*Agent Brief/i);
  });
});

test('feature PRs into develop block when a Closes issue has no trusted passing brief', () => {
  withFixture({ scenario: 'brief-missing', pullBody: 'Closes #501' }, (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 2, result.stderr + result.stdout);
    assert.match(`${result.stdout}${result.stderr}`, /issue 501.*Agent Brief/i);
  });
});

test('a passing correction cannot hide a defective full brief from the gate', () => {
  withFixture({ pullBody: 'Closes #501' }, (fixture) => {
    const result = runGate(fixture, [], {
      GH_BRIEF: VALID_BRIEF.replace('**Failure modes:**', ''),
      GH_CORRECTION: fs.readFileSync(path.join(__dirname, 'fixtures/agent-brief/1833-correction.md'), 'utf8'),
    });
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /issue 501[\s\S]*Failure modes/i);
  });
});

test('feature PRs refuse untrusted comments and trusted briefs missing Failure modes', () => {
  withFixture({ pullBody: 'Closes #501' }, (fixture) => {
    const untrusted = runGate(fixture, [], { GH_SCENARIO: 'brief-untrusted' });
    assert.strictEqual(untrusted.status, 2, untrusted.stderr);
    assert.match(untrusted.stderr, /issue 501.*ignored/i);
    const invalid = runGate(fixture, [], { GH_BRIEF: VALID_BRIEF.replace('**Failure modes:**', '') });
    assert.strictEqual(invalid.status, 2, invalid.stderr);
    assert.match(invalid.stderr, /issue 501[\s\S]*Failure modes/i);
  });
});

test('feature PRs into develop accept a future Brief-exempt line and print it', () => {
  const exemption = 'Brief-exempt: one-time migration exception (expires 2099-01-01)';
  withFixture({ legacy: true, pullBody: `Closes #501\n${exemption}` }, (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
    assert.ok(result.stdout.includes(exemption), result.stdout);
    assert.ok(!calls(fixture).some((args) => args.some((arg) => arg.includes('/issues/501/comments'))));
  });
});

test('feature PRs into develop reject expired and malformed Brief-exempt lines', () => {
  for (const line of [
    'Brief-exempt: expired exception (expires 2000-01-01)',
    'Brief-exempt: missing expiration date',
    'Brief-exempt: invalid calendar date (expires 2099-02-30)',
  ]) {
    withFixture({ pullBody: `Closes #501\n${line}` }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 2, result.stderr + result.stdout);
      assert.match(`${result.stdout}${result.stderr}`, /Brief-exempt/i);
    });
  }
});

test('feature PRs into develop fail operationally when GitHub cannot fetch issue comments', () => {
  withFixture({ scenario: 'brief-fetch-error', pullBody: 'Closes #501' }, (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 3, result.stderr + result.stdout);
    assert.match(`${result.stdout}${result.stderr}`, /gh failed|comment|issue/i);
  });
});

test('release and sync branches into develop do not invoke the brief check', () => {
  for (const branch of ['release/0.84.0', 'sync-develop']) {
    withFixture({ legacy: true, branch, pullBody: 'Closes #501' }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, `${branch}: ${result.stderr}${result.stdout}`);
      assert.ok(!calls(fixture).some((args) => args.some((arg) => arg.includes('/issues/501/comments'))));
    });
  }
});

for (const [branch, pullBody, issue] of [
  ['feature/1920-chained-git-hook', 'Part of #1920', '1920'],
  ['fix/1833-regression', BODY, '1833'],
  ['docs/guide', 'Resolves: #123', '123'],
]) {
  test(branch + ' blocks an unbriefed issue ' + issue, () => {
    withFixture({ branch, pullBody, scenario: 'brief-missing', reviewIssue: issue }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, new RegExp('issue ' + issue + '.*Agent Brief', 'i'));
    });
  });
}

test('unnumbered branches without a local issue require an exemption', () => {
  for (const pullBody of [BODY, 'Closes other/repo#999', 'Part of #123']) {
    withFixture({ branch: 'docs/guide', pullBody }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 2, result.stdout + result.stderr);
      assert.strictEqual(result.stderr.trim(), 'BLOCKED: PR 41 names no issue in its branch or body; name the branch <type>/<issue>-<slug> or add a Brief-exempt line');
    });
  }
});

test('unsafe integer issue numbers are named and blocked', () => {
  withFixture({ pullBody: 'Closes #501 and #9007199254740992' }, (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /9007199254740992/);
  });
});

test('release and sync PRs pass without any issue reference', () => {
  for (const branch of ['release/0.84.0', 'sync-develop']) {
    withFixture({ branch, legacy: true }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, result.stderr);
    });
  }
});

run('maintainer-delivery-gate-brief');
