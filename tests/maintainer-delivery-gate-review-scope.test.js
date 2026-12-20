'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  ROOT, CLI, OWNER_REPO, HEAD, HEAD_LINE, VALID_BRIEF, OTHER_HEAD,
  GATE_FILE, FINGERPRINT_FILE, BOUNDED_FILESYSTEM_FILE, CI_EVIDENCE_FILE,
  planJson, runCli, runGate, calls, withFixture, blockedOutput,
} = require('./_lib/delivery-gate-fixture');

const readRule = (fileName) => fs.readFileSync(path.join(ROOT, 'rules', fileName), 'utf8');

// Verbatim #1942 round 1, including the blank line between header fields.
const REPORT_1942 = `Verdict: CHANGES REQUESTED

Round 1 of 2 · #1942 · feature/1942-brief-lint-failure-modes · 985a3c9162bdca894de355aca66814f7b9b384ab

1. **P1 blocking** — \`scripts/maintainer/check-agent-brief.js:145\`. A template brief with command evidence must pass. In \`tests/maintainer-delivery-gate.test.js:18\`'s VALID_BRIEF, replace the sole Current behavior bullet with “- The command exits 0. Evidence: \`/bin/true\` exits 0.” Expected lint exit 0. Observed exit 2, “Current behavior, bullet 1: run the command on the pinned version and paste it with the result”. Changing only the command to \`true\` or \`/usr/bin/true\` gave exit 0. All three commands actually exited 0. The two-component absolute path matches the library-ID pattern without any documentation context. Distinguish executable evidence from library IDs and retain the existing Context7 regression cases.

2. **P2 non-blocking** — \`scripts/maintainer/delivery-gate.js:297\`, \`AGENTS.md:22\`. The rule says each closed issue, while the brief expressly requires literal \`Closes #N\`. Fixture for in-memory validate was feature/test into develop, #501 with VALID_BRIEF, #502 with no brief, unrelated checks passing. Expected a lookup and refusal for each equivalent local closing form under the broader rule. Observed PASS with zero lookups for \`Closes: #502\`, \`Closes hmj1026/dhpk#502\` and each of close, closed, fix, fixes, fixed, resolve, resolves, resolved followed by #502. \`Closes #501, fixes #502\` passed after checking only #501. These are local policy gaps if accepting GitHub syntax. Case and repeated keywords work. Both \`CLOSES #502\` and \`Closes #501, closes #502\` reached #502 and blocked.

   [GitHub's closing syntax](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue) requires a keyword per issue, so skipping bare #502 in \`Closes #501, #502\` is fine. \`Closes other/repo#502\` passed unchecked, a gap only for a cross-repository policy. It must never be resolved as local #502. None of these forms auto-closes on merge to develop because the live default is main, consistent with \`docs/maintainer/issue-tracker.md:8\`. No literal \`Closes #N\` pass-through reproduced.

## Criteria

- AC1 PASS — #1926 bullets 4 and 5 and #1927 bullets 2 and 3 report pinned-command guidance. #1925 also flags bullet 5.
- AC2 PASS — #1924 through #1927 each report “Failure modes: field is missing”.
- AC3 PASS — #1926 reports “one deliverable per brief; split into issues”.
- AC4 FAIL — #1942 and the standard template pass, but finding 1 reproduces a valid template rejection.
- AC5 PASS — gate tests at \`tests/maintainer-delivery-gate.test.js:804–875\` check both issues, missing brief 2, valid 0, printed future waiver 0, expired 2, fetch failure 3 and release/sync 0.
- AC6 PASS — all three focused suites passed with prior assertions intact. Gate stub changes supply head ref, body digest and comment responses. Generated checks and validation have recorded exit 0 at this HEAD in \`.scratchpad/result-1942.txt:1–2,69–70\` (prior run only).
- Absent PASS — no comment gives lint 2 naming the heading and issue. Missing field gives a named lint error. Gate rejects both with issue 501.
- Invalid PASS — malformed, duplicate, missing and unexplained tags generate named diagnostics mapped to 2 at \`check-agent-brief.js:349–351\`. Expired, missing-date and impossible-date exemptions give 2 naming Brief-exempt.
- Unavailable PASS — simulated gh comment failure gives operational exit 3 before delivery.
- Untrusted PASS — NONE-only fixture gives 2 naming ignored comments. OWNER, MEMBER and COLLABORATOR are the allowlist at \`check-agent-brief.js:55,322\`.

## Additional checks

- \`delivery-gate.js:265–278,304–314,320,337–338\` hashes the gate and lint on startup, checks the original sources against the base on validation and additionally checks the lint before issue lookup. Stale and unverifiable source tests passed. It calls exported latestBriefComment and checkBrief in process. Only the shared fetcher invokes gh for comments.
- \`docs/maintainer/issue-tracker.md:15–33\` lists the nine fields and four tags in parser format. CLAUDE.md links to AGENTS.md. Rows 19–22 point to the correct scripts, subject to findings 1 and 2.
- Live issues (informational only) — #1939 and #1940 each lack a comment with the required heading. #1942 passes.

## Commands

- \`git branch --show-current\`, \`git rev-parse HEAD\`, \`git status --short\`, \`git diff origin/develop...HEAD\` — 0 each.
- \`gh api --paginate repos/hmj1026/dhpk/issues/1942/comments --jq '.[].body'\` and \`gh api repos/hmj1026/dhpk --jq .default_branch\` — 0 each.
- \`node tests/maintainer-check-agent-brief.test.js\` — 0 (57/57).
- \`node tests/maintainer-delivery-gate.test.js\` — 0 (68/68).
- \`node tests/agent-brief-label-check.test.js\` — 0 (21/21).
- \`node scripts/maintainer/check-agent-brief.js --repo hmj1026/dhpk --issue <n>\` — 1939 → 2, 1940 → 2, 1942 → 0.
- Node stdin probes — 0 each. Lint subprocesses with \`--file -\` returned 2, 0, 0 in finding 1 order. Finding 2 records validate returns and throws with mocked lookups.
- \`npm run check:generated\` and \`npm run validate\` — prior receipt 0 each, NOT_RUN independently in this read-only review.
`;

