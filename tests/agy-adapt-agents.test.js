'use strict';

// Coverage for scripts/agy-adapt-agents.js — rewrites agent frontmatter
// `tools: [...]` lines to AGY-compatible tool names and strips `color:`
// metadata. Always run against a temp fixture dir, never the repo's real
// native plugin package.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { copyDereferenced } = require('../scripts/lib/copy-dereferenced');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'agy-adapt-agents.js');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-adapt-'));
}

function createStagingPackage(tmp) {
  const packageRoot = path.join(tmp, 'staging-package');
  for (const directory of ['agents', 'rules', 'skills']) fs.mkdirSync(path.join(packageRoot, directory), { recursive: true });
  const plugin = {
    name: 'dhpk',
    version: '1.0.0',
    agents: ['./agents/'],
    skills: ['./skills/'],
    rules: ['./rules/'],
  };
  const pluginText = `${JSON.stringify(plugin)}\n`;
  const pluginFingerprint = crypto.createHash('sha256').update(pluginText).digest('hex');
  const fingerprints = { 'plugin.json': pluginFingerprint };
  const provenance = {
    schema: 'dhpk.agy-plugin.v1',
    provenanceSchema: 'dhpk.platform-provenance.v1',
    owner: 'plugins/dhpk-agy',
    packageRoot: 'plugins/dhpk-agy',
    fingerprints,
  };
  fs.writeFileSync(path.join(packageRoot, 'plugin.json'), pluginText);
  fs.writeFileSync(path.join(packageRoot, 'provenance.json'), `${JSON.stringify(provenance)}\n`);
  fs.writeFileSync(path.join(packageRoot, 'fingerprints.json'), `${JSON.stringify({ schema: 'dhpk.agy-plugin.v1', files: fingerprints })}\n`);
  return packageRoot;
}

function refreshStagingReceipt(packageRoot) {
  const files = {};
  const walk = (directory, relative = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name);
      const childRelative = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(child, childRelative);
      else if (entry.isFile() && !['provenance.json', 'fingerprints.json'].includes(childRelative)) {
        files[childRelative] = crypto.createHash('sha256').update(fs.readFileSync(child)).digest('hex');
      }
    }
  };
  walk(packageRoot);
  const provenancePath = path.join(packageRoot, 'provenance.json');
  const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
  provenance.fingerprints = files;
  fs.writeFileSync(provenancePath, `${JSON.stringify(provenance)}\n`);
  fs.writeFileSync(path.join(packageRoot, 'fingerprints.json'), `${JSON.stringify({ schema: 'dhpk.agy-plugin.v1', files })}\n`);
}

function runScript(args) {
  return spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', timeout: 10000 });
}

test('--help prints usage and exits 0', () => {
  const res = runScript(['--help']);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('Usage:'), res.stdout);
});

