'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, run, assert } = require('./_lib/tinytest');
const {
  materializeAgentsSkillsProjection,
  validateAgentsSkillsProjection,
  agentsSkillsOwnership,
  planUnmanagedSkillEntries,
  reservedNamePredicate,
  RECEIPT_NAME,
} = require('../scripts/lib/agents-skills-package');

const INVENTORY = Object.freeze({
  schema: 'dhpk.distribution-inventory.v2',
  skills: [{ id: 'sample', name: 'dhpk-sample', path: 'skills/dhpk-sample', lifecycle: 'promoted', surfaces: ['agent-plugin'] }],
  surface_membership: { 'agent-plugin': ['sample'] },
});

// Observed from the in-checkout writer for the fixture below. Only the receipt row
// moved with the tree-merkle-v1 change: re-expressing it with generator 1.0.0, no
// fingerprint_algorithm and the legacy sourceFingerprint reproduces the pre-change
// digest e86fbf71...0acddc714 exactly.
const GOLDEN = Object.freeze([
  ['.dhpk-projection.json', '644', '252e1c2cee5a1244fb5cb416cfd74f16dc56de4727bee8cc323dacad14f56511'],
  ['dhpk-sample.md', '644', 'd2a4acb7b734746e69c41ddd52d0ada32ca4141459b933903255a30a4d9568b1'],
  ['dhpk-sample/SKILL.md', '644', 'e3468725b8222a9c841d9b9de8c5013b36da94b2f74fabd101d3978b37004e2b'],
  ['dhpk-sample/references/guide.md', '644', 'bc553ffe57e544498b12a9865dbf3abc2004c474e349c52c378eaa402287424b'],
  ['dhpk-sample/scripts/check.sh', '755', 'a8076d3d28d21e02012b20eaf7dbf75409a6277134439025f282e368e3305abf'],
]);
const golden = () => GOLDEN.map((row) => [...row]);
const FOREIGN_PATHS = ['gitnexus-cli/SKILL.md', 'gitnexus-cli/scripts/run.sh', 'notes.md'];

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode === undefined ? undefined : { mode });
}

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agents-store-'));
  write(path.join(root, 'skills/dhpk-sample/SKILL.md'), ['---', 'name: dhpk-sample', "description: 'A portable sample skill.'", '---', '# Sample skill', '', 'Use the reference at [guide](references/guide.md).', ''].join('\n'));
  write(path.join(root, 'skills/dhpk-sample/references/guide.md'), '# Guide\n');
  write(path.join(root, 'skills/dhpk-sample/scripts/check.sh'), '#!/bin/sh\n', 0o755);
  fs.chmodSync(path.join(root, 'skills/dhpk-sample/scripts/check.sh'), 0o755);
  return root;
}

// Runs fn(root, outDir[, outside]) in a scratch checkout and always removes it.
function withRoot(fn, withOutside = false) {
  const root = makeRoot();
  const outside = withOutside ? fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agents-store-outside-')) : null;
  try {
    return fn(root, path.join(root, '.agents', 'skills'), outside);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (outside) fs.rmSync(outside, { recursive: true, force: true });
  }
}

const byPath = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function walkRows(directory, rowFor) {
  const rows = [];
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const row = rowFor(entry, full, relative);
      if (row) rows.push(row);
      else if (entry.isDirectory()) walk(full, relative);
    }
  };
  walk(directory, '');
  return rows.sort(byPath);
}

const tree = (directory) => walkRows(directory, (entry, full, relative) => (entry.isDirectory() ? null : [relative, (fs.statSync(full).mode & 0o7777).toString(8), sha(fs.readFileSync(full))]));
const lstatSnapshot = (directory) =>
  walkRows(directory, (entry, full, relative) => {
    if (entry.isSymbolicLink()) return [relative, 'symlink', fs.readlinkSync(full)];
    return entry.isDirectory() ? null : [relative, 'file', sha(fs.readFileSync(full))];
  });

const materialize = (root, outDir) => materializeAgentsSkillsProjection({ root, inventory: INVENTORY, outDir });
const init = (root, outDir, extra = {}) => materializeAgentsSkillsProjection({ root, inventory: INVENTORY, outDir, ...extra });
const assertAgentsOnlySkills = (root, label) => assert.deepStrictEqual(fs.readdirSync(path.join(root, '.agents')), ['skills'], label);
const names = (outDir) => fs.readdirSync(outDir, { recursive: true }).sort();
const snapshot = (outDir) => ({ rows: tree(outDir), names: names(outDir) });
const rowsFor = (outDir, paths) => tree(outDir).filter((row) => new Set(paths).has(row[0]));
const sortedRows = (rows) => rows.slice().sort(byPath);
const readReceipt = (outDir) => JSON.parse(fs.readFileSync(path.join(outDir, RECEIPT_NAME), 'utf8'));
const ownedSet = (outDir) => new Set([...readReceipt(outDir).managedPaths, RECEIPT_NAME]);
const validate = (root, outDir, inventory = INVENTORY) => validateAgentsSkillsProjection({ root, inventory, outDir });

