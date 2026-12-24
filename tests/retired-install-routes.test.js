#!/usr/bin/env node
'use strict';

// ADR-0045: the project sync of codex-sync and cursor is retired. One table
// decides it, and every write, plan and reset ends with RETIRED_ROUTE.

const fs = require('node:fs');
const path = require('node:path');
const { test, assert, run } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { readEvidence } = require('../scripts/maintainer/native-route/evidence');
const { ROUTES, KEPT_ACTIONS, retiredRoute } = require('../scripts/lib/retired-install-routes');

const ROOT = path.join(__dirname, '..');
const SURFACES = ['codex-sync', 'cursor'];
const OPERATIONS = require('../manifests/distribution-inventory.json').installation_contract.operations;
const GUIDE = fs.readFileSync(path.join(ROOT, 'docs', 'platform-installation.md'), 'utf8');
const EVIDENCE = path.join('manifests', 'native-route-evidence.json');

function evidenceProblems(root) {
  const { hosts } = readEvidence(root);
  return Object.values(ROUTES)
    .filter(({ host }) => hosts[host]?.result !== 'PASS')
    .map(({ host }) => `${host}: no PASS record of the native route`);
}

function evidenceCopy(change) {
  const root = makeTempDir('dhpk-retired-evidence-');
  const evidence = JSON.parse(fs.readFileSync(path.join(ROOT, EVIDENCE), 'utf8'));
  change(evidence);
  fs.mkdirSync(path.join(root, 'manifests'));
  fs.writeFileSync(path.join(root, EVIDENCE), JSON.stringify(evidence));
  return root;
}

// The command lines of the native section of one Host, without comments.
function guideLines(host) {
  const start = GUIDE.indexOf(`<a id="native-${host}"></a>`);
  const end = GUIDE.indexOf('<a id="', start + 1);
  assert.ok(start >= 0, `guide section native-${host}`);
  return GUIDE.slice(start, end).split('\n').map((line) => line.replace(/\s+#.*$/, '').trim());
}

test('the table holds the two project sync surfaces and three kept actions', () => {
  assert.deepStrictEqual(Object.keys(ROUTES), SURFACES);
  assert.deepStrictEqual([...KEPT_ACTIONS], ['uninstall', 'status', 'recover']);
  assert.ok(Object.isFrozen(ROUTES) && Object.isFrozen(KEPT_ACTIONS));
});

test('every action but a kept one is refused with the native steps of the Host', () => {
  for (const surface of SURFACES) {
    for (const action of new Set([...OPERATIONS, 'plan', 'verify', 'migrate'])) {
      const refusal = retiredRoute(surface, action);
      if (KEPT_ACTIONS.includes(action)) {
        assert.strictEqual(refusal, null, `${surface} ${action}`);
        continue;
      }
      assert.strictEqual(refusal.reasonCode, 'RETIRED_ROUTE', `${surface} ${action}`);
      assert.match(refusal.message, surface === 'cursor' ? /Cursor/ : /Codex/);
      assert.ok(refusal.steps.some((step) => step.command), `${surface} ${action}`);
    }
  }
});

test('the Codex and Cursor steps are the native ones', () => {
  const commands = (surface) => retiredRoute(surface, 'install').steps.map((step) => step.command);
  assert.deepStrictEqual(commands('codex-sync'),
    ['codex plugin marketplace add hmj1026/dhpk', 'codex plugin add dhpk@dhpk', null]);
  assert.match(retiredRoute('codex-sync', 'install').steps[2].summary, /new Codex session.*\$dhpk-setup/);
  const [cursor] = commands('cursor');
  assert.ok(cursor.startsWith('mkdir -p ~/.cursor/plugins/local && cp -R '), cursor);
  assert.ok(cursor.includes(path.join(ROOT, 'dist', 'plugin')), cursor);
});

test('a surface outside the table is not retired', () => {
  for (const surface of ['claude', 'codex-native', 'agent-plugin', 'agy-plugin', 'toString', null]) {
    assert.strictEqual(retiredRoute(surface, 'install'), null, String(surface));
  }
});

test('every Host of the table has a PASS record, and the check names a Host without one', () => {
  assert.deepStrictEqual(evidenceProblems(ROOT), []);
  for (const { host } of Object.values(ROUTES)) {
    const failed = evidenceCopy((evidence) => { evidence.hosts[host].result = 'FAIL'; });
    const absent = evidenceCopy((evidence) => { delete evidence.hosts[host]; });
    for (const root of [failed, absent]) {
      assert.deepStrictEqual(evidenceProblems(root), [`${host}: no PASS record of the native route`]);
    }
  }
  assert.strictEqual(evidenceProblems(makeTempDir('dhpk-no-evidence-')).length, SURFACES.length);
});

test('every native command of the table is a line of the native section of the guide', () => {
  for (const route of Object.values(ROUTES)) {
    const lines = guideLines(route.host);
    const commands = [...route.steps.map((step) => step.command), route.updateCommand].filter(Boolean);
    for (const command of commands) {
      for (const part of command.split(' && ')) {
        assert.ok(lines.includes(part.replace('<source>/', '')), `${route.host}: ${part}`);
      }
    }
  }
});

run('retired-install-routes');
