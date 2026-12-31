'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { withIsolatedSkill } = require('./_lib/skill-directory-isolation');
const { registerLocalToolFixtures } = require('./_lib/skill-local-tool-fixtures');
const { runFixture } = require('./_lib/skill-directory-fixtures');
const { resolveConfig, resolveRole } = require('../scripts/cli-dispatch/dispatch-runtime/cli-role-resolver');
const { buildContext } = require('../scripts/cli-dispatch/dispatch-runtime/build-cli-dispatch-context');
const pluginManifest = require('../.claude-plugin/plugin.json');
const { snapshotProject } = require('../skills/library-author/scripts/matrix-snapshot');
const {
  buildReferenceRegistry,
  resolveReference,
  extractNaturalLanguageReferences,
} = require('../scripts/lib/reference-registry');
const { parseInvocationContext, createRouteResult } = require('../skills/flow-guide/scripts/route-result');

// --- library doc family contract ---

// Independent predecessor I/O oracles. These instruction-package checks do not
// claim model execution, consumer installation, or Host runtime evidence.
const fixtures = [
  ['library-author', 'author', 'provider and facade design', /register\(\)/, /authoring decision/i],
  ['library-author', 'testbench', 'Laravel multi-major test matrix', /prefer-lowest/, /TestCase/],
  ['library-author', 'composer', 'Composer public API semver review', /composer validate --strict/, /semver verdict/],
  ['library-author', 'polyfill-audit', 'Monolog version guard branch audit', /branch-specific/, /Matrix gap/i],
  ['library-author', 'suite-map', 'src\/Core\/Storage.php edited', /composer test:core/, /Cross-layer/],
  ['library-author', 'cell-onboard', 'PHP 8.3 Laravel 12 cell', /composer NEEDS/, /onboarding report/],
  ['doc-maintain', 'update', 'refresh stale configuration docs', /documentation only/, /Need Human/],
  ['doc-maintain', 'codemap', 'refresh architecture maps', /30%/, /codemap-diff.txt/],
  ['doc-maintain', 'refactor', 'simplify docs\/guide.md', /one bounded|only the Markdown file/, /Preserved Facts/],
];

for (const [family, mode, input, procedure, output] of fixtures) {
  test(`${family} ${mode}: isolated ${input} preserves its own I/O`, () => {
    const child = { author: 'authoring-patterns.md', testbench: 'testbench-recipes.md', composer: 'package-contracts.md' }[mode];
    const files = ['SKILL.md', `references/${mode}.md`, ...(child ? [`references/${child}`] : [])];
    withIsolatedSkill({ source: path.join(__dirname, '..', 'skills', family), files }, ({ skillDir }) => {
      const entry = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
      const selected = fs.readFileSync(path.join(skillDir, 'references', `${mode}.md`), 'utf8');
      assert.ok(entry.includes(`references/${mode}.md`));
      assert.match(selected, procedure);
      assert.match(selected, output);
      assert.ok(!fs.existsSync(path.join(skillDir, 'scripts')));
      assert.strictEqual(fs.readdirSync(path.join(skillDir, 'references')).length, child ? 2 : 1);
      if (child) {
        assert.ok(selected.includes(child));
        assert.ok(fs.readFileSync(path.join(skillDir, 'references', child), 'utf8').length > 0);
      }
    });
    if (child) {
      assert.throws(() => withIsolatedSkill({ source: path.join(__dirname, '..', 'skills', family),
        files: [...files, 'references/missing-required-child.md'] }, () => {}), /ENOENT/);
      withIsolatedSkill({ source: path.join(__dirname, '..', 'skills', family) }, ({ skillDir }) => {
        fs.unlinkSync(path.join(skillDir, 'references', child));
        assert.throws(() => fs.readFileSync(path.join(skillDir, 'references', child)), /ENOENT/);
      });
    }
  });
}