function seedForeign(outDir) {
  write(path.join(outDir, 'gitnexus-cli', 'SKILL.md'), '# third-party skill\n');
  write(path.join(outDir, 'gitnexus-cli', 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', 0o755);
  fs.chmodSync(path.join(outDir, 'gitnexus-cli', 'scripts', 'run.sh'), 0o755);
  write(path.join(outDir, 'notes.md'), '# my notes\n');
}

function secondSkillInventory() {
  return {
    schema: INVENTORY.schema,
    skills: [...INVENTORY.skills, { id: 'extra', name: 'dhpk-extra', path: 'skills/dhpk-extra', lifecycle: 'promoted', surfaces: ['agent-plugin'] }],
    surface_membership: { 'agent-plugin': ['sample', 'extra'] },
  };
}

function addExtraSkill(root) {
  write(path.join(root, 'skills/dhpk-extra/SKILL.md'), ['---', 'name: dhpk-extra', "description: 'An extra skill.'", '---', '# Extra', ''].join('\n'));
}

const renamedInventory = () => ({
  schema: INVENTORY.schema,
  skills: [{ id: 'sample', name: 'sample-renamed', path: 'skills/sample-renamed', lifecycle: 'promoted', surfaces: ['agent-plugin'] }],
  surface_membership: { 'agent-plugin': ['sample'] },
  renamed_skill_names: [{ id: 'sample', oldName: 'dhpk-sample', oldPath: 'skills/dhpk-sample', newName: 'sample-renamed', newPath: 'skills/sample-renamed' }],
});

function renameSampleSource(root) {
  fs.renameSync(path.join(root, 'skills/dhpk-sample'), path.join(root, 'skills/sample-renamed'));
  const sourceSkill = path.join(root, 'skills/sample-renamed/SKILL.md');
  fs.writeFileSync(sourceSkill, fs.readFileSync(sourceSkill, 'utf8').replace('name: dhpk-sample', 'name: sample-renamed'));
}

const renamedOptions = (root, outDir) => ({ root, inventory: renamedInventory(), outDir, allowCanonicalChanges: true });

const linkDir = (outDir, target) => fs.symlinkSync(path.dirname(target), path.join(outDir, 'linked-dir'));
const linkFile = (outDir, target) => fs.symlinkSync(target, path.join(outDir, 'linked.md'));

test('in-checkout publication is byte- and mode-identical to the characterized output', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    assert.deepStrictEqual(tree(outDir), golden());
    assert.deepStrictEqual(fs.readdirSync(path.join(root, '.agents')), ['skills'], 'no stage, backup, or journal may remain');
    assert.strictEqual(validate(root, outDir).ok, true);
  });
});

test('republishing replaces the whole tree and stays identical', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    materialize(root, outDir);
    assert.deepStrictEqual(tree(outDir), golden());
    assertAgentsOnlySkills(root);
  });
});

test('an unlisted file inside a managed skill directory is refused with OWNERSHIP_REFUSED and the tree is unchanged', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    write(path.join(outDir, 'dhpk-sample', 'user-notes.md'), '# mine\n');
    const before = tree(outDir);
    assert.throws(() => materialize(root, outDir), /OWNERSHIP_REFUSED/);
    assert.deepStrictEqual(tree(outDir), before);
    assertAgentsOnlySkills(root);
  });
});

// #1337: unmanaged top-level entries are carried through the staged tree.

test('unmanaged skill directories and files survive with identical bytes and modes, and the receipt is unchanged', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    seedForeign(outDir);
    const foreignBefore = rowsFor(outDir, FOREIGN_PATHS);
    assert.strictEqual(foreignBefore.length, 3);
    assert.strictEqual(foreignBefore.find((row) => row[0].endsWith('run.sh'))[1], '755');

    const result = materialize(root, outDir);
    assert.deepStrictEqual(result.preservedUnmanaged, ['gitnexus-cli', 'notes.md']);
    assert.deepStrictEqual(tree(outDir), sortedRows([...golden(), ...foreignBefore]));
    assert.ok(!JSON.stringify(result.receipt).includes('gitnexus'));
    assert.ok(!fs.readFileSync(path.join(outDir, RECEIPT_NAME), 'utf8').includes('notes.md'));
    assertAgentsOnlySkills(root, 'no stage or backup may remain');
    assert.strictEqual(validate(root, outDir).ok, true);

    const afterFirst = tree(outDir);
    const second = materialize(root, outDir);
    assert.deepStrictEqual(second.preservedUnmanaged, ['gitnexus-cli', 'notes.md']);
    assert.deepStrictEqual(tree(outDir), afterFirst, 'a second run is idempotent');
    assertAgentsOnlySkills(root);
  });
});

