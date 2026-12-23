'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, assert, run } = require('./_lib/tinytest');
const { checkBilingualDocs } = require('../scripts/ci/validate-bilingual-docs');

const CLI = path.resolve(__dirname, '../scripts/ci/validate-bilingual-docs.js');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bilingual-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (rel, text) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  git('init', '-qb', 'develop');
  write('docs/guide.md', '# Guide\nOriginal EN\n');
  write('docs/guide.zh-TW.md', '# 指南\n原始中文\n');
  write('docs/only-en.md', '# Single\n');
  git('add', '-A');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
  return { dir, git, write };
}

test('fails when EN doc is edited without its zh-TW twin (and names the twin)', () => {
  const { dir, git, write } = makeRepo();
  try {
    git('checkout', '-qb', 'fix/en-only');
    write('docs/guide.md', '# Guide\nUpdated EN without zh-TW\n');
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'en only');
    const res = spawnSync(process.execPath, [CLI, '--repo-root', dir, '--diff-base', 'origin/develop'], { encoding: 'utf8' });
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /docs\/guide\.md: edited without updating its bilingual twin docs\/guide\.zh-TW\.md/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fails when zh-TW doc is edited without its EN twin', () => {
  const { dir, write } = makeRepo();
  try {
    write('docs/guide.zh-TW.md', '# 指南\n更新中文\n');
    const result = checkBilingualDocs({ root: dir });
    assert.strictEqual(result.ok, false);
    assert.match(result.errors[0], /docs\/guide\.zh-TW\.md: edited without updating its bilingual twin docs\/guide\.md/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('passes when both twins are updated or when a doc has no twin', () => {
  const { dir, write } = makeRepo();
  try {
    write('docs/guide.md', '# Guide\nUpdated EN\n');
    write('docs/guide.zh-TW.md', '# 指南\n更新中文\n');
    write('docs/only-en.md', '# Single\nUpdated\n');
    const result = checkBilingualDocs({ root: dir });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.pairCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('respects unexpired bilingual-exempt marker and rejects expired one', () => {
  const { dir, write } = makeRepo();
  try {
    write('docs/guide.md', '<!-- bilingual-exempt: typo fix only (expires 2027-01-15) -->\n# Guide\n');
    const ok = checkBilingualDocs({ root: dir, today: '2026-12-23' });
    assert.strictEqual(ok.ok, true);
    const expired = checkBilingualDocs({ root: dir, today: '2027-02-01' });
    assert.strictEqual(expired.ok, false);
    assert.match(expired.errors[0], /expired on 2027-01-15/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

run('validate-bilingual-docs');
