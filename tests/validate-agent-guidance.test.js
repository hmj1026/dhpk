'use strict';

// Separate file by design (CODING_STANDARDS.md, Tests): owns the contract for
// scripts/ci/validate-agent-guidance.js across isolated temporary repositories.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  checkRootGuidance,
  checkGuidanceLinks,
  checkNoTrackedSuperpowers,
  checkInstallerTestClassification,
  validateCommitMessage,
  validateRepo,
} = require('../scripts/ci/validate-agent-guidance');

const ROOT = path.join(__dirname, '..');

function makeTempRepo(files = {}, symlinks = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agent-guidance-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  for (const [linkRel, target] of symlinks) {
    const abs = path.join(dir, linkRel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.symlinkSync(target, abs);
  }
  return dir;
}

test('the real repository satisfies validate-agent-guidance', () => {
  const result = validateRepo(ROOT);
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
  assert.ok(result.checkedDocs > 0, 'must check at least one guidance doc');
});

test('AGENTS.md exceeding the non-GitNexus line budget fails', () => {
  const lines = Array.from({ length: 55 }, (_, i) => `- line ${i + 1}`).join('\n');
  const tmp = makeTempRepo(
    { 'AGENTS.md': `<!-- gitnexus:start -->\nignored\n<!-- gitnexus:end -->\n\n${lines}\n` },
    [['CLAUDE.md', 'AGENTS.md'], ['codex/AGENTS.md', '../AGENTS.md'], ['cursor/AGENTS.md', '../AGENTS.md']],
  );
  try {
    const errors = checkRootGuidance(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /exceeds budget of 50/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('missing or non-symlink root guidance entrypoints fail', () => {
  const tmp = makeTempRepo(
    { 'AGENTS.md': '# Root\n', 'CLAUDE.md': 'copy\n' },
    [['codex/AGENTS.md', 'AGENTS.md']],
  );
  try {
    const errors = checkRootGuidance(tmp);
    assert.strictEqual(errors.length, 3, errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('CLAUDE.md') && e.includes('not a regular file')));
    assert.ok(errors.some((e) => e.includes('codex/AGENTS.md') && e.includes("must be '../AGENTS.md'")));
    assert.ok(errors.some((e) => e.includes('cursor/AGENTS.md') && e.includes('missing relative symlink')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('broken relative links, broken anchors, and ignored-dir links fail', () => {
  const tmp = makeTempRepo({
    'AGENTS.md': [
      '[missing](docs/nope.md)',
      '[bad anchor](docs/target.md#nonexistent)',
      '[good anchor](docs/target.md#real-heading)',
      '[local ignored](docs/evidence/report.md)',
      '',
    ].join('\n'),
    'docs/target.md': '# Real Heading\n\nBody.\n',
    'docs/evidence/report.md': '# Local\n',
  });
  try {
    const { errors } = checkGuidanceLinks(tmp);
    assert.strictEqual(errors.length, 3, errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('broken link') && e.includes('docs/nope.md')));
    assert.ok(errors.some((e) => e.includes('broken anchor') && e.includes('#nonexistent')));
    assert.ok(errors.some((e) => e.includes('local-only ignored directory') && e.includes('docs/evidence/report.md')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('docs/superpowers directory fails the storage boundary check', () => {
  const tmp = makeTempRepo({ 'docs/superpowers/plans/p.md': '# plan\n' });
  try {
    const errors = checkNoTrackedSuperpowers(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /docs\/superpowers/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unclassified installer test suite fails classification check', () => {
  const tmp = makeTempRepo({
    'tests/_lib/macos-installer-files.js': "module.exports = { MACOS_INSTALLER_FILES: [], LINUX_ONLY_INSTALLER_FILES: [] };\n",
    'tests/install-new-host.test.js': "'use strict';\n",
  });
  try {
    const errors = checkInstallerTestClassification(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /tests\/install-new-host\.test\.js/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('commit attribution guardrail rejects trailers and agent attribution lines', () => {
  assert.deepStrictEqual(validateCommitMessage('fix: handle empty receipt\n\nNormal explanation.\n'), []);
  assert.strictEqual(validateCommitMessage('feat: x\n\nCo-authored-by: Bot <bot@example.com>\n').length, 1);
  assert.strictEqual(validateCommitMessage('feat: x\n\nSigned-off-by: Bot <bot@example.com>\n').length, 1);
  assert.strictEqual(validateCommitMessage('feat: x\n\nGenerated-by: AI\n').length, 1);
  assert.strictEqual(validateCommitMessage('feat: x\n\nGenerated with Claude Code\n').length, 1);
});

run('validate-agent-guidance');
