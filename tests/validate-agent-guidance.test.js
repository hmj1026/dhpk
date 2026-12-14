'use strict';

// Separate file by design: owns the contract for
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
  checkModelTierTable,
  checkNumberedRuleReferences,
  checkHelpClaims,
  validateCommitMessage,
  validateRepo,
} =require('../scripts/ci/validate-agent-guidance');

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

const TIER_TABLE = [
  '| Role | Default tier | Boundary |',
  '|---|---|---|',
  '| `Explore` | haiku @ low | search |',
  '| `code-reviewer` / `fast-worker` | sonnet @ medium | review |',
  '| `security-reviewer` | sonnet @ high | security |',
  '',
].join('\n');

function agentFile(model, effort) {
  return `---\nname: x\nmodel: ${model}\neffort: ${effort}\n---\nbody\n`;
}

test('tier table rows that match agent frontmatter pass, and roles without an agent file are skipped', () => {
  const tmp = makeTempRepo({
    'rules/model-economics.md': TIER_TABLE,
    'agents/code-reviewer.md': agentFile('sonnet', 'medium'),
    'agents/fast-worker.md': agentFile('sonnet', 'medium'),
    'agents/security-reviewer.md': agentFile('sonnet', 'high'),
  });
  try {
    assert.deepStrictEqual(checkModelTierTable(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tier table row that disagrees with agent frontmatter fails and names the fix', () => {
  const tmp = makeTempRepo({
    'rules/model-economics.md': TIER_TABLE,
    'agents/code-reviewer.md': agentFile('sonnet', 'high'),
    'agents/fast-worker.md': agentFile('sonnet', 'medium'),
    'agents/security-reviewer.md': agentFile('sonnet', 'high'),
  });
  try {
    const errors = checkModelTierTable(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /code-reviewer/);
    assert.match(errors[0], /sonnet @ medium/);
    assert.match(errors[0], /sonnet @ high/);
    assert.match(errors[0], /update the row in rules\/model-economics\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('numbered rule cross-references to a rule file fail and name the fix', () => {
  const tmp = makeTempRepo({
    'rules/model-economics.md': '# Model Economics\n',
    'scripts/hooks/a.sh': 'echo "(model-economics rule 7)"\n',
    'agents/b.md': 'per `rules/model-economics.md` rule 6.\n',
    'skills/c/SKILL.md': 'see model-economics "Raise effort before changing roles"\n',
  });
  try {
    const errors = checkNumberedRuleReferences(tmp);
    assert.strictEqual(errors.length, 2, errors.join('\n'));
    assert.ok(errors.some((error) => error.startsWith('scripts/hooks/a.sh:1:')), errors.join('\n'));
    assert.ok(errors.some((error) => error.startsWith('agents/b.md:1:')), errors.join('\n'));
    assert.match(errors[0], /cite the rule title instead of its number/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('doc claiming --help for a script whose --help exits non-zero fails; a working --help passes', () => {
  const tmp = makeTempRepo({
    'scripts/bad.js': "console.error('BLOCKED: unknown argument'); process.exitCode = 2;\n",
    'scripts/good.js': "if (process.argv[2] === '--help') console.log('usage');\n",
    'rules/r.md': 'Use `node scripts/bad.js --help` first.\n',
    'docs/d.md': 'Run `scripts/good.js` (`--help` documents flags).\nAlso `scripts/missing.js --help`.\n',
  });
  try {
    const errors = checkHelpClaims(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /^rules\/r\.md:1:/);
    assert.match(errors[0], /scripts\/bad\.js/);
    assert.match(errors[0], /add a --help that exits 0 or remove the claim/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateRepo includes the tier, numbered-reference, and help-claim checks', () => {
  const tmp = makeTempRepo({
    'AGENTS.md': '# Root\n',
    'rules/model-economics.md': TIER_TABLE,
    'agents/code-reviewer.md': agentFile('sonnet', 'high'),
    'agents/fast-worker.md': agentFile('sonnet', 'medium'),
    'agents/security-reviewer.md': agentFile('sonnet', 'high'),
    'skills/c/SKILL.md': 'model-economics rule 3\n',
  }, [['CLAUDE.md', 'AGENTS.md'], ['codex/AGENTS.md', '../AGENTS.md'], ['cursor/AGENTS.md', '../AGENTS.md']]);
  try {
    const { errors } = validateRepo(tmp);
    assert.ok(errors.some((error) => /code-reviewer/.test(error)), errors.join('\n'));
    assert.ok(errors.some((error) => /model-economics rule 3/.test(error)), errors.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('repo caches reads per validation and bounds concurrent probes in claim order', async () => {
  const { validateRepoAsync, checkHelpClaimsAsync } = require('../scripts/ci/validate-agent-guidance');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guidance-cache-'));
  const dir = path.join(tmp, 'rules');
  const file = path.join(dir, 'sample.md');
  const { readFileSync, readdirSync } = fs;
  let reads = 0;
  let lists = 0;
  try {
    fs.mkdirSync(dir);
    fs.writeFileSync(file, 'clean');
    fs.readFileSync = (name, ...args) => {
      if (name === file) reads++;
      return readFileSync(name, ...args);
    };
    fs.readdirSync = (name, ...args) => {
      if (name === dir) lists++;
      return readdirSync(name, ...args);
    };
    validateRepo(tmp);
    assert.deepStrictEqual([reads, lists], [1, 1]);
    fs.writeFileSync(file, 'sample rule 1');
    assert.ok((await validateRepoAsync(tmp)).errors.some((e) => e.includes('numbered rule')));
    assert.deepStrictEqual([reads, lists], [2, 2]);
    const scripts = Array.from({ length: 10 }, (_, i) => i + '.js');
    for (const script of scripts) fs.writeFileSync(path.join(tmp, script), 'process.exit(1)');
    fs.writeFileSync(file, [...scripts, scripts[0]].map((s) => s + ' --help').join('\n'));
    let active = 0;
    let peak = 0;
    let calls = 0;
    const errors = await checkHelpClaimsAsync(tmp, async (script) => {
      calls++;
      peak = Math.max(peak, ++active);
      if (script === scripts[0]) await new Promise((resolve) => setImmediate(resolve));
      active--;
      return false;
    });
    assert.strictEqual(calls, scripts.length);
    assert.ok(peak > 1 && peak <= 8);
    assert.deepStrictEqual(errors, checkHelpClaims(tmp));
    assert.deepStrictEqual(await checkHelpClaimsAsync(tmp), errors);
  } finally {
    Object.assign(fs, { readFileSync, readdirSync });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

run('validate-agent-guidance');
