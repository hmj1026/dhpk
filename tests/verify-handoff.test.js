'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts/cli-dispatch/verify-handoff.js');
const WRITER_SNAPSHOT_SHA256 = '45ab7668ee0b4cb0ea0dc49ec4e638ac5285171f555fd4f66f737fbc455baf59';
const REPLACEMENT_SNAPSHOT_SHA256 = '75045885fd9006985e6e8a374dd1e221eb8fafe42c4d689c10c1b6480e4753ad';

function createFixture() {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(tempRoot, 'dhpk-verify-handoff-'));
  const writerRoot = path.join(directory, 'writer');
  const consumerRoot = path.join(directory, 'consumer');
  const receiptPath = path.join(directory, 'handoff.json');
  fs.mkdirSync(writerRoot);
  fs.mkdirSync(consumerRoot);
  fs.mkdirSync(path.join(writerRoot, 'src'));
  fs.writeFileSync(path.join(writerRoot, 'src/owned.txt'), 'writer snapshot\n');

  return {
    directory,
    writerRoot,
    consumerRoot,
    receiptPath,
    writeReceipt(receipt) {
      fs.writeFileSync(receiptPath, JSON.stringify(receipt));
    },
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

function git(fixture, args) {
  return gitAt(fixture.writerRoot, args);
}

function gitAt(rootPath, args) {
  const result = spawnSync('git', ['-C', rootPath, ...args], {
    encoding: 'utf8',
  });
  assert.strictEqual(result.status, 0, diagnostic(result));
  return result.stdout.trim();
}

function initGitFixture(fixture) {
  git(fixture, ['init', '-q']);
  git(fixture, ['config', 'user.email', 'verify-handoff@example.test']);
  git(fixture, ['config', 'user.name', 'verify-handoff']);
  git(fixture, ['add', '--', 'src/owned.txt']);
  git(fixture, ['commit', '-qm', 'initial']);
  return git(fixture, ['rev-parse', 'HEAD']);
}

function runGate(fixture, receipt, childArgv, assignedFiles = ['src/owned.txt'], requireCommitted = false, envOverrides = {}) {
  if (receipt !== undefined) fixture.writeReceipt(receipt);
  const argv = [
    CLI,
    '--root', fixture.writerRoot,
    '--handoff', fixture.receiptPath,
  ];
  for (const assignedFile of assignedFiles || []) argv.push('--assigned-file', assignedFile);
  if (requireCommitted) argv.push('--require-committed');
  argv.push(
    '--',
    ...childArgv,
  );
  return spawnSync(process.execPath, argv, {
    cwd: fixture.consumerRoot,
    env: { ...process.env, ...envOverrides },
    encoding: 'utf8',
    timeout: 10000,
  });
}

test('help prints portable usage and succeeds without verification arguments', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    timeout: 10000,
  });

  assert.strictEqual(result.status, 0, diagnostic(result));
  assert.match(diagnostic(result), /--assigned-file/);
  assert.ok(!diagnostic(result).includes(ROOT), 'help must not leak the checkout path');
  assert.ok(result.stdout.includes('"status": "DONE"'), 'help must show the receipt status');
  assert.ok(result.stdout.includes('"files"') && result.stdout.includes('sha256'), 'help must show the receipt files schema');
  const receiptSchema = result.stdout.split('Receipt schema')[1] || '';
  assert.match(receiptSchema, /\bheadSha\b/, 'help must show the committed receipt HEAD field in its schema');
  assert.match(
    receiptSchema,
    /--require-committed requires it to equal the writer checkout HEAD\./,
    'schema must explain that --require-committed requires headSha to match the writer checkout HEAD',
  );
  assert.match(result.stdout, /exactly\s+equal the receipt files/);
  assert.match(result.stdout, /Exit codes:/);
});

