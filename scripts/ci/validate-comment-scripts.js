#!/usr/bin/env node
'use strict';

// Fails when a comment line in a shipped script names a script file that the
// repository does not have. An agent that reads such a comment looks for the
// removed file or restores it.
//
// Read: full-line comments of tracked .sh, .js, .cjs, .mjs and .py files outside
// tests/ and dist/. A script name has a "-" or "_" and ends in .sh, .js or .py;
// only its base name is compared. Not seen: trailing comments, and names behind
// a glob, variable or placeholder.
//
// Exception, on the comment line and approved by a person:
//   dhpk:comment-script-ok <reason> (approved by <person>, expires YYYY-MM-DD)
//
// Usage:
//   node scripts/ci/validate-comment-scripts.js [--repo-root <dir>]

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CODE_FILE = /\.(?:sh|js|cjs|mjs|py)$/;
const NOT_READ = /^(?:tests|dist)\//;
const COMMENT = { hash: /^\s*#/, slash: /^\s*(?:\/\/|\/?\*)/ };
const SCRIPT_NAME = /(?<![\w<>{}*./$-])(?:[\w.-]+\/)*([A-Za-z]\w*[-_][\w-]*\w\.(?:sh|js|py))\b/g;
const EXCEPTION = /dhpk:comment-script-ok \S.* \(approved by [^,)]+, expires (\d{4}-\d{2}-\d{2})\)/;

function hasException(line, today) {
  const date = EXCEPTION.exec(line)?.[1];
  return date !== undefined && !Number.isNaN(Date.parse(date)) && date >= today;
}

/** @param {string} root @param {string} today */
function checkComments(root, today = new Date().toISOString().slice(0, 10)) {
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  }).split('\0').filter(Boolean);
  const names = new Set(files.map((file) => path.posix.basename(file)));
  return files.filter((file) => CODE_FILE.test(file) && !NOT_READ.test(file)).flatMap((file) => {
    const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return [];
    const comment = /\.(?:sh|py)$/.test(file) ? COMMENT.hash : COMMENT.slash;
    return fs.readFileSync(path.join(root, file), 'utf8').split('\n').flatMap((line, index) => {
      if (!comment.test(line) || hasException(line, today)) return [];
      return [...line.matchAll(SCRIPT_NAME)].filter(([, name]) => !names.has(name)).map(([, name]) => (
        `${file}:${index + 1}: the comment names '${name}', which the repository does not have; name the present script, or describe the present behavior without the removed one`
      ));
    });
  });
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length > 0 && !(argv.length === 2 && argv[0] === '--repo-root')) {
    console.error('usage: node scripts/ci/validate-comment-scripts.js [--repo-root <dir>]');
    process.exit(2);
  }
  const errors = checkComments(path.resolve(argv[1] || path.join(__dirname, '..', '..')));
  for (const error of errors) console.error(`FAIL [comment-scripts]: ${error}`);
  if (errors.length > 0) process.exit(1);
  console.log('PASS [comment-scripts]: comments name no removed script');
}

main();
