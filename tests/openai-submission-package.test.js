'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { compileOpenaiSubmissionPackage } = require('../scripts/lib/openai-submission-package');
const { compileMarketplaceSkillContent } = require('../scripts/lib/marketplace-skill-content');

const ROOT_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const SOURCE_VERSION = '1.2.3';
const SOURCE_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const DIGEST = 'a'.repeat(64);
const REALTMP = () => fs.realpathSync(os.tmpdir());

function sourceSkill(name, body = 'Fixture instructions.') {
  return ['---', `name: ${name}`, 'description: Fixture skill.', '---', '', body, ''].join('\n');
}

function listingManifest(interfaceOverrides = {}) {
  return {
    $schema: ROOT_SCHEMA,
    name: 'dhpk',
    version: SOURCE_VERSION,
    description: 'Selected developer workflow skills.',
    extensions: {
      'com.openai': {
        interface: {
          displayName: 'DHPK Skills',
          shortDescription: 'Developer workflow skills',
          longDescription: 'Selected developer workflow skills for the ChatGPT plugin listing.',
          developerName: 'DHPK',
          category: 'Developer Tools',
          ...interfaceOverrides,
        },
      },
    },
  };
}

const skillRow = (id, name, lifecycle, surfaces) => ({ id, name, path: `skills/${name}`, lifecycle, profiles: ['core'], surfaces });

function makeFixture(options = {}) {
  const root = fs.mkdtempSync(path.join(REALTMP(), 'dhpk-openai-package-'));
  const cleanupRoots = [];
  const skills = [
    skillRow('entry-owner', 'package-owner', 'promoted', ['agent-plugin']),
    skillRow('child-guide', 'child-guide', 'promoted', ['agent-plugin']),
    skillRow('host-entry', 'host-only-entry', 'optional', ['claude-core']),
    skillRow('withdrawn-skill', 'withdrawn-skill', 'deprecated', []),
  ];
  const selection = {
    schema: 'dhpk.marketplace-selection.v1',
    skills: [
      { id: 'entry-owner', authority: 'read-only', kind: 'entry', owner: null, selection: 'common' },
      { id: 'child-guide', authority: 'guidance-only', kind: 'reference', owner: 'entry-owner', selection: 'common' },
      { id: 'host-entry', authority: 'guidance-only', kind: 'entry', owner: null, selection: 'host-only' },
      { id: 'withdrawn-skill', authority: 'guidance-only', kind: 'withdrawn', owner: null, selection: 'withdrawn' },
    ],
  };
  const inventory = { schema: 'dhpk.distribution-inventory.v2', skills, modules: [] };
  for (const skill of skills) {
    if (options.omitSkills && options.omitSkills.includes(skill.id)) continue;
    if (options.symlinkSkill === skill.id) continue;
    const directory = path.join(root, skill.path);
    fs.mkdirSync(directory, { recursive: true });
    if (!options.omitSkillMarkdown || !options.omitSkillMarkdown.includes(skill.id)) {
      fs.writeFileSync(path.join(directory, 'SKILL.md'), sourceSkill(skill.name));
    }
    fs.writeFileSync(path.join(directory, 'notes.md'), 'Supporting note.\n');
  }
  if (options.symlinkSkill) {
    const outside = fs.mkdtempSync(path.join(REALTMP(), 'dhpk-openai-outside-'));
    cleanupRoots.push(outside);
    fs.writeFileSync(path.join(outside, 'SKILL.md'), sourceSkill('package-owner'));
    fs.symlinkSync(outside, path.join(root, 'skills', 'package-owner'), 'dir');
  }
  if (options.ownerBody !== undefined) {
    fs.writeFileSync(path.join(root, 'skills', 'package-owner', 'SKILL.md'), sourceSkill('package-owner', options.ownerBody));
  }
  return {
    root,
    cleanupRoots,
    inventory: options.inventory || inventory,
    selection: options.selection || selection,
    manifest: options.manifest || listingManifest(),
    sourceIdentity: { version: SOURCE_VERSION, commit: SOURCE_COMMIT },
  };
}

function removeFixture(fixture) {
  fs.rmSync(fixture.root, { recursive: true, force: true });
  for (const directory of fixture.cleanupRoots || []) fs.rmSync(directory, { recursive: true, force: true });
}

// Runs fn(fixture) against a fresh fixture and always removes it.
function withFixture(options, fn) {
  const fixture = makeFixture(options);
  try {
    return fn(fixture);
  } finally {
    removeFixture(fixture);
  }
}

