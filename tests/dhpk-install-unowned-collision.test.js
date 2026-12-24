'use strict';

const { run } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

// The cursor half is in tests/dhpk-install-unowned-collision-cursor.test.js.

const { registerUnownedTests } = require('./_lib/refusal-reasons-cases');

registerUnownedTests('codex-sync');

run('dhpk-install-unowned-collision');
