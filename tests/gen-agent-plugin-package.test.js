'use strict';

// Focused contract tests for the Agent Plugin validator. These use disposable
// hand-written packages so invalid entries and escaping paths can be tested.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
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

run('gen-agent-plugin-package');
