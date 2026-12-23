'use strict';

// Operability smoke for packaged Skill scripts (REQ-1). Discovers
// skills/*/scripts entries and classifies each as a CLI smoke target or a
// library module. Help/start smoke asserts exit code and output shape only —
// evidenceKind remains 'fixture' and hostStatus remains 'NOT_RUN'. This suite
// is not full behavior coverage and is not representative isolated runtime.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { EXECUTABLE_EXTENSIONS } = require('../scripts/lib/skill-directory-coverage');
const { withIsolatedSkill } = require('./_lib/skill-directory-isolation');
const {
  SOURCES,
  registerRemainingFixtures,
  runRemainingEntryFixture,
} = require('./_lib/skill-remaining-entry-fixtures');

const ROOT = path.join(__dirname, '..');
const SKILLS_ROOT = path.join(ROOT, 'skills');
const FIXTURES = registerRemainingFixtures();
const MARKETPLACE_GENERATOR = require('../scripts/ci/gen-claude-marketplace-package');

const EXPECTED_REMAINING_ENTRIES = Object.freeze({
  'remaining-ios-iconify-generate': ['swift', 'scripts/iconify_gen.sh'],
  'remaining-ios-swift-list': ['swift', 'scripts/generate_icons.swift'],
  'remaining-code-trace-analyze-function-calls': ['code-trace', 'scripts/explore/analyze-function-calls.sh'],
  'remaining-code-trace-check-tools-unavailable': ['code-trace', 'scripts/explore/check-tools.sh'],
  'remaining-failure-diagnose-find-polluter-multi-file': ['failure-diagnose', 'scripts/find-polluter.sh'],
  'remaining-code-trace-generate-flow-diagram': ['code-trace', 'scripts/explore/generate-flow-diagram.sh'],
  'remaining-code-trace-search-database-queries': ['code-trace', 'scripts/explore/search-database-queries.sh'],
  'remaining-code-trace-trace-data-flow': ['code-trace', 'scripts/explore/trace-data-flow.sh'],
  'remaining-deploy-list-generate': ['deploy-list', 'scripts/deploy-list.sh'],
  'remaining-deploy-list-check-golden': ['deploy-list', 'scripts/check-golden.sh'],
  'remaining-feature-verify-api-success': ['feature-verify', 'scripts/api-exec.sh'],
  'remaining-feature-verify-api-transport-failure': ['feature-verify', 'scripts/api-exec.sh'],
  'remaining-feature-verify-health-retry-success': ['feature-verify', 'scripts/health-probe.sh'],
  'remaining-feature-verify-health-retry-exhausted': ['feature-verify', 'scripts/health-probe.sh'],
  'remaining-change-verdict-unrelated-squash-warning': ['change-verdict', 'scripts/check-unrelated-changes.sh'],
  'remaining-change-verdict-unrelated-merge-skip': ['change-verdict', 'scripts/check-unrelated-changes.sh'],
  'remaining-change-verdict-resolve-review-triggers': ['change-verdict', 'scripts/resolve-review-triggers.js'],
  'remaining-change-verdict-review-cli-stub': ['change-verdict', 'scripts/review-cli.sh'],
  'remaining-flow-guide-pre-route-local-table': ['flow-guide', 'scripts/pre-route.sh'],
  'remaining-git-smart-commit-collect-changes-scope-readonly': ['git-smart-commit', 'scripts/collect-changes.js'],
  'remaining-lesson-learn-extract-redacted-candidates': ['lesson-learn', 'scripts/extract.js'],
});

function ignored(name) {
  return name === '.git' || name === '.cache' || name === 'node_modules'
    || name === '__pycache__' || name.endsWith('.pyc');
}

function fingerprintIgnored(name) {
  return name === '.git' || name === '.cache' || name === '__pycache__' || name.endsWith('.pyc');
}

