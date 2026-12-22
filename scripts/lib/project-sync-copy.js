'use strict';

// Temporary-copy runner for project-sync dry runs. Copies only the four
// project subtrees the installer reads or writes, maps copy paths back to
// the real project root, compares trees ignoring volatile receipt fields,
// and removes the copy in a finally block.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { sha256Hex } = require('./content-fingerprint');
const { shellWord } = require('./plan-boundary-envelope');

const PROJECT_COPY_PATHS = Object.freeze(['.codex', '.cursor', '.agents', '.claude/skills']);
const TOP_LEVEL_DIRS = new Set(['.codex', '.cursor', '.agents', '.claude']);
const VOLATILE_RECEIPT_FIELDS = new Map([
  ['.codex/.dhpk-installed.json', ['installed_at', 'transaction_id', 'reconciliation']],
  ['.cursor/.dhpk-installed.json', ['installed_at', 'transaction_id', 'reconciliation']],
  ['.agents/.dhpk-installed.json', ['rollback', 'receiptFingerprint']],
]);
const IGNORED_COPY_PATHS = new Set(['.agents/.dhpk-projection-rollback']);

function copyError(message) {
  return Object.assign(new Error(message), { code: 'DRY_RUN_COPY_FAILED' });
}

function lstatSafe(target, allowNotDir = false) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || (allowNotDir && error.code === 'ENOTDIR'))) return null;
    throw error;
  }
}

function isSupportedEntry(stat) {
  return Boolean(stat && (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink()));
}

function isInsideDir(candidate, parent) {
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

function resolveSafeTmpBase(projectRoot) {
  const lexicalProject = path.resolve(projectRoot);
  let realProject = lexicalProject;
  try { realProject = fs.realpathSync(lexicalProject); } catch (_) { /* project may not exist yet */ }
  const lexicalTmp = path.resolve(os.tmpdir());
  let tmpBase;
  try {
    tmpBase = fs.realpathSync(lexicalTmp);
    if (!fs.statSync(tmpBase).isDirectory()) throw new Error('temporary directory is not a directory');
  } catch (error) {
    throw copyError(`cannot create dry-run project copy: ${error.message}`);
  }
  if (isInsideDir(tmpBase, realProject) || isInsideDir(lexicalTmp, lexicalProject)) {
    throw copyError(`cannot create dry-run project copy: temporary directory '${tmpBase}' is inside project root '${realProject}'`);
  }
  return tmpBase;
}

function copyProjectPaths(projectRoot, copyRoot) {
  for (const rel of PROJECT_COPY_PATHS) {
    const src = path.join(projectRoot, ...rel.split('/'));
    const stat = lstatSafe(src, rel === '.claude/skills');
    if (!isSupportedEntry(stat)) continue;
    const dst = path.join(copyRoot, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    if (rel === '.claude/skills') fs.chmodSync(path.dirname(dst), 0o700);
    fs.cpSync(src, dst, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      filter: (entry) => isSupportedEntry(lstatSafe(entry)),
    });
  }
}

function mapStrings(value, replacements) {
  if (typeof value === 'string') {
    let text = value;
    for (const [from, to] of replacements) text = text.split(from).join(to);
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, replacements));
  if (value && typeof value === 'object') {
    const mapped = {};
    for (const [key, entry] of Object.entries(value)) mapped[key] = mapStrings(entry, replacements);
    return mapped;
  }
  return value;
}

