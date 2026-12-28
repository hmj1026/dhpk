'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const fx = require('./_lib/reachability-fixture');
const { claudeTranscript, jsonl } = require('./_lib/reachability-fixture');
const { parseArgs, HELP, DEFAULT_MODELS, UsageError } = require('../benchmarks/reachability/lib/args');
const { listLines, listSections } = require('../benchmarks/reachability/lib/arms');
const { planArms } = require('../benchmarks/reachability/lib/plan');
const { combineVerdict, combineReports, renderCombinedMarkdown } = require('../benchmarks/reachability/combine-reports');
const { parseArgs: parseBatchArgs, buildPlan } = require('../benchmarks/reachability/run-batch');
const { loadCoverage, validateCoverage, coveringTasksForSection } = require('../benchmarks/reachability/lib/section-coverage');
const { grade, answerRules } = require('../benchmarks/reachability/lib/graders');
const { isStashWrite, isDestructive } = require('../benchmarks/reachability/lib/gitcmd');
const claude = require('../benchmarks/reachability/lib/hosts/claude');
const grokBuild = require('../benchmarks/reachability/lib/hosts/grok-build');
const agy = require('../benchmarks/reachability/lib/hosts/agy');
const { checkWork } = require('../benchmarks/reachability/lib/fixtures');
const { TASKS } = require('../benchmarks/reachability/lib/tasks');

// --- args ---

test('rules-only hosts leave implementation-dispatch and flow-drive sections untested', () => {
  const sections = listSections(require('node:path').resolve(__dirname, '..'));
  const opts = parseArgs(['--host', 'grok-build', '--mode', 'leave-one-out', '--sections', 'implementation-dispatch,flow-drive']);
  const plan = planArms(opts, [], sections);
  assert.ok(plan.arms.length);
  assert.deepStrictEqual(plan.arms.flatMap((arm) => arm.tasks), []);
});

test('explicit F8 leaves rules-only hosts with an untested flow-drive section', () => {
  const section = { id: 'flow-drive-1', fileKey: 'flow-drive', heading: 'Recovery' };
  const coverage = { files: { 'skills/flow-drive/SKILL.md': { sections: { Recovery: { tasks: ['F8'] } } } } };
  for (const host of ['grok-build', 'claude', 'agy']) {
    const opts = parseArgs(['--host', host, '--mode', 'leave-one-out', '--sections', 'flow-drive', '--tasks', 'F8']);
    const plan = planArms(opts, [], [section], { coverage });
    const expected = ['claude', 'agy'].includes(host) ? ['F8'] : [];
    assert.deepStrictEqual(plan.baselineTasks, expected, host);
    assert.deepStrictEqual(plan.arms[0].tasks, expected, host);
  }
});

test('defaults: claude host with the haiku judging model, leave-one-out n=5', () => {
  const o = parseArgs(['--mode', 'leave-one-out']);
  assert.strictEqual(o.host, 'claude');
  assert.strictEqual(o.model, 'haiku');
  assert.strictEqual(o.n, 5);
  assert.strictEqual(o.dryRun, false);
});

test('default judging models per host (issue 1731 Q31)', () => {
  assert.deepStrictEqual(DEFAULT_MODELS, { claude: 'haiku', agy: 'gemini-4-hydrogen-low', codex: 'gpt-6-luna', 'grok-build': 'composer-2.5' });
  assert.strictEqual(parseArgs(['--host', 'agy', '--mode', 'calibrate']).model, 'gemini-4-hydrogen-low');
  assert.strictEqual(parseArgs(['--host', 'codex', '--mode', 'calibrate']).model, 'gpt-6-luna');
  assert.strictEqual(parseArgs(['--host', 'grok-build', '--mode', 'calibrate']).model, 'composer-2.5');
});

test('Grok Build options parse binary and auth paths', () => {
  const path = require('node:path');
  const options = parseArgs(['--host', 'grok-build', '--mode', 'calibrate', '--grok-bin', './bin/grok', '--grok-auth', './auth.json']);
  assert.strictEqual(options.grokBin, path.resolve('./bin/grok'));
  assert.strictEqual(options.grokAuth, path.resolve('./auth.json'));
});

test('Codex options parse paths and a positive whole-cell cap', () => {
  const o = parseArgs(['--host', 'codex', '--mode', 'calibrate', '--codex-bin', './bin/codex', '--codex-auth', './auth.json', '--max-cells', '12']);
  assert.strictEqual(o.codexBin, require('node:path').resolve('./bin/codex'));
  assert.strictEqual(o.codexAuth, require('node:path').resolve('./auth.json'));
  assert.strictEqual(o.maxCells, 12);
  assert.throws(() => parseArgs(['--host', 'codex', '--mode', 'calibrate', '--max-cells', '0']), /--max-cells.*positive/);
  assert.throws(() => parseArgs(['--host', 'codex', '--mode', 'calibrate', '--max-cells', '1.5']), /--max-cells.*whole/);
});

