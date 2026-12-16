#!/usr/bin/env node
'use strict';

// Pull-request check: tests/run-all.js TIMEOUT_HINTS may only shrink. A new entry or a
// higher value fails; a lower value or a removed entry passes. The literal is parsed as
// text, never evaluated, and nothing read from the environment can change the rule.
//   node scripts/ci/check-timeout-hints.js --base-sha <sha> --base-ref <branch>

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const RUN_ALL = 'tests/run-all.js';
const LITERAL = /const TIMEOUT_HINTS = Object\.freeze\(\{\n([\s\S]*?)\n\}\);/;
const ENTRY = /^'([A-Za-z0-9._-]+\.test\.js)':\s*(\d+),$/;
const FIX = 'split the file or make its cases cheaper instead of raising its timeout';

function parseTimeoutHints(source) {
  const match = LITERAL.exec(source);
  if (!match) throw new Error(`${RUN_ALL} has no TIMEOUT_HINTS literal in the expected shape`);
  const hints = {};
  for (const raw of match[1].split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('//')) continue;
    const entry = ENTRY.exec(line);
    if (!entry) throw new Error(`cannot read a TIMEOUT_HINTS entry: ${line}`);
    if (Object.hasOwn(hints, entry[1])) throw new Error(`TIMEOUT_HINTS lists ${entry[1]} twice`);
    hints[entry[1]] = Number(entry[2]);
  }
  return hints;
}

function compareTimeoutHints(base, head) {
  const problems = [];
  for (const [file, ms] of Object.entries(head)) {
    if (!Object.hasOwn(base, file)) {
      problems.push(`${file} has a new TIMEOUT_HINTS entry of ${ms} ms; ${FIX}.`);
    } else if (ms > base[file]) {
      problems.push(`${file} TIMEOUT_HINTS raised from ${base[file]} ms to ${ms} ms; ${FIX}.`);
    }
  }
  return problems;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!['--base-sha', '--base-ref'].includes(name) || typeof value !== 'string' || value.startsWith('--')) {
      throw new Error(`usage: check-timeout-hints.js --base-sha <sha> --base-ref <branch> (bad argument: ${name})`);
    }
    options[name] = value;
  }
  if (!/^[0-9a-f]{7,40}$/.test(options['--base-sha'] || '')) throw new Error('--base-sha must be a commit hash');
  if (!/^[A-Za-z0-9._/-]+$/.test(options['--base-ref'] || '')) throw new Error('--base-ref must be a branch name');
  return { baseSha: options['--base-sha'], baseRef: options['--base-ref'] };
}

function readBase(root, baseSha, baseRef) {
  try {
    return execFileSync('git', ['-C', root, 'show', `${baseSha}:${RUN_ALL}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    return { problem: `cannot read ${RUN_ALL} at ${baseSha}; fetch the base branch with: git fetch origin ${baseRef}` };
  }
}

function main(argv = process.argv.slice(2), root = process.cwd()) {
  const { baseSha, baseRef } = parseArgs(argv);
  const baseSource = readBase(root, baseSha, baseRef);
  if (typeof baseSource !== 'string') {
    process.stderr.write(`FAIL: ${baseSource.problem}\n`);
    return 1;
  }
  let problems;
  try {
    const headSource = fs.readFileSync(path.join(root, RUN_ALL), 'utf8');
    problems = compareTimeoutHints(parseTimeoutHints(baseSource), parseTimeoutHints(headSource));
  } catch (error) {
    process.stderr.write(`FAIL: ${error.message}\n`);
    return 1;
  }
  problems.forEach((problem) => process.stderr.write(`FAIL: ${problem}\n`));
  return problems.length > 0 ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`check-timeout-hints: ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { main, parseArgs, parseTimeoutHints, compareTimeoutHints };
