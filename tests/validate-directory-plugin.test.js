'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { validateDirectoryPlugin } = require('../scripts/ci/validate-directory-plugin');
const { selectRuntimeFiles, BUILD_ONLY_FILES } = require('../scripts/lib/directory-plugin-runtime');
const { checkDirectoryPlugin } = require('../scripts/lib/publication-conformance');
const { rewriteNestedSkillMentions } = require('../scripts/lib/package-reduction');

// --- validate directory plugin ---

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'ci', 'validate-directory-plugin.js');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function validDirectoryFiles(overrides = {}) {
  const base = {
    '.claude-plugin/plugin.json': JSON.stringify({
      name: 'dhpk-lite',
      version: PKG_VERSION,
      description: 'Instruction-only DHPK directory plugin.',
      homepage: 'https://github.com/hmj1026/dhpk',
      repository: 'https://github.com/hmj1026/dhpk',
      bugs: 'https://github.com/hmj1026/dhpk/issues',
      agents: ['./agents/code-reviewer.md'],
    }, null, 2),
    LICENSE: 'MIT\n',
    'README.md': [
      '# dhpk-lite',
      '',
      'Instruction-only Directory Plugin for Claude Code without hooks, scripts, or userConfig.',
      'It ships all 17 workflow skills (including Manual Procedures with mode: manual) and omits',
      'cli-worker, cli-reasoner, cli-reviewer, codex-worker, codex-reasoner, codex-reviewer, agy-worker. Do not enable both dhpk and dhpk-lite together.',
      'Install the Full Plugin from the Repository Marketplace with /plugin marketplace add hmj1026/dhpk',
      'and /plugin install dhpk@dhpk.',
      '',
      '## What `dhpk-lite` runs and sends',
      '',
      'Claude runs local git, gh, and project commands only on request. No data goes elsewhere.',
      '',
    ].join('\n'),
    'skill-next-map.json': JSON.stringify({
      schema: 'dhpk.skill-next-map.v1',
      skills: {
        'code-trace': { invocationClass: 'implicit-eligible' },
      },
    }, null, 2),
    'skills/code-trace/SKILL.md': [
      '---',
      'name: code-trace',
      'description: "Trace code flows."',
      '---',
      '# Code Trace',
      'Use `dhpk-lite:code-reviewer` and see [next map](../../skill-next-map.json).',
      '',
    ].join('\n'),
    'agents/code-reviewer.md': [
      '---',
      'name: code-reviewer',
      'description: "Review code."',
      'model: sonnet',
      'tools: Read, Grep, Glob',
      '---',
      '# Code Reviewer',
      '',
    ].join('\n'),
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null) delete base[k];
    else base[k] = v;
  }
  return base;
}

function withDir(overrides, fn) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-dir-gate-'));
  try {
    writeFiles(temp, validDirectoryFiles(overrides));
    return fn(temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

test('conformant Directory Plugin passes with no errors', () => {
  withDir({}, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, true, JSON.stringify(res.errors));
    assert.deepStrictEqual(res.errors, []);
  });
});

test('disallowed file extension fails and names file and rule', () => {
  for (const [file, body] of [
    ['templates/sample.example', '{}'],
    ['skills/code-trace/icon.svg', '<svg/>'],
    ['helper.js', 'module.exports = 1;\n'],
  ]) {
    withDir({ [file]: body }, (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
      assert.strictEqual(res.ok, false, file);
      assert.ok(res.errors.some((e) => e.file === file && e.rule === 'allowed-file-type'), JSON.stringify(res.errors));
    });
  }
});

test('shebang file fails and names file and rule', () => {
  for (const [file, body] of [
    ['skills/code-trace/references/run.txt', '#!/bin/sh\necho hi\n'],
    ['skills/code-trace/references/bom.md', '\uFEFF#!/usr/bin/env node\n'],
  ]) {
    withDir({ [file]: body }, (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
      assert.strictEqual(res.ok, false, file);
      assert.ok(res.errors.some((e) => e.file === file && e.rule === 'no-shebang'), JSON.stringify(res.errors));
    });
  }
});

