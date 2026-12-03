'use strict';

// One Public Plugin tree (#1495): the OpenAI submission ZIP exposes exactly
// the public catalog as its skill set.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { compileMarketplacePublicationView } = require('../scripts/lib/marketplace-selection');
const { compileOpenaiSubmissionPackage } = require('../scripts/lib/openai-submission-package');
const { checkPublicPlugin } = require('../scripts/lib/publication-conformance');
const { readSourceVersion, renderOpenaiSubmissionManifest } = require('../scripts/lib/host-manifests');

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

run('public-plugin-tree');