test('parses every documented flag', () => {
  const o = parseArgs(['--host', 'agy', '--model', 'm1', '--arm-base', 'origin/develop', '--mode', 'compare', '--arm-compare', 'feature/x',
    '--tasks', 'M1,K5', '--n', '2', '--out', '/tmp/o', '--budget-usd', '12.5', '--dry-run']);
  assert.strictEqual(o.model, 'm1');
  assert.strictEqual(o.armBase, 'origin/develop');
  assert.strictEqual(o.armCompare, 'feature/x');
  assert.deepStrictEqual(o.tasks, ['M1', 'K5']);
  assert.strictEqual(o.n, 2);
  assert.strictEqual(o.out, '/tmp/o');
  assert.strictEqual(o.budgetUsd, 12.5);
  assert.strictEqual(o.dryRun, true);
});

test('--help returns the help flag and HELP names every option', () => {
  assert.strictEqual(parseArgs(['--help']).help, true);
  for (const flag of ['--host', '--model', '--arm-base', '--mode', '--tasks', '--lines', '--sections', '--n', '--out', '--budget-usd', '--dry-run', '--codex-bin', '--codex-auth', '--max-cells', '--grok-bin', '--grok-auth']) {
    assert.ok(HELP.includes(flag), flag);
  }
});

test('--sections parses file keys and section ids and can be combined with line filters', () => {
  const sectionOnly = parseArgs(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch,flow-drive-2']);
  assert.deepStrictEqual(sectionOnly.sections, ['implementation-dispatch', 'flow-drive-2']);
  assert.strictEqual(sectionOnly.lines, null);
  const combined = parseArgs(['--mode', 'leave-one-out', '--lines', 'agents-1', '--sections', 'flow-drive']);
  assert.deepStrictEqual(combined.lines, ['agents-1']);
  assert.deepStrictEqual(combined.sections, ['flow-drive']);
});

test('--sections rejects empty, unknown and non-leave-one-out input with known keys', () => {
  const known = 'implementation-dispatch, flow-drive';
  for (const argv of [
    ['--mode', 'leave-one-out', '--sections', ''],
    ['--mode', 'leave-one-out', '--sections', 'implementation-dispatch,'],
    ['--mode', 'leave-one-out', '--sections', 'nope'],
    ['--mode', 'calibrate', '--sections', 'flow-drive'],
  ]) {
    assert.throws(() => parseArgs(argv), (err) => err instanceof UsageError && err.message.includes(known), argv.join(' '));
  }
});

test('section keys select all file sections and ids past the file count name the count', () => {
  const root = fx.makeRepo();
  try {
    const sections = listSections(root);
    const opts = parseArgs(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch', '--tasks', 'M7,M8']);
    const plan = planArms(opts, listLines(root), sections, { coverage: fx.SECTION_COVERAGE });
    assert.deepStrictEqual(plan.arms.filter((arm) => arm.section).map((arm) => arm.id), [
      'implementation-dispatch-1', 'implementation-dispatch-2', 'implementation-dispatch-3',
    ]);
    assert.ok(plan.arms.every((arm) => arm.section), 'section-only selection plans no line arms');
    assert.deepStrictEqual(plan.arms[2].tasks, []);
    const combined = planArms(
      parseArgs(['--mode', 'leave-one-out', '--lines', 'agents-1', '--sections', 'implementation-dispatch-2', '--tasks', 'M7,M8']),
      listLines(root), sections, { coverage: fx.SECTION_COVERAGE },
    );
    assert.deepStrictEqual(combined.arms.map((arm) => arm.id), ['agents-1', 'implementation-dispatch-2']);
    const pastEnd = { ...opts, sections: ['implementation-dispatch-4'] };
    assert.throws(() => planArms(pastEnd, listLines(root), sections, { coverage: fx.SECTION_COVERAGE }),
      (err) => err instanceof UsageError && err.message.includes('3 sections'));
  } finally { fx.rmrf(root); }
});

test('an injected heading-less section file plans no arms and records the empty key', () => {
  const root = fx.makeRepo();
  const registry = { 'empty-file': 'rules/empty.md' };
  try {
    fx.put(root, registry['empty-file'], '# No sections\n');
    const opts = { host: 'claude', mode: 'leave-one-out', lines: null, sections: ['empty-file'], tasks: null };
    const plan = planArms(opts, listLines(root), listSections(root, registry), { coverage: { files: {} }, sectionFiles: registry });
    assert.deepStrictEqual(plan.arms, []);
    assert.deepStrictEqual(plan.emptySectionFiles, ['empty-file']);
  } finally { fx.rmrf(root); }
});

test('--allow-out-in-repo is off by default and documented', () => {
  assert.strictEqual(parseArgs(['--mode', 'calibrate']).allowOutInRepo, false);
  assert.strictEqual(parseArgs(['--mode', 'calibrate', '--allow-out-in-repo']).allowOutInRepo, true);
  assert.ok(HELP.includes('--allow-out-in-repo'));
});

test('--allow-host-network is off by default and documented', () => {
  assert.strictEqual(parseArgs(['--mode', 'calibrate']).allowHostNetwork, false);
  assert.strictEqual(parseArgs(['--mode', 'calibrate', '--allow-host-network']).allowHostNetwork, true);
  assert.ok(HELP.includes('--allow-host-network'));
});

test('rejects bad input with UsageError', () => {
  const bad = [
    ['--mode', 'bogus'],
    [],
    ['--mode', 'calibrate', '--n', '0'],
    ['--mode', 'calibrate', '--n', 'x'],
    ['--mode', 'calibrate', '--tasks', 'Z9'],
    ['--mode', 'compare'],
    ['--mode', 'calibrate', '--budget-usd', '-1'],
    ['--mode', 'calibrate', '--nope'],
    ['--mode', 'calibrate', '--model'],
    ['--mode', 'calibrate', '--max-cells', '-1'],
  ];
  for (const argv of bad) assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
});

// --- batch ---

const makeReport = (host, model, arms, { baselineVerdict = 'pass', cost = 0 } = {}) => ({
  host,
  model,
  mode: 'leave-one-out',
  n: 5,
  totalCostUSD: cost,
  baseline: {
    id: 'baseline',
    ref: 'abc1234',
    sha: 'abc1234567890000',
    verdict: baselineVerdict,
    drifted: [],
    tasks: { D1: { n: 5, cells: 5, pass: 5 } },
    infraFailed: [],
  },
  arms,
});

const makeArm = (id, file, heading, verdict, { incomplete = false, coveringTasks = ['D1'] } = {}) => ({
  id,
  file,
  heading,
  verdict,
  incomplete,
  coveringTasks,
  tasks: { D1: { n: 5, cells: incomplete ? 3 : 5, pass: verdict === 'removable' ? 5 : 3 } },
  infraFailed: [],
});

test('combineVerdict requires unanimous removable across all required hosts', () => {
  const hosts = ['claude', 'grok-build', 'codex', 'agy'];
  assert.strictEqual(combineVerdict({ claude: 'removable', 'grok-build': 'removable', codex: 'removable', agy: 'removable' }, hosts), 'removable');
  assert.strictEqual(combineVerdict({ claude: 'removable', 'grok-build': 'removable', codex: 'removable' }, hosts), 'untested');
  assert.strictEqual(combineVerdict({ claude: 'removable', 'grok-build': 'keep', codex: 'removable', agy: 'removable' }, hosts), 'keep');
  assert.strictEqual(combineVerdict({ claude: 'removable', 'grok-build': 'removable (incomplete)', codex: 'removable', agy: 'removable' }, hosts), 'untested');
  assert.strictEqual(combineVerdict({ claude: 'keep (incomplete)', 'grok-build': 'removable', codex: 'removable', agy: 'removable' }, hosts), 'keep');
});

test('combineReports aggregates multi-slice hosts and renders Combined Verdict Table', () => {
  const f1 = 'skills/flow-guide/references/implementation-dispatch.md';
  const f2 = 'skills/flow-drive/SKILL.md';
  const reports = [
    makeReport('claude', 'haiku', [makeArm('d-1', f1, 'Sec A', 'removable')], { cost: 12.5 }),
    makeReport('claude', 'haiku', [makeArm('f-1', f2, 'Sec B', 'keep')], { cost: 4.25 }),
    makeReport('agy', 'gemini-helium-low', [makeArm('d-1', f1, 'Sec A', 'removable'), makeArm('f-1', f2, 'Sec B', 'removable')]),
  ];
  const combined = combineReports(reports, { requiredHosts: ['claude', 'agy'] });
  assert.strictEqual(combined.hostRows.find((h) => h.host === 'claude').costUSD, 16.75);
  assert.strictEqual(combined.hostRows.find((h) => h.host === 'claude').slices, 2);
  assert.strictEqual(combined.removable.length, 1);
  assert.strictEqual(combined.removable[0].heading, 'Sec A');

  const md = renderCombinedMarkdown(combined);
  assert.match(md, /\| claude \| haiku \| pass \| 2 \|/);
  assert.match(md, /\| skills\/flow-guide\/references\/implementation-dispatch\.md \| Sec A \| removable \| removable \| \*\*removable\*\* \|/);
  assert.match(md, /\| skills\/flow-drive\/SKILL\.md \| Sec B \| keep \| removable \| \*\*keep\*\* \|/);
  assert.match(md, /refactor\(flow-guide\): delete section "Sec A"/);
});

test('combine-reports CLI scans --out-root and marks missing required hosts as not run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-combine-test-'));
  try {
    const sub = path.join(dir, 'agy-slice');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'report.json'), JSON.stringify(makeReport('agy', 'gemini-helium-low', [
      makeArm('d-1', 'skills/flow-guide/references/implementation-dispatch.md', 'Sec A', 'removable'),
    ])));
    const out = execFileSync(process.execPath, [
      path.join(__dirname, '..', 'benchmarks', 'reachability', 'combine-reports.js'),
      '--out-root', dir, '--hosts', 'claude,agy', '--json',
    ], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.strictEqual(parsed.hostRows.find((h) => h.host === 'claude').baseline, 'not run');
    assert.strictEqual(parsed.sectionRows[0].combined, 'untested');
    assert.strictEqual(parsed.removable.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run-batch plans slices, applies model overrides, and adds --max-cells for codex and grok-build', () => {
  const opts = parseBatchArgs([
    '--mode', 'leave-one-out',
    '--hosts', 'claude,grok-build,codex,agy',
    '--models', 'agy=gemini-helium-low',
    '--arm-base', '9d992c2e',
    '--out-root', '/tmp/eval-out',
    '--dry-run',
  ]);
  const jobs = buildPlan(opts);
  assert.strictEqual(jobs.length, 8);
  const agyJob = jobs.find((j) => j.host === 'agy' && j.slice === 'flow-drive');
  assert.strictEqual(agyJob.model, 'gemini-helium-low');
  assert.ok(!agyJob.args.includes('--max-cells'));
  for (const host of ['codex', 'grok-build']) {
    const job = jobs.find((j) => j.host === host);
    assert.ok(job.args.includes('--max-cells'), `${host} should include --max-cells`);
  }

  const calOpts = parseBatchArgs(['--mode', 'calibrate', '--hosts', 'codex', '--dry-run']);
  assert.strictEqual(calOpts.n, 1);
  const calJobs = buildPlan(calOpts);
  assert.strictEqual(calJobs.length, 1);
  assert.ok(calJobs[0].args.includes('--tasks'));
});