function addHostRulesDependency(root, inventory) {
  const skill = skillRow('host-rules-guide', 'host-rules-guide', 'optional', ['claude-core']);
  fs.mkdirSync(path.join(root, skill.path), { recursive: true });
  fs.writeFileSync(path.join(root, skill.path, 'SKILL.md'), sourceSkill(skill.name));
  fs.mkdirSync(path.join(root, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'rules', 'execution-policy.md'), 'Host execution policy.\n');
  return {
    skill,
    inventory: {
      ...inventory,
      skills: [...inventory.skills, skill],
      standalone_dependencies: {
        ...(inventory.standalone_dependencies || {}),
        [skill.name]: {
          files: [{ source: 'rules/execution-policy.md', destination: 'rules/execution-policy.md' }],
        },
      },
    },
  };
}

const compile = (fixture, overrides = {}) => compileOpenaiSubmissionPackage({ ...fixture, ...overrides });
const fileByPath = (result, filePath) => result.files.find((file) => file.path === filePath);
const fileText = (result, filePath) => fileByPath(result, filePath).bytes.toString('utf8');
const errorText = (result) => (result.errors || []).join('\n');

// Compiles and asserts success.
function compileOk(fixture, overrides) {
  const result = compile(fixture, overrides);
  assert.strictEqual(result.ok, true, errorText(result));
  return result;
}

// Compiles and asserts failure.
function compileFail(fixture, overrides, label) {
  const result = compile(fixture, overrides);
  assert.strictEqual(result.ok, false, label);
  return result;
}

const compileContent = (fixture, view, extra = {}) =>
  compileMarketplaceSkillContent({ root: fixture.root, inventory: fixture.inventory, publicationView: { selectionDigest: DIGEST, ...view }, ...extra });
const hostEntryOf = (fixture) => fixture.inventory.skills.find((skill) => skill.id === 'host-entry');
const hostView = (hostEntry, extra = {}) => ({ publicEntries: [], hostOnly: [hostEntry], bundledChildren: {}, ...extra });
const HOST_SKILL = 'skills/host-only-entry/SKILL.md';
const OWNER_SKILL = 'skills/package-owner/SKILL.md';
const RETAINED_RULES = { retainedHostResourcePaths: new Set(['rules']) };

function writeHostSkill(fixture, body) {
  const hostEntry = hostEntryOf(fixture);
  fs.writeFileSync(path.join(fixture.root, hostEntry.path, 'SKILL.md'), sourceSkill(hostEntry.name, body));
  return hostEntry;
}

function writeRule(fixture, name, content) {
  fs.mkdirSync(path.join(fixture.root, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(fixture.root, 'rules', name), content);
}

const declareDependency = (fixture, owner, files) => {
  fixture.inventory.standalone_dependencies = { ...(fixture.inventory.standalone_dependencies || {}), [owner]: { files } };
};
const ROUTING_DEP = { source: 'rules/tool-routing.md', destination: 'rules/tool-routing.md' };

function gitIn(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
}

function commitFixture(root) {
  gitIn(root, 'init');
  gitIn(root, 'config', 'user.name', 'Fixture');
  gitIn(root, 'config', 'user.email', 'fixture@example.test');
  gitIn(root, 'add', '.');
  gitIn(root, 'commit', '-m', 'fixture source');
}

function addCommonEntry(fixture, id, name) {
  const skill = skillRow(id, name, 'promoted', ['agent-plugin']);
  fixture.inventory.skills.push(skill);
  fixture.selection.skills.push({ id, authority: 'read-only', kind: 'entry', owner: null, selection: 'common' });
  const directory = path.join(fixture.root, skill.path);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'SKILL.md'), sourceSkill(name));
  fs.writeFileSync(path.join(directory, 'notes.md'), 'Supporting note.\n');
}

const gitBlobDigest = (bytes) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');

test('compiles a common entry into a portable plugin manifest with source provenance', () => {
  withFixture({}, (fixture) => {
    const result = compileOk(fixture);
    assert.deepStrictEqual(result.errors, []);
    const plugin = JSON.parse(fileText(result, 'plugin.json'));
    assert.strictEqual(plugin.$schema, ROOT_SCHEMA);
    assert.strictEqual(plugin.name, 'dhpk');
    assert.strictEqual(plugin.version, SOURCE_VERSION);
    assert.strictEqual(plugin.extensions['com.openai'].interface.displayName, 'DHPK Skills');
    assert.strictEqual(plugin.extensions['com.openai'].interface.category, 'Developer Tools');
    assert.ok(result.provenance.sourceIdentity);
    assert.ok(result.provenance.fileFingerprints);
  });
});

test('bundles common child content under its owner and rewrites its entrypoint link', () => {
  withFixture({ ownerBody: 'Read the [child guide](../child-guide/SKILL.md).' }, (fixture) => {
    const result = compileOk(fixture);
    const child = fileByPath(result, 'skills/package-owner/references/child-guide/notes.md');
    assert.ok(child, 'the selected child resource must be inside its owner package');
    const owner = fileText(result, OWNER_SKILL);
    assert.match(owner, /\]\(references\/child-guide\/REFERENCE\.md\)/);
    assert.doesNotMatch(owner, /\.\.\/child-guide/);
    assert.deepStrictEqual(
      fileByPath(result, 'skills/package-owner/references/child-guide/REFERENCE.md').bytes,
      Buffer.from('---\nname: child-guide\ndescription: "Fixture skill."\n---\n\nFixture instructions.\n'),
    );
    assert.strictEqual(child.bytes.toString('utf8'), 'Supporting note.\n');
  });
});

