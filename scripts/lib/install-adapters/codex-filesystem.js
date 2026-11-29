'use strict';

// Checked filesystem operations and fingerprints for native projection artifacts.
const { ValueError, errnoIs, isDirFollow, isFileFollow, isLink, isOSError, isStr, lexists, lstatOrNull, pathExists, pyRepr, realpath, uuidHex } = require('./python-compat');
const crypto = require('node:crypto');
const { directoryDigest, fileLeafDigest, isBytecodeName, linkLeafDigest } = require('../content-fingerprint');
const fs = require('node:fs');
const path = require('node:path');

const O_DIRECTORY = fs.constants.O_DIRECTORY || 0;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const TREE_READ_BUFFER = Buffer.allocUnsafe(1024 * 1024);

function createInstallerFilesystem({
  CODEX_ROOT, DEST_REL, MANIFEST, PLUGIN_ROOT, isWithin,
}) {
  function validateSourceTree(source, label = 'distribution source', allowedRoots = null, allowBrokenSymlinks = false) {
    const roots = allowedRoots || [PLUGIN_ROOT];
    const contained = (candidate) => roots.some((root) => isWithin(candidate, root));
    if (!lexists(source) || !contained(source)) throw new ValueError(`${label} escapes the plugin root: ${source}`);
    if (!allowBrokenSymlinks && isLink(source) && !pathExists(source)) throw new ValueError(`${label} is a broken symlink: ${source}`);
    if (!isDirFollow(source)) return;
    // os.walk(followlinks=False): descend only into physical directories.
    const visit = (current) => {
      let names;
      try {
        names = fs.readdirSync(current);
      } catch (_) {
        return;
      }
      const directories = [];
      for (const name of names) {
        const child = path.join(current, name);
        const stat = lstatOrNull(child);
        if (!stat) continue;
        if (stat.isSymbolicLink()) {
          if (!contained(child)) throw new ValueError(`${label} symlink escapes the plugin root: ${child}`);
          if (!allowBrokenSymlinks && !pathExists(child)) throw new ValueError(`${label} contains a broken symlink: ${child}`);
        } else if (stat.isDirectory()) directories.push(child);
      }
      for (const directory of directories) visit(directory);
    };
    visit(source);
  }

  function ensureCodexRootSafe() {
    if (lexists(CODEX_ROOT) && isLink(CODEX_ROOT)) throw new ValueError(`project ${DEST_REL} is a symlink; refusing to mutate outside the project`);
  }

  function ensureManifestSafe() {
    ensureCodexRootSafe();
    if (!lexists(MANIFEST)) return;
    if (isLink(MANIFEST)) throw new ValueError(`project ${DEST_REL} receipt is a symlink; refusing to follow it`);
    if (!isFileFollow(MANIFEST)) throw new ValueError(`project ${DEST_REL} receipt is not a regular file; refusing to mutate it`);
  }

  // Reject aliases in the destination parent chain, not just the leaf.
  function hasSymlinkAncestor(candidate) {
    let current = path.resolve(candidate);
    const root = path.resolve(CODEX_ROOT);
    while (current !== root) {
      if (!isWithin(current, root)) return true;
      if (isLink(current)) return true;
      const parent = path.dirname(current);
      if (parent === current) return true;
      current = parent;
    }
    return false;
  }

  // os.path.normpath for a POSIX relative path.
  function normpath(relative) {
    const parts = [];
    for (const part of relative.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push(part);
    }
    const joined = parts.join('/');
    return joined || '.';
  }

  function safeDestination(relative) {
    if (!isStr(relative) || !relative || relative.includes('\x00') || relative.includes('\\')) throw new ValueError('receipt destination is not a valid relative path');
    const normalized = normpath(relative);
    if (path.isAbsolute(relative) || (relative.length > 1 && relative[1] === ':') || normalized !== relative || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
      throw new ValueError(`receipt destination escapes project ${DEST_REL}: ${relative}`);
    }
    ensureCodexRootSafe();
    const destination = path.join(CODEX_ROOT, ...relative.split('/'));
    const rootReal = realpath(CODEX_ROOT);
    const parent = path.dirname(destination);
    if (hasSymlinkAncestor(parent)) throw new ValueError(`receipt destination has a symlinked parent: ${relative}`);
    if (!isWithin(parent, rootReal)) throw new ValueError(`receipt destination parent escapes project ${DEST_REL}: ${relative}`);
    if (lexists(destination) && !isLink(destination) && !isWithin(destination, rootReal)) throw new ValueError(`receipt destination escapes project ${DEST_REL}: ${relative}`);
    return destination;
  }

  // Require every directory-handle leaf to be exactly one path component.
  function validateFdName(name) {
    if (!isStr(name) || !name || name === '.' || name === '..' || name.includes('\x00') || name.includes('/')) {
      throw new ValueError(`file descriptor entry name is not a single component: ${pyRepr(name)}`);
    }
    return name;
  }

  // Walks a destination-root descendant one component at a time, refusing
  // symlinked components; creates missing ones with mode 0700 when asked.
  function openRelativeDirectory(relative, { create = false } = {}) {
    const components = relative.split('/').filter(Boolean).map(validateFdName);
    let current = CODEX_ROOT;
    const rootStat = lstatOrNull(current);
    if (!rootStat) {
      if (!create) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${current}'`), { code: 'ENOENT', errno: -2, path: current });
      fs.mkdirSync(current, { mode: 0o700 });
    } else if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw Object.assign(new Error(`ENOTDIR: not a directory, open '${current}'`), { code: rootStat.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR', errno: rootStat.isSymbolicLink() ? -62 : -20, path: current });
    }
    for (const component of components) {
      const next = path.join(current, component);
      const stat = lstatOrNull(next);
      if (!stat) {
        if (!create) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${component}'`), { code: 'ENOENT', errno: -2, path: component });
        fs.mkdirSync(next, { mode: 0o700 });
      } else if (stat.isSymbolicLink()) {
        throw new ValueError(`symlinked managed directory ${DEST_REL}/${relative}; replace it with a physical directory before retrying`);
      } else if (!stat.isDirectory()) {
        throw Object.assign(new Error(`ENOTDIR: not a directory, open '${component}'`), { code: 'ENOTDIR', errno: -20, path: component });
      }
      current = next;
    }
    return current;
  }

  function fdEntryExists(directory, name) {
    validateFdName(name);
    return lstatOrNull(path.join(directory, name)) !== null;
  }

  function fsyncPath(target, directory = false) {
    let descriptor;
    try {
      descriptor = fs.openSync(target, fs.constants.O_RDONLY | (directory ? O_DIRECTORY : 0) | O_NOFOLLOW);
    } catch (error) {
      if (errnoIs(error, 'ENOENT')) return;
      throw error;
    }
    try {
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  }

  // Flush a tree beneath a parent without following user links.
  function fsyncFdEntry(parent, name) {
    validateFdName(name);
    const target = path.join(parent, name);
    const stat = lstatOrNull(target);
    if (!stat || stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(target).sort()) fsyncFdEntry(target, child);
      fsyncPath(target, true);
    } else {
      fsyncPath(target);
    }
  }

  function removeFdEntry(directory, name) {
    validateFdName(name);
    if (!fdEntryExists(directory, name)) return;
    const target = path.join(directory, name);
    const stat = fs.lstatSync(target);
    if (stat.isDirectory()) {
      const tombstone = `.dhpk-remove-${uuidHex()}`;
      fs.renameSync(target, path.join(directory, tombstone));
      const tombstonePath = path.join(directory, tombstone);
      for (const child of fs.readdirSync(tombstonePath).sort()) removeFdEntry(tombstonePath, child);
      fs.rmdirSync(tombstonePath);
    } else {
      fs.unlinkSync(target);
    }
  }

  // Copy a tree without following any link in it.
  function copyFdEntry(sourceDirectory, sourceName, destinationDirectory, destinationName) {
    validateFdName(sourceName);
    validateFdName(destinationName);
    const source = path.join(sourceDirectory, sourceName);
    const destination = path.join(destinationDirectory, destinationName);
    const sourceStat = fs.lstatSync(source);
    if (sourceStat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), destination);
      return;
    }
    if (sourceStat.isDirectory()) {
      fs.mkdirSync(destination, { mode: sourceStat.mode & 0o7777 });
      try {
        if (isLink(destination)) throw new ValueError(`copy destination became a symlink: ${destinationName}`);
        for (const child of fs.readdirSync(source).sort()) copyFdEntry(source, child, destination, child);
        fs.chmodSync(destination, sourceStat.mode & 0o7777);
        fsyncPath(destination, true);
      } catch (error) {
        try {
          removeFdEntry(destinationDirectory, destinationName);
        } catch (cleanupError) {
          if (!isOSError(cleanupError)) throw cleanupError;
        }
        throw error;
      }
      return;
    }
    if (!sourceStat.isFile()) throw new ValueError(`unsupported rollback entry type: ${sourceName}`);
    const input = fs.openSync(source, fs.constants.O_RDONLY | O_NOFOLLOW);
    try {
      const output = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, sourceStat.mode & 0o7777);
      let closed = false;
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        while (true) {
          const count = fs.readSync(input, buffer, 0, buffer.length, null);
          if (count === 0) break;
          let offset = 0;
          while (offset < count) offset += fs.writeSync(output, buffer, offset, count - offset);
        }
        fs.fchmodSync(output, sourceStat.mode & 0o7777);
        fs.fsyncSync(output);
      } catch (error) {
        fs.closeSync(output);
        closed = true;
        try {
          fs.unlinkSync(destination);
        } catch (cleanupError) {
          if (!isOSError(cleanupError)) throw cleanupError;
        }
        throw error;
      } finally {
        if (!closed) fs.closeSync(output);
      }
    } finally {
      fs.closeSync(input);
    }
  }

  // ---------------------------------------------------------------------
  // Tree fingerprints (tree-merkle-v1)

  function treeFileDigest(target) {
    const digest = crypto.createHash('sha256').update('file\0');
    const descriptor = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW);
    try {
      while (true) {
        const count = fs.readSync(descriptor, TREE_READ_BUFFER, 0, TREE_READ_BUFFER.length, null);
        if (count === 0) break;
        digest.update(TREE_READ_BUFFER.subarray(0, count));
      }
    } finally {
      fs.closeSync(descriptor);
    }
    return digest.digest('hex');
  }

  // The tree-merkle-v1 leaf and directory recipes live in content-fingerprint.
  function treeDirectoryDigest(children) {
    return directoryDigest(Object.keys(children), (name) => children[name]);
  }

  function treeRefuseLink(relative) {
    throw new ValueError(`cannot fingerprint symlink '${relative}'`);
  }

  function treeRefuseSpecial(relative) {
    throw new ValueError(`cannot fingerprint special entry '${relative}'`);
  }

  // Digest one entry beneath a checked parent, or null for an empty directory.
  function treeNodeFd(parent, name, relative, recordLinks, skipBytecode, isRoot) {
    const target = path.join(parent, name);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) {
      if (!recordLinks) treeRefuseLink(relative);
      return linkLeafDigest(fs.readlinkSync(target));
    }
    if (stat.isFile()) return treeFileDigest(target);
    if (!stat.isDirectory()) treeRefuseSpecial(relative);
    return treeChildrenFd(target, relative, recordLinks, skipBytecode, isRoot);
  }

  function treeChildrenFd(directory, relative, recordLinks, skipBytecode, isRoot) {
    const children = {};
    for (const name of fs.readdirSync(directory)) {
      if (skipBytecode && isBytecodeName(name)) continue;
      const childRelative = relative ? `${relative}/${name}` : name;
      const digest = treeNodeFd(directory, name, childRelative, recordLinks, skipBytecode, false);
      if (digest !== null) children[name] = digest;
    }
    if (Object.keys(children).length === 0 && !isRoot) return null;
    return treeDirectoryDigest(children);
  }

  // Fingerprint one entry beneath a parent; an empty directory is a root.
  function treeFingerprintFdEntry(parent, name, { recordLinks = false, skipBytecode = true } = {}) {
    return treeNodeFd(parent, name, name, recordLinks, skipBytecode, true);
  }

  function treeFingerprintFdDirectory(directory, { recordLinks = false, skipBytecode = true } = {}) {
    return treeChildrenFd(directory, '', recordLinks, skipBytecode, true);
  }

  function treeNodePath(target, relative, symlinks, skipBytecode, isRoot, ancestors = []) {
    let current = target;
    if (isLink(current)) {
      if (symlinks === 'record') return linkLeafDigest(fs.readlinkSync(current));
      if (symlinks !== 'follow') treeRefuseLink(relative);
      current = realpath(current);
      if (!pathExists(current)) {
        if (isRoot) return null;
        throw new ValueError(`cannot fingerprint dangling symlink '${relative}'`);
      }
    }
    if (isFileFollow(current)) {
      return fileLeafDigest(fs.readFileSync(current));
    }
    if (!isDirFollow(current)) treeRefuseSpecial(relative);
    const realDirectory = realpath(current);
    if (ancestors.includes(realDirectory)) throw new ValueError(`cannot fingerprint symlink cycle at '${relative}'`);
    const nextAncestors = [...ancestors, realDirectory];
    const children = {};
    for (const name of fs.readdirSync(current)) {
      if (skipBytecode && isBytecodeName(name)) continue;
      const childRelative = relative ? `${relative}/${name}` : name;
      const digest = treeNodePath(path.join(current, name), childRelative, symlinks, skipBytecode, false, nextAncestors);
      if (digest !== null) children[name] = digest;
    }
    if (Object.keys(children).length === 0 && !isRoot) return null;
    return treeDirectoryDigest(children);
  }

  // Fingerprint a file or directory by path; symlinks: refuse, record or follow.
  function treeFingerprintPath(target, { symlinks = 'refuse', skipBytecode = true } = {}) {
    if (!['refuse', 'record', 'follow'].includes(symlinks)) throw new ValueError(`unknown symlink policy: ${symlinks}`);
    return treeNodePath(target, '', symlinks, skipBytecode, true) || '';
  }

  return {
    validateSourceTree, ensureCodexRootSafe, ensureManifestSafe, normpath, safeDestination, validateFdName,
    openRelativeDirectory, fdEntryExists, fsyncFdEntry, removeFdEntry, copyFdEntry, treeFingerprintFdEntry,
    treeFingerprintFdDirectory, treeFingerprintPath,
  };
}

module.exports = { createInstallerFilesystem };
