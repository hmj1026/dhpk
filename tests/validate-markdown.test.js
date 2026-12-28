'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { main, readPinnedVersion, readGlobsConfig, INSTALL_COMMAND } = require('../scripts/ci/validate-markdown');

// --- markdown ---

// Contract and fixture tests for local + hosted Markdown lint parity (#1735).

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-markdown.js');
const EXPECTED_GLOBS = [
  '*.md',
  'agent-traps/**/*.md',
  'agents/**/*.md',
  'changelog.d/**/*.md',
  'codex/*.md',
  'codex/supporting/**/*.md',
  'docs/**/*.md',
  'rules/**/*.md',
  'modules/**/*.md',
  'openspec/**/*.md',
  'skills/**/*.md',
  'templates/**/*.md',
];

function mkFixture(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-markdown-'));
  fs.copyFileSync(path.join(ROOT, '.markdownlint.json'), path.join(dir, '.markdownlint.json'));
  fs.copyFileSync(path.join(ROOT, '.markdownlint-cli2.jsonc'), path.join(dir, '.markdownlint-cli2.jsonc'));
  for (const [rel, body] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  return dir;
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

test('missing blank line after a heading fails local markdownlint with MD022 and passes once fixed', () => {
  const dir = mkFixture({
    'docs/sample.md': '# Heading\nNo blank line after heading.\n',
  });
  try {
    const bad = runCli(['--root', dir]);
    assert.notStrictEqual(bad.status, 0, `expected failure, got stdout=${bad.stdout}`);
    assert.match(`${bad.stderr}\n${bad.stdout}`, /MD022/);

    fs.writeFileSync(path.join(dir, 'docs', 'sample.md'), '# Heading\n\nBlank line after heading.\n');
    const fixed = runCli(['--root', dir]);
    assert.strictEqual(fixed.status, 0, `expected pass, got stderr=${fixed.stderr}`);
    assert.match(fixed.stdout, /^PASS \[markdown\]: markdownlint-cli2 /m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared .markdownlint.json rules keep MD013 disabled and MD056 enabled', () => {
  const dir = mkFixture({
    'docs/long-line.md': `# Heading\n\n${'word '.repeat(30).trim()}.\n`,
  });
  try {
    const longLineResult = main({ root: dir });
    assert.strictEqual(longLineResult.status, 'PASS', longLineResult.errors.join('\n'));

    fs.writeFileSync(
      path.join(dir, 'docs', 'bad-table.md'),
      '# Table\n\n| A | B |\n| - | - |\n| 1 | 2 | 3 |\n',
    );
    const badTableResult = main({ root: dir });
    assert.strictEqual(badTableResult.status, 'FAIL');
    assert.match(badTableResult.errors.join('\n'), /MD056/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gitignore excludes local-only drafts while keeping tracked openspec specs linted', () => {
  const dir = mkFixture({
    '.gitignore': 'openspec/*\nopenspec/.*\n!openspec/specs/\n!openspec/specs/**\ndocs/design/\n',
    'docs/design/local-draft.md': '# Draft\nNo blank line.\n',
    'openspec/changes/local-wip/proposal.md': '# WIP\nNo blank line.\n',
    'openspec/specs/sample/spec.md': '# Accepted Spec\n\nValid body.\n',
  });
  try {
    const clean = main({ root: dir });
    assert.strictEqual(clean.status, 'PASS', clean.errors.join('\n'));

    fs.writeFileSync(
      path.join(dir, 'openspec', 'specs', 'sample', 'spec.md'),
      '# Accepted Spec\nMissing blank line.\n',
    );
    const brokenSpec = main({ root: dir });
    assert.strictEqual(brokenSpec.status, 'FAIL');
    assert.match(brokenSpec.errors.join('\n'), /MD022/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fails closed with install guidance when pinned markdownlint-cli2 is missing or mismatched', () => {
  const fixtureDir = mkFixture({ 'README.md': '# Ok\n\nBody.\n' });
  const toolingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-mdlint-tooling-'));
  try {
    const pinned = readPinnedVersion(ROOT);
    fs.mkdirSync(path.join(toolingDir, 'tools', 'markdown-lint'), { recursive: true });
    fs.writeFileSync(
      path.join(toolingDir, 'tools', 'markdown-lint', 'package.json'),
      JSON.stringify({ name: '@dhpk/markdown-lint', private: true, devDependencies: { 'markdownlint-cli2': pinned } }),
    );

    const missing = main({ root: fixtureDir, toolingRoot: toolingDir });
    assert.strictEqual(missing.status, 'FAIL');
    assert.ok(missing.errors.some((line) => line.includes(pinned) && line.includes(INSTALL_COMMAND)), missing.errors.join('\n'));

    const fakePkgDir = path.join(toolingDir, 'node_modules', 'markdownlint-cli2');
    fs.mkdirSync(fakePkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakePkgDir, 'package.json'),
      JSON.stringify({ name: 'markdownlint-cli2', version: '0.23.3', bin: { 'markdownlint-cli2': './bin.mjs' } }),
    );
    fs.writeFileSync(path.join(fakePkgDir, 'bin.mjs'), '');

    const mismatch = main({ root: fixtureDir, toolingRoot: toolingDir });
    assert.strictEqual(mismatch.status, 'FAIL');
    assert.ok(mismatch.errors.some((line) => line.includes('0.23.3') && line.includes(pinned)), mismatch.errors.join('\n'));
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
    fs.rmSync(toolingDir, { recursive: true, force: true });
  }
});

test('local validation and hosted CI share one CLI version pin, rule file, and glob contract', () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const fix = 'root package.json declares no dependencies or devDependencies; put dev tooling in a tools/* workspace such as tools/markdown-lint';
  assert.strictEqual(rootPkg.dependencies, undefined, fix);
  assert.strictEqual(rootPkg.devDependencies, undefined, fix);
  assert.ok(Array.isArray(rootPkg.workspaces) && rootPkg.workspaces.includes('tools/markdown-lint'));
  assert.strictEqual(rootPkg.scripts['validate:markdown'], 'node scripts/ci/validate-markdown.js');
  assert.ok(rootPkg.scripts.validate.includes('npm run validate:markdown'));

  const toolingPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'markdown-lint', 'package.json'), 'utf8'));
  assert.strictEqual(toolingPkg.private, true);
  assert.strictEqual(toolingPkg.dependencies, undefined);
  const pinnedVersion = readPinnedVersion(ROOT);
  assert.strictEqual(toolingPkg.devDependencies['markdownlint-cli2'], pinnedVersion);

  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const lockedPkg = lock.packages && lock.packages['node_modules/markdownlint-cli2'];
  assert.ok(lockedPkg, 'package-lock.json must lock node_modules/markdownlint-cli2');
  assert.strictEqual(lockedPkg.version, pinnedVersion);
  assert.strictEqual(lockedPkg.dev, true);

  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, '.markdownlint.json'), 'utf8'));
  assert.strictEqual(rules.default, true);
  assert.notStrictEqual(rules.MD056, false);

  const globsConfig = readGlobsConfig(ROOT);
  assert.strictEqual(globsConfig.gitignore, true);
  assert.deepStrictEqual(globsConfig.globs, EXPECTED_GLOBS);

  const ciWorkflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const lintStart = ciWorkflow.indexOf('\n  lint:\n');
  assert.ok(lintStart !== -1, 'ci.yml must define a lint job');
  const lintJob = ciWorkflow.slice(lintStart);
  assert.match(lintJob, /npm ci --workspace=tools\/markdown-lint --ignore-scripts/);
  assert.match(lintJob, /run:\s*npm run validate:markdown\b/);
  assert.doesNotMatch(lintJob, /markdownlint-cli2-action/, 'hosted CI must share the workspace CLI pin instead of an independent action pin');
  assert.doesNotMatch(lintJob, /^\s+globs:/m, 'hosted CI must not duplicate inline globs outside .markdownlint-cli2.jsonc');
  assert.doesNotMatch(lintJob, /continue-on-error:\s*true/, 'lint job must remain blocking');

  const setupAction = fs.readFileSync(
    path.join(ROOT, '.github', 'actions', 'setup-dhpk-test-env', 'action.yml'),
    'utf8',
  );
  assert.match(setupAction, /npm ci --workspace=tools\/markdown-lint --ignore-scripts/);
});

