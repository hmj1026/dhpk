'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const planModule = require('../scripts/lib/ci-plan');
const { MACOS_INSTALLER_FILES } = require('./_lib/macos-installer-files');

const { createCiPlan, validateCiPlan, verifyCiResults, FULL_SHARD_COUNT } = planModule;
const CI_PLAN_CLI = path.join(__dirname, '..', 'scripts/ci/ci-plan.js');

// Builds a temporary repository with a base commit and a head commit and hands the plan inputs to check.
function withRepo({ base = {}, change, baseRef = 'develop' }, check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ci-plan-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const write = (file, content = 'text\n') => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'gc.auto', '0');
    write('tests/fixture.test.js', '// fixture\n');
    Object.entries(base).forEach(([file, content]) => write(file, content));
    git('add', '-A');
    git('commit', '--no-verify', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    change({ root, write, git, remove: (file) => fs.rmSync(path.join(root, file)) });
    git('add', '-A');
    git('commit', '--no-verify', '-qm', 'head', '--allow-empty');
    const headSha = git('rev-parse', 'HEAD');
    const inputs = { root, baseSha, headSha, checkoutSha: headSha, baseRef };
    return check({ ...inputs, git, write, plan: createCiPlan(inputs), inputs });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const planFor = (base, change, baseRef) => withRepo({ base, change, baseRef }, ({ plan }) => plan);
const edit = (...files) => ({ write }) => files.forEach((file) => write(file, 'changed\n'));
const exists = (...files) => Object.fromEntries(files.map((file) => [file, 'before\n']));

function assertLight(plan) {
  assert.strictEqual(plan.mode, 'light');
  assert.strictEqual(plan.reason, 'prose-only');
  assert.deepStrictEqual(plan.requiredJobs, ['preflight', 'validate', 'lint']);
  assert.deepStrictEqual(plan.skippedJobs, ['tests', 'macos-installer', 'release-rehearsal']);
  assert.deepStrictEqual(plan.testFiles, []);
  assert.strictEqual(plan.shardCount, 0);
}

function assertFull(plan, { macos, reason }) {
  assert.strictEqual(plan.mode, 'full');
  assert.strictEqual(plan.shardCount, FULL_SHARD_COUNT);
  assert.strictEqual(plan.requiredJobs.includes('macos-installer'), macos, `macOS for ${plan.reason}`);
  assert.ok(plan.requiredJobs.includes('tests'));
  assert.match(plan.reason, reason);
}

test('the plan module exports exactly the plan interface and no test imports a path helper', () => {
  assert.deepStrictEqual(Object.keys(planModule).sort(), ['FULL_SHARD_COUNT', 'createCiPlan', 'isProsePath', 'validateCiPlan', 'verifyCiResults']);
  const exported = new Set(Object.keys(planModule));
  for (const file of fs.readdirSync(__dirname).filter((name) => name.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    for (const match of source.matchAll(/const \{([^}]*)\} = require\('\.\.\/scripts\/lib\/ci-plan'\)/g)) {
      const names = match[1].split(',').map((name) => name.trim()).filter(Boolean);
      assert.deepStrictEqual(names.filter((name) => !exported.has(name)), [], `${file} imports a helper the plan module does not export`);
    }
  }
});

test('a docs-only change is light and skips tests and macOS', () => {
  assertLight(planFor(exists('docs/guide.md'), edit('docs/guide.md')));
});

test('a changelog fragment alone and the root README, RELEASE and CHANGELOG files are light', () => {
  assertLight(planFor({}, edit('changelog.d/fix-thing.md')));
  assertLight(planFor(exists('README.md', 'RELEASE.zh-TW.md', 'CHANGELOG.md'), edit('README.md', 'RELEASE.zh-TW.md', 'CHANGELOG.md')));
});

test('docs plus one script is full and the reason names the script', () => {
  const plan = planFor(exists('docs/guide.md', 'scripts/tool.js'), edit('docs/guide.md', 'scripts/tool.js'));
  assertFull(plan, { macos: false, reason: /^non-prose-path: scripts\/tool\.js$/ });
});

test('a rename from scripts into docs is full because the old side is code', () => {
  const plan = planFor(exists('scripts/notes.md'), ({ git, write }) => {
    write('docs/notes.md', 'before\n');
    git('rm', '-q', 'scripts/notes.md');
  });
  assertFull(plan, { macos: false, reason: /^non-prose-path: scripts\/notes\.md$/ });
  assert.deepStrictEqual(plan.files, ['docs/notes.md', 'scripts/notes.md']);
});

test('a rename inside docs is light and reports both sides', () => {
  const plan = planFor(exists('docs/old.md'), ({ git }) => git('mv', 'docs/old.md', 'docs/new.md'));
  assertLight(plan);
  assert.deepStrictEqual(plan.files, ['docs/new.md', 'docs/old.md']);
});

test('canonical content, project policy and the glossary are full', () => {
  for (const file of ['skills/demo/SKILL.md', 'agents/demo.md', 'rules/demo.md', 'modules/demo/README.md', 'CLAUDE.md', 'GLOSSARY.md']) {
    assertFull(planFor(exists(file), edit(file)), { macos: false, reason: new RegExp(`^non-prose-path: ${file.replace(/\./g, '\\.')}$`) });
  }
});

test('a path without an owner is full without macOS', () => {
  assertFull(planFor(exists('scripts/lib/unowned.js'), edit('scripts/lib/unowned.js')), { macos: false, reason: /^non-prose-path: / });
  assertFull(planFor(exists('.github/workflows/other.yml'), edit('.github/workflows/other.yml')), { macos: false, reason: /^non-prose-path: / });
});

test('the files the macOS job runs, the harness-setup skill and the CI workflow require macOS', () => {
  const files = [...MACOS_INSTALLER_FILES.map((entry) => entry.file), 'skills/harness-setup/SKILL.md', '.github/workflows/ci.yml'];
  assert.ok(files.length > 3);
  for (const file of files) assertFull(planFor(exists(file), edit(file)), { macos: true, reason: /^non-prose-path: / });
});

test('a base other than develop is full with macOS', () => {
  for (const baseRef of ['release/x', 'feature/y']) {
    assertFull(planFor(exists('docs/guide.md'), edit('docs/guide.md'), baseRef), { macos: true, reason: /^non-develop-base: / });
  }
});

test('a symlink or submodule under docs or changelog.d is full', () => {
  const link = planFor({}, ({ root }) => {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.symlinkSync('../scripts/tool.js', path.join(root, 'docs/link.md'));
  });
  assertFull(link, { macos: false, reason: /^non-regular-file: docs\/link\.md$/ });
  const submodule = planFor({}, ({ root }) => {
    const nested = path.join(root, 'changelog.d/sub');
    fs.mkdirSync(nested, { recursive: true });
    const inner = (...args) => execFileSync('git', ['-C', nested, ...args], { stdio: 'pipe' });
    inner('init', '-q');
    inner('-c', 'user.email=t@example.invalid', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'inner');
  });
  assertFull(submodule, { macos: false, reason: /^non-regular-file: changelog\.d\/sub$/ });
});

test('a reference inside a binary file under tests is found', () => {
  const plan = planFor({ ...exists('docs/guide.md'), 'tests/fixture.bin': Buffer.concat([Buffer.from([0, 1, 0]), Buffer.from('docs/guide.md'), Buffer.from([0, 2])]) }, edit('docs/guide.md'));
  assert.match(plan.reason, /^referenced-path: docs\/guide\.md is named in tests\/fixture\.bin$/);
});

test('hooks, installer and resource paths are full with macOS', () => {
  for (const file of ['scripts/hooks/pre-bash-guard.sh', 'scripts/install/macos.sh', 'scripts/lib/skill-resource-sync.js', 'modules/demo/scripts/run.sh']) {
    assertFull(planFor(exists(file), edit(file)), { macos: true, reason: /^non-prose-path: / });
  }
});

test('a main base is always full with macOS and the release rehearsal', () => {
  const plan = planFor(exists('docs/guide.md'), edit('docs/guide.md'), 'main');
  assertFull(plan, { macos: true, reason: /^release-base$/ });
  assert.ok(plan.requiredJobs.includes('release-rehearsal'));
});

test('an unavailable diff is full with macOS', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs }) => {
    const plan = createCiPlan({ ...inputs, baseSha: 'f'.repeat(40) });
    assertFull(plan, { macos: true, reason: /^diff-unavailable$/ });
    assert.ok(plan.diffError.length > 0);
  });
});