test('missing directory errors and exits 1', () => {
  const tmp = mkTmp();
  try {
    const missing = path.join(tmp, 'nope');
    const res = runScript(['--staging-root', missing]);
    assert.strictEqual(res.status, 1);
    assert.ok(res.stderr.includes('staging package directory not found'), res.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('too many positional args throws and exits 1', () => {
  const res = runScript(['dirA', 'dirB']);
  assert.strictEqual(res.status, 1);
  assert.ok(res.stderr.includes('--staging-root'), res.stderr);
});

test('rewrites tools list to AGY names, dedupes, strips color, and reports counts', () => {
  const tmp = mkTmp();
  try {
    const packageRoot = createStagingPackage(tmp);
    const agentsDir = path.join(packageRoot, 'agents');
    const body = 'Body text. Literal read_file wording remains unchanged.\n';
    const sourceHeader = [
      '---',
      'name: sample',
      'color: blue',
      "tools: ['Read', 'Write', 'Read', 'mcp__foo__bar']",
      '---',
      '',
    ].join('\n');
    const src = `${sourceHeader}${body}`;
    fs.writeFileSync(path.join(agentsDir, 'sample.md'), src);
    fs.writeFileSync(path.join(agentsDir, 'no-frontmatter.md'), 'Just a plain markdown file.\n');
    refreshStagingReceipt(packageRoot);

    const res = runScript(['--staging-root', packageRoot]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('Updated 1 agent file(s); 1 already compatible'), res.stdout);

    const rewritten = fs.readFileSync(path.join(agentsDir, 'sample.md'), 'utf8');
    assert.ok(!rewritten.includes('color:'), rewritten);
    assert.ok(rewritten.includes('tools: ["view_file", "write_to_file"]'), rewritten);
    assert.ok(rewritten.endsWith(body), rewritten);

    const adaptedDigest = crypto.createHash('sha256').update(rewritten).digest('hex');
    const provenance = JSON.parse(fs.readFileSync(path.join(packageRoot, 'provenance.json'), 'utf8'));
    const fingerprints = JSON.parse(fs.readFileSync(path.join(packageRoot, 'fingerprints.json'), 'utf8'));
    assert.strictEqual(provenance.fingerprints['agents/sample.md'], adaptedDigest, JSON.stringify(provenance));
    assert.deepStrictEqual(provenance.fingerprints, fingerprints.files);

    const untouched = fs.readFileSync(path.join(agentsDir, 'no-frontmatter.md'), 'utf8');
    assert.strictEqual(untouched, 'Just a plain markdown file.\n');

    const receiptPaths = ['plugin.json', 'provenance.json', 'fingerprints.json', 'agents/sample.md', 'agents/no-frontmatter.md'];
    const firstRunBytes = new Map(receiptPaths.map((relative) => [relative, fs.readFileSync(path.join(packageRoot, relative))]));
    const secondRun = runScript(['--staging-root', packageRoot]);
    assert.strictEqual(secondRun.status, 0, secondRun.stderr);
    assert.ok(secondRun.stdout.includes('Updated 0 agent file(s); 2 already compatible'), secondRun.stdout);
    for (const relative of receiptPaths) {
      assert.deepStrictEqual(fs.readFileSync(path.join(packageRoot, relative)), firstRunBytes.get(relative), relative);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('already-compatible tools line is left unchanged (idempotent, reported as unchanged)', () => {
  const tmp = mkTmp();
  try {
    const packageRoot = createStagingPackage(tmp);
    const agentsDir = path.join(packageRoot, 'agents');
    const src = ['---', 'name: sample', 'tools: ["view_file", "write_to_file"]', 'model: inherit', '---', '', 'Body.', ''].join('\n');
    fs.writeFileSync(path.join(agentsDir, 'sample.md'), src);
    refreshStagingReceipt(packageRoot);

    const res = runScript(['--staging-root', packageRoot]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('Updated 0 agent file(s); 1 already compatible'), res.stdout);

    const agentPath = path.join(agentsDir, 'sample.md');
    const receiptPaths = ['provenance.json', 'fingerprints.json', 'agents/sample.md'];
    const firstRunBytes = new Map(receiptPaths.map((relative) => [relative, fs.readFileSync(path.join(packageRoot, relative))]));
    const secondRun = runScript(['--staging-root', packageRoot]);
    assert.strictEqual(secondRun.status, 0, secondRun.stderr);
    assert.ok(secondRun.stdout.includes('Updated 0 agent file(s); 1 already compatible'), secondRun.stdout);
    assert.deepStrictEqual(fs.readFileSync(agentPath), firstRunBytes.get('agents/sample.md'));
    for (const relative of ['provenance.json', 'fingerprints.json']) {
      assert.deepStrictEqual(fs.readFileSync(path.join(packageRoot, relative)), firstRunBytes.get(relative), relative);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejects direct agents-directory and install-root usage', () => {
  const tmp = mkTmp();
  try {
    const agentsDir = path.join(tmp, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    const positional = runScript([agentsDir]);
    assert.strictEqual(positional.status, 1);
    assert.match(positional.stderr, /--staging-root/);

    const packageRoot = createStagingPackage(tmp);
    const installRoot = path.join(packageRoot, '.gemini', 'config', 'plugins', 'dhpk');
    fs.mkdirSync(path.join(installRoot, 'agents'), { recursive: true });
    for (const file of ['plugin.json', 'provenance.json', 'fingerprints.json']) {
      fs.copyFileSync(path.join(packageRoot, file), path.join(installRoot, file));
    }
    const install = runScript(['--staging-root', installRoot]);
    assert.strictEqual(install.status, 1);
    assert.match(install.stderr, /installation target|staging package/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejects symlinked staging roots and agents directories', () => {
  const tmp = mkTmp();
  try {
    const packageRoot = createStagingPackage(tmp);
    const linkedRoot = path.join(tmp, 'linked-package');
    fs.symlinkSync(packageRoot, linkedRoot, 'dir');
    const rootResult = runScript(['--staging-root', linkedRoot]);
    assert.strictEqual(rootResult.status, 1);
    assert.match(rootResult.stderr, /symlinked staging package/i);

    const packageWithLinkedAgents = path.join(tmp, 'package-with-linked-agents');
    copyDereferenced(packageRoot, packageWithLinkedAgents);
    const realAgents = path.join(tmp, 'real-agents');
    fs.rmSync(path.join(packageWithLinkedAgents, 'agents'), { recursive: true, force: true });
    fs.mkdirSync(realAgents, { recursive: true });
    fs.symlinkSync(realAgents, path.join(packageWithLinkedAgents, 'agents'), 'dir');
    const agentsResult = runScript(['--staging-root', packageWithLinkedAgents]);
    assert.strictEqual(agentsResult.status, 1);
    assert.match(agentsResult.stderr, /symlinked staging package/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejects a tampered staging package before rewriting any file', () => {
  const tmp = mkTmp();
  try {
    const packageRoot = createStagingPackage(tmp);
    const agentsDir = path.join(packageRoot, 'agents');
    fs.writeFileSync(path.join(agentsDir, 'sample.md'), ['---', 'name: sample', 'tools: [Read]', '---', '', 'Body.', ''].join('\n'));
    refreshStagingReceipt(packageRoot);
    const agentPath = path.join(agentsDir, 'sample.md');
    fs.appendFileSync(agentPath, 'tampered\n');
    const before = Object.fromEntries(['plugin.json', 'provenance.json', 'fingerprints.json', 'agents/sample.md'].map((relative) => [relative, fs.readFileSync(path.join(packageRoot, relative), 'utf8')]));

    const result = runScript(['--staging-root', packageRoot]);
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /fingerprint mismatch|fingerprints do not cover/i);
    for (const [relative, content] of Object.entries(before)) {
      assert.strictEqual(fs.readFileSync(path.join(packageRoot, relative), 'utf8'), content, relative);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Consolidated source suite: agy-adapt-agents-extended.
{

  // RED coverage for the AGY frontmatter contract. These tests exercise the
  // exported pure adapter, not the CLI's filesystem loop.

  const { test, assert } = require('./_lib/tinytest');
  const { adaptFrontmatter } = require('../scripts/agy-adapt-agents');

  const SOURCE = [
    '---',
    'name: code-reviewer',
    'description: Review code',
    'tools: Read, Write, Edit, Bash, Grep, Glob, WebSearch, WebFetch, Agent, mcp__foo__bar',
    'model: sonnet',
    'effort: medium',
    'maxTurns: 25',
    'color: blue',
    'skills: ["tdd-workflow"]',
    '---',
    '',
    '# Body',
    '',
  ].join('\n');

  test('adapts bare tools and Claude model to the AGY contract', () => {
    const result = adaptFrontmatter(SOURCE);
    assert.strictEqual(result.changed, true);
    assert.ok(result.text.includes(
      'tools: ["view_file", "write_to_file", "replace_file_content", "run_command", "grep_search", "list_dir", "search_web", "read_url_content", "invoke_subagent"]',
    ), result.text);
    assert.ok(result.text.includes('model: pro'), result.text);
    assert.ok(!result.text.includes('effort:'), result.text);
    assert.ok(!result.text.includes('maxTurns:'), result.text);
    assert.ok(!result.text.includes('color:'), result.text);
    assert.ok(!result.text.includes('skills:'), result.text);
    assert.deepStrictEqual(result.droppedFields, ['effort', 'maxTurns', 'color', 'skills']);
    assert.ok(result.text.includes('# Body'), result.text);
  });

  test('MCP tool without a packaged server is dropped', () => {
    const body = '# Body mentions mcp__gitnexus__impact literally.\n';
    const source = ['---', 'name: sample', 'description: Sample', 'tools: Read, Grep, mcp__gitnexus__impact', 'model: inherit', '---', body].join('\n');
    const result = adaptFrontmatter(source, { filePath: 'agents/sample.md' });
    assert.ok(result.text.includes('tools: ["view_file", "grep_search"]'), result.text);
    assert.deepStrictEqual(result.droppedTools, [{ tool: 'mcp__gitnexus__impact', path: 'agents/sample.md' }]);
    assert.ok(result.text.endsWith(body), result.text);
    const none = adaptFrontmatter(source, { filePath: 'agents/sample.md', mcpServers: [] });
    assert.deepStrictEqual(none.droppedTools, result.droppedTools);
    const other = adaptFrontmatter(source, { filePath: 'agents/sample.md', mcpServers: ['context7'] });
    assert.deepStrictEqual(other.droppedTools.map((d) => d.tool), ['mcp__gitnexus__impact']);
  });

  test('MCP tool with a packaged server is kept', () => {
    const source = ['---', 'name: sample', 'description: Sample', 'tools: Read, mcp__context7__query_docs', 'model: inherit', '---', 'Body', ''].join('\n');
    const result = adaptFrontmatter(source, { filePath: 'agents/sample.md', mcpServers: new Set(['context7']) });
    assert.ok(result.text.includes('tools: ["view_file", "mcp_context7_query_docs"]'), result.text);
    assert.deepStrictEqual(result.droppedTools, []);
  });

  test('preserves valid AGY model values and defaults an omitted model to inherit', () => {
    const source = ['---', 'name: sample', 'description: Sample', 'tools: [view_file]', '---', 'Body', ''].join('\n');
    const result = adaptFrontmatter(source);
    assert.ok(result.text.includes('model: inherit'), result.text);

    const alreadyAgy = ['---', 'name: sample', 'description: Sample', 'tools: [view_file]', 'model: flash_lite', '---', 'Body', ''].join('\n');
    const preserved = adaptFrontmatter(alreadyAgy);
    assert.ok(preserved.text.includes('model: flash_lite'), preserved.text);
  });

  test('maps Read to view_file, deduplicates native tools, and preserves body bytes', () => {
    const body = '# Literal read_file reference stays byte-for-byte.\n';
    const source = [
      '---',
      'name: sample',
      'description: Sample',
      'tools: [Read, view_file, Read, Write]',
      'model: inherit',
      '---',
      '',
    ].join('\n') + body;

    const result = adaptFrontmatter(source, { filePath: 'agents/sample.md' });
    assert.ok(result.text.includes('tools: ["view_file", "write_to_file"]'), result.text);
    assert.ok(result.text.endsWith(body), result.text);

    const repeated = adaptFrontmatter(result.text, { filePath: 'agents/sample.md' });
    assert.strictEqual(repeated.changed, false);
    assert.strictEqual(repeated.text, result.text);
  });

  test('accepts native view_file without changing an already-compatible file', () => {
    const source = ['---', 'name: sample', 'description: Sample', 'tools: ["view_file"]', 'model: inherit', '---', '', 'Body.', ''].join('\n');
    const result = adaptFrontmatter(source, { filePath: 'agents/sample.md' });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.text, source);
  });

  test('rejects native read_file and reports the agent path', () => {
    const source = ['---', 'name: sample', 'description: Sample', 'tools: [read_file]', 'model: inherit', '---', '', 'Body.', ''].join('\n');
    assert.throws(
      () => adaptFrontmatter(source, { filePath: 'agents/unsupported.md' }),
      /Unsupported AGY tool 'read_file' in agents\/unsupported\.md/,
    );
  });

  test('rejects an unknown model instead of silently selecting a fallback', () => {
    const source = SOURCE.replace('model: sonnet', 'model: unknown-model');
    assert.throws(() => adaptFrontmatter(source), /Unsupported AGY model.*unknown-model/);
  });

  test('adaptation is idempotent', () => {
    const first = adaptFrontmatter(SOURCE);
    const second = adaptFrontmatter(first.text);
    assert.strictEqual(second.changed, false);
    assert.strictEqual(second.text, first.text);
    assert.deepStrictEqual(second.droppedFields, []);
  });
}


run('agy-adapt-agents');