test('--help prints usage and exits 0', () => {
  const result = runCli(['--help']);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /usage:\s*node scripts\/ci\/validate-markdown\.js/);
});

// --- frontmatter yaml ---

// Behavior tests for scripts/ci/validate-frontmatter-yaml.js using temp git
// repositories, so the real repository is never scanned.

const FRONTMATTER_YAML_SCRIPT = path.join(__dirname, '..', 'scripts', 'ci', 'validate-frontmatter-yaml.js');
const { validateContent } = require(FRONTMATTER_YAML_SCRIPT);

const GOOD = "---\nname: demo\ndescription: 'Use when: something happens'\n---\n# Body\n";

function makeRepo(files) {
  const dir = makeTempDir('fm-yaml-');
  execFileSync('git', ['-C', dir, 'init', '-q']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  execFileSync('git', ['-C', dir, 'add', '-A']);
  return dir;
}

function runCliFrontmatterYaml(dir) {
  return spawnSync(process.execPath, [FRONTMATTER_YAML_SCRIPT, '--root', dir], { encoding: 'utf8' });
}

test('unquoted colon-space value fails', () => {
  const bad = '---\nname: demo\ndescription: Use when: x\n---\n';
  assert.ok(validateContent('skills/demo/SKILL.md', bad).length > 0);
});

test('duplicate keys fail', () => {
  const bad = '---\nname: demo\ndescription: a\nname: other\n---\n';
  assert.ok(validateContent('skills/demo/SKILL.md', bad).length > 0);
});

test('value starting with a YAML indicator fails', () => {
  const bad = '---\nname: demo\ndescription: `code` first\n---\n';
  assert.ok(validateContent('skills/demo/SKILL.md', bad).length > 0);
});

test('missing name fails for SKILL.md but not for rules', () => {
  const noName = '---\ndescription: ok\n---\n';
  assert.ok(validateContent('skills/demo/SKILL.md', noName).length > 0);
  assert.deepStrictEqual(validateContent('rules/x.md', noName), []);
});

test('non-mapping frontmatter fails', () => {
  assert.ok(validateContent('rules/x.md', '---\n- a\n- b\n---\n').length > 0);
});

test('valid quoted block passes; files without frontmatter are ignored', () => {
  assert.deepStrictEqual(validateContent('skills/demo/SKILL.md', GOOD), []);
  assert.deepStrictEqual(validateContent('skills/demo/notes.md', '# Title\n'), []);
});

test('CRLF and BOM frontmatter is parsed', () => {
  const crlf = '﻿' + GOOD.replace(/\n/g, '\r\n');
  assert.deepStrictEqual(validateContent('skills/demo/SKILL.md', crlf), []);
});

test('CLI exits 1 with path and hint on a bad tracked file', () => {
  const dir = makeRepo({ 'skills/demo/SKILL.md': '---\nname: demo\ndescription: Use when: x\n---\n' });
  const res = runCliFrontmatterYaml(dir);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /skills\/demo\/SKILL\.md:/);
  assert.match(res.stderr, /quote any value/);
});

test('CLI exits 0 on a valid tree and ignores untracked-dir markdown', () => {
  const dir = makeRepo({
    'skills/demo/SKILL.md': GOOD,
    'docs/loose.md': '---\nbad: Use when: x\n---\n',
  });
  const res = runCliFrontmatterYaml(dir);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /PASS/);
});

run('validate-markdown');
