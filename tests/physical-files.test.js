'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const physicalFile = require('../scripts/lib/physical-file');
const closure = require('../scripts/lib/workflow-package-closure');
const { compileClaudeCapabilityBundle } = require('../scripts/lib/claude-capability-bundle');
const { containsSecret } = require('../scripts/lib/agents-skills-package');
const { validateSurfaceReceipt } = require('../scripts/lib/platform-provenance');

// --- file ---

// Direct contract coverage for the dependency-free physical filesystem seam.
// These tests keep the public helper honest without requiring /proc, a daemon,
// or a platform-specific test service.

function temporaryDirectory(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function removePath(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    fs.rmSync(target, { recursive: true, force: true });
  } else {
    fs.unlinkSync(target);
  }
}

function writePrivate(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function assertSecurityFailure(fn) {
  assert.throws(fn, (error) => error && error.code === 'ESECURITY');
}

function assertPathSnapshotChangeRejected(phase) {
  const root = temporaryDirectory('dhpk-physical-path-snapshot-');
  const file = path.join(root, 'payload.bin');
  const payload = Buffer.from('the public reader must bind path snapshots\n');
  writePrivate(file, payload);
  const targetStatCall = phase === 'after-open' ? 2 : 3;
  const originalOpenSync = fs.openSync;
  const originalLstatSync = fs.lstatSync;
  const originalCloseSync = fs.closeSync;
  let descriptor;
  let targetStatCalls = 0;
  let changedTargetStats = 0;
  let descriptorClosed = false;
  try {
    assert.deepStrictEqual(physicalFile.readPhysicalFile(root, file, payload.length), payload);
    fs.openSync = function captureTarget(target, ...args) {
      const opened = originalOpenSync.call(fs, target, ...args);
      if (typeof target === 'string' && path.resolve(target) === file) descriptor = opened;
      return opened;
    };
    fs.lstatSync = function changeOnlyOwnedPathSnapshot(target, ...args) {
      const stat = originalLstatSync.call(fs, target, ...args);
      if (typeof target === 'string' && path.resolve(target) === file) {
        targetStatCalls += 1;
        if (descriptor !== undefined && targetStatCalls === targetStatCall) {
          stat.mtimeMs += 1;
          changedTargetStats += 1;
        }
      }
      return stat;
    };
    fs.closeSync = function observeTargetClose(target, ...args) {
      if (target === descriptor) descriptorClosed = true;
      return originalCloseSync.call(fs, target, ...args);
    };

    assertSecurityFailure(() => physicalFile.readPhysicalFile(root, file, payload.length));
    assert.strictEqual(descriptor !== undefined, true);
    assert.strictEqual(targetStatCalls, targetStatCall);
    assert.strictEqual(changedTargetStats, 1);
    assert.strictEqual(descriptorClosed, true);
    assert.deepStrictEqual(fs.readFileSync(file), payload);
  } finally {
    fs.closeSync = originalCloseSync;
    fs.lstatSync = originalLstatSync;
    fs.openSync = originalOpenSync;
    removePath(root);
  }
}

function loadPhysicalFileWithoutOpenFlags() {
  const modulePath = require.resolve('../scripts/lib/physical-file');
  const originalLoad = Module._load;
  const previousModule = require.cache[modulePath];
  const fakeFs = Object.create(fs);
  Object.defineProperty(fakeFs, 'constants', {
    value: Object.freeze({
      ...fs.constants,
      O_NOFOLLOW: undefined,
      O_NONBLOCK: undefined,
    }),
  });
  Module._load = function load(request, parent, isMain) {
    if (request === 'node:fs') return fakeFs;
    return originalLoad.apply(this, arguments);
  };
  delete require.cache[modulePath];
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
    if (previousModule) require.cache[modulePath] = previousModule;
  }
}

test('readPhysicalFile reads private bytes without consulting /proc', () => {
  const root = temporaryDirectory('dhpk-physical-read-');
  const file = path.join(root, 'payload.bin');
  const payload = Buffer.from('bounded physical payload\n', 'utf8');
  writePrivate(file, payload);
  const originalOpenSync = fs.openSync;
  fs.openSync = (target, ...args) => {
    if (typeof target === 'string' && path.resolve(target).startsWith(`${path.sep}proc${path.sep}`)) {
      throw new Error('physical-file test forbids /proc access');
    }
    return originalOpenSync(target, ...args);
  };
  try {
    assert.deepStrictEqual(physicalFile.readPhysicalFile(root, file, payload.length), payload);
  } finally {
    fs.openSync = originalOpenSync;
    removePath(root);
  }
});

