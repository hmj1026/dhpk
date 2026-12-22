'use strict';

// Temporary-copy runner for project-sync dry runs: copies the four project
// subtrees, maps paths back, compares ignoring volatile receipt fields, and cleans up.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { shellWord } = require('./plan-boundary-envelope');

const PROJECT_COPY_PATHS = Object.freeze(['.codex', '.cursor', '.agents', '.claude/skills']);
const VOLATILE_RECEIPT_FIELDS = new Map([
  ['.codex/.dhpk-installed.json', ['installed_at', 'transaction_id', 'reconciliation']],
  ['.cursor/.dhpk-installed.json', ['installed_at', 'transaction_id', 'reconciliation']],
  ['.agents/.dhpk-installed.json', ['rollback', 'receiptFingerprint']],
]);
const IGNORED_COPY_PATHS = new Set(['.agents/.dhpk-projection-rollback']);

const copyError = (message) => Object.assign(new Error(message), { code: 'DRY_RUN_COPY_FAILED' });

function lstatSafe(target, allowNotDir = false) {
  try { return fs.lstatSync(target); } catch (error) {
    if (error && (error.code === 'ENOENT' || (allowNotDir && error.code === 'ENOTDIR'))) return null;
    throw error;
  }
}

const isSupportedEntry = (stat) => Boolean(stat && (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink()));

function resolveSafeTmpBase(projectRoot) {
  let realProject = path.resolve(projectRoot);
  try { realProject = fs.realpathSync(realProject); } catch (_) { /* project may not exist yet */ }
  let tmpBase;
  try {
    tmpBase = fs.realpathSync(path.resolve(os.tmpdir()));
    if (!fs.statSync(tmpBase).isDirectory()) throw new Error('temporary directory is not a directory');
  } catch (error) {
    throw copyError(`cannot create dry-run project copy: ${error.message}`);
  }
  if (tmpBase === realProject || tmpBase.startsWith(`${realProject}${path.sep}`)) {
    throw copyError(`cannot create dry-run project copy: temporary directory '${tmpBase}' is inside project root '${realProject}'`);
  }
  return tmpBase;
}

function copyProjectPaths(projectRoot, copyRoot) {
  for (const rel of PROJECT_COPY_PATHS) {
    const src = path.join(projectRoot, ...rel.split('/'));
    if (!isSupportedEntry(lstatSafe(src, rel === '.claude/skills'))) continue;
    const dst = path.join(copyRoot, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, filter: (e) => isSupportedEntry(lstatSafe(e)) });
  }
}

function mapStrings(value, replacements) {
  if (typeof value === 'string') return replacements.reduce((t, [from, to]) => t.split(from).join(to), value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, replacements));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, replacements)]));
  return value;
}

function stripVolatileReceiptFields(buffer, fields) {
  try {
    const doc = JSON.parse(buffer.toString('utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
    const cleaned = { ...doc };
    for (const field of fields) delete cleaned[field];
    return cleaned;
  } catch (_) { return null; }
}

function filesDiffer(leftPath, rightPath, relPath, leftStat, rightStat) {
  if (leftStat.size === rightStat.size && leftStat.mtimeMs === rightStat.mtimeMs) return false;
  const volatileFields = VOLATILE_RECEIPT_FIELDS.get(relPath);
  if (!volatileFields && leftStat.size !== rightStat.size) return true;
  const leftBuf = fs.readFileSync(leftPath);
  const rightBuf = fs.readFileSync(rightPath);
  if (volatileFields) {
    const leftDoc = stripVolatileReceiptFields(leftBuf, volatileFields);
    const rightDoc = stripVolatileReceiptFields(rightBuf, volatileFields);
    if (leftDoc && rightDoc) return !isDeepStrictEqual(leftDoc, rightDoc);
  }
  return !leftBuf.equals(rightBuf);
}

function sortedSupportedNames(dirPath, relPath) {
  return fs.readdirSync(dirPath)
    .filter((name) => !IGNORED_COPY_PATHS.has(`${relPath}/${name}`) && isSupportedEntry(lstatSafe(path.join(dirPath, name))))
    .sort();
}

function entriesDiffer(leftPath, rightPath, relPath) {
  const left = isSupportedEntry(lstatSafe(leftPath, relPath === '.claude/skills')) ? lstatSafe(leftPath, relPath === '.claude/skills') : null;
  const right = isSupportedEntry(lstatSafe(rightPath, relPath === '.claude/skills')) ? lstatSafe(rightPath, relPath === '.claude/skills') : null;
  if (!left && !right) return false;
  if (!left || !right) return true;
  if (left.isSymbolicLink() || right.isSymbolicLink()) {
    return !left.isSymbolicLink() || !right.isSymbolicLink() || fs.readlinkSync(leftPath) !== fs.readlinkSync(rightPath);
  }
  if (left.isDirectory() || right.isDirectory()) {
    if (!left.isDirectory() || !right.isDirectory()) return true;
    const leftNames = sortedSupportedNames(leftPath, relPath);
    const rightNames = sortedSupportedNames(rightPath, relPath);
    return leftNames.length !== rightNames.length || leftNames.some((name, idx) => (
      name !== rightNames[idx] || entriesDiffer(path.join(leftPath, name), path.join(rightPath, rightNames[idx]), `${relPath}/${name}`)
    ));
  }
  return filesDiffer(leftPath, rightPath, relPath, left, right);
}

function makeDirsWritable(target) {
  const stat = lstatSafe(target);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
  try { fs.chmodSync(target, (stat.mode & 0o777) | 0o700); } catch (_) { /* rmSync reports failure */ }
  let entries;
  try { entries = fs.readdirSync(target); } catch (_) { return; }
  for (const name of entries) makeDirsWritable(path.join(target, name));
}

function withProjectCopy(projectRoot, fn) {
  const tmpBase = resolveSafeTmpBase(projectRoot);
  let box = null;
  let copyRoot = null;
  let fnSucceeded = false;
  const pathPairs = () => [
    ...(copyRoot ? [[shellWord(copyRoot), shellWord(projectRoot)], [copyRoot, projectRoot]] : []),
    ...(box ? [[shellWord(box), shellWord(projectRoot)], [box, projectRoot]] : []),
  ];
  try {
    try {
      box = fs.mkdtempSync(path.join(tmpBase, 'dhpk dry-run-'));
      copyRoot = path.join(box, 'project');
      fs.mkdirSync(copyRoot, { mode: 0o700 });
      copyProjectPaths(projectRoot, copyRoot);
    } catch (error) {
      if (error && error.code === 'DRY_RUN_COPY_FAILED') throw error;
      throw copyError(`cannot create dry-run project copy: ${mapStrings(error.message, pathPairs())}`);
    }
    const result = fn(copyRoot);
    const changed = PROJECT_COPY_PATHS.some((rel) => entriesDiffer(
      path.join(projectRoot, ...rel.split('/')),
      path.join(copyRoot, ...rel.split('/')),
      rel,
    ));
    const mapped = mapStrings(result, [[shellWord(copyRoot), shellWord(projectRoot)], [copyRoot, projectRoot]]);
    fnSucceeded = true;
    return { ...mapped, changed };
  } finally {
    if (box) {
      try {
        makeDirsWritable(box);
        fs.rmSync(box, { recursive: true, force: true });
      } catch (cleanupError) {
        if (fnSucceeded) throw copyError(`cannot remove dry-run project copy: ${mapStrings(cleanupError.message, pathPairs())}`);
      }
    }
  }
}

module.exports = { withProjectCopy };
