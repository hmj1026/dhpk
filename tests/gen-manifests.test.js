'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  normalizePortableFrontmatter,
  AGENT_PLUGIN_SCHEMA,
  MCP_SCHEMA,
  validateAgentPluginPackage,
  validatePortableManifest,
  validateMcpConfig,
  fingerprintDir,
} = require('../scripts/lib/agent-plugin-package');
const { extractMetadata } = require('../scripts/ci/_lib/frontmatter');
const { run: syncVersions } = require('../scripts/ci/gen-host-manifests');
const {
  syncedOutputs,
  LISTING_METADATA,
  declaredOutputs,
  readSourceVersion,
  renderOpenaiSubmissionManifest,
  undeclaredManifests,
} = require('../scripts/lib/host-manifests');
const { GENERATORS, runFixpoint } = require('../scripts/ci/gen-fixpoint');

// --- gen agent plugin package ---

// Focused contract tests for the Agent Plugin validator. These use disposable
// hand-written packages so invalid entries and escaping paths can be tested.

const PLUGIN_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rmAll = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));

// Runs fn(...dirs) over fresh temp dirs (one per prefix) and always removes them.
function withTmp(prefixes, fn) {
  const dirs = prefixes.map(tmpDir);
  try {
    return fn(...dirs);
  } finally {
    rmAll(...dirs);
  }
}

const has = (...parts) => fs.existsSync(path.join(...parts));
const sampleSkill = (root, name, description) => writeSkill(root, name, `name: ${name}\ndescription: ${description}`);
const writeFixturePlugin = (dir, extra = {}) =>
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'dhpk', version: '1.0.0', description: 'fixture', ...extra }));

