'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { ALLOWED_CONSUMER_PATHS, findInternalPathReferences } = require('./_lib/public-plugin-paths');
const { checkPublicPlugin } = require('./_lib/public-plugin-conformance');
const { makeTempDir } = require('./_lib/temp-dir');
const { layoutPublicPlugin } = require('../scripts/lib/public-plugin-layout');
const { compileMarketplacePublicationView } = require('../scripts/lib/marketplace-selection');
const { compileOpenaiSubmissionPackage } = require('../scripts/lib/openai-submission-package');
const { readSourceVersion, renderOpenaiSubmissionManifest } = require('../scripts/lib/host-manifests');
const { resolveOwningPackageRoot } = require('../scripts/lib/package-root');
const { assertPhysicalPackageRoot } = require('../scripts/lib/physical-package-root');
const { walkFiles, readTree, listTrackedFiles } = require('../scripts/lib/file-tree');

// --- public plugin layout ---

// Public Plugin layout cleanup (#1497): internal metadata dropped, nested
// reference entries renamed, listing icon moved to ./assets/, listing counts
// filled from the catalog.

const file = (filePath, text, extra = {}) => ({ path: filePath, bytes: Buffer.from(text), mode: 0o644, ownerId: 'o', ...extra });
const listing = (extra = {}) => ({
  shortDescription: 'Skills',
  longDescription: '{workflowCount} general workflows and {referenceCount} bundled reference resources.',
  composerIcon: './skills/a/assets/icon.svg',
  logo: './skills/a/assets/icon.svg',
  ...extra,
});
const manifest = (extra) => ({ name: 'dhpk', extensions: { 'com.openai': { interface: listing(extra) } } });
const counts = { workflowCount: 3, referenceCount: 7 };

function baseFiles() {
  return [
    file('skills/a/SKILL.md', '---\nname: a\n---\nsee [ref](references/b/SKILL.md)\n'),
    file('skills/a/distribution.yaml', '{}'),
    file('skills/a/assets/icon.svg', '<svg/>'),
    file('skills/a/references/b/SKILL.md', '---\nname: b\n---\nthe selected `SKILL.md` and skills/php/SKILL.md\n'),
    file('skills/a/references/b/distribution.yaml', '{}'),
    file('skills/a/references/b/notes.md', 'back to [SKILL.md](SKILL.md)\n'),
    file('skills/a/references/b/run.js', "const x = 'SKILL.md';\n"),
  ];
}

const layout = (overrides = {}) => layoutPublicPlugin({ files: baseFiles(), manifest: manifest(), counts, ...overrides });
const paths = (result) => result.files.map((entry) => entry.path).sort();
const text = (result, filePath) => result.files.find((entry) => entry.path === filePath).bytes.toString('utf8');

test('layout drops distribution.yaml at every level', () => {
  assert.deepStrictEqual(paths(layout()).filter((entry) => entry.endsWith('distribution.yaml')), []);
});

test('layout renames a nested reference SKILL.md and keeps the top-level one', () => {
  const result = layout();
  assert.ok(paths(result).includes('skills/a/SKILL.md'));
  assert.ok(paths(result).includes('skills/a/references/b/REFERENCE.md'));
  assert.ok(!paths(result).includes('skills/a/references/b/SKILL.md'));
});

test('layout rewrites bare SKILL.md mentions inside renamed reference directories only', () => {
  const result = layout();
  assert.match(text(result, 'skills/a/references/b/REFERENCE.md'), /selected `REFERENCE\.md` and skills\/php\/SKILL\.md/);
  assert.match(text(result, 'skills/a/references/b/notes.md'), /\[REFERENCE\.md\]\(REFERENCE\.md\)/);
  assert.match(text(result, 'skills/a/references/b/run.js'), /SKILL\.md/);
});