test('readPhysicalFile fails closed when required open flags are unavailable', () => {
  const root = temporaryDirectory('dhpk-physical-flags-');
  const file = path.join(root, 'payload.bin');
  writePrivate(file, Buffer.from('payload'));
  const unavailableFlags = loadPhysicalFileWithoutOpenFlags();
  try {
    assertSecurityFailure(() => unavailableFlags.readPhysicalFile(root, file, 64));
  } finally {
    removePath(root);
  }
});

test('writePhysicalImmutable persists exact private bytes', () => {
  const root = temporaryDirectory('dhpk-physical-write-');
  const file = path.join(root, 'nested', 'payload.bin');
  const payload = Buffer.from([0x00, 0xff, 0x0a, 0x7f]);
  try {
    physicalFile.writePhysicalImmutable(root, file, payload);
    assert.deepStrictEqual(fs.readFileSync(file), payload);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    removePath(root);
  }
});

test('writePhysicalImmutable tolerates directory entry-count nlink changes', () => {
  const root = temporaryDirectory('dhpk-physical-directory-nlink-');
  const file = path.join(root, 'nested', 'payload.bin');
  const unrelated = path.join(root, 'nested', 'unrelated.tmp');
  const payload = Buffer.from('directory nlink changes are not identity changes\n');
  const originalLstatSync = fs.lstatSync;
  const originalOpenSync = fs.openSync;
  const originalFsyncSync = fs.fsyncSync;
  let unrelatedAdded = false;
  let unrelatedRemoved = false;
  fs.lstatSync = (target, ...args) => {
    const stat = originalLstatSync(target, ...args);
    if (stat.isDirectory()) {
      // APFS changes directory nlink as entries are created and removed. Model
      // that portable filesystem behavior while leaving regular-file stats
      // untouched, so the public writer is tested at its real seam.
      stat.nlink = 2 + fs.readdirSync(target).length;
    }
    return stat;
  };
  fs.openSync = (target, ...args) => {
    const descriptor = originalOpenSync(target, ...args);
    if (!unrelatedAdded && typeof target === 'string' && target.startsWith(`${file}.`)) {
      const sibling = originalOpenSync(
        unrelated,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      );
      try {
        fs.writeSync(sibling, Buffer.from('unrelated activity\n'));
      } finally {
        fs.closeSync(sibling);
      }
      unrelatedAdded = true;
    }
    return descriptor;
  };
  fs.fsyncSync = (descriptor) => {
    originalFsyncSync(descriptor);
    if (unrelatedAdded && !unrelatedRemoved) {
      fs.unlinkSync(unrelated);
      unrelatedRemoved = true;
    }
  };
  try {
    physicalFile.writePhysicalImmutable(root, file, payload);
    assert.strictEqual(unrelatedAdded, true);
    assert.strictEqual(unrelatedRemoved, true);
    assert.deepStrictEqual(fs.readFileSync(file), payload);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['payload.bin']);
  } finally {
    fs.fsyncSync = originalFsyncSync;
    fs.openSync = originalOpenSync;
    fs.lstatSync = originalLstatSync;
    removePath(root);
  }
});

test('writePhysicalImmutable keeps regular-file nlink identity checks', () => {
  const root = temporaryDirectory('dhpk-physical-file-nlink-');
  const file = path.join(root, 'payload.bin');
  const originalFstatSync = fs.fstatSync;
  let descriptor;
  fs.fstatSync = (target, ...args) => {
    const stat = originalFstatSync(target, ...args);
    if (descriptor === undefined) descriptor = target;
    else if (target === descriptor && stat.isFile()) stat.nlink += 1;
    return stat;
  };
  try {
    assertSecurityFailure(() => physicalFile.writePhysicalImmutable(root, file, 'must reject'));
    assert.strictEqual(fs.existsSync(file), false);
  } finally {
    fs.fstatSync = originalFstatSync;
    removePath(root);
  }
});