function writeSkill(root, name, frontmatter, body = '# body\n') {
  const dir = path.join(root, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n\n${body}`);
}

test('portable normalization preserves nested handoff metadata semantics and is idempotent', () => {
  const source = [
    '---', 'name: doc-maintain', 'description: Maintain docs', 'metadata:',
    '  origin: existing scalar',
    '  Legacy.Key: preserved scalar',
    '  dhpk-invocation-class: implicit-eligible',
    '  dhpk-modes: [update, codemap, refactor]',
    '  dhpk-next:',
    '    PASS: none', '    FAIL: none', '    BLOCKED: none', '    NOT_RUN: none', '    UNAVAILABLE: none',
    '    update:PASS: git-smart-commit', '---', '# body',
  ].join('\n');
  const normalized = normalizePortableFrontmatter(source);
  assert.strictEqual(normalized.ok, true, normalized.errors.join('\n'));
  assert.strictEqual(normalized.frontmatter.metadata['Legacy.Key'], 'preserved scalar');
  assert.strictEqual(normalized.frontmatter.metadata.origin, 'existing scalar');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(normalized.frontmatter.metadata, 'PASS'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(normalized.frontmatter.metadata, 'update:PASS'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(normalized.frontmatter.metadata, 'update'), false);
  const canonicalMetadata = extractMetadata(source);
  assert.deepStrictEqual(canonicalMetadata.errors, []);
  assert.deepStrictEqual(normalized.frontmatter.metadata['dhpk-next'], canonicalMetadata.values['dhpk-next']);
  assert.deepStrictEqual(normalized.frontmatter.metadata['dhpk-modes'], canonicalMetadata.values['dhpk-modes']);
  assert.strictEqual(normalized.frontmatter.metadata['dhpk-invocation-class'], 'implicit-eligible');
  assert.strictEqual(normalized.frontmatter.metadata.origin, 'existing scalar');
  assert.strictEqual(normalized.frontmatter.metadata['Legacy.Key'], 'preserved scalar');
  const portableNext = normalized.output.match(/^\s*dhpk-next:\s*("(?:\\.|[^"])*")\s*$/m);
  const portableModes = normalized.output.match(/^\s*dhpk-modes:\s*("(?:\\.|[^"])*")\s*$/m);
  assert.ok(portableNext && portableModes, 'portable metadata values must be YAML string scalars');
  assert.deepStrictEqual(JSON.parse(JSON.parse(portableNext[1])), canonicalMetadata.values['dhpk-next']);
  assert.deepStrictEqual(JSON.parse(JSON.parse(portableModes[1])), canonicalMetadata.values['dhpk-modes']);
  assert.strictEqual(normalizePortableFrontmatter(normalized.output).output, normalized.output);
});

test('portable normalization refuses malformed known nested handoff fields', () => {
  for (const metadata of ['  dhpk-next: ""', '  dhpk-modes: "[update, codemap]"']) {
    const result = normalizePortableFrontmatter(`---\nname: doc-maintain\ndescription: Maintain docs\nmetadata:\n${metadata}\n---\n`);
    assert.strictEqual(result.ok, false, metadata);
    assert.ok(result.errors.length > 0);
  }
});

test('portable manifest is closed and uses the Agent Plugins 1.0.0 schema', () => {
  const valid = validatePortableManifest({
    $schema: AGENT_PLUGIN_SCHEMA,
    name: 'dhpk',
    version: '1.2.3',
    description: 'portable skills',
    license: 'MIT',
    keywords: ['skills'],
  });
  assert.deepStrictEqual(valid.errors, []);

  const invalid = validatePortableManifest({
    $schema: AGENT_PLUGIN_SCHEMA,
    name: 'dhpk',
    interface: 'codex',
    skills: './skills/',
  });
  assert.ok(invalid.errors.some((error) => /unknown.*interface|interface.*unknown/i.test(error)));
  assert.ok(invalid.errors.some((error) => /unknown.*skills|skills.*unknown/i.test(error)));
});

test('missing MCP remains valid and invalid sibling MCP entries are isolated', () => {
  withTmp(['dhpk-agent-mcp-out-'], (out) => {
    writeFixturePlugin(out);
    sampleSkill(out, 'dhpk-mcp-skill', 'MCP');
    fs.writeFileSync(path.join(out, 'provenance.json'), JSON.stringify({ fingerprintAlgorithm: 'tree-merkle-v1' }));
    assert.ok(!has(out, 'mcp.json'));
    const noMcp = validateAgentPluginPackage(out);
    assert.strictEqual(noMcp.ok, true, noMcp.errors.join('\n'));
    assert.deepStrictEqual(noMcp.mcp.valid, []);

    fs.mkdirSync(path.join(out, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(out, 'data'), { recursive: true });
    fs.writeFileSync(path.join(out, 'bin', 'server'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const config = {
      $schema: MCP_SCHEMA,
      mcpServers: {
        valid: { type: 'stdio', command: './bin/server', cwd: './data' },
        badTransport: { type: 'telnet', command: './bin/nope' },
        escaping: { type: 'stdio', command: '../outside' },
      },
    };
    const checked = validateMcpConfig(config, out);
    assert.deepStrictEqual(checked.valid.map((item) => item.name), ['valid']);
    assert.deepStrictEqual(checked.invalid.map((item) => item.name), ['badTransport', 'escaping']);
    assert.ok(checked.invalid[0].errors.some((error) => /MCP server 'badTransport'.*transport/i.test(error)));
    assert.ok(checked.invalid[1].errors.some((error) => /MCP server 'escaping'.*(outside|escape|relative)/i.test(error)));
  });
});

test('MCP paths fail closed for dot-segment placeholders and missing files', () => {
  withTmp(['dhpk-agent-mcp-security-out-'], (out) => {
    const invalid = validateMcpConfig({
      $schema: MCP_SCHEMA,
      mcpServers: {
        escape: { type: 'stdio', command: '${PLUGIN_ROOT}/../outside' },
        missing: { type: 'stdio', command: './bin/missing', cwd: './missing' },
      },
    }, out);
    assert.strictEqual(invalid.ok, false);
    assert.deepStrictEqual(invalid.valid, []);
    assert.deepStrictEqual(invalid.invalid.map((item) => item.name), ['escape', 'missing']);
    const separator = validateMcpConfig({ $schema: MCP_SCHEMA, mcpServers: { windows: { type: 'stdio', command: './bin\\server' } } }, out);
    assert.ok(separator.invalid[0].errors.some((error) => /must be a contained/.test(error)), separator.invalid[0].errors.join('\n'));
    assert.ok(invalid.invalid[0].errors.some((error) => /MCP server 'escape'.*(placeholder|contained|dot|escape)/i.test(error)));
    assert.ok(invalid.invalid[1].errors.some((error) => /MCP server 'missing'.*(exist|file)/i.test(error)));
  });
});

test('MCP executable configuration rejects credentials in args, env, and headers', () => {
  withTmp(['dhpk-agent-mcp-credentials-'], (out) => {
    const checked = validateMcpConfig({
      $schema: MCP_SCHEMA,
      mcpServers: {
        stdio: { type: 'stdio', command: 'server', args: ['--token=supersecretvalue'], env: { API_TOKEN: 'literal-secret-value' } },
        http: { type: 'streamable-http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer abcdefghijklmnop' } },
      },
    }, out);
    assert.strictEqual(checked.ok, false);
    assert.deepStrictEqual(checked.valid, []);
    assert.deepStrictEqual(checked.invalid.map((item) => item.name), ['http', 'stdio']);
    const errorsOf = (name) => checked.invalid.find((item) => item.name === name).errors;
    assert.ok(errorsOf('stdio').some((error) => /args\[0\].*credential/i.test(error)));
    assert.ok(errorsOf('stdio').some((error) => /env\.API_TOKEN.*credential|placeholder/i.test(error)));
    assert.ok(errorsOf('http').some((error) => /header 'Authorization'.*credentials/i.test(error)));
  });
});

test('fingerprint traversal rejects excessive directory depth before unbounded recursion', () => {
  withTmp(['dhpk-agent-fingerprint-depth-'], (root) => {
    let current = root;
    for (let depth = 0; depth < 4; depth += 1) {
      current = path.join(current, `level-${depth}`);
      fs.mkdirSync(current);
    }
    fs.writeFileSync(path.join(current, 'SKILL.md'), 'bounded\n');
    assert.throws(() => fingerprintDir(root, { maxDepth: 2 }), /maximum directory depth/i);
    assert.throws(() => fingerprintDir(root, { maxBytes: 1 }), /byte budget/i);
  });
});

test('Agent Plugin validator rejects symlinked package roots and ancestors before reading the package', () => {
  withTmp(['dhpk-agent-verify-root-', 'dhpk-agent-verify-parent-', 'dhpk-agent-verify-link-'], (realParent, parentHolder, linkHolder) => {
    const packageRoot = path.join(realParent, 'package');
    fs.mkdirSync(packageRoot);
    const linkParent = path.join(parentHolder, 'linked-parent');
    const linkedRoot = path.join(linkParent, 'package');
    const rootLink = path.join(linkHolder, 'root-link');
    fs.symlinkSync(realParent, linkParent, 'dir');
    fs.symlinkSync(packageRoot, rootLink, 'dir');
    for (const candidate of [linkedRoot, rootLink]) {
      const result = validateAgentPluginPackage(candidate);
      assert.strictEqual(result.ok, false);
      assert.match(result.errors.join('\n'), /symlinked Agent Plugin package root ancestor|physical Agent Plugin package root/i);
    }
  });
});

test('Agent Plugin validator turns a symlinked skill file into a structural failure', () => {
  withTmp(['dhpk-agent-verify-fingerprint-', 'dhpk-agent-verify-fingerprint-outside-'], (packageRoot, outside) => {
    fs.writeFileSync(path.join(packageRoot, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'fixture', version: '1.0.0' }));
    sampleSkill(packageRoot, 'fixture-skill', 'Fixture');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(packageRoot, 'skills', 'fixture-skill', 'secret.txt'));

    const result = validateAgentPluginPackage(packageRoot);
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /package contains symlinks/i);
  });
});

test('missing Agent Plugin package fails closed rather than becoming static PASS', () => {
  withTmp(['dhpk-agent-package-missing-'], (root) => {
    assert.strictEqual(validateAgentPluginPackage(root).ok, false);
  });
});

test('Agent Plugin validator fails closed for an unloadable skill entry', () => {
  withTmp(['dhpk-agent-package-invalid-skill-'], (root) => {
    fs.mkdirSync(path.join(root, 'skills', 'broken'), { recursive: true });
    writeFixturePlugin(root);
    const result = validateAgentPluginPackage(root);
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((error) => /broken|SKILL\.md|invalid/i.test(error)));
  });
});

// --- gen claude manifest ---

// Task 2.4: a manual .claude-plugin/plugin.json skills[] registration that
// bypasses the distribution inventory must fail `gen-claude-manifest.js --check`.
// Runs against a faithful temp copy so the real repo files are never mutated.

const ROOT = path.join(__dirname, '..');

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gen-claude-manifest-'));
  for (const rel of ['scripts', 'manifests', '.claude-plugin']) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(tmp, rel), { recursive: true });
  }
  return tmp;
}

function runCheck(repo) {
  const res = spawnSync(process.execPath, [path.join(repo, 'scripts', 'ci', 'gen-claude-manifest.js'), '--check'], { encoding: 'utf8' });
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

function withTempRepo(action) {
  const repo = makeTempRepo();
  try {
    action(repo);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

test('faithful temp copy passes --check as-is', () => {
  withTempRepo((repo) => {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 0, `baseline temp copy should pass --check, got:\n${out}`);
  });
});

test('an extra manually-added root not backed by the inventory fails --check', () => {
  withTempRepo((repo) => {
    const pluginPath = path.join(repo, '.claude-plugin', 'plugin.json');
    const plugin = JSON.parse(fs.readFileSync(pluginPath, 'utf8'));
    plugin.skills = plugin.skills || [];
    plugin.skills.push('./modules/totally-manual-addition/skills/');
    fs.writeFileSync(pluginPath, JSON.stringify(plugin, null, 2));

    const { status, out } = runCheck(repo);
    assert.notStrictEqual(status, 0, 'an inventory-unbacked root should fail --check');
    assert.match(
      out,
      /DRIFT \[gen-claude-manifest\]: plugin\.json skills\[\] registers '\.\/modules\/totally-manual-addition\/skills\/' with no inventory-eligible skill backing it/,
    );
  });
});

test('omitting the implicit ./skills/ default passes --check without changing the registered skill set', () => {
  withTempRepo((repo) => {
    const pluginPath = path.join(repo, '.claude-plugin', 'plugin.json');
    const plugin = JSON.parse(fs.readFileSync(pluginPath, 'utf8'));
    delete plugin.skills;
    fs.writeFileSync(pluginPath, JSON.stringify(plugin, null, 2));

    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 0, `Claude's implicit ./skills/ root should remain effective:\n${out}`);
    assert.doesNotMatch(out, /DRIFT \[gen-claude-manifest\]/);
  });
});