test('layout repoints links to a renamed entry from outside its directory', () => {
  assert.strictEqual(text(layout(), 'skills/a/SKILL.md'), '---\nname: a\n---\nsee [ref](references/b/REFERENCE.md)\n');
});

test('layout rewrites root-relative mentions of a known nested entry', () => {
  const files = [...baseFiles(), file('skills/a/guide.md', 'See skills/a/references/b/SKILL.md.\n')];
  const result = layoutPublicPlugin({ files, manifest: manifest(), counts });
  assert.strictEqual(text(result, 'skills/a/guide.md'), 'See skills/a/references/b/REFERENCE.md.\n');
});

test('layout leaves unresolvable SKILL.md mentions outside renamed directories alone', () => {
  const files = [...baseFiles(), file('skills/a/references/other.md', 'see skills/php/SKILL.md and [x](../SKILL.md) and [y](nowhere/SKILL.md)\n')];
  const result = layoutPublicPlugin({ files, manifest: manifest(), counts });
  assert.strictEqual(text(result, 'skills/a/references/other.md'), 'see skills/php/SKILL.md and [x](../SKILL.md) and [y](nowhere/SKILL.md)\n');
});

test('layout moves the listing icon to ./assets/ and rewrites the listing', () => {
  const result = layout();
  assert.deepStrictEqual(result.assetFiles.map((entry) => entry.path), ['assets/icon.svg']);
  assert.ok(!paths(result).includes('skills/a/assets/icon.svg'));
  const iface = result.manifest.extensions['com.openai'].interface;
  assert.strictEqual(iface.composerIcon, './assets/icon.svg');
  assert.strictEqual(iface.logo, './assets/icon.svg');
});

test('layout fills listing counts from the catalog', () => {
  const iface = layout().manifest.extensions['com.openai'].interface;
  assert.strictEqual(iface.longDescription, '3 general workflows and 7 bundled reference resources.');
});

test('layout does not mutate its inputs', () => {
  const input = manifest();
  layoutPublicPlugin({ files: baseFiles(), manifest: input, counts });
  assert.strictEqual(input.extensions['com.openai'].interface.composerIcon, './skills/a/assets/icon.svg');
  assert.match(input.extensions['com.openai'].interface.longDescription, /\{workflowCount\}/);
});

test('layout fails on an unknown count token', () => {
  const result = layout({ manifest: manifest({ longDescription: '{mystery} workflows' }) });
  assert.strictEqual(result.ok, false);
  assert.match(result.errors.join('; '), /unresolved count token/);
});

test('layout fails when the listing icon is not in the content', () => {
  const result = layout({ manifest: manifest({ logo: './skills/a/assets/missing.svg' }) });
  assert.strictEqual(result.ok, false);
  assert.match(result.errors.join('; '), /missing\.svg/);
});

test('layout fails when two icons would collide in ./assets/', () => {
  const files = [...baseFiles(), file('skills/z/assets/icon.svg', '<svg id="z"/>')];
  const result = layoutPublicPlugin({ files, manifest: manifest({ logo: './skills/z/assets/icon.svg' }), counts });
  assert.strictEqual(result.ok, false);
  assert.match(result.errors.join('; '), /collide/);
});

test('layout requires an OpenAI listing interface', () => {
  const result = layoutPublicPlugin({ files: baseFiles(), manifest: { name: 'dhpk' }, counts });
  assert.strictEqual(result.ok, false);
});

const INDEX = 'skills/flow-guide/references/projects-index.md';

test('layout rewrites dhpk-internal harness paths in known prose', () => {
  const body = '（位於該專案的 `.claude/rules/`）\n使用端專案的 `.claude/rules/dev-workflow-project.md`\n';
  const result = layoutPublicPlugin({ files: [...baseFiles(), file(INDEX, body)], manifest: manifest(), counts });
  assert.strictEqual(result.ok, true, result.errors.join('; '));
  assert.strictEqual(text(result, INDEX), '（位於該專案的 rules 目錄）\n使用端專案 rules 目錄下的 `dev-workflow-project.md`\n');
});