test('forbidden paths fail and name file and rule', () => {
  for (const file of [
    'hooks/hooks.json',
    'hooks.json',
    '.mcp.json',
    '.lsp.json',
    'monitors.json',
    'agents/INDEX.md',
    'bin/tool.txt',
    'scripts/helper.txt',
    'manifests/m.json',
    'skills/code-trace/scripts/run.md',
  ]) {
    withDir({ [file]: 'content\n' }, (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
      assert.strictEqual(res.ok, false, file);
      assert.ok(res.errors.some((e) => e.file === file && e.rule === 'forbidden-path'), JSON.stringify(res.errors));
    });
  }
});

test('omitted external CLI agents fail while admitted manual-procedure skills pass', () => {
  withDir({ 'skills/flow-guide/SKILL.md': '---\nname: flow-guide\ndescription: "Router"\n---\n' }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, true, JSON.stringify(res.errors));
  });
  for (const name of ['cli-worker', 'codex-worker', 'cli-reviewer', 'codex-reviewer']) {
    withDir({ [`agents/${name}.md`]: `---\nname: ${name}\ndescription: "Worker"\n---\n` }, (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
      assert.strictEqual(res.ok, false);
      assert.ok(res.errors.some((e) => e.file === `agents/${name}.md` && e.rule === 'omitted-agent'), JSON.stringify(res.errors));
    });
  }
});

test('nested SKILL.md or REFERENCE.md carrying frontmatter fails no-nested-skill-md', () => {
  withDir({ 'skills/code-trace/references/sub/SKILL.md': '# Nested Skill\n' }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skills/code-trace/references/sub/SKILL.md' && e.rule === 'no-nested-skill-md'), JSON.stringify(res.errors));
  });
  withDir({ 'skills/code-trace/references/sub/REFERENCE.md': '---\nname: sub\ndescription: "Sub"\n---\n# Nested\n' }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skills/code-trace/references/sub/REFERENCE.md' && e.rule === 'no-nested-skill-md'), JSON.stringify(res.errors));
  });
  withDir({ 'skills/code-trace/references/sub/REFERENCE.md': '# Nested\n' }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, true, JSON.stringify(res.errors));
  });
});

test('disallowed skill frontmatter keys fail and name file and rule', () => {
  for (const extra of [
    'allowed-tools: Read',
    'argument-hint: "<id>"',
    'disable-model-invocation: true',
    'context: fork',
    'metadata:\n  dhpk-invocation-class: implicit-eligible',
  ]) {
    const content = `---\nname: code-trace\ndescription: "Trace"\n${extra}\n---\n# Body\n`;
    withDir({ 'skills/code-trace/SKILL.md': content }, (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
      assert.strictEqual(res.ok, false, extra);
      assert.ok(res.errors.some((e) => e.file === 'skills/code-trace/SKILL.md' && e.rule === 'skill-frontmatter'), JSON.stringify(res.errors));
    });
  }
});

test('disallowed agent frontmatter keys or block scalars fail and name file and rule', () => {
  for (const content of [
    '---\nname: code-reviewer\ndescription: "Review"\nmodel: sonnet\ntools: Read\neffort: medium\n---\n',
    '---\nname: code-reviewer\ndescription: "Review"\nmodel: sonnet\ntools: Read\nskills: ["tdd-workflow"]\n---\n',
    '---\nname: code-reviewer\ndescription: >-\n  Multi line\nmodel: sonnet\ntools: Read\n---\n',
  ]) {
    withDir({ 'agents/code-reviewer.md': content }, (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
      assert.strictEqual(res.ok, false, content);
      assert.ok(res.errors.some((e) => e.file === 'agents/code-reviewer.md' && e.rule === 'agent-frontmatter'), JSON.stringify(res.errors));
    });
  }
});