test('an empty diff is full with macOS', () => {
  assertFull(planFor(exists('docs/guide.md'), () => {}), { macos: true, reason: /^empty-diff$/ });
});

test('a deleted file and a type change cannot be judged and are full with macOS', () => {
  const deleted = planFor(exists('docs/guide.md'), ({ remove }) => remove('docs/guide.md'));
  assertFull(deleted, { macos: true, reason: /^unexpressible-change: D docs\/guide\.md$/ });
  const typeChange = planFor(exists('docs/guide.md'), ({ root, remove }) => {
    remove('docs/guide.md');
    fs.symlinkSync('elsewhere', path.join(root, 'docs/guide.md'));
  });
  assertFull(typeChange, { macos: true, reason: /^unexpressible-change: T docs\/guide\.md$/ });
});

test('a docs file whose path appears under tests, scripts or .github is full and the reason names both', () => {
  const base = { ...exists('docs/configuration.md'), 'tests/reader.test.js': "read('docs/configuration.md');\n" };
  assertFull(planFor(base, edit('docs/configuration.md')), {
    macos: false, reason: /^referenced-path: docs\/configuration\.md is named in tests\/reader\.test\.js$/,
  });
  for (const holder of ['scripts/lib/pack.js', '.github/workflows/ci.yml']) {
    const plan = planFor({ ...exists('docs/configuration.md'), [holder]: "'docs/configuration.md'\n" }, edit('docs/configuration.md'));
    assert.match(plan.reason, new RegExp(`is named in ${holder.replace(/[./]/g, '\\$&')}$`));
  }
});

