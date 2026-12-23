'use strict';

// `status` and `plan` against the dry run, for cursor; codex-sync is in
// tests/dhpk-install-read-command-parity-codex.test.js.

const { run } = require('./_lib/tinytest');
const { registerReadCommandParity } = require('./_lib/dry-run-parity-matrix');

registerReadCommandParity('cursor', __filename);

run('dhpk-install-read-command-parity');