test('layout leaves prose alone when a harness path rewrite does not match', () => {
  const result = layoutPublicPlugin({ files: [...baseFiles(), file(INDEX, 'reworded already\n')], manifest: manifest(), counts });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(text(result, INDEX), 'reworded already\n');
});

// --- public plugin paths ---

// Harness path policy for the Public Plugin (#1497): dhpk-internal reads are
// found, consumer-project paths and bare directory mentions are not.

const find = (file, text) => findInternalPathReferences(new Map([[file, Buffer.from(text)]]));

test('a read of .claude/rules is reported with its file and path', () => {
  assert.deepStrictEqual(find('skills/a/SKILL.md', 'Read `.claude/rules/x.md`.'), [
    { file: 'skills/a/SKILL.md', reference: '.claude/rules/x.md' },
  ]);
});

test('trailing sentence punctuation is not part of the reported path', () => {
  assert.deepStrictEqual(find('skills/a/SKILL.md', 'see .codex/agents/a.toml.').map((hit) => hit.reference), ['.codex/agents/a.toml']);
});

test('a bare harness directory mention is not a reference', () => {
  assert.deepStrictEqual(find('skills/a/SKILL.md', 'Excludes .claude/ and .codex/.'), []);
});

test('every allowed consumer path carries a reason', () => {
  for (const entry of ALLOWED_CONSUMER_PATHS) assert.ok(entry.reason.length > 0, String(entry.pattern));
});

test('files outside skills/ and non-text files are not scanned', () => {
  assert.deepStrictEqual(find('README.md', 'Read .claude/rules/x.md'), []);
  assert.deepStrictEqual(find('skills/a/icon.svg', 'Read .claude/rules/x.md'), []);
});

test('the lesson-learn manual procedure may name the Host transcript stores', () => {
  const file = 'skills/lesson-learn/references/manual-procedure.md';
  assert.deepStrictEqual(find(file, 'Read `~/.claude/projects/x` and `~/.codex/sessions/y`.'), []);
});

test('Host transcript store paths in any other skill file are still reported', () => {
  assert.deepStrictEqual(find('skills/other/SKILL.md', 'Read `.claude/projects/x`.').map((hit) => hit.reference), ['.claude/projects/x']);
});

// --- public plugin tree ---

// One Public Plugin tree (#1495): the OpenAI submission ZIP exposes exactly
// the public catalog as its skill set.

const ROOT = path.join(__dirname, '..');
const SOURCE_COMMIT = '0123456789abcdef0123456789abcdef01234567';

const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));

function publicCatalog() {
  const inventory = readJson('manifests/distribution-inventory.json');
  const selection = readJson('manifests/marketplace-selection.json');
  const view = compileMarketplacePublicationView({ inventory, selection });
  assert.deepStrictEqual(view.errors, []);
  return { inventory, selection, view };
}

function buildSubmissionTree() {
  const { inventory, selection } = publicCatalog();
  const version = readSourceVersion(ROOT);
  const tracked = spawnSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(tracked.status, 0);
  const compiled = compileOpenaiSubmissionPackage({
    root: ROOT,
    inventory,
    selection,
    manifest: renderOpenaiSubmissionManifest(ROOT, version),
    sourceIdentity: { version, commit: SOURCE_COMMIT },
    sourceFileAllowlist: new Set(tracked.stdout.split('\0').filter(Boolean)),
  });
  assert.deepStrictEqual(compiled.errors, []);
  return new Map(compiled.files.map((file) => [file.path, file.bytes]));
}

const topLevelSkills = (paths) => [...new Set(paths.filter((p) => p.startsWith('skills/')).map((p) => p.split('/')[1]))].sort();

