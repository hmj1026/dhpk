#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { parseArgs, HELP, UsageError } = require('./lib/args');
const { orchestrate } = require('./lib/orchestrate');

const REPO_ROOT = path.join(__dirname, '..', '..');

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`error: ${err.message}\n\n${HELP}`);
    return 1;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const result = await orchestrate({ ...opts, root: REPO_ROOT });
  return result.exitCode;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => { process.stderr.write(`error: ${err.message}\n`); process.exitCode = 1; },
);