function discoverPackagedSkillScripts() {
  assert.ok(EXECUTABLE_EXTENSIONS instanceof Set, 'EXECUTABLE_EXTENSIONS must be exported as a Set');
  const entries = [];
  for (const skill of fs.readdirSync(SKILLS_ROOT).sort()) {
    const scriptsRoot = path.join(SKILLS_ROOT, skill, 'scripts');
    let stat;
    try {
      stat = fs.lstatSync(scriptsRoot);
    } catch (_error) {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const visit = (relativeDir) => {
      const absoluteDir = path.join(SKILLS_ROOT, skill, relativeDir);
      for (const name of fs.readdirSync(absoluteDir).sort()) {
        if (ignored(name)) continue;
        const relative = `${relativeDir}/${name}`;
        const absolute = path.join(SKILLS_ROOT, skill, relative);
        const entryStat = fs.lstatSync(absolute);
        if (entryStat.isSymbolicLink()) {
          throw new Error(`packaged skill script is a symlink: ${skill}/${relative}`);
        }
        if (entryStat.isDirectory()) {
          visit(relative);
          continue;
        }
        if (!entryStat.isFile()) continue;
        const extension = path.extname(name).toLowerCase();
        if (!EXECUTABLE_EXTENSIONS.has(extension)) continue;
        entries.push({ skill, entry: relative, key: `${skill}/${relative}` });
      }
    };
    visit('scripts');
  }
  return entries;
}

function fingerprint(root) {
  const visit = (filePath) => {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) throw new Error(`canonical source is symlinked: ${filePath}`);
    const hash = crypto.createHash('sha256');
    if (stat.isDirectory()) {
      hash.update('dir\0');
      for (const name of fs.readdirSync(filePath).sort()) {
        if (fingerprintIgnored(name)) continue;
        hash.update(name);
        hash.update('\0');
        hash.update(visit(path.join(filePath, name)));
        hash.update('\0');
      }
    } else if (stat.isFile()) {
      hash.update('file\0');
      hash.update(fs.readFileSync(filePath));
    } else {
      throw new Error(`canonical source contains non-regular resource: ${filePath}`);
    }
    return hash.digest('hex');
  };
  return visit(root);
}

const SOURCE_DIGESTS = new Map(Object.entries(SOURCES).map(([id, skill]) => {
  const source = path.join(ROOT, 'skills', skill);
  assert.strictEqual(fs.realpathSync(source), path.resolve(source), `${id} source must be physical`);
  return [id, fingerprint(source)];
}));

function assertSourcesUnchanged() {
  for (const [id, expected] of SOURCE_DIGESTS) {
    assert.strictEqual(
      fingerprint(path.join(ROOT, 'skills', SOURCES[id])),
      expected,
      `canonical ${id} source changed during fixture execution`,
    );
  }
}

