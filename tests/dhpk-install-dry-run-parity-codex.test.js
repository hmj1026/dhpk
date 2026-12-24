'use strict';

const { run } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

// The codex-sync half of tests/dhpk-install-dry-run-parity.test.js.

const { registerParityMatrix } = require('./_lib/dry-run-parity-matrix');

registerParityMatrix('codex-sync', __filename);

run('dhpk-install-dry-run-parity-codex');
