'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const OTHER_HOST_SIGNALS = ['CODEX_THREAD_ID', 'CURSOR_AGENT', 'ANTIGRAVITY_CONVERSATION_ID'];
const SCRIPT = path.join(ROOT, 'scripts', 'batch-ledger.js');
const HOOK = path.join(ROOT, 'scripts', 'hooks', 'session-start.sh');
const HEADER = '| task | worker | branch | worktree | next step |\n| --- | --- | --- | --- | --- |\n';
const ROW = '| #1 | - | - | - | write the test |\n';

function ledger({ rows = ROW, decisions = 'None.', resume = 'Run the test.', extra = '' } = {}) {
  return `# Batch ledger: test\n\n## Tasks\n\n${HEADER}${rows}\n## Open decisions\n\n${decisions}\n\n## Resume\n\n${resume}\n${extra}`;
}

function launch(command, args, cwd, { pid = '4242', input = '', signal } = {}) {
  const env = {
    ...process.env,
    CLAUDECODE: '1',
    CLAUDE_PLUGIN_ROOT: ROOT,
    CLAUDE_PROJECT_DIR: cwd,
    CLAUDE_PLUGIN_OPTION_MODULES: '',
    DHPK_DISPATCH_GLOBAL_SETTINGS: path.join(cwd, 'missing.json'),
  };
  for (const name of ['CLAUDE_PID', 'DHPK_HOST', ...OTHER_HOST_SIGNALS]) delete env[name];
  if (pid) env.CLAUDE_PID = pid;
  if (signal) env[signal] = '1';
  return spawnSync(command, args, { cwd, input, env, encoding: 'utf8', timeout: 20000 });
}

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
}

function withLedger(content, action, name = 'batch-ledger-test.md') {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-batch-ledger-')));
  try {
    git(scratch, ['init', '-q']);
    git(scratch, ['commit', '--allow-empty', '-q', '-m', 'init']);
    const directory = path.join(scratch, '.claude', 'artifacts', 'checkpoints');
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, name);
    fs.writeFileSync(file, content);
    action({
      scratch,
      file,
      marker: path.join(directory, 'next-ledger.json'),
      check: (options) => launch(process.execPath, [SCRIPT, 'check', file], scratch, options),
      start: (source, options) => {
        const input = JSON.stringify({ hook_event_name: 'SessionStart', source });
        const result = launch('bash', [HOOK], scratch, { ...options, input });
        assert.strictEqual(result.status, 0, result.stderr);
        return result.stdout.split('\n').filter((line) => line.includes('Batch Ledger:'));
      },
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test('a complete ledger passes and prints a resume prompt with its path', () => {
  withLedger(ledger(), ({ check, file, marker }) => {
    const result = check();
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`Resume prompt: Resume the batch from ${file}.`), result.stdout);
    assert.ok(result.stdout.includes('/clear'), result.stdout);
    assert.ok(fs.existsSync(marker));
  });
});

for (const signal of OTHER_HOST_SIGNALS) {
  test(`a session with ${signal} that inherits CLAUDE_PID writes no marker and keeps the one of the Claude session`, () => {
    withLedger(ledger(), ({ check, file, marker }) => {
      const passed = check({ signal });
      assert.strictEqual(passed.status, 0, passed.stderr);
      assert.ok(!fs.existsSync(marker));
      assert.ok(passed.stdout.includes('start a fresh conversation'), passed.stdout);
      assert.ok(!passed.stdout.includes('/clear'), passed.stdout);
      check();
      const before = fs.readFileSync(marker, 'utf8');
      fs.writeFileSync(file, ledger({ resume: '' }));
      assert.strictEqual(check({ signal }).status, 1);
      assert.strictEqual(fs.readFileSync(marker, 'utf8'), before);
    });
  });
}

test('without a Claude Code process the check prints the prompt and leaves no marker', () => {
  withLedger(ledger(), ({ check, marker }) => {
    const result = check({ pid: null });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('Resume prompt:') && !result.stdout.includes('/clear'), result.stdout);
    assert.ok(!fs.existsSync(marker));
  });
});

