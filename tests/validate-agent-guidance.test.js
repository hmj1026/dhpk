'use strict';

// Separate file by design: owns the contract for
// scripts/ci/validate-agent-guidance.js across isolated temporary repositories.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { validateRepoAsync } = require('../scripts/ci/validate-agent-guidance');

const ROOT = path.join(__dirname, '..');

const ROOT_SYMLINKS = [['CLAUDE.md', 'AGENTS.md'], ['codex/AGENTS.md', '../AGENTS.md']];

// A repository that passes every check unless `files` or `symlinks` break one.
function makeTempRepo(files = {}, symlinks = ROOT_SYMLINKS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agent-guidance-'));
  for (const [rel, content] of Object.entries({ 'AGENTS.md': '# Root\n', ...files })) {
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

async function errorsOf(root, options) {
  return (await validateRepoAsync(root, options)).errors;
}

test('the real repository satisfies validate-agent-guidance', async () => {
  const result = await validateRepoAsync(ROOT);
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
  assert.ok(result.checkedDocs > 0, 'must check at least one guidance doc');
});

test('AGENTS.md exceeding the non-GitNexus line budget fails', async () => {
  const lines = Array.from({ length: 55 }, (_, i) => `- line ${i + 1}`).join('\n');
  const tmp = makeTempRepo(
    { 'AGENTS.md': `<!-- gitnexus:start -->\nignored\n<!-- gitnexus:end -->\n\n${lines}\n` },
  );
  try {
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /exceeds budget of 50/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('missing or non-symlink root guidance entrypoints fail', async () => {
  const tmp = makeTempRepo(
    { 'AGENTS.md': '# Root\n', 'CLAUDE.md': 'copy\n' },
    [['codex/AGENTS.md', 'AGENTS.md']],
  );
  try {
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 2, errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('CLAUDE.md') && e.includes('not a regular file')));
    assert.ok(errors.some((e) => e.includes('codex/AGENTS.md') && e.includes("must be '../AGENTS.md'")));
    fs.unlinkSync(path.join(tmp, 'codex', 'AGENTS.md'));
    assert.ok((await errorsOf(tmp)).some((e) => e.includes('codex/AGENTS.md') && e.includes('missing relative symlink')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('broken relative links, broken anchors, and ignored-dir links fail', async () => {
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
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 3, errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('broken link') && e.includes('docs/nope.md')));
    assert.ok(errors.some((e) => e.includes('broken anchor') && e.includes('#nonexistent')));
    assert.ok(errors.some((e) => e.includes('local-only ignored directory') && e.includes('docs/evidence/report.md')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('anchors after nested fences resolve, and headings inside a fence are not anchors', async () => {
  const tmp = makeTempRepo({
    'AGENTS.md': '[real](docs/target.md#real-heading)\n[fenced](docs/target.md#fenced-heading)\n[late](docs/target.md#late-fenced)\n',
    'docs/target.md': [
      '````md', '~~~', '```', '# Fenced Heading', '````', '# Real Heading',
      '~~~', '~~~js', '# Late Fenced', '~~~', '',
    ].join('\n'),
  });
  try {
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 2, errors.join('\n'));
    assert.match(errors[0], /broken anchor .*#fenced-heading/);
    assert.match(errors[1], /broken anchor .*#late-fenced/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('docs/superpowers directory fails the storage boundary check', async () => {
  const tmp = makeTempRepo({ 'docs/superpowers/plans/p.md': '# plan\n' });
  try {
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /docs\/superpowers/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unclassified installer test suite fails classification check', async () => {
  const tmp = makeTempRepo({
    'tests/_lib/macos-installer-files.js': "module.exports = { MACOS_INSTALLER_FILES: [], LINUX_ONLY_INSTALLER_FILES: [] };\n",
    'tests/install-new-host.test.js': "'use strict';\n",
  });
  try {
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /tests\/install-new-host\.test\.js/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a malformed installer manifest is a validation error and leaves no module cache entry', async () => {
  for (const source of ['module.exports = {', "throw new Error('boom');\n", 'module.exports = null;\n', 'module.exports = { MACOS_INSTALLER_FILES: 1 };\n']) {
    const tmp = makeTempRepo({ 'tests/_lib/macos-installer-files.js': source });
    try {
      const manifest = fs.realpathSync(path.join(tmp, 'tests/_lib/macos-installer-files.js'));
      const errors = await errorsOf(tmp);
      assert.strictEqual(errors.length, 1, errors.join('\n'));
      assert.match(errors[0], /^tests\/_lib\/macos-installer-files\.js: unable to load/);
      assert.strictEqual(require.cache[manifest], undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('commit attribution guardrail rejects trailers and agent attribution lines', async () => {
  const tmp = makeTempRepo();
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: tmp, encoding: 'utf8' });
  const commitErrors = async (message) => {
    git('commit', '-q', '--allow-empty', '--cleanup=verbatim', '-m', message);
    return errorsOf(tmp, { commitRange: 'HEAD~1..HEAD' });
  };
  try {
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'chore: base');
    assert.deepStrictEqual((await commitErrors('fix: handle empty receipt\n\nNormal explanation.\n')), []);
    assert.strictEqual((await commitErrors('feat: x\n\nCo-authored-by: Bot <bot@example.com>\n')).length, 1);
    assert.strictEqual((await commitErrors('feat: x\n\nSigned-off-by: Bot <bot@example.com>\n')).length, 1);
    assert.strictEqual((await commitErrors('feat: x\n\nGenerated-by: AI\n')).length, 1);
    assert.strictEqual((await commitErrors('feat: x\n\nGenerated with Claude Code\n')).length, 1);
    // The trailer of commit 696a9f98 and five others that this check let through.
    const session = await commitErrors('docs: x\n\nClaude-Session: https://claude.ai/code/session_01ABC\n');
    assert.strictEqual(session.length, 1);
    assert.match(session[0], /^commit [0-9a-f]{10}: .*remove the line/);
    assert.strictEqual((await commitErrors('docs: x\n\nhttps://claude.ai/code/session_01ABC\n')).length, 1);
    assert.deepStrictEqual((await commitErrors('fix: reject the Claude-Session trailer and claude.ai/code/session links\n')), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

test('tier table rows that match agent frontmatter pass, and roles without an agent file are skipped', async () => {
  const tmp = makeTempRepo({
    'rules/model-economics.md': TIER_TABLE,
    'agents/code-reviewer.md': agentFile('sonnet', 'medium'),
    'agents/fast-worker.md': agentFile('sonnet', 'medium'),
    'agents/security-reviewer.md': agentFile('sonnet', 'high'),
  });
  try {
    assert.deepStrictEqual(await errorsOf(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tier table row that disagrees with agent frontmatter fails and names the fix', async () => {
  const tmp = makeTempRepo({
    'rules/model-economics.md': TIER_TABLE,
    'agents/code-reviewer.md': agentFile('sonnet', 'high'),
    'agents/fast-worker.md': agentFile('sonnet', 'medium'),
    'agents/security-reviewer.md': agentFile('sonnet', 'high'),
  });
  try {
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /code-reviewer/);
    assert.match(errors[0], /sonnet @ medium/);
    assert.match(errors[0], /sonnet @ high/);
    assert.match(errors[0], /update the row in rules\/model-economics\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('numbered rule cross-references to a rule file fail and name the fix', async () => {
  const tmp = makeTempRepo({
    'rules/model-economics.md': '# Model Economics\n',
    'scripts/hooks/a.sh': 'echo "(model-economics rule 7)"\n',
    'agents/b.md': 'per `rules/model-economics.md` rule 6.\n',
    'skills/c/SKILL.md': 'see model-economics "Raise effort before changing roles"\n',
  });
  try {
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 2, errors.join('\n'));
    assert.ok(errors.some((error) => error.startsWith('scripts/hooks/a.sh:1:')), errors.join('\n'));
    assert.ok(errors.some((error) => error.startsWith('agents/b.md:1:')), errors.join('\n'));
    assert.match(errors[0], /cite the rule title instead of its number/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('section pointers match existing headings and ignore prose, fenced code, and out-of-scope files', async () => {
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
    assert.deepStrictEqual(await errorsOf(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('section pointers support link, quoted, root-prefixed, wrapped, and continued forms', async () => {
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
    assert.deepStrictEqual(await errorsOf(withHeadings), []);
  } finally {
    fs.rmSync(withHeadings, { recursive: true, force: true });
  }

  const withoutHeadings = makeTempRepo({
    'rules/target.md': '# Different Heading\n',
    'skills/example/guide.md': `${pointers.join('\n')}\n`,
  });
  try {
    const errors = await errorsOf(withoutHeadings);
    assert.strictEqual(errors.length, 8, errors.join('\n'));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:8:')));
    assert.ok(errors.every((error) => error.includes('rules/target.md')));
  } finally {
    fs.rmSync(withoutHeadings, { recursive: true, force: true });
  }
});

// #2578: the policy heading was renamed and its citations in these forms stayed.
test('section pointers without a section sign are compared with the headings of the cited file', async () => {
  const pointers = [
    '`@rules/target.md` → *Post-implementation agent gate (SSOT)*',
    '`${CLAUDE_PLUGIN_ROOT}/rules/target.md` (`## Post-implementation agent gate`)',
    '`## Post-implementation agent gate` of `rules/target.md`',
    '`@rules/target.md` 的 `## Post-implementation agent gate`',
  ];
  const errorsFor = async (heading) => {
    const tmp = makeTempRepo({
      'rules/target.md': `# Policy\n\n## ${heading}\n`,
      'skills/example/guide.md': `${pointers.join('\n')}\n\`.claude/rules/own.md\` (\`## Consumer heading\`)\n`,
    });
    try {
      return await errorsOf(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
  assert.deepStrictEqual(await errorsFor('Post-implementation agent gate (SSOT)'), []);
  const errors = await errorsFor('Post-implementation review gate');
  assert.deepStrictEqual(errors.map((error) => error.split(':')[1]), ['1', '2', '3', '4'], errors.join('\n'));
  assert.ok(errors.every((error) => error.includes('matches no heading in rules/target.md')), errors.join('\n'));
});

test('section pointer text is compared as literal text, not as a pattern', async () => {
  const tmp = makeTempRepo({
    'rules/literal.md': '# API x anything\n',
    'skills/example/guide.md': '`../../rules/literal.md` §API [x].*\n',
  });
  try {
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.ok(errors[0].includes("section pointer '§API [x].*'"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('section pointers report missing, headingless, empty, and outside-root targets', async () => {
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
    const errors = await errorsOf(tmp);
    assert.strictEqual(errors.length, 4, errors.join('\n'));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:1:') && error.includes('missing.md')));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:2:') && error.includes('rules/empty.md')));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:3:') && error.includes("section pointer '§'")));
    assert.ok(errors.some((error) => error.startsWith('skills/example/guide.md:4:') && error.includes('outside.md')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('section pointer scanning tolerates absent directories and reports unreadable Markdown paths', async () => {
  const empty = makeTempRepo();
  try {
    assert.deepStrictEqual(await errorsOf(empty), []);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }

  const tmp = makeTempRepo({ 'skills/example/guide.md': '`target.md` §Heading\n' });
  const { readFileSync } = fs;
  try {
    fs.readFileSync = (name, ...args) => {
      if (name === path.join(tmp, 'skills/example/guide.md')) throw new Error('EACCES');
      return readFileSync(name, ...args);
    };
    const errors = await errorsOf(tmp);
    assert.deepStrictEqual(errors, ['skills/example/guide.md: unable to read file: EACCES']);
  } finally {
    fs.readFileSync = readFileSync;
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
    const errors = await errorsOf(tmp);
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
  });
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
  });
  try {
    const { errors } = await validateRepoAsync(tmp);
    assert.ok(errors.some((error) => /section pointer '§Missing heading'/.test(error)), errors.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('repo caches reads per validation and bounds concurrent probes in claim order', async () => {
  const tmp = makeTempRepo();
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
    const probeHelp = async (script) => {
      calls++;
      peak = Math.max(peak, ++active);
      if (script === scripts[0]) await new Promise((resolve) => setImmediate(resolve));
      active--;
      return false;
    };
    const errors = await errorsOf(tmp, { probeHelp });
    assert.strictEqual(calls, scripts.length);
    assert.ok(peak > 1 && peak <= 8);
    assert.strictEqual(errors.length, scripts.length + 1);
    assert.deepStrictEqual(await errorsOf(tmp), errors);
  } finally {
    Object.assign(fs, { readFileSync, readdirSync });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

run('validate-agent-guidance');
