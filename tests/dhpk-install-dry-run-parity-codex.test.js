'use strict';

require('./_lib/ungated-installer');

// The codex-sync half of tests/dhpk-install-dry-run-parity.test.js.

const { run } = require('./_lib/tinytest');
const { registerParityMatrix } = require('./_lib/dry-run-parity-matrix');

registerParityMatrix('codex-sync', __filename);

run('dhpk-install-dry-run-parity-codex');
