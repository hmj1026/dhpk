'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { registerFixture, getFixtures } = require('./skill-directory-fixtures');
let registered = false;

function registerGuardFixtures() {
  for (const [id, severity, verdict] of [
    ['openspec-guard-ssot-edit', 'CRITICAL', 'BLOCK'],
    ['openspec-guard-delta-markers', 'CRITICAL', 'BLOCK'],
    ['openspec-guard-required-artifacts', 'HIGH', 'WARNING'],
    ['openspec-guard-tasks-drift', 'HIGH', 'WARNING'],
    ['openspec-guard-slug', 'MEDIUM', 'APPROVE'],
    ['openspec-guard-capability-refs', 'HIGH', 'WARNING'],
    ['openspec-guard-clean-tree', null, 'APPROVE'],
  ]) {
    const check = id.slice('openspec-guard-'.length);
    const status = verdict === 'BLOCK' ? 1 : 0;
    const output = severity ? `[${severity}] ${check}` : 'APPROVE: openspec/ shape is valid. 1 change(s) checked.';
    registerFixture({
      id, skill: 'openspec-artifact-guard', entry: 'scripts/check-openspec-artifacts.js',
      args: [], expected: { status, output },
      setup(root) {
        const git = (...args) => require('node:child_process').execFileSync('git', args, { cwd: root });
        git('init', '-q');
        const slug = check === 'slug' ? 'Bad_Name' : 'add-cart';
        const change = path.join(root, 'openspec/changes', slug);
        const specs = path.join(change, 'specs/cart');
        fs.mkdirSync(specs, { recursive: true });
        for (const archive of ['archive', '.archive']) fs.mkdirSync(path.join(root, 'openspec/changes', archive));
        fs.writeFileSync(path.join(specs, 'spec.md'), check === 'delta-markers' ? '' : '## ADDED Requirements\n');
        fs.writeFileSync(path.join(change, 'proposal.md'), check === 'capability-refs' ? 'capability: ../cart' : '- **cart**: new');
        if (check !== 'required-artifacts') fs.writeFileSync(path.join(change, 'tasks.md'), '- [ ] task');
        for (let i = 1; i <= (check === 'tasks-drift' ? 4 : 1); i++) {
          git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty',
            '--no-gpg-sign', '-qm', `step ${i}`, '-m', slug);
        }
        if (check === 'ssot-edit') {
          fs.mkdirSync(path.join(root, 'openspec/specs/cart'), { recursive: true });
          fs.writeFileSync(path.join(root, 'openspec/specs/cart/spec.md'), 'edit');
          git('add', '-f', 'openspec/specs');
        }
      },
      assert(result) {
        assert.strictEqual(result.status, status, result.stderr);
        if (!severity) return assert.strictEqual(result.stdout, output + '\n');
        assert.ok(result.stdout.includes(output), result.stdout);
        assert.ok(result.stdout.trim().endsWith(`Verdict: ${verdict}`), result.stdout);
        if (check === 'tasks-drift') {
          assert.match(result.stdout, /step 4[\s\S]*step 3[\s\S]*step 2/);
          assert.doesNotMatch(result.stdout, /step 1/);
        }
      },
    });
  }
}