{
  // Named source-suite block consolidated from gen-claude-manifest-generate.test.js.

  const fs = require('node:fs');
  const path = require('node:path');
  const { test, assert } = require('./_lib/tinytest');
  const { generateClaudeSkillRoots, verifyClaudeProjection } = require('../scripts/lib/claude-projection-adapter');

  const ROOT = path.join(__dirname, '..');

  function inventoryWith(skills) {
    return { skills, modules: [] };
  }

  test('promoted-core root skill stays registered under ./skills/', () => {
    const inv = inventoryWith([
      { id: 'tdd', path: 'skills/tdd-workflow', lifecycle: 'promoted', surfaces: ['claude-core'] },
    ]);
    const gen = generateClaudeSkillRoots(inv);
    assert.deepStrictEqual(gen.roots, ['./skills/']);
    assert.deepStrictEqual(gen.registeredSkillIds, ['tdd']);
    assert.deepStrictEqual(gen.generatedSkillIds, ['tdd']);
  });

  test('optional module skill stays registered under its module root', () => {
    const inv = inventoryWith([
      { id: 'vue-2-notes', path: 'modules/vue-2/skills/vue-2-notes', lifecycle: 'optional', surfaces: ['claude-module'] },
    ]);
    const gen = generateClaudeSkillRoots(inv);
    assert.deepStrictEqual(gen.roots, ['./modules/vue-2/skills/']);
    assert.deepStrictEqual(gen.registeredSkillIds, ['vue-2-notes']);
    assert.deepStrictEqual(gen.generatedSkillIds, ['vue-2-notes']);
  });

  test('experimental skill still stays registered (host cannot hide at discovery time)', () => {
    const inv = inventoryWith([
      { id: 'new-thing', path: 'skills/new-thing', lifecycle: 'experimental', surfaces: ['claude-core'] },
    ]);
    const gen = generateClaudeSkillRoots(inv);
    assert.deepStrictEqual(gen.roots, ['./skills/']);
    assert.deepStrictEqual(gen.registeredSkillIds, ['new-thing']);
    assert.deepStrictEqual(gen.generatedSkillIds, ['new-thing']);
  });

  test('a deprecated skill is excluded from generatedSkillIds', () => {
    const inv = inventoryWith([
      { id: 'old-thing', path: 'skills/old-thing', lifecycle: 'deprecated', surfaces: ['claude-core'] },
      { id: 'tdd', path: 'skills/tdd-workflow', lifecycle: 'promoted', surfaces: ['claude-core'] },
    ]);
    const gen = generateClaudeSkillRoots(inv);
    assert.deepStrictEqual(gen.roots, ['./skills/']);
    assert.deepStrictEqual(gen.registeredSkillIds, ['tdd']);
    assert.deepStrictEqual(gen.generatedSkillIds, ['tdd']);
  });

  test('a module root drops out only when every one of its skills is deprecated', () => {
    const inv = inventoryWith([
      { id: 'vue-2-notes', path: 'modules/vue-2/skills/vue-2-notes', lifecycle: 'deprecated', surfaces: ['claude-module'] },
    ]);
    const gen = generateClaudeSkillRoots(inv);
    assert.deepStrictEqual(gen.roots, []);
    assert.deepStrictEqual(gen.registeredSkillIds, []);
    assert.deepStrictEqual(gen.generatedSkillIds, []);
  });

  test('implicit ./skills/ plus module roots preserve the inventory IDs when the root is not listed explicitly', () => {
    const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
    delete inventory.schema;
    const coreSkill = inventory.skills.find((skill) => skill.path.startsWith('skills/'));
    inventory.skills.push({
      ...coreSkill,
      id: 'fixture-module-skill',
      name: 'fixture-module-skill',
      path: 'modules/library-author/skills/fixture-module-skill',
      lifecycle: 'optional',
      surfaces: ['claude-module'],
    });

    const generated = generateClaudeSkillRoots(inventory);
    assert.deepStrictEqual(generated.roots, ['./skills/', './modules/library-author/skills/']);
    const explicitlyRegisteredRoots = generated.roots.filter((root) => root !== './skills/');
    const verified = verifyClaudeProjection({ inventory, pluginSkills: explicitlyRegisteredRoots });
    assert.strictEqual(verified.ok, true, verified.evidence && verified.evidence.diagnostics.join('; '));
    assert.deepStrictEqual(verified.generated.roots, generated.roots);
    assert.deepStrictEqual(verified.generated.registeredSkillIds, generated.registeredSkillIds);
    assert.deepStrictEqual(verified.generated.generatedSkillIds, generated.generatedSkillIds);
  });

  test('against the real checked-in inventory, generated roots equal the effective plugin root set', () => {
    const inv = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
    const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
    const gen = generateClaudeSkillRoots(inv);
    const effectivePluginRoots = [...(plugin.skills || [])];
    if (!effectivePluginRoots.includes('./skills/')) effectivePluginRoots.push('./skills/');
    assert.deepStrictEqual([...gen.roots].sort(), effectivePluginRoots.sort());
    const registered = inv.skills.filter((skill) => skill.lifecycle !== 'deprecated');
    assert.deepStrictEqual(gen.registeredSkillIds, registered.map((skill) => skill.id).sort());
    assert.deepStrictEqual(
      gen.generatedSkillIds,
      registered.filter((skill) => skill.invokable !== false).map((skill) => skill.id).sort(),
    );
  });
}

