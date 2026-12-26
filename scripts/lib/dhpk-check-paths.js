#!/usr/bin/env node
'use strict';

if (require.main === module) require('./host-executable').normalizeProcessPath();

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { spawnSync } = require('node:child_process');
const { loadWorkspacePolicy } = require('./agent-safety-policy-loader');
const { matchesProtectedPath } = require('./agent-safety-policy');
const { environmentOutsideProject } = require('./host-executable');

const SCAN_LIMIT_MS = 10_000;

function scanError(linkPath) {
  const error = new Error('scan is incomplete');
  error.code = 'INCOMPLETE_SCAN';
  error.linkPath = linkPath;
  return error;
}

function checkDeadline(deadline) {
  if (performance.now() >= deadline) throw scanError();
}

function slash(value) {
  return value.split(path.sep).join('/');
}

function comparePaths(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function scanWorkspace(workspace, isProtected, fileSystem = fs, deadline = Number.POSITIVE_INFINITY,
  repositoryRoot = workspace, gitDirectories = []) {
  const matches = new Set();

  function resolveLink(absolutePath, relativePath) {
    let target;
    try {
      target = fileSystem.realpathSync(absolutePath);
    } catch {
      throw scanError(relativePath);
    }
    const fromRoot = path.relative(repositoryRoot, target);
    // A link back to an enclosing directory resolves successfully but forms a loop.
    if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`)
      || path.isAbsolute(fromRoot) || absolutePath.startsWith(target + path.sep)) {
      throw scanError(relativePath);
    }
    return target;
  }

  function visit(directory, relativeDirectory) {
    checkDeadline(deadline);
    let entries;
    try {
      entries = fileSystem.readdirSync(directory, { withFileTypes: true });
    } catch (_) {
      throw scanError();
    }
    entries.sort((left, right) => comparePaths(left.name, right.name));
    for (const entry of entries) {
      checkDeadline(deadline);
      if (entry.name === '.git') continue;
      const absolutePath = path.join(directory, entry.name);
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;

      const target = entry.isSymbolicLink() ? resolveLink(absolutePath, relativePath) : absolutePath;
      if (gitDirectories.some((dir) => target === dir || target.startsWith(dir + path.sep))) continue;

      const type = entry.isSymbolicLink() ? fileSystem.statSync(target) : entry;
      if ((type.isDirectory() || type.isFile()) && isProtected(slash(path.relative(repositoryRoot, target)))) {
        matches.add(relativePath);
      }
      if (entry.isDirectory()) visit(absolutePath, relativePath);
    }
  }

  const selected = slash(path.relative(repositoryRoot, workspace));
  if (selected && isProtected(selected)) matches.add(selected);
  visit(workspace, selected);
  return [...matches].sort(comparePaths);
}

function historyGit(cwd, args, deadline) {
  checkDeadline(deadline);
  const remainingMs = Math.floor(deadline - performance.now());
  if (remainingMs <= 0) throw scanError();
  const result = spawnSync('git', ['--no-replace-objects', ...args], {
    cwd,
    env: environmentOutsideProject(process.env, { projectRoot: cwd }),
    encoding: 'utf8',
    timeout: remainingMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw scanError();
  return result.stdout;
}

function scanHistory(policyInfo, isProtected, deadline, stderr = process.stderr) {
  const root = policyInfo.repositoryRoot;
  if (historyGit(root, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/replace/'], deadline)) {
    stderr.write('dhpk check paths: refs/replace/ entries ignored during history scan.\n');
  }
  const shallow = historyGit(root, ['rev-parse', '--is-shallow-repository'], deadline).trim();
  const graftPath = historyGit(root, ['rev-parse', '--git-path', 'info/grafts'], deadline).trimEnd();
  const grafts = fs.statSync(path.resolve(root, graftPath), { throwIfNoEntry: false });
  if (shallow !== 'false' || grafts?.size) {
    const error = scanError();
    error.code = 'INCOMPLETE_HISTORY';
    throw error;
  }

  // Each non-deletion supplies a raw header and one NUL-delimited path.
  // A deleted file is already covered by the commit that introduced it.
  const records = historyGit(root, [
    '-c', 'log.showRoot=true', 'log', '--root', '--exclude=refs/replace/*', '--all', '--raw', '--format=',
    '--no-notes', '--no-show-signature', '-z', '--no-renames', '-m', '--diff-filter=AMT',
  ], deadline).split('\0');

  const prefix = policyInfo.workspaceFromRoot ? `${policyInfo.workspaceFromRoot}/` : '';
  const matches = new Set();
  const checkedDirectories = new Set();
  for (let index = 0; index < records.length - 1; index += 2) {
    checkDeadline(deadline);
    const header = /^:([0-7]{6}) ([0-7]{6}) /.exec(records[index]);
    const repositoryPath = records[index + 1];
    if (!header || !repositoryPath) throw scanError();
    if (header[2] === '120000') continue;
    if (prefix && !repositoryPath.startsWith(prefix)) continue;
    if (repositoryPath.split('/').includes('.git')) continue;
    if (isProtected(repositoryPath)) matches.add(repositoryPath);
    for (let directory = path.posix.dirname(repositoryPath); directory !== '.';
      directory = path.posix.dirname(directory)) {
      if (checkedDirectories.has(directory)) break;
      checkedDirectories.add(directory);
      if (isProtected(directory)) matches.add(directory);
      if (directory === policyInfo.workspaceFromRoot) break;
    }
  }
  return [...matches].sort(comparePaths);
}

function parseArguments(args) {
  let workspace;
  let history = false;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--workspace') {
      if (!args[index + 1]) throw scanError();
      workspace = args[index + 1];
      index += 1;
    } else if (argument === '--history') {
      history = true;
    } else if (argument === '--json') {
      json = true;
    } else {
      throw scanError();
    }
  }
  return { workspace, history, json };
}

function run(args = process.argv.slice(2), io = process) {
  const deadline = performance.now() + SCAN_LIMIT_MS;
  try {
    const options = parseArguments(args);
    const loaded = loadWorkspacePolicy(options.workspace ?? process.cwd(), { deadline });
    const policyInfo = options.workspace ? loaded
      : { ...loaded, workspaceRoot: loaded.repositoryRoot, workspaceFromRoot: '' };
    const isProtected = (relativePath) =>
      matchesProtectedPath(policyInfo.policy, relativePath, policyInfo.exemptions);

    const matches = new Set(scanWorkspace(policyInfo.workspaceRoot, isProtected, fs, deadline,
      policyInfo.repositoryRoot, policyInfo.gitDirectories));
    if (options.history) {
      for (const relativePath of scanHistory(policyInfo, isProtected, deadline, io.stderr)) matches.add(relativePath);
    }
    const sortedMatches = [...matches].sort(comparePaths);
    if (options.json) {
      io.stdout.write(`${JSON.stringify({ paths: sortedMatches })}\n`);
    } else if (sortedMatches.length > 0) {
      io.stdout.write(`${sortedMatches.join('\n')}\n`);
    }
    return sortedMatches.length > 0 ? 1 : 0;
  } catch (error) {
    if (error.code === 'INCOMPLETE_HISTORY') {
      io.stderr.write('dhpk check paths: history is incomplete. Check grafts or run git fetch --unshallow for a shallow clone.\n');
      return 2;
    }
    if (error.linkPath) {
      io.stderr.write(`dhpk check paths: scan incomplete at link ${JSON.stringify(error.linkPath)}\n`);
      return 2;
    }
    io.stderr.write('dhpk check paths: scan incomplete or invalid\n');
    return 2;
  }
}

if (require.main === module) process.exitCode = run();

module.exports = { parseArguments, scanWorkspace, run };
