#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { spawnSync } = require('node:child_process');
const {
  DEFAULT_TEMPLATE_EXEMPTIONS,
  loadWorkspacePolicy,
} = require('./agent-safety-policy-loader');
const { matchesProtectedPath } = require('./agent-safety-policy');

const SCAN_LIMIT_MS = 10_000;
const TEMPLATE_EXEMPTIONS = new Set(DEFAULT_TEMPLATE_EXEMPTIONS);

function scanError() {
  const error = new Error('scan is incomplete');
  error.code = 'INCOMPLETE_SCAN';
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
  repositoryRoot = workspace) {
  const matches = new Set();
  // Track only active ancestors so sibling aliases each produce their own paths.
  const ancestors = new Set();

  function visit(directory, relativeDirectory) {
    checkDeadline(deadline);
    if (ancestors.has(directory)) throw scanError();
    ancestors.add(directory);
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

      if (entry.isDirectory()) {
        visit(absolutePath, relativePath);
        continue;
      }

      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = fileSystem.realpathSync(absolutePath);
        } catch (_) {
          throw scanError();
        }
        if (fileSystem.statSync(target).isDirectory()) {
          visit(target, relativePath);
        } else if (isProtected(relativePath) || isProtected(slash(path.relative(repositoryRoot, target)))) {
          matches.add(relativePath);
        }
        continue;
      }

      if (entry.isFile() && (isProtected(relativePath)
        || isProtected(slash(path.relative(repositoryRoot, absolutePath))))) matches.add(relativePath);
    }
    ancestors.delete(directory);
  }

  visit(workspace, slash(path.relative(repositoryRoot, workspace)));
  return [...matches].sort(comparePaths);
}

function scanHistory(policyInfo, isProtected, deadline) {
  checkDeadline(deadline);
  const remainingMs = Math.floor(deadline - performance.now());
  if (remainingMs <= 0) throw scanError();
  const result = spawnSync('git', ['log', '--all', '--name-only', '--format=', '-z', '--no-renames', '-m'], {
    cwd: policyInfo.repositoryRoot,
    encoding: 'utf8',
    timeout: remainingMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw scanError();

  const prefix = policyInfo.workspaceFromRoot ? `${policyInfo.workspaceFromRoot}/` : '';
  const matches = new Set();
  for (const repositoryPath of result.stdout.split('\0')) {
    checkDeadline(deadline);
    if (!repositoryPath) continue;
    if (prefix && !repositoryPath.startsWith(prefix)) continue;
    if (repositoryPath.split('/').includes('.git')) continue;
    if (isProtected(repositoryPath)) matches.add(repositoryPath);
  }
  return [...matches].sort(comparePaths);
}

function parseArguments(args) {
  let workspace = process.cwd();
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
    const policyInfo = loadWorkspacePolicy(options.workspace, { deadline });
    const isProtected = (relativePath) => {
      const candidatePath = policyInfo.source === 'default'
        ? path.posix.basename(relativePath)
        : relativePath;
      if (policyInfo.source === 'default' && TEMPLATE_EXEMPTIONS.has(path.posix.basename(candidatePath))) {
        return false;
      }
      return matchesProtectedPath(policyInfo.policy, candidatePath)
        || policyInfo.policy.protected.includes(path.posix.basename(candidatePath));
    };

    const matches = new Set(scanWorkspace(policyInfo.workspaceRoot, isProtected, fs, deadline,
      policyInfo.repositoryRoot));
    if (options.history) {
      for (const relativePath of scanHistory(policyInfo, isProtected, deadline)) matches.add(relativePath);
    }
    const sortedMatches = [...matches].sort(comparePaths);
    if (options.json) {
      io.stdout.write(`${JSON.stringify({ paths: sortedMatches })}\n`);
    } else if (sortedMatches.length > 0) {
      io.stdout.write(`${sortedMatches.join('\n')}\n`);
    }
    return sortedMatches.length > 0 ? 1 : 0;
  } catch (_) {
    io.stderr.write('dhpk check paths: scan incomplete or invalid\n');
    return 2;
  }
}

if (require.main === module) process.exitCode = run();

module.exports = { parseArguments, scanWorkspace, scanHistory, run };