// Explicit classification so a newly packaged script cannot stay unclassified.
// kind: 'cli' is smoke-run (--help / documented start, or remaining-entry fixture).
// kind: 'module' is a library / require()'d internal, not invoked as a CLI.
const CLASSIFICATION = Object.freeze({
  'change-verdict/scripts/check-unrelated-changes.sh': { kind: 'cli', remainingEntry: true },
  'change-verdict/scripts/lib/command-namespace.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'change-verdict/scripts/lib/runner-utils.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'change-verdict/scripts/review-cli.sh': { kind: 'cli', remainingEntry: true },
  'change-verdict/scripts/resolve-review-triggers.js': { kind: 'cli', remainingEntry: true },
  // risk-analyze has no --help; isolation has no git so the start path exits 2.
  'change-verdict/scripts/risk-analyze.js': { kind: 'cli', args: ['--help'], expectedStatus: 2 },
  'code-trace/scripts/explore/analyze-function-calls.sh': { kind: 'cli', remainingEntry: true },
  'code-trace/scripts/explore/check-tools.sh': { kind: 'cli', remainingEntry: true },
  'code-trace/scripts/explore/generate-flow-diagram.sh': { kind: 'cli', remainingEntry: true },
  'code-trace/scripts/explore/search-database-queries.sh': { kind: 'cli', remainingEntry: true },
  'code-trace/scripts/explore/trace-data-flow.sh': { kind: 'cli', remainingEntry: true },
  'deploy-list/scripts/check-golden.sh': { kind: 'cli', remainingEntry: true },
  'deploy-list/scripts/deploy-list.sh': { kind: 'cli', remainingEntry: true },
  'failure-diagnose/scripts/find-polluter.sh': { kind: 'cli', remainingEntry: true },
  'dhpk-setup/scripts/codex-agents.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'dhpk-setup/scripts/lib/actions.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'dhpk-setup/scripts/lib/files.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'dhpk-setup/scripts/lib/payload.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'dhpk-setup/scripts/lib/receipt.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'dhpk-setup/scripts/lib/refusal.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'feature-verify/scripts/api-exec.sh': { kind: 'cli', remainingEntry: true },
  'feature-verify/scripts/health-probe.sh': { kind: 'cli', remainingEntry: true },
  // audit.js has no --help; empty isolated project is not a git repo (exit 2).
  'project-audit/scripts/audit.js': { kind: 'cli', args: ['--help'], expectedStatus: 2 },
  'project-audit/scripts/lib/command-namespace.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'project-audit/scripts/lib/runner-utils.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'repo-intake/scripts/intake_cached.js': { kind: 'cli', args: ['--help'], expectedStatus: 2 },
  'repo-intake/scripts/lib/runner-utils.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'repo-intake/scripts/scan_delta.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'repo-intake/scripts/scan_repo.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'flow-guide/scripts/_lib/command-namespace.js': { kind: 'module', reason: 'library under scripts/_lib/' },
  'flow-guide/scripts/_lib/frontmatter.js': { kind: 'module', reason: 'shared metadata parser under scripts/_lib/' },
  'flow-guide/scripts/_lib/skill-next-map.js': { kind: 'module', reason: 'shared declaration lookup under scripts/_lib/' },
  'flow-guide/scripts/skill-next-actions.js': { kind: 'module', reason: 'analyze.js helper, not a CLI' },
  'flow-guide/scripts/_lib/feature-resolver.js': { kind: 'module', reason: 'library under scripts/_lib/' },
  'flow-guide/scripts/_lib/runner-utils.js': { kind: 'module', reason: 'library under scripts/_lib/' },
  'flow-guide/scripts/_lib/runtime-loader.js': { kind: 'module', reason: 'library under scripts/_lib/' },
  'flow-guide/scripts/_lib/skill-usage.js': { kind: 'module', reason: 'library under scripts/_lib/' },
  // Documented start is the `help` action (not --help).
  'flow-guide/scripts/action-runner.js': { kind: 'cli', args: ['help'], expectedStatus: 0 },
  'flow-guide/scripts/analyze.js': { kind: 'cli', args: ['--help'], expectedStatus: 1 },
  'flow-guide/scripts/openspec_gate_check.py': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'flow-guide/scripts/pre-route.sh': { kind: 'cli', remainingEntry: true },
  'flow-guide/scripts/prepare_dev_scope.py': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'flow-guide/scripts/prepare_workflow_profile.py': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'flow-guide/scripts/route-result.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'flow-guide/scripts/usage-card.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'flow-guide/scripts/workflow_gate_check.py': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  // Read-only ticket planner (ADR-0029 amendment 2026-12-17): --help prints usage and exits 0.
  'flow-drive/scripts/plan-tickets.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'git-smart-commit/scripts/collect-changes.js': { kind: 'cli', remainingEntry: true },
  'harness-setup/scripts/install-assets.sh': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'harness-setup/scripts/install-codex-project.sh': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'harness-setup/scripts/lib/install-assets-writer.sh': { kind: 'module', reason: 'library under scripts/lib/' },
  'js-static-checks/scripts/status.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'openspec-artifact-guard/scripts/check-openspec-artifacts.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'js-static-checks/scripts/legacy-globals.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'library-author/scripts/matrix-snapshot.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  // No --help parser; unknown argv asks which Laravel version (exit 2).
  'laravel/scripts/resolve-version.js': { kind: 'cli', args: ['--help'], expectedStatus: 2 },
  'laravel/scripts/version-resolver.js': { kind: 'module', reason: 'require()\'d family resolver, CLI is resolve-version.js' },
  'lesson-learn/scripts/extract.js': { kind: 'cli', remainingEntry: true },
  'lesson-learn/scripts/lib/guard-blocks.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'lesson-learn/scripts/lib/read-targets.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'lesson-learn/scripts/lib/transcript-reader.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'opsx-apply-resume/scripts/detect-phase.sh': { kind: 'cli', args: [], expectedStatus: 0 },
  'opsx-apply-resume/scripts/extract-compact.sh': { kind: 'cli', args: [], expectedStatus: 1 },
  'opsx-apply-resume/scripts/lib/portable-sed.sh': { kind: 'module', reason: 'library under scripts/lib/' },
  'opsx-apply-resume/scripts/post-obs.sh': { kind: 'cli', args: [], expectedStatus: 1 },
  'opsx-apply-resume/scripts/set-handoff-state.sh': { kind: 'cli', args: [], expectedStatus: 1 },
  'opsx-apply-resume/scripts/write-handoff.sh': { kind: 'cli', args: [], expectedStatus: 2 },
  'phpunit/scripts/resolve-version.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'phpunit/scripts/version-resolver.js': { kind: 'module', reason: 'require()\'d family resolver, CLI is resolve-version.js' },
  'precommit/scripts/lib/runner-utils.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'precommit/scripts/precommit-runner.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  // Documented usage card is printed on too-few args (exit 2).
  'release-creator/scripts/release-runner.sh': { kind: 'cli', args: ['--help'], expectedStatus: 2 },
  'repo-verify/scripts/lib/runner-utils.js': { kind: 'module', reason: 'library under scripts/lib/' },
  'repo-verify/scripts/verify-runner.js': { kind: 'cli', args: ['--help'], expectedStatus: 0 },
  'swift/scripts/generate_icons.swift': { kind: 'cli', remainingEntry: true },
  'swift/scripts/iconify_gen.sh': { kind: 'cli', remainingEntry: true },
  'ui-ux-verify/scripts/validate-target.js': {
    kind: 'cli', args: ['--url', 'https://app.example.test/x'], expectedStatus: 0,
  },
});