test('unrewritten dhpk: namespace or $skill-name token fails and names file and rule', () => {
  const md = '---\nname: code-trace\ndescription: "Trace"\n---\nUse `dhpk:code-reviewer`.\n';
  withDir({ 'skills/code-trace/SKILL.md': md }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skills/code-trace/SKILL.md' && e.rule === 'namespace-rewrite'), JSON.stringify(res.errors));
  });
  const dollarMd = '---\nname: code-trace\ndescription: "Trace"\n---\nUse `$flow-drive`.\n';
  withDir({ 'skills/code-trace/SKILL.md': dollarMd }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skills/code-trace/SKILL.md' && e.rule === 'namespace-rewrite' && e.message.includes('$flow-drive')), JSON.stringify(res.errors));
  });
});

test('manifest userConfig, wrong name, or version mismatch fails with manifest-contract rule', () => {
  const baseManifest = JSON.parse(validDirectoryFiles()['.claude-plugin/plugin.json']);
  for (const mut of [
    (m) => { m.name = 'dhpk'; },
    (m) => { m.version = '0.0.1'; },
    (m) => { m.userConfig = { hook_profile: { type: 'string' } }; },
    (m) => { m.hooks = './hooks/hooks.json'; },
    (m) => { delete m.bugs; },
    (m) => { m.icon = './.claude-plugin/icon.png'; },
  ]) {
    const m = JSON.parse(JSON.stringify(baseManifest));
    mut(m);
    withDir({ '.claude-plugin/plugin.json': JSON.stringify(m) }, (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
      assert.strictEqual(res.ok, false);
      assert.ok(res.errors.some((e) => e.file === '.claude-plugin/plugin.json' && e.rule === 'manifest-contract'), JSON.stringify(res.errors));
    });
  }
});

test('missing skill-next-map.json or broken skill-next-map reference fails and names file and rule', () => {
  withDir({ 'skill-next-map.json': null }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skill-next-map.json' && e.rule === 'skill-next-map'), JSON.stringify(res.errors));
  });
  const brokenRef = '---\nname: code-trace\ndescription: "Trace"\n---\nSee `skills/flow-guide/references/skill-next-map.json`.\n';
  withDir({ 'skills/code-trace/SKILL.md': brokenRef }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skills/code-trace/SKILL.md' && e.rule === 'skill-next-map'), JSON.stringify(res.errors));
  });
});

test('references to omitted agents emit warnings without failing CLI', () => {
  const body = '---\nname: code-trace\ndescription: "Trace"\n---\nDelegate to `codex-worker` or `agy-worker`.\n';
  const jsonFile = JSON.stringify({ agent: 'codex-reasoner' });
  withDir({
    'skills/code-trace/SKILL.md': body,
    'skills/code-trace/references/routing.json': jsonFile,
  }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, true, JSON.stringify(res.errors));
    assert.ok(res.warnings.some((w) => w.file === 'skills/code-trace/SKILL.md' && w.target === 'codex-worker'), JSON.stringify(res.warnings));
    assert.ok(res.warnings.some((w) => w.file === 'skills/code-trace/SKILL.md' && w.target === 'agy-worker'), JSON.stringify(res.warnings));
    assert.ok(res.warnings.some((w) => w.file === 'skills/code-trace/references/routing.json' && w.target === 'codex-reasoner' && w.rule === 'omitted-reference'), JSON.stringify(res.warnings));

    const cli = spawnSync(process.execPath, [CLI, '--dir', dir, '--version', PKG_VERSION], { encoding: 'utf8' });
    assert.strictEqual(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
    assert.match(cli.stdout + cli.stderr, /WARN.*codex-worker/);
    assert.match(cli.stdout, /omitted-reference: 3/);
  });
});