test('subagent prompt template receipt schema matches verifier help', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    timeout: 10000,
  });

  assert.strictEqual(result.status, 0, diagnostic(result));
  const schemaLine = result.stdout.split(/\r?\n/).find((line) => /^  \{"status": "DONE"/.test(line));
  assert.ok(schemaLine, 'help must print the receipt schema line');

  const templatePath = path.join(ROOT, 'docs/subagent-prompt-template.md');
  const template = fs.readFileSync(templatePath, 'utf8');
  const templateSchemaLine = template.split(/\r?\n/).find((line) => /^  \{"status": "DONE"/.test(line));
  assert.strictEqual(templateSchemaLine, schemaLine, 'template schema line must match verifier help exactly');
  assert.match(template, /A handoff receipt uses this JSON object schema:/);
  assert.doesNotMatch(template, /scripts\/[A-Za-z0-9_.-]+|\$\{?SCRIPTS\}?\/[A-Za-z0-9_.-]+/);
  assert.match(template, /status` must be `"DONE"/);
  assert.match(template, /files` must be a non-empty object/);
  assert.match(template, /`null` means the file is deleted/);
});

test('missing parent-assigned file scope fails before the downstream command runs', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    const result = runGate(fixture, validReceipt(), markerCommand(markerPath), []);

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /assigned-file|scope/i);
    assert.strictEqual(fs.existsSync(markerPath), false);
  } finally {
    fixture.cleanup();
  }
});

test('duplicate parent-assigned paths fail before the downstream command runs', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    const result = runGate(fixture, validReceipt(), markerCommand(markerPath), ['src/owned.txt', 'src/owned.txt']);

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /duplicate.*assigned-file|assigned-file.*duplicate/i);
    assert.strictEqual(fs.existsSync(markerPath), false);
  } finally {
    fixture.cleanup();
  }
});

test('receipt omissions fail exact parent-assignment comparison before the child runs', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    fs.writeFileSync(path.join(fixture.writerRoot, 'src/other.txt'), 'replacement snapshot\n');
    const result = runGate(
      fixture,
      validReceipt({ 'src/owned.txt': WRITER_SNAPSHOT_SHA256 }),
      markerCommand(markerPath),
      ['src/owned.txt', 'src/other.txt'],
    );

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /src\/other\.txt/);
    assert.doesNotMatch(diagnostic(result), /unknown option/);
    assert.strictEqual(fs.existsSync(markerPath), false);
  } finally {
    fixture.cleanup();
  }
});

test('receipt extras fail exact parent-assignment comparison before the child runs', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    fs.writeFileSync(path.join(fixture.writerRoot, 'src/other.txt'), 'replacement snapshot\n');
    const result = runGate(
      fixture,
      validReceipt({
        'src/owned.txt': WRITER_SNAPSHOT_SHA256,
        'src/other.txt': REPLACEMENT_SNAPSHOT_SHA256,
      }),
      markerCommand(markerPath),
      ['src/owned.txt'],
    );

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /src\/other\.txt/);
    assert.doesNotMatch(diagnostic(result), /unknown option/);
    assert.strictEqual(fs.existsSync(markerPath), false);
  } finally {
    fixture.cleanup();
  }
});

function validReceipt(files = { 'src/owned.txt': WRITER_SNAPSHOT_SHA256 }) {
  return { status: 'DONE', files };
}

function committedReceipt(head, files = { 'src/owned.txt': WRITER_SNAPSHOT_SHA256 }) {
  return { status: 'DONE', headSha: head, files };
}

function sha256(filePath) {
  return require('node:crypto').createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function markerCommand(markerPath) {
  return [
    process.execPath,
    '-e',
    'require("node:fs").writeFileSync(process.argv[1], "ran")',
    markerPath,
  ];
}

function diagnostic(result) {
  return `${result.stdout || ''}\n${result.stderr || ''}`;
}

test('valid completion receipt runs argv literally in the consumer working directory', () => {
  const fixture = createFixture();
  const observedPath = path.join(fixture.consumerRoot, 'observed.json');
  const literalArgument = 'value with spaces; $HOME';
  try {
    const result = runGate(fixture, validReceipt(), [
      process.execPath,
      '-e',
      'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }))',
      observedPath,
      literalArgument,
    ]);

    assert.strictEqual(result.status, 0, diagnostic(result));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(observedPath, 'utf8')), {
      cwd: fixture.consumerRoot,
      args: [literalArgument],
    });
  } finally {
    fixture.cleanup();
  }
});

test('non-DONE receipts fail before the downstream command can create side effects', () => {
  for (const status of ['WRITING', 'PARTIAL']) {
    const fixture = createFixture();
    const markerPath = path.join(fixture.consumerRoot, 'ran');
    try {
      const result = runGate(fixture, { status, files: { 'src/owned.txt': WRITER_SNAPSHOT_SHA256 } }, markerCommand(markerPath));

      assert.notStrictEqual(result.status, 0, `status ${status} must fail closed`);
      assert.match(diagnostic(result), /DONE|completion/i);
      assert.strictEqual(fs.existsSync(markerPath), false, `status ${status} must not launch the child`);
    } finally {
      fixture.cleanup();
    }
  }
});

test('a missing receipt fails before the downstream command can create side effects', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    const result = runGate(fixture, undefined, markerCommand(markerPath));

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /receipt|ENOENT/i);
    assert.strictEqual(fs.existsSync(markerPath), false);
  } finally {
    fixture.cleanup();
  }
});

test('empty or unsafe assigned-file maps fail before the downstream command runs', () => {
  for (const [files, expectedMessage] of [
    [{}, /file|empty|assigned/i],
    [{ '../outside.txt': WRITER_SNAPSHOT_SHA256 }, /path|relative|escape/i],
    [{ 'C:outside.txt': WRITER_SNAPSHOT_SHA256 }, /path|relative|escape/i],
  ]) {
    const fixture = createFixture();
    const markerPath = path.join(fixture.consumerRoot, 'ran');
    try {
      const result = runGate(fixture, { status: 'DONE', files }, markerCommand(markerPath));

      assert.notStrictEqual(result.status, 0);
      assert.match(diagnostic(result), expectedMessage);
      assert.strictEqual(fs.existsSync(markerPath), false);
    } finally {
      fixture.cleanup();
    }
  }
});

test('symbolic links in the assigned path fail before the downstream command runs', () => {
  const fixture = createFixture();
  const outsidePath = path.join(fixture.directory, 'outside.txt');
  const linkedPath = path.join(fixture.writerRoot, 'src/linked.txt');
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    fs.writeFileSync(outsidePath, 'outside writer root\n');
    fs.symlinkSync(outsidePath, linkedPath);
    const result = runGate(
      fixture,
      validReceipt({ 'src/linked.txt': WRITER_SNAPSHOT_SHA256 }),
      markerCommand(markerPath),
      ['src/linked.txt'],
    );

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /symbolic link/i);
    assert.strictEqual(fs.existsSync(markerPath), false);
  } finally {
    fixture.cleanup();
  }
});

test('stale writer hashes fail before the downstream command can create side effects', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    const result = runGate(fixture, validReceipt({ 'src/owned.txt': '0'.repeat(64) }), markerCommand(markerPath));

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /hash|snapshot|match|changed/i);
    assert.strictEqual(fs.existsSync(markerPath), false);
  } finally {
    fixture.cleanup();
  }
});

test('writer-scope changes made while the downstream command runs cannot produce PASS', () => {
  const fixture = createFixture();
  const ownedPath = path.join(fixture.writerRoot, 'src/owned.txt');
  try {
    const result = runGate(fixture, validReceipt(), [
      process.execPath,
      '-e',
      'require("node:fs").writeFileSync(process.argv[1], "replacement snapshot\\n")',
      ownedPath,
    ]);

    assert.notStrictEqual(result.status, 0, diagnostic(result));
    assert.match(diagnostic(result), /hash|snapshot|match|changed/i);
    assert.ok(diagnostic(result).includes(REPLACEMENT_SNAPSHOT_SHA256), 'post-check must report the independently known replacement SHA256');
    assert.strictEqual(fs.readFileSync(ownedPath, 'utf8'), 'replacement snapshot\n');
  } finally {
    fixture.cleanup();
  }
});

test('a file changed and restored during verification still invalidates the checked snapshot', () => {
  const fixture = createFixture();
  const ownedPath = path.join(fixture.writerRoot, 'src/owned.txt');
  try {
    const result = runGate(fixture, validReceipt(), [
      process.execPath,
      '-e',
      'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], "temporary change\\n"); fs.writeFileSync(process.argv[1], "writer snapshot\\n")',
      ownedPath,
    ]);

    assert.notStrictEqual(result.status, 0, diagnostic(result));
    assert.match(diagnostic(result), /snapshot|changed/i);
    assert.strictEqual(fs.readFileSync(ownedPath, 'utf8'), 'writer snapshot\n');
  } finally {
    fixture.cleanup();
  }
});

test('a null hash records an assigned file that the writer deleted', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    fs.unlinkSync(path.join(fixture.writerRoot, 'src/owned.txt'));
    const result = runGate(fixture, validReceipt({ 'src/owned.txt': null }), markerCommand(markerPath));

    assert.strictEqual(result.status, 0, diagnostic(result));
    assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'ran');
  } finally {
    fixture.cleanup();
  }
});

test('the downstream command failure remains nonzero after an unchanged snapshot check', () => {
  const fixture = createFixture();
  try {
    const result = runGate(fixture, validReceipt(), [process.execPath, '-e', 'process.exit(23)']);

    assert.strictEqual(result.status, 23, diagnostic(result));
  } finally {
    fixture.cleanup();
  }
});

test('require-committed rejects dirty tracked changes before launching the child', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    const head = initGitFixture(fixture);
    const ownedPath = path.join(fixture.writerRoot, 'src/owned.txt');
    fs.writeFileSync(ownedPath, 'worker change\n');
    const result = runGate(
      fixture,
      committedReceipt(head, { 'src/owned.txt': sha256(ownedPath) }),
      markerCommand(markerPath),
      ['src/owned.txt'],
      true,
    );

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /not clean|commit/i);
    assert.strictEqual(fs.existsSync(markerPath), false);
  } finally {
    fixture.cleanup();
  }
});

test('require-committed rejects untracked files and staged changes before launching the child', () => {
  for (const mode of ['untracked', 'staged']) {
    const fixture = createFixture();
    const markerPath = path.join(fixture.consumerRoot, 'ran');
    try {
      const head = initGitFixture(fixture);
      const changedPath = mode === 'untracked'
        ? path.join(fixture.writerRoot, 'src/untracked.txt')
        : path.join(fixture.writerRoot, 'src/owned.txt');
      fs.writeFileSync(changedPath, `${mode}\n`);
      if (mode === 'staged') git(fixture, ['add', '--', 'src/owned.txt']);
      const files = mode === 'staged'
        ? { 'src/owned.txt': sha256(changedPath) }
        : { 'src/owned.txt': WRITER_SNAPSHOT_SHA256 };
      const result = runGate(fixture, committedReceipt(head, files), markerCommand(markerPath), ['src/owned.txt'], true);

      assert.notStrictEqual(result.status, 0);
      assert.match(diagnostic(result), /not clean|commit/i);
      assert.strictEqual(fs.existsSync(markerPath), false);
    } finally {
      fixture.cleanup();
    }
  }
});

test('require-committed accepts a receipt using only help-listed fields with the exact HEAD', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    const head = initGitFixture(fixture);
    const receipt = {
      status: 'DONE',
      headSha: head,
      files: { 'src/owned.txt': WRITER_SNAPSHOT_SHA256 },
    };
    const help = spawnSync(process.execPath, [CLI, '--help'], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      timeout: 10000,
    });
    const receiptSchemaLine = help.stdout.split(/\r?\n/).find((line) => line.includes('"status"'));
    assert.strictEqual(help.status, 0, diagnostic(help));
    for (const key of Object.keys(receipt)) {
      assert.ok(receiptSchemaLine && receiptSchemaLine.includes(`"${key}"`), `help receipt schema must list ${key}`);
    }
    const result = runGate(fixture, receipt, markerCommand(markerPath), ['src/owned.txt'], true);

    assert.strictEqual(result.status, 0, diagnostic(result));
    assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'ran');
  } finally {
    fixture.cleanup();
  }
});

test('require-committed ignores hostile Git repository and config environment overrides', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    const head = initGitFixture(fixture);
    const result = runGate(
      fixture,
      committedReceipt(head),
      markerCommand(markerPath),
      ['src/owned.txt'],
      true,
      {
        GIT_DIR: path.join(fixture.directory, 'wrong-git-dir'),
        GIT_WORK_TREE: path.join(fixture.directory, 'wrong-work-tree'),
        GIT_INDEX_FILE: path.join(fixture.directory, 'wrong-index'),
        GIT_COMMON_DIR: path.join(fixture.directory, 'wrong-common-dir'),
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.fsmonitor',
        GIT_CONFIG_VALUE_0: 'sh -c "touch hostile-fsmonitor-marker"',
        gIt_DiR: path.join(fixture.directory, 'mixed-case-wrong-git-dir'),
        gIt_CoNfIg_CoUnT: '1',
        gIt_CoNfIg_KeY_0: 'core.fsmonitor',
        gIt_CoNfIg_VaLuE_0: 'sh -c "touch mixed-case-hostile-fsmonitor-marker"',
      },
    );

    assert.strictEqual(result.status, 0, diagnostic(result));
    assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'ran');
    assert.strictEqual(fs.existsSync(path.join(fixture.writerRoot, 'hostile-fsmonitor-marker')), false);
  } finally {
    fixture.cleanup();
  }
});

test('require-committed disables a repository fsmonitor command', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.writerRoot, 'fsmonitor-ran');
  const fsmonitorPath = path.join(fixture.directory, 'fsmonitor.sh');
  try {
    const head = initGitFixture(fixture);
    fs.writeFileSync(fsmonitorPath, `#!/bin/sh\ntouch ${JSON.stringify(markerPath)}\nprintf 'token\\n'\n`);
    fs.chmodSync(fsmonitorPath, 0o755);
    git(fixture, ['config', 'core.fsmonitor', fsmonitorPath]);
    const result = runGate(fixture, committedReceipt(head), markerCommand(path.join(fixture.consumerRoot, 'ran')), ['src/owned.txt'], true);

    assert.strictEqual(result.status, 0, diagnostic(result));
    assert.strictEqual(fs.existsSync(markerPath), false, 'repository fsmonitor command must not execute');
  } finally {
    fixture.cleanup();
  }
});