function stripVolatileReceiptFields(buffer, fields) {
  try {
    const doc = JSON.parse(buffer.toString('utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
    const cleaned = { ...doc };
    for (const field of fields) delete cleaned[field];
    return cleaned;
  } catch (_) {
    return null;
  }
}

function filesDiffer(leftPath, rightPath, relPath, leftStat, rightStat) {
  if (leftStat.size === rightStat.size && leftStat.mtimeMs === rightStat.mtimeMs) return false;
  const volatileFields = VOLATILE_RECEIPT_FIELDS.get(relPath);
  if (volatileFields) {
    const leftBuf = fs.readFileSync(leftPath);
    const rightBuf = fs.readFileSync(rightPath);
    const leftDoc = stripVolatileReceiptFields(leftBuf, volatileFields);
    const rightDoc = stripVolatileReceiptFields(rightBuf, volatileFields);
    if (leftDoc && rightDoc) return !isDeepStrictEqual(leftDoc, rightDoc);
    return !leftBuf.equals(rightBuf);
  }
  if (leftStat.size !== rightStat.size) return true;
  return sha256Hex(fs.readFileSync(leftPath)) !== sha256Hex(fs.readFileSync(rightPath));
}

function sortedSupportedNames(dirPath, relPath) {
  return fs.readdirSync(dirPath)
    .filter((name) => !IGNORED_COPY_PATHS.has(`${relPath}/${name}`) && isSupportedEntry(lstatSafe(path.join(dirPath, name))))
    .sort();
}

function entriesDiffer(leftPath, rightPath, relPath) {
  if (IGNORED_COPY_PATHS.has(relPath)) return false;
  const leftStat = lstatSafe(leftPath, relPath === '.claude/skills');
  const rightStat = lstatSafe(rightPath, relPath === '.claude/skills');
  const left = isSupportedEntry(leftStat) ? leftStat : null;
  const right = isSupportedEntry(rightStat) ? rightStat : null;
  if (!left && !right) return false;
  if (!left || !right) return true;
  if (left.isSymbolicLink() || right.isSymbolicLink()) {
    return !left.isSymbolicLink() || !right.isSymbolicLink() || fs.readlinkSync(leftPath) !== fs.readlinkSync(rightPath);
  }
  if (left.isDirectory() || right.isDirectory()) {
    if (!left.isDirectory() || !right.isDirectory()) return true;
    const leftNames = sortedSupportedNames(leftPath, relPath);
    const rightNames = sortedSupportedNames(rightPath, relPath);
    if (leftNames.length !== rightNames.length) return true;
    for (let i = 0; i < leftNames.length; i += 1) {
      if (leftNames[i] !== rightNames[i]) return true;
      if (entriesDiffer(path.join(leftPath, leftNames[i]), path.join(rightPath, rightNames[i]), `${relPath}/${leftNames[i]}`)) {
        return true;
      }
    }
    return false;
  }
  return filesDiffer(leftPath, rightPath, relPath, left, right);
}

function hasUnexpectedTopLevel(copyRoot) {
  for (const name of fs.readdirSync(copyRoot)) {
    if (!TOP_LEVEL_DIRS.has(name)) return true;
  }
  const claudeDir = lstatSafe(path.join(copyRoot, '.claude'));
  if (!claudeDir) return false;
  if (!claudeDir.isDirectory()) return true;
  return fs.readdirSync(path.join(copyRoot, '.claude')).some((name) => name !== 'skills');
}

function projectCopyChanged(projectRoot, copyRoot) {
  if (hasUnexpectedTopLevel(copyRoot)) return true;
  return PROJECT_COPY_PATHS.some((rel) => entriesDiffer(
    path.join(projectRoot, ...rel.split('/')),
    path.join(copyRoot, ...rel.split('/')),
    rel,
  ));
}

function mapCopyErrorMessage(message, projectRoot, copyRoot, box) {
  const replacements = [];
  if (copyRoot) replacements.push([shellWord(copyRoot), shellWord(projectRoot)], [copyRoot, projectRoot]);
  if (box) replacements.push([shellWord(box), shellWord(projectRoot)], [box, projectRoot]);
  return replacements.length > 0 ? mapStrings(message, replacements) : message;
}

function makeDirsWritable(target) {
  const stat = lstatSafe(target);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
  try {
    fs.chmodSync(target, (stat.mode & 0o777) | 0o700);
  } catch (_) { /* let rmSync report any remaining permission failure */ }
  let entries;
  try {
    entries = fs.readdirSync(target);
  } catch (_) {
    return;
  }
  for (const name of entries) makeDirsWritable(path.join(target, name));
}

function withProjectCopy(projectRoot, fn) {
  const tmpBase = resolveSafeTmpBase(projectRoot);
  let box = null;
  let copyRoot = null;
  let fnSucceeded = false;
  try {
    try {
      box = fs.mkdtempSync(path.join(tmpBase, 'dhpk dry-run-'));
      fs.chmodSync(box, 0o700);
      copyRoot = path.join(box, 'project');
      fs.mkdirSync(copyRoot, { mode: 0o700 });
      fs.chmodSync(copyRoot, 0o700);
      copyProjectPaths(projectRoot, copyRoot);
    } catch (error) {
      if (error && error.code === 'DRY_RUN_COPY_FAILED') throw error;
      const message = mapCopyErrorMessage(error.message, projectRoot, copyRoot, box);
      throw copyError(`cannot create dry-run project copy: ${message}`);
    }
    const result = fn(copyRoot);
    const changed = projectCopyChanged(projectRoot, copyRoot);
    const replacements = [
      [shellWord(copyRoot), shellWord(projectRoot)],
      [copyRoot, projectRoot],
    ];
    const mapped = mapStrings(result, replacements);
    fnSucceeded = true;
    return { ...mapped, changed };
  } finally {
    if (box) {
      try {
        makeDirsWritable(box);
        fs.rmSync(box, { recursive: true, force: true });
      } catch (cleanupError) {
        if (fnSucceeded) {
          const message = mapCopyErrorMessage(cleanupError.message, projectRoot, copyRoot, box);
          throw copyError(`cannot remove dry-run project copy: ${message}`);
        }
      }
    }
  }
}

module.exports = { withProjectCopy };