test('the OpenAI submission exposes the public catalog as its skill set', () => {
  const { view } = publicCatalog();
  const catalogNames = view.publicEntries.map((entry) => entry.name).sort();
  assert.deepStrictEqual(topLevelSkills([...buildSubmissionTree().keys()]), catalogNames);
});

test('built Public Plugin passes the publication conformance rules', () => {
  assert.deepStrictEqual(checkPublicPlugin(buildSubmissionTree(), { version: readSourceVersion(ROOT) }), []);
});

test('built Public Plugin listing counts come from the catalog', () => {
  const { view } = publicCatalog();
  const tree = buildSubmissionTree();
  const listing = JSON.parse(tree.get('plugin.json').toString('utf8')).extensions['com.openai'].interface;
  assert.ok(listing.longDescription.includes(`${view.publicEntries.length} general`), listing.longDescription);
  assert.ok(listing.shortDescription.length <= 30);
  assert.strictEqual(listing.composerIcon, './assets/dhpk-icon.svg');
});

test('canonical skill sources keep their distribution.yaml and metadata', () => {
  const source = fs.readFileSync(path.join(ROOT, 'skills', 'flow-guide', 'SKILL.md'), 'utf8');
  assert.match(source, /dhpk-capability-id/);
  assert.ok(fs.existsSync(path.join(ROOT, 'skills', 'flow-guide', 'distribution.yaml')));
});

test('the Portable Core ships next edges as one runtime data file, not frontmatter', () => {
  const data = readJson('dist/plugin/skills/flow-guide/references/skill-next-map.json');
  assert.strictEqual(data.schema, 'dhpk.skill-next-map.v1');
  assert.strictEqual(data.skills['doc-maintain'].next['update:PASS'], 'git-smart-commit');
  assert.deepStrictEqual(data.skills['doc-maintain'].modes, ['update', 'codemap', 'refactor']);
  assert.deepStrictEqual(Object.keys(data.skills), Object.keys(data.skills).slice().sort());
  const text = JSON.stringify(data);
  assert.ok(!/provenance|fingerprint|capability-id|sourceCommit/i.test(text), 'routing data only, no build facts');
  assert.strictEqual(fs.existsSync(path.join(ROOT, 'dist/plugin/skills', 'doc-maintain', 'distribution.yaml')), false);
});

// --- package root ---

// Coverage for scripts/lib/package-root.js (ADR 0038): the owning package root
// comes from the physical script location, never from the environment.

function makePackage(parent, name, asset = 'skills') {
  const root = path.join(parent, name);
  fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(root, asset), { recursive: true });
  return fs.realpathSync(root);
}

function withTemp(fn) {
  return fn(fs.realpathSync(makeTempDir('package-root-')));
}

function withEnv(value, fn) {
  const previous = process.env.CLAUDE_PLUGIN_ROOT;
  if (value === undefined) delete process.env.CLAUDE_PLUGIN_ROOT; else process.env.CLAUDE_PLUGIN_ROOT = value;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.CLAUDE_PLUGIN_ROOT; else process.env.CLAUDE_PLUGIN_ROOT = previous;
  }
}

test('resolves the package that contains the starting directory', () => withTemp((tmp) => {
  const pkg = makePackage(tmp, 'pkg');
  const got = resolveOwningPackageRoot({ fromDir: path.join(pkg, 'scripts', 'lib'), levelsUp: 2, requiredAsset: 'skills' });
  assert.strictEqual(got, pkg);
}));

test('ignores CLAUDE_PLUGIN_ROOT whether unset, empty, missing, foreign, or another copy', () => withTemp((tmp) => {
  const pkg = makePackage(tmp, 'pkg');
  const other = makePackage(tmp, 'other-copy');
  const foreign = path.join(tmp, 'foreign');
  fs.mkdirSync(foreign);
  const args = { fromDir: path.join(pkg, 'scripts', 'lib'), levelsUp: 2, requiredAsset: 'skills' };
  for (const value of [undefined, '', path.join(tmp, 'does-not-exist'), foreign, other]) {
    assert.strictEqual(withEnv(value, () => resolveOwningPackageRoot(args)), pkg, `env=${String(value)}`);
  }
}));