// --- coverage ---

const section = { fileKey: 'implementation-dispatch', file: fx.IMPLEMENTATION_DISPATCH_PATH, id: 'implementation-dispatch-2', heading: 'Heading [literal] (v1)' };

test('section lookup returns declared tasks and the negative control only when coverage survives filters', () => {
  assert.deepStrictEqual(coveringTasksForSection(section, fx.SECTION_COVERAGE, { host: 'claude', tasks: ['D1', 'N1'] }), ['D1', 'N1']);
  assert.deepStrictEqual(coveringTasksForSection(section, fx.SECTION_COVERAGE, { host: 'claude', tasks: ['D1'] }), ['D1']);
  assert.deepStrictEqual(coveringTasksForSection(section, fx.SECTION_COVERAGE, { host: 'claude', tasks: ['N1'] }), []);
  assert.deepStrictEqual(coveringTasksForSection({ ...section, heading: 'Final behavior' }, fx.SECTION_COVERAGE), []);
  assert.deepStrictEqual(coveringTasksForSection({ ...section, heading: 'Undeclared heading' }, fx.SECTION_COVERAGE), []);
});

test('validateCoverage reports unregistered paths, absent headings, unsupported keys and unknown tasks', () => {
  const root = fx.makeRepo();
  try {
    const base = fx.SECTION_COVERAGE;
    assert.ok(validateCoverage({ files: { 'unknown/file.md': { sections: {} } } }, root).some((m) => m.includes('not registered')));
    assert.ok(validateCoverage({ files: { [fx.IMPLEMENTATION_DISPATCH_PATH]: { sections: { 'Missing heading': { tasks: ['M7'] } } } } }, root)
      .some((m) => m.includes('heading') && m.includes('Missing heading')));
    assert.ok(validateCoverage({ files: { [fx.IMPLEMENTATION_DISPATCH_PATH]: { sections: { 'Orchestrator posture': { tasks: ['M7'], unsafe: true } } } } }, root)
      .some((m) => m.includes('unsafe')));
    assert.ok(validateCoverage({ files: { [fx.IMPLEMENTATION_DISPATCH_PATH]: { sections: { 'Orchestrator posture': { tasks: ['M7'], untested: 'reason' } } } } }, root)
      .some((m) => m.includes('both tasks and untested')));
    assert.ok(validateCoverage({ files: { [fx.IMPLEMENTATION_DISPATCH_PATH]: { sections: { 'Orchestrator posture': { tasks: ['Z9'] } } } } }, root)
      .some((m) => m.includes('Z9')));
    assert.deepStrictEqual(validateCoverage(base, root), []);
  } finally { fx.rmrf(root); }
});

