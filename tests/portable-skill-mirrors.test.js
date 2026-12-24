'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const CLI = path.join(__dirname, '../scripts/ci/reconcile-skill-mirrors.js');

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// A checkout with one canonical skill that the inventory declares for Codex sync.
function withSkill(entry, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-portable-mirrors-'));
  const skill = {
    id: 'portable', name: 'dhpk-portable', path: 'skills/dhpk-portable', surfaces: ['codex-sync'], ...entry,
  };
  try {
    write(path.join(root, skill.path, 'SKILL.md'), `---\nname: ${skill.name}\n---\n`);
    write(path.join(root, 'manifests', 'distribution-inventory.json'), JSON.stringify({ skills: [skill] }));
    body(root, () => spawnSync(process.execPath, [CLI, '--repo-root', root, '--skill', skill.name], { encoding: 'utf8', timeout: 15000 }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const ACCEPTED = [
  ['a dhpk name', {}],
  ['a portable name independently of its stable ID', { id: 'tdd', name: 'tdd-workflow', path: 'skills/tdd-workflow', name_style: 'portable-skill' }],
  ['a reviewed portable-family name', { id: 'skill-scope', name: 'skill-scope', path: 'skills/skill-scope', name_style: 'portable-family' }],
];

for (const [label, entry] of ACCEPTED) {
  test(`mirror reconciliation links the Codex mirror for ${label}`, () => {
    withSkill(entry, (root, reconcile) => {
      const result = reconcile();
      assert.strictEqual(result.status, 0, result.stderr);
      const name = entry.name || 'dhpk-portable';
      const mirror = path.join(root, 'codex', 'skills', name);
      assert.strictEqual(fs.readlinkSync(mirror), `../../skills/${name}`);
      assert.strictEqual(fs.realpathSync(mirror), fs.realpathSync(path.join(root, 'skills', name)));
    });
  });
}

for (const [label, link] of [['surface parent', 'codex'], ['skills directory', path.join('codex', 'skills')]]) {
  test(`mirror reconciliation refuses a symlinked Codex ${label}`, () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-mirror-outside-'));
    try {
      withSkill({}, (root, reconcile) => {
        fs.mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
        fs.symlinkSync(outside, path.join(root, link), 'dir');
        const result = reconcile();
        assert.notStrictEqual(result.status, 0);
        assert.match(result.stderr, /physical directory|symlink/);
        assert.deepStrictEqual(fs.readdirSync(outside), []);
      });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
}

run('portable-skill-mirrors');
