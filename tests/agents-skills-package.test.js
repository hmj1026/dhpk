'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  materializeAgentsSkillsProjection,
  validateAgentsSkillsProjection,
  rollbackAgentsSkillsProjection,
  uninstallAgentsSkillsProjection,
  agentsSkillsPlanEntries,
  deriveProjectionRoots,
} = require('../scripts/lib/agents-skills-package');
const { versionBoundaryMessage } = require('../scripts/lib/content-fingerprint');
const { ProjectionArtifactStore } = require('../scripts/lib/projection-artifact-store');

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const exists = (...parts) => fs.existsSync(path.join(...parts));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const errorsOf = (checked) => checked.errors.join('; ');

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const skillDoc = (name, description, body) => ['---', `name: ${name}`, `description: '${description}'`, '---', body].join('\n');

function fixtureInventory() {
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{ id: 'sample', name: 'dhpk-sample', path: 'skills/dhpk-sample', lifecycle: 'promoted', surfaces: ['agent-plugin'] }],
    surface_membership: { 'agent-plugin': ['sample'] },
  };
}

function makeFixture() {
  const root = tmpDir('dhpk-agents-skills-src-');
  const skill = path.join(root, 'skills', 'dhpk-sample');
  write(path.join(skill, 'SKILL.md'), skillDoc('dhpk-sample', 'A portable sample skill.', '# Sample skill\n\nUse the reference at [guide](references/guide.md).\n'));
  write(path.join(skill, 'references', 'guide.md'), '# Guide\n');
  write(path.join(skill, 'scripts', 'check.sh'), '#!/bin/sh\n');
  return root;
}

const GUIDE = ['skills', 'dhpk-sample', 'references', 'guide.md'];

function projectInventory() {
  const inventory = fixtureInventory();
  inventory.skills[0] = { ...inventory.skills[0], surfaces: ['agent-plugin', 'claude-core', 'codex-sync', 'cursor-plugin', 'agy-plugin'] };
  const host = (surface, shape, id) => ({ surface, evidence_source: 'entry_surfaces', shape, transform: { id, version: '1' } });
  inventory.project_agent_projection = {
    schema: 'dhpk.project-agent-projection.v1',
    scope: 'project',
    owner: 'dhpk.project-agent-projection',
    managed_root: '.agents/skills',
    receipt: '.agents/.dhpk-installed.json',
    profiles: {
      'portable-core': { version: 'portable-core-v1', compatibility_mode: 'portable-core', stable_ids: ['sample'], hosts: ['agy', 'claude', 'codex', 'cursor'] },
    },
    hosts: {
      claude: host('claude-core', 'project-skill-directory', 'claude-project-skill'),
      codex: host('codex-sync', 'project-skill-directory', 'codex-project-skill'),
      cursor: host('cursor-plugin', 'project-skill-directory', 'cursor-project-skill'),
      agy: host('agy-plugin', 'project-skill-direct-file', 'agy-project-direct-file'),
    },
    dependencies: {},
  };
  return inventory;
}

function walkTree(directory, onFile) {
  const rows = [];
  const walk = (current, relative) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.join(current, entry.name);
      const childRelative = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(child, childRelative);
      else rows.push(onFile(childRelative, child, entry));
    }
  };
  walk(directory, '');
  return rows;
}

const snapshot = (directory) => walkTree(directory, (relative, file) => [relative, fs.readFileSync(file, 'utf8')]);

function treeWithModes(directory) {
  return walkTree(directory, (relative, file, entry) => (entry.isSymbolicLink()
    ? [relative, 'symlink', fs.readlinkSync(file)]
    : [relative, (fs.statSync(file).mode & 0o7777).toString(8), fs.readFileSync(file, 'utf8')]));
}

function resealProjectReceipt(receipt) {
  const sort = (value) => Array.isArray(value)
    ? value.map(sort)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sort(value[key])]))
      : value;
  const payload = { ...receipt };
  delete payload.receiptFingerprint;
  receipt.receiptFingerprint = sha(JSON.stringify(sort(payload)));
}

// Runs body with a fresh canonical fixture plus shorthands; every temp dir is removed afterwards.
function inScenario(body, make = makeFixture) {
  const dirs = [];
  const tmp = (prefix) => { const dir = tmpDir(prefix); dirs.push(dir); return dir; };
  const root = make();
  dirs.push(root);
  const outDir = path.join(root, '.agents', 'skills');
  const receiptPath = path.join(outDir, '.dhpk-projection.json');
  let projectRoot;
  const ctx = {
    tmp,
    root,
    outDir,
    receiptPath,
    inventory: fixtureInventory(),
    mat: (extra = {}) => materializeAgentsSkillsProjection({ root, inventory: ctx.inventory, outDir, ...extra }),
    check: (extra = {}) => validateAgentsSkillsProjection({ root, inventory: ctx.inventory, outDir, ...extra }),
    readReceipt: () => readJson(receiptPath),
    writeReceipt: (receipt) => writeJson(receiptPath, receipt),
    get projectRoot() { return projectRoot || (projectRoot = tmp('dhpk-agents-skills-project-')); },
    get projectReceiptPath() { return path.join(ctx.projectRoot, '.agents', '.dhpk-installed.json'); },
    pmat: (extra = {}) => materializeAgentsSkillsProjection({ root, projectRoot: ctx.projectRoot, inventory: projectInventory(), profileId: 'portable-core', ...extra }),
    pcheck: () => validateAgentsSkillsProjection({ projectRoot: ctx.projectRoot }),
  };
  try {
    return body(ctx);
  } finally {
    rm(...dirs);
  }
}

const scenario = (name, body, make) => test(name, () => inScenario(body, make));