test('omits host-only and withdrawn skills from the common submission package', () => {
  withFixture({}, (fixture) => {
    const paths = compileOk(fixture).files.map((file) => file.path);
    assert.ok(!paths.some((filePath) => filePath.includes('host-only-entry')));
    assert.ok(!paths.some((filePath) => filePath.includes('withdrawn-skill')));
  });
});

test('retains root plugin-token links only for host-only owners with an enumerated root resource', () => {
  withFixture({}, (fixture) => {
    const hostEntry = writeHostSkill(fixture, 'Read [the policy](${CLAUDE_PLUGIN_ROOT}/rules/host-policy.md).');
    writeRule(fixture, 'host-policy.md', 'Retained host policy.\n');
    const result = compileContent(fixture, hostView(hostEntry), RETAINED_RULES);
    assert.strictEqual(result.ok, true, result.errors.join('\n'));
    assert.match(fileText(result, HOST_SKILL), /\]\(\$\{CLAUDE_PLUGIN_ROOT\}\/rules\/host-policy\.md\)/);
  });
});

test('preserves the trailing slash when linking to an existing retained host directory', () => {
  withFixture({}, (fixture) => {
    const hostEntry = writeHostSkill(fixture, 'Browse the [host rules](${CLAUDE_PLUGIN_ROOT}/rules/).');
    writeRule(fixture, 'host-policy.md', 'Retained host policy.\n');
    const result = compileContent(fixture, hostView(hostEntry), RETAINED_RULES);
    assert.strictEqual(result.ok, true, result.errors.join('\n'));
    assert.match(fileText(result, HOST_SKILL), /\]\(\$\{CLAUDE_PLUGIN_ROOT\}\/rules\/\)/);
  });
});

test('maps host-only rules directory and terminal ellipsis through packaged dependencies', () => {
  withFixture({}, (fixture) => {
    const { inventory, skill: dependencySkill } = addHostRulesDependency(fixture.root, fixture.inventory);
    const hostEntry = writeHostSkill(
      fixture,
      'Browse [the policy directory](${CLAUDE_PLUGIN_ROOT}/rules/) or [all rules](${CLAUDE_PLUGIN_ROOT}/rules/...).',
    );
    const result = compileContent(fixture, hostView(hostEntry, { bundledChildren: { 'host-entry': [{ id: dependencySkill.id, kind: 'reference' }] } }), { inventory });
    assert.strictEqual(result.ok, true, result.errors.join('\n'));
    const hostSkill = fileText(result, HOST_SKILL);
    assert.match(hostSkill, /\]\(references\/_dependencies\/rules\/\)/);
    assert.match(hostSkill, /\]\(references\/_dependencies\/rules\/\.\.\.\)/);
    assert.ok(result.files.some((file) => file.path === 'skills/host-only-entry/references/_dependencies/rules/execution-policy.md'));
  });
});

test('does not infer a host-only rules directory from an unselected dependency', () => {
  withFixture({}, (fixture) => {
    addHostRulesDependency(fixture.root, fixture.inventory);
    const hostEntry = writeHostSkill(fixture, 'Browse [all rules](${CLAUDE_PLUGIN_ROOT}/rules/...).');
    const result = compileContent(fixture, hostView(hostEntry));
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /missing or undeclared local resource.*rules/);
  });
});

test('does not let a common owner infer a host-only rules directory', () => {
  withFixture({ ownerBody: 'Browse [all rules](${CLAUDE_PLUGIN_ROOT}/rules/...).' }, (fixture) => {
    const hostEntry = hostEntryOf(fixture);
    const { inventory, skill: dependencySkill } = addHostRulesDependency(fixture.root, fixture.inventory);
    const result = compileContent(
      fixture,
      hostView(hostEntry, { publicEntries: [fixture.inventory.skills[0]], bundledChildren: { 'host-entry': [{ id: dependencySkill.id, kind: 'reference' }] } }),
      { inventory },
    );
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /missing or undeclared local resource.*rules/);
  });
});

test('does not let a common owner resolve links through retained host root resources', () => {
  withFixture({ ownerBody: 'See [the policy](${CLAUDE_PLUGIN_ROOT}/rules/host-policy.md).' }, (fixture) => {
    writeRule(fixture, 'host-policy.md', 'Retained host policy.\n');
    const result = compileContent(
      fixture,
      hostView(hostEntryOf(fixture), { publicEntries: [fixture.inventory.skills[0]], bundledChildren: { 'entry-owner': [] } }),
      RETAINED_RULES,
    );
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /links to missing or undeclared local resource/);
  });
});