test('kept-skill text naming a removed scripts/ path fails validation with removed-script-reference', () => {
  const body = [
    '---',
    'name: code-trace',
    'description: "Trace"',
    '---',
    'Run `node ${CLAUDE_SKILL_DIR}/scripts/risk-analyze.js` or `scripts/verify-runner.js`.',
    '',
  ].join('\n');
  withDir({ 'skills/code-trace/SKILL.md': body }, (dir) => {
    // No Full Plugin tree to compare against: every scripts/ reference is an error.
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION, fullPluginDir: path.join(dir, 'no-full-plugin') });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skills/code-trace/SKILL.md' && e.rule === 'removed-script-reference' && e.message.includes('scripts/risk-analyze.js')), JSON.stringify(res.errors));
    assert.ok(res.errors.some((e) => e.file === 'skills/code-trace/SKILL.md' && e.rule === 'removed-script-reference' && e.message.includes('scripts/verify-runner.js')), JSON.stringify(res.errors));
  });
});

test('a command or pointer to an unshipped script fails with unshipped-script-command', () => {
  const body = [
    '---',
    'name: code-trace',
    'description: "Trace"',
    '---',
    'bash "references/manual-procedure.md (release-runner.sh)" prepare',
    '',
    '```bash',
    'node "packaged-verify-runner.js" $ARGUMENTS',
    'python3 "$SCRIPTS/prepare_dev_scope.py"',
    '```',
    '',
  ].join('\n');
  withDir({ 'skills/code-trace/SKILL.md': body }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    const hits = res.errors.filter((e) => e.file === 'skills/code-trace/SKILL.md' && e.rule === 'unshipped-script-command');
    for (const target of ['references/manual-procedure.md (release-runner.sh)', 'packaged-verify-runner.js', '$SCRIPTS/prepare_dev_scope.py']) {
      assert.ok(hits.some((e) => e.target === target), `${target}: ${JSON.stringify(res.errors)}`);
    }
  });
});

test('a script name in prose and a not-shipped note pass the unshipped-script-command rule', () => {
  const body = [
    '---',
    'name: code-trace',
    'description: "Trace"',
    '---',
    'If `release-runner.sh` is absent, use the fallback.',
    'See references/manual-procedure.md (Stage 2) for detail.',
    '> Not shipped in the Directory Plugin: `verify-runner.js`. Report this step as `NOT_RUN` and use the documented fallback.',
    '',
  ].join('\n');
  withDir({ 'skills/code-trace/SKILL.md': body }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, true, JSON.stringify(res.errors));
  });
});

test('README without the runs-and-sends disclosure fails readme-contract', () => {
  const readme = validDirectoryFiles()['README.md'].replace(/## What `dhpk-lite` runs and sends[\s\S]*$/, '');
  withDir({ 'README.md': readme }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.ok(res.errors.some((e) => e.rule === 'readme-contract' && e.message.includes('runs and sends')), JSON.stringify(res.errors));
  });
});

test('removed-script error names only paths the Full Plugin ships and the Directory Plugin removed', () => {
  const body = [
    '---',
    'name: code-trace',
    'description: "Trace"',
    '---',
    'Run `scripts/risk-analyze.js`, then the consumer `scripts/verify-runner.js`.',
    '',
  ].join('\n');
  const full = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-full-plugin-'));
  try {
    writeFiles(full, { 'skills/code-trace/scripts/risk-analyze.js': '// stub\n' });
    withDir({ 'skills/code-trace/SKILL.md': body }, (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION, fullPluginDir: full });
      assert.strictEqual(res.ok, false);
      const scriptErrors = res.errors.filter((e) => e.rule === 'removed-script-reference');
      assert.deepStrictEqual(scriptErrors.map((e) => e.target), ['scripts/risk-analyze.js'], JSON.stringify(scriptErrors));
    });
  } finally {
    fs.rmSync(full, { recursive: true, force: true });
  }
});

