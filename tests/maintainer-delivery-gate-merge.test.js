'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const {
  OWNER_REPO,
  PR,
  HEAD,
  OTHER_HEAD,
  runGate,
  calls,
  withFixture,
  BODY,
  VALID_BRIEF,
} = require('./_lib/delivery-gate-fixture');
const { deleteMergedBranch } = require('../scripts/maintainer/delivery-gate');

// --- merge ---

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

// --- required checks ---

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

test('a malformed develop comparison blocks in baseline mode', () => withFixture({ scenario: 'no-rules-bad-compare' }, (fixture) => {
  const result = runGate(fixture);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /develop comparison unavailable/);
}));

test('production check-run reruns, pagination, and effective modern rules are accepted', () => {
  for (const scenario of ['older-failed-newer-green', 'paginated-checks', 'modern-rules', 'empty-review']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, scenario + result.stderr);
    });
  }
});

// --- brief ---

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

run('maintainer-delivery-gate-merge');