test('a file name found under tests is full, but a generic name is matched by path only', () => {
  const named = planFor({ ...exists('docs/guide.md'), 'scripts/lint.js': "check('guide.md');\n" }, edit('docs/guide.md'));
  assert.match(named.reason, /^referenced-path: docs\/guide\.md is named in scripts\/lint\.js$/);
  assertLight(planFor({ ...exists('docs/README.md'), 'scripts/lint.js': "check('README.md');\n" }, edit('docs/README.md')));
  const byPath = planFor({ ...exists('docs/README.md'), 'scripts/lint.js': "check('docs/README.md');\n" }, edit('docs/README.md'));
  assert.match(byPath.reason, /^referenced-path: docs\/README\.md /);
});

test('references outside tests, scripts and .github do not force full', () => {
  assertLight(planFor({ ...exists('docs/guide.md'), 'skills/demo/SKILL.md': 'see docs/guide.md\n' }, edit('docs/guide.md')));
});

test('the reference scan reads the head commit, not the working tree', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs, write }) => {
    write('tests/late.test.js', "read('docs/guide.md');\n");
    assertLight(createCiPlan(inputs));
  });
  withRepo({ base: { ...exists('docs/guide.md'), 'tests/reader.test.js': "read('docs/guide.md');\n" }, change: ({ write }) => {
    write('docs/guide.md', 'changed\n');
    write('tests/reader.test.js', '// the reference is gone\n');
  } }, ({ plan }) => assert.match(plan.reason, /^non-prose-path: tests\/reader\.test\.js$/));
});

test('a head that adds the reference together with the doc change is full', () => {
  const plan = planFor(exists('docs/guide.md'), ({ write }) => {
    write('docs/guide.md', 'changed\n');
    write('scripts/new.js', "'docs/guide.md'\n");
  });
  assert.match(plan.reason, /^non-prose-path: scripts\/new\.js$/);
});

test('the reason names the first path in sorted order that forced full', () => {
  const plan = planFor(exists('scripts/b.js', 'rules/a.md', 'docs/c.md'), edit('scripts/b.js', 'rules/a.md', 'docs/c.md'));
  assert.strictEqual(plan.reason, 'non-prose-path: rules/a.md');
});