// --- gen host manifests ---

const LISTING = {
  name: 'dhpk',
  author: { name: 'someone' },
  homepage: 'https://example.test',
  license: 'MIT',
  packages: {
    'claude-core': { displayName: 'Core', description: 'core text', keywords: ['one'] },
    'claude-stacks': { displayName: 'Stacks', description: 'stacks text', keywords: ['two'] },
    'claude-marketplace': {
      description: 'market text',
      plugins: { dhpk: 'core entry', 'dhpk-stacks': 'stacks entry' },
    },
  },
};

function body(output, manifestVersion) {
  if (output.listing === 'claude-marketplace') {
    return { name: 'dhpk', description: 'old', plugins: [{ name: 'dhpk', source: './a', description: 'old' }, { name: 'dhpk-stacks', source: './b', description: 'old' }] };
  }
  return { name: 'dhpk', version: manifestVersion, description: 'old', keywords: ['old'], keep: true };
}

function mkRepo(version, manifestVersion) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-host-manifests-'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'dhpk', version }));
  fs.mkdirSync(path.join(root, path.dirname(LISTING_METADATA)), { recursive: true });
  fs.writeFileSync(path.join(root, LISTING_METADATA), JSON.stringify(LISTING));
  for (const output of syncedOutputs()) {
    const abs = path.join(root, output.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(body(output, manifestVersion)));
  }
  return root;
}

