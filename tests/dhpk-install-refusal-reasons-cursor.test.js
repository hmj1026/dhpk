'use strict';

const { run } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

// The cursor half of tests/dhpk-install-refusal-reasons.test.js.

const { registerRefusalTests } = require('./_lib/refusal-reasons-cases');

registerRefusalTests('cursor');

run('dhpk-install-refusal-reasons-cursor');