test('two rounds accept the #1942 report and a fixes-only approval at head', () => {
  const branch = 'feature/1942-brief-lint-failure-modes';
  withFixture({ branch, pullBody: 'Closes #1942' }, (fixture) => {
    const evidence = JSON.parse(fs.readFileSync(fixture.evidencePath));
    fs.writeFileSync(path.join(fixture.directory, 'first.md'), REPORT_1942);
    fs.writeFileSync(evidence.review.reportPath, `Verdict: APPROVE\nRound 2 of 2 · #1942 · ${branch} · ${HEAD}\n`);
    evidence.review.rounds = [{ round: 1, reportPath: 'first.md' }, { round: 2, reportPath: 'review.md' }];
    fs.writeFileSync(fixture.evidencePath, JSON.stringify(evidence));
    const result = runGate(fixture, [], { GH_BRIEF: VALID_BRIEF.replace('allows validation.',
      'allows validation.\n- [ ] Two\n- [ ] Three\n- [ ] Four\n- [ ] Five\n- [ ] Six') });
    assert.strictEqual(result.status, 0, result.stderr);
  });
});

for (const [name, rounds, expected] of [
  ['cap', [{}, {}, {}], /review: 3 rounds exceed the cap of 2; narrow or redesign the target/],
  ['missing rounds', undefined, /v2.*rounds/],
  ['order', [{ round: 2, reportPath: 'review.md' }], /round 1/],
  ['missing file', [{ round: 1, reportPath: 'missing.md' }], /missing.md/],
  ['outside', [{ round: 1, reportPath: CLI }], /outside/],
]) {
  test(`review v2 rejects ${name}`, () => withFixture({}, (fixture) => {
    const evidence = JSON.parse(fs.readFileSync(fixture.evidencePath));
    evidence.review.rounds = rounds;
    fs.writeFileSync(fixture.evidencePath, JSON.stringify(evidence));
    const result = runGate(fixture);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, expected);
  }));
}

test('v1 needs a v2 upgrade', () => withFixture({ legacy: true }, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /v2/);
}));