test('rejects backslash paths and symlink descendants of retained host resources', () => {
  for (const kind of ['backslash', 'symlink', 'ancestor-symlink', 'non-normalized']) {
    withFixture({}, (fixture) => {
      fs.mkdirSync(path.join(fixture.root, 'rules'));
      const name = kind === 'backslash' ? 'alias\\..\\policy.md'
        : kind === 'ancestor-symlink' ? 'linked/SKILL.md'
          : kind === 'non-normalized' ? 'sub/../policy.md' : 'alias.md';
      if (kind === 'backslash') fs.writeFileSync(path.join(fixture.root, 'rules', name), 'Private policy.');
      else if (kind === 'ancestor-symlink') fs.symlinkSync(path.join(fixture.root, 'skills/package-owner'), path.join(fixture.root, 'rules/linked'));
      else if (kind === 'non-normalized') {
        fs.mkdirSync(path.join(fixture.root, 'rules/sub'));
        fs.writeFileSync(path.join(fixture.root, 'rules/policy.md'), 'Private policy.');
      } else fs.symlinkSync(path.join(fixture.root, 'skills/package-owner/SKILL.md'), path.join(fixture.root, 'rules', name));
      const hostEntry = writeHostSkill(fixture, `Read \`\${CLAUDE_PLUGIN_ROOT}/rules/${name}\`.`);
      const result = compileContent(fixture, hostView(hostEntry), RETAINED_RULES);
      assert.strictEqual(result.ok, false, kind);
      assert.match(result.errors.join('\n'), /contained relative path|normalized relative path|symlink/);
    });
  }
});

test('does not resolve a host-only link to a missing descendant of a retained directory', () => {
  withFixture({}, (fixture) => {
    const hostEntry = writeHostSkill(fixture, 'Read [the missing policy](${CLAUDE_PLUGIN_ROOT}/rules/missing.md).');
    fs.mkdirSync(path.join(fixture.root, 'rules'));
    const result = compileContent(fixture, hostView(hostEntry), RETAINED_RULES);
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /missing or undeclared local resource.*rules\/missing\.md/);
  });
});

test('rejects retained host resource mappings outside shipped docs and rules roots', () => {
  withFixture({}, (fixture) => {
    const result = compileContent(fixture, hostView(hostEntryOf(fixture)), { retainedHostResourcePaths: new Set(['.env']) });
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /retained host resource paths must be under docs or rules/);
  });
});

test('fails the package when a selected child is missing its skill entrypoint', () => {
  withFixture({ omitSkillMarkdown: ['child-guide'] }, (fixture) => {
    const result = compileFail(fixture);
    assert.match(errorText(result), /child-guide/);
    assert.match(errorText(result), /SKILL\.md|entrypoint|missing/i);
  });
});

test('fails the package when a selected child has malformed frontmatter', () => {
  withFixture({}, (fixture) => {
    fs.writeFileSync(path.join(fixture.root, 'skills', 'child-guide', 'SKILL.md'), 'name: child-guide\nmissing opening delimiter\n');
    const result = compileFail(fixture);
    assert.match(errorText(result), /child-guide/);
    assert.match(errorText(result), /frontmatter|metadata|invalid/i);
  });
});

test('rejects selected content reached through a symlink outside the source root', () => {
  withFixture({ symlinkSkill: 'entry-owner' }, (fixture) => {
    const result = compileFail(fixture);
    assert.match(errorText(result), /package-owner|entry-owner/);
    assert.match(errorText(result), /symlink|outside|contained/i);
  });
});

test('returns a structured error when the source root is unavailable', () => {
  const result = compileMarketplaceSkillContent({ root: '/path/that/does/not/exist', inventory: { skills: [] }, publicationView: {} });
  assert.strictEqual(result.ok, false);
  assert.deepStrictEqual(result.files, []);
  assert.strictEqual(result.bundleProvenance, null);
  assert.match(result.errors.join('\n'), /source root is unavailable/);
});

test('rejects malformed inventory input in the shared content compiler', () => {
  withFixture({}, (fixture) => {
    const result = compileMarketplaceSkillContent({ root: fixture.root, inventory: {}, publicationView: {} });
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /inventory\.skills must be an array/);
  });
});

test('rejects an invalid publication view digest in the shared content compiler', () => {
  withFixture({}, (fixture) => {
    const result = compileContent(fixture, { publicEntries: [], bundledChildren: {}, selectionDigest: 'bad' });
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /selectionDigest must be a SHA-256 digest/);
  });
});

test('rejects non-Set explicit source allowlists in the shared content compiler', () => {
  withFixture({}, (fixture) => {
    const result = compileContent(fixture, { publicEntries: [], bundledChildren: {} }, { sourceFileAllowlist: [] });
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /sourceFileAllowlist must be a Set/);
  });
});

