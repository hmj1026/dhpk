'use strict';

// The codex-sync half of tests/dhpk-install-read-command-parity.test.js.

const { run } = require('./_lib/tinytest');
const { registerReadCommandParity } = require('./_lib/dry-run-parity-matrix');

registerReadCommandParity('codex-sync', __filename);

run('dhpk-install-read-command-parity-codex');