test('writePhysicalImmutable refuses EEXIST without overwriting the existing file', () => {
  const root = temporaryDirectory('dhpk-physical-existing-');
  const file = path.join(root, 'payload.bin');
  const original = Buffer.from('keep-existing-bytes\n');
  writePrivate(file, original);
  try {
    assert.throws(
      () => physicalFile.writePhysicalImmutable(root, file, Buffer.from('replacement\n')),
      (error) => error && error.code === 'EEXIST',
    );
    assert.deepStrictEqual(fs.readFileSync(file), original);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(root), ['payload.bin']);
  } finally {
    removePath(root);
  }
});

test('writePhysicalImmutable rejects an ancestor swap before opening its temporary file', () => {
  const root = temporaryDirectory('dhpk-physical-race-');
  const outside = temporaryDirectory('dhpk-physical-race-outside-');
  const parent = path.join(root, 'nested');
  const backup = path.join(root, 'nested.backup');
  const file = path.join(parent, 'payload.bin');
  fs.mkdirSync(parent, { mode: 0o700 });
  const originalOpenSync = fs.openSync;
  let swapped = false;
  fs.openSync = (target, ...args) => {
    if (!swapped && typeof target === 'string' && path.dirname(path.resolve(target)) === parent) {
      swapped = true;
      fs.renameSync(parent, backup);
      fs.symlinkSync(outside, parent, 'dir');
    }
    return originalOpenSync(target, ...args);
  };
  try {
    assert.throws(
      () => physicalFile.writePhysicalImmutable(root, file, Buffer.from('must stay inside\n')),
      (error) => error && (error.code === 'ESECURITY' || error.code === 'ELOOP'),
    );
    assert.strictEqual(swapped, true);
    assert.deepStrictEqual(fs.readdirSync(outside), [], 'ancestor swap must not leave payload outside root');
  } finally {
    fs.openSync = originalOpenSync;
    if (swapped) {
      removePath(parent);
      fs.renameSync(backup, parent);
    }
    removePath(root);
    removePath(outside);
  }
});

test('readPhysicalFile rejects a static symlink', () => {
  const root = temporaryDirectory('dhpk-physical-symlink-');
  const outside = temporaryDirectory('dhpk-physical-symlink-outside-');
  const target = path.join(outside, 'payload.bin');
  const link = path.join(root, 'payload.bin');
  writePrivate(target, Buffer.from('outside'));
  fs.symlinkSync(target, link);
  try {
    assertSecurityFailure(() => physicalFile.readPhysicalFile(root, link, 64));
  } finally {
    removePath(root);
    removePath(outside);
  }
});

test('readPhysicalFile rejects a symlinked root without reading external bytes', () => {
  const realRoot = temporaryDirectory('dhpk-physical-read-root-');
  const linkParent = temporaryDirectory('dhpk-physical-read-root-link-');
  const linkRoot = path.join(linkParent, 'root');
  const file = path.join(realRoot, 'payload.bin');
  const payload = Buffer.from('private root bytes\n');
  writePrivate(file, payload);
  fs.symlinkSync(realRoot, linkRoot, 'dir');
  try {
    assert.deepStrictEqual(physicalFile.readPhysicalFile(realRoot, file, payload.length), payload);
    assertSecurityFailure(() => physicalFile.readPhysicalFile(
      linkRoot,
      path.join(linkRoot, 'payload.bin'),
      payload.length,
    ));
    assert.deepStrictEqual(fs.readFileSync(file), payload);
  } finally {
    removePath(linkParent);
    removePath(realRoot);
  }
});

test('readPhysicalFile rejects a target outside configured root', () => {
  const root = temporaryDirectory('dhpk-physical-read-boundary-');
  const outside = temporaryDirectory('dhpk-physical-read-outside-');
  const insideFile = path.join(root, 'inside.bin');
  const outsideFile = path.join(outside, 'outside.bin');
  const insideBytes = Buffer.from('inside root\n');
  const outsideBytes = Buffer.from('outside root\n');
  writePrivate(insideFile, insideBytes);
  writePrivate(outsideFile, outsideBytes);
  try {
    assert.deepStrictEqual(physicalFile.readPhysicalFile(root, insideFile, insideBytes.length), insideBytes);
    assertSecurityFailure(() => physicalFile.readPhysicalFile(root, outsideFile, outsideBytes.length));
    assert.deepStrictEqual(fs.readFileSync(outsideFile), outsideBytes);
  } finally {
    removePath(root);
    removePath(outside);
  }
});