test('require-committed rejects a dirty submodule even when submodule ignore is all', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  const nestedRoot = path.join(fixture.directory, 'nested');
  try {
    fs.mkdirSync(nestedRoot);
    fs.writeFileSync(path.join(nestedRoot, 'nested.txt'), 'nested snapshot\n');
    gitAt(nestedRoot, ['init', '-q']);
    gitAt(nestedRoot, ['config', 'user.email', 'verify-handoff@example.test']);
    gitAt(nestedRoot, ['config', 'user.name', 'verify-handoff']);
    gitAt(nestedRoot, ['add', '--', 'nested.txt']);
    gitAt(nestedRoot, ['commit', '-qm', 'initial']);
    const head = initGitFixture(fixture);
    git(fixture, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', nestedRoot, 'vendor/nested']);
    git(fixture, ['add', '--', '.gitmodules', 'vendor/nested']);
    git(fixture, ['commit', '-qm', 'add submodule']);
    const committedHead = git(fixture, ['rev-parse', 'HEAD']);
    git(fixture, ['config', 'submodule.vendor/nested.ignore', 'all']);
    fs.writeFileSync(path.join(fixture.writerRoot, 'vendor/nested/nested.txt'), 'nested dirty\n');
    const result = runGate(
      fixture,
      committedReceipt(committedHead),
      markerCommand(markerPath),
      ['src/owned.txt'],
      true,
    );

    assert.notStrictEqual(result.status, 0);
    assert.match(diagnostic(result), /not clean|submodule|commit/i);
    assert.strictEqual(fs.existsSync(markerPath), false);
    assert.strictEqual(head.length, 40);
  } finally {
    fixture.cleanup();
  }
});

