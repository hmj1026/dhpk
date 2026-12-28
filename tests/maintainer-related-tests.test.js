'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'maintainer', 'related-tests.js');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeRepoFile(root, relPath, content) {
  const fullPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function createRepoFixture(files = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-related-tests-'));
  git(tmp, ['init', '-b', 'main']);
  git(tmp, ['config', 'user.name', 'Test User']);
  git(tmp, ['config', 'user.email', 'test@example.com']);
  for (const [relPath, content] of Object.entries(files)) {
    writeRepoFile(tmp, relPath, content);
  }
  if (Object.keys(files).length === 0) {
    writeRepoFile(tmp, '.gitkeep', '');
  }
  git(tmp, ['add', '.']);
  git(tmp, ['commit', '-m', 'initial commit']);
  return tmp;
}

function runCli(root, args) {
  return spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('only common stems with distinctive ancestors need context', () => {
  const repo = createRepoFixture({
    'scripts/reachability/lib/runner.js': '',
    'scripts/lib/runner.js': '',
    'scripts/reachability/rare.js': '',
    ...Object.fromEntries(Array.from({ length: 20 }, (_, i) =>
      [`tests/noise-${i}.test.js`, '// runner scripts lib src hosts tests skills rare'])),
    'tests/context.test.js': '// reachability runner',
    'tests/runner.test.js': '',
    'tests/helper.js': '// rare',
  });
  try {
    const result = runCli(repo, ['--explain', 'scripts/reachability/lib/runner.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/context.test.js\ntests/runner.test.js\n');
    assert.match(result.stderr, /runner.*narrowed/);
    assert.strictEqual(runCli(repo, ['scripts/reachability/rare.js']).stdout.trim().split('\n').length, 20);
    assert.strictEqual(runCli(repo, ['scripts/lib/runner.js']).stdout.trim().split('\n').length, 22);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('matches a test file by repository-relative path', () => {
  const repo = createRepoFixture({
    'lib/helper.js': 'module.exports = {};\n',
    'tests/path-ref.test.js': "const p = 'lib/helper.js';\n",
    'tests/other.test.js': "const x = 'unrelated';\n",
  });
  try {
    const result = runCli(repo, ['lib/helper.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/path-ref.test.js\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('matches a test file by file name without extension', () => {
  const repo = createRepoFixture({
    'scripts/ci/install-ripgrep.sh': '#!/bin/sh\n',
    'tests/tool-check.test.js': "test('uses install-ripgrep', () => {});\n",
    'tests/unrelated.test.js': "test('nothing here', () => {});\n",
  });
  try {
    const result = runCli(repo, ['scripts/ci/install-ripgrep.sh']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/tool-check.test.js\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('matches by parent directory name for generic file names and ignores the generic name alone', () => {
  const repo = createRepoFixture({
    '.github/actions/setup-dhpk-test-env/action.yml': 'name: setup\n',
    'tests/release-workflow.test.js': "const uses = 'setup-dhpk-test-env';\n",
    'tests/false-positive.test.js': "const word = 'action';\n",
  });
  try {
    const result = runCli(repo, ['.github/actions/setup-dhpk-test-env/action.yml']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/release-workflow.test.js\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('includes a changed test file in the output when it exists', () => {
  const repo = createRepoFixture({
    'tests/self-changed.test.js': 'assert.ok(true);\n',
    'tests/other.test.js': 'assert.ok(true);\n',
  });
  try {
    const result = runCli(repo, ['tests/self-changed.test.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/self-changed.test.js\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('prints nothing and exits 0 when no test file matches', () => {
  const repo = createRepoFixture({
    'src/lonely.js': 'module.exports = 1;\n',
    'tests/basic.test.js': 'assert.ok(true);\n',
  });
  try {
    const result = runCli(repo, ['src/lonely.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('exits non-zero and names the ref when --base is given a bad ref', () => {
  const repo = createRepoFixture({
    'src/a.js': 'module.exports = 1;\n',
  });
  try {
    const result = runCli(repo, ['--base', 'nonexistent-ref-xyz']);
    assert.notStrictEqual(result.status, 0);
    assert.ok(result.stderr.includes('nonexistent-ref-xyz'), `expected stderr to name ref, got: ${result.stderr}`);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('exits non-zero and names the path when an explicit path is missing', () => {
  const repo = createRepoFixture({
    'src/a.js': 'module.exports = 1;\n',
  });
  try {
    const result = runCli(repo, ['src/does-not-exist.js']);
    assert.notStrictEqual(result.status, 0);
    assert.ok(result.stderr.includes('src/does-not-exist.js'), `expected stderr to name path, got: ${result.stderr}`);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('exits non-zero on usage errors when neither or both --base and paths are given', () => {
  const repo = createRepoFixture({
    'src/a.js': 'module.exports = 1;\n',
  });
  try {
    const neither = runCli(repo, []);
    assert.notStrictEqual(neither.status, 0);
    assert.strictEqual(neither.stdout, '');

    const both = runCli(repo, ['--base', 'main', 'src/a.js']);
    assert.notStrictEqual(both.status, 0);
    assert.strictEqual(both.stdout, '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('sorts and de-duplicates output with one repository-relative path per line on stdout', () => {
  const repo = createRepoFixture({
    'src/alpha.js': 'module.exports = 1;\n',
    'src/beta.js': 'module.exports = 2;\n',
    'tests/sub/z-last.test.js': "const a = 'alpha'; const b = 'src/beta.js';\n",
    'tests/a-first.test.js': "const a = 'alpha'; const b = 'beta';\n",
  });
  try {
    const result = runCli(repo, ['src/alpha.js', 'src/beta.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/a-first.test.js\ntests/sub/z-last.test.js\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('--explain writes match details to stderr and leaves stdout unchanged', () => {
  const repo = createRepoFixture({
    'src/widget.js': 'module.exports = 1;\n',
    'tests/widget.test.js': "const x = 'widget';\n",
  });
  try {
    const plain = runCli(repo, ['src/widget.js']);
    const explained = runCli(repo, ['--explain', 'src/widget.js']);
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.strictEqual(explained.status, 0, explained.stderr);
    assert.strictEqual(explained.stdout, plain.stdout);
    assert.ok(explained.stderr.includes('widget'), `expected stderr to mention matched term, got: ${explained.stderr}`);
    assert.ok(explained.stderr.includes('tests/widget.test.js'), `expected stderr to mention test file, got: ${explained.stderr}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('--base sees committed, staged, unstaged, untracked, and deleted changes', () => {
  const repo = createRepoFixture({
    'src/committed.js': 'module.exports = 1;\n',
    'src/staged.js': 'module.exports = 2;\n',
    'src/unstaged.js': 'module.exports = 3;\n',
    'src/deleted.js': 'module.exports = 4;\n',
    'tests/committed.test.js': "const x = 'committed';\n",
    'tests/staged.test.js': "const x = 'staged';\n",
    'tests/unstaged.test.js': "const x = 'unstaged';\n",
    'tests/untracked.test.js': "const x = 'untracked-helper';\n",
    'tests/deleted.test.js': "const x = 'deleted';\n",
  });
  try {
    git(repo, ['checkout', '-b', 'feature']);
    writeRepoFile(repo, 'src/committed.js', 'module.exports = 10;\n');
    git(repo, ['add', 'src/committed.js']);
    git(repo, ['commit', '-m', 'committed change']);

    writeRepoFile(repo, 'src/staged.js', 'module.exports = 20;\n');
    git(repo, ['add', 'src/staged.js']);

    writeRepoFile(repo, 'src/unstaged.js', 'module.exports = 30;\n');
    writeRepoFile(repo, 'src/untracked-helper.js', 'module.exports = 40;\n');
    fs.unlinkSync(path.join(repo, 'src/deleted.js'));

    const result = runCli(repo, ['--base', 'main']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(
      result.stdout,
      [
        'tests/committed.test.js',
        'tests/deleted.test.js',
        'tests/staged.test.js',
        'tests/unstaged.test.js',
        'tests/untracked.test.js',
      ].join('\n') + '\n',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('lists only runnable *.test.js files and explains non-runnable matches on stderr', () => {
  const repo = createRepoFixture({
    'src/widget.js': 'module.exports = 1;\n',
    'tests/widget.test.js': "const x = 'widget';\n",
    'tests/_lib/x.js': "const x = 'widget';\n",
    'tests/fixtures/y.json': '{"name":"widget"}\n',
    'tests/helper.js': 'module.exports = 1;\n',
  });
  try {
    const result = runCli(repo, ['--explain', 'src/widget.js', 'tests/helper.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/widget.test.js\n');
    assert.ok(result.stderr.includes('tests/_lib/x.js'), `expected stderr to name helper, got: ${result.stderr}`);
    assert.ok(result.stderr.includes('tests/fixtures/y.json'), `expected stderr to name fixture, got: ${result.stderr}`);
    assert.ok(result.stderr.includes('not a runnable test'), `expected stderr marker, got: ${result.stderr}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('does not list a changed non-test file under tests/', () => {
  const repo = createRepoFixture({
    'tests/_lib/only-helper.js': 'module.exports = 1;\n',
    'tests/other.test.js': 'assert.ok(true);\n',
  });
  try {
    const result = runCli(repo, ['tests/_lib/only-helper.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('--base reports both sides of a rename (committed and staged)', () => {
  const repo = createRepoFixture({
    'scripts/old-name.sh': '#!/bin/sh\n',
    'scripts/old-two.sh': '#!/bin/sh\n',
    'tests/old.test.js': "const x = 'old-name';\n",
    'tests/old-two.test.js': "const x = 'old-two';\n",
  });
  try {
    git(repo, ['checkout', '-b', 'feature']);
    git(repo, ['mv', 'scripts/old-name.sh', 'scripts/new-name.sh']);
    git(repo, ['commit', '-m', 'rename']);
    git(repo, ['mv', 'scripts/old-two.sh', 'scripts/new-two.sh']);
    const result = runCli(repo, ['--base', 'main']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/old-two.test.js\ntests/old.test.js\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('deriveTerms handles normal and generic file names without mutating input', () => {
  const { deriveTerms } = require(SCRIPT);
  assert.deepStrictEqual(
    deriveTerms('scripts/ci/install-ripgrep.sh'),
    ['scripts/ci/install-ripgrep.sh', 'install-ripgrep'],
  );
  assert.deepStrictEqual(
    deriveTerms('.github/actions/setup-dhpk-test-env/action.yml'),
    ['.github/actions/setup-dhpk-test-env/action.yml', 'setup-dhpk-test-env'],
  );
  assert.deepStrictEqual(
    deriveTerms('skills/flow-drive/SKILL.md'),
    ['skills/flow-drive/SKILL.md', 'flow-drive'],
  );
  assert.deepStrictEqual(
    deriveTerms('README.md'),
    ['README.md'],
  );
});

test('repository modules select their consumers', () => {
  const support = ['native-agent', 'support'].join('-');
  const status = ['dhpk-install', 'status'].join('-');
  const result = runCli(path.dirname(__dirname), [
    `scripts/lib/${support}.js`, `scripts/lib/${status}-remediation.js`,
  ]);
  assert.strictEqual(result.status, 0, result.stderr);
  for (const name of ['agy-plugin-install', status]) {
    assert.ok(result.stdout.split('\n').includes(`tests/${name}.test.js`), name);
  }
});

test('a test that lists the directory of a changed file is selected, also without its name', () => {
  const repo = createRepoFixture({
    'scripts/a.js': '',
    'docs/b.md': '',
    'docsx/c.md': '',
    'tests/names.test.js': '// docs/b.md docsx/c.md',
    'tests/lists-docs.test.js': '',
    'tests/lists-all.test.js': '',
    'tests/_lib/test-scan-roots.json': JSON.stringify({ 'lists-docs.test.js': ['docs'], 'lists-all.test.js': ['.'], 'gone.test.js': ['.'] }),
  });
  try {
    assert.strictEqual(runCli(repo, ['docs/b.md']).stdout, 'tests/lists-all.test.js\ntests/lists-docs.test.js\ntests/names.test.js\n');
    assert.strictEqual(runCli(repo, ['docsx/c.md']).stdout, 'tests/lists-all.test.js\ntests/names.test.js\n');
    // No other match: the empty selection runs the full suite.
    assert.strictEqual(runCli(repo, ['scripts/a.js']).stdout, '');
    assert.match(runCli(repo, ['--explain', 'docs/b.md']).stderr, /lists docs\ttests\/lists-docs\.test\.js/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// The CI failures that the selection missed: the changed file, then the test.
test('the tree scans that CI alone found are selected', () => {
  for (const [changed, missed] of [
    ['scripts/maintainer/native-route-probe.js', 'host-adapters.test.js'], // run 51881556948
    ['dist/plugin/provenance.json', 'reachability-scoring.test.js'], // run 50222152361
  ]) {
    const result = spawnSync(process.execPath, [SCRIPT, '--explain', changed], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    assert.match(result.stderr, new RegExp(`^lists \\S+\ttests/${missed.replace(/\./g, '\\.')}$`, 'm'), missed);
  }
});

test('help explains the bounded require walk', () => {
  assert.match(runCli(__dirname, ['--help']).stdout, /require.*hop.*20/is);
});

for (const count of [20, 21]) {
  test(`counts unique direct and indirect tests at ${count}`, () => {
    const target = 'scripts/core.cjs';
    const indirect = Array.from({ length: count - 1 }, (_, i) => `tests/use-${i}.test.js`);
    const repo = createRepoFixture({
      [target]: 'throw Error("never execute")',
      'tests/_lib/link.js': "require('../../scripts/core.cjs')",
      'tests/direct.test.js': "require('../scripts/core.cjs'); require('./_lib/link')",
      'tests/text.test.js': '// core',
      ...Object.fromEntries(indirect.map(file => [file, "require('./_lib/link')"])),
    });
    try {
      const result = runCli(repo, [target, '--explain']);
      assert.strictEqual(result.status, 0, result.stderr);
      const expected = ['tests/direct.test.js', 'tests/text.test.js', ...(count === 20 ? indirect : [])];
      assert.strictEqual(result.stdout, expected.sort().join('\n') + '\n');
      if (count === 20) {
        assert.match(result.stderr, /tests\/_lib\/link.js.*tests\/use-0.test.js/);
      } else {
        assert.strictEqual(result.stderr.split('\n').filter(line => /scripts\/core.cjs.*21.*20/.test(line)).length, 1);
        writeRepoFile(repo, 'tests/core.test.js', '');
        assert.ok(runCli(repo, [target]).stdout.includes('tests/core.test.js'));
      }
      assert.match(result.stderr, /require.*tests\/direct.test.js/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
}

test('a backtick in a regex leaves later direct and two-hop imports visible', () => {
  const repo = createRepoFixture({
    'scripts/core.js': '',
    'scripts/link.js': "const pattern = /`/;\nrequire('./core')",
    'tests/use.test.js': "require('../scripts/link')",
    'tests/direct.test.js': "const pattern = /`/;\nrequire('../scripts/core')",
  });
  try {
    const result = runCli(repo, ['--explain', 'scripts/core.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stderr, /require.*tests\/direct.test.js/);
    assert.match(result.stdout, /tests\/use.test.js/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('cycle stops at two hops and invalid or outside edges are ignored without execution', () => {
  const repo = createRepoFixture({
    'scripts/leaf.js': "require('./bridge')",
    'scripts/bridge.js': "require('./leaf'); require('node:fs').writeFileSync('executed', '')",
    'scripts/deep.js': "require('./bridge')",
    'scripts/broken.js': "require('./leaf'); const =",
    'scripts/dynamic.js': "require('./leaf' + suffix)",
    'scripts/out.js': "require('../../scripts/leaf')",
    'scripts/comment.js': "// require('./leaf')",
    ...Object.fromEntries(['bridge', 'deep', 'broken', 'dynamic', 'out', 'comment'].map(name =>
      [`tests/${name}.test.js`, `require('../scripts/${name}')`])),
  });
  try {
    const result = runCli(repo, ['scripts/leaf.js']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/bridge.test.js\n');
    assert.ok(!fs.existsSync(path.join(repo, 'executed')));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('deleted modules keep text and require edges', () => {
  const repo = createRepoFixture({
    'scripts/gone.js': '',
    'scripts/link.js': "require('./gone')",
    'tests/use.test.js': "require('../scripts/link')",
    'tests/text.test.js': '// gone',
  });
  try {
    fs.unlinkSync(path.join(repo, 'scripts/gone.js'));
    const result = runCli(repo, ['--base', 'HEAD']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'tests/text.test.js\ntests/use.test.js\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

run('maintainer-related-tests');