test('a run without unmanaged entries reports an empty preservedUnmanaged list', () => {
  withRoot((root, outDir) => {
    assert.deepStrictEqual(materialize(root, outDir).preservedUnmanaged, []);
    assert.deepStrictEqual(materialize(root, outDir).preservedUnmanaged, []);
  });
});

test('python cache files and dotfiles under unmanaged entries are preserved; empty unmanaged directories are dropped', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    write(path.join(outDir, 'third', '__pycache__', 'x.cpython-312.pyc'), Buffer.from([0, 1, 2, 3, 255]));
    write(path.join(outDir, 'third', 'tool.pyc'), 'raw');
    write(path.join(outDir, '.hidden-note'), 'dot\n');
    fs.mkdirSync(path.join(outDir, 'empty-dir', 'nested-empty'), { recursive: true });
    const keep = ['third/__pycache__/x.cpython-312.pyc', 'third/tool.pyc', '.hidden-note'];
    const before = rowsFor(outDir, keep);
    assert.strictEqual(before.length, 3);

    const result = materialize(root, outDir);
    assert.deepStrictEqual(rowsFor(outDir, keep), before);
    assert.deepStrictEqual(result.preservedUnmanaged, ['.hidden-note', 'third']);
    assert.strictEqual(fs.existsSync(path.join(outDir, 'empty-dir')), false, 'empty unmanaged directories are not carried');
    assertAgentsOnlySkills(root);
  });
});

test('a newly selected skill colliding with an unmanaged directory or file of the same name is refused and the tree is unchanged', () => {
  for (const collision of [['dhpk-extra', 'SKILL.md'], ['dhpk-extra.md']]) {
    withRoot((root, outDir) => {
      materialize(root, outDir);
      addExtraSkill(root);
      write(path.join(outDir, ...collision), '# third-party\n');
      seedForeign(outDir);
      const before = tree(outDir);
      assert.throws(() => materializeAgentsSkillsProjection({ root, inventory: secondSkillInventory(), outDir }), /OWNERSHIP_REFUSED/, collision.join('/'));
      assert.deepStrictEqual(tree(outDir), before);
      assertAgentsOnlySkills(root);
    });
  }
});

const nestedThird = (outDir, target) => {
  write(path.join(outDir, 'third', 'ok.md'), '# ok\n');
  fs.symlinkSync(target, path.join(outDir, 'third', 'link.md'));
};

test('an unmanaged top-level symlink or nested symlink is refused and its target is untouched', () => {
  const cases = { 'top-level directory symlink': linkDir, 'top-level file symlink': linkFile, 'nested symlink': nestedThird };
  for (const [label, seed] of Object.entries(cases)) {
    withRoot((root, outDir, outside) => {
      materialize(root, outDir);
      const target = path.join(outside, 'target.md');
      write(target, '# outside\n');
      seed(outDir, target);
      const before = names(outDir);
      assert.throws(() => materialize(root, outDir), /symlink/i, label);
      assert.deepStrictEqual(names(outDir), before, label);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), '# outside\n', label);
      assertAgentsOnlySkills(root, label);
    }, true);
  }
});

test('a refused unmanaged symlink names its path and scope, keeps a stable code, and gives recovery guidance', () => {
  const cases = {
    'top-level directory symlink': { seed: linkDir, relative: 'linked-dir', scope: /top-level entry/i },
    'top-level file symlink': { seed: linkFile, relative: 'linked.md', scope: /top-level entry/i },
    'nested symlink': { seed: nestedThird, relative: 'third/link.md', scope: /nested path/i },
  };
  for (const [label, spec] of Object.entries(cases)) {
    withRoot((root, outDir, outside) => {
      materialize(root, outDir);
      const target = path.join(outside, 'target.md');
      write(target, '# outside\n');
      spec.seed(outDir, target);
      const before = lstatSnapshot(outDir);
      const receiptBefore = fs.readFileSync(path.join(outDir, RECEIPT_NAME));
      let failure = null;
      try {
        materialize(root, outDir);
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, `${label}: refused`);
      assert.match(failure.message, /UNMANAGED_SYMLINK/, `${label}: stable code`);
      assert.ok(failure.message.includes(spec.relative), `${label}: relative path`);
      assert.match(failure.message, spec.scope, `${label}: scope`);
      assert.match(failure.message, /real directory copy/i, `${label}: copy guidance`);
      assert.match(failure.message, /outside `?\.agents\/skills`?/i, `${label}: move-outside guidance`);
      assert.match(failure.message, /restore/i, `${label}: restore guidance`);
      assert.doesNotMatch(failure.message, /dereference|delete it automatically|--force/i, `${label}: no automatic fix`);
      assert.deepStrictEqual(lstatSnapshot(outDir), before, `${label}: tree unchanged`);
      assert.ok(fs.readFileSync(path.join(outDir, RECEIPT_NAME)).equals(receiptBefore), `${label}: receipt unchanged`);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), '# outside\n', `${label}: target untouched`);
    }, true);
  }
});

