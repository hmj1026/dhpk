'use strict';

// The files and the receipt below one Codex directory.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const RECEIPT_NAME = '.dhpk-agents.json';
const RECEIPT_SCHEMA = 'dhpk.codex-agents-receipt.v1';

// A refusal ends the run with exit status 2 and names its reason and next step.
class Refusal extends Error {
  constructor(reason, message, next) {
    super(message);
    this.reason = reason;
    this.next = next;
  }
}

// Only these two subtrees are ever written or removed, so config.toml stays out of reach.
function isSafeName(name) {
  if (!/^(?:agents\/[^/]+\.toml|dhpk\/.+)$/.test(name) || /[\\\0]/.test(name)) return false;
  return name.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function lstatIfPresent(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function refuseLink(file) {
  throw new Refusal('TARGET_IS_LINK', `This target is a symbolic link: ${file}.`,
    `Remove the link ${file} or replace it with a real file or directory, then run the command again.`);
}

// Checks every path component below the Codex directory, the target included.
function inspect(codexDir, name) {
  const segments = name.split('/');
  let current = codexDir;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    const stat = lstatIfPresent(current);
    if (!stat) return { kind: 'absent' };
    if (stat.isSymbolicLink()) refuseLink(current);
    const isTarget = index === segments.length - 1;
    if (isTarget ? !stat.isFile() : !stat.isDirectory()) {
      return { kind: 'blocked', at: segments.slice(0, index + 1).join('/') };
    }
  }
  return { kind: 'file', digest: sha256(fs.readFileSync(current)) };
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o644 });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// Removes the directories below dhpk/ that the removed files left empty.
function pruneEmptyDirectories(codexDir, names) {
  const directories = new Set();
  for (const name of names) {
    for (let parent = path.posix.dirname(name); parent === 'dhpk' || parent.startsWith('dhpk/'); parent = path.posix.dirname(parent)) {
      directories.add(parent);
    }
  }
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(path.join(codexDir, directory));
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isHashMap(value) {
  return isObject(value) && Object.entries(value)
    .every(([name, digest]) => isSafeName(name) && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
}

function isReceipt(value) {
  return isObject(value) && value.schema === RECEIPT_SCHEMA && typeof value.version === 'string'
    && ['user', 'project'].includes(value.scope) && isHashMap(value.files)
    && (value.pending === undefined || isHashMap(value.pending));
}

// `pending` holds the hash of a file that was being written when a run stopped.
function readReceipt(codexDir) {
  const file = path.join(codexDir, RECEIPT_NAME);
  const stat = lstatIfPresent(file);
  if (!stat) return null;
  if (stat.isSymbolicLink()) refuseLink(file);
  let receipt = null;
  if (stat.isFile()) {
    try { receipt = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (!isReceipt(receipt)) {
    throw new Refusal('RECEIPT_INVALID', `The receipt is not valid: ${file}.`,
      `Move ${file} away, then run the command again. The files that it listed then count as unowned.`);
  }
  return { ...receipt, pending: receipt.pending || {} };
}

function saveReceipt(codexDir, { version, scope, files, pending }) {
  const document = {
    schema: RECEIPT_SCHEMA,
    version,
    scope,
    files,
    ...(Object.keys(pending).length ? { pending } : {}),
  };
  writeAtomic(path.join(codexDir, RECEIPT_NAME), `${JSON.stringify(document, null, 2)}\n`);
}

function deleteReceipt(codexDir) {
  fs.rmSync(path.join(codexDir, RECEIPT_NAME), { force: true });
}

module.exports = {
  Refusal,
  deleteReceipt,
  inspect,
  isSafeName,
  lstatIfPresent,
  pruneEmptyDirectories,
  readReceipt,
  refuseLink,
  saveReceipt,
  sha256,
  writeAtomic,
};
