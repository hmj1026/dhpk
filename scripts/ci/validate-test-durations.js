#!/usr/bin/env node
'use strict';

// Static check of the committed test duration table: present, well formed, and
// free of entries for test files that no longer exist.

const path = require('node:path');
const { durationProblems } = require('../lib/test-schedule');

const ROOT = path.join(__dirname, '..', '..');

function validateTestDurations(root = ROOT) {
  return durationProblems([], { root }).map((problem) => problem.message);
}

if (require.main === module) {
  const errors = validateTestDurations();
  errors.forEach((error) => process.stderr.write(`FAIL: ${error}\n`));
  if (errors.length === 0) process.stdout.write('PASS: test duration table\n');
  process.exitCode = errors.length === 0 ? 0 : 1;
}

module.exports = { validateTestDurations };