test('an unmanaged entry with an unsafe name is refused before staging', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    write(path.join(outDir, 'C:evil.md'), 'x\n');
    const before = tree(outDir);
    assert.throws(() => materialize(root, outDir), /escapes the projection root|unmanaged/i);
    assert.deepStrictEqual(tree(outDir), before);
    assertAgentsOnlySkills(root);
  });
});

test('the activation verifier refuses when an unmanaged file is modified, added, removed, or re-moded after planning', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    write(path.join(outDir, 'third', 'a.txt'), 'a\n');
    write(path.join(outDir, 'third', 'b.txt'), 'b\n');
    const owned = ownedSet(outDir);
    const isReserved = reservedNamePredicate(['dhpk-sample']);
    const plan = planUnmanagedSkillEntries(outDir, isReserved);
    assert.deepStrictEqual([...plan.files.keys()].sort(), ['third/a.txt', 'third/b.txt']);
    const verify = () => agentsSkillsOwnership(owned, { isReserved, files: plan.files }).verify(outDir);
    assert.strictEqual(verify().ok, true);

    fs.writeFileSync(path.join(outDir, 'third', 'a.txt'), 'changed\n');
    assert.strictEqual(verify().ok, false, 'modified');
    fs.writeFileSync(path.join(outDir, 'third', 'a.txt'), 'a\n');
    assert.strictEqual(verify().ok, true);

    fs.chmodSync(path.join(outDir, 'third', 'a.txt'), 0o600);
    assert.strictEqual(verify().ok, false, 're-moded');
    fs.chmodSync(path.join(outDir, 'third', 'a.txt'), 0o644);
    assert.strictEqual(verify().ok, true);

    write(path.join(outDir, 'third', 'c.txt'), 'c\n');
    assert.strictEqual(verify().ok, false, 'added');
    fs.rmSync(path.join(outDir, 'third', 'c.txt'));
    write(path.join(outDir, 'brand-new.md'), 'new\n');
    assert.strictEqual(verify().ok, false, 'added at top level');
    fs.rmSync(path.join(outDir, 'brand-new.md'));
    assert.strictEqual(verify().ok, true);

    fs.rmSync(path.join(outDir, 'third', 'b.txt'));
    const removed = verify();
    assert.strictEqual(removed.ok, false, 'removed');
    assert.match(removed.message, /third\/b\.txt/);
  });
});

test('the activation verifier still refuses an unowned file at a reserved name and a missing receipt', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    const owned = ownedSet(outDir);
    const unmanaged = { isReserved: reservedNamePredicate(['dhpk-sample']), files: new Map() };
    write(path.join(outDir, 'dhpk-sample', 'extra.md'), 'x\n');
    assert.strictEqual(agentsSkillsOwnership(owned, unmanaged).verify(outDir).ok, false);
    fs.rmSync(path.join(outDir, 'dhpk-sample', 'extra.md'));
    fs.rmSync(path.join(outDir, RECEIPT_NAME));
    assert.strictEqual(agentsSkillsOwnership(owned, unmanaged).verify(outDir).code, 'NO_OWNER_RECEIPT');
  });
});

test('the unmanaged walk shares one traversal budget and refuses on overflow', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    for (let index = 0; index < 5; index += 1) write(path.join(outDir, `third-${index}`, 'f.txt'), `${index}\n`);
    assert.throws(
      () => planUnmanagedSkillEntries(outDir, reservedNamePredicate(['dhpk-sample']), { maxFiles: 3 }),
      /maximum fingerprint file count \(3\) exceeded/,
    );
  });
});

test('a rename whose new name collides with an unmanaged entry is refused and the tree is unchanged', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    renameSampleSource(root);
    write(path.join(outDir, 'sample-renamed', 'third.md'), '# third-party at the new name\n');
    const before = tree(outDir);
    assert.throws(() => materializeAgentsSkillsProjection(renamedOptions(root, outDir)), /OWNERSHIP_REFUSED/);
    assert.deepStrictEqual(tree(outDir), before);
    assertAgentsOnlySkills(root);
  });
});

test('validation reports an unmanaged entry at a reserved name but tolerates other unmanaged entries', () => {
  withRoot((root, outDir) => {
    const inventory = { ...INVENTORY, retired_skills: [{ id: 'old', name: 'dhpk-old', canonicalPath: 'skills/dhpk-old' }] };
    materialize(root, outDir);
    seedForeign(outDir);
    assert.strictEqual(validate(root, outDir, inventory).ok, true);

    write(path.join(outDir, 'dhpk-old.md'), '# stray shim\n');
    const shim = validate(root, outDir, inventory);
    assert.strictEqual(shim.ok, false);
    assert.ok(shim.errors.some((error) => /dhpk-old\.md/.test(error)), shim.errors.join('; '));
    fs.rmSync(path.join(outDir, 'dhpk-old.md'));

    write(path.join(outDir, 'dhpk-old', 'SKILL.md'), '# stray dir\n');
    const dir = validate(root, outDir, inventory);
    assert.strictEqual(dir.ok, false);
    assert.ok(dir.errors.some((error) => /dhpk-old\/SKILL\.md/.test(error)), dir.errors.join('; '));
  });
});