test('requires a Git checkout root when deriving tracked paths automatically', () => {
  withFixture({}, (fixture) => {
    const subdirectory = path.join(fixture.root, 'subproject');
    fs.mkdirSync(subdirectory);
    commitFixture(fixture.root);
    const result = compileFail(fixture, { root: subdirectory });
    assert.match(errorText(result), /source root must be the Git checkout root/);
  });
});

test('fails closed when a Git checkout has no HEAD tree to enumerate', () => {
  withFixture({}, (fixture) => {
    gitIn(fixture.root, 'init');
    assert.match(errorText(compileFail(fixture)), /could not enumerate HEAD source paths/);
  });
});

test('rejects a symlink nested inside selected skill content', () => {
  withFixture({}, (fixture) => {
    const outside = fs.mkdtempSync(path.join(REALTMP(), 'dhpk-openai-outside-file-'));
    fixture.cleanupRoots.push(outside);
    fs.writeFileSync(path.join(outside, 'external.md'), 'external content');
    fs.symlinkSync(path.join(outside, 'external.md'), path.join(fixture.root, 'skills', 'package-owner', 'external.md'));
    assert.match(errorText(compileFail(fixture)), /symlink.*external\.md/);
  });
});

test('rejects selected resources that are not readable UTF-8', () => {
  withFixture({}, (fixture) => {
    fs.writeFileSync(path.join(fixture.root, 'skills', 'package-owner', 'notes.md'), Buffer.from([0xc3, 0x28]));
    assert.match(errorText(compileFail(fixture)), /notes\.md is not readable UTF-8/);
  });
});

test('excludes generated Python bytecode caches from selected source trees', () => {
  withFixture({}, (fixture) => {
    const cache = path.join(fixture.root, 'skills', 'package-owner', '__pycache__');
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(cache, 'module.cpython-314.pyc'), Buffer.from([0xff, 0x00]));
    fs.writeFileSync(path.join(fixture.root, 'skills', 'package-owner', 'module.pyo'), Buffer.from([0xff, 0x00]));
    const result = compileOk(fixture);
    assert.ok(!result.files.some((file) => file.path.includes('__pycache__') || /\.(?:pyc|pyo)$/.test(file.path)));
  });
});

test('fails when selected Markdown refers to a missing local resource', () => {
  withFixture({ ownerBody: 'See [the missing guide](references/not-present.md).' }, (fixture) => {
    const result = compileFail(fixture);
    assert.match(errorText(result), /package-owner/);
    assert.match(errorText(result), /not-present\.md|missing|unresolved/i);
  });
});

test('rejects absolute local Markdown links', () => {
  withFixture({ ownerBody: 'See [outside](/etc/passwd).' }, (fixture) => {
    assert.match(errorText(compileFail(fixture)), /non-contained local Markdown link/);
  });
});

test('rewrites angle-bracket local Markdown links into the selected package', () => {
  withFixture({ ownerBody: 'Read [notes](<notes.md>).' }, (fixture) => {
    assert.match(fileText(compileOk(fixture), OWNER_SKILL), /\]\(<notes\.md>\)/);
  });
});

test('rewrites plain plugin-root references for declared resources', () => {
  withFixture({ ownerBody: 'Policy path: ${CLAUDE_PLUGIN_ROOT}/rules/tool-routing.md.' }, (fixture) => {
    declareDependency(fixture, 'package-owner', [ROUTING_DEP]);
    writeRule(fixture, 'tool-routing.md', 'Declared routing contract.\n');
    assert.match(fileText(compileOk(fixture), OWNER_SKILL), /Policy path: references\/_dependencies\/rules\/tool-routing\.md\./);
  });
});

test('rejects plain plugin-root references to undeclared files', () => {
  withFixture({ ownerBody: 'Policy path: ${CLAUDE_PLUGIN_ROOT}/rules/unlisted.md.' }, (fixture) => {
    assert.match(errorText(compileFail(fixture)), /references missing or undeclared local resource 'rules\/unlisted\.md\.'/);
  });
});

test('rejects a bundled child folder supplied with an invalid collection shape', () => {
  withFixture({}, (fixture) => {
    const result = compileContent(fixture, { publicEntries: [fixture.inventory.skills[0]], bundledChildren: { 'entry-owner': {} } });
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /entry-owner bundled children must be an array/);
  });
});

test('rejects a bundled child that is missing from the inventory', () => {
  withFixture({}, (fixture) => {
    const result = compileContent(fixture, { publicEntries: [fixture.inventory.skills[0]], bundledChildren: { 'entry-owner': [{ id: 'missing-child' }] } });
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /entry-owner child missing-child is not in inventory/);
  });
});

