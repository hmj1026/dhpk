#!/usr/bin/env node
'use strict';

// Static check of the committed test duration table: present, well formed, and
// covering every default test without stale entries.

const path = require('node:path');
const { durationProblems } = require('../lib/test-schedule');
const { findTests } = require('../../tests/run-all');

const ROOT = path.join(__dirname, '..', '..');

function validateTestDurations(root = ROOT) {
  return durationProblems([], { root, findTests }).map((problem) => problem.message);
}

if (require.main === module) {
  const errors = validateTestDurations();
  errors.forEach((error) => process.stderr.write(`FAIL: ${error}\n`));
  if (errors.length === 0) process.stdout.write('PASS: test duration table\n');
  process.exitCode = errors.length === 0 ? 0 : 1;
}

module.exports = { validateTestDurations };