test('a receipt path with a drive prefix or backslash is rejected as unsafe', () => {
  for (const unsafe of ['C:/outside', 'dhpk-sample\\..\\escape']) {
    inScenario(({ mat, check, readReceipt, writeReceipt }) => {
      mat();
      const receipt = readReceipt();
      const key = Array.isArray(receipt.managedPaths) ? 'managedPaths' : 'files';
      assert.ok(Array.isArray(receipt[key]), Object.keys(receipt).join(','));
      receipt[key] = [...receipt[key], unsafe];
      // A well-formed fingerprint, so the check that rejects the entry is the path check.
      if (receipt.generatedFingerprints) receipt.generatedFingerprints[unsafe] = 'a'.repeat(64);
      writeReceipt(receipt);
      const checked = check();
      assert.strictEqual(checked.ok, false);
      assert.ok(checked.errors.some((error) => error.includes(`receipt path escapes the projection root: ${unsafe}`)), `${unsafe}: ${errorsOf(checked)}`);
    });
  }
});

scenario('materializes Cursor and AGY skill shapes from one canonical package', ({ outDir, mat, check }) => {
  const result = mat();
  assert.deepStrictEqual(result.selectedIds, ['sample']);
  assert.ok(fs.statSync(path.join(outDir, 'dhpk-sample', 'SKILL.md')).isFile());
  assert.strictEqual(read(outDir, 'dhpk-sample', 'references', 'guide.md'), '# Guide\n');
  assert.strictEqual(read(outDir, 'dhpk-sample', 'scripts', 'check.sh'), '#!/bin/sh\n');
  const agyShim = read(outDir, 'dhpk-sample.md');
  assert.match(agyShim, /^name: dhpk-sample$/m);
  assert.match(agyShim, /^description: /m);
  assert.match(agyShim, /skills\/dhpk-sample\/SKILL\.md/);
  assert.ok(fs.statSync(path.join(outDir, '.dhpk-projection.json')).isFile());
  const checked = check();
  assert.strictEqual(checked.ok, true, errorsOf(checked));
});

scenario('runtime bytecode is neither materialized nor part of the source digests', ({ root, outDir, mat, check, readReceipt }) => {
  mat();
  const sourceFiles = readReceipt().entries[0].sourceFiles;
  write(path.join(root, 'skills', 'dhpk-sample', 'scripts', '__pycache__', 'x.pyc'), 'bytecode');
  write(path.join(root, 'skills', 'dhpk-sample', 'scripts', 'y.pyc'), 'bytecode');
  mat();
  assert.deepStrictEqual(snapshot(outDir).map(([file]) => file).filter((file) => /__pycache__|\.pyc$/.test(file)), []);
  assert.deepStrictEqual(readReceipt().entries[0].sourceFiles, sourceFiles);
  assert.strictEqual(check().ok, true);
});

scenario('local compatibility projection includes declared standalone dependencies in its receipt and validation', (ctx) => {
  const { root, outDir, mat, check } = ctx;
  ctx.inventory.standalone_dependencies = { 'dhpk-sample': { files: [{ source: 'rules/policy.md', destination: 'rules/policy.md' }] } };
  write(path.join(root, 'rules/policy.md'), '# consumer policy\n');
  mat();
  const projected = path.join(outDir, 'dhpk-sample/references/_dependencies/rules/policy.md');
  assert.strictEqual(fs.readFileSync(projected, 'utf8'), '# consumer policy\n');
  assert.ok(ctx.readReceipt().entries[0].sourceFiles.some((file) => file.path === 'references/_dependencies/rules/policy.md'));
  assert.strictEqual(check().ok, true);
  write(path.join(root, 'rules/policy.md'), '# updated consumer policy\n');
  assert.throws(() => mat(), /stale or foreign/i);
  mat({ allowCanonicalChanges: true });
  assert.strictEqual(fs.readFileSync(projected, 'utf8'), '# updated consumer policy\n');
  assert.strictEqual(check().ok, true);
});

scenario('regeneration is deterministic and preserves unmanaged top-level entries', ({ root, mat, check }) => {
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  mat({ outDir: first });
  mat({ outDir: second });
  const managed = snapshot(first);
  assert.deepStrictEqual(managed, snapshot(second));
  write(path.join(first, 'unmanaged.md'), '# Keep me\n');
  const result = mat({ outDir: first });
  assert.deepStrictEqual(result.preservedUnmanaged, ['unmanaged.md']);
  assert.strictEqual(read(first, 'unmanaged.md'), '# Keep me\n');
  assert.deepStrictEqual(snapshot(first).filter(([relative]) => relative !== 'unmanaged.md'), managed);
  assert.strictEqual(check({ outDir: first }).ok, true);
});

scenario('regeneration refuses to overwrite changed managed content', ({ outDir, mat }) => {
  mat();
  fs.appendFileSync(path.join(outDir, 'dhpk-sample.md'), '\n# Local edit\n');
  assert.throws(() => mat(), /managed.*modified|fingerprint|collision/i);
});

scenario('canonical source changes require explicit update authority', ({ root, outDir, mat, check }) => {
  mat();
  write(path.join(root, ...GUIDE), '# Updated guide\n');
  assert.throws(() => mat(), /stale or foreign/i);
  mat({ allowCanonicalChanges: true });
  assert.strictEqual(read(outDir, 'dhpk-sample', 'references', 'guide.md'), '# Updated guide\n');
  assert.strictEqual(check().ok, true);
});