test('readPhysicalFile rejects post-read identity change and closes descriptor', () => {
  const root = temporaryDirectory('dhpk-physical-read-identity-');
  const file = path.join(root, 'payload.bin');
  const payload = Buffer.from('descriptor identity must remain stable\n');
  writePrivate(file, payload);
  const originalOpenSync = fs.openSync;
  const originalFstatSync = fs.fstatSync;
  const originalCloseSync = fs.closeSync;
  let descriptor;
  let descriptorFstats = 0;
  let descriptorClosed = false;
  try {
    assert.deepStrictEqual(physicalFile.readPhysicalFile(root, file, payload.length), payload);
    fs.openSync = function captureTarget(target, ...args) {
      const opened = originalOpenSync.call(fs, target, ...args);
      if (typeof target === 'string' && path.resolve(target) === file) descriptor = opened;
      return opened;
    };
    fs.fstatSync = function changeOnlyPostReadStat(target, ...args) {
      const stat = originalFstatSync.call(fs, target, ...args);
      if (target === descriptor) {
        descriptorFstats += 1;
        if (descriptorFstats === 2) stat.mtimeMs += 1;
      }
      return stat;
    };
    fs.closeSync = function observeTargetClose(target, ...args) {
      if (target === descriptor) descriptorClosed = true;
      return originalCloseSync.call(fs, target, ...args);
    };
    assertSecurityFailure(() => physicalFile.readPhysicalFile(root, file, payload.length));
    assert.strictEqual(descriptor !== undefined, true);
    assert.strictEqual(descriptorFstats, 2);
    assert.strictEqual(descriptorClosed, true);
    assert.deepStrictEqual(fs.readFileSync(file), payload);
  } finally {
    fs.closeSync = originalCloseSync;
    fs.fstatSync = originalFstatSync;
    fs.openSync = originalOpenSync;
    removePath(root);
  }
});

test('readPhysicalFile rejects a short read and closes descriptor', () => {
  const root = temporaryDirectory('dhpk-physical-read-short-');
  const file = path.join(root, 'payload.bin');
  const payload = Buffer.from('the public reader must reject short data\n');
  writePrivate(file, payload);
  const originalOpenSync = fs.openSync;
  const originalReadSync = fs.readSync;
  const originalCloseSync = fs.closeSync;
  let descriptor;
  let targetedReads = 0;
  let descriptorClosed = false;
  try {
    assert.deepStrictEqual(physicalFile.readPhysicalFile(root, file, payload.length), payload);
    fs.openSync = function captureTarget(target, ...args) {
      const opened = originalOpenSync.call(fs, target, ...args);
      if (typeof target === 'string' && path.resolve(target) === file) descriptor = opened;
      return opened;
    };
    fs.readSync = function shortReadOnlyTarget(target, buffer, offset, length, position) {
      if (target === descriptor && targetedReads === 0) {
        targetedReads += 1;
        return originalReadSync.call(fs, target, buffer, offset, length - 1, position);
      }
      return originalReadSync.apply(fs, arguments);
    };
    fs.closeSync = function observeTargetClose(target, ...args) {
      if (target === descriptor) descriptorClosed = true;
      return originalCloseSync.call(fs, target, ...args);
    };
    assertSecurityFailure(() => physicalFile.readPhysicalFile(root, file, payload.length));
    assert.strictEqual(descriptor !== undefined, true);
    assert.strictEqual(targetedReads, 1);
    assert.strictEqual(descriptorClosed, true);
    assert.deepStrictEqual(fs.readFileSync(file), payload);
  } finally {
    fs.closeSync = originalCloseSync;
    fs.readSync = originalReadSync;
    fs.openSync = originalOpenSync;
    removePath(root);
  }
});

test('readPhysicalFile rejects an after-open path snapshot change and closes descriptor', () => {
  assertPathSnapshotChangeRejected('after-open');
});

test('readPhysicalFile rejects an after-read path snapshot change and closes descriptor', () => {
  assertPathSnapshotChangeRejected('after-read');
});