for (const [before, after, expected] of [
  ['Round 1', 'Round x', /header/],
  ['APPROVE', 'CHANGES REQUESTED', /verdict/i],
  [HEAD, OTHER_HEAD, /sha/i],
  ['## Criteria', '## Findings', /## Criteria/],
  ['AC1', 'AC10', /no Criteria line for AC1 of issue 501/],
  ['- untrusted', '## Other\n- untrusted', /no Criteria line for untrusted of issue 501/],
  ['AC1', 'A passing brief allows validation (exit `0`).', null],
]) {
  test(`round 1 checks ${expected || 'checkbox text'}`, () => withFixture({ pullBody: 'Closes #501' }, (fixture) => {
    const file = path.join(fixture.directory, 'review.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(before, after));
    const result = runGate(fixture);
    assert.strictEqual(result.status, expected ? 2 : 0, result.stderr);
    if (expected) assert.match(result.stderr, expected);
  }));
}

test('coverage includes criteria added by a trusted correction', () => withFixture({ pullBody: 'Closes #501' }, (fixture) => {
  const result = runGate(fixture, [], {
    GH_CORRECTION: fs.readFileSync(path.join(__dirname, 'fixtures/agent-brief/1833-correction.md'), 'utf8'),
  });
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /no Criteria line for AC2 of issue 501/);
}));

test('a report symlink cannot escape the evidence directory', () => withFixture({}, (fixture) => {
  const file = path.join(fixture.directory, 'review.md');
  fs.unlinkSync(file);
  fs.symlinkSync(CLI, file);
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /outside evidence directory/);
}));

test('the kernel review rule references the two-round gate cap', () => {
  assert.match(readRule('execution-policy-kernel.md'), /2 rounds.*REVIEW_ROUND_CAP/);
});

const RELATED_LOG = `${HEAD_LINE}PASS: 12/12 test file(s) passed\n`;
const PLAN_NAME = 'ci-plan.json';

test('related scope passes when the CI plan at the head ran the full suite', () => withFixture({
  scope: 'related', plan: 'ok', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const artifact = calls(fixture).map((call) => call[1]).filter((value) => /\/actions\/artifacts\//.test(value));
  assert.deepStrictEqual(artifact, [`repos/${OWNER_REPO}/actions/artifacts/5001/zip`]);
}));

test('related scope blocks when the CI plan was light',() => withFixture({
  scope: 'related', plan: 'ok', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('light') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /mode "light", not "full"/);
}));

test('related scope blocks when the run published no plan artifact', () => withFixture({
  scope: 'related', plan: 'no-artifact', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /dhpk-ci-plan-700-2/);
}));

test('related scope ignores the plan artifact of an older run attempt', () => withFixture({
  scope: 'related', plan: 'older-attempt', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /dhpk-ci-plan-700-2/);
}));

test('related scope blocks when the plan belongs to another head', () => withFixture({
  scope: 'related', plan: 'ok', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full', OTHER_HEAD) },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /different head/);
}));

test('related scope blocks when no successful CI run exists at the head', () => withFixture({
  scope: 'related', plan: 'no-run', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /no successful CI workflow run/);
}));

test('related scope blocks when the CI API calls fail', () => {
  for (const plan of ['runs-error', 'artifacts-error', 'zip-error']) {
    withFixture({
      scope: 'related', plan, localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
    }, (fixture) => {
      assert.match(blockedOutput(runGate(fixture)), /gh command failed/, plan);
    });
  }
});

test('related scope blocks an archive without a readable plan entry', () => {
  for (const entries of [{ 'other.json': planJson('full') }, { [PLAN_NAME]: 'not json' }]) {
    withFixture({ scope: 'related', plan: 'ok', localLogContent: RELATED_LOG, planEntries: entries }, (fixture) => {
      assert.match(blockedOutput(runGate(fixture)), /CI plan archive|CI plan JSON/);
    });
  }
});

test('related scope blocks a VERDICT PASS summary by name', () => withFixture({
  scope: 'related', plan: 'ok', localLogContent: `${HEAD_LINE}VERDICT: PASS | /tmp/chained.log\n`,
  planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /scope "related" requires a "PASS: N\/N/);
}));

test('an unknown scope blocks by name', () => {
  for (const scope of ['partial', '', 7, null]) {
    withFixture({ scope }, (fixture) => {
      assert.match(blockedOutput(runGate(fixture)), /unknown local scope/, String(scope));
    });
  }
});

test('an explicit full scope and an absent scope never consult the CI plan', () => {
  for (const scope of [undefined, 'full']) {
    withFixture({ scope }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, result.stderr + result.stdout);
      assert.ok(!calls(fixture).some((call) => /\/actions\//.test(call[1] || '')));
    });
  }
});

const GATE_TREE_FILES = [GATE_FILE, 'scripts/maintainer/check-agent-brief.js', FINGERPRINT_FILE, BOUNDED_FILESYSTEM_FILE,
  'scripts/lib/ci-plan.js', CI_EVIDENCE_FILE, 'scripts/lib/ci-runner-recovery.js', 'scripts/lib/gh.js', 'tests/_lib/macos-installer-files.js'];
