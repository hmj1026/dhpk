'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  ROOT, CLI, OWNER_REPO, PR, HEAD, TITLE, VALID_BRIEF, OTHER_HEAD,
  runCli, runGate, calls, withFixture, blockedOutput,
} = require('./_lib/delivery-gate-fixture');
const {
  REPORT_PLACEHOLDER, buildReportTemplate,
} = require('../scripts/lib/delivery-evidence');

const CHECK_BRANCH = 'feature/501-test';
const THREE_CRITERIA_BRIEF = VALID_BRIEF.replace(
  '- [ ] A passing brief allows validation (exit `0`).',
  '- [ ] First criterion with `cmd-one`.\n- [ ] Second criterion with `cmd-two`.\n- [ ] Third criterion with `cmd-three`.',
);

function templateArgs(overrides = {}) {
  return [
    CLI, '--print-report-template',
    '--repo', OWNER_REPO,
    '--round', overrides.round || '1',
    '--issue', overrides.issue || '501',
    '--branch', overrides.branch || CHECK_BRANCH,
    '--head', overrides.head || HEAD,
  ];
}

function writeEvidenceArgs(dir, overrides = {}) {
  const args = [
    CLI, '--write-evidence', dir,
    '--repo', OWNER_REPO,
    '--pr', overrides.pr || String(PR),
    '--head', overrides.head || HEAD,
    '--reviewers', overrides.reviewers || 'alice,bob',
  ];
  if (overrides.scope !== undefined) args.push('--scope', overrides.scope);
  return args;
}

function checkReportArgs(file, overrides = {}) {
  return [
    CLI, '--repo', OWNER_REPO, '--check-report', file,
    '--round', overrides.round || '1',
    '--issue', overrides.issue || '501',
    '--branch', overrides.branch || CHECK_BRANCH,
    '--head', overrides.head || HEAD,
  ];
}

function makeR1Report(verdict = 'APPROVE', branch = CHECK_BRANCH, head = HEAD, issue = '501') {
  return fillTemplate(buildReportTemplate({
    round: 1,
    roundHeader: `Round 1 of 2 · #${issue} · ${branch} · ${head}`,
    openCriteria: ['a passing brief allows validation (exit `0`)'],
  }), verdict);
}

function makeR2Report(verdict = 'APPROVE', branch = CHECK_BRANCH, head = HEAD, issue = '501') {
  return fillTemplate(buildReportTemplate({
    round: 2,
    roundHeader: `Round 2 of 2 · #${issue} · ${branch} · ${head}`,
  }), verdict);
}