test('family entrypoints select one procedure and retain distinct output contracts', () => {
  for (const family of ['library-author', 'doc-maintain']) {
    const entry = fs.readFileSync(path.join(__dirname, '..', 'skills', family, 'SKILL.md'), 'utf8');
    assert.match(entry, /only the selected mode/);
    for (const [, mode] of fixtures.filter(([owner]) => owner === family)) {
      assert.ok(entry.includes(`| ${mode} |`));
    }
  }
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'modules', 'library-author', 'agents', 'polyfill-reviewer.md')));
});

test('documentation modes are skill modes and no command forwarders remain', () => {
  assert.strictEqual(fs.existsSync(path.join(__dirname, '..', 'commands')), false);
  const dispositions = require('../manifests/command-skill-dispositions.json').commands;
  for (const id of ['update-docs', 'update-codemaps', 'doc-refactor']) {
    assert.ok(!dispositions.some((entry) => entry.id === id), id);
  }
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'doc-maintain', 'SKILL.md'), 'utf8');
  for (const mode of ['update', 'codemap', 'refactor']) assert.ok(skill.includes(`| ${mode} |`), mode);
});

const replacements = [
  ['laravel-package-author', 'dhpk-laravel-package-author', 'library-author', 'author'],
  ['laravel-testbench-matrix', 'dhpk-laravel-testbench-matrix', 'library-author', 'testbench'],
  ['composer-package-hygiene', 'dhpk-composer-package-hygiene', 'library-author', 'composer'],
  ['polyfill-version-matrix-audit', 'dhpk-polyfill-version-matrix-audit', 'library-author', 'polyfill-audit'],
  ['library-dual-testsuite-map', 'dhpk-library-dual-testsuite-map', 'library-author', 'suite-map'],
  ['matrix-cell-onboard', 'matrix-cell-onboard', 'library-author', 'cell-onboard'],
  ['update-docs', 'update-docs', 'doc-maintain', 'update'],
  ['update-codemaps', 'update-codemaps', 'doc-maintain', 'codemap'],
  ['doc-refactor', 'doc-refactor', 'doc-maintain', 'refactor'],
];

test('exact nine predecessors retire with independent migration guidance at the helper boundary', () => {
  const inventory = require('../manifests/distribution-inventory.json');
  const wave = inventory.retired_skills.filter((row) => row.reasonCode === 'library-doc-family-consolidation');
  assert.deepStrictEqual(wave.map((row) => row.id).sort(), replacements.map(([id]) => id).sort());
  for (const [id, name, family, mode] of replacements) {
    assert.ok(!inventory.skills.some((row) => row.id === id));
    assert.ok(!fs.existsSync(path.join(__dirname, '..', 'skills', name, 'SKILL.md')));
    for (const identifier of new Set([id, name])) {
      const result = spawnSync('bash', [path.join(__dirname, '..', 'scripts', 'run-skill.sh'), identifier, 'missing.js'], { encoding: 'utf8' });
      assert.notStrictEqual(result.status, 0);
      for (const fragment of [family, mode, '0.66.2', '0.66.1']) assert.ok(result.stderr.includes(fragment), result.stderr);
    }
  }
});

test('previously renamed matrix identity retains retirement guidance without an executable alias', () => {
  const inventory = require('../manifests/distribution-inventory.json');
  const api = require('../scripts/lib/distribution-inventory');
  const row = inventory.renamed_skill_names.find((entry) => entry.id === 'matrix-cell-onboard');
  assert.ok(row, 'historical rename evidence must remain');
  const resolution = api.resolveSkillIdentity({ inventory, identifier: row.oldName });
  assert.strictEqual(resolution.state, 'retired');
  assert.strictEqual(resolution.replacements[0].id, 'library-author');
});

