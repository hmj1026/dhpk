'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  ROOT, CLI, HEAD, OTHER_HEAD, PLAN_NAME,
  GATE_FILE, FINGERPRINT_FILE, BOUNDED_FILESYSTEM_FILE, CI_EVIDENCE_FILE,
  planJson, runGate, withFixture, blockedOutput,
} = require('./_lib/delivery-gate-fixture');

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

run('maintainer-delivery-gate-recomputed-plan');