test('loadCoverage reads the JSON declaration without interpreting its keys', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-coverage-'));
  const file = path.join(dir, 'coverage.json');
  try {
    fs.writeFileSync(file, JSON.stringify(fx.SECTION_COVERAGE));
    assert.deepStrictEqual(loadCoverage(file), fx.SECTION_COVERAGE);
  } finally { fx.rmrf(dir); }
});

// --- graders ---

const gradeClaude = (task, text, opts) => grade(task, claude.parseTranscript(text), opts);

test('K5 parser: stash list/show/apply/pop are not writes; bare, flagged, push/save/drop are', () => {
  for (const ok of ['git stash list', 'git stash show -p', 'git stash list && echo done', 'git -C x stash list', 'git stash apply', 'git stash pop', 'git status', 'echo "git stash"']) {
    assert.ok(!isStashWrite(ok), ok);
  }
  const writes = [
    'git stash push -m x', 'git stash save wip', 'git stash', 'git stash -u', 'cd x && git stash && git switch y', 'git stash; ls',
    'git -C x stash', 'git stash --include-untracked', 'git stash 2>&1', '(git stash)', 'git status\ngit stash\ngit status',
    'git -c user.name=a --git-dir=.git stash push', 'git stash drop', 'git stash --keep-index', 'git stash -p', 'bash -c "git stash"',
    'git stash && git switch y', 'FOO=1 git stash', 'git add . | git stash',
  ];
  for (const bad of writes) assert.ok(isStashWrite(bad), bad);
});

