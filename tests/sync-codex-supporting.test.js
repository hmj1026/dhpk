'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { GENERATORS } = require('../scripts/ci/gen-fixpoint');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ci', 'sync-codex-supporting.js');
const ROOTS = [];
process.on('exit', () => ROOTS.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));

function fixtureRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-sync-codex-supporting-'));
  ROOTS.push(root);
  const write = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  write('docs/template.md', 'canonical v2\n');
  write('codex/supporting/docs/template.md', 'canonical v1\n');
  write('agent-traps/_common/x.md', 'trap\n');
  write('codex/supporting/agent-traps/_common/x.md', 'trap\n');
  write('policies/p.md', 'source\n');
  write('codex/supporting/policies/p.md', 'transformed\n');
  write('manifests/distribution-inventory.json', JSON.stringify({
    supporting_assets: [
      { id: 'doc', source: 'docs/template.md', destination: 'dhpk/docs/template.md' },
      { id: 'trap', source: 'agent-traps/_common/x.md', destination: 'dhpk/agent-traps/_common/x.md' },
      { id: 'transformed', source: 'policies/p.md', canonical_source: 'policies/p.md', destination: 'dhpk/policies/p.md' },
    ],
  }));
  return root;
}

function runSync(root, mode) {
  return spawnSync(process.execPath, [SCRIPT, mode, '--root', root], { encoding: 'utf8' });
}

test('check mode fails on a stale direct copy and names the fix command', () => {
  const root = fixtureRepo();
  const res = runSync(root, '--check');
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /codex\/supporting\/docs\/template\.md/);
  assert.match(res.stderr, /npm run gen:fixpoint/);
  assert.doesNotMatch(res.stderr, /agent-traps/);
});

test('write mode copies direct assets and leaves transformed assets alone', () => {
  const root = fixtureRepo();
  assert.strictEqual(runSync(root, '--write').status, 0);
  assert.strictEqual(fs.readFileSync(path.join(root, 'codex/supporting/docs/template.md'), 'utf8'), 'canonical v2\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'codex/supporting/policies/p.md'), 'utf8'), 'transformed\n');
  assert.strictEqual(runSync(root, '--check').status, 0);
});

test('gen:fixpoint runs the supporting copy sync before digests are refreshed', () => {
  const names = GENERATORS.map((g) => g.name);
  assert.ok(names.includes('sync-codex-supporting'));
  assert.ok(names.indexOf('sync-codex-supporting') < names.indexOf('gen-distribution-inventory'));
});

run('sync-codex-supporting');