test('after a rename, a user directory at the old name is tolerated by both the writer and the validator', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    renameSampleSource(root);
    materializeAgentsSkillsProjection(renamedOptions(root, outDir));
    write(path.join(outDir, 'dhpk-sample', 'third.md'), '# user dir at the old name\n');
    assert.strictEqual(validate(root, outDir, renamedInventory()).ok, true);
    const result = materializeAgentsSkillsProjection(renamedOptions(root, outDir));
    assert.deepStrictEqual(result.preservedUnmanaged, ['dhpk-sample']);
    assert.strictEqual(fs.readFileSync(path.join(outDir, 'dhpk-sample', 'third.md'), 'utf8'), '# user dir at the old name\n');
  });
});

test('validation tolerates a symlink inside a foreign skill and a foreign top-level symlink', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    seedForeign(outDir);
    const foreignDir = fs.readdirSync(outDir, { withFileTypes: true }).find((entry) => entry.isDirectory() && entry.name !== 'dhpk-sample');
    assert.ok(foreignDir, 'seedForeign must create a foreign skill directory');
    fs.symlinkSync(root, path.join(outDir, foreignDir.name, 'link-inside'));
    assert.strictEqual(validate(root, outDir).ok, true);

    fs.symlinkSync(root, path.join(outDir, 'foreign-top-link'));
    const result = validate(root, outDir);
    assert.strictEqual(result.ok, true, result.errors.join('; '));

    // A symlink at a reserved name is still an error.
    fs.rmSync(path.join(outDir, 'dhpk-sample.md'));
    fs.symlinkSync(root, path.join(outDir, 'dhpk-sample.md'));
    assert.strictEqual(validate(root, outDir).ok, false);
  });
});

test('a non-empty tree without a receipt is refused and left untouched', () => {
  withRoot((root, outDir) => {
    write(path.join(outDir, 'foreign.md'), '# foreign\n');
    assert.throws(() => materialize(root, outDir), /OWNERSHIP_REFUSED/);
    assert.deepStrictEqual(fs.readdirSync(outDir), ['foreign.md']);
  });
});

test('a pre-created empty output directory publishes normally', () => {
  withRoot((root, outDir) => {
    fs.mkdirSync(outDir, { recursive: true });
    materialize(root, outDir);
    assert.deepStrictEqual(tree(outDir), golden());
  });
});

test('the writer carries no private journal, backup, or atomic-json helper', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'agents-skills-package.js'), 'utf8');
  for (const pattern of [/writeAtomicJson/, /transactionPathFor/, /recoverProjectionTransaction/, /agents-skills-backup-/, /agents-skills-build-/, /dhpk\.agents-skills-transaction/]) {
    assert.ok(!pattern.test(source), `legacy private transaction remnant: ${pattern}`);
  }
});

test('the activation verifier refuses preserved content that was modified, re-moded, removed, or replaced by a symlink after planning', () => {
  withRoot((root, outDir, outside) => {
    materialize(root, outDir);
    const owned = ownedSet(outDir);
    const isReserved = reservedNamePredicate(['dhpk-sample']);
    const target = 'dhpk-sample/references/guide.md';
    const planned = new Map([[target, { digest: sha(fs.readFileSync(path.join(outDir, target))), mode: fs.statSync(path.join(outDir, target)).mode & 0o7777 }]]);
    const verify = () => agentsSkillsOwnership(owned, { isReserved, files: new Map() }, planned).verify(outDir);
    assert.strictEqual(verify().ok, true);

    fs.writeFileSync(path.join(outDir, target), 'changed\n');
    assert.strictEqual(verify().ok, false, 'modified');
    fs.writeFileSync(path.join(outDir, target), '# Guide\n');
    assert.strictEqual(verify().ok, true);

    fs.chmodSync(path.join(outDir, target), 0o600);
    assert.strictEqual(verify().ok, false, 're-moded');
    fs.chmodSync(path.join(outDir, target), 0o644);
    assert.strictEqual(verify().ok, true);

    const outsideFile = path.join(outside, 'target.md');
    fs.writeFileSync(outsideFile, '# Guide\n');
    fs.rmSync(path.join(outDir, target));
    fs.symlinkSync(outsideFile, path.join(outDir, target));
    assert.strictEqual(verify().ok, false, 'replaced by symlink');
    fs.rmSync(path.join(outDir, target));
    const removed = verify();
    assert.strictEqual(removed.ok, false, 'removed');
    assert.match(removed.message, /guide\.md/);
  }, true);
});

// #1353: reserved names are compared after NFC + locale-independent lowercase,
// on every Host. Synthetic evidence on a case-sensitive filesystem.

