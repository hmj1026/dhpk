'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, execFileSync } = require('node:child_process');
const { verifyRootMatchesCommit } = require('../scripts/ci/skill-baseline');

// --- validate references ---

// CLI-level behavioral guard for scripts/ci/validate-references.js.
//
// The in-process block below exercises exported scanRepo()/scanText() behavior
// against the real tree and synthetic references. The owner cases also prove the
// script's process contract: exit code and stdout/stderr formatting, including
// whitelist-file loading.

const ROOT = path.join(__dirname, '..');

function runReal() {
  const res = spawnSync('node', [path.join(ROOT, 'scripts', 'ci', 'validate-references.js')], {
    encoding: 'utf8',
  });
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

test('real repo tree passes with exit 0 and a PASS banner', () => {
  const { status, out } = runReal();
  assert.strictEqual(status, 0, `expected real repo to pass, got:\n${out}`);
  assert.match(out, /PASS \[reference-integrity\]/);
});

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-references-'));
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
  return tmp;
}

function runValidator(tmp) {
  const res = spawnSync('node', [path.join(tmp, 'scripts', 'ci', 'validate-references.js')], {
    encoding: 'utf8',
  });
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

function addReference(tmp, fileName, contents = '') {
  const referencePath = path.join(tmp, 'skills', 'demo', 'references', fileName);
  fs.mkdirSync(path.dirname(referencePath), { recursive: true });
  fs.writeFileSync(referencePath, contents);
  return referencePath;
}

test('an unreferenced skill reference file fails check 8 with its path', () => {
  const tmp = makeTempRepo();
  try {
    addReference(tmp, 'orphan.md');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /FAIL \[check 8\] skills\/demo\/references\/orphan\.md: no other harness Markdown mentions orphan\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a name-only mention in SKILL.md or a sibling reference satisfies check 8', () => {
  for (const mentioner of ['skills/demo/SKILL.md', 'skills/demo/references/neighbor.md']) {
    const tmp = makeTempRepo();
    try {
      addReference(tmp, 'orphan.md');
      if (mentioner.endsWith('/neighbor.md')) {
        addReference(tmp, 'neighbor.md', 'orphan.md');
        const skillPath = path.join(tmp, 'skills', 'demo', 'SKILL.md');
        fs.mkdirSync(path.dirname(skillPath), { recursive: true });
        fs.writeFileSync(skillPath, 'neighbor.md');
      } else {
        fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
        fs.writeFileSync(path.join(tmp, mentioner.replaceAll('/', path.sep)), '`orphan.md`');
      }
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 0, out);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('a mention only in distribution.yaml does not satisfy check 8', () => {
  const tmp = makeTempRepo();
  try {
    addReference(tmp, 'orphan.md');
    fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'distribution.yaml'), 'files: [orphan.md]\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /FAIL \[check 8\] skills\/demo\/references\/orphan\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('declared mirrored reference files are excluded from check 8', () => {
  const tmp = makeTempRepo();
  try {
    addReference(tmp, 'mirrored.md');
    fs.mkdirSync(path.join(tmp, 'manifests'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'manifests', 'skill-resource-copies.json'),
      JSON.stringify({ files: { 'skills/demo/references/mirrored.md': {} } })
    );
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a removed /opsx command in codex/ Markdown fails check 9', () => {
  const tmp = makeTempRepo();
  try {
    fs.mkdirSync(path.join(tmp, 'codex', 'supporting'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'codex', 'supporting', 'policy.md'), 'see\n`/opsx:apply`\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /FAIL \[check 9\] codex\/supporting\/policy\.md:2: \/opsx:apply /);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('check 8 matches literal filenames and requires whole-name boundaries', () => {
  const tmp = makeTempRepo();
  try {
    addReference(tmp, 'a+b.md');
    addReference(tmp, 'x.md');
    const skillPath = path.join(tmp, 'skills', 'demo', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, 'aaab.md xamd and a+b');

    const first = runValidator(tmp);
    assert.strictEqual(first.status, 1, first.out);
    assert.match(first.out, /FAIL \[check 8\] skills\/demo\/references\/a\+b\.md/);
    assert.match(first.out, /FAIL \[check 8\] skills\/demo\/references\/x\.md/);

    fs.writeFileSync(skillPath, '`a+b.md` and `x.md`');
    const second = runValidator(tmp);
    assert.strictEqual(second.status, 0, second.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('invalid resource-copy manifests fail with the manifest path', () => {
  for (const contents of ['{ invalid json', JSON.stringify({ other: {} })]) {
    const tmp = makeTempRepo();
    try {
      fs.mkdirSync(path.join(tmp, 'manifests'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'manifests', 'skill-resource-copies.json'), contents);
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 1, out);
      assert.match(out, /manifests\/skill-resource-copies\.json/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('a dangling @rules ref in skills/ fails with a FAIL [check 1] line', () => {
  const tmp = makeTempRepo();
  try {
    fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'skills', 'demo', 'SKILL.md'),
      'see @rules/nonexistent-rule.md for details\n'
    );
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /FAIL \[check 1\]/);
    assert.match(out, /does not resolve to rules\//);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a dangling ${CLAUDE_PLUGIN_ROOT} path ref in commands/ fails with FAIL [check 3]', () => {
  const tmp = makeTempRepo();
  try {
    fs.mkdirSync(path.join(tmp, 'commands'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'commands', 'demo.md'),
      'exec ${CLAUDE_PLUGIN_ROOT}/scripts/does-not-exist.sh\n'
    );
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /FAIL \[check 3\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an empty harness tree with no markdown passes cleanly', () => {
  const tmp = makeTempRepo();
  try {
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
    assert.match(out, /PASS \[reference-integrity\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a whitelisted @rules ref is not flagged by the CLI', () => {
  const tmp = makeTempRepo();
  try {
    fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'skills', 'demo', 'SKILL.md'),
      'see @rules/whitelisted-only-elsewhere.md for details\n'
    );
    fs.writeFileSync(
      path.join(tmp, 'scripts', 'ci', 'reference-integrity-whitelist.json'),
      JSON.stringify({
        rules_refs: [
          { file: 'skills/demo/SKILL.md', target: '@rules/whitelisted-only-elsewhere.md' },
        ],
      })
    );
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Consolidated from tests/reference-integrity.test.js; test registrations remain isolated in this lexical block.
{
  // Reference-integrity guard test. Proves the checker both (a) passes clean on
  // the real repo tree — every dangling ref found by the harness-consistency-audit
  // is fixed — and (b) actually catches the defect classes it exists to prevent
  // (dangling @rules refs, unresolvable /dhpk: refs, dangling ${CLAUDE_PLUGIN_ROOT}
  // paths, and unresolved natural-language capability references). The assertions
  // stand in for running against a tree with those defects.

  const { scanRepo, scanText } = require('../scripts/ci/validate-references');
  const { test, assert } = require('./_lib/tinytest');

  // (1) GREEN on the real tree.
  test('real tree has zero reference-integrity findings', () => {
    const findings = scanRepo();
    const detail = findings
      .map((f) => `  [check ${f.check}] ${f.file}: ${f.detail}`)
      .join('\n');
    assert.strictEqual(findings.length, 0, `expected 0 findings, got ${findings.length}:\n${detail}`);
  });

  // (2) RED-capable: each resource-integrity check flags its defect class.
  function checksHit(text) {
    return new Set(scanText('synthetic/fixture.md', text).map((f) => f.check));
  }

  test('check 1 flags a dangling @rules ref', () => {
    assert.ok(checksHit('see @rules/nonexistent-rule.md for details').has(1));
  });

  test('check 2 flags an unresolvable /dhpk command ref', () => {
    assert.ok(checksHit('run /dhpk:totally-not-a-command now').has(2));
  });

  test('check 3 flags a dangling ${CLAUDE_PLUGIN_ROOT} path ref', () => {
    assert.ok(checksHit('exec ${CLAUDE_PLUGIN_ROOT}/scripts/does-not-exist.sh').has(3));
  });

  // (3) No false positives on legitimate / intentional refs.
  test('resolvable and intentional refs are not flagged', () => {
    const text = [
      'rule @rules/execution-policy.md',                       // resolves to rules/
      'consumer override @rules/dev-workflow-project.md',      // *-project.md convention
      'command /dhpk:harness-setup',                           // resolves to skills/
      'path ${CLAUDE_PLUGIN_ROOT}/rules/execution-policy.md',  // resolves
      'placeholder ${CLAUDE_PLUGIN_ROOT}/rules/<file>.md',     // placeholder, skipped
    ].join('\n');
    const findings = scanText('synthetic/clean.md', text);
    const detail = findings.map((f) => `  [check ${f.check}] ${f.detail}`).join('\n');
    assert.strictEqual(findings.length, 0, `expected 0 findings, got:\n${detail}`);
  });
  // (4) Bare `dhpk:<name>` and bare `skills/<name>/` stale-rename guards.
  test('check 2 flags a bare dhpk:<name> code-span and whitespace-led token', () => {
    assert.ok(checksHit('use `dhpk:gone-skill-xyz` here').has(2));
    assert.ok(checksHit('use (dhpk:gone-skill-xyz) here').has(2));
    assert.ok(checksHit('dhpk:gone-skill-xyz at line start').has(2));
  });

  test('bare dhpk:<name> ignores resolvable, namespaced, URL and identifier-embedded forms', () => {
    const text = [
      'use `dhpk:harness-setup` here',
      'ns dhpk:opsx:<name> skip',
      'url https://example.com?q=dhpk:gone-skill-xyz',
      'ident my-dhpk:gone-skill-xyz and xdhpk:gone-skill-xyz',
    ].join('\n');
    assert.strictEqual(scanText('synthetic/clean.md', text).length, 0);
  });

  test('check 7 flags a bare or plugin-root skills/<name>/ path with no such skill dir', () => {
    assert.ok(checksHit('see `skills/gone-skill-xyz/SKILL.md`').has(7));
    assert.ok(checksHit('see ${CLAUDE_PLUGIN_ROOT}/skills/gone-skill-xyz/references/a.md').has(7));
  });

  test('check 7 accepts real skills and skips external/placeholder skills paths', () => {
    const text = [
      'real skills/tdd-workflow/SKILL.md',
      'ext .claude/skills/gone-skill-xyz/ and .agents/skills/gone-skill-xyz/',
      'ext .codex/skills/gone-skill-xyz/ and ~/x/skills/gone-skill-xyz/',
      'ext plugins/foo/skills/gone-skill-xyz/',
      'ph skills/<name>/SKILL.md skills/*/SKILL.md skills/{a,b}/x',
    ].join('\n');
    const findings = scanText('synthetic/clean.md', text).filter((f) => f.check === 7);
    assert.strictEqual(findings.length, 0, JSON.stringify(findings));
  });

  test('check 9 flags a concrete /opsx:<name> command and names the skill', () => {
    const findings = scanText('synthetic/planted.md', 'then run `/opsx:new` or\n/opsx:bulk-archive').filter((f) => f.check === 9);
    assert.deepStrictEqual(findings.map((f) => f.line), [1, 2]);
    assert.match(findings[0].detail, /\/opsx:new .*openspec-/);
  });

  test('check 9 accepts openspec-* skill names, the /opsx:* wildcard and placeholders', () => {
    const text = 'use `openspec-new-change`; a 1.x `/opsx:*` or `/opsx:<name>` command; `$opsx-apply-resume`';
    assert.strictEqual(scanText('synthetic/clean.md', text).filter((f) => f.check === 9).length, 0);
  });
}

test('scanRepo lists modules and reads the whitelist once', () => {
  const { scanRepo } = require('../scripts/ci/validate-references');
  const { readdirSync, readFileSync } = fs;
  let modules = 0;
  let whitelist = 0;
  try {
    fs.readdirSync = (dir, ...args) => {
      if (dir === path.join(ROOT, 'modules')) modules++;
      return readdirSync(dir, ...args);
    };
    fs.readFileSync = (file, ...args) => {
      if (file.endsWith('reference-integrity-whitelist.json')) whitelist++;
      return readFileSync(file, ...args);
    };
    scanRepo();
    assert.strictEqual(modules, 1);
    assert.strictEqual(whitelist, 1);
  } finally {
    Object.assign(fs, { readdirSync, readFileSync });
  }
});

// --- skill baseline ---

function fixture(check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baseline-'));
  const file = path.join(root, 'payload');
  const link = path.join(root, 'link');
  const git = (...args) => execFileSync('git', args, { cwd: root });
  try {
    git('init', '-q');
    fs.writeFileSync(file, 'data');
    fs.symlinkSync('payload', link);
    fs.writeFileSync(path.join(root, '測試\tline\nbreak'), Buffer.from([0, 255]));
    git('add', '.');
    git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture', '--no-gpg-sign');
    check({ root, file, link, verify: () => verifyRootMatchesCommit(root, root, 'HEAD') });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('one tree listing verifies files and symlinks regardless of executable bit', () => fixture(({ root, file, verify }) => {
  fs.chmodSync(file, 0o755);
  const trace = path.join(root, '.git', 'trace');
  const previous = process.env.GIT_TRACE;
  try {
    process.env.GIT_TRACE = trace;
    assert.ok(verify());
    const calls = fs.readFileSync(trace, 'utf8');
    assert.strictEqual(calls.match(/git ls-tree/g)?.length, 1);
    assert.doesNotMatch(calls, /git show/);
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previous;
  }
}));

test('missing, extra and changed files', () => fixture(({ file, verify }) => {
  fs.unlinkSync(file);
  assert.throws(verify, /missing=payload; extra=none/);
  fs.writeFileSync(file, 'changed');
  fs.writeFileSync(file + '-extra', '');
  assert.throws(verify, /missing=none; extra=payload-extra/);
  fs.unlinkSync(file + '-extra');
  assert.throws(verify, /file payload does not match/);
}));

test('changed targets and identical bytes with the wrong type', () => fixture(({ file, link, verify }) => {
  fs.unlinkSync(link);
  fs.symlinkSync('other', link);
  assert.throws(verify, /file link does not match/);
  fs.unlinkSync(link);
  fs.writeFileSync(link, 'payload');
  assert.throws(verify, /file link does not match/);
  fs.unlinkSync(link);
  fs.symlinkSync('payload', link);
  fs.unlinkSync(file);
  fs.symlinkSync('data', file);
  assert.throws(verify, /file payload does not match/);
}));

run('validate-references');
