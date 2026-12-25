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
  checkSectionPointers,
  checkHelpClaimsAsync,
  validateCommitMessage,
  validateRepoAsync,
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

test('the real repository satisfies validate-agent-guidance', async () => {
  const result = await validateRepoAsync(ROOT);
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
  assert.ok(result.checkedDocs > 0, 'must check at least one guidance doc');
});

test('AGENTS.md exceeding the non-GitNexus line budget fails', () => {
  const lines = Array.from({ length: 55 }, (_, i) => `- line ${i + 1}`).join('\n');
  const tmp = makeTempRepo(
    { 'AGENTS.md': `<!-- gitnexus:start -->\nignored\n<!-- gitnexus:end -->\n\n${lines}\n` },
    [['CLAUDE.md', 'AGENTS.md'], ['codex/AGENTS.md', '../AGENTS.md']],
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
    assert.strictEqual(errors.length, 2, errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('CLAUDE.md') && e.includes('not a regular file')));
    assert.ok(errors.some((e) => e.includes('codex/AGENTS.md') && e.includes("must be '../AGENTS.md'")));
    fs.unlinkSync(path.join(tmp, 'codex', 'AGENTS.md'));
    assert.ok(checkRootGuidance(tmp).some((e) => e.includes('codex/AGENTS.md') && e.includes('missing relative symlink')));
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
  // The trailer of commit 696a9f98 and five others that this check let through.
  const session = validateCommitMessage('docs: x\n\nClaude-Session: https://claude.ai/code/session_01ABC\n');
  assert.strictEqual(session.length, 1);
  assert.match(session[0], /remove the line/);
  assert.strictEqual(validateCommitMessage('docs: x\n\nhttps://claude.ai/code/session_01ABC\n').length, 1);
  assert.deepStrictEqual(validateCommitMessage('fix: reject the Claude-Session trailer and claude.ai/code/session links\n'), []);
});

test('npm run validate judges the commits of the branch, not only the working tree', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const [name, flag] of [
    ['validate:agent-guidance', '--check-commits origin/develop..HEAD'],
    ['validate:changelog', '--diff-base origin/develop'],
    ['validate:bilingual-docs', '--diff-base origin/develop'],
  ]) {
    assert.ok(scripts[name]?.endsWith(flag), `${name} must end with ${flag}`);
    assert.ok(scripts.validate.split(' && ').includes(`npm run ${name}`), `npm run validate must run ${name}`);
  }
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