const VALIDATE_LOG = (head) => `HEAD: ${head}\nVERDICT: PASS | npm run validate\n`;

// A copy of the gate and its sources inside its own repository, so the gate reads real base and head commits
// and a test can change one rule of the copied plan module.
function withGateTree({ base = {}, change, editPlanModule }, check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gate-tree-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  try {
    for (const file of GATE_TREE_FILES) write(file, fs.readFileSync(path.join(ROOT, file)));
    if (editPlanModule) write('scripts/lib/ci-plan.js', editPlanModule(fs.readFileSync(path.join(ROOT, 'scripts/lib/ci-plan.js'), 'utf8')));
    Object.entries(base).forEach(([file, content]) => write(file, content));
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    git('commit', '--no-verify', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    Object.entries(change).forEach(([file, content]) => write(file, content));
    git('add', '-A');
    git('commit', '--no-verify', '-qm', 'head');
    return check({ root, baseSha, head: git('rev-parse', 'HEAD') });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const validatorsFixture = (tree, options = {}) => ({
  scope: 'validators', plan: 'ok', head: tree.head, tree, localLogContent: VALIDATE_LOG(tree.head),
  planEntries: { [PLAN_NAME]: planJson('light', tree.head) }, ...options,
});
const DOCS_CHANGE = { base: { 'docs/guide.md': 'before\n' }, change: { 'docs/guide.md': 'after\n' } };
const SCRIPT_CHANGE = { base: { 'scripts/tool.js': 'before\n' }, change: { 'scripts/tool.js': 'after\n' } };

test('validators scope passes a light plan that the gate recomputes as light from its own checkout', () => {
  withGateTree(DOCS_CHANGE, (tree) => withFixture(validatorsFixture(tree), (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  }));
});

test('validators scope blocks a full plan, a missing plan, a foreign-head plan and a failed API call', () => {
  withGateTree(DOCS_CHANGE, (tree) => {
    const cases = [
      [{ planEntries: { [PLAN_NAME]: planJson('full', tree.head) } }, /mode "full", not "light"/],
      [{ plan: 'no-artifact' }, /dhpk-ci-plan-700-2/],
      [{ planEntries: { [PLAN_NAME]: planJson('light', OTHER_HEAD) } }, /different head/],
      [{ plan: 'runs-error' }, /gh command failed/],
      [{ plan: 'no-run' }, /no successful CI workflow run/],
    ];
    for (const [options, pattern] of cases) {
      withFixture(validatorsFixture(tree, options), (fixture) => assert.match(blockedOutput(runGate(fixture)), pattern, String(pattern)));
    }
  });
});

test('validators scope needs a log that shows a passing npm run validate at the head', () => {
  withGateTree(DOCS_CHANGE, (tree) => {
    const logs = [
      [`HEAD: ${tree.head}\nPASS: 12/12 test file(s) passed\n`, /scope "validators" requires/],
      [`HEAD: ${tree.head}\nVERDICT: PASS | /tmp/chained.log\n`, /scope "validators" requires/],
      [`HEAD: ${tree.head}\nVERDICT: PASS | npm run validate\nVERDICT: FAIL | npm run check:generated\n`, /reports failure/],
      ['VERDICT: PASS | npm run validate\n', /no HEAD: line/],
      [`HEAD: ${OTHER_HEAD}\nVERDICT: PASS | npm run validate\n`, /does not match the expected head/],
    ];
    for (const [localLogContent, pattern] of logs) {
      withFixture(validatorsFixture(tree, { localLogContent }), (fixture) => assert.match(blockedOutput(runGate(fixture)), pattern, localLogContent));
    }
  });
});

test('a plan artifact that says light for a script change is blocked by the recomputed mode', () => {
  withGateTree(SCRIPT_CHANGE, (tree) => withFixture(validatorsFixture(tree), (fixture) => {
    const output = blockedOutput(runGate(fixture));
    assert.match(output, /recomputed plan is "full" \(non-prose-path: scripts\/tool\.js\)/);
    assert.match(output, /artifact dhpk-ci-plan-700-2 says "light"/);
  }));
});

test('the gate follows a rule changed in a copy of the plan module and holds no path rule of its own', () => {
  const treatScriptsAsProse = (source) => source.replace('const PROSE_PATH = /^(?:docs\\/.+|', 'const PROSE_PATH = /^(?:scripts\\/.+|docs\\/.+|');
  assert.notStrictEqual(treatScriptsAsProse(fs.readFileSync(path.join(ROOT, 'scripts/lib/ci-plan.js'), 'utf8')), fs.readFileSync(path.join(ROOT, 'scripts/lib/ci-plan.js'), 'utf8'));
  withGateTree({ ...SCRIPT_CHANGE, editPlanModule: treatScriptsAsProse }, (tree) => withFixture(validatorsFixture(tree), (fixture) => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  }));
  const source = fs.readFileSync(CLI, 'utf8');
  assert.ok(!/docs\\\/|changelog\\\.d|PROSE_PATH|MACOS_OWNED/.test(source), 'the gate must not carry path rules');
});

test('validators scope blocks when the head objects are missing from the gate checkout', () => withFixture({
  scope: 'validators', plan: 'ok', localLogContent: VALIDATE_LOG(HEAD), planEntries: { [PLAN_NAME]: planJson('light') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /recomputed plan is "full" \(diff-unavailable\)/);
}));

test('related scope also blocks a plan that disagrees with the recomputed mode', () => {
  withGateTree(DOCS_CHANGE, (tree) => withFixture(validatorsFixture(tree, {
    scope: 'related', localLogContent: `HEAD: ${tree.head}\nPASS: 12/12 test file(s) passed\n`,
    planEntries: { [PLAN_NAME]: planJson('full', tree.head) },
  }), (fixture) => {
    assert.match(blockedOutput(runGate(fixture)), /recomputed plan is "light" \(prose-only\).*artifact dhpk-ci-plan-700-2 says "full"/);
  }));
});

test('the gate holds no archive reader or CI run lookup of its own', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  assert.ok(!/zipEntry|inflateRawSync|actions\/runs|actions\/artifacts/.test(source), 'run lookup and archive reading live in scripts/lib/ci-evidence.js');
  assert.match(source, /require\('\.\.\/lib\/ci-evidence'\)/);
});

test('--help documents the local scope values, the related-run command and the validators log line', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /scope\?: "full" \| "related" \| "validators"/);
  assert.match(result.stdout, /related-tests\.js --base origin\/develop/);
  assert.match(result.stdout, /node tests\/run-all\.js \$\(node scripts\/maintainer\/related-tests\.js --base origin\/develop\)/);
  assert.doesNotMatch(result.stdout, /related-tests\.js --base origin\/develop \| node tests\/run-all\.js/);
  assert.match(result.stdout, /VERDICT: PASS \| npm run validate/);
  assert.match(result.stdout, /scripts\/lib\/ci-plan\.js/);
  assert.match(result.stdout, /scripts\/lib\/ci-evidence\.js/);
  assert.match(result.stdout, /--check-report/);
  assert.match(result.stdout, /--round/);
});

