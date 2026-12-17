'use strict';

// Focused contract tests for the portable Agent Plugins projection. These use
// disposable canonical roots so invalid siblings and escaping paths can be
// tested without touching the tracked publication artifact.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { builtPackage } = require('./_lib/on-demand-packages-fixture');
const {
  normalizePortableFrontmatter,
  AGENT_PLUGIN_SCHEMA,
  MCP_SCHEMA,
  parseFrontmatter,
  materializeAgentPluginPackage,
  validateAgentPluginPackage,
  verifyAgentPluginPackage,
  validatePortableManifest,
  validateMcpConfig,
  fingerprintDir,
} = require('../scripts/lib/agent-plugin-package');
const { NATIVE_AGENT_SUPPORT_FILES } = require('../scripts/lib/native-agent-support');

const ROOT = path.join(__dirname, '..');
const { extractMetadata } = require('../scripts/ci/_lib/frontmatter');
const MANIFEST = path.join(ROOT, 'manifests', 'distribution-inventory.json');
const VALIDATOR = path.join(ROOT, 'scripts', 'ci', 'validate-agent-plugin-package.js');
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

const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
const readText = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const has = (...parts) => fs.existsSync(path.join(...parts));
const entry = (id, name, lifecycle, surfaces = ['agent-plugin']) => ({ id, name, path: `skills/${name}`, lifecycle, surfaces });
const sampleSkill = (root, name, description) => writeSkill(root, name, `name: ${name}\ndescription: ${description}`);
const validator = (...args) => spawnSync(process.execPath, [VALIDATOR, ...args], { encoding: 'utf8' });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
const generatedSkillNames = (out) => fs.readdirSync(path.join(out, 'skills')).filter((name) => has(out, 'skills', name, 'SKILL.md')).sort();
const catalogInputs = () => {
  const sourceManifest = readJson(ROOT, '.claude-plugin', 'plugin.json');
  return { inventory: readJson(MANIFEST), name: sourceManifest.name, version: sourceManifest.version, manifestMetadata: sourceManifest };
};
const priorSourceCommit = () => readJson(builtPackage('agent-plugin'), 'provenance.json').sourceCommit;
const writeFixturePlugin = (dir, extra = {}) =>
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'dhpk', version: '1.0.0', description: 'fixture', ...extra }));