scenario('explicit update authority refuses to overwrite modified receipt-owned files', ({ root, outDir, mat }) => {
  mat();
  write(path.join(root, ...GUIDE), '# Updated guide\n');
  fs.appendFileSync(path.join(outDir, 'dhpk-sample.md'), '\n# Local drift\n');
  const beforeUpdate = snapshot(outDir);
  assert.throws(() => mat({ allowCanonicalChanges: true }), /modified or fingerprint drifted/i);
  assert.deepStrictEqual(snapshot(outDir), beforeUpdate);
  assert.strictEqual(read(outDir, 'dhpk-sample', 'references', 'guide.md'), '# Guide\n');
  assert.match(read(outDir, 'dhpk-sample.md'), /# Local drift/);
});

scenario('explicit update authority still refuses unmanaged collisions', ({ root, outDir, mat }) => {
  mat();
  write(path.join(root, 'skills', 'dhpk-sample', 'new.md'), '# Canonical later\n');
  const unmanaged = path.join(outDir, 'dhpk-sample', 'new.md');
  write(unmanaged, '# Keep me\n');
  assert.throws(() => mat({ allowCanonicalChanges: true }), /OWNERSHIP_REFUSED/);
  assert.strictEqual(fs.readFileSync(unmanaged, 'utf8'), '# Keep me\n');
});

scenario('canonical skill file deletions are pruned from managedPaths and not carried across update', ({ root, outDir, mat, check, readReceipt }) => {
  const deletedRelative = 'dhpk-sample/scripts/check.sh';
  mat();
  fs.rmSync(path.join(root, 'skills', 'dhpk-sample', 'scripts', 'check.sh'));
  mat({ allowCanonicalChanges: true });
  const receipt = readReceipt();
  assert.strictEqual(exists(outDir, 'dhpk-sample', 'scripts', 'check.sh'), false);
  assert.ok(!receipt.managedPaths.includes(deletedRelative));
  assert.ok(!Object.prototype.hasOwnProperty.call(receipt.generatedFingerprints, deletedRelative));
  assert.ok(receipt.managedPaths.includes('dhpk-sample/SKILL.md'));
  const checked = check();
  assert.strictEqual(checked.ok, true, errorsOf(checked));
});

scenario('legacy receipts migrate their source manifests before enforcing update authority', ({ root, outDir, mat, readReceipt, writeReceipt }) => {
  mat();
  const legacyReceipt = readReceipt();
  for (const entry of legacyReceipt.entries) delete entry.sourceFiles;
  writeReceipt(legacyReceipt);
  mat();
  assert.ok(readReceipt().entries.every((entry) => Array.isArray(entry.sourceFiles)));
  write(path.join(root, 'skills', 'dhpk-sample', 'SKILL.md'), skillDoc('dhpk-sample', 'A migrated sample.', '# Migrated sample\n'));
  assert.throws(() => mat(), /stale or foreign/i);
  mat({ allowCanonicalChanges: true });
  assert.match(read(outDir, 'dhpk-sample', 'SKILL.md'), /# Migrated sample/);
});

// ---------------------------------------------------------------------------
// remove-legacy-tree-fingerprints task 5: the one marker-less receipt the
// generator reads is a 1.1.0 receipt written by 0.69.x. Its carried entries
// cannot be recomputed with tree-merkle-v1, so they become Released Entries.
// ---------------------------------------------------------------------------

const LEGACY_DIGEST = 'a'.repeat(64);

function twoSkillInventory({ deselectOther = false } = {}) {
  const inventory = fixtureInventory();
  inventory.skills.push({ id: 'other', name: 'dhpk-other', path: 'skills/dhpk-other', lifecycle: deselectOther ? 'deprecated' : 'promoted', surfaces: deselectOther ? [] : ['agent-plugin'] });
  inventory.surface_membership = { 'agent-plugin': deselectOther ? ['sample'] : ['sample', 'other'] };
  return inventory;
}

function makeTwoSkillFixture() {
  const root = makeFixture();
  write(path.join(root, 'skills', 'dhpk-other', 'SKILL.md'), skillDoc('dhpk-other', 'Another portable skill.', '# Other skill\n'));
  return root;
}

// Rewrites the receipt as 0.69.x wrote it when it carried legacy entries.
function downgradeReceipt(outDir, { generatorVersion = '1.1.0', keepMarker = false } = {}) {
  const receiptPath = path.join(outDir, '.dhpk-projection.json');
  const receipt = readJson(receiptPath);
  if (!keepMarker) delete receipt.fingerprint_algorithm;
  receipt.generatorVersion = generatorVersion;
  receipt.entries = receipt.entries.map((entry) => ({ ...entry, sourceFingerprint: LEGACY_DIGEST }));
  writeJson(receiptPath, receipt);
  return receiptPath;
}

const DESELECT = { inventory: twoSkillInventory({ deselectOther: true }) };
const twoSkill = (name, body) => scenario(name, (ctx) => {
  ctx.inventory = twoSkillInventory();
  return body(ctx);
}, makeTwoSkillFixture);
const noCarriedRelease = (result) => assert.deepStrictEqual(result.released, []);

twoSkill('a 1.1.0 marker-less receipt with a carried entry releases it and rewrites a tree-merkle-v1 receipt', ({ outDir, mat, check, readReceipt }) => {
  mat();
  downgradeReceipt(outDir);
  const result = mat(DESELECT);
  assert.deepStrictEqual(result.released.map((entry) => entry.name), ['dhpk-other']);
  assert.strictEqual(result.released[0].id, 'other');
  const receipt = readReceipt();
  assert.strictEqual(receipt.fingerprint_algorithm, 'tree-merkle-v1');
  assert.strictEqual(receipt.generatorVersion, '1.1.0');
  assert.deepStrictEqual(receipt.entries.map((entry) => entry.name), ['dhpk-sample']);
  assert.notStrictEqual(receipt.entries[0].sourceFingerprint, LEGACY_DIGEST);
  assert.ok(receipt.managedPaths.every((relative) => !relative.startsWith('dhpk-other')), receipt.managedPaths.join(','));
  assert.ok(Object.keys(receipt.generatedFingerprints).every((relative) => !relative.startsWith('dhpk-other')));
  assert.ok(exists(outDir, 'dhpk-other', 'SKILL.md'), 'released files stay on disk');
  assert.ok(exists(outDir, 'dhpk-other.md'), 'released shim stays on disk');
  const checked = check(DESELECT);
  assert.ok(!checked.errors.some((error) => /fingerprint algorithm/.test(error)), errorsOf(checked));
});

twoSkill('a second sync after a legacy release succeeds and keeps the released files intact', ({ outDir, mat, check, readReceipt }) => {
  mat();
  downgradeReceipt(outDir);
  const released = mat(DESELECT);
  assert.deepStrictEqual(released.released.map((entry) => entry.name), ['dhpk-other']);
  assert.deepStrictEqual(released.preservedUnmanaged, []);
  const releasedFiles = ['dhpk-other/SKILL.md', 'dhpk-other.md'].map((relative) => [relative, read(outDir, relative)]);
  const again = mat(DESELECT);
  noCarriedRelease(again);
  assert.deepStrictEqual(again.preservedUnmanaged, ['dhpk-other', 'dhpk-other.md']);
  for (const [relative, content] of releasedFiles) assert.strictEqual(read(outDir, relative), content, relative);
  assert.ok(readReceipt().managedPaths.every((relative) => !relative.startsWith('dhpk-other')));
  assert.strictEqual(check(DESELECT).ok, true);
});

scenario('a 1.1.0 marker-less receipt with no carried entry rewrites normally and releases nothing', ({ outDir, mat, check, readReceipt }) => {
  mat();
  downgradeReceipt(outDir);
  noCarriedRelease(mat());
  const receipt = readReceipt();
  assert.strictEqual(receipt.fingerprint_algorithm, 'tree-merkle-v1');
  assert.deepStrictEqual(receipt.entries.map((entry) => entry.name), ['dhpk-sample']);
  assert.notStrictEqual(receipt.entries[0].sourceFingerprint, LEGACY_DIGEST);
  assert.strictEqual(check().ok, true);
});

test('a marker-less receipt other than 1.1.0 fails closed with the version-boundary diagnostic and writes nothing', () => {
  for (const generatorVersion of ['1.0.0', '1.2.0', '9.9.9']) {
    inScenario(({ outDir, mat }) => {
      mat({ inventory: twoSkillInventory() });
      const receiptPath = downgradeReceipt(outDir, { generatorVersion });
      const before = fs.readFileSync(receiptPath, 'utf8');
      assert.throws(
        () => mat(DESELECT),
        (error) => error.message.includes(versionBoundaryMessage('fingerprint_algorithm', undefined)),
        generatorVersion,
      );
      assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), before, `${generatorVersion} receipt untouched`);
    }, makeTwoSkillFixture);
  }
});