test('validate accepts the authoritative plan and rejects a plan that claims light for a script', () => {
  withRepo({ base: exists('scripts/tool.js'), change: edit('scripts/tool.js') }, ({ inputs, plan }) => {
    assert.strictEqual(validateCiPlan(plan, inputs).ok, true);
    const forged = { ...plan, mode: 'light', reason: 'prose-only', requiredJobs: ['preflight', 'validate', 'lint'], skippedJobs: ['tests', 'macos-installer', 'release-rehearsal'], testFiles: [], shardCount: 0 };
    const result = validateCiPlan(forged, inputs);
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((error) => /plan mode does not match the authoritative plan/.test(error)));
    const wrongIdentity = validateCiPlan(plan, { ...inputs, headSha: 'e'.repeat(40) });
    assert.ok(wrongIdentity.errors.some((error) => /identity headSha does not match/.test(error)));
    const wrongCheckout = validateCiPlan({ ...plan, identities: { ...plan.identities, checkoutSha: 'c'.repeat(40) } }, { ...inputs, checkoutSha: 'c'.repeat(40) });
    assert.ok(wrongCheckout.errors.some((error) => /checkout identity does not match git HEAD/.test(error)));
  });
});

test('the plan records the tree of the checkout commit, and null when that commit is unknown', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs, plan, git }) => {
    assert.strictEqual(plan.identities.checkoutTree, git('rev-parse', 'HEAD^{tree}'));
    assert.match(plan.identities.checkoutTree, /^[0-9a-f]{40}$/);
    assert.strictEqual(createCiPlan({ ...inputs, checkoutSha: 'f'.repeat(40) }).identities.checkoutTree, null);
  });
});

test('validate rejects a null or different recorded tree once a root is given', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs, plan }) => {
    assert.strictEqual(validateCiPlan(plan, inputs).ok, true);
    for (const checkoutTree of [null, 'a'.repeat(40)]) {
      const result = validateCiPlan({ ...plan, identities: { ...plan.identities, checkoutTree } }, inputs);
      assert.strictEqual(result.ok, false, String(checkoutTree));
      assert.ok(result.errors.some((error) => /checkout tree/.test(error)), result.errors.join('; '));
    }
  });
});

test('validate rejects malformed plans without reading missing fields', () => {
  for (const plan of [null, {}, { schema: 'dhpk.ci-plan.v1', mode: 'selected' }]) {
    assert.strictEqual(validateCiPlan(plan, {}).ok, false);
  }
});

test('aggregate accepts only explicitly skipped jobs for a light plan', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs, plan }) => {
    const skipped = { tests: 'skipped', 'macos-installer': 'skipped', 'release-rehearsal': 'skipped' };
    const passing = { preflight: 'success', validate: 'success', lint: 'success', ...skipped };
    assert.strictEqual(verifyCiResults(plan, passing, inputs).ok, true);
    assert.strictEqual(verifyCiResults(plan, { ...passing, tests: 'success' }, inputs).ok, false);
    assert.strictEqual(verifyCiResults(plan, { ...passing, lint: 'cancelled' }, inputs).ok, false);
    assert.strictEqual(verifyCiResults(plan, { ...passing, extra: 'success' }, inputs).ok, false);
  });
});

function cli(cwd, args, env = {}) {
  return spawnSync(process.execPath, [CI_PLAN_CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
}

const planArgs = ({ baseSha, headSha }, baseRef = 'develop') => ['--base-sha', baseSha, '--head-sha', headSha, '--checkout-sha', headSha, '--base-ref', baseRef];

test('plan CLI writes the plan to a file, bounded routing outputs and a summary with the reason', () => {
  withRepo({ base: exists('scripts/hooks/guard.sh'), change: edit('scripts/hooks/guard.sh') }, ({ root, inputs }) => {
    const out = path.join(root, '..', `plan-${path.basename(root)}.json`);
    const output = `${out}.output`;
    const summary = `${out}.summary`;
    try {
      const result = cli(root, ['plan', ...planArgs(inputs), '--out', out, '--github-output', output, '--summary', summary]);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).mode, 'full');
      assert.strictEqual(
        fs.readFileSync(output, 'utf8'),
        `mode=full\nshards=${JSON.stringify(Array.from({ length: FULL_SHARD_COUNT }, (_, index) => index))}\nmacos=true\n`,
      );
      assert.match(fs.readFileSync(summary, 'utf8'), /Reason: non-prose-path: scripts\/hooks\/guard\.sh/);
    } finally {
      for (const file of [out, output, summary]) fs.rmSync(file, { force: true });
    }
    const orphan = cli(root, ['plan', ...planArgs(inputs), '--github-output', output]);
    assert.strictEqual(orphan.status, 2);
    assert.match(orphan.stderr, /--github-output requires --out/);
  });
});