function writeSkill(root, name, frontmatter, body = '# body\n', resources = {}) {
  const dir = path.join(root, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n\n${body}`);
  for (const [rel, content] of Object.entries(resources)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

function writeNativeAgentSupport(root, { scriptRoot = root } = {}) {
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'codex-worker.md'), '# worker support consumer\n');
  for (const relative of NATIVE_AGENT_SUPPORT_FILES) {
    const sourceRoot = relative.startsWith('scripts/') ? scriptRoot : root;
    const file = path.join(sourceRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, relative.endsWith('.json') ? '{}\n' : `fixture support: ${relative}\n`);
  }
}

const inventoryFor = (...entries) => ({ skills: entries });
const nativeAgentSupportInventory = () => inventoryFor(entry('native-support', 'dhpk-native-support', 'promoted'));
const flowGuideInventory = () => inventoryFor(entry('flow-guide', 'dhpk-flow-guide', 'promoted'));

function packageFiles(root) {
  const files = {};
  const walk = (directory, relative = '') => {
    for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.name === '__pycache__' || item.name.endsWith('.pyc')) continue;
      const absolute = path.join(directory, item.name);
      const child = path.posix.join(relative, item.name);
      if (item.isDirectory()) walk(absolute, child);
      else if (item.isFile()) files[child] = fs.readFileSync(absolute);
      else throw new Error(`unexpected package entry: ${child}`);
    }
  };
  walk(root);
  return files;
}

function assertPackageFilesEquivalent(actualFiles, expectedFiles) {
  assert.deepStrictEqual(Object.keys(actualFiles).sort(), Object.keys(expectedFiles).sort());
  for (const [key, content] of Object.entries(actualFiles)) {
    assert.ok(content.equals(expectedFiles[key]), `Content mismatch for package entry: ${key}`);
  }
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



test('materialization projects only selected skills and removes client policy from frontmatter', () => {
  withTmp(['dhpk-agent-source-', 'dhpk-agent-out-'], (root, out) => {
    writeSkill(root, 'dhpk-valid-skill', [
      'name: dhpk-valid-skill',
      "description: 'A valid portable skill'",
      "allowed-tools: 'Read Grep'",
      'disable-model-invocation: true',
      'context: fork',
      "argument-hint: '[input]'",
      'metadata:',
      '  dhpk-invocation-class: implicit-eligible',
    ].join('\n'), 'Use the skill.\n', {
      'references/guide.md': 'reference\n',
      'agents/openai.yaml': 'client-only\n',
    });
    writeSkill(root, 'dhpk-invalid-skill', 'name: Not-Portable\ndescription: broken');

    const inventory = inventoryFor(
      entry('valid', 'dhpk-valid-skill', 'promoted'),
      entry('invalid', 'dhpk-invalid-skill', 'promoted'),
      entry('not-selected', 'dhpk-not-selected', 'promoted', ['claude-core']),
    );
    const result = materializeAgentPluginPackage({ inventory, root, outDir: out, version: '1.2.3', sourceCommit: 'abc123' });

    assert.deepStrictEqual(result.skillIds, ['valid']);
    assert.ok(has(out, 'skills', 'dhpk-valid-skill', 'SKILL.md'));
    assert.ok(!has(out, 'skills', 'dhpk-invalid-skill'));
    assert.ok(!has(out, 'skills', 'dhpk-not-selected'));
    assert.ok(!has(out, 'skills', 'dhpk-valid-skill', 'agents'));
    const portable = readText(out, 'skills', 'dhpk-valid-skill', 'SKILL.md');
    for (const key of ['disable-model-invocation', 'context', 'argument-hint']) assert.ok(!new RegExp(`^${key}:`, 'm').test(portable));
    for (const pattern of [/^name:\s*dhpk-valid-skill/m, /^description:/m, /^metadata:/m]) assert.match(portable, pattern);

    const validation = validateAgentPluginPackage(out);
    assert.ok(validation.skills.valid.some((skill) => skill.name === 'dhpk-valid-skill'));
    assert.deepStrictEqual(validation.skills.invalid, []);
  });
});

test('matrix-selected IDs are accepted while an unselected inventory skill remains absent', () => {
  withTmp(['dhpk-agent-matrix-source-', 'dhpk-agent-matrix-out-'], (root, out) => {
    sampleSkill(root, 'dhpk-one', 'One');
    sampleSkill(root, 'dhpk-two', 'Two');
    const inventory = {
      skills: [entry('one', 'dhpk-one', 'promoted', ['claude-core']), entry('two', 'dhpk-two', 'promoted', ['claude-core'])],
      platform_matrix: [{ source_id: 'two', surface: 'agent-plugin', component: 'skill', status: 'supported' }],
    };
    const result = materializeAgentPluginPackage({ inventory, root, outDir: out });
    assert.deepStrictEqual(result.skillIds, ['two']);
    assert.ok(has(out, 'skills', 'dhpk-two', 'SKILL.md'));
    assert.match(readText(out, 'skills', 'dhpk-two', 'SKILL.md'), /^name: dhpk-two$/m);
    assert.ok(!has(out, 'skills', 'dhpk-one'), 'inventory skills outside the selected matrix must not be emitted');
  });
});

test('minimal selection carries declared transport runtime support without widening its selection identity', () => {
  withTmp(['dhpk-agent-runtime-support-source-', 'dhpk-agent-runtime-support-out-'], (root, out) => {
    sampleSkill(root, 'dhpk-core', 'Core');
    sampleSkill(root, 'dhpk-agy-fast-worker', 'AGY wrapper');
    sampleSkill(root, 'dhpk-cli-transport', 'Transport runtime');
    sampleSkill(root, 'dhpk-codex-bridge', 'Codex wrapper');
    const inventory = {
      skills: [
        entry('core', 'dhpk-core', 'promoted'),
        entry('agy-fast-worker', 'dhpk-agy-fast-worker', 'promoted'),
        entry('cli-transport', 'dhpk-cli-transport', 'optional'),
        entry('codex-bridge', 'dhpk-codex-bridge', 'promoted'),
      ],
      surface_membership: { 'agent-plugin': ['core', 'agy-fast-worker', 'cli-transport', 'codex-bridge'] },
      projection_contract: {
        surfaces: {
          'agent-plugin': { selection_policy: { source: 'surface_membership', precedence: ['surface_membership'] } },
        },
      },
      internal_runtime_skills: {
        'agent-plugin': ['agy-fast-worker', 'cli-transport', 'codex-bridge'],
      },
    };
    const result = materializeAgentPluginPackage({
      inventory,
      root,
      outDir: out,
      profileSelection: { profileId: 'minimal', selectedStableIds: ['core'], selectionFingerprint: 'fixture-selection' },
    });
    assert.deepStrictEqual(result.skillIds, ['agy-fast-worker', 'cli-transport', 'codex-bridge', 'core']);
    assert.deepStrictEqual(result.provenance.selectedStableIds, ['core']);
    assert.ok(has(out, 'skills', 'dhpk-cli-transport', 'SKILL.md'));
  });
});

test('missing MCP remains valid and invalid sibling MCP entries are isolated', () => {
  withTmp(['dhpk-agent-mcp-source-', 'dhpk-agent-mcp-out-'], (root, out) => {
    sampleSkill(root, 'dhpk-mcp-skill', 'MCP');
    const noMcp = materializeAgentPluginPackage({ inventory: inventoryFor(entry('skill', 'dhpk-mcp-skill', 'promoted')), root, outDir: out });
    assert.ok(!has(out, 'mcp.json'));
    assert.ok(validateAgentPluginPackage(out).ok);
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

test('escaping selected source paths and symlinked package roots are rejected', () => {
  withTmp(['dhpk-agent-escape-source-', 'dhpk-agent-escape-out-'], (root, out) => {
    const linked = `${out}-link`;
    const escaping = { ...entry('escape', 'dhpk-escape', 'promoted'), path: '../outside' };
    assert.throws(() => materializeAgentPluginPackage({ inventory: inventoryFor(escaping), root, outDir: out }), /safe relative|escape|outside/i);
    fs.symlinkSync(out, linked, 'dir');
    try {
      assert.throws(() => materializeAgentPluginPackage({ inventory: { skills: [] }, root, outDir: linked }), /symlink/i);
    } finally {
      rmAll(linked);
    }
  });
});

test('MCP paths fail closed for dot-segment placeholders, missing files, and source symlinks', () => {
  withTmp(['dhpk-agent-mcp-security-source-', 'dhpk-agent-mcp-security-out-', 'dhpk-agent-mcp-security-outside-'], (root, out, outside) => {
    sampleSkill(root, 'dhpk-secure', 'Secure');
    fs.writeFileSync(path.join(outside, 'mcp.json'), JSON.stringify({ $schema: MCP_SCHEMA, mcpServers: {} }));
    fs.symlinkSync(path.join(outside, 'mcp.json'), path.join(root, 'mcp.json'));
    assert.throws(
      () => materializeAgentPluginPackage({ inventory: inventoryFor(entry('secure', 'dhpk-secure')), root, outDir: out, mcpConfig: 'mcp.json' }),
      /regular non-symlink|symlink/i,
    );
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

test('Agent Plugin materialization rejects output/source overlap before deleting anything', () => {
  withTmp(['dhpk-agent-overlap-source-'], (root) => {
    sampleSkill(root, 'dhpk-overlap', 'Overlap');
    assert.throws(
      () => materializeAgentPluginPackage({ inventory: inventoryFor(entry('overlap', 'dhpk-overlap')), root, outDir: root }),
      /canonical root|overlap/i,
    );
    assert.ok(has(root, 'skills', 'dhpk-overlap', 'SKILL.md'));
  });
});

test('Agent Plugin native support copies only from within the canonical root', () => {
  withTmp(['dhpk-agent-native-support-source-', 'dhpk-agent-native-support-out-'], (root, out) => {
    sampleSkill(root, 'dhpk-native-support', 'Native support fixture');
    writeNativeAgentSupport(root);
    materializeAgentPluginPackage({ inventory: nativeAgentSupportInventory(), root, outDir: out, version: '1.0.0' });
    const sample = 'scripts/cli-dispatch/adapters/run-codex.sh';
    assert.strictEqual(readText(out, sample), `fixture support: ${sample}\n`);
    const validation = validateAgentPluginPackage(out);
    assert.strictEqual(validation.ok, true, validation.errors.join('\n'));
  });
});

test('Agent Plugin native support rejects a symlinked parent outside the canonical root', () => {
  withTmp(['dhpk-agent-native-support-escape-source-', 'dhpk-agent-native-support-escape-outside-', 'dhpk-agent-native-support-escape-package-'], (root, outside, out) => {
    sampleSkill(root, 'dhpk-native-support', 'Native support fixture');
    writeNativeAgentSupport(root, { scriptRoot: outside });
    fs.symlinkSync(path.join(outside, 'scripts'), path.join(root, 'scripts'), 'dir');

    assert.throws(
      () => materializeAgentPluginPackage({ inventory: nativeAgentSupportInventory(), root, outDir: out, version: '1.0.0' }),
      /source symlink escapes canonical root|symlink|escapes canonical root|outside canonical/i,
    );
    assert.strictEqual(has(out, 'scripts/cli-dispatch/adapters/run-codex.sh'), false, 'outside-root support must not be materialized');
  });
});

test('repeated generation has stable files, fingerprints, and provenance', () => {
  withTmp(['dhpk-agent-deterministic-source-', 'dhpk-agent-deterministic-a-', 'dhpk-agent-deterministic-b-'], (root, outA, outB) => {
    sampleSkill(root, 'dhpk-stable', 'Stable');
    const inventory = inventoryFor(entry('stable', 'dhpk-stable', 'promoted'));
    const generate = (outDir) => materializeAgentPluginPackage({ inventory, root, outDir, version: '1.0.0', sourceCommit: 'same' });
    const a = generate(outA);
    const b = generate(outB);
    assert.deepStrictEqual(a.fingerprints, b.fingerprints);
    assert.deepStrictEqual(a.provenance, b.provenance);
    assert.strictEqual(fingerprintDir(outA), fingerprintDir(outB));
    assert.deepStrictEqual(validateAgentPluginPackage(outA).errors, validateAgentPluginPackage(outB).errors);
  });
});

test('untracked non-source CONTEXT.md does not change generated package bytes', () => {
  withTmp(['dhpk-agent-context-absent-', 'dhpk-agent-context-present-', 'dhpk-agent-context-absent-out-', 'dhpk-agent-context-present-out-'], (absentRoot, presentRoot, absentOut, presentOut) => {
    for (const sourceRoot of [absentRoot, presentRoot]) {
      writeSkill(sourceRoot, 'dhpk-flow-guide', 'name: dhpk-flow-guide\ndescription: Flow guide', '# Flow guide\n', {
        'references/review-gate-mechanics.md': '[Application Session](../../../CONTEXT.md#application-session)\n',
      });
    }
    fs.writeFileSync(path.join(presentRoot, 'CONTEXT.md'), 'ignored local context\n');

    const inventory = flowGuideInventory();
    const generate = (root, outDir) => materializeAgentPluginPackage({ inventory, root, outDir, version: '1.0.0', sourceCommit: 'same-source' });
    const absent = generate(absentRoot, absentOut);
    const present = generate(presentRoot, presentOut);

    assert.deepStrictEqual(present.fingerprints, absent.fingerprints);
    assert.deepStrictEqual(present.provenance, absent.provenance);
    assert.strictEqual(fingerprintDir(presentOut), fingerprintDir(absentOut));
    assertPackageFilesEquivalent(packageFiles(presentOut), packageFiles(absentOut));
  });
});

test('provenance-bound links ignore untracked files while preserving tracked targets', () => {
  withTmp(['dhpk-agent-provenance-source-', 'dhpk-agent-provenance-out-'], (root, out) => {
    writeSkill(root, 'dhpk-flow-guide', 'name: dhpk-flow-guide\ndescription: Flow guide', '# Flow guide\n', {
      'references/review-gate-mechanics.md': [
        '[Application Session](../../../CONTEXT.md#application-session)',
        '[Published guide](../../../docs/guide.md#guide)',
        '',
      ].join('\n'),
    });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'guide.md'), '# Published guide\n');

    git(root, 'init', '--quiet');
    git(root, 'config', 'user.email', 'fixture@example.test');
    git(root, 'config', 'user.name', 'dhpk fixture');
    git(root, 'add', '--', 'docs/guide.md', 'skills/dhpk-flow-guide/SKILL.md', 'skills/dhpk-flow-guide/references/review-gate-mechanics.md');
    git(root, 'commit', '--quiet', '-m', 'fixture');
    const sourceCommit = git(root, 'rev-parse', 'HEAD').toString().trim();

    fs.writeFileSync(path.join(root, 'CONTEXT.md'), 'ignored local context\n');
    assert.strictEqual(git(root, 'status', '--short', '--', 'CONTEXT.md').toString().trim(), '?? CONTEXT.md');

    materializeAgentPluginPackage({ inventory: flowGuideInventory(), root, outDir: out, version: '1.0.0', sourceCommit });

    const reference = readText(out, 'skills', 'dhpk-flow-guide', 'references', 'review-gate-mechanics.md');
    assert.match(reference, /^\[Application Session\]$/m);
    assert.doesNotMatch(reference, /CONTEXT\.md/);
    assert.match(reference, /^\[Published guide\]\(https:\/\/github\.com\/hmj1026\/dhpk\/blob\/main\/docs\/guide\.md#guide\)$/m);
  });
});

test('unresolvable provenance commit fails closed instead of using physical source fallback', () => {
  withTmp(['dhpk-agent-unresolvable-commit-source-', 'dhpk-agent-unresolvable-commit-out-'], (root, out) => {
    writeSkill(root, 'dhpk-flow-guide', 'name: dhpk-flow-guide\ndescription: Flow guide', '# Flow guide\n', {
      'references/review-gate-mechanics.md': '[Local context](../../../CONTEXT.md)\n',
    });
    fs.writeFileSync(path.join(root, 'CONTEXT.md'), 'physical fallback must not be used\n');
    assert.throws(
      () => materializeAgentPluginPackage({ inventory: flowGuideInventory(), root, outDir: out, version: '1.0.0', sourceCommit: '0'.repeat(40) }),
      /provenance|source commit|published|git|resolve/i,
    );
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

test('projection rejects an oversized source file before readFileSync allocates it', () => {
  withTmp(['dhpk-agent-projection-budget-', 'dhpk-agent-projection-budget-out-'], (root, out) => {
    sampleSkill(root, 'dhpk-budget-skill', 'Budget fixture');
    fs.writeFileSync(path.join(root, 'skills', 'dhpk-budget-skill', 'large.txt'), '0123456789');
    assert.throws(
      () => materializeAgentPluginPackage({
        inventory: inventoryFor(entry('budget', 'dhpk-budget-skill')),
        root,
        outDir: out,
        projectionLimits: { maxBytes: 1 },
      }),
      /projected byte budget/i,
    );
  });
});

test('in-root symlink cycle throws fast without memory explosion', () => {
  withTmp(['dhpk-agent-cycle-source-', 'dhpk-agent-cycle-out-'], (root, out) => {
    sampleSkill(root, 'dhpk-cycle-skill', 'Cycle');
    const skillDir = path.join(root, 'skills', 'dhpk-cycle-skill');
    // Create a circular symlink inside the skill directory
    fs.symlinkSync(skillDir, path.join(skillDir, 'loop'), 'dir');

    assert.throws(
      () => materializeAgentPluginPackage({ inventory: inventoryFor(entry('cycle', 'dhpk-cycle-skill', 'promoted')), root, outDir: out }),
      /symlink cycle detected/i,
    );
  });
});

test('Agent Plugin verifier rejects symlinked package roots and ancestors before reading the package', () => {
  withTmp(['dhpk-agent-verify-root-', 'dhpk-agent-verify-parent-', 'dhpk-agent-verify-link-'], (realParent, parentHolder, linkHolder) => {
    const packageRoot = path.join(realParent, 'package');
    fs.mkdirSync(packageRoot);
    const linkParent = path.join(parentHolder, 'linked-parent');
    const linkedRoot = path.join(linkParent, 'package');
    const rootLink = path.join(linkHolder, 'root-link');
    fs.symlinkSync(realParent, linkParent, 'dir');
    fs.symlinkSync(packageRoot, rootLink, 'dir');
    for (const candidate of [linkedRoot, rootLink]) {
      const result = verifyAgentPluginPackage(candidate);
      assert.strictEqual(result.ok, false);
      assert.match(result.errors.join('\n'), /symlinked Agent Plugin package root ancestor|physical Agent Plugin package root/i);
    }
  });
});

test('Agent Plugin verifier turns a child fingerprint failure into a structural failure', () => {
  withTmp(['dhpk-agent-verify-fingerprint-', 'dhpk-agent-verify-fingerprint-outside-'], (packageRoot, outside) => {
    fs.writeFileSync(path.join(packageRoot, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'fixture', version: '1.0.0' }));
    sampleSkill(packageRoot, 'fixture-skill', 'Fixture');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(packageRoot, 'skills', 'fixture-skill', 'secret.txt'));

    const result = verifyAgentPluginPackage(packageRoot);
    assert.strictEqual(result.ok, false);
    assert.match(result.errors.join('\n'), /fingerprint failed|symlink/i);
  });
});

test('default Agent Plugin generation publishes the canonical owner catalog', () => {
  withTmp(['dhpk-agent-equivalence-out-'], (out) => {
    const catalog = catalogInputs();
    const { inventory } = catalog;
    materializeAgentPluginPackage({ ...catalog, root: ROOT, outDir: out, sourceCommit: priorSourceCommit() });
    const validation = validateAgentPluginPackage(out);
    assert.strictEqual(validation.ok, true, validation.errors.join('\n'));
    const guideLib = path.join(out, 'skills', 'flow-guide', 'scripts', '_lib');
    const packagedMap = require(path.join(guideLib, 'skill-next-map.js'));
    const metadata = Object.fromEntries(['doc-maintain', 'git-smart-commit'].map((name) => {
      const portable = parseFrontmatter(readText(out, 'skills', name, 'SKILL.md'));
      const values = { ...portable.metadata };
      for (const key of ['dhpk-next', 'dhpk-modes']) {
        if (typeof values[key] === 'string') values[key] = JSON.parse(values[key]);
      }
      return [name, { values }];
    }));
    const target = packagedMap.resolveNext(metadata, { name: 'doc-maintain', mode: 'update', state: 'PASS' });
    assert.deepStrictEqual({
      modes: metadata['doc-maintain'].values['dhpk-modes'],
      next: metadata['doc-maintain'].values['dhpk-next']['update:PASS'],
      target: target.name,
      action: packagedMap.formatNextAction(target, { host: 'codex' }),
    }, {
      modes: ['update', 'codemap', 'refactor'], next: 'git-smart-commit',
      target: 'git-smart-commit', action: '$git-smart-commit',
    });

    const selection = readJson(ROOT, 'manifests', 'marketplace-selection.json');
    const inventoryById = new Map(inventory.skills.map((item) => [item.id, item]));
    const commonIds = selection.skills.filter((item) => item.selection === 'common' && item.kind === 'entry')
      .map((item) => item.id).sort();
    const hostOnlyIds = selection.skills.filter((item) => item.selection === 'host-only'
      && inventoryById.get(item.id).surfaces.includes('agent-plugin')).map((item) => item.id).sort();
    const expectedIds = [...commonIds, ...hostOnlyIds].sort();
    const provenance = readJson(out, 'provenance.json');
    const actualNames = generatedSkillNames(out);
    assert.strictEqual(commonIds.length, 17);
    for (const id of ['agy-fast-worker', 'cli-dispatch-context', 'cli-transport', 'codex-bridge']) {
      assert.ok(!expectedIds.includes(id), `${id} remains retired`);
    }
    for (const relative of [
      'scripts/cli-dispatch/adapters/run-codex.sh',
      'scripts/cli-dispatch/adapters/run-agy.sh',
      'scripts/cli-dispatch/dispatch-runtime/launch-cli-dispatch.js',
      'scripts/cli-dispatch/transport/prepare-cli-request.py',
      'scripts/fast-worker-selector.js',
      'scripts/lib/dispatch-config.js',
      'scripts/lib/dispatch-contract.js',
      'scripts/lib/dispatch-engine.js',
      'scripts/lib/dispatch-capability-evidence.js',
      'manifests/host-profiles.json',
      'manifests/provider-model-catalog.json',
    ]) assert.ok(has(out, relative), `Agent Plugin includes ${relative}`);
    assert.deepStrictEqual(fs.readdirSync(path.join(out, 'skills', 'flow-drive', 'scripts')), ['plan-tickets.js']);
    assert.deepStrictEqual(actualNames, expectedIds.map((id) => inventoryById.get(id).name).sort());
    assert.deepStrictEqual(provenance.marketplacePublication.publicEntryIds, commonIds);
    assert.deepStrictEqual(provenance.marketplacePublication.hostOnlyIds, hostOnlyIds);
    assert.deepStrictEqual(provenance.selectedSkillIds, expectedIds);
  });
});

test('Agent Plugin without a marketplace manifest preserves inventory-surface membership', () => {
  withTmp(['dhpk-agent-legacy-source-', 'dhpk-agent-legacy-out-'], (legacyRoot, out) => {
    const catalog = catalogInputs();
    const { inventory } = catalog;
    fs.mkdirSync(path.join(legacyRoot, 'manifests'), { recursive: true });
    fs.copyFileSync(MANIFEST, path.join(legacyRoot, 'manifests', 'distribution-inventory.json'));
    fs.cpSync(path.join(ROOT, 'skills'), path.join(legacyRoot, 'skills'), { recursive: true });
    materializeAgentPluginPackage({ ...catalog, root: legacyRoot, outDir: out, sourceCommit: 'unknown' });
    const inventoryById = new Map(inventory.skills.map((item) => [item.id, item]));
    const membership = inventory.surface_membership && inventory.surface_membership['agent-plugin'];
    const surfaceIds = Array.isArray(membership)
      ? membership
      : inventory.skills.filter((item) => item.surfaces && item.surfaces.includes('agent-plugin')).map((item) => item.id);
    const expectedIds = [...new Set([...surfaceIds, ...inventory.internal_runtime_skills['agent-plugin']])]
      .filter((id) => inventoryById.get(id) && inventoryById.get(id).lifecycle !== 'deprecated');
    const expectedNames = expectedIds.map((id) => inventoryById.get(id).name || id).sort();
    assert.deepStrictEqual(fs.readdirSync(path.join(out, 'skills')).sort(), expectedNames);
  });
});

test('explicit Agent Plugin profile selection stays separate from the default catalog', () => {
  withTmp(['dhpk-agent-profile-out-'], (out) => {
    const catalog = catalogInputs();
    const { inventory } = catalog;
    const requiredCoreIds = inventory.profile_policy.required_core_ids.slice().sort();
    const { resolveCapabilitySelection } = require('../scripts/lib/capability-bundle-selection');
    const resolved = resolveCapabilitySelection({
      inventory,
      profileId: 'minimal',
      profiles: { profiles: { minimal: { skillIds: requiredCoreIds, modules: [] } } },
    });
    assert.ok(resolved.ok, resolved.error && resolved.error.message);
    materializeAgentPluginPackage({ ...catalog, root: ROOT, outDir: out, sourceCommit: priorSourceCommit(), profileSelection: resolved.value });
    const provenance = readJson(out, 'provenance.json');
    const inventoryById = new Map(inventory.skills.map((item) => [item.id, item]));
    const expectedRootIds = [...requiredCoreIds, ...inventory.internal_runtime_skills['agent-plugin']];
    assert.deepStrictEqual(generatedSkillNames(out), expectedRootIds.map((id) => inventoryById.get(id).name).sort());
    assert.strictEqual(Object.prototype.hasOwnProperty.call(provenance, 'marketplacePublication'), false);
    assert.strictEqual(provenance.profileId, 'minimal');
  });
});

test('tracked Agent Plugin package has independent structural and provenance gates', () => {
  const packageRoot = path.join(builtPackage('agent-plugin'));
  const result = validateAgentPluginPackage(packageRoot);
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
  const cli = validator(packageRoot);
  assert.strictEqual(cli.status, 0, cli.stdout + cli.stderr);
  const report = JSON.parse(cli.stdout);
  assert.strictEqual(report.surface, 'agent-plugin');
  assert.strictEqual(report.structural, 'PASS', cli.stdout + cli.stderr);
  assert.strictEqual(report.provenance, 'PASS', cli.stdout + cli.stderr);
});

test('missing Agent Plugin package fails closed rather than becoming static PASS', () => {
  withTmp(['dhpk-agent-package-missing-'], (root) => {
    const result = validator(root);
    assert.strictEqual(result.status, 1);
    assert.strictEqual(JSON.parse(result.stdout).structural, 'FAIL');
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

test('Agent Plugin generator keeps its established usage and exit contract', () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'ci', 'gen-agent-plugin-package.js')], { encoding: 'utf8' });
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /^usage: node scripts\/ci\/gen-agent-plugin-package\.js <outDir>/);
  assert.strictEqual(result.stdout, '');
});

test('Agent Plugin validator fails provenance when parsed receipt is semantically invalid', () => {
  withTmp(['dhpk-agent-validator-'], (packageRoot) => {
    writeFixturePlugin(packageRoot);
    fs.writeFileSync(path.join(packageRoot, 'provenance.json'), JSON.stringify({}));
    const result = validator(packageRoot);
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    // A provenance receipt without the algorithm marker fails closed, so the
    // structural verdict fails too (remove-legacy-tree-fingerprints task 4).
    assert.strictEqual(report.structural, 'FAIL');
    assert.strictEqual(report.provenance, 'FAIL');
    assert.ok(report.errors.some((error) => /provenance schema must be/.test(error)));
    assert.ok(report.errors.some((error) => /fingerprint algorithm field 'fingerprintAlgorithm' must be "tree-merkle-v1" but the observed value is absent/.test(error)));
  });
});

test('Agent Plugin validator emits structural PASS and provenance PASS', () => {
  const result = validator(path.join(builtPackage('agent-plugin')));
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.structural, 'PASS');
  assert.strictEqual(report.provenance, 'PASS');
});

test('Agent Plugin validator preserves the --package-root compatibility alias', () => {
  const result = validator('--package-root', path.join(builtPackage('agent-plugin')));
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.surface, 'agent-plugin');
  assert.strictEqual(report.structural, 'PASS');
  assert.strictEqual(report.provenance, 'PASS');
});

test('Agent Plugin validator keeps malformed provenance as a failing report', () => {
  withTmp(['dhpk-agent-validator-'], (packageRoot) => {
    writeFixturePlugin(packageRoot);
    const result = validator(packageRoot);
    assert.strictEqual(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.structural, 'FAIL');
    assert.strictEqual(report.provenance, 'FAIL');
    assert.ok(report.errors.some((error) => /provenance\.json is missing/.test(error)));
    assert.ok(report.errors.some((error) => /fingerprint algorithm field 'fingerprintAlgorithm' must be "tree-merkle-v1" but the observed value is absent/.test(error)));
  });
});

test('Agent Plugin validator still fails when provenance.json is unreadable and fails closed as unreadable', () => {
  withTmp(['dhpk-agent-unreadable-'], (packageRoot) => {
    fs.cpSync(path.join(builtPackage('agent-plugin')), packageRoot, { recursive: true });
    fs.writeFileSync(path.join(packageRoot, 'provenance.json'), '{ not json');
    const result = validator(packageRoot);
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.provenance, 'FAIL');
    assert.ok(report.errors.some((error) => /provenance\.json is unreadable/.test(error)));
  });
});

run('gen-agent-plugin-package');