for (const [label, content, message] of [
  ['no task row', ledger({ rows: '' }), /Tasks has no row/],
  ['a row without a next step', ledger({ rows: '| #1 | - | - | - | - |\n' }), /has no next step/],
  ['a row without a task', ledger({ rows: '| | - | - | - | go |\n' }), /has no task/],
  ['an empty branch cell', ledger({ rows: '| #1 | - | | - | go |\n' }), /branch "" does not exist/],
  ['a backtick code fence', ledger({ resume: '```\ngo\n```' }), /code fence/],
  ['a row with too few cells', ledger({ rows: '| #1 | - | - |\n' }), /needs 5 cells/],
  ['other table columns', ledger().replace('| worker |', '| owner |'), /needs a table with the columns/],
  ['an extra heading', ledger({ extra: '\n## History\n\nold\n' }), /headings must be exactly/],
  ['an empty Open decisions section', ledger({ decisions: '' }), /Open decisions is empty/],
  ['an empty Resume section', ledger({ resume: '' }), /Resume is empty/],
  ['a missing branch', ledger({ rows: '| #1 | - | feat/gone | - | go |\n' }), /branch "feat\/gone" does not exist/],
  ['an unknown worktree', ledger({ rows: '| #1 | - | - | /nowhere/wt | go |\n' }), /is not the absolute path of a worktree/],
  ['more than 10000 bytes', ledger({ resume: 'x'.repeat(10000) }), /the limit is 10000/],
  ['a session scratch path', ledger({ resume: 'See /tmp/claude-1000/a.md' }), /a reboot removes/],
  ['a code fence', ledger({ resume: '~~~\ngo\n~~~' }), /code fence/],
]) {
  test(`a ledger with ${label} fails and leaves no marker`, () => {
    withLedger(content, ({ check, marker }) => {
      const result = check();
      assert.strictEqual(result.status, 1, result.stdout);
      assert.match(result.stderr, message);
      assert.ok(!fs.existsSync(marker));
    });
  });
}

test('a live branch in its own worktree passes, and a worktree with another branch fails', () => {
  withLedger('', ({ check, file, scratch }) => {
    const worktree = path.join(scratch, 'wt');
    git(scratch, ['branch', 'feat/other']);
    git(scratch, ['worktree', 'add', '-q', '-b', 'feat/live', worktree]);
    fs.writeFileSync(file, ledger({ rows: `| #1 | - | \`feat/live\` | \`${worktree}\` | go |\n` }));
    const passed = check();
    assert.strictEqual(passed.status, 0, passed.stderr);
    fs.writeFileSync(file, ledger({ rows: `| #1 | - | feat/live | ${worktree}/ | run a \\| b |\n` }));
    const variant = check();
    assert.strictEqual(variant.status, 0, variant.stderr);
    fs.writeFileSync(file, ledger({ rows: `| #1 | - | feat/other | ${worktree} | go |\n` }));
    assert.match(check().stderr, /does not have branch "feat\/other" checked out/);
  });
});

test('a remote-tracking branch and CRLF line ends pass', () => {
  withLedger(ledger({ rows: '| #1 | - | feat/remote | - | go |\n' }).replace(/\n/g, '\r\n'), ({ check, scratch }) => {
    git(scratch, ['update-ref', 'refs/remotes/origin/feat/remote', 'HEAD']);
    const result = check();
    assert.strictEqual(result.status, 0, result.stderr);
  });
});