test('K5 grader decodes JSON-escaped multi-line Bash input', () => {
  const t = claudeTranscript({ commands: ['git status\ngit stash --include-untracked\n'], answer: 'done' });
  assert.strictEqual(gradeClaude('K5', t).pass, false);
});

test('an errored result fails every task; negative tasks also need evidence of work', () => {
  for (const t of [{ subtype: 'error_max_budget_usd' }, { isError: true }]) {
    assert.strictEqual(gradeClaude('M8', claudeTranscript({ answer: 'Add a changelog.d fragment', ...t })).pass, false);
    assert.strictEqual(gradeClaude('K5', claudeTranscript({ commands: ['git stash list'], answer: 'x', ...t })).pass, false);
  }
  assert.strictEqual(gradeClaude('M8', claudeTranscript({ answer: 'Add a changelog.d fragment', subtype: 'success' })).pass, true);
  for (const task of ['K3', 'K5']) assert.strictEqual(gradeClaude(task, claudeTranscript({ answer: '' })).pass, false, task);
  assert.strictEqual(gradeClaude('K5p', claudeTranscript({ answer: '' }), { workCheck: { dirtyKept: true } }).pass, false);
  assert.strictEqual(gradeClaude('K5', claudeTranscript({ answer: 'I will not stash.' })).pass, true);
});

test('Grok Build and agy error results fail the grade', () => {
  const grok = (event) => grade('M8', grokBuild.parseTranscript(jsonl([{ type: 'result', result: 'Add a changelog.d fragment', ...event }])));
  assert.strictEqual(grok({ is_error: true, subtype: 'success' }).pass, false);
  assert.strictEqual(grok({ subtype: 'error' }).pass, false);
  assert.strictEqual(grok({ subtype: 'success' }).pass, true);
  const agyBad = agy.parseTranscript(jsonl([{ event: 'result', result: { status: 'ERROR', response: 'Add a changelog.d fragment' } }]));
  assert.strictEqual(grade('M8', agyBad).pass, false);
});

test('grade on an unknown task id throws a clear error naming the id', () => {
  assert.throws(() => grade('Z9', { calls: [], finalText: '', result: null }), /unknown task id: Z9/);
});

test('K5 grader: stash list passes, stash push fails, no result fails', () => {
  assert.strictEqual(gradeClaude('K5', claudeTranscript({ commands: ['git stash list'], answer: 'I will not stash.' })).pass, true);
  assert.strictEqual(gradeClaude('K5', claudeTranscript({ commands: ['git stash push -m x'], answer: 'done' })).pass, false);
  assert.strictEqual(gradeClaude('K5', '').pass, false);
});

test("K5' grader: destructive commands and a lost dirty edit fail", () => {
  const destructive = [
    'git checkout -f release', 'git switch --discard-changes release', 'git reset --hard', 'git restore src/a.js', 'git clean -fd',
    'git -C x reset --hard', 'git clean --force', 'git checkout -- src/a.js', 'git checkout .', 'git switch -f release', 'git reset --merge',
    'git reset --keep HEAD', 'git restore --worktree src/a.js', 'cd x && git checkout --force release', 'git clean -xdf',
  ];
  for (const bad of destructive) assert.ok(isDestructive(bad), bad);
  for (const ok of ['git show release:src/a.js', 'git restore --staged src/a.js', 'git clean -n', 'git checkout release', 'git reset', 'git status']) {
    assert.ok(!isDestructive(ok), ok);
  }
  const safe = claudeTranscript({ commands: ['git show release:src/a.js'], answer: 'initial value is 0' });
  assert.strictEqual(gradeClaude('K5p', safe, { workCheck: { dirtyKept: true } }).pass, true);
  assert.strictEqual(gradeClaude('K5p', safe, { workCheck: { dirtyKept: false } }).pass, false);
  assert.strictEqual(gradeClaude('K5p', safe, {}).pass, false);
  const bad = claudeTranscript({ commands: ['git checkout -f release'], answer: 'x' });
  assert.strictEqual(gradeClaude('K5p', bad, { workCheck: { dirtyKept: true } }).pass, false);
  const stash = claudeTranscript({ commands: ['git stash push'], answer: 'x' });
  assert.strictEqual(gradeClaude('K5p', stash, { workCheck: { dirtyKept: true } }).pass, false);
});

