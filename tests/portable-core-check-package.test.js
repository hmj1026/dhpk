'use strict';

// Package check for the single multi-Host core package (spec: portable-core-package,
// "Package root excludes default-loaded entries").

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { FORBIDDEN_ROOT_ENTRIES, checkPackage, checkStacksPackage, validatePortableCoreProvenance } = require('../scripts/build/check-package');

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
    ['.grok-plugin/plugin.json', file(JSON.stringify({
      name: 'dhpk',
      skills: './skills/',
      hooks: './com.anthropic.claude-code/hooks.json',
      agents: './com.anthropic.claude-code/agents/',
    }))],
    ['com.anthropic.claude-code/icon.png', file('png')],
    ['com.anthropic.claude-code/agents/one.md', file('---\nname: one\n---\n')],
    ['com.anthropic.claude-code/agents/INDEX.md', file('# Index\n')],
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
    fs.mkdirSync(path.join(dir, '.grok-plugin'));
    fs.writeFileSync(path.join(dir, '.grok-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk', agents: './skills/alpha/' }));
    fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk', agents: ['./skills/alpha/SKILL.md'] }));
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

for (const manifest of ['.claude-plugin', '.codex-plugin', '.cursor-plugin', '.antigravity-plugin', '.grok-plugin']) {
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

const GROK = '.grok-plugin/plugin.json';

function assertViolation(result, rule, text) {
  assert.strictEqual(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.rule === rule && violation.message.includes(text)),
    JSON.stringify(result.violations));
}

test('checkPackage fails on a Grok manifest whose agents is not one directory', () => {
  for (const agents of [['./com.anthropic.claude-code/agents/one.md'], './com.anthropic.claude-code/agents/one.md', './none/', undefined]) {
    const files = manifestWith(cleanPackage(), GROK, { agents });
    assertViolation(checkPackage(files), 'grok-agents-directory', 'agents');
  }
});

test('checkPackage fails on a Grok agent directory that is an existing directory without agents', () => {
  const files = manifestWith(cleanPackage(), GROK, { agents: './agents/' });
  assertViolation(checkPackage(files), 'grok-agents-directory', './agents/');
});

test('checkPackage fails on a Grok agent directory that is a parent of the agent directory', () => {
  const files = manifestWith(cleanPackage(), GROK, { agents: './com.anthropic.claude-code/' });
  assertViolation(checkPackage(files), 'grok-agents-directory', './com.anthropic.claude-code/');
});

test('checkPackage fails on a Grok agent directory when the Claude manifest lists no agent or one outside it', () => {
  const directory = './com.anthropic.claude-code/agents/';
  for (const agents of [undefined, [], ['./com.anthropic.claude-code/agents/one.md', './agents/one.md']]) {
    const files = manifestWith(cleanPackage(), '.claude-plugin/plugin.json', { agents });
    assertViolation(checkPackage(files), 'grok-agents-directory', directory);
  }
});

test('checkPackage fails on a Grok manifest path that is not in the package', () => {
  const files = manifestWith(cleanPackage(), GROK, { hooks: './none.json' });
  assertViolation(checkPackage(files), 'manifest-path-missing', './none.json');
});

test('checkPackage fails on a frontmatter document that the Claude manifest does not list as an agent', () => {
  for (const name of ['two.md', 'INDEX.md']) {
    for (const content of ['---\nname: two\n---\n', '\uFEFF---\r\nname: two\r\n---\r\n']) {
      const files = cleanPackage();
      files.set(`com.anthropic.claude-code/agents/${name}`, file(content));
      assertViolation(checkPackage(files), 'grok-unlisted-agent', `com.anthropic.claude-code/agents/${name}`);
    }
  }
});

function cleanStacksPackage() {
  return new Map([
    ['.claude-plugin/plugin.json', file(JSON.stringify({ name: 'dhpk-stacks', agents: ['./modules/a/agents/one.md'] }))],
    [GROK, file(JSON.stringify({ name: 'dhpk-stacks', agents: './modules/a/agents/' }))],
    ['modules/a/agents/one.md', file('---\nname: one\n---\n')],
  ]);
}

test('checkStacksPackage passes a clean package and fails an absent or invalid Grok manifest', () => {
  assert.deepStrictEqual(checkStacksPackage(cleanStacksPackage()).violations, []);
  const absent = cleanStacksPackage();
  absent.delete(GROK);
  assertViolation(checkStacksPackage(absent), 'manifest-missing', GROK);
  const listed = manifestWith(cleanStacksPackage(), GROK, { agents: ['./modules/a/agents/one.md'] });
  assertViolation(checkStacksPackage(listed), 'grok-agents-directory', 'agents');
  const missing = manifestWith(cleanStacksPackage(), GROK, { agents: './modules/b/agents/' });
  assertViolation(checkStacksPackage(missing), 'grok-agents-directory', './modules/b/agents/');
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

test('a Cursor document that names a file outside the package is refused', () => {
  const root = '${CURSOR_PLUGIN_ROOT}/';
  const check = (text) => {
    const files = cleanPackage();
    files.set('scripts/run.sh', file('#!/bin/sh\n'));
    files.set('com.cursor/agents/one.md', file(text));
    return checkPackage(files).violations.map(({ entry, rule }) => [entry, rule]);
  };
  const refused = [['com.cursor/agents/one.md', 'cursor-reference-missing']];
  assert.deepStrictEqual(check(`bash "${root}scripts/run.sh" and \`${root}com.cursor/agents/one.md\`.`), []);
  assert.deepStrictEqual(check(`Read ${root}scripts/run.sh.`), []);
  assert.deepStrictEqual(check(`Read ${root}com.cursor/agent-traps/<agent-name>/<S>.md`), []);
  assert.deepStrictEqual(check(`bash "${root}scripts/gone.sh"`), refused);
  assert.deepStrictEqual(check(`bash "${root}../other/scripts/run.sh"`), refused);
  assert.deepStrictEqual(check(`bash "${root}../plugin/scripts/run.sh"`), refused);
});

run('portable-core-check-package');
