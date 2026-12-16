'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  ROOT, CLI, OWNER_REPO, PR, HEAD, TITLE, BODY, SOURCE_FILES,
  makeFixture, runCli, runGate, metadataArgs, calls, withFixture,
} = require('./_lib/delivery-gate-fixture');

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
    ...SOURCE_FILES.map((file) => `repos/${OWNER_REPO}/contents/${file}`),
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

run('maintainer-delivery-gate-evidence');