test('a consumer-project script path is never a removed-script reference', () => {
  const body = [
    '---',
    'name: code-trace',
    'description: "Trace"',
    '---',
    'Run `node $PROJECT_DIR/scripts/verify-runner.js`, then `scripts/risk-analyze.js` and `$PROJECT_DIR/.claude/scripts/old.sh`.',
    '',
  ].join('\n');
  withDir({ 'skills/code-trace/SKILL.md': body }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION, fullPluginDir: path.join(dir, 'no-full-plugin') });
    const targets = res.errors.filter((e) => e.rule === 'removed-script-reference').map((e) => e.target);
    assert.deepStrictEqual(targets, ['scripts/risk-analyze.js', 'scripts/old.sh'], JSON.stringify(res.errors));
  });
});

test('CLI fails with removed-script-reference and emits omitted-reference warning count when both appear', () => {
  const body = '---\nname: code-trace\ndescription: "Trace"\n---\nUse codex-worker and `scripts/ci/_lib/frontmatter.js`.\n';
  withDir({ 'skills/code-trace/SKILL.md': body }, (dir) => {
    const cli = spawnSync(process.execPath, [CLI, '--dir', dir, '--version', PKG_VERSION], { encoding: 'utf8' });
    assert.strictEqual(cli.status, 1, `${cli.stdout}\n${cli.stderr}`);
    assert.match(cli.stderr, /FAIL \[validate-directory-plugin\] skills\/code-trace\/SKILL\.md \(removed-script-reference\)/);
    assert.match(cli.stderr, /WARN \[validate-directory-plugin\] skills\/code-trace\/SKILL\.md \(omitted-reference\)/);
  });
});

test('skill name mismatching its directory fails skill-frontmatter', () => {
  withDir({
    'skills/wrong-dir/SKILL.md': '---\nname: other-name\ndescription: "Mismatch"\n---\n',
  }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skills/wrong-dir/SKILL.md' && e.rule === 'skill-frontmatter'), JSON.stringify(res.errors));
  });
});

test('shipped skill missing from DIRECTORY_SKILL_NAMES fails skill-allowlist', () => {
  withDir({
    'skills/new-skill/SKILL.md': '---\nname: new-skill\ndescription: "New."\n---\n# New\n',
  }, (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.ok(res.errors.some((e) => e.file === 'skills/new-skill/SKILL.md' && e.rule === 'skill-allowlist'), JSON.stringify(res.errors));
  });
});

function extraFilesToReach(totalCount) {
  const baseCount = Object.keys(validDirectoryFiles()).length;
  const extras = {};
  for (let i = baseCount; i < totalCount; i += 1) {
    extras[`skills/code-trace/references/pad-${i}.txt`] = 'ok\n';
  }
  return extras;
}

test('PASS summary shows file count with limit and omits headroom warning above threshold', () => {
  withDir(extraFilesToReach(503), (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, true, JSON.stringify(res.errors));
    assert.strictEqual(res.warnings.filter((w) => w.rule === 'file-budget-headroom').length, 0);

    const cli = spawnSync(process.execPath, [CLI, '--dir', dir, '--version', PKG_VERSION], { encoding: 'utf8' });
    assert.strictEqual(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
    assert.match(cli.stdout, /PASS \[validate-directory-plugin\]: 503\/512 files verified, 0 errors, 0 warning\(s\)/);
  });
});