test('readPhysicalFile rejects non-regular files and bytes above maxBytes', () => {
  const root = temporaryDirectory('dhpk-physical-limits-');
  const directory = path.join(root, 'directory');
  const file = path.join(root, 'payload.bin');
  fs.mkdirSync(directory, { mode: 0o700 });
  writePrivate(file, Buffer.from('0123456789'));
  try {
    assertSecurityFailure(() => physicalFile.readPhysicalFile(root, directory, 64));
    assertSecurityFailure(() => physicalFile.readPhysicalFile(root, file, 4));
  } finally {
    removePath(root);
  }
});

// --- tree publication ---

// Physical-tree publication contract (self-contained-skill-directories 7.1).
// A published Skill is its complete canonical directory minus ignored runtime
// caches; no per-Skill descriptor selects, injects, or is required for files.

const ROOT = path.join(__dirname, '..');

function errorsOf(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.errors)) return result.errors;
  return result && result.ok === false ? ['invalid'] : [];
}

function physicalTemp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeFile(root, relative, content) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function readManifest(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', name), 'utf8'));
}

function compileProfile(profileId) {
  const result = compileClaudeCapabilityBundle({
    root: ROOT,
    inventory: readManifest('distribution-inventory.json'),
    profiles: readManifest('install-profiles.json'),
    moduleCatalog: readManifest('module-catalog.json'),
    profileId,
  });
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  return result.value;
}

function physicalFiles(skillRoot) {
  const files = [];
  const walk = (directory, relative) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
      if (entry.isDirectory()) walk(path.join(directory, entry.name), childRelative);
      else if (entry.isFile()) files.push(childRelative);
    }
  };
  walk(skillRoot, '');
  return files.sort();
}