scenario('a receipt naming an unknown algorithm fails closed, and validation never reads a marker-less receipt', ({ outDir, mat, check, readReceipt, writeReceipt }) => {
  mat();
  writeReceipt({ ...readReceipt(), fingerprint_algorithm: 'legacy' });
  assert.throws(() => mat(), (error) => error.message.includes(versionBoundaryMessage('fingerprint_algorithm', 'legacy')));
  downgradeReceipt(outDir);
  const checked = check();
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.errors.some((error) => error.includes(versionBoundaryMessage('fingerprint_algorithm', undefined))), errorsOf(checked));
});

scenario('validator rejects missing managed files without claiming runtime support', ({ outDir, mat, check }) => {
  mat();
  fs.rmSync(path.join(outDir, 'dhpk-sample.md'));
  const checked = check();
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.errors.some((error) => /dhpk-sample\.md/.test(error)));
  assert.strictEqual(checked.runtime, 'NOT_RUN');
});

scenario('publishing rejects a nested symlink before it can escape the output root', ({ root, outDir, tmp, mat }) => {
  const outside = tmp('dhpk-agents-skills-outside-');
  mat();
  fs.symlinkSync(outside, path.join(outDir, 'dhpk-sample', 'extras'));
  write(path.join(root, 'skills', 'dhpk-sample', 'extras', 'new.md'), '# New\n');
  assert.throws(() => mat(), /symlinked ancestor|projection path|OWNERSHIP_REFUSED/i);
  assert.strictEqual(exists(outside, 'new.md'), false);
});

// Plants a user file plus a forged receipt claim over it; sync must keep the file.
function forgedClaim(file, claimed, { fingerprint = sha(claimed) } = {}) {
  return ({ outDir, mat, readReceipt, writeReceipt }, tweak = () => {}) => {
    mat();
    const receipt = readReceipt();
    const unmanaged = path.join(outDir, file);
    write(unmanaged, claimed);
    tweak(receipt);
    receipt.managedPaths.push(file);
    receipt.generatedFingerprints[file] = fingerprint;
    writeReceipt(receipt);
    return unmanaged;
  };
}

scenario('a receipt claim over an underivable path grants no ownership', (ctx) => {
  const unmanaged = forgedClaim('dhpk-sample/unmanaged.md', '# Keep me\n')(ctx);
  assert.throws(() => ctx.mat(), /OWNERSHIP_REFUSED/);
  assert.strictEqual(fs.readFileSync(unmanaged, 'utf8'), '# Keep me\n');
});

scenario('receipt cannot claim a user file at a newly added canonical path', (ctx) => {
  const unmanaged = forgedClaim('dhpk-sample/new.md', '# Keep me\n')(ctx, (receipt) => {
    write(path.join(ctx.root, 'skills', 'dhpk-sample', 'new.md'), '# Canonical later\n');
    receipt.entries[0].sourceFiles.push({ path: 'new.md', digest: sha('# Keep me\n') });
  });
  assert.throws(() => ctx.mat(), /source manifest|stale or foreign|OWNERSHIP_REFUSED/i);
  assert.strictEqual(fs.readFileSync(unmanaged, 'utf8'), '# Keep me\n');
});