test('low headroom at or below threshold emits one file-budget-headroom warning without failing', () => {
  for (const [count, expectedHeadroom] of [[504, 8], [512, 0]]) {
    withDir(extraFilesToReach(count), (dir) => {
      const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
      assert.strictEqual(res.ok, true, JSON.stringify(res.errors));
      assert.deepStrictEqual(res.errors, []);
      const headroomWarnings = res.warnings.filter((w) => w.rule === 'file-budget-headroom');
      assert.strictEqual(headroomWarnings.length, 1, JSON.stringify(res.warnings));
      assert.strictEqual(headroomWarnings[0].file, '.');
      assert.ok(headroomWarnings[0].message.includes(String(count)), headroomWarnings[0].message);
      assert.ok(headroomWarnings[0].message.includes('512'), headroomWarnings[0].message);
      assert.ok(headroomWarnings[0].message.includes(String(expectedHeadroom)), headroomWarnings[0].message);

      const cli = spawnSync(process.execPath, [CLI, '--dir', dir, '--version', PKG_VERSION], { encoding: 'utf8' });
      assert.strictEqual(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
      assert.match(cli.stderr, /WARN \[validate-directory-plugin\] \. \(file-budget-headroom\):/);
      assert.match(cli.stdout, new RegExp(`PASS \\[validate-directory-plugin\\]: ${count}/512 files verified, 0 errors, 1 warning\\(s\\) \\(file-budget-headroom: 1\\)`));
    });
  }
});

test('exceeding 512 files fails with file-budget and names the remedy', () => {
  withDir(extraFilesToReach(513), (dir) => {
    const res = validateDirectoryPlugin(dir, { version: PKG_VERSION });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.warnings.filter((w) => w.rule === 'file-budget-headroom').length, 0);
    const budgetErrors = res.errors.filter((e) => e.rule === 'file-budget');
    assert.strictEqual(budgetErrors.length, 1, JSON.stringify(res.errors));
    assert.ok(budgetErrors[0].message.includes('513'), budgetErrors[0].message);
    assert.ok(budgetErrors[0].message.includes('512'), budgetErrors[0].message);
    assert.match(budgetErrors[0].message, /reduce the file count/i);
    assert.match(budgetErrors[0].message, /sharing one reference file between modes/i);
  });
});

// --- directory plugin runtime ---

const REPO = path.resolve(__dirname, '..');

const entry = (text) => ({ content: Buffer.from(text), mode: 0o644 });
const tree = (paths) => new Map(paths.map((file) => [file, entry(file)]));
const selected = (paths) => [...selectRuntimeFiles(tree(paths)).keys()].sort();

test('both Claude packages retain the three compatibility libraries without static callers', () => {
  const libs = ['flow-handoff-contract', 'partial-writer-handoff', 'runner-utils']
    .map((name) => `scripts/lib/${name}.js`);
  assert.deepStrictEqual(selected(libs), libs);
});

test('comments and strings do not create runtime dependencies', () => {
  const files = tree(['scripts/lib/x.js', 'scripts/lib/y.js', 'scripts/lib/z.js']);
  files.set('scripts/hooks/a.js', entry(`// require('../lib/x')
    /* require('../lib/y') */
    "require('../lib/z')"`));
  assert.deepStrictEqual([...selectRuntimeFiles(files).keys()], ['scripts/hooks/a.js']);
});

test('shell roots include direct and joined paths and their dependencies', () => {
  const files = tree(['scripts/lib/x.js', 'scripts/lib/y.js', 'scripts/lib/joined.js', 'scripts/lib/dep.js']);
  files.set('scripts/lib/direct.js', entry("require('./dep')"));
  files.set('scripts/hooks/a.sh', entry(`
    # node scripts/lib/y.js
    node skills/a/scripts/lib/x.js
    node scripts/lib/missing.js
    node "$root/scripts/lib/direct.js"
    require(path.join(root, 'scripts', 'lib', 'joined.js'))`));
  assert.deepStrictEqual([...selectRuntimeFiles(files).keys()].sort(), [
    'scripts/hooks/a.sh', 'scripts/lib/dep.js', 'scripts/lib/direct.js', 'scripts/lib/joined.js',
  ]);
});

test('only the flow runtime loader may use non-literal requires', () => {
  const files = new Map([['skills/flow-guide/scripts/_lib/runtime-loader.js', entry('require(target)')]]);
  assert.strictEqual(selectRuntimeFiles(files).size, 1);
  files.set('scripts/hooks/a.js', entry('require(target)'));
  assert.throws(() => selectRuntimeFiles(files), /scripts\/hooks\/a.js.*not a string literal/);
  files.set('scripts/hooks/a.js', entry("require('../lib/missing')"));
  assert.throws(() => selectRuntimeFiles(files), /scripts\/hooks\/a.js.*missing/);
});