test('physicalSkillTree lists every regular file and skips ignored runtime caches', () => {
  assert.strictEqual(typeof closure.physicalSkillTree, 'function', 'physicalSkillTree(root, entry) must be exported');
  const root = physicalTemp('dhpk physical tree-');
  try {
    const skill = path.join(root, 'skills', 'tree-case');
    writeFile(skill, 'SKILL.md', '---\nname: tree-case\ndescription: fixture\n---\n');
    writeFile(skill, 'references/guide.md', 'guide\n');
    writeFile(skill, 'scripts/run.py', 'print(1)\n');
    writeFile(skill, 'agents/openai.yaml', 'interface: {}\n');
    writeFile(skill, 'evals/evals.json', '[]\n');
    writeFile(skill, 'scripts/__pycache__/run.cpython-312.pyc', 'bytecode');
    writeFile(skill, 'scripts/stray.pyc', 'bytecode');
    const files = closure.physicalSkillTree(root, { id: 'tree-case', path: 'skills/tree-case' });
    assert.deepStrictEqual(files.map((file) => file.relative), [
      'SKILL.md',
      'agents/openai.yaml',
      'evals/evals.json',
      'references/guide.md',
      'scripts/run.py',
    ]);
    for (const file of files) assert.ok(path.isAbsolute(file.absolute) && fs.existsSync(file.absolute));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('physicalSkillTree fails closed on symlinks and a missing SKILL.md', () => {
  const root = physicalTemp('dhpk physical tree unsafe-');
  const outside = physicalTemp('dhpk physical tree outside-');
  try {
    const skill = path.join(root, 'skills', 'linked');
    writeFile(skill, 'SKILL.md', '---\nname: linked\ndescription: fixture\n---\n');
    writeFile(outside, 'helper.js', 'module.exports = 1;\n');
    fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'helper.js'), path.join(skill, 'scripts', 'helper.js'));
    assert.throws(() => closure.physicalSkillTree(root, { id: 'linked', path: 'skills/linked' }), /symlink/i);

    writeFile(root, 'skills/empty/references/guide.md', 'guide\n');
    assert.throws(() => closure.physicalSkillTree(root, { id: 'empty', path: 'skills/empty' }), /SKILL\.md/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('the common Claude bundle publishes each selected Skill as its complete physical tree', () => {
  const bundle = compileProfile('common');
  const destinations = new Set(bundle.outputs.map((output) => output.destination));
  const inventory = readManifest('distribution-inventory.json');
  for (const id of bundle.selection.selectedStableIds) {
    const entry = inventory.skills.find((row) => row.id === id);
    const skillName = path.posix.basename(entry.path);
    for (const relative of physicalFiles(path.join(ROOT, entry.path))) {
      if (relative === 'skill-package.json') continue;
      assert.ok(destinations.has(`skills/${skillName}/${relative}`), `${id}: missing published ${relative}`);
    }
  }
});

test('published common trees never carry descriptors, ignored bytecode, or a closure receipt field', () => {
  const bundle = compileProfile('common');
  for (const output of bundle.outputs) {
    assert.ok(!/(?:^|\/)skill-package\.json$/.test(output.destination), `descriptor published: ${output.destination}`);
    assert.ok(!/(?:^|\/)__pycache__\/|\.pyc$/.test(output.destination), `bytecode published: ${output.destination}`);
    assert.ok(!/^claude-profile:runtime:/.test(output.stableId), `runtime overlay published: ${output.stableId}`);
  }
  assert.strictEqual(bundle.skillPackageClosure, undefined, 'new bundles do not emit skillPackageClosure');
});

test('historical receipts carrying skillPackageClosure entries remain readable', () => {
  const base = {
    schema: 'dhpk.platform-provenance.v1',
    surface: 'agent-plugin',
    owner: 'plugins/dhpk-agent',
    generatedFromCommit: 'a'.repeat(40),
    evidence: {},
    sourceVersion: '0.62.4',
    sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: {},
  };
  const historical = {
    ...base,
    skillPackageClosure: [{ id: 'flow-drive', version: '1.0.0' }, { id: 'flow-guide', version: '1.0.0' }],
  };
  const current = base;
  assert.deepStrictEqual(errorsOf(validateSurfaceReceipt(historical, 'agent-plugin')), [],
    'a historical receipt with closure entries must still validate');
  assert.deepStrictEqual(errorsOf(validateSurfaceReceipt(current, 'agent-plugin')), []);
  assert.ok(!Object.prototype.hasOwnProperty.call(current, 'skillPackageClosure'),
    'a receipt without closure input does not invent the field');
  const malformed = { ...historical, skillPackageClosure: [{ id: '../escape', version: 'x' }] };
  assert.ok(errorsOf(validateSurfaceReceipt(malformed, 'agent-plugin')).length > 0,
    'malformed historical closure entries still fail closed');
});

test('closure module no longer exports descriptor readers or runtime overlays', () => {
  for (const retired of [
    'readSkillPackageManifest',
    'validateSkillPackageManifest',
    'resolveSkillPackageClosure',
    'skillPackageClosureReceipt',
    'runtimeAssetsForSkill',
  ]) {
    assert.strictEqual(closure[retired], undefined, `${retired} must be retired`);
  }
});

test('no canonical Skill directory carries a retired skill-package.json descriptor', () => {
  const found = [];
  const roots = [path.join(ROOT, 'skills'), ...fs.readdirSync(path.join(ROOT, 'modules'))
    .map((name) => path.join(ROOT, 'modules', name, 'skills'))];
  for (const skillsRoot of roots) {
    if (!fs.existsSync(skillsRoot)) continue;
    for (const name of fs.readdirSync(skillsRoot)) {
      const descriptor = path.join(skillsRoot, name, 'skill-package.json');
      if (fs.existsSync(descriptor)) found.push(path.relative(ROOT, descriptor));
    }
  }
  assert.deepStrictEqual(found, []);
});

const APPROVED_DESCRIPTOR_RETIREMENTS = Object.freeze({
  'opsx-apply-goal': Object.freeze({ retiredIn: '0.65.0', reasonCode: 'optional-tool-retirement' }),
  'harness-audit': Object.freeze({ retiredIn: '0.65.0', reasonCode: 'optional-tool-retirement' }),
});

test('every required resource in the retained descriptor ledger remains physically local', () => {
  const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'skill-package-descriptor-snapshot.json'), 'utf8'));
  const inventory = readManifest('distribution-inventory.json');
  const retirements = new Map(inventory.retired_skills.map((entry) => [entry.id, entry]));
  const retiredSnapshotIds = Object.keys(snapshot.skills)
    .filter((id) => Object.prototype.hasOwnProperty.call(APPROVED_DESCRIPTOR_RETIREMENTS, id))
    .sort();
  assert.deepStrictEqual(retiredSnapshotIds, Object.keys(APPROVED_DESCRIPTOR_RETIREMENTS).sort(),
    'the historical ledger must retain both explicitly approved retired owners');
  for (const [id, expected] of Object.entries(APPROVED_DESCRIPTOR_RETIREMENTS)) {
    const retirement = retirements.get(id);
    assert.ok(retirement, `${id} must be present in the distribution retirement ledger`);
    assert.strictEqual(retirement.retiredIn, expected.retiredIn, `${id} retirement version changed`);
    assert.strictEqual(retirement.reasonCode, expected.reasonCode, `${id} retirement reason changed`);
    assert.ok(!inventory.skills.some((entry) => entry.id === id), `${id} must not remain an active Skill`);
  }

  const successorActions = Object.freeze({ 'dep-audit': 'deps', 'review-pending': 'pending' });
  const successorOwner = inventory.skills.find((entry) => entry.id === 'change-verdict');
  assert.ok(successorOwner, 'the current review family must own the folded resources');
  assert.strictEqual(successorOwner.path, 'skills/change-verdict');
  for (const id of Object.keys(successorActions)) {
    assert.ok(snapshot.skills[id], `${id} must remain in the historical ledger`);
    assert.ok(!inventory.skills.some((entry) => entry.id === id), `${id} must not become an active alias`);
  }

  // Deleted with the Codex project sync (ADR-0045, #2482); nothing replaces it.
  const retiredResources = Object.freeze({ 'harness-setup': Object.freeze(['references/codex-setup.md']) });
  const missing = [];
  const documentSuccessors = Object.freeze({
    'doc-refactor': 'references/refactor.md',
    'update-codemaps': 'references/codemap.md',
    'update-docs': 'references/update.md',
  });
  const documentOwner = inventory.skills.find((entry) => entry.id === 'doc-maintain');
  assert.ok(documentOwner, 'the document family must own the folded resources');
  assert.strictEqual(documentOwner.path, 'skills/doc-maintain');
  const documentEntry = path.join(ROOT, documentOwner.path, 'SKILL.md');
  const documentEntryStat = fs.lstatSync(documentEntry);
  assert.ok(documentEntryStat.isFile() && !documentEntryStat.isSymbolicLink(),
    'the document successor entrypoint must remain physical');
  assert.ok(fs.readFileSync(documentEntry).length > 0, 'the document successor entrypoint must remain readable');
  for (const [id, resource] of Object.entries(documentSuccessors)) {
    assert.deepStrictEqual(snapshot.skills[id].successor, { id: 'doc-maintain', resource });
    assert.ok(!inventory.skills.some((entry) => entry.id === id), `${id} must not become an active alias`);
  }
  for (const [id, record] of Object.entries(snapshot.skills)) {
    if (Object.prototype.hasOwnProperty.call(APPROVED_DESCRIPTOR_RETIREMENTS, id)) continue;
    const action = Object.prototype.hasOwnProperty.call(successorActions, id) ? successorActions[id] : null;
    const documentResource = documentSuccessors[id];
    const ownerPath = documentResource ? documentOwner.path : action ? successorOwner.path : record.path;
    for (const resource of record.resources) {
      if (!resource.required || retiredResources[id]?.includes(resource.path)) continue;
      const resourcePath = documentResource && resource.path === 'SKILL.md' ? documentResource
        : action && resource.path === 'references/workflow.md' ? `references/actions/${action}.md` : resource.path;
      const target = path.join(ROOT, ownerPath, resourcePath);
      let stat = null;
      try { stat = fs.lstatSync(target); } catch (_) { /* reported below */ }
      if (!stat || stat.isSymbolicLink()) missing.push(`${id}: ${resource.path}`);
      else if (action || documentResource) {
        assert.ok(stat.isFile(), `${id}: ${resourcePath} must remain a physical file`);
        assert.ok(fs.readFileSync(target).length > 0, `${id}: ${resourcePath} must remain readable`);
      }
    }
  }
  const sharedWorkflow = path.join(ROOT, successorOwner.path, 'references/shared/review-workflow.md');
  const sharedStat = fs.lstatSync(sharedWorkflow);
  assert.ok(sharedStat.isFile() && !sharedStat.isSymbolicLink(), 'the successor shared workflow must remain physical');
  assert.ok(fs.readFileSync(sharedWorkflow).length > 0, 'the successor shared workflow must remain readable');
  assert.deepStrictEqual(missing, []);
});

test('no repository code path reads a per-Skill descriptor', () => {
  const offenders = [];
  const scan = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) { scan(absolute); continue; }
      if (!/\.(?:js|sh|py)$/.test(entry.name)) continue;
      const text = fs.readFileSync(absolute, 'utf8');
      if (/skill-package\.json/.test(text)) offenders.push(path.relative(ROOT, absolute));
    }
  };
  scan(path.join(ROOT, 'scripts'));
  assert.deepStrictEqual(offenders, []);
});