test('discovers packaged Skill scripts including remaining-entry paths', () => {
  const discovered = discoverPackagedSkillScripts();
  const keys = discovered.map((row) => row.key);
  assert.ok(keys.length > 0, 'expected packaged skills/*/scripts entries');
  for (const [id, [skillKey, entry]] of Object.entries(EXPECTED_REMAINING_ENTRIES)) {
    const key = `${SOURCES[skillKey]}/${entry}`;
    assert.ok(keys.includes(key), `${id} path ${key} must be discovered`);
  }
});

test('every discovered packaged script is classified', () => {
  const discovered = discoverPackagedSkillScripts().map((row) => row.key).sort();
  const classified = Object.keys(CLASSIFICATION).sort();
  assert.deepStrictEqual(discovered, classified);
  for (const key of classified) {
    const row = CLASSIFICATION[key];
    assert.ok(row.kind === 'cli' || row.kind === 'module', `${key} kind must be cli or module`);
  }
});

test('remaining-entry registry exposes exactly one fixture mapping per public entry', () => {
  assert.deepStrictEqual(Object.keys(FIXTURES).sort(), Object.keys(EXPECTED_REMAINING_ENTRIES).sort());
  for (const [id, [skill, entry]] of Object.entries(EXPECTED_REMAINING_ENTRIES)) {
    const fixture = FIXTURES[id];
    assert.ok(fixture, `missing fixture ${id}`);
    assert.strictEqual(fixture.skill, skill, `${id} Skill mismatch`);
    assert.strictEqual(fixture.entry, entry, `${id} entry must remain Skill-relative`);
    assert.ok(Number.isInteger(fixture.expected.status), `${id} expected status is required`);
    assert.ok(
      (Array.isArray(fixture.expected.output) && fixture.expected.output.length > 0)
      || typeof fixture.expected.stdout === 'string'
      || typeof fixture.expected.stderr === 'string',
      `${id} expected output evidence is required`,
    );
  }
});

for (const id of Object.keys(EXPECTED_REMAINING_ENTRIES)) {
  test(`isolated remaining-entry fixture ${id}`, () => {
    const evidence = runRemainingEntryFixture(id);
    assert.strictEqual(evidence.fixtureId, id);
    assert.strictEqual(evidence.evidenceKind, 'fixture');
    assert.strictEqual(evidence.hostStatus, 'NOT_RUN');
    assertSourcesUnchanged();
  });
}

test('canonical Skill sources remain unchanged after remaining-entry relocations', () => {
  assertSourcesUnchanged();
});