test('supports a package path containing spaces', () => withTemp((tmp) => {
  const pkg = makePackage(tmp, 'my package dir');
  const got = resolveOwningPackageRoot({ fromDir: path.join(pkg, 'scripts', 'lib'), levelsUp: 2, requiredAsset: 'skills' });
  assert.strictEqual(got, pkg);
}));

test('resolves a symlinked starting directory to the physical package', () => withTemp((tmp) => {
  const pkg = makePackage(tmp, 'pkg');
  const alias = path.join(tmp, 'alias-lib');
  fs.symlinkSync(path.join(pkg, 'scripts', 'lib'), alias);
  const got = resolveOwningPackageRoot({ fromDir: alias, levelsUp: 2, requiredAsset: 'skills' });
  assert.strictEqual(got, pkg);
}));

test('throws when the required asset is missing, without searching elsewhere', () => withTemp((tmp) => {
  const pkg = makePackage(tmp, 'pkg', 'other-asset');
  const sibling = makePackage(tmp, 'sibling');
  let error = null;
  withEnv(sibling, () => {
    try {
      resolveOwningPackageRoot({ fromDir: path.join(pkg, 'scripts', 'lib'), levelsUp: 2, requiredAsset: 'skills' });
    } catch (e) { error = e; }
  });
  assert.ok(error, 'expected throw');
  assert.match(error.message, /package root unresolved.*skills/);
}));

test('throws when the starting directory does not exist', () => withTemp((tmp) => {
  assert.throws(
    () => resolveOwningPackageRoot({ fromDir: path.join(tmp, 'nope'), levelsUp: 1, requiredAsset: 'skills' }),
    /package root unresolved/,
  );
}));

// --- physical package root ---

test('physical package staging rejects generated-bytecode symlinks that fingerprints ignore', () => {
  if (process.platform === 'win32') return;
  const root = fs.realpathSync(makeTempDir('dhpk-physical-root-'));
  fs.symlinkSync('/etc/hostname', path.join(root, 'leak.pyc'));
  assert.throws(() => assertPhysicalPackageRoot(root), /symlink/i);
  fs.rmSync(path.join(root, 'leak.pyc'));
  fs.mkdirSync(path.join(root, '__pycache__'));
  fs.symlinkSync('/etc/hostname', path.join(root, '__pycache__', 'leak.pyc'));
  assert.throws(() => assertPhysicalPackageRoot(root), /symlink/i);
});

test('a physical package root without links passes and returns its path', () => {
  const root = fs.realpathSync(makeTempDir('dhpk-physical-root-'));
  fs.writeFileSync(path.join(root, 'file.md'), 'text\n');
  assert.strictEqual(assertPhysicalPackageRoot(root), root);
});

// --- skills root ---

const SOURCE = path.join(__dirname, '..', 'scripts', 'hooks', '_lib');
const HOST = 'com.anthropic.claude-code';

