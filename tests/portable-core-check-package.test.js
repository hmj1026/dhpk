'use strict';

// Package check for the single multi-Host core package (spec: portable-core-package,
// "Package root excludes default-loaded entries").

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { FORBIDDEN_ROOT_ENTRIES, checkPackage } = require('../scripts/build/check-package');

function file(content = '{}') {
  return { content: Buffer.from(content), mode: 0o644 };
}

function cleanPackage() {
  return new Map([
    ['skills/alpha/SKILL.md', file('---\nname: alpha\n---\n')],
    ['skills/alpha/references/note.md', file('note')],
    ['.codex-plugin/plugin.json', file(JSON.stringify({ name: 'dhpk', skills: './skills/' }))],
    ['.antigravity-plugin/plugin.json', file(JSON.stringify({ name: 'dhpk', skills: ['./skills/'] }))],
    ['agents/one.md', file('agent')],
  ]);
}

test('FORBIDDEN_ROOT_ENTRIES lists exactly the spec entries', () => {
  assert.deepStrictEqual([...FORBIDDEN_ROOT_ENTRIES].sort(), [
    '.mcp.json', 'bin', 'commands', 'hooks', 'hooks.json', 'mcp.json', 'mcp_config.json', 'plugin.json',
  ]);
});

test('checkPackage passes a clean package', () => {
  const result = checkPackage(cleanPackage());
  assert.deepStrictEqual(result.violations, []);
  assert.strictEqual(result.ok, true);
});

for (const entry of ['plugin.json', 'hooks', 'hooks.json', 'commands', 'bin', '.mcp.json', 'mcp.json', 'mcp_config.json']) {
  test(`checkPackage fails and names forbidden root entry ${entry}`, () => {
    const files = cleanPackage();
    // A directory entry is represented by a file below it; a file entry by itself.
    const dirEntries = new Set(['hooks', 'commands', 'bin']);
    files.set(dirEntries.has(entry) ? `${entry}/x.sh` : entry, file());
    const result = checkPackage(files);
    assert.strictEqual(result.ok, false);
    assert.ok(result.violations.some((violation) => violation.entry === entry && violation.message.includes(entry)),
      `expected a violation naming ${entry}: ${JSON.stringify(result.violations)}`);
  });
}

test('checkPackage allows nested names that only match a forbidden entry below the root', () => {
  const files = cleanPackage();
  files.set('com.cursor/hooks/x.sh', file());
  files.set('skills/alpha/plugin.json', file());
  assert.strictEqual(checkPackage(files).ok, true);
});

test('checkPackage rejects manifest component paths without ./ prefix', () => {
  const files = cleanPackage();
  files.set('.claude-plugin/plugin.json', file(JSON.stringify({ name: 'dhpk', agents: ['agents/one.md'] })));
  const result = checkPackage(files);
  assert.strictEqual(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.entry === '.claude-plugin/plugin.json' && violation.message.includes('agents/one.md')));
});

test('checkPackage rejects manifest component paths containing ..', () => {
  const files = cleanPackage();
  files.set('.cursor-plugin/plugin.json', file(JSON.stringify({ name: 'dhpk', skills: './../skills/' })));
  const result = checkPackage(files);
  assert.strictEqual(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.entry === '.cursor-plugin/plugin.json' && violation.message.includes('..')));
});

test('checkPackage rejects a symlink entry', () => {
  const files = cleanPackage();
  files.set('agents/link.md', { content: Buffer.from(''), mode: 0o777, symlink: true });
  const result = checkPackage(files);
  assert.strictEqual(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.entry === 'agents/link.md'));
});

test('checkPackage rejects a loose file and a SKILL.md-less directory under skills/', () => {
  const files = cleanPackage();
  files.set('skills/README.md', file());
  files.set('skills/empty/notes.md', file());
  const result = checkPackage(files);
  assert.strictEqual(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.entry === 'skills/README.md'));
  assert.ok(result.violations.some((violation) => violation.entry === 'skills/empty'));
});

test('checkPackage reads a directory and detects real symlinks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-check-package-'));
  try {
    fs.mkdirSync(path.join(dir, 'skills', 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n');
    assert.strictEqual(checkPackage(dir).ok, true);
    fs.symlinkSync('skills', path.join(dir, 'alias'));
    fs.writeFileSync(path.join(dir, 'hooks.json'), '{}');
    const result = checkPackage(dir);
    assert.strictEqual(result.ok, false);
    assert.ok(result.violations.some((violation) => violation.entry === 'alias'));
    assert.ok(result.violations.some((violation) => violation.entry === 'hooks.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

run('portable-core-check-package');