test('keeps external and fragment links while preserving local link suffixes', () => {
  withFixture({ ownerBody: 'See [notes](notes.md?raw=1#part), [site](https://example.test/docs), and [section](#install).' }, (fixture) => {
    const owner = fileText(compileOk(fixture), OWNER_SKILL);
    assert.match(owner, /\]\(notes\.md\?raw=1#part\)/);
    assert.match(owner, /\]\(https:\/\/example\.test\/docs\)/);
    assert.match(owner, /\]\(#install\)/);
  });
});

test('rejects plugin-root Markdown links that escape the source root', () => {
  withFixture({ ownerBody: 'See [outside](${CLAUDE_PLUGIN_ROOT}/../outside.md).' }, (fixture) => {
    assert.match(errorText(compileFail(fixture)), /Markdown link escaping the source root/);
  });
});

test('copies only explicitly declared standalone dependencies', () => {
  withFixture({ ownerBody: 'Read [the routing policy](${CLAUDE_PLUGIN_ROOT}/rules/tool-routing.md).' }, (fixture) => {
    declareDependency(fixture, 'package-owner', [ROUTING_DEP]);
    writeRule(fixture, 'tool-routing.md', 'Declared routing contract.\n');
    writeRule(fixture, 'unlisted.md', 'Must stay outside the package.\n');
    const result = compileOk(fixture);
    assert.strictEqual(fileText(result, 'skills/package-owner/references/_dependencies/rules/tool-routing.md'), 'Declared routing contract.\n');
    assert.match(fileText(result, OWNER_SKILL), /\]\(references\/_dependencies\/rules\/tool-routing\.md\)/);
    assert.ok(!result.files.some((file) => file.path === 'rules/unlisted.md'));
  });
});

test('copies child-declared dependencies under the parent owner and rewrites child links', () => {
  withFixture({}, (fixture) => {
    declareDependency(fixture, 'child-guide', [{ source: 'rules/child-policy.md', destination: 'rules/child-policy.md' }]);
    fs.writeFileSync(
      path.join(fixture.root, 'skills', 'child-guide', 'SKILL.md'),
      sourceSkill('child-guide', 'Read [the policy](${CLAUDE_PLUGIN_ROOT}/rules/child-policy.md).'),
    );
    writeRule(fixture, 'child-policy.md', 'Child-specific declared policy.\n');
    const result = compileOk(fixture);
    assert.strictEqual(fileText(result, 'skills/package-owner/references/_dependencies/rules/child-policy.md'), 'Child-specific declared policy.\n');
    assert.match(fileText(result, 'skills/package-owner/references/child-guide/REFERENCE.md'), /\]\(\.\.\/_dependencies\/rules\/child-policy\.md\)/);
  });
});

test('keeps the same declared dependency inside each owner package', () => {
  withFixture({}, (fixture) => {
    addCommonEntry(fixture, 'secondary-owner', 'secondary-owner');
    declareDependency(fixture, 'package-owner', [ROUTING_DEP]);
    declareDependency(fixture, 'secondary-owner', [ROUTING_DEP]);
    writeRule(fixture, 'tool-routing.md', 'Shared source dependency.\n');
    const result = compileOk(fixture);
    assert.strictEqual(fileText(result, 'skills/package-owner/references/_dependencies/rules/tool-routing.md'), 'Shared source dependency.\n');
    assert.strictEqual(fileText(result, 'skills/secondary-owner/references/_dependencies/rules/tool-routing.md'), 'Shared source dependency.\n');
  });
});

test('rejects standalone dependency destinations that escape their owner folder', () => {
  withFixture({}, (fixture) => {
    declareDependency(fixture, 'package-owner', [{ source: 'rules/tool-routing.md', destination: '../escape.md' }]);
    writeRule(fixture, 'tool-routing.md', 'Declared routing contract.\n');
    const result = compileFail(fixture);
    assert.match(errorText(result), /standalone dependency destination.*normalized relative path/i);
    assert.ok(!result.files.some((file) => file.path.includes('escape.md')));
  });
});

test('rejects a standalone dependency that is not a regular file', () => {
  withFixture({}, (fixture) => {
    fs.mkdirSync(path.join(fixture.root, 'rules'));
    declareDependency(fixture, 'package-owner', [{ source: 'rules', destination: 'rules' }]);
    assert.match(errorText(compileFail(fixture)), /source is not a regular file: rules/);
  });
});

test('rejects one owner mapping a source resource to two destinations', () => {
  withFixture({}, (fixture) => {
    writeRule(fixture, 'routing.md', 'Routing policy.\n');
    declareDependency(fixture, 'package-owner', [
      { source: 'rules/routing.md', destination: 'policy/a.md' },
      { source: 'rules/routing.md', destination: 'policy/b.md' },
    ]);
    assert.match(errorText(compileFail(fixture)), /maps to more than one package path for owner entry-owner/);
  });
});

