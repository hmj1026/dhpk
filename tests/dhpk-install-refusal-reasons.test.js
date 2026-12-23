'use strict';

// The cursor half is in tests/dhpk-install-refusal-reasons-cursor.test.js.

const { run, test, assert } = require('./_lib/tinytest');
const { registerRefusalTests } = require('./_lib/refusal-reasons-cases');
const { refusalBlockers } = require('../scripts/lib/install-adapters/project-sync');

registerRefusalTests('codex-sync');

test('a stale lock that names no Host gets a manual step, not --recover', () => {
  const error = 'ERROR: stale install lock .agents/.dhpk-install.lock (held by the unknown installer): rerun this installer with --recover';
  const [blocker] = refusalBlockers([], {
    reasonCodes: ['INSTALL_FAILED'], remediation: [], diagnostics: [],
    installer: { stderr: [`[install-codex-skills] ${error}`] },
  }, '/project');
  assert.strictEqual(blocker.message, error);
  assert.deepStrictEqual(blocker.remediation.map((entry) => entry.command), [null]);
  assert.match(blocker.remediation[0].summary, /remove \.agents\/\.dhpk-install\.lock/);
});

run('dhpk-install-refusal-reasons');
