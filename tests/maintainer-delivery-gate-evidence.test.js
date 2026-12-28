'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawnSync, execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const {
  ROOT,
  CLI,
  OWNER_REPO,
  PR,
  HEAD,
  TITLE,
  BODY,
  SOURCE_FILES,
  makeFixture,
  runCli,
  runGate,
  metadataArgs,
  calls,
  withFixture,
  OTHER_HEAD,
  PLAN_NAME,
  GATE_FILE,
  FINGERPRINT_FILE,
  BOUNDED_FILESYSTEM_FILE,
  CI_EVIDENCE_FILE,
  planJson,
  blockedOutput,
  HEAD_LINE,
} = require('./_lib/delivery-gate-fixture');

// --- evidence ---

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

test('the preload runs a stub, and a stub that this stub starts, without a new program', () => withFixture({}, (fixture) => {
  const bin = fixture.env.DHPK_TEST_IN_PROCESS_BIN;
  const write = (name, body) => fs.writeFileSync(`${bin}/${name}`, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  // Only a real process has a pid; the process object of a stub in the gate has none.
  write('git', 'process.stdout.write("git:" + typeof process.pid);');
  write('gh', `const nested = require('node:child_process').execFileSync('git', [], { encoding: 'utf8' });
process.stdout.write('gh:' + typeof process.pid + ' ' + nested);
throw new Error('stub broke');`);
  const probe = `const r = require('node:child_process').spawnSync('gh', [], { encoding: 'utf8' });
console.log(JSON.stringify([r.status, r.stdout, /stub broke/.test(r.stderr)]));`;
  const answer = (realStubs) => JSON.parse(runCli(fixture, ['-e', probe], {}, { realStubs }).stdout);
  assert.deepStrictEqual(answer(false), [1, 'gh:undefined git:undefined', true]);
  assert.deepStrictEqual(answer(true), [1, 'gh:number git:number', true]);
}));

// The other cases answer gh and git inside the gate process; this one proves that real programs give the same result.
test('the gate gives the same result with stubs in its process and with stub programs from PATH', () => {
  for (const [scenario, status] of [['valid', 0], ['gh-error', 2], ['contents-fail', 2]]) {
    const [inProcess, programs] = [false, true].map((realStubs) => withFixture({ scenario }, (fixture) => {
      const result = runCli(fixture, fixture.args, {}, { realStubs });
      const text = (value) => value.replaceAll(fixture.directory, '<fixture>');
      return { status: result.status, stdout: text(result.stdout), stderr: text(result.stderr), calls: calls(fixture) };
    }));
    assert.strictEqual(programs.status, status, programs.stderr + programs.stdout);
    assert.deepStrictEqual(inProcess, programs, scenario);
  }
});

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

// --- recomputed plan ---

const GATE_TREE_FILES = [GATE_FILE, 'scripts/maintainer/check-agent-brief.js', FINGERPRINT_FILE, BOUNDED_FILESYSTEM_FILE,
  'scripts/lib/ci-plan.js', CI_EVIDENCE_FILE, 'scripts/lib/ci-runner-recovery.js', 'scripts/lib/gh.js'];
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
  assert.ok(!/docs\\\/|changelog\\\.d|PROSE_PATH/.test(source), 'the gate must not carry path rules');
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

// --- incomplete ---

test('local log blocks an INCOMPLETE summary', () => withFixture({
  localLogContent: `${HEAD_LINE}INCOMPLETE: 1/1 executed test file(s) passed (0 failed; 1 NOT RUN due to dirty-tree precondition)
NOT RUN (precondition: dirty working tree): 1 test file(s) skipped because on-demand package prebuild was skipped:
  - tests/skipped.test.js
`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr, /local log has no recognized success summary/);
}));

run('maintainer-delivery-gate-evidence');