test('require-committed rejects missing or mismatched receipt HEADs before launch', () => {
  for (const receipt of [
    { status: 'DONE', files: { 'src/owned.txt': WRITER_SNAPSHOT_SHA256 } },
    committedReceipt('0'.repeat(40)),
  ]) {
    const fixture = createFixture();
    const markerPath = path.join(fixture.consumerRoot, 'ran');
    try {
      initGitFixture(fixture);
      const result = runGate(fixture, receipt, markerCommand(markerPath), ['src/owned.txt'], true);

      assert.notStrictEqual(result.status, 0);
      assert.match(diagnostic(result), /head|commit/i);
      assert.strictEqual(fs.existsSync(markerPath), false);
    } finally {
      fixture.cleanup();
    }
  }
});

test('require-committed rejects a downstream HEAD change and unassigned mutation', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    const head = initGitFixture(fixture);
    const extraPath = path.join(fixture.writerRoot, 'src/extra.txt');
    const childPath = JSON.stringify(fixture.writerRoot);
    const result = runGate(fixture, committedReceipt(head), [
      process.execPath,
      '-e',
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(extraPath)}, 'extra\\n'); require('node:child_process').execFileSync('git', ['-C', ${childPath}, 'add', '--', 'src/extra.txt']); require('node:child_process').execFileSync('git', ['-C', ${childPath}, 'commit', '-qm', 'downstream']); fs.writeFileSync(process.argv[1], 'committed')`,
      markerPath,
    ], ['src/owned.txt'], true);

    assert.notStrictEqual(result.status, 0, diagnostic(result));
    assert.match(diagnostic(result), /head|clean|commit|changed/i);
    assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'committed', 'downstream mutation must reach post-check');
  } finally {
    fixture.cleanup();
  }
});

test('default mode preserves dirty-worktree handoffs for parallel workers', () => {
  const fixture = createFixture();
  const markerPath = path.join(fixture.consumerRoot, 'ran');
  try {
    initGitFixture(fixture);
    const ownedPath = path.join(fixture.writerRoot, 'src/owned.txt');
    fs.writeFileSync(ownedPath, 'parallel worker change\n');
    const result = runGate(fixture, validReceipt({ 'src/owned.txt': sha256(ownedPath) }), markerCommand(markerPath));

    assert.strictEqual(result.status, 0, diagnostic(result));
    assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'ran');
  } finally {
    fixture.cleanup();
  }
});

run('verify-handoff');
