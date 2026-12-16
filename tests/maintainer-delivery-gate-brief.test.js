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

test('all closing keywords, colon and same-repo references trigger local lookups only', () => {
  const refs = ['close #501', 'Closes: #502', 'CLOSED #503', 'fix #504', 'FiXeS #505',
    'fixed #506', 'resolve #507', 'resolves #508', 'resolved #509', 'Closes hmj1026/dhpk#510'];
  withFixture({ pullBody: [...refs, 'Closes other/repo#511'].join(', ') }, (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 0, result.stderr);
    const endpoints = calls(fixture).flat().filter((arg) => arg.includes('/issues/') && arg.includes('/comments'));
    assert.deepStrictEqual(endpoints.map((arg) => arg.match(/issues\/(\d+)/)[1]),
      refs.map((ref) => ref.split('#')[1]));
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

for (const [branch, pullBody, expected] of [
  ['feat/17-work', 'Part of #1913', ['17']],
  ['feat/17-work', '', ['17']],
  ['feat/17-work', '  \n ', ['17']],
  ['feat/17-work', '`Closes #1924 and #1898`', ['17']],
  ['feat/17-work', '```md\nCloses #1924\n```', ['17']],
  ['feat/17-work', '~~~\nFixes #1924\n~~~', ['17']],
  ['feat/17-work', '``a ` Closes #1924`` Fixes #21', ['17', '21']],
  ['feat/17-work', '~~~~\n~~~\n```\nFixes #1924\n~~~~~\nCloses #21', ['17', '21']],
  ['feat/17-work', '```\nResolves #1924', ['17']],
  ['feat/17-work', 'lone ` Closes #21', ['17', '21']],
  ['feat/17-work', 'example `a\nFixes #1924\nb` Closes #21', ['17', '21']],
  ['feat/17-work', '`'.repeat(200000), ['17']],
  ['feature/1942-work', 'Closes #1942. Part of #1913. Use #N to refer to #1926.', ['1942']],
  ['dependabot/github_actions/develop/setup-node', 'fix: #1669', []],
  ['feat/17-work', 'Closes #1924 and #1898. See #21', ['17', '1898', '1924']],
  ['docs/guide', 'FIXED: hmj1026/dhpk#1, #2, other/repo#3 and #4', ['1', '2', '4']],
  ['feat/17-work', 'Closes #0, #012, #123abc and #N', ['17']],
]) {
  test(branch + ' looks up only eligible issues for ' + JSON.stringify(pullBody.slice(0, 80)), () => {
    const legacy = branch.startsWith('dependabot/');
    withFixture({ branch, pullBody, legacy, reviewIssue: expected[0] }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, result.stderr);
      const lookups = calls(fixture).flat().filter((arg) => arg.includes('/issues/') && arg.includes('/comments'));
      assert.deepStrictEqual(lookups.map((arg) => arg.match(/issues\/(\d+)/)[1]).sort(), expected);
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