function readJson(root, rel) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
}

function quietly(fn) {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try { return fn(); } finally { console.log = log; console.error = error; }
}

function inSyncRepo() {
  const root = mkRepo('2.0.0', '1.0.0');
  quietly(() => syncVersions(root, { check: false }));
  return root;
}

test('--check fails when a version-sync manifest lags package.json', () => {
  const root = mkRepo('2.0.0', '1.0.0');
  try {
    assert.strictEqual(quietly(() => syncVersions(root, { check: true })), 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('write brings every version-sync manifest to package.json and keeps other fields', () => {
  const root = inSyncRepo();
  try {
    assert.strictEqual(quietly(() => syncVersions(root, { check: true })), 0);
    const claude = readJson(root, '.claude-plugin/plugin.json');
    assert.strictEqual(claude.version, '2.0.0');
    assert.strictEqual(claude.keep, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('write fills description and listing fields for core, stacks, and the marketplace entries from the listing metadata', () => {
  const root = inSyncRepo();
  try {
    const core = readJson(root, '.claude-plugin/plugin.json');
    assert.strictEqual(core.description, 'core text');
    assert.strictEqual(core.displayName, 'Core');
    assert.deepStrictEqual(core.keywords, ['one']);
    assert.strictEqual(core.homepage, 'https://example.test');
    assert.strictEqual(readJson(root, 'distribution/stacks-plugin/plugin.json').description, 'stacks text');
    const market = readJson(root, '.claude-plugin/marketplace.json');
    assert.strictEqual(market.description, 'market text');
    assert.deepStrictEqual(market.owner, { name: 'someone' });
    assert.deepStrictEqual(market.plugins.map((p) => p.description), ['core entry', 'stacks entry']);
    assert.strictEqual(market.plugins[0].source, './a');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('--check catches a hand-edited description in a Host manifest', () => {
  for (const rel of ['.claude-plugin/plugin.json', 'distribution/stacks-plugin/plugin.json']) {
    const root = inSyncRepo();
    try {
      const manifest = readJson(root, rel);
      fs.writeFileSync(path.join(root, rel), JSON.stringify({ ...manifest, description: 'routed commands' }));
      assert.strictEqual(quietly(() => syncVersions(root, { check: true })), 1, rel);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('--check catches a hand-edited marketplace plugin entry and top-level description', () => {
  const root = inSyncRepo();
  try {
    const market = readJson(root, '.claude-plugin/marketplace.json');
    const edited = { ...market, plugins: market.plugins.map((p, i) => (i === 1 ? { ...p, description: 'drifted' } : p)) };
    fs.writeFileSync(path.join(root, '.claude-plugin/marketplace.json'), JSON.stringify(edited));
    assert.strictEqual(quietly(() => syncVersions(root, { check: true })), 1);
    quietly(() => syncVersions(root, { check: false }));
    assert.strictEqual(quietly(() => syncVersions(root, { check: true })), 0);
    fs.writeFileSync(path.join(root, '.claude-plugin/marketplace.json'), JSON.stringify({ ...market, description: 'drifted' }));
    assert.strictEqual(quietly(() => syncVersions(root, { check: true })), 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a listing file without a package entry fails loudly instead of leaving stale text', () => {
  const root = inSyncRepo();
  try {
    fs.writeFileSync(path.join(root, LISTING_METADATA), JSON.stringify({ name: 'dhpk' }));
    assert.throws(() => quietly(() => syncVersions(root, { check: true })), /packages\.claude-core is missing/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// --- gen fixpoint ---

const N = GENERATORS.length;

function seqSnapshot(states) {
  let i = 0;
  return () => new Map(states[Math.min(i++, states.length - 1)]);
}

function harness(extra = {}) {
  const calls = [];
  const lines = [];
  return {
    calls,
    lines,
    opts: {
      runner: (name) => { calls.push(name); return { status: (extra.fail && extra.fail[name]) || 0 }; },
      log: (l) => lines.push(l),
      ...extra.opts,
    },
  };
}

test('runs generators in dependency order, digests before catalogs before companion', () => {
  const h = harness();
  runFixpoint({ ...h.opts, snapshot: seqSnapshot([[['a', '1']]]) });
  assert.deepStrictEqual(h.calls, GENERATORS.map((g) => g.name));
  const idx = (n) => h.calls.indexOf(n);
  assert.ok(idx('gen-distribution-inventory-skills') < idx('gen-skill-usage'));
  assert.ok(idx('gen-skill-directory-coverage') < idx('gen-claude-marketplace-package'));
  assert.ok(idx('gen-distribution-inventory') < idx('gen-skill-usage'));
  assert.ok(idx('sync-skill-resources') < idx('gen-distribution-inventory'));
  assert.ok(idx('gen-skill-usage') < idx('gen-claude-marketplace-package'));
  assert.ok(idx('gen-claude-marketplace-package') < idx('build'));
  assert.ok(GENERATORS.find((g) => g.name === 'gen-distribution-inventory').args.includes('--refresh-supporting-digests'));
  assert.ok(!GENERATORS.some((g) => g.args.includes('--write') && /distribution-inventory/.test(g.args[0])));
});

test('converges after one pass when nothing changes', () => {
  const h = harness();
  const r = runFixpoint({ ...h.opts, snapshot: seqSnapshot([[]]) });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.passes, 1);
  assert.ok(h.lines.includes('converged after 1 pass(es)'));
  assert.ok(h.lines.some((l) => l.includes('docs/platform-installation.md')));
});

test('converges after 3 passes when the first two change files', () => {
  const h = harness();
  const s0 = [];
  const s1 = [['x', '1']];
  const s2 = [['x', '2']];
  const next = seqSnapshot([s0, s1, s2, s2]);
  let calls = 0;
  const r = runFixpoint({ ...h.opts, snapshot: () => { calls++; return next(); } });
  assert.strictEqual(calls, 1 + r.passes);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.passes, 3);
  assert.strictEqual(h.calls.length, 3 * N);
  assert.ok(h.lines.includes('converged after 3 pass(es)'));
});

test('fails listing still-changing paths when it never converges', () => {
  const h = harness();
  let n = 0;
  const snapshot = () => new Map([['b.json', String(n++)], ['a.json', String(n)]]);
  const r = runFixpoint({ ...h.opts, snapshot, maxPasses: 5 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.passes, 5);
  assert.strictEqual(n, 1 + r.passes);
  assert.deepStrictEqual(r.changed, ['a.json', 'b.json']);
  assert.strictEqual(h.calls.length, 5 * N);
  assert.ok(h.lines.includes('  a.json') && h.lines.includes('  b.json'));
});

test('stops at the first failing generator with its name and exit code', () => {
  const h = harness({ fail: { 'gen-skill-usage': 7 } });
  const r = runFixpoint({ ...h.opts, snapshot: seqSnapshot([[]]) });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.failed, 'gen-skill-usage');
  assert.strictEqual(r.exitCode, 7);
  assert.strictEqual(h.calls[h.calls.length - 1], 'gen-skill-usage');
  assert.ok(h.calls.length < N);
});

test('dry-run prints the plan and runs nothing', () => {
  const h = harness();
  const r = runFixpoint({ ...h.opts, dryRun: true, snapshot: () => { throw new Error('no snapshot'); } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(h.calls.length, 0);
  assert.ok(GENERATORS.every((g) => h.lines.some((l) => l.includes(g.name))));
});

// --- host manifests ---

// Single version source: package.json plus one listing-metadata file feed every
// Host manifest, and the declared outputs are the only manifests that exist.

test('the OpenAI submission manifest takes its version from package.json, not from a file copy', () => {
  const manifest = renderOpenaiSubmissionManifest(ROOT);
  assert.strictEqual(manifest.version, readSourceVersion(ROOT));
  assert.strictEqual(manifest.name, 'dhpk');
});

test('an explicit version overrides only the version field of the rendered manifest', () => {
  const base = renderOpenaiSubmissionManifest(ROOT);
  const pinned = renderOpenaiSubmissionManifest(ROOT, '9.9.9');
  assert.strictEqual(pinned.version, '9.9.9');
  assert.deepStrictEqual({ ...pinned, version: base.version }, base);
});

test('the OpenAI listing interface exists in one source file only', () => {
  const listing = JSON.parse(fs.readFileSync(path.join(ROOT, LISTING_METADATA), 'utf8'));
  assert.ok(listing.extensions['com.openai'].interface);
  assert.strictEqual(listing.version, undefined);
  assert.strictEqual(fs.existsSync(path.join(ROOT, 'manifests/openai-submission.json')), false);
});

test('the OpenAI submission manifest carries no Claude package listing entries', () => {
  assert.strictEqual(renderOpenaiSubmissionManifest(ROOT).packages, undefined);
});

test('Claude listing text names no removed commands and places stack skills in dhpk-stacks', () => {
  const { packages } = JSON.parse(fs.readFileSync(path.join(ROOT, LISTING_METADATA), 'utf8'));
  const texts = [
    packages['claude-core'].description,
    packages['claude-stacks'].description,
    ...Object.values(packages['claude-marketplace'].plugins),
  ];
  for (const text of texts) assert.ok(!/routed command/i.test(text), text);
  assert.match(packages['claude-core'].description, /stack skills ship separately in dhpk-stacks/);
  assert.match(packages['claude-stacks'].description, /stack skills/);
});

test('every manifest file in the repository is declared by a generator', () => {
  assert.deepStrictEqual(undeclaredManifests(ROOT), []);
});

test('declared outputs name each generator and are unique', () => {
  const paths = declaredOutputs().map((o) => o.path);
  assert.strictEqual(new Set(paths).size, paths.length);
  assert.ok(declaredOutputs().every((o) => typeof o.generator === 'string' && o.generator.length > 0));
});

run('gen-manifests');