function refuseCaseCollision(setup, runCase, pattern, label) {
  withRoot((root, outDir) => {
    const context = setup(root, outDir) || {};
    seedForeign(outDir);
    const before = tree(outDir);
    assert.throws(() => runCase(root, outDir, context), pattern, label);
    assert.deepStrictEqual(tree(outDir), before, `${label}: tree and receipt unchanged`);
    assertAgentsOnlySkills(root, `${label}: no stage remains`);
  });
}

const collisionOf = (given, reserved) => new RegExp(`OWNERSHIP_REFUSED[^]*"${given}"[^]*"${reserved}"`);
const seedThenWrite = (relative) => (root, outDir) => {
  materialize(root, outDir);
  write(path.join(outDir, relative), '# user\n');
};

test('a case-variant directory of a selected skill is refused naming both names, tree and receipt unchanged', () => {
  refuseCaseCollision(seedThenWrite('Dhpk-Sample/SKILL.md'), materialize, collisionOf('Dhpk-Sample', 'dhpk-sample'), 'selected directory');
});

test('a case-variant shim file of a selected skill is refused, including an upper-case .MD suffix', () => {
  for (const name of ['Dhpk-Sample.md', 'DHPK-SAMPLE.MD']) {
    refuseCaseCollision(seedThenWrite(name), materialize, collisionOf(name, 'dhpk-sample'), name);
  }
});

test('a case-variant directory of a carried skill is refused', () => {
  refuseCaseCollision(
    (root, outDir) => {
      addExtraSkill(root);
      materializeAgentsSkillsProjection({ root, inventory: secondSkillInventory(), outDir });
      write(path.join(outDir, 'Dhpk-Extra', 'SKILL.md'), '# user\n');
    },
    materialize,
    collisionOf('Dhpk-Extra', 'dhpk-extra'),
    'carried',
  );
});

test('a case-variant entry at a renamed-from name is refused', () => {
  refuseCaseCollision(
    (root, outDir) => {
      materialize(root, outDir);
      renameSampleSource(root);
      write(path.join(outDir, 'Dhpk-Sample', 'third.md'), '# user\n');
    },
    (root, outDir) => materializeAgentsSkillsProjection(renamedOptions(root, outDir)),
    collisionOf('Dhpk-Sample', 'dhpk-sample'),
    'renamed-from',
  );
});

test('a case-variant entry at a retired name is refused', () => {
  const inventory = { ...INVENTORY, retired_skills: [{ id: 'old', name: 'dhpk-old', canonicalPath: 'skills/dhpk-old' }] };
  refuseCaseCollision(
    seedThenWrite('Dhpk-Old.md'),
    (root, outDir) => materializeAgentsSkillsProjection({ root, inventory, outDir }),
    /OWNERSHIP_REFUSED[^]*"Dhpk-Old.md"[^]*"dhpk-old"/,
    'retired',
  );
});

test('a file that differs only by case from a reserved directory, and the reverse, is refused', () => {
  // Reserved directory dhpk-sample/ against a file Dhpk-Sample.md (case-only file/directory conflict).
  refuseCaseCollision(seedThenWrite('Dhpk-Sample.md'), materialize, /OWNERSHIP_REFUSED[^]*"Dhpk-Sample.md"[^]*"dhpk-sample"/, 'file vs reserved directory');
  // Reserved shim file dhpk-extra.md against a directory Dhpk-Extra/.
  const extra = (root, outDir) => materializeAgentsSkillsProjection({ root, inventory: secondSkillInventory(), outDir });
  refuseCaseCollision(
    (root, outDir) => {
      addExtraSkill(root);
      extra(root, outDir);
      write(path.join(outDir, 'Dhpk-Extra', 'a.md'), '# user\n');
    },
    extra,
    collisionOf('Dhpk-Extra', 'dhpk-extra'),
    'directory vs reserved shim file',
  );
});

test('the fold is NFC then locale-independent lowercase, applied to both sides', () => {
  const composed = 'café';
  const decomposed = 'café';
  const isReserved = reservedNamePredicate([composed]);
  assert.strictEqual(isReserved.foldCollision(decomposed.toUpperCase()), composed);
  assert.strictEqual(isReserved.foldCollision(`${decomposed}.MD`), composed);
  assert.strictEqual(isReserved.foldCollision(composed), null, 'exact-case match is not a fold collision');
  assert.strictEqual(isReserved.foldCollision('cafeteria'), null);
  // Locale-independent: a Turkish dotted capital I folds the same way everywhere.
  assert.strictEqual(reservedNamePredicate(['i-skill']).foldCollision('I-SKILL'), 'i-skill');
});

test('exact-case unmanaged entries and non-colliding case variants keep their behavior', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    seedForeign(outDir);
    write(path.join(outDir, 'Unrelated-Skill', 'SKILL.md'), '# user\n');
    const result = materialize(root, outDir);
    assert.deepStrictEqual(result.preservedUnmanaged, ['Unrelated-Skill', 'gitnexus-cli', 'notes.md']);
    assert.strictEqual(validate(root, outDir).ok, true);
  });
});

