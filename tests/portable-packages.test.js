'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  FORBIDDEN_ROOT_ENTRIES,
  checkPackage,
  checkStacksPackage,
  validatePortableCoreProvenance,
} = require('../scripts/build/check-package');
const { AGENT_PLUGIN_SCHEMA, validateAgentPluginPackage } = require('../scripts/lib/agent-plugin-package');
const { compileOpenaiSubmissionPackage } = require('../scripts/lib/openai-submission-package');
const { serializePortableSkillMetadata, validatePortableSkillMetadata } = require('../scripts/lib/portable-skill-metadata');

// --- core check package ---

// Package check for the single multi-Host core package (spec: portable-core-package,
// "Package root excludes default-loaded entries").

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

// --- skill metadata ---

const SOURCE_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const OPENAI_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

function temporaryRoot(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function skillBody(name) {
  return `# ${name}\nBody preserved exactly: café.\n`;
}

function skillMarkdown(name) {
  return [
    '---',
    `name: ${name}`,
    'description: "Fixture skill."',
    'license: MIT',
    'compatibility: "Portable package source"',
    'metadata:',
    '  retained: "keep this string"',
    '  dhpk-next:',
    '    PASS: none',
    '    FAIL: none',
    '  dhpk-modes: [update, codemap]',
    '---',
    skillBody(name).trimEnd(),
    '',
  ].join('\n');
}

function writeSkill(root, name) {
  const directory = path.join(root, 'skills', name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'SKILL.md'), skillMarkdown(name));
}

function decodeYamlString(raw, label) {
  if (raw.startsWith('"') && raw.endsWith('"')) return JSON.parse(raw);
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
  assert.fail(`${label} must be a YAML string scalar containing JSON text; got '${raw}'`);
}

function metadataString(markdown, key, label) {
  const frontmatter = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(frontmatter, `${label} must retain YAML frontmatter`);
  const prefix = `  ${key}:`;
  const line = frontmatter[1].split(/\r?\n/).find((entry) => entry.startsWith(prefix));
  assert.ok(line, `${label} must retain metadata.${key}`);
  return decodeYamlString(line.slice(prefix.length).trim(), `${label} metadata.${key}`);
}

function openaiManifest() {
  return {
    $schema: OPENAI_SCHEMA,
    name: 'dhpk',
    version: '1.2.3',
    description: 'Selected developer workflow skills.',
    extensions: {
      'com.openai': {
        interface: {
          displayName: 'DHPK Skills',
          shortDescription: 'Developer workflow skills',
          longDescription: 'Selected developer workflow skills for the ChatGPT plugin listing.',
          developerName: 'DHPK',
          category: 'Developer Tools',
        },
      },
    },
  };
}

function openaiFixture(root) {
  writeSkill(root, 'package-owner');
  writeSkill(root, 'child-guide');
  return {
    root,
    inventory: {
      schema: 'dhpk.distribution-inventory.v2',
      skills: [
        { id: 'entry-owner', name: 'package-owner', path: 'skills/package-owner', lifecycle: 'promoted', profiles: ['core'], surfaces: ['agent-plugin'] },
        { id: 'child-guide', name: 'child-guide', path: 'skills/child-guide', lifecycle: 'promoted', profiles: ['core'], surfaces: ['agent-plugin'] },
      ],
      modules: [],
    },
    selection: {
      schema: 'dhpk.marketplace-selection.v1',
      skills: [
        { id: 'entry-owner', authority: 'read-only', kind: 'entry', owner: null, selection: 'common' },
        { id: 'child-guide', authority: 'guidance-only', kind: 'reference', owner: 'entry-owner', selection: 'common' },
      ],
    },
    manifest: openaiManifest(),
    sourceIdentity: { version: '1.2.3', commit: SOURCE_COMMIT },
  };
}

function openaiFile(result, filePath) {
  const file = result.files.find((entry) => entry.path === filePath);
  assert.ok(file, `submission package must include ${filePath}`);
  return file.bytes.toString('utf8');
}

test('portable metadata preserves list-of-map values without dropping nested fields', () => {
  const source = [
    '---',
    'name: examples',
    'description: Fixture skill.',
    'metadata:',
    '  examples:',
    '    - name: build',
    '      tools: [lint, test]',
    '    - name: release',
    '      needs: [build]',
    '---',
    '# Examples',
    'Body remains exact.',
    '',
  ].join('\n');
  const expected = [
    { name: 'build', tools: ['lint', 'test'] },
    { name: 'release', needs: ['build'] },
  ];

  const result = serializePortableSkillMetadata(source);
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
  assert.deepStrictEqual(JSON.parse(metadataString(result.output, 'examples', 'portable list-of-maps output')), expected);
  assert.strictEqual(validatePortableSkillMetadata(result.output).ok, true);
  assert.strictEqual(result.output.slice(result.output.indexOf('---', 4) + 4), '# Examples\nBody remains exact.\n');
});