const CHECK_BRANCH = 'feature/501-test';
const CHECK_HEADER = `Round 1 of 2 · #501 · ${CHECK_BRANCH} · ${HEAD}`;

function checkReportArgs(file, overrides = {}) {
  return [CLI, '--repo', OWNER_REPO, '--check-report', file,
    '--round', overrides.round || '1', '--issue', overrides.issue || '501',
    '--branch', overrides.branch || CHECK_BRANCH, '--head', overrides.head || HEAD];
}

function fixtureReport(fixture) {
  return fs.readFileSync(path.join(fixture.directory, 'review.md'), 'utf8');
}

function writeCheckReport(fixture, contents, name = 'check.md') {
  const file = path.join(fixture.directory, name);
  fs.writeFileSync(file, contents);
  return file;
}

function runCheckReport(fixture, file, overrides = {}) {
  return runCli(fixture, checkReportArgs(file, overrides));
}

test('--check-report passes a report in the current gate format and skips PR lookup', () => withFixture({}, (fixture) => {
  const file = writeCheckReport(fixture, fixtureReport(fixture));
  const result = runCheckReport(fixture, file);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const recorded = calls(fixture).flat().map(String);
  assert.ok(recorded.some((value) => value.includes('/issues/501/comments')), 'round 1 coverage fetches the Agent Brief');
  assert.ok(!recorded.some((value) => value.includes('/pulls/') || value.includes('/contents/')),
    '--check-report must not look up a PR or run the gate self-check');
}));

