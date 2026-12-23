'use strict';

// The cursor half is in tests/dhpk-install-refusal-reasons-cursor.test.js.

const { run, test, assert } = require('./_lib/tinytest');
const { registerRefusalTests, registerUnownedTests } = require('./_lib/refusal-reasons-cases');
const { refusalBlockers } = require('../scripts/lib/install-adapters/project-sync');

registerRefusalTests('codex-sync');
registerUnownedTests('codex-sync');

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

test('a --recover that is not about the install lock adds no step', () => {
  const error = 'ERROR: transaction recovery failed: Projection Journal .agents/.dhpk-projection-journal.json has an unsupported schema (zzz); run the installer release that wrote it with --recover';
  const remediation = [{ kind: 'manual-inspection', summary: 'the step of the run', command: null, transitionVersion: null, releasesEntries: false }];
  const [blocker] = refusalBlockers([], {
    reasonCodes: ['INSTALL_FAILED'], remediation, diagnostics: [],
    installer: { stderr: [`[install-codex-skills] ${error}`] },
  }, '/project');
  assert.strictEqual(blocker.message, error);
  assert.deepStrictEqual(blocker.remediation, remediation);
});

run('dhpk-install-refusal-reasons');