function registerLocalToolFixtures() {
  if (registered) return getFixtures();
  registerGuardFixtures();
  for (const [family, selector] of [['laravel', '10'], ['phpunit', '11']]) {
    registerFixture({
      id: `${family}-local-version-guidance`, skill: family,
      entry: 'scripts/resolve-version.js', args: ['--version', selector, '--json'],
      expected: { status: 0, output: '"status":"resolved"' },
      assert(result, context) {
        assert.strictEqual(result.status, 0, result.stderr);
        const report = JSON.parse(result.stdout);
        assert.strictEqual(report.family, family);
        assert.strictEqual(report.selector, selector);
        assert.strictEqual(report.source, 'explicit');
        const expectedReference = `references/${selector}.md`;
        assert.strictEqual(report.reference, expectedReference);
        assert.deepStrictEqual(report.loadedReferences, [expectedReference]);
        assert.strictEqual(report.guidance, fs.readFileSync(path.join(context.skillDir, expectedReference), 'utf8'));
      },
    });
    registerFixture({
      id: `${family}-missing-version-blocked`, skill: family,
      entry: 'scripts/resolve-version.js', args: ['--json'],
      expected: { status: 2, output: '"status":"ask"' },
      assert(result) {
        assert.strictEqual(result.status, 2, result.stderr);
        const report = JSON.parse(result.stdout);
        assert.strictEqual(report.status, 'ask');
        assert.strictEqual(report.question, family === 'laravel'
          ? 'Which Laravel version applies? Choose 5.4, 6, 7, 8, 9, 10, 11, or mix; the family resolver could not map composer.json, composer.lock, or package.json.'
          : 'Which PHPUnit version applies? Provide 9, 10, or 11, or a resolvable phpunit/phpunit entry in composer.json or composer.lock.');
        assert.ok(!report.guidance, 'missing version must not silently load arbitrary guidance');
      },
    });
  }
  registerFixture({
    id: 'js-status-local-classification', skill: 'js-static-checks',
    entry: 'scripts/status.js', args: ['--path', 'js'],
    expected: { status: 0, output: 'total=3 strict=1 nocheck=1 unmarked=1' },
    assert(result) {
      assert.strictEqual(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.summary, 'total=3 strict=1 nocheck=1 unmarked=1');
      assert.deepStrictEqual(report.files, {
        strict: ['strict.js'],
        nocheck: ['transition.js'],
        unmarked: ['plain.js'],
      });
      for (const name of ['strict.js', 'transition.js', 'plain.js']) assert.ok(result.stdout.includes(name));
      assert.ok(!result.stdout.includes('nested.js'), 'status scans only immediate leaves');
    },
  });
  registerFixture({
    id: 'js-status-missing-directory', skill: 'js-static-checks',
    entry: 'scripts/status.js', args: ['--path', 'missing'],
    expected: { status: 0, output: '"status":"UNAVAILABLE"' },
    assert(result) {
      assert.strictEqual(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.status, 'UNAVAILABLE');
      assert.strictEqual(report.path, 'missing');
      assert.strictEqual(report.diagnostic, "scan path 'missing' does not exist");
    },
  });
  registerFixture({
    id: 'js-legacy-globals-sync', skill: 'js-static-checks',
    entry: 'scripts/legacy-globals.js', args: ['--help'],
    expected: { status: 0, output: 'usage: legacy-globals.js --eslint <file> --ambient <file>' },
    assert(result, context) {
      assert.strictEqual(result.status, 0, result.stderr);
      const eslintPath = path.join(context.projectDir, 'eslint.config.js');
      const ambientPath = path.join(context.projectDir, 'frontend-ambient.d.ts');
      fs.writeFileSync(eslintPath, [
        'const projectLegacyGlobals = {',
        '  Foo: "readonly", // retained',
        '  "B\\u0061r": "writable",',
        '  Dollar$: "readonly",',
        '  ...sharedLegacyGlobals,',
        '  /* omitted: Commented */',
        '};',
      ].join('\n'));
      fs.writeFileSync(ambientPath, [
        'declare var Bar: any;',
        'declare function Foo(): void;',
        'declare const Dollar$: any;',
      ].join('\n'));
      const matching = context.run('scripts/legacy-globals.js', [
        '--eslint', 'eslint.config.js', '--ambient', 'frontend-ambient.d.ts',
      ]);
      assert.strictEqual(matching.status, 0, matching.stderr);
      const passReport = JSON.parse(matching.stdout);
      assert.strictEqual(passReport.status, 'PASS');
      assert.deepStrictEqual(passReport.eslint_only, []);
      assert.deepStrictEqual(passReport.ambient_only, []);
      assert.deepStrictEqual(passReport.counts, {
        eslint: 3, ambient: 3, eslint_only: 0, ambient_only: 0,
      });

      fs.writeFileSync(eslintPath, 'const projectLegacyGlobals = { Foo: "readonly", NewESLint: "readonly" };');
      fs.writeFileSync(ambientPath, 'declare let Foo: any;\ndeclare class NewAmbient {}\n');
      const drift = context.run('scripts/legacy-globals.js', [
        '--eslint', 'eslint.config.js', '--ambient', 'frontend-ambient.d.ts',
      ]);
      assert.strictEqual(drift.status, 1, drift.stderr);
      const driftReport = JSON.parse(drift.stdout);
      assert.strictEqual(driftReport.status, 'DRIFT');
      assert.deepStrictEqual(driftReport.eslint_only, ['NewESLint']);
      assert.deepStrictEqual(driftReport.ambient_only, ['NewAmbient']);
    },
  });
  registerFixture({
    id: 'js-legacy-globals-unavailable', skill: 'js-static-checks',
    entry: 'scripts/legacy-globals.js', args: ['--ambient', 'frontend-ambient.d.ts'],
    expected: { status: 2, output: '"status":"UNAVAILABLE"' },
    assert(result) {
      assert.strictEqual(result.status, 2, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.status, 'UNAVAILABLE');
      assert.match(report.diagnostic, /--eslint/);
      assert.ok(!Object.prototype.hasOwnProperty.call(report, 'eslint_only'));
      assert.ok(!Object.prototype.hasOwnProperty.call(report, 'ambient_only'));
    },
  });
  registerFixture({
    id: 'ui-ux-verify-target-pass', skill: 'ui-ux-verify',
    entry: 'scripts/validate-target.js',
    args: [
      '--url', 'https://app.example.test/x', '--allow-host', 'app.example.test',
      '--slug', 'orders', '--slug', 'index',
    ],
    expected: { status: 0, output: '"status":"PASS"' },
    assert(result) {
      assert.strictEqual(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.status, 'PASS');
      assert.strictEqual(report.url, 'https://app.example.test/x');
      assert.deepStrictEqual(report.slugs, ['orders', 'index']);
      assert.strictEqual(report.host_policy, 'allow-list');
    },
  });
  registerFixture({
    id: 'ui-ux-verify-target-blocked', skill: 'ui-ux-verify',
    entry: 'scripts/validate-target.js',
    args: ['--url', 'https://app.example.test/x;id'],
    expected: { status: 1, output: '"status":"BLOCKED"' },
    assert(result) {
      assert.strictEqual(result.status, 1, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.status, 'BLOCKED');
      assert.strictEqual(report.reason, 'url_forbidden_character');
    },
  });
  registerFixture({
    id: 'library-author-matrix-snapshot-ok', skill: 'library-author',
    entry: 'scripts/matrix-snapshot.js', args: ['--root', '.'],
    expected: { status: 0, output: '"status":"OK"' },
    prepare(context) {
      const project = context.projectDir;
      fs.writeFileSync(path.join(project, 'composer.json'), JSON.stringify({
        require: { php: '^8.1 || ^8.2' }, 'require-dev': {},
      }));
      const workflowDir = path.join(project, '.github', 'workflows');
      fs.mkdirSync(workflowDir, { recursive: true });
      fs.writeFileSync(path.join(workflowDir, 'ci.yml'), 'jobs:\n  test:\n    strategy:\n      matrix:\n');
      fs.writeFileSync(path.join(project, 'phpunit.xml.dist'), '<phpunit><testsuite name="unit"/></phpunit>');
    },
    assert(result) {
      assert.strictEqual(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.status, 'OK');
      assert.strictEqual(report.composer.php.multi_version, true);
      assert.strictEqual(report.ci[0].has_matrix, true);
      assert.deepStrictEqual(report.phpunit[0].testsuites, ['unit']);
      assert.strictEqual(report.applicable, true);
    },
  });
  registerFixture({
    id: 'library-author-matrix-snapshot-unavailable', skill: 'library-author',
    entry: 'scripts/matrix-snapshot.js', args: ['--root', '.'],
    expected: { status: 2, output: '"status":"UNAVAILABLE"' },
    assert(result) {
      assert.strictEqual(result.status, 2, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.status, 'UNAVAILABLE');
      assert.match(report.diagnostic, /composer\.json/);
      assert.ok(!Object.hasOwn(report, 'applicable'));
    },
  });
  registered = true;
  return getFixtures();
}

module.exports = { registerLocalToolFixtures };
