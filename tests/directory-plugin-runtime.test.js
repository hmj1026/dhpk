'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { selectRuntimeFiles, BUILD_ONLY_FILES } = require('../scripts/lib/directory-plugin-runtime');
const { checkDirectoryPlugin } = require('../scripts/lib/publication-conformance');

const REPO = path.resolve(__dirname, '..');

const entry = (text) => ({ content: Buffer.from(text), mode: 0o644 });
const tree = (paths) => new Map(paths.map((file) => [file, entry(file)]));
const selected = (paths) => [...selectRuntimeFiles(tree(paths)).keys()].sort();

test('both Claude packages retain the three compatibility libraries without static callers', () => {
  const libs = ['flow-handoff-contract', 'partial-writer-handoff', 'runner-utils']
    .map((name) => `scripts/lib/${name}.js`);
  assert.deepStrictEqual(selected(libs), libs);
});

test('comments and strings do not create runtime dependencies', () => {
  const files = tree(['scripts/lib/x.js', 'scripts/lib/y.js', 'scripts/lib/z.js']);
  files.set('scripts/hooks/a.js', entry(`// require('../lib/x')
    /* require('../lib/y') */
    "require('../lib/z')"`));
  assert.deepStrictEqual([...selectRuntimeFiles(files).keys()], ['scripts/hooks/a.js']);
});

test('shell roots include direct and joined paths and their dependencies', () => {
  const files = tree(['scripts/lib/x.js', 'scripts/lib/y.js', 'scripts/lib/joined.js', 'scripts/lib/dep.js']);
  files.set('scripts/lib/direct.js', entry("require('./dep')"));
  files.set('scripts/hooks/a.sh', entry(`
    # node scripts/lib/y.js
    node skills/a/scripts/lib/x.js
    node scripts/lib/missing.js
    node "$root/scripts/lib/direct.js"
    require(path.join(root, 'scripts', 'lib', 'joined.js'))`));
  assert.deepStrictEqual([...selectRuntimeFiles(files).keys()].sort(), [
    'scripts/hooks/a.sh', 'scripts/lib/dep.js', 'scripts/lib/direct.js', 'scripts/lib/joined.js',
  ]);
});

test('only the flow runtime loader may use non-literal requires', () => {
  const files = new Map([['skills/flow-guide/scripts/_lib/runtime-loader.js', entry('require(target)')]]);
  assert.strictEqual(selectRuntimeFiles(files).size, 1);
  files.set('scripts/hooks/a.js', entry('require(target)'));
  assert.throws(() => selectRuntimeFiles(files), /scripts\/hooks\/a.js.*not a string literal/);
  files.set('scripts/hooks/a.js', entry("require('../lib/missing')"));
  assert.throws(() => selectRuntimeFiles(files), /scripts\/hooks\/a.js.*missing/);
});

test('runtime directories and hook scripts are kept, while unreferenced scripts/lib modules are dropped', () => {
  const kept = ['skills/a/SKILL.md', 'agents/a.md', 'hooks/hooks.json', 'scripts/hooks/a.sh', 'manifests/m.json'];
  assert.deepStrictEqual(selected([...kept, 'scripts/lib/unreferenced-ci-tool.js']), [...kept].sort());
});

test('docs, CI, release, and maintainer files are dropped', () => {
  const dropped = ['docs/a.md', 'docs/adr/0001.md', 'scripts/ci/gen.js', 'scripts/release/prepare.js', 'scripts/maintainer/x.js', 'scripts/validate/v.js'];
  assert.deepStrictEqual(selected(['skills/a/SKILL.md', ...dropped]), ['skills/a/SKILL.md']);
});

test('the shared CI library that runtime scripts require is kept', () => {
  assert.deepStrictEqual(selected(['scripts/ci/_lib/frontmatter.js', 'scripts/ci/gen.js']), ['scripts/ci/_lib/frontmatter.js']);
});

test('per-skill build metadata, OpenAI listing metadata, and eval fixtures are dropped', () => {
  const dropped = [
    'skills/a/distribution.yaml', 'skills/a/references/b/distribution.yaml', 'skills/a/agents/openai.yaml',
    'skills/a/evals/evals.json', 'skills/a/references/b/evals/x/fixture.sh', 'skills/a/scripts/check-golden.sh',
  ];
  assert.deepStrictEqual(selected(['skills/a/SKILL.md', 'skills/a/scripts/run.sh', ...dropped]), ['skills/a/SKILL.md', 'skills/a/scripts/run.sh']);
});

test('build-only libraries and manifests are dropped while required runtime ones are kept', () => {
  const files = new Map([
    ['scripts/hooks/entry.js', entry("require('../lib/dispatch-config')")],
    ['scripts/lib/dispatch-config.js', entry('module.exports = {}')],
    ['scripts/lib/new-ci-only-module.js', entry('module.exports = {}')],
    ['scripts/lib/publication-conformance.js', entry('module.exports = {}')],
    ['manifests/skill-resources.json', entry('{}')],
    ['manifests/host-profiles.json', entry('{}')],
    ['scripts/dhpk-install.js', entry('')],
    ['scripts/hooks/install-codex-skills.sh', entry('')],
  ]);
  assert.deepStrictEqual(
    [...selectRuntimeFiles(files).keys()].sort(),
    ['manifests/host-profiles.json', 'scripts/hooks/entry.js', 'scripts/hooks/install-codex-skills.sh', 'scripts/lib/dispatch-config.js'],
  );
});