test('runtime directories and hook scripts are kept, while unreferenced scripts/lib modules are dropped', () => {
  const kept = ['skills/a/SKILL.md', 'agents/a.md', 'hooks/hooks.json', 'scripts/hooks/a.sh', 'manifests/m.json'];
  assert.deepStrictEqual(selected([...kept, 'scripts/lib/unreferenced-ci-tool.js']), [...kept].sort());
});

test('docs, CI, release, and maintainer files are dropped', () => {
  const dropped = ['docs/a.md', 'docs/adr/0001.md', 'scripts/ci/gen.js', 'scripts/release/prepare.js', 'scripts/maintainer/x.js', 'scripts/validate/v.js'];
  assert.deepStrictEqual(selected(['skills/a/SKILL.md', ...dropped]), ['skills/a/SKILL.md']);
});

test('the shared CI library that runtime scripts require is kept', () => {
  assert.deepStrictEqual(selected(['scripts/ci/_lib/frontmatter.js', 'scripts/ci/gen.js']), ['scripts/ci/_lib/frontmatter.js']);
});

test('per-skill build metadata, OpenAI listing metadata, and eval fixtures are dropped', () => {
  const dropped = [
    'skills/a/distribution.yaml', 'skills/a/references/b/distribution.yaml', 'skills/a/agents/openai.yaml',
    'skills/a/evals/evals.json', 'skills/a/references/b/evals/x/fixture.sh', 'skills/a/scripts/check-golden.sh',
  ];
  assert.deepStrictEqual(selected(['skills/a/SKILL.md', 'skills/a/scripts/run.sh', ...dropped]), ['skills/a/SKILL.md', 'skills/a/scripts/run.sh']);
});

test('build-only libraries and manifests are dropped while required runtime ones are kept', () => {
  const files = new Map([
    ['scripts/hooks/entry.js', entry("require('../lib/dispatch-config')")],
    ['scripts/lib/dispatch-config.js', entry('module.exports = {}')],
    ['scripts/lib/new-ci-only-module.js', entry('module.exports = {}')],
    ['scripts/lib/publication-conformance.js', entry('module.exports = {}')],
    ['manifests/skill-resources.json', entry('{}')],
    ['manifests/host-profiles.json', entry('{}')],
    ['scripts/dhpk-install.js', entry('')],
    ['scripts/hooks/entry.sh', entry('')],
  ]);
  assert.deepStrictEqual(
    [...selectRuntimeFiles(files).keys()].sort(),
    ['manifests/host-profiles.json', 'scripts/hooks/entry.js', 'scripts/hooks/entry.sh', 'scripts/lib/dispatch-config.js'],
  );
});

test('a Full Plugin runtime entry keeps its transitive local dependencies', () => {
  const script = 'scripts/claude-duplicate-remediation.js';
  const helper = 'scripts/lib/host-observation.js';
  const dependency = 'scripts/lib/publication-conformance.js';
  const files = new Map([
    [script, entry("require('./lib/host-observation')")],
    [helper, entry("require('./publication-conformance')")],
    [dependency, entry('module.exports = {}')],
    ['scripts/lib/release-rehearsal.js', entry('module.exports = {}')],
  ]);

  assert.deepStrictEqual([...selectRuntimeFiles(files).keys()], [script, helper, dependency]);
});

test('a Full Plugin runtime entry reports an unresolved local dependency during selection', () => {
  const script = 'scripts/claude-duplicate-remediation.js';
  const files = new Map([[script, entry("require('./lib/missing-runtime')")]]);
  assert.throws(() => selectRuntimeFiles(files), /claude-duplicate-remediation\.js requires \.\/lib\/missing-runtime/);
});

