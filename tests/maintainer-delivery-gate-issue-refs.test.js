'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { runGate, calls, withFixture } = require('./_lib/delivery-gate-fixture');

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

run('maintainer-delivery-gate-issue-refs');
