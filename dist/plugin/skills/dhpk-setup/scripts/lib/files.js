'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Refusal } = require('./refusal');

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

module.exports = { inspect, lstatIfPresent, pruneEmptyDirectories, refuseLink, sha256, writeAtomic };
