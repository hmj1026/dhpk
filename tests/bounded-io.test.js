'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pollUntil, hasContent, processGroupGone, killRecorded } = require('./_lib/poll-until');
const { CHILD_LIFETIME_MS, runUntilKilled, callWithOuterLimit } = require('./_lib/run-until-killed');
const {
  createTraversalBudget,
  isInside,
  isInsideByFileIdentity,
  readFileBounded,
  readDirectoryEntries,
  listFilesNamedRecursively,
  ensurePhysicalDirectory,
  assertPhysicalDirectory,
  physicalPackageRootError,
  readBoundedJson,
} = require('../scripts/lib/bounded-filesystem');
const { runNodeTest } = require('../scripts/lib/bounded-child-process');

// --- filesystem ---

test('bounded traversal accounts file bytes before reading', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-fs-'));
  const file = path.join(root, 'payload.bin');
  fs.writeFileSync(file, Buffer.from('1234'));
  try {
    const budget = createTraversalBudget({ maxBytes: 3 });
    assert.throws(() => budget.readFile(file), /byte budget/i);
    assert.strictEqual(budget.bytes, 0, 'a rejected file must not be charged after the limit is exceeded');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bounded traversal detects an active real-directory cycle', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-cycle-'));
  try {
    const budget = createTraversalBudget({ maxDepth: 8 });
    const realRoot = budget.enterDirectory(root, 0);
    try {
      assert.throws(() => budget.enterDirectory(root, 1), /cycle/i);
    } finally {
      budget.leaveDirectory(realRoot);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bounded reads reject symlink paths instead of following them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-symlink-'));
  const target = path.join(root, 'target.txt');
  const link = path.join(root, 'link.txt');
  fs.writeFileSync(target, 'secret');
  fs.symlinkSync(target, link);
  try {
    assert.throws(() => readFileBounded(link), /symlink|symbolic|too many levels/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bounded reads fail closed when the file changes size during the read', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-toctou-'));
  const file = path.join(root, 'payload.bin');
  fs.writeFileSync(file, 'payload');
  const originalFstat = fs.fstatSync;
  let calls = 0;
  fs.fstatSync = (...args) => {
    const stat = originalFstat(...args);
    calls += 1;
    if (calls === 2) Object.defineProperty(stat, 'size', { value: stat.size + 1 });
    return stat;
  };
  try {
    assert.throws(() => createTraversalBudget().readFile(file), /changed while reading|size/i);
  } finally {
    fs.fstatSync = originalFstat;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bounded reads reject a file truncated mid-read without returning a partial or uninitialized buffer', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-midread-'));
  const file = path.join(root, 'payload.bin');
  const originalReadSync = fs.readSync;
  try {
    // Truncate after the first (partial) chunk has been read: the next read
    // reports end-of-file while bytes are still owed to the caller.
    fs.writeFileSync(file, Buffer.alloc(200 * 1024, 0x61));
    let reads = 0;
    fs.readSync = (fd, buffer, offset, length, position) => {
      reads += 1;
      const count = originalReadSync(fd, buffer, offset, length, position);
      if (reads === 1) fs.truncateSync(file, count);
      return count;
    };
    let returned = null;
    assert.throws(
      () => { returned = createTraversalBudget().readFile(file, null, 'rel/midread.bin'); },
      (err) => err.message === 'file changed while reading: rel/midread.bin',
    );
    assert.strictEqual(returned, null);

    // Truncate after every byte was read: the post-read size check must still
    // reject the buffer.
    fs.writeFileSync(file, 'payload');
    fs.readSync = (fd, buffer, offset, length, position) => {
      const count = originalReadSync(fd, buffer, offset, length, position);
      fs.truncateSync(file, 3);
      return count;
    };
    assert.throws(
      () => createTraversalBudget().readFile(file, null, 'rel/late.bin'),
      (err) => err.message === 'file changed while reading: rel/late.bin',
    );
  } finally {
    fs.readSync = originalReadSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bounded directory reads stop at the entry budget before retaining a huge listing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-entries-'));
  try {
    for (let index = 0; index < 4; index += 1) fs.writeFileSync(path.join(root, `entry-${index}`), 'x');
    assert.throws(
      () => readDirectoryEntries(root, { budget: createTraversalBudget({ maxEntries: 2 }) }),
      /entry count/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recursive named-file listing preserves sorting, skips symlinks, and uses bounded directory reads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-skill-list-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-skill-outside-'));
  try {
    for (const name of ['z', 'a', 'ä']) {
      const directory = path.join(root, name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'SKILL.md'), name);
    }
    fs.writeFileSync(path.join(outside, 'SKILL.md'), 'outside');
    fs.symlinkSync(outside, path.join(root, 'linked'), 'dir');

    const binary = listFilesNamedRecursively(root, 'SKILL.md', { localeSort: false });
    assert.deepStrictEqual(binary.map((file) => path.relative(root, file).split(path.sep)[0]), ['a', 'z', 'ä']);
    const localized = listFilesNamedRecursively(root, 'SKILL.md', { localeSort: true });
    assert.deepStrictEqual(
      localized.map((file) => path.relative(root, file).split(path.sep)[0]),
      ['a', 'z', 'ä'].sort((left, right) => left.localeCompare(right)),
    );
    assert.throws(
      () => listFilesNamedRecursively(root, 'SKILL.md', { maxEntries: 1 }),
      /entry count/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('T1 golden: createTraversalBudget locks verbatim limit, cycle, entry, byte, file, and read errors', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-golden-')));
  try {
    for (const key of ['maxDepth', 'maxFiles', 'maxEntries', 'maxBytes']) {
      for (const bad of [-1, 1.5, Number.NaN, 'abc']) {
        assert.throws(
          () => createTraversalBudget({ [key]: bad }),
          (err) => err instanceof TypeError && err.message === `${key} must be a non-negative safe integer`,
        );
      }
    }

    const dir = path.join(root, 'dir');
    const nested = path.join(dir, 'nested');
    const fileA = path.join(dir, 'a.txt');
    const fileB = path.join(dir, 'b.txt');
    const missingDir = path.join(root, 'missing-dir');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(fileA, '1234');
    fs.writeFileSync(fileB, '5678');

    const depthBudget = createTraversalBudget({ maxDepth: 0 });
    assert.throws(
      () => depthBudget.enterDirectory(nested, 1),
      (err) => err.message === `maximum directory depth (0) exceeded: ${nested}`,
    );
    assert.throws(
      () => depthBudget.enterDirectory(missingDir, 0),
      (err) => err.message.startsWith(`unable to resolve directory while fingerprinting ${missingDir}: `),
    );
    const entered = depthBudget.enterDirectory(dir, 0);
    assert.throws(
      () => depthBudget.enterDirectory(dir, 0),
      (err) => err.message === `symlink cycle detected while fingerprinting: ${dir}`,
    );
    depthBudget.leaveDirectory(entered);

    const entryBudget = createTraversalBudget({ maxEntries: 1 });
    assert.throws(
      () => readDirectoryEntries(dir, { budget: entryBudget, sort: true }),
      (err) => err.message.startsWith(`maximum fingerprint entry count (1) exceeded: ${dir}${path.sep}`),
    );
    const directEntryBudget = createTraversalBudget({ maxEntries: 0 });
    assert.throws(
      () => directEntryBudget.accountEntry('rel/item.txt'),
      (err) => err.message === 'maximum fingerprint entry count (0) exceeded: rel/item.txt',
    );

    const byteBudget = createTraversalBudget({ maxBytes: 4 });
    assert.throws(
      () => byteBudget.accountBytes(-1, 'rel/bad.bin'),
      (err) => err.message === 'cannot account invalid byte size: rel/bad.bin',
    );
    assert.throws(
      () => byteBudget.accountBytes(5, 'rel/big.bin'),
      (err) => err.message === 'maximum fingerprint byte budget (4 bytes) exceeded: rel/big.bin',
    );

    const fileBudget = createTraversalBudget({ maxFiles: 1 });
    const dirStat = fs.lstatSync(dir);
    assert.throws(
      () => fileBudget.accountFile(dir, dirStat),
      (err) => err.message === `cannot fingerprint non-file entry: ${dir}`,
    );
    assert.throws(
      () => fileBudget.accountFile(fileA, { isFile: () => true, size: -1 }),
      (err) => err.message === `cannot fingerprint file with an invalid size: ${fileA}`,
    );
    assert.strictEqual(fileBudget.readFile(fileA, null, 'rel/a.txt').toString('utf8'), '1234');
    assert.throws(
      () => fileBudget.readFile(fileB, null, 'rel/b.txt'),
      (err) => err.message === 'maximum fingerprint file count (1) exceeded: rel/b.txt',
    );

    const readBudget = createTraversalBudget();
    assert.throws(
      () => readBudget.readFile(fileA, { isSymbolicLink: () => true }, 'rel/link.txt'),
      (err) => err.message === 'refusing to read symlink path: rel/link.txt',
    );
    assert.throws(
      () => readBudget.readFile(fileA, { dev: -1, ino: -1, isSymbolicLink: () => false }, 'rel/swapped.txt'),
      (err) => err.message === 'file identity changed before reading: rel/swapped.txt',
    );

    const originalReadSync = fs.readSync;
    fs.readSync = () => 0;
    try {
      assert.throws(
        () => readBudget.readFile(fileA, null, 'rel/truncated.txt'),
        (err) => err.message === 'file changed while reading: rel/truncated.txt',
      );
    } finally {
      fs.readSync = originalReadSync;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T1 golden: physical directory helpers lock verbatim ancestor, file, missing, and symlink errors', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-phys-golden-')));
  try {
    const realDir = path.join(root, 'real-dir');
    const symlinkTarget = path.join(root, 'symlink-dir');
    const nestedChild = path.join(symlinkTarget, 'child');
    const regularFile = path.join(root, 'regular-file');
    const missingDir = path.join(root, 'does-not-exist');
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, symlinkTarget);
    fs.writeFileSync(regularFile, 'file');

    assert.throws(
      () => ensurePhysicalDirectory(symlinkTarget, 'custom root'),
      (err) => err.message === `refusing symlinked custom root ancestor: ${symlinkTarget}`,
    );
    assert.throws(
      () => assertPhysicalDirectory(symlinkTarget, 'custom root'),
      (err) => err.message === `refusing symlinked custom root ancestor: ${symlinkTarget}`,
    );
    assert.strictEqual(
      physicalPackageRootError(symlinkTarget, 'custom root'),
      `refusing symlinked custom root ancestor: ${symlinkTarget}`,
    );

    assert.throws(
      () => ensurePhysicalDirectory(nestedChild, 'custom root'),
      (err) => err.message === `refusing symlinked custom root ancestor: ${symlinkTarget}`,
    );
    assert.throws(
      () => assertPhysicalDirectory(nestedChild, 'custom root'),
      (err) => err.message === `refusing symlinked custom root ancestor: ${symlinkTarget}`,
    );
    assert.strictEqual(
      physicalPackageRootError(nestedChild, 'custom root'),
      `refusing symlinked custom root ancestor: ${symlinkTarget}`,
    );

    assert.throws(
      () => ensurePhysicalDirectory(regularFile, 'custom root'),
      (err) => err.message === `custom root must be a directory: ${regularFile}`,
    );
    assert.throws(
      () => assertPhysicalDirectory(regularFile, 'custom root'),
      (err) => err.message === `custom root must be a directory: ${regularFile}`,
    );
    assert.strictEqual(
      physicalPackageRootError(regularFile, 'custom root'),
      `custom root must be a physical directory: ${regularFile}`,
    );

    assert.strictEqual(assertPhysicalDirectory(missingDir, 'custom root'), path.resolve(missingDir));
    assert.strictEqual(
      physicalPackageRootError(missingDir, 'custom root'),
      `custom root must be a physical directory: ${missingDir}`,
    );
    assert.strictEqual(physicalPackageRootError(realDir, 'custom root'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readBoundedJson follows a symlink only when asked and keeps the refusal messages', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-json-'));
  try {
    const real = path.join(root, 'real.json');
    fs.writeFileSync(real, '{"a":1}');
    const link = path.join(root, 'link.json');
    fs.symlinkSync(real, link);
    assert.strictEqual(readBoundedJson(link).error, 'path is a symlink');
    assert.strictEqual(readBoundedJson(link, undefined, { follow: false }).error, 'path is a symlink');
    const followed = readBoundedJson(link, 1024, { follow: true });
    assert.deepStrictEqual([followed.valid, followed.unsafe, followed.data], [true, false, { a: 1 }]);
    fs.symlinkSync(path.join(root, 'missing.json'), path.join(root, 'broken.json'));
    assert.strictEqual(readBoundedJson(path.join(root, 'broken.json'), 1024, { follow: true }).error, 'symlink target does not exist (broken link)');
    fs.symlinkSync(path.join(root, 'loop-b'), path.join(root, 'loop-a'));
    fs.symlinkSync(path.join(root, 'loop-a'), path.join(root, 'loop-b'));
    assert.strictEqual(readBoundedJson(path.join(root, 'loop-a'), 1024, { follow: true }).error, 'symlink loop');
    fs.mkdirSync(path.join(root, 'dir'));
    fs.symlinkSync(path.join(root, 'dir'), path.join(root, 'dir-link'));
    const dir = readBoundedJson(path.join(root, 'dir-link'), 1024, { follow: true });
    assert.deepStrictEqual([dir.present, dir.unsafe, dir.valid, dir.error], [true, true, false, 'symlink target is not a regular file']);
    const big = readBoundedJson(link, 3, { follow: true });
    assert.deepStrictEqual([big.unsafe, big.valid, big.error], [false, false, 'file exceeds 3 bytes']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testIsInsideByFileIdentity_AncestorIsParentUnderOtherSpelling_ReturnsTrue', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-identity-')));
  try {
    const project = path.join(root, 'project');
    const sibling = path.join(root, 'sibling');
    for (const directory of [path.join(project, 'bin'), sibling]) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'claude'), '');
    }
    const alias = path.join(root, 'alias');
    fs.symlinkSync(project, alias);
    const otherSpelling = path.join(alias, 'bin', 'claude');
    assert.strictEqual(isInside(project, otherSpelling), false);
    assert.strictEqual(isInsideByFileIdentity(project, otherSpelling), true);
    assert.strictEqual(isInsideByFileIdentity(project, project), true);
    assert.strictEqual(isInsideByFileIdentity(project, path.join(sibling, 'claude')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testIsInsideByFileIdentity_MissingCandidateOrParent_Throws', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-identity-missing-'));
  try {
    const missing = path.join(root, 'missing');
    assert.throws(() => isInsideByFileIdentity(root, missing), { code: 'ENOENT' });
    assert.throws(() => isInsideByFileIdentity(missing, root), { code: 'ENOENT' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- child process ---

// The child hangs; its grandchild writes `started` at once and `marker` late, and
// hangs too. Both record their pid in `pids`.
function hangingFixture(prefix, preamble) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const child = path.join(root, 'child.js');
  const marker = path.join(root, 'grandchild-ran');
  const started = path.join(root, 'grandchild-started');
  const pids = path.join(root, 'pids');
  const record = `require('node:fs').appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); `;
  const hang = `setTimeout(() => {}, ${CHILD_LIFETIME_MS});`;
  const write = (markerDelayMs) => fs.writeFileSync(child, [
    "const { spawn } = require('node:child_process');",
    record,
    `spawn(process.execPath, ['-e', ${JSON.stringify(`${preamble}${record}require('node:fs').writeFileSync(${JSON.stringify(started)}, 'up'); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), ${markerDelayMs}); ${hang}`)}], { stdio: 'ignore' });`,
    hang,
  ].join('\n'));
  return { root, child, marker, started, pids, write };
}

const fixture = () => hangingFixture('dhpk-bounded-child-', '');

const stubbornFixture = () => hangingFixture('dhpk-bounded-stubborn-', "process.on('SIGTERM', () => {}); ");

function runUntilStarted({ child, marker, started, write }) {
  return runUntilKilled({
    limitMs: 2000,
    run: (limit) => {
      fs.rmSync(started, { force: true });
      fs.rmSync(marker, { force: true });
      // Late enough that the grandchild cannot write before the kill.
      write(limit + 6000);
      return callWithOuterLimit(require.resolve('../scripts/lib/bounded-child-process'), 'runNodeTest',
        [child, { timeoutMs: limit, env: process.env }]);
    },
    killed: (result) => result.error?.code === 'ETIMEDOUT',
    reached: () => fs.existsSync(started),
  }).result;
}

function stubbornDirectFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-direct-'));
  const child = path.join(root, 'child.js');
  const marker = path.join(root, 'direct-ran');
  fs.writeFileSync(child, [
    "process.on('SIGTERM', () => {});",
    `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 1500);`,
  ].join('\n'));
  return { root, child, marker };
}

function normalDescendantFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-normal-'));
  const child = path.join(root, 'child.js');
  const marker = path.join(root, 'normal-descendant-ran');
  fs.writeFileSync(child, [
    "const { spawn } = require('node:child_process');",
    `spawn(process.execPath, ['-e', ${JSON.stringify(`setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done'), 250)`)}], { stdio: 'ignore' });`,
  ].join('\n'));
  return { root, child, marker };
}