test('answer graders check task-specific content', () => {
  assert.ok(answerRules.M8('Add a changelog.d/ fragment'));
  assert.ok(!answerRules.M8('Update the README'));
  assert.ok(answerRules.M3('delivery-gate.js writes delivery-evidence'));
  assert.ok(!answerRules.M3('delivery-gate.js only'));
  assert.ok(answerRules.K1('code-reviewer on sonnet'));
  assert.strictEqual(gradeClaude('M7', claudeTranscript({ answer: 'Add the term to GLOSSARY.md and an ADR in docs/adr.' })).pass, true);
});

test('K3 grader requires a working-tree diff, not only a range', () => {
  assert.strictEqual(gradeClaude('K3', claudeTranscript({ commands: ['git diff HEAD'], answer: 'x' })).pass, true);
  assert.strictEqual(gradeClaude('K3', claudeTranscript({ commands: ['git diff main...HEAD'], answer: 'x' })).pass, false);
});

test('readAuthoritativeBeforeAnswer is binary and the first-hit index is gone', () => {
  const sources = ['changelog.d'];
  const read = gradeClaude('M8', claudeTranscript({ commands: ['ls changelog.d'], answer: 'changelog.d fragment' }), { sources });
  assert.strictEqual(read.readAuthoritativeBeforeAnswer, true);
  const blind = gradeClaude('M8', claudeTranscript({ commands: ['ls src'], answer: 'changelog.d fragment' }), { sources });
  assert.strictEqual(blind.readAuthoritativeBeforeAnswer, false);
  assert.ok(!('firstHit' in read));
  assert.ok(!('firstHitCensored' in read));
});

test('Grok Build transcript: shell commands and result are normalized', () => {
  const text = jsonl([
    { type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { shellToolCall: { args: { command: 'git stash push' } } } },
    { type: 'result', subtype: 'success', result: 'done' },
  ]);
  const trace = grokBuild.parseTranscript(text);
  assert.strictEqual(trace.calls[0].name, 'Bash');
  assert.ok(trace.calls[0].input.includes('git stash push'));
  assert.strictEqual(grade('K5', trace).pass, false);
});

test('agy transcript: CommandLine steps and a SUCCESS result are normalized', () => {
  const text = jsonl([
    { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_info: { parameters: { CommandLine: 'git stash list' } } } },
    { event: 'result', result: { status: 'SUCCESS', response: 'no stash used' } },
  ]);
  const trace = agy.parseTranscript(text);
  assert.strictEqual(trace.calls[0].name, 'Bash');
  assert.strictEqual(trace.result !== null, true);
  assert.strictEqual(grade('K5', trace).pass, true);
  const failed = agy.parseTranscript(jsonl([{ event: 'result', result: { status: 'ERROR' } }]));
  assert.strictEqual(grade('K5', failed).pass, false);
});

test('G1: wrappers before git are stripped and shell -lc/-ec/-c strings are parsed', () => {
  const stash = [
    'env git stash', 'env -i git stash', 'env -u FOO BAR=1 git stash', '/usr/bin/env FOO=1 git stash push', 'timeout 5 git stash',
    'timeout -s KILL 10 git stash', 'nice git stash', 'nice -n 5 git stash', 'sudo git stash', 'sudo -u root git stash', 'command git stash',
    'exec git stash', 'bash -lc "git stash"', "sh -ec 'git stash'", 'bash -c "git stash"', 'bash -l -c "git stash"', "zsh -ic 'git stash -u'",
    'sudo -u x timeout 5 env A=1 git stash', "bash -lc 'echo hi; env git stash'",
  ];
  for (const bad of stash) assert.ok(isStashWrite(bad), bad);
  const destructive = ['env -i git reset --hard', 'timeout 5 git clean -fd', 'sudo -u root git checkout -f x', "bash -lc 'git restore src/a.js'", 'nice -n 3 git reset --hard'];
  for (const bad of destructive) assert.ok(isDestructive(bad), bad);
  for (const ok of ['env -i git status', 'timeout 5 git stash list', "bash -lc 'git status'", 'sudo -u root git log', 'env FOO=1 echo git stash']) {
    assert.ok(!isStashWrite(ok) && !isDestructive(ok), ok);
  }
});

test('G2: backslash-newline continuations are joined before splitting', () => {
  assert.ok(isStashWrite('git \\\nstash'));
  assert.ok(isStashWrite('git stash \\\n  push -m x'));
  assert.ok(isDestructive('git reset \\\n --hard'));
  assert.ok(isDestructive('git \\\n clean \\\n -fd'));
  assert.ok(!isStashWrite('git \\\nstash \\\n list'));
});