test('Bash resolves flat and nested skills from the physical hook package', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-skills-root-')));
  try {
    const pkg = path.join(tmp, 'pkg');
    const skills = path.join(pkg, 'skills');
    fs.mkdirSync(path.join(skills, 'flow-guide', 'scripts'), { recursive: true });

    for (const [root, expected] of [
      [pkg, skills],
      [path.join(pkg, HOST), skills],
      [path.join(pkg, 'com.example'), null],
    ]) {
      const hooks = path.join(root, 'scripts', 'hooks');
      fs.mkdirSync(path.join(hooks, '_lib'), { recursive: true });
      for (const file of ['plugin-root.sh', 'session-env.sh']) {
        fs.copyFileSync(path.join(SOURCE, file), path.join(hooks, '_lib', file));
      }
      const result = spawnSync('bash', ['-ec', [
        '. "$1/_lib/plugin-root.sh"',
        'dhpk_plugin_root "$1"',
        'dhpk_skills_root "$PLUGIN_ROOT"',
      ].join('\n'), 'bash', hooks], { encoding: 'utf8' });

      assert.ifError(result.error);
      assert.strictEqual(result.status, expected ? 0 : 1, result.stderr);
      assert.strictEqual(result.stdout.trim(), expected || '');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a trailing slash on the plugin root still resolves the nested skills directory', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-skills-root-slash-')));
  try {
    const skills = path.join(tmp, 'skills');
    fs.mkdirSync(skills);
    fs.mkdirSync(path.join(tmp, HOST));
    for (const root of [`${path.join(tmp, HOST)}/`, `${path.join(tmp, HOST)}//`, `${tmp}/`]) {
      const result = spawnSync('bash', ['-ec', '. "$1"\ndhpk_skills_root "$2"', 'bash',
        path.join(SOURCE, 'plugin-root.sh'), root], { encoding: 'utf8' });
      assert.ifError(result.error);
      assert.strictEqual(result.status, 0, `${root}: ${result.stderr}`);
      assert.strictEqual(result.stdout.trim(), skills, root);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

for (const [layout, extension] of [['flat', ''], ['nested', HOST], ['unrelated', 'com.example']]) {
  test(`invocation-class CLI resolves the skills directory in the ${layout} layout`, () => {
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-invocation-layout-'));
    try {
      const root = path.join(pkg, extension);
      const skill = path.join(pkg, 'skills', 'layout-fixture');
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, 'SKILL.md'),
        '---\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\n');
      for (const file of [
        'scripts/lib/resolve-invocation-class.js',
        'scripts/lib/package-root.js',
        'scripts/ci/_lib/frontmatter.js',
      ]) {
        const destination = path.join(root, file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(path.join(__dirname, '..', file), destination);
      }

      const result = spawnSync(process.execPath, [
        path.join(root, 'scripts/lib/resolve-invocation-class.js'), 'dhpk:layout-fixture',
      ], { encoding: 'utf8' });
      assert.ifError(result.error);
      const supported = layout !== 'unrelated';
      assert.strictEqual(result.status, supported ? 0 : 1, result.stderr);
      assert.strictEqual(result.stdout.trim(), supported ? 'implicit-eligible' : '');
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true });
    }
  });
}

// --- file tree ---

function mkTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-file-tree-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

test('walkFiles lists nested files as relative POSIX paths', () => {
  const root = mkTree({ 'a.txt': '1', 'd/b.txt': '2', 'd/e/c.txt': '3' });
  try {
    assert.deepStrictEqual(walkFiles(root).sort(), ['a.txt', 'd/b.txt', 'd/e/c.txt']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('walkFiles applies the file filter and prunes skipped directories', () => {
  const root = mkTree({ 'a.json': '1', 'a.txt': '2', 'node_modules/x.json': '3', 'd/b.json': '4' });
  try {
    const found = walkFiles(root, { filter: (rel) => rel.endsWith('.json'), skipDirectory: (name) => name === 'node_modules' });
    assert.deepStrictEqual(found.sort(), ['a.json', 'd/b.json']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('readTree maps each selected path to its bytes', () => {
  const root = mkTree({ 'RECEIPT': 'r', 'keep.txt': 'k', 'd/RECEIPT': 'nested' });
  try {
    const tree = readTree(root, (rel) => rel !== 'RECEIPT');
    assert.deepStrictEqual([...tree.keys()].sort(), ['d/RECEIPT', 'keep.txt']);
    assert.strictEqual(tree.get('keep.txt').toString(), 'k');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('listTrackedFiles returns null for a directory that is not a checkout root', () => {
  const root = mkTree({ 'a.txt': '1' });
  try {
    assert.strictEqual(listTrackedFiles(root), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

run('public-plugin');