function foreignEntry(id, name, content, sourceSeed) {
  return {
    id,
    name,
    source: `skills/${name}`,
    sourceFingerprint: sha(sourceSeed),
    sourceFiles: [{ path: 'SKILL.md', digest: sha(content) }],
    cursorPath: `${name}/SKILL.md`,
    agyPath: `${name}.md`,
  };
}

scenario('receipt entries outside the current inventory selection cannot own files', (ctx) => {
  const foreign = forgedClaim('foreign-skill/SKILL.md', '# Foreign\n')(ctx, (receipt) => {
    receipt.entries.push(foreignEntry('foreign', 'foreign-skill', '# Foreign\n', 'foreign'));
  });
  ctx.mat();
  assert.strictEqual(fs.readFileSync(foreign, 'utf8'), '# Foreign\n');
});

scenario('deselected inventory skills remain explicit stale content instead of being deleted', ({ outDir, mat, check }) => {
  const retiredInventory = fixtureInventory();
  retiredInventory.skills[0] = { ...retiredInventory.skills[0], lifecycle: 'deprecated', surfaces: [] };
  retiredInventory.surface_membership = { 'agent-plugin': [] };
  mat();
  mat({ inventory: retiredInventory });
  assert.strictEqual(exists(outDir, 'dhpk-sample', 'SKILL.md'), true);
  assert.strictEqual(exists(outDir, 'dhpk-sample.md'), true);
  const checked = check({ inventory: retiredInventory });
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.errors.some((error) => /unverified ownership|unmanaged/i.test(error)));
});

scenario('known but never-selected inventory skills cannot gain receipt ownership', (ctx) => {
  write(path.join(ctx.root, 'skills', 'dhpk-unused', 'SKILL.md'), skillDoc('dhpk-unused', 'Unused.', '# Unused\n'));
  ctx.inventory.skills.push({ id: 'unused', name: 'dhpk-unused', path: 'skills/dhpk-unused', lifecycle: 'promoted', surfaces: [] });
  const foreign = forgedClaim('dhpk-unused/SKILL.md', '# User file\n')(ctx, (receipt) => {
    receipt.entries.push(foreignEntry('unused', 'dhpk-unused', '# User file\n', 'unused'));
  });
  ctx.mat();
  assert.strictEqual(fs.readFileSync(foreign, 'utf8'), '# User file\n');
});

const HOSTS_CC = { requestedHosts: ['claude', 'codex'] };
const CLAUDE_ADAPTER_TARGET = '../../.agents/claude-skills/dhpk-sample';

scenario('relocatable projection uses an external project root and the project receipt', ({ root, projectRoot, pmat, projectReceiptPath }) => {
  const result = pmat({ sourceRoot: root, requestedHosts: ['agy', 'claude', 'codex', 'cursor'] });
  const outputRoot = path.join(projectRoot, '.agents', 'skills');
  assert.strictEqual(result.projectRoot, projectRoot);
  assert.ok(fs.existsSync(projectReceiptPath));
  assert.strictEqual(exists(outputRoot, '.dhpk-projection.json'), true);
  assert.strictEqual(exists(outputRoot, 'dhpk-sample', 'references', 'guide.md'), true);
  assert.strictEqual(exists(root, '.agents'), false);
});

scenario('relocatable projection permits a symlinked ancestor above the project root', ({ tmp, pmat }) => {
  const hostRoot = tmp('dhpk-agents-skills-symlink-parent-');
  const projectRoot = path.join(hostRoot, 'alias', 'consumer');
  fs.symlinkSync(hostRoot, path.join(hostRoot, 'alias'), 'dir');
  pmat({ projectRoot });
  assert.ok(exists(projectRoot, '.agents', '.dhpk-installed.json'));
});