test('portable metadata fails closed when a scalar list item has an unsupported continuation', () => {
  const source = [
    '---',
    'name: examples',
    'description: Fixture skill.',
    'metadata:',
    '  examples:',
    '    - lint',
    '      silentlyDiscarded: yes',
    '---',
    '# Examples',
    '',
  ].join('\n');
  const result = serializePortableSkillMetadata(source);

  assert.strictEqual(result.ok, false, 'unsupported nested sequence content must not be silently truncated');
  assert.strictEqual(result.output, source, 'failed conversion must preserve the original bytes');
  assert.ok(result.errors.length > 0, 'failed conversion must explain the unsupported metadata');
  assert.strictEqual(validatePortableSkillMetadata(source).ok, false, 'raw metadata must also fail closed');
});

test('an inline metadata mapping entry without a colon is refused', () => {
  const source = '---\nname: examples\ndescription: Fixture skill.\nmetadata:\n  owner: {team}\n---\n# Examples\n';
  const result = serializePortableSkillMetadata(source);
  assert.strictEqual(result.ok, false);
  assert.match(result.errors.join('\n'), /invalid inline metadata mapping entry: team/);
});

// Public Plugin (#1497): internal dhpk-* metadata is not shipped; unrelated
// frontmatter and the body survive, and nested reference entry files are
// renamed so only top-level skills are SKILL.md.
function assertPublicSkillFile(markdown, name, label) {
  const block = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(block, `${label} must retain a complete frontmatter block`);
  assert.ok(!/^metadata:/m.test(block[1]), `${label} must carry no metadata block`);
  assert.ok(!/dhpk-/.test(block[1]), `${label} must carry no dhpk-* keys`);
  assert.ok(!/retained/.test(block[1]), `${label} must drop unlisted frontmatter keys`);
  assert.match(block[1], /^name:\s*\S+/m, `${label} must keep name`);
  assert.match(block[1], /^license:\s*(?:MIT|"MIT")$/m, `${label} must preserve unrelated license frontmatter`);
  assert.match(block[1], /^compatibility:\s*(?:"Portable package source"|'Portable package source')$/m,
    `${label} must preserve unrelated compatibility frontmatter`);
  assert.strictEqual(markdown.slice(block[0].length), skillBody(name), `${label} must preserve the body`);
}

test('OpenAI submission output strips internal metadata from owner skills', () => {
  const root = temporaryRoot('dhpk-portable-metadata-openai-owner-');
  try {
    const result = compileOpenaiSubmissionPackage(openaiFixture(root));
    assert.strictEqual(result.ok, true, result.errors.join('\n'));
    assertPublicSkillFile(openaiFile(result, 'skills/package-owner/SKILL.md'), 'package-owner', 'OpenAI owner output');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('OpenAI submission output renames bundled child entry and strips its metadata', () => {
  const root = temporaryRoot('dhpk-portable-metadata-openai-child-');
  try {
    const result = compileOpenaiSubmissionPackage(openaiFixture(root));
    assert.strictEqual(result.ok, true, result.errors.join('\n'));
    assert.ok(
      !result.files.some((entry) => /^skills\/[^/]+\/.+\/SKILL\.md$/.test(entry.path)),
      'no nested SKILL.md may remain in the Public Plugin',
    );
    assertPublicSkillFile(
      openaiFile(result, 'skills/package-owner/references/child-guide/REFERENCE.md'),
      'child-guide',
      'OpenAI bundled child output',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Agent Plugin validation rejects structured metadata in raw package output', () => {
  const root = temporaryRoot('dhpk-portable-metadata-agent-validator-');
  try {
    fs.mkdirSync(path.join(root, 'skills/package-owner'), { recursive: true });
    fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'dhpk' }));
    fs.writeFileSync(path.join(root, 'skills/package-owner/SKILL.md'), skillMarkdown('package-owner'));

    const result = validateAgentPluginPackage(root);
    assert.strictEqual(result.ok, false, 'raw map/list metadata must be rejected, not normalized into a valid package');
    assert.ok(result.errors.some((error) => /metadata/i.test(error)), result.errors.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Agent Plugin validation rejects raw metadata in nested bundled SKILL.md', () => {
  const root = temporaryRoot('dhpk-portable-metadata-agent-child-validator-');
  try {
    writeSkill(root, 'package-owner');
    fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'dhpk' }));
    const nestedPath = 'skills/package-owner/references/child-guide/SKILL.md';
    fs.mkdirSync(path.dirname(path.join(root, nestedPath)), { recursive: true });
    fs.writeFileSync(path.join(root, nestedPath), skillMarkdown('child-guide'));

    const result = validateAgentPluginPackage(root);
    assert.strictEqual(result.ok, false, 'raw structured metadata in a nested skill must be rejected');
    assert.ok(result.errors.some((error) => error.includes(nestedPath) && /metadata/i.test(error)), result.errors.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- skill mirrors ---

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

run('portable-packages');