test('rejects non-normalized inventory skill paths', () => {
  withFixture({}, (fixture) => {
    fixture.inventory.skills[0].path = 'skills/../outside';
    assert.match(errorText(compileFail(fixture)), /entry-owner inventory path must be a normalized relative path/);
  });
});

test('rejects a declared ignored file outside an explicit source allowlist', () => {
  withFixture({}, (fixture) => {
    declareDependency(fixture, 'package-owner', [{ source: '.env', destination: 'credentials.md' }]);
    fs.writeFileSync(path.join(fixture.root, '.env'), 'SECRET=fixture-only\n');
    const sourceFileAllowlist = new Set([
      'skills/package-owner/SKILL.md',
      'skills/package-owner/notes.md',
      'skills/child-guide/SKILL.md',
      'skills/child-guide/notes.md',
    ]);
    const result = compileFail(fixture, { sourceFileAllowlist });
    assert.match(errorText(result), /\.env.*source file allowlist/i);
    assert.ok(!result.files.some((file) => file.path.includes('credentials')));
  });
});

test('rejects ignored files when compiling directly from a Git checkout', () => {
  withFixture({}, (fixture) => {
    fs.writeFileSync(path.join(fixture.root, '.gitignore'), '.env\n');
    commitFixture(fixture.root);
    declareDependency(fixture, 'package-owner', [{ source: '.env', destination: 'credentials.md' }]);
    fs.writeFileSync(path.join(fixture.root, '.env'), 'SECRET=fixture-only\n');
    assert.match(errorText(compileFail(fixture)), /\.env.*source file allowlist/i);
  });
});

test('records each original source file Git blob digest before relocation', () => {
  withFixture({ ownerBody: 'Read [the child guide](../child-guide/SKILL.md).' }, (fixture) => {
    const result = compileOk(fixture);
    const sourceBytes = fs.readFileSync(path.join(fixture.root, 'skills', 'package-owner', 'SKILL.md'));
    const record = result.provenance.bundleProvenance.sourceToDestination.find((item) => (
      item.ownerId === 'entry-owner' && item.source === OWNER_SKILL
    ));
    assert.strictEqual(record.originalGitBlobDigest, gitBlobDigest(sourceBytes));
  });
});

test('preserves executable mode on selected source files', () => {
  withFixture({}, (fixture) => {
    const script = path.join(fixture.root, 'skills', 'package-owner', 'run.sh');
    fs.writeFileSync(script, '#!/bin/sh\nprintf fixture\n');
    fs.chmodSync(script, 0o755);
    assert.strictEqual(fileByPath(compileOk(fixture), 'skills/package-owner/run.sh').mode, 0o755);
  });
});

test('records a stable generator identity in package provenance', () => {
  withFixture({}, (fixture) => {
    assert.deepStrictEqual(compileOk(fixture).provenance.generator, { id: 'openai-submission-package', version: '1' });
  });
});

test('rejects a declared standalone dependency that is absent from the source root', () => {
  withFixture({}, (fixture) => {
    declareDependency(fixture, 'package-owner', [ROUTING_DEP]);
    const result = compileFail(fixture);
    assert.match(errorText(result), /tool-routing\.md/);
    assert.match(errorText(result), /missing|unavailable|not found/i);
  });
});

test('rejects duplicate destination paths rather than overwriting selected content', () => {
  withFixture({}, (fixture) => {
    declareDependency(fixture, 'package-owner', [
      { source: 'rules/first.md', destination: 'rules/shared.md' },
      { source: 'rules/second.md', destination: 'rules/shared.md' },
    ]);
    writeRule(fixture, 'first.md', 'First source.\n');
    writeRule(fixture, 'second.md', 'Second source.\n');
    const result = compileFail(fixture);
    assert.match(errorText(result), /collision|duplicate/);
    assert.match(errorText(result), /rules\/shared\.md/);
  });
});

test('accepts listing values at final-submission limits', () => {
  withFixture({ manifest: listingManifest({
    displayName: 'D'.repeat(30),
    shortDescription: 'S'.repeat(30),
    longDescription: 'L'.repeat(4000),
    developerName: 'N'.repeat(80),
  }) }, (fixture) => {
    compileOk(fixture);
  });
});