scenario('relocatable AGY entries stay self-contained after the canonical source is removed', ({ root, projectRoot, pmat, pcheck }) => {
  pmat();
  rm(root);
  const outputRoot = path.join(projectRoot, '.agents', 'skills');
  const directFile = read(outputRoot, 'dhpk-sample.md');
  assert.match(directFile, /# Sample skill/);
  assert.doesNotMatch(directFile, /skills\/dhpk-sample\/SKILL\.md/);
  assert.strictEqual(read(outputRoot, 'dhpk-sample', 'references', 'guide.md'), '# Guide\n');
  const checked = pcheck();
  assert.strictEqual(checked.ok, true, errorsOf(checked));
});

scenario('requested Host bindings select only their provider-shaped outputs', ({ root, projectRoot, pmat }) => {
  const result = pmat({ sourceRoot: root, requestedHosts: ['agy'] });
  const outputRoot = path.join(projectRoot, '.agents', 'skills');
  assert.ok(exists(outputRoot, 'dhpk-sample.md'));
  assert.strictEqual(exists(outputRoot, 'dhpk-sample', 'SKILL.md'), false);
  assert.deepStrictEqual(Object.keys(result.receipt.hostBindings), ['agy']);
  assert.strictEqual(result.receipt.hostBindings.agy.shape, 'project-skill-direct-file');
});

scenario('Claude discovery uses receipt-owned symlinks to the shared artifact', ({ projectRoot, pmat, pcheck }) => {
  const result = pmat(HOSTS_CC);
  const adapterPath = path.join(projectRoot, '.claude', 'skills', 'dhpk-sample');
  assert.strictEqual(fs.lstatSync(adapterPath).isSymbolicLink(), true);
  assert.strictEqual(fs.readlinkSync(adapterPath), CLAUDE_ADAPTER_TARGET);
  assert.strictEqual(read(adapterPath, 'SKILL.md'), read(projectRoot, '.agents/skills/dhpk-sample/SKILL.md'));
  assert.strictEqual(result.receipt.hostBindings.claude.discovery.adapterId, 'claude-project-discovery');
  assert.deepStrictEqual(result.receipt.bindingPaths.claude, [{ path: '.claude/skills/dhpk-sample', target: CLAUDE_ADAPTER_TARGET }]);
  assert.strictEqual(pcheck().ok, true);
});

scenario('Cursor Host Bindings use per-skill native-link discovery into .cursor/skills', ({ projectRoot, pmat, pcheck }) => {
  const result = pmat({ requestedHosts: ['cursor'] });
  const adapterPath = path.join(projectRoot, '.cursor', 'skills', 'dhpk-sample');
  assert.strictEqual(fs.lstatSync(adapterPath).isSymbolicLink(), true);
  assert.strictEqual(fs.readlinkSync(adapterPath), '../../.agents/skills/dhpk-sample');
  assert.ok(exists(projectRoot, '.agents', 'skills', 'dhpk-sample', 'SKILL.md'));
  assert.strictEqual(exists(projectRoot, '.cursor', 'skills', 'dhpk-sample', 'SKILL.md'), true);
  assert.strictEqual(result.receipt.hostBindings.cursor.bindingShape, 'native-link');
  const skillBinding = (result.receipt.hostBindings.cursor.bindings || []).find((entry) => entry.stableId === 'sample');
  assert.ok(skillBinding, JSON.stringify(result.receipt.hostBindings.cursor));
  assert.strictEqual(skillBinding.shape, 'native-link');
  assert.deepStrictEqual(result.receipt.bindingPaths.cursor, [{ path: '.cursor/skills/dhpk-sample', target: '../../.agents/skills/dhpk-sample' }]);
  assert.strictEqual(pcheck().ok, true);
});

scenario('Claude discovery refuses native or foreign overlap at the selected skill path', ({ projectRoot, pmat, projectReceiptPath }) => {
  write(path.join(projectRoot, '.claude', 'skills', 'dhpk-sample', 'SKILL.md'), '# Native skill\n');
  assert.throws(() => pmat(HOSTS_CC), /collision|unmanaged/i);
  assert.strictEqual(read(projectRoot, '.claude', 'skills', 'dhpk-sample', 'SKILL.md'), '# Native skill\n');
  assert.strictEqual(fs.existsSync(projectReceiptPath), false);
});

scenario('Claude discovery treats a changed binding as modified managed content', ({ projectRoot, pmat, pcheck }) => {
  pmat(HOSTS_CC);
  const binding = path.join(projectRoot, '.claude', 'skills', 'dhpk-sample');
  fs.unlinkSync(binding);
  fs.mkdirSync(binding, { recursive: true });
  const checked = pcheck();
  assert.strictEqual(checked.ok, false);
  assert.match(checked.errors.join('\n'), /binding|modified|missing/i);
});

scenario('project receipt rejects divergent or unsupported binding claims', ({ pmat, pcheck, projectReceiptPath }) => {
  pmat(HOSTS_CC);
  const reseal = (receipt) => {
    resealProjectReceipt(receipt);
    fs.writeFileSync(projectReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    return pcheck();
  };
  const receipt = readJson(projectReceiptPath);
  receipt.bindings = {};
  let checked = reseal(receipt);
  assert.strictEqual(checked.ok, false);
  assert.match(checked.errors.join('\n'), /aliases disagree|binding/i);

  const restored = readJson(projectReceiptPath);
  restored.bindings = restored.hostBindings;
  restored.bindingPaths.windsurf = [{ path: '.windsurf/skills/dhpk-sample', target: '../../.agents/skills/dhpk-sample' }];
  checked = reseal(restored);
  assert.strictEqual(checked.ok, false);
  assert.match(checked.errors.join('\n'), /unsupported Host binding paths|binding/i);
});

scenario('removing one Host binding preserves shared content for the remaining Host', ({ projectRoot, pmat, projectReceiptPath }) => {
  pmat(HOSTS_CC);
  pmat({ requestedHosts: ['codex'], allowCanonicalChanges: true });
  assert.strictEqual(exists(projectRoot, '.claude', 'skills', 'dhpk-sample'), false);
  assert.strictEqual(exists(projectRoot, '.agents', 'skills', 'dhpk-sample', 'SKILL.md'), true);
  const receipt = readJson(projectReceiptPath);
  assert.deepStrictEqual(Object.keys(receipt.hostBindings), ['codex']);
  assert.strictEqual(receipt.bindingPaths.claude, undefined);
});

scenario('legacy project output is reported as legacy-unbound until explicit adoption', ({ root, projectRoot, pmat, pcheck }) => {
  const oldRoot = path.join(root, '.agents', 'skills');
  materializeAgentsSkillsProjection({ root, inventory: fixtureInventory(), outDir: oldRoot });
  fs.mkdirSync(path.join(projectRoot, '.agents'), { recursive: true });
  fs.cpSync(oldRoot, path.join(projectRoot, '.agents', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, '.claude', 'skills'), { recursive: true });
  fs.symlinkSync('../../.agents/skills/dhpk-sample', path.join(projectRoot, '.claude', 'skills', 'dhpk-sample'), 'dir');
  const observed = pcheck();
  assert.strictEqual(observed.ok, false);
  assert.strictEqual(observed.classification, 'LEGACY_UNBOUND');
  assert.match(observed.errors.join('\n'), /legacy-unbound|adopt|repair/i);

  const adopted = pmat({ requestedHosts: ['claude'], adopt: true, allowCanonicalChanges: true });
  assert.strictEqual(adopted.receipt.legacyUnbound, undefined);
  assert.strictEqual(adopted.receipt.hostBindings.claude.discovery.adapterId, 'claude-project-discovery');
  assert.strictEqual(pcheck().ok, true);
});

scenario('provider-shaped projection rejects an AGY directory binding before publication', ({ root, pmat, projectReceiptPath }) => {
  const inventory = projectInventory();
  inventory.project_agent_projection.hosts.agy.shape = 'project-skill-directory';
  assert.throws(() => pmat({ sourceRoot: root, inventory, requestedHosts: ['agy'] }), /AGY.*direct-file|provider.*shape|incompatible/i);
  assert.strictEqual(fs.existsSync(projectReceiptPath), false);
});

// Declares a supporting asset 'policy' for the sample skill and returns the inventory.
function supportingAssetInventory(root, content) {
  const inventory = projectInventory();
  write(path.join(root, 'shared', 'policy.md'), content);
  inventory.supporting_assets = [{ id: 'policy', canonical_source: 'shared/policy.md', destination: 'support/policy.md' }];
  inventory.project_agent_projection.dependencies.sample = { supporting_asset_ids: ['policy'] };
  return inventory;
}

scenario('relocatable projection materializes declared supporting assets into the owned artifact', ({ root, projectRoot, pmat }) => {
  pmat({ inventory: supportingAssetInventory(root, '# Supporting policy\n') });
  assert.strictEqual(read(projectRoot, '.agents', 'skills', 'support', 'policy.md'), '# Supporting policy\n');
});

scenario('relocatable projection rejects secrets in supporting assets before publication', ({ root, projectRoot, pmat, projectReceiptPath }) => {
  assert.throws(() => pmat({ inventory: supportingAssetInventory(root, 'api_key=0123456789abcdef\n') }), /secret/i);
  assert.strictEqual(fs.existsSync(projectReceiptPath), false);
  assert.strictEqual(exists(projectRoot, '.agents', 'skills', 'support', 'policy.md'), false);
});

scenario('relocatable projection keeps its lifecycle receipt outside the managed root', ({ projectRoot, pmat }) => {
  const inventory = projectInventory();
  inventory.project_agent_projection.receipt = '.agents/skills/.dhpk-installed.json';
  assert.throws(() => pmat({ inventory }), /outside the managed root|receipt/i);
  assert.strictEqual(exists(projectRoot, '.agents', 'skills', 'dhpk-sample', 'SKILL.md'), false);
});

scenario('relocatable updates preserve foreign content and refuse changed managed files', ({ projectRoot, pmat }) => {
  pmat();
  const outputRoot = path.join(projectRoot, '.agents', 'skills');
  write(path.join(outputRoot, 'foreign', 'README.md'), '# User-owned\n');
  pmat();
  assert.strictEqual(read(outputRoot, 'foreign', 'README.md'), '# User-owned\n');
  fs.appendFileSync(path.join(outputRoot, 'dhpk-sample.md'), '\n# Local edit\n');
  assert.throws(() => pmat(), /modified|fingerprint|ownership/i);
  assert.match(read(outputRoot, 'dhpk-sample.md'), /# Local edit/);
});

scenario('relocatable update keeps a durable rollback and uninstall removes only unchanged owned files', ({ root, projectRoot, pmat, projectReceiptPath }) => {
  pmat();
  const outputRoot = path.join(projectRoot, '.agents', 'skills');
  write(path.join(outputRoot, 'foreign', 'keep.md'), '# Keep me\n');
  write(path.join(root, ...GUIDE), '# Updated guide\n');
  pmat({ allowCanonicalChanges: true });
  assert.strictEqual(read(outputRoot, 'dhpk-sample', 'references', 'guide.md'), '# Updated guide\n');

  const rolledBack = rollbackAgentsSkillsProjection({ projectRoot });
  assert.strictEqual(rolledBack.ok, true, rolledBack.error && rolledBack.error.message);
  assert.strictEqual(read(outputRoot, 'dhpk-sample', 'references', 'guide.md'), '# Guide\n');
  const claudeBinding = path.join(projectRoot, '.claude', 'skills', 'dhpk-sample');
  assert.strictEqual(fs.lstatSync(claudeBinding).isSymbolicLink(), true);
  assert.strictEqual(fs.readlinkSync(claudeBinding), CLAUDE_ADAPTER_TARGET);

  const removed = uninstallAgentsSkillsProjection({ projectRoot });
  assert.strictEqual(removed.ok, true, removed.error && removed.error.message);
  assert.strictEqual(fs.existsSync(projectReceiptPath), false);
  assert.strictEqual(exists(outputRoot, 'dhpk-sample', 'SKILL.md'), false);
  assert.strictEqual(fs.existsSync(claudeBinding), false);
  assert.strictEqual(read(outputRoot, 'foreign', 'keep.md'), '# Keep me\n');
});

test('agents-skills plan entries name the agents-skills surface as owner (#1249)', () => {
  const entries = agentsSkillsPlanEntries([
    { path: 'dhpk-portable/SKILL.md', source: 'skills', content: Buffer.from('# Portable\n'), mode: 0o644 },
  ]);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].owner, 'agents-skills');
  assert.strictEqual(entries[0].stableId, 'agents-skills:dhpk-portable/SKILL.md');
  assert.strictEqual(entries[0].destination, 'dhpk-portable/SKILL.md');
  assert.strictEqual(entries[0].symlinkPolicy, 'forbid');
});

// ---------------------------------------------------------------------------
// #1343: carried and legacy-released content is captured as one planned
// snapshot, checked against the receipt, and re-verified before activation.
// Evidence is synthetic filesystem only; drift is injected by a process-local
// wrapper that runs immediately before the session activates.
// ---------------------------------------------------------------------------

function withDriftBeforeActivation(drift, body) {
  const original = ProjectionArtifactStore.prototype.begin;
  ProjectionArtifactStore.prototype.begin = function begin(...args) {
    const session = original.apply(this, args);
    const activate = session.activate;
    session.activate = (...activateArgs) => {
      drift();
      return activate(...activateArgs);
    };
    return session;
  };
  try {
    return body();
  } finally {
    ProjectionArtifactStore.prototype.begin = original;
  }
}

const CARRIED_FILES = ['dhpk-other/SKILL.md', 'dhpk-other.md'];
const mode = (...parts) => fs.statSync(path.join(...parts)).mode & 0o7777;

// kind: 'modern' keeps the tree-merkle-v1 receipt; 'legacy' downgrades it to the
// qualifying marker-less 1.1.0 receipt. Both then deselect dhpk-other.
function carriedDriftCase(kind, drift) {
  inScenario(({ root, outDir, tmp, mat }) => {
    const outside = tmp('dhpk-agents-skills-outside-');
    mat({ inventory: twoSkillInventory() });
    if (kind === 'legacy') downgradeReceipt(outDir);
    let after = null;
    assert.throws(() => withDriftBeforeActivation(() => {
      drift({ outDir, outside });
      after = treeWithModes(outDir);
    }, () => mat(DESELECT)), /OWNERSHIP_REFUSED/);
    assert.ok(after, 'drift must have been injected');
    assert.deepStrictEqual(treeWithModes(outDir), after, 'active tree and receipt stay exactly as they were at refusal');
    assert.deepStrictEqual(fs.readdirSync(path.join(root, '.agents')), ['skills'], 'no stage or backup may remain');
  }, makeTwoSkillFixture);
}

const DRIFTS = {
  'content modified': ({ outDir }) => fs.writeFileSync(path.join(outDir, 'dhpk-other', 'SKILL.md'), '# user edit\n'),
  'mode changed': ({ outDir }) => fs.chmodSync(path.join(outDir, 'dhpk-other', 'SKILL.md'), 0o600),
  'file removed': ({ outDir }) => fs.rmSync(path.join(outDir, 'dhpk-other.md')),
  'file added in carried entry': ({ outDir }) => write(path.join(outDir, 'dhpk-other', 'extra.md'), '# added\n'),
  'file replaced by symlink': ({ outDir, outside }) => {
    const target = path.join(outside, 'target.md');
    fs.writeFileSync(target, fs.readFileSync(path.join(outDir, 'dhpk-other.md')));
    fs.rmSync(path.join(outDir, 'dhpk-other.md'));
    fs.symlinkSync(target, path.join(outDir, 'dhpk-other.md'));
  },
};

for (const kind of ['modern', 'legacy']) {
  for (const [label, drift] of Object.entries(DRIFTS)) {
    test(`a ${kind} carried entry whose file is ${label} after planning is refused and the tree is unchanged`, () => carriedDriftCase(kind, drift));
  }
}

twoSkill('a modern carried file that does not match its receipt fingerprint is refused before planning completes', ({ root, outDir, mat }) => {
  mat();
  fs.writeFileSync(path.join(outDir, 'dhpk-other', 'SKILL.md'), '# edited before the update\n');
  fs.chmodSync(path.join(outDir, 'dhpk-other.md'), 0o600);
  const before = treeWithModes(outDir);
  assert.throws(() => mat(DESELECT), /OWNERSHIP_REFUSED.*dhpk-other\/SKILL\.md/);
  assert.deepStrictEqual(treeWithModes(outDir), before);
  assert.deepStrictEqual(fs.readdirSync(path.join(root, '.agents')), ['skills']);
});

twoSkill('a stable modern carried entry is preserved with bytes, modes and receipt fingerprints that agree', ({ outDir, mat, readReceipt }) => {
  mat();
  const carriedBefore = CARRIED_FILES.map((relative) => [relative, read(outDir, relative), mode(outDir, relative)]);
  noCarriedRelease(mat(DESELECT));
  const receipt = readReceipt();
  for (const [relative, content, fileMode] of carriedBefore) {
    assert.strictEqual(read(outDir, relative), content, relative);
    assert.strictEqual(mode(outDir, relative), fileMode, relative);
    assert.ok(receipt.managedPaths.includes(relative), relative);
  }
  for (const relative of receipt.managedPaths) {
    const actual = sha(fs.readFileSync(path.join(outDir, relative)));
    assert.strictEqual(receipt.generatedFingerprints[relative], actual, `fingerprint must match bytes: ${relative}`);
  }
});

twoSkill('a stable qualifying legacy entry is still released with its bytes and modes preserved', ({ outDir, mat, readReceipt }) => {
  mat();
  fs.chmodSync(path.join(outDir, 'dhpk-other.md'), 0o600);
  downgradeReceipt(outDir);
  const carried = () => treeWithModes(outDir).filter(([relative]) => relative.startsWith('dhpk-other'));
  const before = carried();
  const result = withDriftBeforeActivation(() => {}, () => mat(DESELECT));
  assert.deepStrictEqual(result.released.map((entry) => entry.name), ['dhpk-other']);
  assert.deepStrictEqual(carried(), before);
  assert.ok(readReceipt().managedPaths.every((relative) => !relative.startsWith('dhpk-other')));
});

test('deriveProjectionRoots resolves source override, project root, and default projection directory', () => {
  const repo = path.join(os.tmpdir(), 'dhpk-roots-repo');
  const source = path.join(os.tmpdir(), 'dhpk-roots-source');
  const project = path.join(os.tmpdir(), 'dhpk-roots-project');
  assert.deepStrictEqual(deriveProjectionRoots({ repoRoot: repo }), { root: repo, projectRoot: null, outDir: path.join(repo, '.agents', 'skills') });
  assert.deepStrictEqual(deriveProjectionRoots({ repoRoot: repo, sourceRoot: source, projectRoot: project }), { root: source, projectRoot: project, outDir: null });
  assert.deepStrictEqual(
    deriveProjectionRoots({ repoRoot: repo, projectRoot: project, outDir: 'relative-out' }),
    { root: repo, projectRoot: project, outDir: path.resolve('relative-out') },
  );
});

run('agents-skills-compatibility');