test('a plan over 128 KiB stays in its file and the routing outputs stay bounded', () => {
  const retired = (index) => `dist/claude-marketplace/package/modules/retired-output/retired-${String(index).padStart(4, '0')}.json`;
  const base = Object.fromEntries(Array.from({ length: 3000 }, (_, index) => [retired(index), '{}\n']));
  withRepo({ base, change: ({ remove }) => Array.from({ length: 3000 }, (_, index) => remove(retired(index))) }, ({ root, inputs }) => {
    const out = path.join(root, '..', `large-${path.basename(root)}.json`);
    const output = `${out}.output`;
    try {
      const result = cli(root, ['plan', ...planArgs(inputs), '--out', out, '--github-output', output]);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, '');
      assert.ok(fs.statSync(out).size > 131072, 'the fixture plan must exceed 128 KiB');
      assert.ok(fs.statSync(output).size < 1024, 'job outputs must contain only bounded routing metadata');
    } finally {
      fs.rmSync(out, { force: true });
      fs.rmSync(output, { force: true });
    }
  });
});

test('text in the pull request body has no effect on the plan', () => {
  withRepo({ base: exists('scripts/install/macos.sh'), change: edit('scripts/install/macos.sh') }, ({ root, inputs }) => {
    const event = path.join(root, '..', `event-${path.basename(root)}.json`);
    const body = '```dhpk-ci-classification\n{"baseSha":"x","headSha":"y","entries":[{"path":"scripts/install/macos.sh","kind":"wording","reason":"prose"}]}\n```';
    fs.writeFileSync(event, JSON.stringify({ pull_request: { body } }));
    try {
      const result = cli(root, ['plan', ...planArgs(inputs)], { GITHUB_EVENT_PATH: event });
      assert.strictEqual(result.status, 0, result.stderr);
      const plan = JSON.parse(result.stdout);
      assertFull(plan, { macos: true, reason: /^non-prose-path: scripts\/install\/macos\.sh$/ });
    } finally {
      fs.rmSync(event, { force: true });
    }
  });
});

test('validate CLI passes a matching plan and fails identity, forged mode and dirty checkouts', () => {
  withRepo({ base: exists('scripts/tool.js'), change: edit('scripts/tool.js') }, ({ root, inputs, plan, write }) => {
    const planPath = path.join(root, '..', `validate-${path.basename(root)}.json`);
    fs.writeFileSync(planPath, JSON.stringify(plan));
    try {
      const args = ['validate', '--plan', planPath, ...planArgs(inputs)];
      const ok = cli(root, args);
      assert.strictEqual(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /PASS: CI plan is valid/);
      write('untracked.txt', 'dirt\n');
      const dirty = cli(root, [...args, '--require-clean']);
      assert.strictEqual(dirty.status, 1);
      assert.match(dirty.stderr, /source checkout must be clean/);
      fs.rmSync(path.join(root, 'untracked.txt'));
      assert.strictEqual(cli(root, [...args, '--require-clean']).status, 0);
      fs.writeFileSync(planPath, JSON.stringify({ ...plan, mode: 'light' }));
      assert.strictEqual(cli(root, args).status, 1);
      assert.match(cli(root, ['plan', ...planArgs(inputs), '--require-clean']).stderr, /only supported by validate/);
    } finally {
      fs.rmSync(planPath, { force: true });
    }
  });
});

test('ci-plan CLI: --help and -h print usage and exit 0 without requiring plan inputs', () => {
  for (const flag of ['--help', '-h']) {
    const result = spawnSync(process.execPath, [CI_PLAN_CLI, flag], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /usage: node scripts\/ci\/ci-plan\.js/);
    assert.match(result.stdout, /tests\/run-all\.js discovers every tests\/\*\*\/\*\.test\.js except _lib\/ and on-demand\//);
    assert.match(result.stdout, /light for prose-only changes, full for everything else/);
    assert.doesNotMatch(result.stdout, /classification/);
  }
});

test('ci-plan CLI: unknown command still fails with exit 2', () => {
  const result = spawnSync(process.execPath, [CI_PLAN_CLI, 'bogus'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /unknown command|ci-plan:/);
});

run('ci-plan');