test('the activation verifier refuses a case-variant reserved entry that appears after planning', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    const owned = ownedSet(outDir);
    const isReserved = reservedNamePredicate(['dhpk-sample']);
    const verify = () => agentsSkillsOwnership(owned, { isReserved, files: new Map() }).verify(outDir);
    assert.strictEqual(verify().ok, true);
    write(path.join(outDir, 'DHPK-SAMPLE', 'x.md'), '# late\n');
    const refused = verify();
    assert.strictEqual(refused.ok, false);
    assert.match(refused.message, /"DHPK-SAMPLE"[^]*"dhpk-sample"/);
  });
});

test('validation reports a case-variant entry at a reserved name', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    write(path.join(outDir, 'Dhpk-Sample.md'), '# user\n');
    const result = validate(root, outDir);
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((error) => /"Dhpk-Sample\.md"[^]*"dhpk-sample"/.test(error)), result.errors.join('; '));
  });
});

// #1344: --preserve-unmanaged initializes a receipt-less tree beside foreign entries.

test('default receipt-less sync still refuses NO_OWNER_RECEIPT and names --preserve-unmanaged', () => {
  withRoot((root, outDir) => {
    seedForeign(outDir);
    const before = snapshot(outDir);
    assert.throws(() => init(root, outDir), /OWNERSHIP_REFUSED[^]*NO_OWNER_RECEIPT|NO_OWNER_RECEIPT|no \.dhpk-projection\.json receipt/);
    assert.throws(() => init(root, outDir), /--preserve-unmanaged/);
    assert.throws(() => init(root, outDir, { preserveUnmanaged: false }), /--preserve-unmanaged/);
    assert.deepStrictEqual(snapshot(outDir), before);
    assertAgentsOnlySkills(root);
  });
});

test('preserveUnmanaged initializes a receipt-less tree, keeps foreign bytes and modes, and never owns them', () => {
  withRoot((root, outDir) => {
    seedForeign(outDir);
    fs.mkdirSync(path.join(outDir, 'empty-dir'));
    const foreignBefore = rowsFor(outDir, FOREIGN_PATHS);
    assert.strictEqual(foreignBefore.length, 3);
    const result = init(root, outDir, { preserveUnmanaged: true });
    assert.deepStrictEqual(result.preservedUnmanaged, ['gitnexus-cli', 'notes.md']);
    assert.deepStrictEqual(rowsFor(outDir, FOREIGN_PATHS), foreignBefore);
    assert.strictEqual(fs.existsSync(path.join(outDir, 'empty-dir')), false, 'empty unmanaged directories are not carried');
    const receipt = readReceipt(outDir);
    const owned = JSON.stringify([receipt.managedPaths, Object.keys(receipt.generatedFingerprints), receipt.entries]);
    for (const foreign of [...FOREIGN_PATHS, 'gitnexus-cli', 'notes']) assert.ok(!owned.includes(foreign), `${foreign} must stay unowned`);
    assert.deepStrictEqual(rowsFor(outDir, GOLDEN.map((row) => row[0])), sortedRows(golden()));
    assert.strictEqual(validate(root, outDir).ok, true);
    assertAgentsOnlySkills(root);

    const second = materialize(root, outDir);
    assert.deepStrictEqual(second.preservedUnmanaged, ['gitnexus-cli', 'notes.md']);
    assert.deepStrictEqual(rowsFor(outDir, FOREIGN_PATHS), foreignBefore);
    assert.strictEqual(validate(root, outDir).ok, true);
  });
});

test('preserveUnmanaged on an empty or absent output root behaves like a plain first sync', () => {
  withRoot((root, outDir) => {
    const result = init(root, outDir, { preserveUnmanaged: true });
    assert.deepStrictEqual(result.preservedUnmanaged, []);
    assert.deepStrictEqual(tree(outDir), golden());
  });
});

test('preserveUnmanaged is a no-op when a valid receipt exists', () => {
  withRoot((root, outDir) => {
    materialize(root, outDir);
    seedForeign(outDir);
    const foreignBefore = rowsFor(outDir, FOREIGN_PATHS);
    const result = init(root, outDir, { preserveUnmanaged: true });
    assert.deepStrictEqual(result.preservedUnmanaged, ['gitnexus-cli', 'notes.md']);
    assert.deepStrictEqual(rowsFor(outDir, FOREIGN_PATHS), foreignBefore);
  });
});