test('keep-separate skills retain independent inventory identities and physical entrypoints', () => {
  const inventory = require('../manifests/distribution-inventory.json');
  for (const id of ['proposal-analyze', 'project-brief', 'issue-analyze', 'repo-intake', 'project-audit', 'repo-verify', 'precommit', 'ui-ux-verify', 'feature-verify', 'tdd', 'legacy-code-characterization', 'opsx-apply-resume', 'openspec-artifact-guard', 'vue-2-notes', 'pr-summary', 'merge-prep']) {
    const row = inventory.skills.find((entry) => entry.id === id);
    assert.ok(row, id);
    assert.ok(fs.existsSync(path.join(__dirname, '..', row.path, 'SKILL.md')), id);
  }
  assert.ok(!require('../manifests/install-profiles.json').profiles.common.skillIds.includes('library-author'));
});

test('active canonical library and documentation delegates have no retired skill pointer', () => {
  const roots = ['skills', 'agents', 'modules/library-author', 'rules'];
  const forbidden = replacements.flatMap(([, name]) => [`skills/${name}/SKILL.md`, `$${name}\``]);
  const libraryNames = replacements.slice(0, 5).map(([, name]) => name);
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const content = fs.readFileSync(file, 'utf8');
        for (const token of [...forbidden, ...libraryNames]) assert.ok(!content.includes(token), `${file}: stale ${token}`);
      }
    }
  }
  for (const root of roots) visit(path.join(__dirname, '..', root));
});

// --- library doc forwarder retirement ---

const ROOT = path.join(__dirname, '..');
const RETIRED_ROLES = Object.freeze([
  { name: 'agy-fast-worker', mode: 'workspace-write', provider: 'agy', successor: 'agy-worker' },
  { name: 'codex-fast-worker', mode: 'workspace-write', provider: 'codex', successor: 'codex-worker' },
  { name: 'codex-deep-reasoner', mode: 'read-only', provider: 'codex', successor: 'codex-reasoner' },
]);

function dispatchInput({ requested_role, mode, execution_provider }) {
  return {
    dispatching_agent: 'claude',
    execution_provider,
    requested_role,
    mode,
    config: {
      worker_target: execution_provider === 'agy' ? 'agy/canonical-agy-model' : 'codex-cli/canonical-codex-model',
      codex_worker_timeout_secs: 90,
      reasoner_target: 'codex-cli/canonical-reasoner-model:high',
      codex_reasoner_timeout_secs: 90,
      agy_worker_timeout_secs: 90,
    },
    workdir: '/trusted/workspace',
    prompt_file: '/trusted/workspace/prompt.txt',
    artifact_root: '/trusted/workspace/.dhpk/cli-receipts',
    receipt_path: '/trusted/workspace/.dhpk/cli-receipts/receipt.json',
    context_path: '/trusted/workspace/.dhpk/cli-receipts/context.json',
    assigned_files: ['src/worker.js'],
    report_only: true,
    task_id: 'retired-role-task',
    attempt_id: 'attempt-1',
    runtime_path: '/trusted/bin:/usr/bin',
    prompt_evidence: {
      path: '/trusted/workspace/prompt.txt',
      dev: 1,
      ino: 2,
      sha256: 'a'.repeat(64),
    },
  };
}

function frontmatter(file) {
  const contents = fs.readFileSync(file, 'utf8');
  const match = contents.match(/^---\n([\s\S]*?)\n---/);
  assert.ok(match, `${path.relative(ROOT, file)} must have frontmatter`);
  return match[1];
}