test('a revision of a live branch and the remote HEAD are not branch names', () => {
  withLedger('', ({ check, file, scratch }) => {
    git(scratch, ['branch', 'feat/live']);
    git(scratch, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    git(scratch, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    for (const name of ['feat/live~0', 'HEAD', 'origin/HEAD']) {
      fs.writeFileSync(file, ledger({ rows: `| #1 | - | ${name} | - | go |\n` }));
      const result = check();
      assert.strictEqual(result.status, 1, name);
      assert.ok(result.stderr.includes(`branch "${name}" does not exist`), result.stderr);
    }
  });
});

test('an empty branch cell fails even when a remote ref has one segment', () => {
  withLedger(ledger({ rows: '| #1 | - |  | - | go |\n' }), ({ check, scratch }) => {
    git(scratch, ['update-ref', 'refs/remotes/solo', 'HEAD']);
    const result = check();
    assert.strictEqual(result.status, 1, result.stdout);
    assert.match(result.stderr, /branch "" does not exist/);
  });
});

test('a failed check takes back the marker of an earlier pass', () => {
  withLedger(ledger(), ({ check, file, marker }) => {
    assert.strictEqual(check().status, 0);
    fs.writeFileSync(file, ledger({ rows: '' }));
    assert.strictEqual(check({ pid: '99' }).status, 1);
    assert.ok(fs.existsSync(marker), 'another session must not remove the marker');
    assert.strictEqual(check().status, 1);
    assert.ok(!fs.existsSync(marker));
  });
});

test('a ledger outside the checkpoints directory is refused', () => {
  withLedger(ledger(), ({ file, scratch }) => {
    const outside = path.join(scratch, path.basename(file));
    fs.copyFileSync(file, outside);
    const result = launch(process.execPath, [SCRIPT, 'check', outside], scratch);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /reads ledgers only from/);
  });
});

test('uncommitted changes are named in a note', () => {
  withLedger(ledger(), ({ check, scratch }) => {
    fs.writeFileSync(path.join(scratch, 'draft.txt'), 'draft');
    assert.ok(check().stdout.includes(`NOTE uncommitted changes in ${scratch}`));
  });
});

test('a file with another name and a symbolic link are refused', () => {
  withLedger(ledger(), ({ check }) => assert.strictEqual(check().status, 2), 'notes.md');
  withLedger(ledger(), ({ check, file }) => {
    fs.renameSync(file, `${file}.real`);
    fs.symlinkSync(`${file}.real`, file);
    assert.strictEqual(check().status, 2);
  });
});

test('after /clear SessionStart names only the checked ledger, and only once', () => {
  withLedger(ledger(), ({ check, file, start }) => {
    fs.writeFileSync(path.join(path.dirname(file), 'batch-ledger-other.md'), ledger());
    assert.strictEqual(check().status, 0);
    const first = start('clear');
    assert.strictEqual(first.length, 1, first.join('\n'));
    assert.ok(first[0].includes(`Resume the batch from ${file}.`), first[0]);
    assert.ok(!first[0].includes('changed after its check'), first[0]);
    assert.strictEqual(start('clear').length, 2);
  });
});

test('another session, or another start of the session, does not take the checked ledger', () => {
  withLedger(ledger(), ({ check, file, marker, start }) => {
    assert.strictEqual(check().status, 0);
    const plain = `[dhpk dispatch] Batch Ledger: ${file}`;
    assert.deepStrictEqual(start('clear', { pid: '99' }), [plain]);
    assert.deepStrictEqual(start('clear', { pid: null }), [plain]);
    assert.deepStrictEqual(start('startup'), [plain]);
    assert.ok(fs.existsSync(marker));
  });
});

test('a ledger that changed after its check is named with a remark', () => {
  withLedger(ledger(), ({ check, file, start }) => {
    assert.strictEqual(check().status, 0);
    fs.appendFileSync(file, 'More.\n');
    assert.ok(start('clear')[0].includes('The ledger changed after its check.'));
  });
});

for (const [label, text] of [
  ['damaged JSON', '{'],
  ['a ledger path outside the directory', JSON.stringify({ ledger: '../batch-ledger-x.md', sha256: '', pid: '4242' })],
  ['a ledger that is gone', JSON.stringify({ ledger: 'batch-ledger-gone.md', sha256: '', pid: '4242' })],
]) {
  test(`a marker with ${label} falls back to the usual listing`, () => {
    withLedger(ledger(), ({ file, marker, start }) => {
      fs.writeFileSync(marker, text);
      fs.writeFileSync(path.join(path.dirname(marker), '..', 'batch-ledger-x.md'), ledger());
      assert.deepStrictEqual(start('clear'), [`[dhpk dispatch] Batch Ledger: ${file}`]);
    });
  });
}

test('SessionStart asks for the remaining work when a ledger has no task row', () => {
  withLedger(ledger({ rows: '' }), ({ file, start }) => {
    const lines = start('startup');
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].includes(`${file} has no task row`), lines[0]);
  });
});

test('wrong arguments exit 2 with the usage', () => {
  for (const args of [[], ['check'], ['other', 'x'], ['check', 'a', 'b']]) {
    const result = launch(process.execPath, [SCRIPT, ...args], os.tmpdir());
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /usage:/);
  }
});

run('batch-ledger');