test('preserveUnmanaged still refuses reserved, case-equivalent, and prefix-conflicting entries with the tree unchanged', () => {
  const cases = {
    'exact reserved directory': (outDir) => write(path.join(outDir, 'dhpk-sample', 'SKILL.md'), '# old dhpk\n'),
    'exact reserved shim file': (outDir) => write(path.join(outDir, 'dhpk-sample.md'), '# old shim\n'),
    'case-equivalent directory': (outDir) => write(path.join(outDir, 'DHPK-SAMPLE', 'SKILL.md'), '# user\n'),
    'case-equivalent shim file': (outDir) => write(path.join(outDir, 'Dhpk-Sample.md'), '# user\n'),
    'empty reserved directory': (outDir) => fs.mkdirSync(path.join(outDir, 'dhpk-sample')),
    'file where a reserved directory is needed': (outDir) => write(path.join(outDir, 'dhpk-sample'), 'file\n'),
    'directory where a reserved shim file is needed': (outDir) => write(path.join(outDir, 'dhpk-sample.md', 'x.md'), 'x\n'),
  };
  for (const [label, seed] of Object.entries(cases)) {
    withRoot((root, outDir) => {
      seedForeign(outDir);
      seed(outDir);
      const before = snapshot(outDir);
      assert.throws(() => init(root, outDir, { preserveUnmanaged: true }), /OWNERSHIP_REFUSED/, label);
      assert.deepStrictEqual(snapshot(outDir), before, label);
      assertAgentsOnlySkills(root, label);
    });
  }
});

test('preserveUnmanaged still refuses symlinks and non-regular files with the tree unchanged', () => {
  const cases = {
    'top-level directory symlink': linkDir,
    'top-level file symlink': linkFile,
    'nested symlink': (outDir, target) => fs.symlinkSync(target, path.join(outDir, 'gitnexus-cli', 'link.md')),
  };
  for (const [label, seed] of Object.entries(cases)) {
    withRoot((root, outDir, outside) => {
      seedForeign(outDir);
      const target = path.join(outside, 'target.md');
      write(target, '# outside\n');
      seed(outDir, target);
      const before = names(outDir);
      assert.throws(() => init(root, outDir, { preserveUnmanaged: true }), /symlink/i, label);
      assert.deepStrictEqual(names(outDir), before, label);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), '# outside\n', label);
      assertAgentsOnlySkills(root, label);
    }, true);
  }
});

test('preserveUnmanaged never bypasses an existing but invalid receipt', () => {
  const cases = {
    'invalid JSON': (receiptPath) => fs.writeFileSync(receiptPath, '{not json'),
    'wrong schema': (receiptPath) => fs.writeFileSync(receiptPath, '{"schema":"other"}\n'),
    'receipt is a directory': (receiptPath) => fs.mkdirSync(receiptPath),
    'receipt is a symlink': (receiptPath) => fs.symlinkSync(path.join(path.dirname(receiptPath), 'notes.md'), receiptPath),
  };
  for (const [label, seed] of Object.entries(cases)) {
    withRoot((root, outDir) => {
      seedForeign(outDir);
      seed(path.join(outDir, RECEIPT_NAME));
      const before = names(outDir);
      assert.throws(() => init(root, outDir, { preserveUnmanaged: true }), /receipt/i, label);
      assert.deepStrictEqual(names(outDir), before, label);
      assertAgentsOnlySkills(root, label);
    });
  }
});

test('the receipt-less activation verifier refuses drift after planning and a receipt that appears late', () => {
  withRoot((root, outDir) => {
    seedForeign(outDir);
    const isReserved = reservedNamePredicate(['dhpk-sample']);
    const plan = planUnmanagedSkillEntries(outDir, isReserved);
    const verify = () => agentsSkillsOwnership(new Set(), { isReserved, files: plan.files, receiptless: true }).verify(outDir);
    assert.strictEqual(verify().ok, true);
    // Without the receiptless authorization the missing receipt is still refused.
    assert.strictEqual(agentsSkillsOwnership(new Set(), { isReserved, files: plan.files }).verify(outDir).code, 'NO_OWNER_RECEIPT');

    fs.writeFileSync(path.join(outDir, 'notes.md'), '# changed\n');
    assert.strictEqual(verify().ok, false, 'modified');
    fs.writeFileSync(path.join(outDir, 'notes.md'), '# my notes\n');
    fs.chmodSync(path.join(outDir, 'notes.md'), 0o600);
    assert.strictEqual(verify().ok, false, 're-moded');
    fs.chmodSync(path.join(outDir, 'notes.md'), 0o644);
    write(path.join(outDir, 'late.md'), 'late\n');
    assert.strictEqual(verify().ok, false, 'added');
    fs.rmSync(path.join(outDir, 'late.md'));
    write(path.join(outDir, 'DHPK-SAMPLE', 'x.md'), 'late\n');
    assert.strictEqual(verify().ok, false, 'case-equivalent reserved entry appears');
    fs.rmSync(path.join(outDir, 'DHPK-SAMPLE'), { recursive: true });
    write(path.join(outDir, RECEIPT_NAME), '{}\n');
    assert.strictEqual(verify().ok, false, 'a receipt that appears after planning is not silently replaced');
  });
});

run('agents-skills-store-ownership');