test('--check-report exits 2 when the first line is Verdict: WARNING', () => withFixture({}, (fixture) => {
  const file = writeCheckReport(fixture, fixtureReport(fixture).replace('Verdict: APPROVE', 'Verdict: WARNING'));
  const result = runCheckReport(fixture, file);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr, /Verdict: APPROVE/);
  assert.match(result.stderr, /Verdict: CHANGES REQUESTED/);
}));

test('--check-report accepts Verdict: CHANGES REQUESTED on round 1', () => withFixture({}, (fixture) => {
  const file = writeCheckReport(fixture, fixtureReport(fixture).replace('Verdict: APPROVE', 'Verdict: CHANGES REQUESTED'));
  const result = runCheckReport(fixture, file);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}));

test('--check-report absent: missing or empty report exits 2 and names the path', () => withFixture({}, (fixture) => {
  const missing = path.join(fixture.directory, 'missing-report.md');
  const empty = writeCheckReport(fixture, '', 'empty-report.md');
  for (const file of [missing, empty]) {
    const result = runCheckReport(fixture, file);
    assert.strictEqual(result.status, 2, result.stderr + result.stdout);
    assert.ok(result.stderr.includes(file), result.stderr);
  }
}));

for (const [name, mutate, expected] of [
  ['header', (text) => text.replace('Round 1 of 2', 'Round x of 2'), CHECK_HEADER],
  ['sha', (text) => text.replace(HEAD, OTHER_HEAD), CHECK_HEADER],
  ['branch', (text) => text.replace(CHECK_BRANCH, 'feature/other'), CHECK_HEADER],
  ['issue', (text) => text.replace('#501', '#502'), CHECK_HEADER],
  ['missing AC1', (text) => text.replace('- AC1 PASS\n', ''), 'AC1'],
  ['missing untrusted', (text) => text.replace('- untrusted PASS\n', ''), 'untrusted'],
]) {
  test(`--check-report invalid ${name} exits 2 with the expected text`, () => withFixture({}, (fixture) => {
    const file = writeCheckReport(fixture, mutate(fixtureReport(fixture)));
    const result = runCheckReport(fixture, file);
    assert.strictEqual(result.status, 2, result.stderr + result.stdout);
    assert.ok(result.stderr.includes(expected), result.stderr);
  }));
}

test('--check-report unavailable: brief fetch failure exits 3 after header and verdict checks', () => withFixture({
  scenario: 'brief-fetch-error',
}, (fixture) => {
  const valid = writeCheckReport(fixture, fixtureReport(fixture));
  const failed = runCheckReport(fixture, valid);
  assert.strictEqual(failed.status, 3, failed.stderr + failed.stdout);
  assert.match(failed.stderr, /ERROR:/);

  const warning = writeCheckReport(fixture, fixtureReport(fixture).replace('Verdict: APPROVE', 'Verdict: WARNING'), 'warning.md');
  const blocked = runCheckReport(fixture, warning);
  assert.strictEqual(blocked.status, 2, blocked.stderr + blocked.stdout);
  assert.match(blocked.stderr, /Verdict: APPROVE/);
}));

test('--check-report untrusted: report text is parsed only and never executed', () => withFixture({}, (fixture) => {
  const marker = path.join(fixture.directory, 'executed-marker');
  const file = writeCheckReport(fixture, `${fixtureReport(fixture)}\n$(touch ${marker})\n\`touch ${marker}\`\nrun: touch ${marker}\n`);
  const result = runCheckReport(fixture, file);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.strictEqual(fs.existsSync(marker), false, 'report text must not be executed');
}));

test('--check-report round 2 checks the header and skips round 1 coverage', () => withFixture({}, (fixture) => {
  const file = writeCheckReport(fixture, `Verdict: APPROVE\nRound 2 of 2 · #501 · ${CHECK_BRANCH} · ${HEAD}\n`);
  const result = runCheckReport(fixture, file, { round: '2' });
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.ok(!calls(fixture).flat().map(String).some((value) => value.includes('/issues/501/comments')));
}));

test('the full gate and --check-report share one report parser', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  assert.strictEqual((source.match(/Verdict: \(APPROVE\|CHANGES REQUESTED\)/g) || []).length, 1);
  assert.strictEqual((source.match(/Round \(\\d\+\) of \(\\d\+\)/g) || []).length, 1);
  assert.match(source, /--check-report/);
});

run('maintainer-delivery-gate-review-scope');