for (const [key, row] of Object.entries(CLASSIFICATION)) {
  if (row.kind !== 'cli' || row.remainingEntry) continue;
  test(`operability smoke ${key}`, () => {
    const slash = key.indexOf('/');
    const skill = key.slice(0, slash);
    const entry = key.slice(slash + 1);
    const source = path.join(SKILLS_ROOT, skill);
    if (key === 'harness-setup/scripts/install-codex-project.sh') {
      const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk packaged harness operability '));
      try {
        const packageRoot = path.join(sandbox, 'package');
        const projectRoot = path.join(sandbox, 'consumer project');
        fs.mkdirSync(projectRoot);
        MARKETPLACE_GENERATOR.materialize({ root: ROOT, out: packageRoot });
        const packagedSkill = path.join(packageRoot, 'skills', 'harness-setup');
        const helper = path.join(packagedSkill, 'scripts', 'lib', 'install-codex-skills.sh');
        const helperStat = fs.lstatSync(helper);
        assert.ok(helperStat.isFile() && !helperStat.isSymbolicLink(), 'packaged helper must be a physical file');
        assert.ok((helperStat.mode & 0o111) !== 0, 'packaged helper must be executable');
        const entryStat = fs.lstatSync(path.join(packagedSkill, 'scripts', 'lib', 'install-adapters', 'codex-cli.js'));
        assert.ok(entryStat.isFile() && !entryStat.isSymbolicLink(), 'packaged JS installer entry must be a physical file');
        assert.strictEqual(fs.existsSync(path.join(packagedSkill, 'scripts', 'lib', 'dhpk-installer.cjs')), false, 'no generated installer bundle may ship');
        const result = spawnSync('bash', [path.join(packagedSkill, entry), ...(row.args || ['--help'])], {
          cwd: projectRoot,
          encoding: 'utf8',
          timeout: 10000,
        });
        const output = `${result.stdout || ''}${result.stderr || ''}`;
        assert.strictEqual(result.status, row.expectedStatus, `${key} output:\n${output}`);
        assert.ok(output.trim().length > 0, `${key} must print non-empty stdout or stderr`);
        assert.ok(!output.includes(ROOT), `${key} must not leak the ambient checkout path`);
      } finally {
        fs.rmSync(sandbox, { recursive: true, force: true });
      }
      return;
    }
    const evidence = withIsolatedSkill({ source }, (context) => {
      const result = context.run(entry, row.args || ['--help']);
      const output = `${result.stdout || ''}${result.stderr || ''}`;
      assert.strictEqual(result.status, row.expectedStatus, `${key} output:\n${output}`);
      assert.ok(output.trim().length > 0, `${key} must print non-empty stdout or stderr`);
      assert.ok(!output.includes(ROOT), `${key} must not leak the ambient checkout path`);
      assert.strictEqual(result.evidenceKind, 'fixture');
      assert.strictEqual(result.hostStatus, 'NOT_RUN');
      return result;
    });
    assert.strictEqual(evidence.evidenceKind, 'fixture');
    assert.strictEqual(evidence.hostStatus, 'NOT_RUN');
  });
}