function registeredAgentPaths() {
  return pluginManifest.agents.map((file) => file.replace(/^\.\//, ''));
}

function cloneGeneratorFixture(prefix) {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  fs.cpSync(path.join(ROOT, 'agents'), path.join(fixtureRoot, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, 'codex'), { recursive: true });
  for (const file of ['agent-projection-manifest.json', 'agent-role-map.json']) {
    fs.copyFileSync(path.join(ROOT, 'codex', file), path.join(fixtureRoot, 'codex', file));
  }
  fs.cpSync(path.join(ROOT, 'codex', 'agent-sources'), path.join(fixtureRoot, 'codex', 'agent-sources'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(fixtureRoot, 'scripts'), { recursive: true });
  return fixtureRoot;
}

test('unknown execution roles remain distinguishable from retired names', () => {
  const result = resolveRole({ requestedRole: 'invented-role', mode: 'read-only' });

  assert.strictEqual(result.status, 'BLOCKED');
  assert.match(result.reason, /unknown role/i);
  assert.doesNotMatch(result.reason, /retired|codex-worker|codex-reasoner|agy-worker/);
});

for (const role of RETIRED_ROLES) {
  test(`${role.name} cannot publish dispatch context`, () => {
    const writes = [];
    const result = buildContext(dispatchInput({
      requested_role: role.name,
      mode: role.mode,
      execution_provider: role.provider,
    }), {
      writeFile: (filePath, payload, options) => writes.push({ filePath, payload, options }),
    });

    assert.strictEqual(result.status, 'BLOCKED', `${role.name} must not dispatch`);
    assert.match(result.reason, new RegExp(role.successor));
    assert.match(result.reason, /0\.66\.1/);
    assert.deepStrictEqual(writes, [], `${role.name} must not publish context`);
  });
}

test('canonical worker agents preload tdd-workflow', () => {
  const agentPaths = registeredAgentPaths();
  const tddPreloads = agentPaths
    .filter((relativePath) => /skills:\s*\[[^\]]*["']tdd-workflow["']/m.test(
      frontmatter(path.join(ROOT, relativePath)),
    ))
    .map((relativePath) => path.basename(relativePath, '.md'));

  for (const role of ['tdd-guide', 'fast-worker', 'cli-worker', 'codex-worker', 'agy-worker']) {
    assert.ok(tddPreloads.includes(role), `${role} must preload tdd-workflow`);
  }
});

for (const role of RETIRED_ROLES) {
  test(`${role.name} is absent from active agent registration and TDD preloads`, () => {
    const agentPaths = registeredAgentPaths();
    const tddPreloads = agentPaths
      .filter((relativePath) => /skills:\s*\[[^\]]*["']tdd-workflow["']/m.test(
        frontmatter(path.join(ROOT, relativePath)),
      ))
      .map((relativePath) => path.basename(relativePath, '.md'));

    assert.ok(!agentPaths.includes(`agents/${role.name}.md`), `${role.name} must leave active agent registration`);
    assert.ok(!tddPreloads.includes(role.name), `${role.name} must leave the TDD preload set`);
  });
}

for (const role of RETIRED_ROLES) {
  test(`${role.name} source file is no longer a prompt-composition surface`, () => {
    const file = path.join(ROOT, 'agents', `${role.name}.md`);
    assert.strictEqual(fs.existsSync(file), false, `${path.relative(ROOT, file)} must be retired`);
  });
}

test('canonical prompt-composition surfaces load Shared with the provider section', () => {
  const codexSurfaces = ['agents/cli-reasoner.md', 'agents/cli-reviewer.md'];
  for (const relativePath of codexSurfaces) {
    const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
    assert.match(source, /cli-prompt-composition\.md/);
    assert.match(source, /Shared\s*\+\s*GPT-5\.x/);
    assert.doesNotMatch(source, /Shared\s*\+\s*Gemini/);
  }

  // cli-worker takes the section from the vendor of the model, not from the CLI.
  const worker = fs.readFileSync(path.join(ROOT, 'agents/cli-worker.md'), 'utf8');
  assert.match(worker, /cli-prompt-composition\.md/);
  assert.match(worker, /OpenAI[^.]*Shared\s*\+\s*GPT-5\.x/);
  assert.match(worker, /Google[^.]*Shared\s*\+\s*Gemini/);
  assert.match(worker, /another vendor[^.]*Shared section only/);

  const forwarders = ['agents/codex-worker.md', 'agents/agy-worker.md', 'agents/codex-reasoner.md', 'agents/codex-reviewer.md'];
  for (const relativePath of forwarders) {
    const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
    assert.doesNotMatch(source, /Shared\s*\+/, `${relativePath} takes the prompt section from its cli-* file`);
  }
});

test('retired deep-reasoner model and effort keys are absent from plugin configuration', () => {
  const keys = Object.keys(pluginManifest.userConfig);

  assert.ok(keys.includes('reasoner_target'));
  assert.ok(!keys.includes('codex_reasoner_model'));
  assert.ok(!keys.includes('codex_reasoner_effort'));
  assert.ok(!keys.includes('codex_deep_reasoner_model'));
  assert.ok(!keys.includes('codex_deep_reasoner_effort'));
});

test('retired deep-reasoner config keys cannot silently select dispatch values', () => {
  const resolved = resolveConfig({
    effectiveRole: 'codex-reasoner',
    config: {
      codex_deep_reasoner_model: 'retired-model',
      codex_deep_reasoner_effort: 'low',
    },
  });

  const blocked = resolved.status === 'BLOCKED';
  const retiredValuesIgnored = resolved.model?.source !== 'codex_deep_reasoner_model'
    && resolved.effort?.source !== 'codex_deep_reasoner_effort';
  assert.ok(blocked || retiredValuesIgnored, 'retired config keys must be blocked or ignored');
});

test('Codex role generator rejects retired forwarder references before publishing files', () => {
  const fixtureRoot = cloneGeneratorFixture('codex-forwarder-retirement');
  try {
    const sourceFile = path.join(fixtureRoot, 'agents', 'architect.md');
    fs.appendFileSync(sourceFile, [
      '',
      'Forward implementation through `codex-fast-worker`.',
      'Forward read-only reasoning through `codex-deep-reasoner`.',
      'Forward AGY implementation through `agy-fast-worker`.',
      '',
    ].join('\n'));

    const outDir = path.join(fixtureRoot, 'out');
    const result = spawnSync('node', [
      path.join(fixtureRoot, 'scripts', 'gen-codex-agents.js'),
      outDir,
    ], { cwd: fixtureRoot, encoding: 'utf8', timeout: 15000 });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;

    assert.notStrictEqual(result.status, 0, output);
    for (const role of RETIRED_ROLES) {
      assert.match(output, new RegExp(role.name));
      assert.match(output, new RegExp(role.successor));
    }
    assert.match(output, /0\.66\.1/);
    assert.strictEqual(fs.existsSync(path.join(outDir, 'architect.toml')), false);
    for (const role of RETIRED_ROLES) {
      assert.strictEqual(fs.existsSync(path.join(outDir, `${role.name}.toml`)), false);
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('removed configuration keys are BLOCKED when a context is built and the canonical config alone is READY', () => {
  const input = dispatchInput({ requested_role: 'codex-reasoner', mode: 'read-only', execution_provider: 'codex' });
  const clean = buildContext(input, { writeFile: () => {} });
  assert.strictEqual(clean.status, 'READY');
  assert.strictEqual(clean.context.requested_model, 'canonical-reasoner-model');
  assert.strictEqual(clean.context.requested_effort, 'high');

  const writes = [];
  const result = buildContext({ ...input, config: {
    ...input.config, codex_deep_reasoner_model: 'old-model', codex_deep_reasoner_effort: 'low',
  } }, { writeFile: (...args) => writes.push(args) });
  assert.strictEqual(result.status, 'BLOCKED');
  assert.match(result.reason, /codex_deep_reasoner_model/);
  assert.match(result.reason, /codex_deep_reasoner_effort/);
  assert.match(result.reason, /reasoner_target/);
  assert.strictEqual(writes.length, 0);
});

test('AGY package agent selection contains canonical successors without retired forwarders', () => {
  const inventory = require('../manifests/distribution-inventory.json');
  const agents = inventory.agy_plugin.agents;

  for (const role of RETIRED_ROLES) {
    assert.ok(!agents.includes(`${role.name}.md`), `${role.name} must leave AGY package selection`);
    assert.strictEqual(agents.filter((agent) => agent === `${role.successor}.md`).length, 1,
      `${role.successor} must appear exactly once in AGY package selection`);
    assert.ok(fs.existsSync(path.join(ROOT, 'agents', `${role.successor}.md`)),
      `${role.successor} must resolve to a canonical source agent`);
  }
});

// --- library author matrix snapshot ---

const SCRIPT = path.join(__dirname, '..', 'skills', 'library-author', 'scripts', 'matrix-snapshot.js');

function withProject(runProject) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk matrix snapshot '));
  try {
    runProject(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function write(root, relative, contents) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

test('snapshot reports composer constraints, workflow matrix keys, and PHPUnit suites', () => withProject((root) => {
  write(root, 'composer.json', JSON.stringify({
    require: { php: '^8.1 || ^8.2', 'vendor/runtime': '^3.0' },
    'require-dev': { 'vendor/test': '^1.0 || ^2.0' },
  }));
  write(root, '.github/workflows/matrix.yml', 'jobs:\n  test:\n    strategy:\n      matrix:\n        php: [8.1, 8.2]\n');
  write(root, '.github/workflows/single.yaml', 'jobs:\n  lint:\n    runs-on: ubuntu-latest\n');
  write(root, '.gitlab-ci.yml', 'test:\n  image: node:24\n');
  write(root, 'phpunit.xml', '<phpunit><testsuites><testsuite name="unit"/></testsuites></phpunit>');
  write(root, 'phpunit.xml.dist', '<phpunit><testsuites><testsuite name="integration"/></testsuites></phpunit>');

  const result = snapshotProject(root);
  assert.strictEqual(result.status, 'OK');
  assert.deepStrictEqual(result.composer, {
    php: { constraint: '^8.1 || ^8.2', multi_version: true },
    require: {
      php: { constraint: '^8.1 || ^8.2', multi_version: true },
      'vendor/runtime': { constraint: '^3.0', multi_version: false },
    },
    'require-dev': {
      'vendor/test': { constraint: '^1.0 || ^2.0', multi_version: true },
    },
  });
  assert.deepStrictEqual(result.ci, [
    { file: '.github/workflows/matrix.yml', has_matrix: true },
    { file: '.github/workflows/single.yaml', has_matrix: false },
    { file: '.gitlab-ci.yml', has_matrix: false },
  ]);
  assert.deepStrictEqual(result.phpunit, [
    { file: 'phpunit.xml', testsuites: ['unit'] },
    { file: 'phpunit.xml.dist', testsuites: ['integration'] },
  ]);
  assert.strictEqual(result.applicable, true);
  assert.deepStrictEqual(result.skipped, []);
}));

test('single-version projects stay applicable false when optional files are absent', () => withProject((root) => {
  write(root, 'composer.json', JSON.stringify({
    require: { php: '^8.2', 'vendor/runtime': '^3.0' },
    'require-dev': {},
  }));
  const result = snapshotProject(root);
  assert.strictEqual(result.status, 'OK');
  assert.deepStrictEqual(result.ci, []);
  assert.deepStrictEqual(result.phpunit, []);
  assert.deepStrictEqual(result.skipped, []);
  assert.strictEqual(result.applicable, false);
}));

test('invalid or absent composer input is unavailable and never reports applicability', () => withProject((root) => {
  const missing = snapshotProject(root);
  assert.strictEqual(missing.status, 'UNAVAILABLE');
  assert.match(missing.diagnostic, /composer\.json/);
  assert.ok(!Object.hasOwn(missing, 'applicable'));

  write(root, 'composer.json', '{invalid json');
  const invalidJson = snapshotProject(root);
  assert.strictEqual(invalidJson.status, 'UNAVAILABLE');
  assert.match(invalidJson.diagnostic, /composer\.json/);
  assert.match(invalidJson.diagnostic, /JSON|position|property/i);
  assert.ok(!Object.hasOwn(invalidJson, 'applicable'));

  write(root, 'composer.json', JSON.stringify({ require: [] }));
  const invalidRequire = snapshotProject(root);
  assert.strictEqual(invalidRequire.status, 'UNAVAILABLE');
  assert.match(invalidRequire.diagnostic, /require/);
  assert.ok(!Object.hasOwn(invalidRequire, 'applicable'));
}));

test('CLI prints unavailable JSON and exits 2 for a missing composer manifest', () => withProject((root) => {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.strictEqual(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.status, 'UNAVAILABLE');
  assert.match(report.diagnostic, /composer\.json/);
  assert.ok(!Object.hasOwn(report, 'applicable'));

  write(root, 'composer.json', '{invalid json');
  const invalid = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.strictEqual(invalid.status, 2, invalid.stderr);
  const invalidReport = JSON.parse(invalid.stdout);
  assert.strictEqual(invalidReport.status, 'UNAVAILABLE');
  assert.match(invalidReport.diagnostic, /invalid JSON/);
  assert.ok(!Object.hasOwn(invalidReport, 'applicable'));
}));

test('symlinked composer input is unavailable and unreadable optional files are skipped', () => withProject((root) => {
  const outside = path.join(root, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify({ require: {} }));
  fs.symlinkSync(outside, path.join(root, 'composer.json'));
  const linkedComposer = snapshotProject(root);
  assert.strictEqual(linkedComposer.status, 'UNAVAILABLE');
  assert.match(linkedComposer.diagnostic, /symlink/i);
  assert.ok(!Object.hasOwn(linkedComposer, 'applicable'));

  fs.unlinkSync(path.join(root, 'composer.json'));
  write(root, 'composer.json', JSON.stringify({ require: { php: '^8.2' }, 'require-dev': {} }));
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  fs.symlinkSync(outside, path.join(root, '.github', 'workflows', 'linked.yml'));
  fs.symlinkSync(outside, path.join(root, 'phpunit.xml'));
  const result = snapshotProject(root);
  assert.strictEqual(result.status, 'OK');
  assert.deepStrictEqual(result.ci, []);
  assert.deepStrictEqual(result.phpunit, []);
  assert.strictEqual(result.skipped.length, 2);
  assert.ok(result.skipped.every((item) => /symlink/i.test(item.reason)));
  assert.strictEqual(result.applicable, false);
}));

test('local tool fixtures run each public script case once', () => {
  const fixtures = registerLocalToolFixtures();
  for (const id of ['library-author-matrix-snapshot-ok', 'library-author-matrix-snapshot-unavailable']) {
    assert.ok(fixtures[id], `${id} must be registered`);
    assert.strictEqual(fixtures[id].skill, 'library-author');
    assert.strictEqual(fixtures[id].entry, 'scripts/matrix-snapshot.js');
    assert.ok(Number.isInteger(fixtures[id].expected.status));
    assert.strictEqual(typeof fixtures[id].assert, 'function');
  }
  assert.strictEqual(fixtures['library-author-matrix-snapshot-ok'].expected.status, 0);
  assert.strictEqual(fixtures['library-author-matrix-snapshot-unavailable'].expected.status, 2);

  for (const id of ['library-author-matrix-snapshot-ok', 'library-author-matrix-snapshot-unavailable']) {
    withProject((projectDir) => {
      let runs = 0;
      const context = {
        projectDir,
        run(entry, args) {
          runs += 1;
          assert.strictEqual(entry, 'scripts/matrix-snapshot.js');
          return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: projectDir, encoding: 'utf8' });
        },
      };
      runFixture(id, context);
      assert.strictEqual(runs, 1, `${id} should run the public script once`);
    });
  }
});

// --- reference route policy ---

// Regression contracts for the opsx handoff/reference and deterministic route
// boundary. These fixtures deliberately exercise legacy names, natural-language
// handoffs, optional providers, and immutable invocation context.

test('canonical resume references resolve while retired helpers stay absent', () => {
  const registry = buildReferenceRegistry(ROOT);
  assert.strictEqual(resolveReference(registry, 'opsx-apply-resume').canonical, 'opsx-apply-resume');
  for (const name of ['dhpk-opsx-load-context', 'opsx-load-context', 'opsx-post-obs']) {
    assert.strictEqual(resolveReference(registry, name), null, `${name} must remain retired`);
  }
  assert.strictEqual(resolveReference(registry, 'compact-save'), null);
});

test('natural-language handoff extraction records line and optional capability state', () => {
  const registry = buildReferenceRegistry(ROOT);
  const refs = extractNaturalLanguageReferences(
    'Invoke the `opsx-apply-resume` skill.\n' +
    'Use `opsx-apply-resume` when the optional provider is installed.\n' +
    'Run `compact-save` only when the optional capability is available.\n'
  );
  assert.deepStrictEqual(refs.map((ref) => ref.name), [
    'opsx-apply-resume',
    'opsx-apply-resume',
    'compact-save',
  ]);
  assert.strictEqual(resolveReference(registry, refs[1].name).canonical, 'opsx-apply-resume');
  assert.strictEqual(refs[2].optional, true);
  assert.strictEqual(refs[0].line, 1);
});

test('unresolved natural-language handoff is a validation finding unless optional', () => {
  const { scanText } = require('../scripts/ci/validate-references');
  const missing = scanText('fixture.md', 'Invoke `missing-opsx-skill` now.');
  assert.ok(missing.some((finding) => finding.check === 6), JSON.stringify(missing));
  const optional = scanText('fixture.md', 'Use `missing-opsx-skill` only when the optional capability is available.');
  assert.ok(!optional.some((finding) => finding.check === 6), JSON.stringify(optional));
});

test('route parser emits one immutable v3 invocation context', () => {
  const context = parseInvocationContext([
    '--route-only', '--codex', '--architect', '--plan=sol:medium', '--worker=auto', '--reasoner=codex:terra:high',
    '--openspec', 'implement', 'the', 'feature',
  ]);
  assert.strictEqual(context.schema, 'dhpk.route-result.v3');
  assert.strictEqual(context.action, 'route');
  assert.deepStrictEqual(context.options, { go: false });
  assert.strictEqual(context.cleanedQuery, 'implement the feature');
  assert.strictEqual(context.target && context.target.id, 'flow-guide');
  assert.strictEqual(context.disposition, 'blocked');
  assert.ok(context.diagnostics.some((d) => /retired|unsupported/i.test(d)));
  assert.ok(context.diagnostics.some((d) => /codex/i.test(d)));
  assert.ok(Object.isFrozen(context));
  assert.ok(Object.isFrozen(context.options));
  assert.throws(() => { context.options.go = true; }, TypeError);
});

test('route result carries context and has a stable terminal shape', () => {
  const result = createRouteResult({
    host: 'claude',
    argv: ['--worker=claude', 'run it'],
  });
  assert.deepStrictEqual(Object.keys(result), [
    'schema', 'action', 'host', 'cleanedQuery', 'options', 'target',
    'availability', 'diagnostics', 'disposition', 'requiredEvidence', 'nextAction',
  ]);
  assert.strictEqual(result.schema, 'dhpk.route-result.v3');
  assert.strictEqual(result.action, 'route');
  assert.deepStrictEqual(result.options, { go: false });
  assert.ok(Object.isFrozen(result));
});

test('v3 skill-local parser keeps only the bounded --go option', () => {
  const skillParser = path.join(ROOT, 'skills', 'flow-guide', 'scripts', 'route-result.js');
  const skillMod = require(skillParser);
  const parsed = skillMod.parseInvocationContext(['--execute-explicit', '--codex', 'task']);
  assert.deepStrictEqual(parsed.options, { go: false });
  assert.strictEqual(parsed.schema, 'dhpk.route-result.v3');
  assert.strictEqual(parsed.cleanedQuery, 'task');
  assert.strictEqual(parsed.target, null);
  assert.strictEqual(parsed.disposition, 'blocked');
  assert.ok(parsed.diagnostics.some((d) => /retired|unsupported/i.test(d)));
});

run('library-docs');
