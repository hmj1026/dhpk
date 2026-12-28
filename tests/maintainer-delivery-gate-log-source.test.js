'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const {
  ROOT,
  CLI,
  OWNER_REPO,
  HEAD,
  HEAD_LINE,
  OTHER_HEAD,
  GATE_FILE,
  FINGERPRINT_FILE,
  BOUNDED_FILESYSTEM_FILE,
  CI_PLAN_FILE,
  CI_RECOVERY_FILE,
  GH_FILE,
  SOURCE_FILES,
  runGate,
  calls,
  withFixture,
  blockedOutput,
} = require('./_lib/delivery-gate-fixture');

// --- log source ---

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

const SUMMARIES = Object.freeze({
  'PASS: N/N': 'PASS: 372/372 test file(s) passed\n',
  'VERDICT: PASS': 'VERDICT: PASS | /tmp/chained.log\n',
});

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

test('a gate source that differs from the base branch blocks before any other validation, with and without --execute', () => {
  for (const [scenario, file] of [
    ['stale-gate-script', GATE_FILE],
    ['stale-fingerprint', FINGERPRINT_FILE],
    ['stale-bounded-filesystem', BOUNDED_FILESYSTEM_FILE],
    ['stale-ci-plan', CI_PLAN_FILE],
    ['stale-ci-runner-recovery', CI_RECOVERY_FILE],
    ['stale-gh', GH_FILE],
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
  for (const file of SOURCE_FILES) {
    assert.ok(endpoints.includes(`repos/${OWNER_REPO}/contents/${file}?ref=release%2Fx`), `missing encoded lookup for ${file}`);
  }
}));

test('matching gate sources look up all checked files on the PR base ref and still pass', () => withFixture({}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const endpoints = calls(fixture).filter((args) => args[0] === 'api').map((args) => args[1]);
  for (const file of SOURCE_FILES) {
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

// --- issue refs ---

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

run('maintainer-delivery-gate-log-source');