// The packaged Skill carries the Codex project installer as shell options plus
// one generated JS bundle. It needs node and nothing else a shell does not
// bring: no python3, no scripts/lib/ beside it, no checkout.
test('packaged harness-setup installs a Codex project with only bash, dirname, sed, find and node on PATH', () => {
  const { fakePlugin } = require('./_lib/shared-projection-plugin');
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk packaged harness no-python '));
  const artifact = fakePlugin();
  try {
    const packageRoot = path.join(sandbox, 'package');
    const projectRoot = path.join(sandbox, 'consumer project');
    const bin = path.join(sandbox, 'bin');
    fs.mkdirSync(projectRoot);
    fs.mkdirSync(path.join(projectRoot, '.git'));
    fs.mkdirSync(bin);
    MARKETPLACE_GENERATOR.materialize({ root: ROOT, out: packageRoot });
    const adapter = path.join(packageRoot, 'skills', 'harness-setup', 'scripts', 'install-codex-project.sh');
    for (const tool of ['bash', 'dirname', 'sed', 'find', 'node']) {
      const found = tool === 'node' ? process.execPath : spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      assert.ok(found, `${tool} must exist on the test host`);
      fs.symlinkSync(found, path.join(bin, tool));
    }
    const env = { PATH: bin, HOME: sandbox };
    const options = { cwd: projectRoot, env, encoding: 'utf8', timeout: 60000 };

    // A live lock held by another installer is refused by the project lock of the JS installer.
    fs.mkdirSync(path.join(projectRoot, '.agents'));
    const lock = path.join(projectRoot, '.agents', '.dhpk-install.lock');
    fs.writeFileSync(lock, `${JSON.stringify({ pid: process.pid, host: 'cursor', start: '2026-11-10T00:00:00.000Z' })}\n`);
    const held = spawnSync('bash', [adapter, '--source-artifact', artifact, '--copy'], {
      ...options,
      env: { ...env, DHPK_INSTALL_LOCK_WAIT_SECONDS: '0' },
    });
    assert.notStrictEqual(held.status, 0, held.stdout);
    assert.match(held.stderr, /already reconciling this project: \.agents\/\.dhpk-install\.lock \(held by the cursor installer/);
    assert.strictEqual(fs.existsSync(path.join(projectRoot, '.codex')), false, 'a refused run must not write');
    fs.rmSync(lock);

    const installed = spawnSync('bash', [adapter, '--source-artifact', artifact, '--copy'], options);
    assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    assert.strictEqual(JSON.parse(installed.stdout.trim().split('\n').pop()).status, 'PASS');
    assert.ok(fs.existsSync(path.join(projectRoot, '.codex', '.dhpk-installed.json')));
    assert.ok(fs.existsSync(path.join(projectRoot, '.agents', '.dhpk-installed.json')), 'the Shared Project Projection is published');
    // Projection Journal semantics: committed, so neither the journal nor the lock remain, and no Python Host journal was ever written.
    assert.strictEqual(fs.existsSync(path.join(projectRoot, '.agents', '.dhpk-projection-journal.json')), false);
    assert.strictEqual(fs.existsSync(lock), false);
    assert.deepStrictEqual(fs.readdirSync(path.join(projectRoot, '.codex')).filter((name) => name.startsWith('.dhpk-transaction-')), []);
    assert.ok(!`${installed.stdout}${installed.stderr}`.includes(ROOT), 'must not leak the ambient checkout path');
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
    fs.rmSync(artifact, { recursive: true, force: true });
  }
});

for (const fixture of Object.values(require('./_lib/skill-local-tool-fixtures').registerLocalToolFixtures())) {
  if (fixture.skill !== 'openspec-artifact-guard') continue;
  test(fixture.id, () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'openspec-'));
    try {
      fixture.setup(cwd);
      const script = path.join(SKILLS_ROOT, fixture.skill, fixture.entry);
      const invoke = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
      fixture.assert(invoke(...fixture.args));
      if (fixture.id === 'openspec-guard-ssot-edit') {
        const git = (...args) => require('node:child_process').execFileSync('git', [
          '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args,
        ], { cwd });
        git('commit', '--no-gpg-sign', '-qm', 'archive without artifacts');
        assert.strictEqual(invoke('--base', 'HEAD~1').status, 1);
        const archived = 'openspec/changes/.archive/add-cart';
        fs.mkdirSync(path.join(cwd, archived));
        fs.writeFileSync(path.join(cwd, archived, 'proposal.md'), 'done');
        git('add', '-f', archived);
        git('commit', '--amend', '--no-gpg-sign', '-qm', 'archive cart');
        assert.match(invoke('--base', 'HEAD~1').stdout, /^APPROVE:/);
      }
      if (fixture.id === 'openspec-guard-clean-tree') {
        for (const args of [['--unknown'], ['--root', script], ['--base', 'bad-rev']]) {
          const result = invoke(...args);
          assert.strictEqual(result.status, 2);
          assert.strictEqual(result.stdout, '');
          assert.match(result.stderr, /^[^\n]+\n$/);
        }
        const offline = spawnSync(process.execPath, [script, '--root', cwd, '--base', 'HEAD'], {
          cwd, encoding: 'utf8', env: { ...process.env, PATH: cwd },
        });
        assert.match(offline.stdout, /ssot-edit[\s\S]*NOT_RUN[\s\S]*tasks-drift[\s\S]*NOT_RUN[\s\S]*Verdict: WARNING/);
        fs.rmSync(path.join(cwd, 'openspec'), { recursive: true });
        assert.strictEqual(invoke().stdout, 'APPROVE: openspec/ shape is valid. 0 change(s) checked.\n');
      }
      if (fixture.id === 'openspec-guard-slug') {
        fs.rmSync(path.join(cwd, 'openspec/changes/Bad_Name/tasks.md'));
        assert.match(invoke().stdout, /Verdict: WARNING/);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
}

run('skill-script-operability');
