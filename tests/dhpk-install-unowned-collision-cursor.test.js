'use strict';

const { run } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

// The cursor half of tests/dhpk-install-unowned-collision.test.js.

const { registerUnownedTests } = require('./_lib/refusal-reasons-cases');

registerUnownedTests('cursor');

run('dhpk-install-unowned-collision-cursor');