function setupDir(fixture, files) {
  const dir = path.join(fixture.directory, 'gen');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const VALID_SIMPLIFY_REPORT = `Simplification pass: PASS
Simplification pass · ${CHECK_BRANCH} · ${HEAD}

## Angles
- Reuse: reviewed
- Simplification: reviewed
- Efficiency: reviewed
- Altitude: reviewed

### Skipped
- none

## Test Results
- Final: PASS — \`npm test\`
`;

function fillTemplate(template, verdict = 'APPROVE') {
  return template
    .replace(/^Verdict: .*$/m, `Verdict: ${verdict}`)
    .split(REPORT_PLACEHOLDER).join('PASS — verified');
}

test('round 1 template for three criteria includes AC1..AC3, failure modes, and fails --check-report unfilled', () => withFixture({}, (fixture) => {
  const res = runCli(fixture, templateArgs(), { GH_BRIEF: THREE_CRITERIA_BRIEF });
  assert.strictEqual(res.status, 0, res.stderr + res.stdout);
  const out = res.stdout;
  assert.match(out, /^Verdict: .*APPROVE.*CHANGES REQUESTED/m);
  assert.ok(out.includes(`Round 1 of 2 · #501 · ${CHECK_BRANCH} · ${HEAD}`), out);
  assert.match(out, /^## Findings$/m);
  assert.match(out, /^## Criteria$/m);
  for (const token of ['AC1', 'AC2', 'AC3', 'First criterion', 'Second criterion', 'Third criterion',
    'absent', 'invalid', 'unavailable', 'untrusted', REPORT_PLACEHOLDER]) {
    assert.ok(out.includes(token), `template missing ${token}`);
  }
  const file = path.join(fixture.directory, 'r1-unfilled.md');
  fs.writeFileSync(file, out);
  const check = runCli(fixture, checkReportArgs(file), { GH_BRIEF: THREE_CRITERIA_BRIEF });
  assert.strictEqual(check.status, 2, check.stderr + check.stdout);
}));

test('filled round 1 and round 2 templates pass --check-report with exit 0', () => {
  withFixture({}, (fixture) => {
    const r1Res = runCli(fixture, templateArgs({ round: '1' }), { GH_BRIEF: THREE_CRITERIA_BRIEF });
    assert.strictEqual(r1Res.status, 0, r1Res.stderr);
    const r1File = path.join(fixture.directory, 'r1-filled.md');
    fs.writeFileSync(r1File, fillTemplate(r1Res.stdout, 'CHANGES REQUESTED'));
    const r1Check = runCli(fixture, checkReportArgs(r1File, { round: '1' }), { GH_BRIEF: THREE_CRITERIA_BRIEF });
    assert.strictEqual(r1Check.status, 0, r1Check.stderr + r1Check.stdout);
  });
  withFixture({}, (fixture) => {
    const r2Res = runCli(fixture, templateArgs({ round: '2' }));
    assert.strictEqual(r2Res.status, 0, r2Res.stderr);
    assert.match(r2Res.stdout, /^## Fixes$/m);
    assert.match(r2Res.stdout, /^## Findings$/m);
    assert.doesNotMatch(r2Res.stdout, /^## Criteria$/m);
    assert.ok(r2Res.stdout.includes(`Round 2 of 2 · #501 · ${CHECK_BRANCH} · ${HEAD}`));
    assert.ok(!calls(fixture).flat().map(String).some((v) => v.includes('/comments')));
    const r2File = path.join(fixture.directory, 'r2-filled.md');
    fs.writeFileSync(r2File, fillTemplate(r2Res.stdout, 'APPROVE'));
    const r2Check = runCli(fixture, checkReportArgs(r2File, { round: '2' }));
    assert.strictEqual(r2Check.status, 0, r2Check.stderr + r2Check.stdout);
  });
});

test('a report with verdict set and one placeholder left is refused with the line number by --check-report and full gate', () => {
  withFixture({ pullBody: 'Closes #501' }, (fixture) => {
    const r1Res = runCli(fixture, templateArgs({ round: '1' }));
    assert.strictEqual(r1Res.status, 0, r1Res.stderr);
    const filledLines = fillTemplate(r1Res.stdout, 'APPROVE').split('\n');
    const targetIdx = filledLines.findIndex((line) => line.includes('untrusted'));
    assert.ok(targetIdx > 0);
    filledLines[targetIdx] = `- untrusted ${REPORT_PLACEHOLDER}`;
    const lineNum = targetIdx + 1;
    const reportPath = path.join(fixture.directory, 'review.md');
    fs.writeFileSync(reportPath, filledLines.join('\n'));

    const check = runCli(fixture, checkReportArgs(reportPath));
    assert.strictEqual(check.status, 2, check.stderr + check.stdout);
    assert.match(check.stderr, new RegExp(`line ${lineNum}\\b`), check.stderr);

    const gate = runGate(fixture);
    assert.strictEqual(gate.status, 2, gate.stderr + gate.stdout);
    assert.match(gate.stderr, new RegExp(`line ${lineNum}\\b`), gate.stderr);
  });
  withFixture({ pullBody: 'Closes #501' }, (fixture) => {
    const r2Res = runCli(fixture, templateArgs({ round: '2' }));
    assert.strictEqual(r2Res.status, 0, r2Res.stderr);
    const r2Lines = fillTemplate(r2Res.stdout, 'APPROVE').split('\n');
    const fixIdx = r2Lines.findIndex((line) => line.trim() === '## Fixes') + 2;
    r2Lines[fixIdx] = `- ${REPORT_PLACEHOLDER}`;
    const r2Path = path.join(fixture.directory, 'r2.md');
    fs.writeFileSync(r2Path, r2Lines.join('\n'));

    const check = runCli(fixture, checkReportArgs(r2Path, { round: '2' }));
    assert.strictEqual(check.status, 2, check.stderr + check.stdout);
    assert.match(check.stderr, new RegExp(`line ${fixIdx + 1}\\b`), check.stderr);

    const evidence = JSON.parse(fs.readFileSync(fixture.evidencePath, 'utf8'));
    evidence.review.rounds = [{ round: 1, reportPath: 'review.md' }, { round: 2, reportPath: 'r2.md' }];
    fs.writeFileSync(fixture.evidencePath, JSON.stringify(evidence));
    const gate = runGate(fixture);
    assert.strictEqual(gate.status, 2, gate.stderr + gate.stdout);
    assert.match(gate.stderr, new RegExp(`line ${fixIdx + 1}\\b`), gate.stderr);
  });
});

test('--write-evidence writes v2 evidence.json and a full read-only gate run passes', () => {
  withFixture({ branch: CHECK_BRANCH, pullBody: 'Closes #501' }, (fixture) => {
    const dir = setupDir(fixture, {
      'local.log': `HEAD: ${HEAD}\nPASS: 372/372 test file(s) passed\n`,
      'review-r1.md': makeR1Report('APPROVE'),
    });
    const writeRes = runCli(fixture, writeEvidenceArgs(dir));
    assert.strictEqual(writeRes.status, 0, writeRes.stderr + writeRes.stdout);
    const evidencePath = path.join(dir, 'evidence.json');
    const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    assert.strictEqual(evidence.schema, 'dhpk.delivery-evidence.v2');
    assert.strictEqual(evidence.headSha, HEAD);
    assert.strictEqual(evidence.local.logPath, 'local.log');
    assert.strictEqual(evidence.local.command, 'not recorded; see local.log');
    assert.deepStrictEqual(evidence.review.reviewers, ['alice', 'bob']);
    assert.deepStrictEqual(evidence.review.rounds, [{ round: 1, reportPath: 'review-r1.md' }]);
    assert.strictEqual(evidence.metadata.title, TITLE);
    assert.match(evidence.metadata.bodySha256, /^[a-f0-9]{64}$/);
    assert.strictEqual(evidence.simplificationPass, undefined);

    const gateArgs = [CLI, '--repo', OWNER_REPO, '--pr', String(PR), '--head', HEAD, '--evidence', evidencePath];
    const gate = runCli(fixture, gateArgs);
    assert.strictEqual(gate.status, 0, gate.stderr + gate.stdout);
    assert.match(gate.stdout, /PASS/);
  });
});

test('--write-evidence with round 2 and simplify.md records both rounds and simplificationPass', () => {
  withFixture({ branch: CHECK_BRANCH, pullBody: 'Closes #501' }, (fixture) => {
    const dir = setupDir(fixture, {
      'local.log': `HEAD: ${HEAD}\nPASS: 372/372 test file(s) passed\n`,
      'review-r1.md': makeR1Report('CHANGES REQUESTED'),
      'review-r2.md': makeR2Report('APPROVE'),
      'simplify.md': VALID_SIMPLIFY_REPORT,
    });
    const writeRes = runCli(fixture, writeEvidenceArgs(dir, { scope: 'full' }));
    assert.strictEqual(writeRes.status, 0, writeRes.stderr + writeRes.stdout);
    const evidencePath = path.join(dir, 'evidence.json');
    const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    assert.strictEqual(evidence.local.scope, 'full');
    assert.deepStrictEqual(evidence.review.rounds, [
      { round: 1, reportPath: 'review-r1.md' },
      { round: 2, reportPath: 'review-r2.md' },
    ]);
    assert.deepStrictEqual(evidence.simplificationPass, { headSha: HEAD, reportPath: 'simplify.md' });

    const gate = runCli(fixture, [CLI, '--repo', OWNER_REPO, '--pr', String(PR), '--head', HEAD, '--evidence', evidencePath]);
    assert.strictEqual(gate.status, 0, gate.stderr + gate.stdout);
  });
});

test('--write-evidence accepts --scope related and --scope validators with matching logs', () => {
  withFixture({ branch: CHECK_BRANCH, pullBody: 'Closes #501' }, (fixture) => {
    const r1 = makeR1Report('APPROVE');
    for (const [scope, log] of [
      ['related', `HEAD: ${HEAD}\nPASS: 5/5 test file(s) passed\n`],
      ['validators', `HEAD: ${HEAD}\nVERDICT: PASS | npm run validate\n`],
    ]) {
      const dir = setupDir(fixture, { 'local.log': log, 'review-r1.md': r1 });
      const res = runCli(fixture, writeEvidenceArgs(dir, { scope }));
      assert.strictEqual(res.status, 0, `${scope}: ${res.stderr}${res.stdout}`);
      const evidence = JSON.parse(fs.readFileSync(path.join(dir, 'evidence.json'), 'utf8'));
      assert.strictEqual(evidence.local.scope, scope);
      assert.strictEqual(evidence.local.command, 'not recorded; see local.log');
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const mismatchDir = setupDir(fixture, {
      'local.log': `HEAD: ${HEAD}\nPASS: 5/5 test file(s) passed\n`,
      'review-r1.md': r1,
    });
    const mismatch = runCli(fixture, writeEvidenceArgs(mismatchDir, { scope: 'validators' }));
    assert.strictEqual(mismatch.status, 2, mismatch.stderr + mismatch.stdout);
    assert.strictEqual(fs.existsSync(path.join(mismatchDir, 'evidence.json')), false);
  });
});

test('absent and invalid cases exit 2 and leave existing evidence.json byte-identical', () => {
  const sentinel = '{"existing":"keep-me-byte-identical"}\n';
  const validLog = `HEAD: ${HEAD}\nPASS: 10/10 test file(s) passed\n`;
  withFixture({ branch: CHECK_BRANCH, pullBody: 'Closes #501' }, (fixture) => {
    const validR1 = makeR1Report('APPROVE');
    const changesR1 = makeR1Report('CHANGES REQUESTED');
    const wrongHeadR1 = validR1.replace(HEAD, OTHER_HEAD);
    const placeholderR1 = buildReportTemplate({
      round: 1,
      roundHeader: `Round 1 of 2 · #501 · ${CHECK_BRANCH} · ${HEAD}`,
      openCriteria: ['a passing brief allows validation (exit `0`)'],
    }).replace(/^Verdict: .*$/m, 'Verdict: APPROVE');

    const cases = [
      ['missing local.log', { 'review-r1.md': validR1 }, {}, /local\.log/],
      ['missing review-r1.md', { 'local.log': validLog }, {}, /review-r1\.md/],
      ['failed log', { 'local.log': `HEAD: ${HEAD}\nFAIL: 1/10 test file(s) failed\n`, 'review-r1.md': validR1 }, {}, /failure/],
      ['log other head', { 'local.log': `HEAD: ${OTHER_HEAD}\nPASS: 10/10 test file(s) passed\n`, 'review-r1.md': validR1 }, {}, new RegExp(OTHER_HEAD)],
      ['report other head', { 'local.log': validLog, 'review-r1.md': wrongHeadR1 }, {}, /sha/i],
      ['last verdict not APPROVE', { 'local.log': validLog, 'review-r1.md': changesR1 }, {}, /APPROVE/],
      ['report with placeholder', { 'local.log': validLog, 'review-r1.md': placeholderR1 }, {}, /line \d+/],
      ['PR head mismatch', { 'local.log': validLog, 'review-r1.md': validR1 }, { GH_HEAD: OTHER_HEAD }, /head SHA/i],
      ['invalid simplify.md', { 'local.log': validLog, 'review-r1.md': validR1, 'simplify.md': VALID_SIMPLIFY_REPORT.replace(HEAD, OTHER_HEAD) }, {}, /sha/i],
    ];

    for (const [label, files, env, pattern] of cases) {
      const dir = setupDir(fixture, { ...files, 'evidence.json': sentinel });
      const res = runCli(fixture, writeEvidenceArgs(dir), env);
      assert.strictEqual(res.status, 2, `${label}: ${res.stderr}${res.stdout}`);
      assert.match(res.stderr, pattern, `${label}: ${res.stderr}`);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'evidence.json'), 'utf8'), sentinel, `${label} modified evidence.json`);
      const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
      assert.deepStrictEqual(leftovers, [], `${label} left temp files`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('absent Agent Brief exits 2 on round 1 template; unavailable GitHub exits non-zero and writes no file', () => {
  withFixture({ scenario: 'brief-missing' }, (fixture) => {
    const res = runCli(fixture, templateArgs({ round: '1' }));
    assert.strictEqual(res.status, 2, res.stderr + res.stdout);
  });
  withFixture({ scenario: 'brief-fetch-error' }, (fixture) => {
    const res = runCli(fixture, templateArgs({ round: '1' }));
    assert.strictEqual(res.status, 3, res.stderr + res.stdout);
  });
  withFixture({ branch: CHECK_BRANCH, pullBody: 'Closes #501' }, (fixture) => {
    const validR1 = makeR1Report('APPROVE');
    for (const [scenario, code] of [['gh-error', 2], ['brief-fetch-error', 3]]) {
      const dir = setupDir(fixture, {
        'local.log': `HEAD: ${HEAD}\nPASS: 10/10 test file(s) passed\n`,
        'review-r1.md': validR1,
      });
      const res = runCli(fixture, writeEvidenceArgs(dir), { GH_SCENARIO: scenario });
      assert.strictEqual(res.status, code, `${scenario}: ${res.stderr}`);
      assert.strictEqual(fs.existsSync(path.join(dir, 'evidence.json')), false);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('untrusted brief and report text are treated as data only and nothing is written outside <dir>', () => {
  withFixture({ branch: CHECK_BRANCH, pullBody: 'Closes #501' }, (fixture) => {
    const marker = path.join(fixture.directory, 'pwned');
    const untrustedBrief = VALID_BRIEF.replace('allows validation', `allows validation $(touch ${marker})`);
    const tmpl = runCli(fixture, templateArgs({ round: '1' }), { GH_BRIEF: untrustedBrief });
    assert.strictEqual(tmpl.status, 0, tmpl.stderr);
    assert.ok(tmpl.stdout.includes(`$(touch ${marker})`));
    assert.strictEqual(fs.existsSync(marker), false);

    const dir = setupDir(fixture, {
      'local.log': `HEAD: ${HEAD}\nPASS: 10/10 test file(s) passed\n`,
      'review-r1.md': `${fillTemplate(tmpl.stdout, 'APPROVE')}\n$(touch ${marker})\n`,
    });
    const res = runCli(fixture, writeEvidenceArgs(dir), { GH_BRIEF: untrustedBrief });
    assert.strictEqual(res.status, 0, res.stderr + res.stdout);
    assert.strictEqual(fs.existsSync(marker), false);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['evidence.json', 'local.log', 'review-r1.md']);
  });
});

test('--write-evidence rejects release, sync, Dependabot, and Brief-exempt PRs as schema v1 not supported', () => {
  for (const [branch, pullBody, scenario] of [
    ['release/0.84.0', 'Release notes'],
    ['release/0.84.0', 'Release notes', 'release-base'],
    ['sync-develop', 'Sync main'],
    ['dependabot/npm_and_yarn/foo-1.0.0', 'Bump foo'],
    ['feature/501-test', 'Closes #501\nBrief-exempt: migration (expires 2099-01-01)'],
  ]) {
    withFixture({ branch, pullBody, ...(scenario ? { scenario } : {}) }, (fixture) => {
      const dir = setupDir(fixture, {
        'local.log': `HEAD: ${HEAD}\nPASS: 10/10 test file(s) passed\n`,
        'review-r1.md': makeR1Report('APPROVE', branch),
      });
      const res = runCli(fixture, writeEvidenceArgs(dir));
      assert.strictEqual(res.status, 2, `${branch}: ${res.stderr}${res.stdout}`);
      assert.match(res.stderr, /schema v1 is not supported/i, `${branch}: ${res.stderr}`);
      assert.strictEqual(fs.existsSync(path.join(dir, 'evidence.json')), false);
    });
  }
});

test('round 1 template preserves original criterion text including corrections and indented continuations', () => withFixture({}, (fixture) => {
  const brief = VALID_BRIEF.replace(
    '- [ ] A passing brief allows validation (exit `0`).',
    '- [ ] Exits `0` for ABC.',
  );
  const correction = `> *This was generated by AI during triage.*

## Agent Brief: correction

**Current behavior:**
- Template test. Evidence: \`node tests/maintainer-delivery-gate-generate.test.js\`.

**Acceptance criteria, added:**
- [ ] Preserves \`UPPER\`
  and trailing dot.

**Acceptance criteria, removed:**
- none
`;
  const env = { GH_BRIEF: brief, GH_CORRECTION: correction };
  const res = runCli(fixture, templateArgs({ round: '1' }), env);
  assert.strictEqual(res.status, 0, res.stderr + res.stdout);
  assert.ok(res.stdout.includes('Exits `0` for ABC.'), res.stdout);
  assert.ok(res.stdout.includes('Preserves `UPPER` and trailing dot.'), res.stdout);

  const file = path.join(fixture.directory, 'r1-filled.md');
  fs.writeFileSync(file, fillTemplate(res.stdout, 'APPROVE'));
  const check = runCli(fixture, checkReportArgs(file, { round: '1' }), env);
  assert.strictEqual(check.status, 0, check.stderr + check.stdout);
}));

test('--help documents both --print-report-template and --write-evidence', () => {
  const res = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /--print-report-template/);
  assert.match(res.stdout, /--write-evidence/);
  assert.match(res.stdout, /--reviewers/);
  assert.match(res.stdout, /--scope/);
  assert.match(res.stdout, /placeholder/i);
  assert.match(res.stdout, /quotes/i);
});

test('bad CLI argument combinations for new modes exit 2', () => withFixture({}, (fixture) => {
  const dir = setupDir(fixture, {});
  for (const args of [
    [CLI, '--print-report-template', '--repo', OWNER_REPO, '--round', '1', '--issue', '501', '--branch', CHECK_BRANCH, '--head', HEAD, '--pr', '41'],
    [CLI, '--write-evidence', dir, '--repo', OWNER_REPO, '--pr', '41', '--head', HEAD],
    [CLI, '--write-evidence', dir, '--repo', OWNER_REPO, '--pr', '41', '--head', HEAD, '--reviewers', 'alice,', '--scope', 'full'],
    [CLI, '--write-evidence', dir, '--repo', OWNER_REPO, '--pr', '41', '--head', HEAD, '--reviewers', 'alice', '--scope', 'partial'],
  ]) {
    assert.ok(blockedOutput(runCli(fixture, args)));
  }
}));

run('maintainer-delivery-gate-generate');