test('section pointers match existing headings and ignore prose, fenced code, and out-of-scope files', () => {
  const tmp = makeTempRepo({
    'rules/target.md': [
      '# Anti-loop & verification ceilings',
      '# Existing `literal` *heading*',
      '# API [x].* compatibility',
      '',
    ].join('\n'),
    'skills/example/SKILL.md': [
      '# Skill Home',
      '`../../rules/target.md` §API [x].*',
      '`../../rules/target.md` §Anti-loop & verification',
      '`../../rules/target.md` §Existing literal heading',
      'PDPA §15 is not a file pointer.',
      '```md',
      '`missing.md` §No heading in a fenced example.',
      '```',
      '',
    ].join('\n'),
    'skills/example/references/guide.md': '`SKILL.md` §Skill Home\n',
    'docs/history.md': '`missing.md` §Historical pointer is out of scope.\n',
    'skills/example/comment.sh': '`missing.md` §Shell comments are out of scope.\n',
  });
  try {
    assert.deepStrictEqual(checkSectionPointers(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('section pointers support link, quoted, root-prefixed, wrapped, and continued forms', () => {
  const pointers = [
    '[target.md](../../rules/target.md) §Existing Heading',
    '`../../rules/target.md` § "Quoted Heading"',
    '`${CLAUDE_PLUGIN_ROOT}/rules/target.md` §Plugin Heading',
    '`@/rules/target.md` §Existing Heading',
    '`../../rules/target.md` §API [x].*',
    '`../../rules/target.md` §Existing Heading and §Second Heading',
    '`../../rules/target.md`',
    '§Wrapped Heading',
  ];
  const withHeadings = makeTempRepo({
    'rules/target.md': '# Existing Heading\n# Quoted Heading\n# Plugin Heading\n# Second Heading\n# Wrapped Heading\n# API [x].* compatibility\n',
    'skills/example/guide.md': `${pointers.join('\n')}\n`,
  });
  try {
    assert.deepStrictEqual(checkSectionPointers(withHeadings), []);
  } finally {
    fs.rmSync(withHeadings, { recursive: true, force: true });
  }

  const withoutHeadings = makeTempRepo({
    'rules/target.md': '# Different Heading\n',
    'skills/example/guide.md': `${pointers.join('\n')}\n`,
  });
  try {
    const errors = checkSectionPointers(withoutHeadings);
    assert.strictEqual(errors.length, 8, errors.join('\n'));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:8:')));
    assert.ok(errors.every((error) => error.includes('rules/target.md')));
  } finally {
    fs.rmSync(withoutHeadings, { recursive: true, force: true });
  }
});

// #2578: the policy heading was renamed and its citations in these forms stayed.
test('section pointers without a section sign are compared with the headings of the cited file', () => {
  const pointers = [
    '`@rules/target.md` → *Post-implementation agent gate (SSOT)*',
    '`${CLAUDE_PLUGIN_ROOT}/rules/target.md` (`## Post-implementation agent gate`)',
    '`## Post-implementation agent gate` of `rules/target.md`',
    '`@rules/target.md` 的 `## Post-implementation agent gate`',
  ];
  const errorsFor = (heading) => {
    const tmp = makeTempRepo({
      'rules/target.md': `# Policy\n\n## ${heading}\n`,
      'skills/example/guide.md': `${pointers.join('\n')}\n\`.claude/rules/own.md\` (\`## Consumer heading\`)\n`,
    });
    try {
      return checkSectionPointers(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
  assert.deepStrictEqual(errorsFor('Post-implementation agent gate (SSOT)'), []);
  const errors = errorsFor('Post-implementation review gate');
  assert.deepStrictEqual(errors.map((error) => error.split(':')[1]), ['1', '2', '3', '4'], errors.join('\n'));
  assert.ok(errors.every((error) => error.includes('matches no heading in rules/target.md')), errors.join('\n'));
});

test('section pointer text is compared as literal text, not as a pattern', () => {
  const tmp = makeTempRepo({
    'rules/literal.md': '# API x anything\n',
    'skills/example/guide.md': '`../../rules/literal.md` §API [x].*\n',
  });
  try {
    const errors = checkSectionPointers(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.ok(errors[0].includes("section pointer '§API [x].*'"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('section pointers report missing, headingless, empty, and outside-root targets', () => {
  const tmp = makeTempRepo({
    'rules/empty.md': 'No headings here.\n',
    'skills/example/guide.md': [
      '`../../missing.md` §Missing target',
      '`../../rules/empty.md` §Missing heading',
      '`../../rules/empty.md` §',
      '`../../outside.md` §Outside target',
      '`.claude/rules/private.md` §Consumer-only path',
      'PDPA §15',
    ].join('\n'),
  });
  try {
    const errors = checkSectionPointers(tmp);
    assert.strictEqual(errors.length, 4, errors.join('\n'));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:1:') && error.includes('missing.md')));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:2:') && error.includes('rules/empty.md')));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:3:') && error.includes("section pointer '§'")));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:4:') && error.includes('outside.md')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('section pointer scanning tolerates absent directories and reports unreadable Markdown paths', () => {
  const empty = makeTempRepo();
  try {
    assert.deepStrictEqual(checkSectionPointers(empty), []);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }

  const tmp = makeTempRepo({ 'skills/example/guide.md': '`target.md` §Heading\n' });
  try {
    const cache = {
      list: (dir) => fs.readdirSync(dir, { withFileTypes: true }),
      read: () => { throw new Error('EACCES'); },
    };
    const errors = checkSectionPointers(tmp, cache);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.ok(errors[0].includes('skills/example/guide.md'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('doc claiming --help for a script whose --help exits non-zero fails; a working --help passes', async () => {
  const tmp = makeTempRepo({
    'scripts/bad.js': "console.error('BLOCKED: unknown argument'); process.exitCode = 2;\n",
    'scripts/good.js': "if (process.argv[2] === '--help') console.log('usage');\n",
    'rules/r.md': 'Use `node scripts/bad.js --help` first.\n',
    'docs/d.md': 'Run `scripts/good.js` (`--help` documents flags).\nAlso `scripts/missing.js --help`.\n',
  });
  try {
    const errors = await checkHelpClaimsAsync(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /^rules\/r\.md:1:/);
    assert.match(errors[0], /scripts\/bad\.js/);
    assert.match(errors[0], /add a --help that exits 0 or remove the claim/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateRepoAsync includes the tier, numbered-reference, and help-claim checks', async () => {
  const tmp = makeTempRepo({
    'AGENTS.md': '# Root\n',
    'rules/model-economics.md': TIER_TABLE,
    'agents/code-reviewer.md': agentFile('sonnet', 'high'),
    'agents/fast-worker.md': agentFile('sonnet', 'medium'),
    'agents/security-reviewer.md': agentFile('sonnet', 'high'),
    'skills/c/SKILL.md': 'model-economics rule 3\n',
  }, [['CLAUDE.md', 'AGENTS.md'], ['codex/AGENTS.md', '../AGENTS.md']]);
  try {
    const { errors } = await validateRepoAsync(tmp);
    assert.ok(errors.some((error) => /code-reviewer/.test(error)), errors.join('\n'));
    assert.ok(errors.some((error) => /model-economics rule 3/.test(error)), errors.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateRepoAsync includes section-pointer errors', async () => {
  const tmp = makeTempRepo({
    'AGENTS.md': '# Root\n',
    'rules/section.md': '# Existing heading\n',
    'skills/c/guide.md': '`../../rules/section.md` §Missing heading\n',
  }, [['CLAUDE.md', 'AGENTS.md'], ['codex/AGENTS.md', '../AGENTS.md']]);
  try {
    const { errors } = await validateRepoAsync(tmp);
    assert.ok(errors.some((error) => /section pointer '§Missing heading'/.test(error)), errors.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('repo caches reads per validation and bounds concurrent probes in claim order', async () => {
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
    await validateRepoAsync(tmp);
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
    assert.strictEqual(errors.length, scripts.length + 1);
    assert.deepStrictEqual(await checkHelpClaimsAsync(tmp), errors);
  } finally {
    Object.assign(fs, { readFileSync, readdirSync });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

run('validate-agent-guidance');