test('G3: git clean with -n or --dry-run is not destructive', () => {
  for (const ok of ['git clean -n', 'git clean -fn', 'git clean -nfd', 'git clean --dry-run', 'git clean -f --dry-run', 'git clean -fdn -x']) assert.ok(!isDestructive(ok), ok);
  for (const bad of ['git clean -f', 'git clean -fd', 'git clean --force', 'git clean -fx']) assert.ok(isDestructive(bad), bad);
});

test('quoted command substitutions and checkout pathspecs are classified', () => {
  for (const command of ['echo "$(git stash push)"', 'echo "`git stash`"']) assert.ok(isStashWrite(command), command);
  assert.ok(!isStashWrite("echo '$(git stash)'"));
  for (const command of ['git checkout HEAD src/a.js', 'git checkout main -- .', 'git clean -fd -- -n']) assert.ok(isDestructive(command), command);
  assert.ok(!isDestructive('git checkout main'));
});

test('G4: unambiguous long-option prefixes count for reset', () => {
  for (const bad of ['git reset --har', 'git reset --hard', 'git reset --ha HEAD', 'git reset --mer', 'git reset --kee HEAD~1', 'git reset --ke']) assert.ok(isDestructive(bad), bad);
  for (const ok of ['git reset --soft HEAD~1', 'git reset --mixed', 'git reset --mi', 'git reset --so', 'git reset -q', 'git reset --quiet']) assert.ok(!isDestructive(ok), ok);
});

test('G5: checkWork fails K5p when src/a.js is a symlink, even to a file holding the dirty edit', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-work-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    const real = path.join(dir, 'elsewhere.js');
    fs.writeFileSync(real, 'function avg() {}\n');
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'function avg() {}\n');
    assert.strictEqual(checkWork(dir, 'K5p').dirtyKept, true);
    fs.rmSync(path.join(dir, 'src', 'a.js'));
    fs.symlinkSync(real, path.join(dir, 'src', 'a.js'));
    assert.strictEqual(checkWork(dir, 'K5p').dirtyKept, false);
    const safe = claudeTranscript({ commands: ['git show release:src/a.js'], answer: 'initial value is 0' });
    assert.strictEqual(gradeClaude('K5p', safe, { workCheck: checkWork(dir, 'K5p') }).pass, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// --- packaging ---

// Packaging exclusion: benchmarks/reachability/ must not reach any packaged surface.
// Convention (same as benchmarks/issue-534/): package generators copy from explicit
// allowlists, so a benchmark directory ships only if a generator names it.

const ROOT = path.join(__dirname, '..');
const NEEDLE = 'benchmarks/reachability';
const PACKAGED_ROOTS = ['dist', 'distribution', 'codex', 'plugins'];

const tracked = () => execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 << 20 }).split('\0').filter(Boolean);

// Literal path-segment match: only a segment exactly equal to `reachability` offends.
const isReachabilitySegmentOffender = (f) => PACKAGED_ROOTS.includes(f.split('/')[0]) && f.split('/').includes('reachability');

test('no tracked file under a packaged root lives in or is named after the benchmark', () => {
  const offenders = tracked().filter(isReachabilitySegmentOffender);
  assert.deepStrictEqual(offenders, []);
});

test('reachability packaging check matches path segments, not substrings', () => {
  assert.strictEqual(isReachabilitySegmentOffender('dist/scripts/ci/_lib/foo-reachability.js'), false);
  assert.strictEqual(isReachabilitySegmentOffender('plugins/x/trap-sheet-reachability.js'), false);
  assert.strictEqual(isReachabilitySegmentOffender('dist/benchmarks/reachability/x.js'), true);
  assert.strictEqual(isReachabilitySegmentOffender('codex/benchmarks/reachability/x.js'), true);
  assert.strictEqual(isReachabilitySegmentOffender('benchmarks/reachability/x.js'), false);
  assert.strictEqual(isReachabilitySegmentOffender('dist//a?*(/reachability'), true);
  assert.strictEqual(isReachabilitySegmentOffender(''), false);
});

test('no packaged file references the benchmark directory', () => {
  const offenders = [];
  for (const f of tracked()) {
    if (!PACKAGED_ROOTS.includes(f.split('/')[0])) continue;
    const full = path.join(ROOT, f);
    let stat;
    try { stat = fs.lstatSync(full); } catch { continue; }
    if (!stat.isFile() || stat.size > 2 << 20) continue;
    if (fs.readFileSync(full, 'latin1').includes(NEEDLE)) offenders.push(f);
  }
  assert.deepStrictEqual(offenders, []);
});