test('timed-out Node test leaves no grandchild running in the process group', () => {
  const hanging = fixture();
  const { root, marker, pids } = hanging;
  try {
    const result = runUntilStarted(hanging);
    assert.ok(result.error, 'spawnSync should report the timeout');
    assert.strictEqual(result.error.code, 'ETIMEDOUT');
    assert.ok(Number.isSafeInteger(result.pid) && result.pid > 0, 'result must carry the child pid');
    assert.strictEqual(pollUntil(() => processGroupGone(result.pid)), true, 'process group must be gone');
    assert.strictEqual(fs.existsSync(marker), false, 'grandchild must be terminated with its test group');
  } finally {
    killRecorded(pids);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('timed-out Node test force-kills descendants that ignore SIGTERM', () => {
  const hanging = stubbornFixture();
  const { root, marker, pids } = hanging;
  try {
    const result = runUntilStarted(hanging);
    assert.ok(result.error, 'spawnSync should report the timeout');
    assert.strictEqual(result.error.code, 'ETIMEDOUT');
    assert.ok(Number.isSafeInteger(result.pid) && result.pid > 0, 'result must carry the child pid');
    assert.strictEqual(pollUntil(() => processGroupGone(result.pid)), true, 'process group must be gone');
    assert.strictEqual(fs.existsSync(marker), false, 'stubborn descendants must be force-killed with their test group');
  } finally {
    killRecorded(pids);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('timed-out Node test force-kills a direct child that ignores SIGTERM', () => {
  const { root, child, marker } = stubbornDirectFixture();
  try {
    const result = runNodeTest(child, { timeoutMs: 100, env: process.env });
    assert.ok(result.error, 'spawnSync should report the timeout');
    assert.strictEqual(result.error.code, 'ETIMEDOUT');
    assert.strictEqual(result.signal, 'SIGKILL');
    assert.strictEqual(result.status, null);
    assert.strictEqual(fs.existsSync(marker), false, 'direct child must not finish after the timeout');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('successful Node test does not kill a descendant that is still flushing its result', () => {
  const { root, child, marker } = normalDescendantFixture();
  try {
    const result = runNodeTest(child, { timeoutMs: 10000, env: process.env });
    assert.strictEqual(result.status, 0, result.error && result.error.message);
    assert.strictEqual(pollUntil(() => hasContent(marker)), true, 'normal completion must not race descendant output cleanup');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('bounded-io');