test('the shared-copy map stays repository-only and is never a consumer prerequisite', () => {
  const readers = [];
  const scan = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      // Module skill links point back at canonical skills/ content.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (entry.name !== '__pycache__') scan(absolute); continue; }
      const text = fs.readFileSync(absolute, 'utf8');
      if (/skill-resources\.json|skill-resource-copies\.json|sync-skill-resources/.test(text)) {
        readers.push(path.relative(ROOT, absolute));
      }
    }
  };
  scan(path.join(ROOT, 'skills'));
  for (const name of fs.readdirSync(path.join(ROOT, 'modules'))) {
    const skills = path.join(ROOT, 'modules', name, 'skills');
    if (fs.existsSync(skills)) scan(skills);
  }
  assert.deepStrictEqual(readers, [], 'no Skill may load or invoke the authoring copy map');
  for (const output of compileProfile('common').outputs) {
    assert.ok(!/skill-resources\.json|skill-resource-copies\.json|sync-skill-resources/.test(output.destination),
      `copy-map metadata published: ${output.destination}`);
  }
});

test('migrated script paths are removed without forwarding shims', () => {
  const retired = [
    'scripts/precommit-runner.js',
    'scripts/verify-runner.js',
    'scripts/harness-audit.js',
    'scripts/opsx-apply-resume/detect-phase.sh',
    'scripts/opsx-apply-resume/set-handoff-state.sh',
    'scripts/opsx-apply-resume/extract-compact.sh',
    'scripts/opsx-apply-resume/post-obs.sh',
  ];
  assert.deepStrictEqual(retired.filter((relative) => fs.existsSync(path.join(ROOT, relative))), []);
  const destinations = new Set(compileProfile('common').outputs.map((output) => output.destination));
  assert.deepStrictEqual(retired.filter((relative) => destinations.has(relative)), []);
});

