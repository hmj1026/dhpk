'use strict';

// Package check for the single multi-Host core package (spec: portable-core-package,
// "Package root excludes default-loaded entries").

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { FORBIDDEN_ROOT_ENTRIES, checkPackage, validatePortableCoreProvenance } = require('../scripts/build/check-package');

function file(content = '{}') {
  return { content: Buffer.from(content), mode: 0o644 };
}

function cleanPackage() {
  return new Map([
    ['skills/alpha/SKILL.md', file('---\nname: alpha\n---\n')],
    ['skills/alpha/references/note.md', file('note')],
    ['.codex-plugin/plugin.json', file(JSON.stringify({ name: 'dhpk', skills: './skills/' }))],
    ['.antigravity-plugin/plugin.json', file(JSON.stringify({ name: 'dhpk', skills: ['./skills/'] }))],
    ['.cursor-plugin/plugin.json', file(JSON.stringify({ name: 'dhpk', skills: './skills/' }))],
    ['.claude-plugin/plugin.json', file(JSON.stringify({
      name: 'dhpk',
      icon: './com.anthropic.claude-code/icon.png',
      agents: ['./com.anthropic.claude-code/agents/one.md'],
      hooks: './com.anthropic.claude-code/hooks.json',
      skills: './skills/',
    }))],
    ['com.anthropic.claude-code/icon.png', file('png')],
    ['com.anthropic.claude-code/agents/one.md', file('agent')],
    ['com.anthropic.claude-code/hooks.json', file('{}')],
    ['agents/one.md', file('agent')],
  ]);
}

function manifestWith(files, manifestPath, patch) {
  const manifest = JSON.parse(files.get(manifestPath).content.toString());
  files.set(manifestPath, file(JSON.stringify({ ...manifest, ...patch })));
  return files;
}

function writePortableFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-portable-provenance-'));
  const files = {
    'skills/alpha/SKILL.md': '---\nname: alpha\n---\n',
    '.codex-plugin/plugin.json': JSON.stringify({ name: 'dhpk', skills: './skills/' }),
  };
  const records = [];
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    records.push({ path: relative, sha256: require('node:crypto').createHash('sha256').update(content).digest('hex') });
  }
  fs.writeFileSync(path.join(dir, 'provenance.json'), `${JSON.stringify({ schema: 'dhpk.portable-core-package.v1', sourceVersion: '1.2.3', files: records })}\n`);
  return dir;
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

test('checkPackage fails on a nested SKILL.md under skills/*/references/** and accepts REFERENCE.md', () => {
  const files = cleanPackage();
  files.set('skills/alpha/references/beta/REFERENCE.md', file('body'));
  assert.strictEqual(checkPackage(files).ok, true);
  files.set('skills/alpha/references/beta/SKILL.md', file('---\nname: beta\n---\n'));
  const result = checkPackage(files);
  assert.strictEqual(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.rule === 'no-nested-skill-md'
    && violation.entry === 'skills/alpha/references/beta/SKILL.md'
    && violation.message.includes('REFERENCE.md')), JSON.stringify(result.violations));
});

test('checkPackage reads a directory and detects real symlinks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-check-package-'));
  try {
    fs.mkdirSync(path.join(dir, 'skills', 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n');
    for (const manifest of ['.claude-plugin', '.codex-plugin', '.cursor-plugin', '.antigravity-plugin']) {
      fs.mkdirSync(path.join(dir, manifest));
      fs.writeFileSync(path.join(dir, manifest, 'plugin.json'), JSON.stringify({ name: 'dhpk', skills: './skills/' }));
    }
    assert.deepStrictEqual(checkPackage(dir).violations, []);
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

for (const manifest of ['.claude-plugin', '.codex-plugin', '.cursor-plugin', '.antigravity-plugin']) {
  test(`checkPackage fails when the ${manifest} Host manifest is absent`, () => {
    const files = cleanPackage();
    files.delete(`${manifest}/plugin.json`);
    const result = checkPackage(files);
    assert.strictEqual(result.ok, false);
    assert.ok(result.violations.some((violation) => violation.rule === 'manifest-missing' && violation.entry === `${manifest}/plugin.json`));
  });
}

test('checkPackage fails when the Claude icon, an agent entry, or the hooks file is absent from the package', () => {
  for (const [field, removed] of [
    ['icon', 'com.anthropic.claude-code/icon.png'],
    ['agents', 'com.anthropic.claude-code/agents/one.md'],
    ['hooks', 'com.anthropic.claude-code/hooks.json'],
  ]) {
    const files = cleanPackage();
    files.delete(removed);
    const result = checkPackage(files);
    assert.strictEqual(result.ok, false, field);
    assert.ok(result.violations.some((violation) => violation.rule === 'manifest-path-missing'
      && violation.entry === '.claude-plugin/plugin.json' && violation.message.includes(removed)), field);
  }
});

test('validatePortableCoreProvenance rejects version, missing-file, and extra-file drift', () => {
  const dir = writePortableFixture();
  try {
    assert.strictEqual(validatePortableCoreProvenance(dir, '1.2.3').ok, true);
    assert.strictEqual(validatePortableCoreProvenance(dir, '9.9.9').ok, false);
    fs.unlinkSync(path.join(dir, 'skills', 'alpha', 'SKILL.md'));
    assert.ok(validatePortableCoreProvenance(dir, '1.2.3').errors.some((error) => error.includes('missing file')));
    fs.writeFileSync(path.join(dir, 'extra.txt'), 'extra');
    assert.ok(validatePortableCoreProvenance(dir, '1.2.3').errors.some((error) => error.includes('unlisted file')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validatePortableCoreProvenance requires a non-empty sourceVersion without a target', () => {
  const dir = writePortableFixture();
  try {
    const provenancePath = path.join(dir, 'provenance.json');
    const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
    provenance.sourceVersion = '';
    fs.writeFileSync(provenancePath, `${JSON.stringify(provenance)}\n`);
    assert.strictEqual(validatePortableCoreProvenance(dir).ok, false);
    assert.ok(validatePortableCoreProvenance(dir).errors.some((error) => error.includes('sourceVersion')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkPackage fails on a component path to a directory the package does not hold', () => {
  const files = manifestWith(cleanPackage(), '.cursor-plugin/plugin.json', { rules: './rules/' });
  const result = checkPackage(files);
  assert.strictEqual(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.rule === 'manifest-path-missing' && violation.message.includes('./rules/')));
});

run('portable-core-check-package');
