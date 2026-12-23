'use strict';

// The cursor half of tests/dhpk-install-refusal-reasons.test.js.

const { run } = require('./_lib/tinytest');
const { registerRefusalTests, registerUnownedTests } = require('./_lib/refusal-reasons-cases');

registerRefusalTests('cursor');
registerUnownedTests('cursor');

run('dhpk-install-refusal-reasons-cursor');