// Reviewed placeholders that intentionally look like credentials.
const SECRET_PATTERN_EXCEPTIONS = Object.freeze({});

test('published Skill trees carry no dotfiles and no unreviewed secret-shaped content', () => {
  // Every regular file in a Skill directory is published, so the canonical
  // tree itself is the gate: no VCS/env/editor dotfiles and no credentials.
  const inventory = readManifest('distribution-inventory.json');
  const dotfiles = [];
  const secrets = [];
  for (const entry of inventory.skills) {
    for (const file of closure.physicalSkillTree(ROOT, entry)) {
      const key = `${entry.id}:${file.relative}`;
      if (file.relative.split('/').some((part) => part.startsWith('.'))) dotfiles.push(key);
      if (containsSecret(fs.readFileSync(file.absolute, 'utf8')) && !SECRET_PATTERN_EXCEPTIONS[key]) secrets.push(key);
    }
  }
  assert.deepStrictEqual(dotfiles, []);
  assert.deepStrictEqual(secrets, []);
});

test('no canonical Skill path is a path-prefix of another Skill path', () => {
  // A Skill tree is published recursively, so a nested Skill would leak its
  // files into the enclosing Skill's package.
  const paths = readManifest('distribution-inventory.json').skills.map((entry) => entry.path).sort();
  const nested = [];
  for (const outer of paths) {
    for (const inner of paths) {
      if (outer !== inner && inner.startsWith(`${outer}/`)) nested.push(`${inner} inside ${outer}`);
    }
  }
  assert.deepStrictEqual(nested, []);
});

run('physical-files');