test('a Full Plugin runtime entry keeps its transitive local dependencies', () => {
  const script = 'scripts/claude-duplicate-remediation.js';
  const helper = 'scripts/lib/host-observation.js';
  const dependency = 'scripts/lib/publication-conformance.js';
  const files = new Map([
    [script, entry("require('./lib/host-observation')")],
    [helper, entry("require('./publication-conformance')")],
    [dependency, entry('module.exports = {}')],
    ['scripts/lib/release-rehearsal.js', entry('module.exports = {}')],
  ]);

  assert.deepStrictEqual([...selectRuntimeFiles(files).keys()], [script, helper, dependency]);
});

test('a Full Plugin runtime entry reports an unresolved local dependency during selection', () => {
  const script = 'scripts/claude-duplicate-remediation.js';
  const files = new Map([[script, entry("require('./lib/missing-runtime')")]]);
  assert.throws(() => selectRuntimeFiles(files), /claude-duplicate-remediation\.js requires \.\/lib\/missing-runtime/);
});

test('stack skills leave the core selection and map to top-level dhpk-stacks skills', () => {
  const { stackSkillDestination } = require('../scripts/lib/directory-plugin-runtime');
  const stack = ['skills/flow-drive/references/swift/SKILL.md', 'skills/flow-drive/references/js-static-checks/scripts/a.js'];
  const kept = ['skills/flow-drive/SKILL.md', 'skills/flow-drive/references/vue-2-notes/SKILL.md'];
  assert.deepStrictEqual(selected([...stack, ...kept]), [...kept].sort());
  assert.deepStrictEqual(stack.map(stackSkillDestination), ['skills/swift/SKILL.md', 'skills/js-static-checks/scripts/a.js']);
  assert.deepStrictEqual(kept.map(stackSkillDestination), [null, null]);
  assert.strictEqual(stackSkillDestination('skills/flow-drive/references/swift/distribution.yaml'), null);
});

// A dropped module that a shipped script still requires would crash at runtime.
test('every relative require in the committed Full Plugin resolves inside the package', () => {
  const root = path.join(__dirname, '..', 'dist', 'claude-marketplace', 'package');
  const files = new Set();
  const visit = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(full); else files.add(path.relative(root, full).split(path.sep).join('/'));
  });
  visit(root);
  const missing = [];
  for (const file of files) {
    if (!/\.(?:js|cjs)$/.test(file)) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [, spec] of text.matchAll(/require\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g)) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
      if (![base, `${base}.js`, `${base}.json`, `${base}.cjs`, `${base}/index.js`].some((candidate) => files.has(candidate))) missing.push(`${file} -> ${spec}`);
    }
  }
  assert.deepStrictEqual(missing, []);
});

test('every dhpk-install library module is excluded by default', () => {
  const library = path.join(REPO, 'scripts', 'lib');
  const installFiles = fs.readdirSync(library)
    .filter((file) => /^dhpk-install-.*\.js$/.test(file))
    .map((file) => `scripts/lib/${file}`);
  assert.deepStrictEqual(selected(installFiles), []);
});

test('installer modules copied into harness-setup do not leak into the Full Plugin root', () => {
  const installerModule = 'scripts/lib/install-adapters/example-helper.js';
  const sharedModule = 'scripts/lib/content-fingerprint.js';
  const skillCopy = (file) => `skills/harness-setup/${file}`;
  const files = new Map([
    ['scripts/hooks/entry.js', entry("require('../lib/content-fingerprint'); require('../lib/install-adapters/example-helper')")],
    [installerModule, entry('module.exports = {}')],
    [sharedModule, entry('module.exports = {}')],
    [skillCopy(installerModule), entry('module.exports = {}')],
    [skillCopy(sharedModule), entry('module.exports = {}')],
  ]);
  assert.deepStrictEqual(
    [...selectRuntimeFiles(files).keys()].sort(),
    ['scripts/hooks/entry.js', sharedModule, skillCopy(sharedModule), skillCopy(installerModule)].sort(),
  );
});

test('selection returns a new Map and leaves its input intact', () => {
  const input = tree(['docs/a.md', 'skills/a/SKILL.md']);
  const output = selectRuntimeFiles(input);
  assert.notStrictEqual(output, input);
  assert.strictEqual(input.size, 2);
});

test('the committed Full Plugin carries the modules loaded by the Claude remediation entry', () => {
  const script = 'scripts/claude-duplicate-remediation.js';
  const probe = `
    const path = require('node:path');
    require(path.join(process.cwd(), process.argv[1]));
    const scripts = path.join(process.cwd(), 'scripts') + path.sep;
    process.stdout.write(JSON.stringify(Object.keys(require.cache)
      .filter((file) => file.startsWith(scripts))
      .map((file) => path.relative(process.cwd(), file).split(path.sep).join('/'))));
  `;
  const result = spawnSync(process.execPath, ['-e', probe, script], { cwd: REPO, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  const loaded = JSON.parse(result.stdout);
  assert.ok(loaded.includes(script));
  const packaged = path.join(REPO, 'dist', 'claude-marketplace', 'package');
  const files = new Map(loaded.map((file) => [file, fs.readFileSync(path.join(packaged, file))]));
  const pathErrors = checkDirectoryPlugin(files).filter((message) => /non-runtime file/.test(message));
  assert.deepStrictEqual(pathErrors, []);
});

run('directory-plugin-runtime');
