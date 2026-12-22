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

// Null for a missing path and for a socket, pipe or device, which the installer never writes.
function entryStat(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink() ? stat : null;
}

// A project that does not exist yet has nothing to copy; a file is no project.
function realProjectPath(projectRoot) {
  try {
    const real = fs.realpathSync(projectRoot);
    if (!fs.statSync(real).isDirectory()) throw new Error(`project root '${projectRoot}' is not a directory`);
    return real;
  } catch (error) {
    if (error.code === 'ENOENT') return path.resolve(projectRoot);
    throw error;
  }
}

function tmpBaseOutside(projectRoot) {
  const realProject = realProjectPath(projectRoot);
  const tmpBase = fs.realpathSync(os.tmpdir());
  if (tmpBase === realProject || tmpBase.startsWith(`${realProject}${path.sep}`)) {
    throw new Error(`temporary directory '${tmpBase}' is inside project root '${realProject}'`);
  }
  return tmpBase;
}

function copyProjectPaths(projectRoot, copyRoot) {
  for (const rel of PROJECT_COPY_PATHS) {
    const src = path.join(projectRoot, rel);
    if (!entryStat(src)) continue;
    const dst = path.join(copyRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    fs.cpSync(src, dst, {
      recursive: true, verbatimSymlinks: true, preserveTimestamps: true, filter: (entry) => entryStat(entry) !== null,
    });
  }
}

function mapStrings(value, replacements) {
  if (typeof value === 'string') return replacements.reduce((text, [from, to]) => text.split(from).join(to), value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, replacements));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, replacements)]));
  }
  return value;
}

function stripVolatileReceiptFields(buffer, fields) {
  try {
    const doc = JSON.parse(buffer.toString('utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
    return Object.fromEntries(Object.entries(doc).filter(([key]) => !fields.includes(key)));
  } catch (_) {
    return null;
  }
}

function filesDiffer(leftPath, rightPath, relPath, leftStat, rightStat) {
  if (leftStat.size === rightStat.size && leftStat.mtimeMs === rightStat.mtimeMs) return false;
  const volatileFields = VOLATILE_RECEIPT_FIELDS.get(relPath);
  if (!volatileFields && leftStat.size !== rightStat.size) return true;
  const left = fs.readFileSync(leftPath);
  const right = fs.readFileSync(rightPath);
  if (volatileFields) {
    const leftDoc = stripVolatileReceiptFields(left, volatileFields);
    const rightDoc = stripVolatileReceiptFields(right, volatileFields);
    if (leftDoc && rightDoc) return !isDeepStrictEqual(leftDoc, rightDoc);
  }
  return !left.equals(right);
}

function comparableNames(dirPath, relPath) {
  return fs.readdirSync(dirPath)
    .filter((name) => !IGNORED_COPY_PATHS.has(`${relPath}/${name}`) && entryStat(path.join(dirPath, name)))
    .sort();
}

function entriesDiffer(leftPath, rightPath, relPath) {
  const left = entryStat(leftPath);
  const right = entryStat(rightPath);
  if (!left || !right) return left !== right;
  if (left.isSymbolicLink() || right.isSymbolicLink()) {
    return !left.isSymbolicLink() || !right.isSymbolicLink() || fs.readlinkSync(leftPath) !== fs.readlinkSync(rightPath);
  }
  if (left.isDirectory() !== right.isDirectory()) return true;
  if (left.isFile()) return filesDiffer(leftPath, rightPath, relPath, left, right);
  const names = comparableNames(leftPath, relPath);
  return !isDeepStrictEqual(names, comparableNames(rightPath, relPath))
    || names.some((name) => entriesDiffer(path.join(leftPath, name), path.join(rightPath, name), `${relPath}/${name}`));
}

// A copied directory keeps its mode, and rmSync cannot empty a read-only one.
function removeCopy(box) {
  const makeWritable = (dir) => {
    fs.chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) makeWritable(path.join(dir, entry.name));
    }
  };
  makeWritable(box);
  fs.rmSync(box, { recursive: true, force: true });
}

function withProjectCopy(projectRoot, fn) {
  let box = null;
  let copyRoot = null;
  let finished = false;
  const toProject = (value) => (box ? mapStrings(value, [
    [shellWord(copyRoot), shellWord(projectRoot)], [copyRoot, projectRoot], [box, projectRoot],
  ]) : value);
  try {
    try {
      box = fs.mkdtempSync(path.join(tmpBaseOutside(projectRoot), 'dhpk dry-run-'));
      copyRoot = path.join(box, 'project');
      fs.mkdirSync(copyRoot, { mode: 0o700 });
      copyProjectPaths(projectRoot, copyRoot);
    } catch (error) {
      throw copyError(`cannot create dry-run project copy: ${toProject(error.message)}`);
    }
    const result = fn(copyRoot);
    const changed = PROJECT_COPY_PATHS.some((rel) => entriesDiffer(path.join(projectRoot, rel), path.join(copyRoot, rel), rel));
    finished = true;
    return { ...toProject(result), changed };
  } finally {
    try {
      if (box) removeCopy(box);
    } catch (error) {
      if (finished) throw copyError(`cannot remove dry-run project copy: ${toProject(error.message)}`);
    }
  }
}

module.exports = { withProjectCopy };