test('stack skills leave the core selection and map to top-level dhpk-stacks skills', () => {
  const { stackSkillDestination } = require('../scripts/lib/directory-plugin-runtime');
  const stack = ['skills/flow-drive/references/swift/SKILL.md', 'skills/flow-drive/references/js-static-checks/scripts/a.js'];
  const kept = ['skills/flow-drive/SKILL.md', 'skills/flow-drive/references/vue-2-notes/SKILL.md'];
  assert.deepStrictEqual(selected([...stack, ...kept]), [...kept].sort());
  assert.deepStrictEqual(stack.map(stackSkillDestination), ['skills/swift/SKILL.md', 'skills/js-static-checks/scripts/a.js']);
  assert.deepStrictEqual(kept.map(stackSkillDestination), [null, null]);
  assert.strictEqual(stackSkillDestination('skills/flow-drive/references/swift/distribution.yaml'), null);
});

// A dropped module that a shipped script still requires would crash at runtime.
test('every relative require in the committed Full Plugin resolves inside the package', () => {
  const root = path.join(__dirname, '..', 'dist', 'claude-marketplace', 'package');
  const files = new Set();
  const visit = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(full); else files.add(path.relative(root, full).split(path.sep).join('/'));
  });
  visit(root);
  const missing = [];
  for (const file of files) {
    if (!/\.(?:js|cjs)$/.test(file)) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [, spec] of text.matchAll(/require\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g)) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
      if (![base, `${base}.js`, `${base}.json`, `${base}.cjs`, `${base}/index.js`].some((candidate) => files.has(candidate))) missing.push(`${file} -> ${spec}`);
    }
  }
  assert.deepStrictEqual(missing, []);
});

test('every dhpk-install library module is excluded by default', () => {
  const library = path.join(REPO, 'scripts', 'lib');
  const installFiles = fs.readdirSync(library)
    .filter((file) => /^dhpk-install-.*\.js$/.test(file))
    .map((file) => `scripts/lib/${file}`);
  assert.deepStrictEqual(selected(installFiles), []);
});

test('selection returns a new Map and leaves its input intact', () => {
  const input = tree(['docs/a.md', 'skills/a/SKILL.md']);
  const output = selectRuntimeFiles(input);
  assert.notStrictEqual(output, input);
  assert.strictEqual(input.size, 2);
});

test('the committed Full Plugin carries the modules loaded by the Claude remediation entry', () => {
  const script = 'scripts/claude-duplicate-remediation.js';
  const probe = `
    const path = require('node:path');
    require(path.join(process.cwd(), process.argv[1]));
    const scripts = path.join(process.cwd(), 'scripts') + path.sep;
    process.stdout.write(JSON.stringify(Object.keys(require.cache)
      .filter((file) => file.startsWith(scripts))
      .map((file) => path.relative(process.cwd(), file).split(path.sep).join('/'))));
  `;
  const result = spawnSync(process.execPath, ['-e', probe, script], { cwd: REPO, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  const loaded = JSON.parse(result.stdout);
  assert.ok(loaded.includes(script));
  const packaged = path.join(REPO, 'dist', 'claude-marketplace', 'package');
  const files = new Map(loaded.map((file) => [file, fs.readFileSync(path.join(packaged, file))]));
  const pathErrors = checkDirectoryPlugin(files).filter((message) => /non-runtime file/.test(message));
  assert.deepStrictEqual(pathErrors, []);
});

// --- package reduction ---

test('only complete nested SKILL.md filenames are rewritten', () => {
  const dir = 'skills/a/references/b';
  const original = `${dir}/SKILL.md`;
  const rewritten = `${dir}/REFERENCE.md`;
  const options = { filePath: `${dir}/note.md`, entries: [original], dirs: [dir] };
  const text = `${original}.bak SKILL.mdx SKILL.md.bak [entry](${original}#example) See SKILL.md.`;
  const expected = `${original}.bak SKILL.mdx SKILL.md.bak [entry](${rewritten}#example) See REFERENCE.md.`;
  assert.strictEqual(rewriteNestedSkillMentions(text, options), expected);
});

run('validate-directory-plugin');
