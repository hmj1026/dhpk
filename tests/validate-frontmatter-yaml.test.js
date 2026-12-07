'use strict';

// Behavior tests for scripts/ci/validate-frontmatter-yaml.js using temp git
// repositories, so the real repository is never scanned.

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ci', 'validate-frontmatter-yaml.js');
const { validateContent } = require(SCRIPT);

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

function runCli(dir) {
  return spawnSync(process.execPath, [SCRIPT, '--root', dir], { encoding: 'utf8' });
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
  const res = runCli(dir);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /skills\/demo\/SKILL\.md:/);
  assert.match(res.stderr, /quote any value/);
});

test('CLI exits 0 on a valid tree and ignores untracked-dir markdown', () => {
  const dir = makeRepo({
    'skills/demo/SKILL.md': GOOD,
    'docs/loose.md': '---\nbad: Use when: x\n---\n',
  });
  const res = runCli(dir);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /PASS/);
});

run('validate-frontmatter-yaml');