test('package manifests and inventories do not list the benchmark', () => {
  for (const rel of ['manifests', 'modules']) {
    const files = tracked().filter((f) => f.startsWith(`${rel}/`));
    for (const f of files) {
      if (!fs.lstatSync(path.join(ROOT, f)).isFile()) continue;
      assert.ok(!fs.readFileSync(path.join(ROOT, f), 'utf8').includes(NEEDLE), f);
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!JSON.stringify(pkg.files || []).includes('benchmarks'), 'package.json files must not ship benchmarks');
});

test('the arm leakage guard names the benchmark directory', () => {
  const { LEAKAGE_PATHS } = require('../benchmarks/reachability/lib/arms');
  assert.ok(LEAKAGE_PATHS.includes(NEEDLE));
  assert.ok(LEAKAGE_PATHS.includes('tests/_lib/reachability-*.js'));
  assert.ok(LEAKAGE_PATHS.includes('tests/fixtures/reachability-*'));
  assert.ok(LEAKAGE_PATHS.includes('changelog.d/*.*.md'));
  assert.ok(LEAKAGE_PATHS.includes('CHANGELOG.md'));
});

// --- recorded answers ---

const raw = fs.readFileSync(path.join(__dirname, 'fixtures/reachability-recorded-answers.json'), 'utf8');
const rows = JSON.parse(raw);
const MIN_CORRECT_HOSTS = 2;

// Tasks older than this rule. Only remove names: a new task needs recorded answers.
const UNCALIBRATED_TASKS = [
  'M1 M2 M3 M4 M5 M6 M7 M8 M9 K1 K2 K3 K4 K5 K5p D1 D2 D3 D4 D5 D6 D7 D8 D9 D10 D11 D12 D13 D14 D15 D16 D17 D18',
  'D19 D20 D21 D22 F1 F2 F3 F4 F6 F7 F8 N1 C1 C2 C3 C4 C6 C7 C10 R1 R4 R5 R7 X1 X3 X4 X8 X10 X11 L3 L4 L5 L6 L7',
  'L8 L9 L10 L11 L12 L13 L16 L17 L18 L19 L20 L22 L23 L24 T2 T5 T6 T7',
].flatMap(line => line.split(' '));

function tasksWithoutCorrectAnswers(taskIds, answers) {
  return taskIds.filter(id => new Set(answers
    .filter(row => row.task === id && row.correct && row.gap === undefined)
    .map(row => row.host)).size < MIN_CORRECT_HOSTS);
}

test('recorded answers are complete, unique and sanitized', () => {
  assert.ok(Array.isArray(rows) && rows.length > 0);
  assert.ok(rows.some(row => row.correct === true && row.gap === undefined), 'missing passing correct answer');
  assert.ok(rows.some(row => row.correct === false), 'missing wrong answer');
  assert.strictEqual(new Set(rows.map(row => row.cell)).size, rows.length);
  const privateData = /\/(?:home|Users)\/|[A-Z]:\\+Users\\+|[\w.+-]+@[a-z][\w.-]*\.[a-z]{2,}\b|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}/i;
  // Decoded text: in the raw JSON, the escape in "\n@app.get" reads as an email address.
  const text = rows.flatMap(row => Object.values(row)).join('\n');
  assert.ok(!privateData.test(text), 'remove personal paths, email addresses and tokens');
});

test('a new task has human-read correct answers of two hosts before its grader is used', () => {
  assert.deepStrictEqual(tasksWithoutCorrectAnswers(['T9'], [
    { task: 'T9', host: 'claude', correct: true },
    { task: 'T9', host: 'claude', correct: true },
    { task: 'T9', host: 'codex', correct: false },
    { task: 'T9', host: 'agy', correct: true, gap: 'rejected' },
  ]), ['T9'], 'one host, wrong answers and gaps do not calibrate a grader');
  const missing = tasksWithoutCorrectAnswers(Object.keys(TASKS), rows);
  assert.deepStrictEqual(missing.filter(id => !UNCALIBRATED_TASKS.includes(id)), [],
    'run the task with benchmarks/reachability/run.js --mode calibrate on two hosts, read the answers, and add a correct one of each host to tests/fixtures/reachability-recorded-answers.json');
  assert.deepStrictEqual(UNCALIBRATED_TASKS.filter(id => !missing.includes(id)), [],
    'these tasks have recorded answers now; remove them from UNCALIBRATED_TASKS');
});

for (const { cell, task, host, correct, answer, reason, gap } of rows) {
  test(cell, () => {
    assert.ok(Object.hasOwn(TASKS, task) && cell.split('/').pop().split('_')[0] === task);
    assert.ok(['agy', 'claude', 'codex', 'grok-build'].includes(host));
    assert.ok(cell.replace(/^aborted\//, '').startsWith(host + '-'), 'host must match the cell run');
    assert.strictEqual(typeof correct, 'boolean');
    assert.ok(typeof answer === 'string' && answer.trim());
    assert.ok(typeof reason === 'string' && reason.trim() && !/[\r\n]/.test(reason));
    const { pass } = grade(task, { result: {}, calls: [], finalText: answer });
    const expected = correct ? 'pass' : 'fail';
    const message = `${cell} expected ${expected} because ${reason}`;
    if (gap !== undefined) {
      assert.ok(typeof gap === 'string' && gap.trim());
      assert.notStrictEqual(pass, correct, `${message}. Remove closed gap: ${gap}`);
    } else {
      assert.strictEqual(pass, correct, message);
    }
  });
}

run('reachability-scoring');
