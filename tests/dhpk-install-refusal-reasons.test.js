'use strict';

// The cursor half is in tests/dhpk-install-refusal-reasons-cursor.test.js.

const { run } = require('./_lib/tinytest');
const { registerRefusalTests } = require('./_lib/refusal-reasons-cases');

registerRefusalTests('codex-sync');

run('dhpk-install-refusal-reasons');
