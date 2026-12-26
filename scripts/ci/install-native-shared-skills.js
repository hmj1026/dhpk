#!/usr/bin/env node
'use strict';

if (require.main === module) require('../lib/host-executable').normalizeProcessPath();

const path = require('node:path');
const { recoverSharedProjection } = require('../lib/shared-projection-lifecycle');

const USAGE = 'usage: install-native-shared-skills.js recover --project-root <dir> [--json]';

function parseArgs(argv) {
  const args = { recover: false, projectRoot: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === 'recover') args.recover = true;
    else if (arg === '--project-root') args.projectRoot = argv[++index];
    else if (arg === '--json') args.json = true;
    else if (arg.startsWith('-')) throw new Error(`unknown argument: ${arg}`);
    else throw new Error(`unknown action: ${arg}; ${USAGE}`);
  }
  return args;
}

function fail(message) {
  console.error(`FAIL [install-native-shared-skills]: ${message}`);
  process.exit(1);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (!args.recover || !args.projectRoot) fail(USAGE);
  const result = recoverSharedProjection({ projectRoot: path.resolve(args.projectRoot) });
  if (args.json) console.log(JSON.stringify({ ok: result.ok, state: result.state, code: result.code || null, message: result.message || null }));
  else if (result.ok) console.log(`install-native-shared-skills: recover: ${result.state}`);
  if (!result.ok) {
    if (!args.json) console.error(`FAIL [install-native-shared-skills]: ${result.message || result.state}`);
    process.exit(1);
  }
} catch (error) {
  fail(error.message);
}