test('packages passive listing SVGs with their source fingerprint and Git blob provenance', () => {
  const iconPath = 'skills/package-owner/assets/dhpk-icon.svg';
  const iconBytes = Buffer.from([
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">',
    '<rect width="48" height="48" fill="#ffffff"/>',
    '</svg>',
    '',
  ].join('\n'));
  withFixture({ manifest: listingManifest({ composerIcon: `./${iconPath}`, logo: `./${iconPath}` }) }, (fixture) => {
    fs.mkdirSync(path.dirname(path.join(fixture.root, iconPath)), { recursive: true });
    fs.writeFileSync(path.join(fixture.root, iconPath), iconBytes);
    const result = compileOk(fixture);
    const packagedIcon = fileByPath(result, 'assets/dhpk-icon.svg');
    assert.deepStrictEqual(packagedIcon.bytes, iconBytes);
    assert.strictEqual(fileByPath(result, iconPath), undefined, 'the icon moves out of its owning skill');
    assert.strictEqual(
      result.provenance.fileFingerprints['assets/dhpk-icon.svg'],
      crypto.createHash('sha256').update(iconBytes).digest('hex'),
    );
    const record = result.provenance.bundleProvenance.sourceToDestination.find((item) => (
      item.source === iconPath && item.destination === 'assets/dhpk-icon.svg'
    ));
    assert.strictEqual(record.originalGitBlobDigest, gitBlobDigest(iconBytes));
  });
});

// Listing-metadata rejections: [test name, interface overrides, failure label, error patterns].
const LISTING_REJECTIONS = [
  ['rejects a listing icon that is missing from the compiled package', { composerIcon: './skills/package-owner/assets/missing.svg' }, 'a listing reference must resolve to a bundled file', [/composerIcon|missing|asset/i]],
  ['rejects listing icon paths that escape the compiled package', { logo: '../../outside.svg' }, 'listing asset paths must remain inside the package', [/logo|path|contained|traversal/i]],
  ['rejects screenshots supplied by the skills-only submission profile', { screenshots: ['./skills/package-owner/assets/preview.png'] }, 'skills-only listing metadata must not include screenshots', [/screenshot|unsupported|skills.only/i]],
  ['rejects a listing display name beyond the final-submission limit', { displayName: 'D'.repeat(31) }, undefined, [/displayName|display name/i]],
  ['rejects an OpenAI category outside the supported set', { category: 'Developer' }, undefined, [/OpenAI interface category must be one of/]],
  ['rejects multiline listing fields that must remain single-line', { shortDescription: 'First line\nsecond line' }, undefined, [/shortDescription must be a single line/]],
];
for (const [name, overrides, label, patterns] of LISTING_REJECTIONS) {
  test(name, () => {
    withFixture({ manifest: listingManifest(overrides) }, (fixture) => {
      const result = compileFail(fixture, undefined, label);
      for (const pattern of patterns) assert.match(errorText(result), pattern);
    });
  });
}

test('rejects malformed source commit and tree identities', () => {
  withFixture({}, (fixture) => {
    fixture.sourceIdentity = { version: SOURCE_VERSION, commit: 'ABC123', tree: 'not-a-tree' };
    const result = compileFail(fixture);
    assert.match(errorText(result), /sourceIdentity\.commit must be a lowercase Git object ID/);
    assert.match(errorText(result), /sourceIdentity\.tree must be a lowercase Git object ID/);
  });
});

test('preserves an optional source tree identity in provenance', () => {
  withFixture({}, (fixture) => {
    fixture.sourceIdentity.tree = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
    assert.strictEqual(compileOk(fixture).provenance.sourceIdentity.tree, fixture.sourceIdentity.tree);
  });
});

test('rejects a listing that omits a required long description', () => {
  withFixture({ manifest: listingManifest({ longDescription: '' }) }, (fixture) => {
    assert.match(errorText(compileFail(fixture)), /longDescription/);
  });
});

test('rejects a catalog selection that omits a selected inventory row', () => {
  withFixture({}, (fixture) => {
    fixture.selection = { ...fixture.selection, skills: fixture.selection.skills.filter((row) => row.id !== 'child-guide') };
    const result = compileFail(fixture);
    assert.match(errorText(result), /child-guide/);
    assert.match(errorText(result), /missing|selection/i);
  });
});

test('returns a structured failure when compiler input is missing', () => {
  const result = compileOpenaiSubmissionPackage();
  assert.strictEqual(result.ok, false);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
  assert.deepStrictEqual(result.files, []);
});

test('produces identical file bytes when only source modification times change', () => {
  withFixture({}, (fixture) => {
    const snapshot = (result) => result.files.map(({ path: filePath, bytes, mode }) => ({ path: filePath, bytes: Buffer.from(bytes), mode }));
    const first = compileOk(fixture);
    const source = path.join(fixture.root, 'skills', 'package-owner', 'SKILL.md');
    fs.utimesSync(source, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
    const second = compileOk(fixture);
    assert.deepStrictEqual(snapshot(second), snapshot(first));
  });
});

test('changes file provenance when selected source content changes', () => {
  withFixture({}, (fixture) => {
    const first = compileOk(fixture);
    fs.writeFileSync(path.join(fixture.root, 'skills', 'package-owner', 'SKILL.md'), sourceSkill('package-owner', 'Changed instructions.'));
    const second = compileOk(fixture);
    assert.notDeepStrictEqual(first.provenance.fileFingerprints, second.provenance.fileFingerprints);
  });
});

run('openai-submission-package');
