'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { mkRepo, rmRepo, runHook } = require('./_lib/hookharness');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(ROOT, 'modules/xcode-tooling/hooks/pre-commit-swift-build.sh');
const BUILD_DOC = path.join(ROOT, 'skills/swift/references/build.md');
const RECEIPT_SCHEMA = 'dhpk.swift-build-receipt.v1';

function git(repo, args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function writeRel(repo, rel, content = 'let feature = true\n') {
  const file = path.join(repo, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function stage(repo, rels) {
  const result = spawnSync('git', ['add', '--', ...rels], { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git add failed: ${result.stderr}`);
}

function writeTool(bin, name) {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
fs.appendFileSync(process.env.RECEIPT_TOOL_LOG, JSON.stringify({
  tool: path.basename(process.argv[1]),
  argv: process.argv.slice(2),
}) + '\\n');
`);
  fs.chmodSync(file, 0o755);
}

function writeXcrunStub(bin) {
  const file = path.join(bin, 'xcrun');
  fs.writeFileSync(file, `#!/usr/bin/env node
process.stdout.write('    iPhone 17 (00000000-0000-0000-0000-000000000000)\\n');
`);
  fs.chmodSync(file, 0o755);
}

function withScenario(kind, fn) {
  const repo = mkRepo({ prefix: 'dhpk-swift-receipt-', gitConfig: true });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-swift-receipt-bin-'));
  const logPath = path.join(repo, 'tool-calls.jsonl');
  try {
    writeTool(bin, kind === 'xcode' ? 'xcodebuild' : 'swift');
    if (kind === 'xcode') {
      writeXcrunStub(bin);
      fs.mkdirSync(path.join(repo, 'App.xcodeproj'));
      writeRel(repo, 'Sources/Feature.swift');
      stage(repo, ['Sources/Feature.swift']);
    } else {
      writeRel(repo, 'Package.swift', '// swift-tools-version:5.9\n');
      writeRel(repo, 'Sources/Feature.swift');
      stage(repo, ['Sources/Feature.swift']);
    }
    return fn({ repo, bin, logPath, stagedTree: git(repo, ['write-tree']) });
  } finally {
    rmRepo(repo);
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

function receipt(repo, rel, value) {
  const file = path.join(repo, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function passReceipt(tree, extra = {}) {
  return { schema: RECEIPT_SCHEMA, tree, verdict: 'PASS', ...extra };
}

function runSwiftHook({ repo, bin, logPath }, receiptPath, options = {}) {
  return runHook(HOOK, {
    payload: {
      tool_name: 'Bash',
      tool_input: { command: options.command || 'git commit -m audit' },
    },
    cwd: repo,
    projectDir: repo,
    timeout: 15000,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      RECEIPT_TOOL_LOG: logPath,
      CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_SKIP_TESTS: options.skipTests === false ? 'false' : 'true',
      CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_RECEIPT: receiptPath,
      CLAUDE_PLUGIN_OPTION_SWIFT_TEST_ONLY: options.testOnly || '',
      CLAUDE_PLUGIN_OPTION_SWIFT_TEST_SKIP: options.testSkip || '',
      ...(options.scheme ? { CLAUDE_PLUGIN_OPTION_XCODE_SCHEME: options.scheme } : {}),
    },
  });
}

function calls(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function assertSkipped(result, configuredPath, logPath) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(result.stderr.includes(`[pre-commit-swift] SKIPPED (receipt ${configuredPath})`), result.stderr);
  assert.doesNotMatch(result.stderr, /\[pre-commit-swift\] (?:OK|PASS)/);
  assert.deepStrictEqual(calls(logPath), []);
}

function assertFallback(result, configuredPath, reason, logPath, tool) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(
    result.stderr.includes(`[pre-commit-swift] receipt not used (${reason}): ${configuredPath}`),
    result.stderr,
  );
  const toolCalls = calls(logPath);
  assert.ok(toolCalls.some((call) => call.tool === tool && call.argv[0] === 'build'), JSON.stringify(toolCalls));
}

test('xcodebuild receives target filters on test and leaves build arguments unchanged', () => {
  withScenario('xcode', ({ repo, bin, logPath }) => {
    const result = runSwiftHook({ repo, bin, logPath }, '', {
      scheme: 'App',
      skipTests: false,
      testOnly: 'AppTests,CoreTests/ParserTests',
      testSkip: 'AppUITests',
    });

    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(calls(logPath).map((call) => call.argv), [
      ['build', '-scheme', 'App', '-destination', 'generic/platform=iOS Simulator', '-quiet'],
      [
        'test', '-scheme', 'App', '-destination', 'platform=iOS Simulator,name=iPhone 17', '-quiet',
        '-only-testing:AppTests', '-only-testing:CoreTests/ParserTests', '-skip-testing:AppUITests',
      ],
    ]);
    assert.match(result.stderr, /filter/i);
    assert.match(result.stderr, /AppTests/);
    assert.match(result.stderr, /AppUITests/);
  });
});

test('SwiftPM receives one filter and skip argument per configured test target', () => {
  withScenario('swift', ({ repo, bin, logPath }) => {
    const result = runSwiftHook({ repo, bin, logPath }, '', {
      skipTests: false,
      testOnly: 'ParserTests',
      testSkip: 'AppUITests',
    });

    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(calls(logPath).map((call) => call.argv), [
      ['build'],
      ['test', '--filter', 'ParserTests', '--skip', 'AppUITests'],
    ]);
    assert.match(result.stderr, /filter/i);
    assert.match(result.stderr, /ParserTests/);
    assert.match(result.stderr, /AppUITests/);
  });
});

test('empty test target options preserve the existing xcodebuild and SwiftPM arguments', () => {
  withScenario('xcode', ({ repo, bin, logPath }) => {
    const result = runSwiftHook({ repo, bin, logPath }, '', { scheme: 'App', skipTests: false });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(calls(logPath).map((call) => call.argv), [
      ['build', '-scheme', 'App', '-destination', 'generic/platform=iOS Simulator', '-quiet'],
      ['test', '-scheme', 'App', '-destination', 'platform=iOS Simulator,name=iPhone 17', '-quiet'],
    ]);
  });

  withScenario('swift', ({ repo, bin, logPath }) => {
    const result = runSwiftHook({ repo, bin, logPath }, '', { skipTests: false });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(calls(logPath).map((call) => call.argv), [['build'], ['test']]);
  });
});

test('invalid test target entries name the option and stop before any build tool runs', () => {
  for (const [option, value] of [
    ['testOnly', '-derivedDataPath'],
    ['testSkip', 'A;B'],
  ]) {
    withScenario('swift', ({ repo, bin, logPath }) => {
      const result = runSwiftHook({ repo, bin, logPath }, '', { [option]: value });
      assert.strictEqual(result.status, 2, result.stderr);
      assert.ok(result.stderr.includes(option === 'testOnly' ? 'swift_test_only' : 'swift_test_skip'), result.stderr);
      assert.deepStrictEqual(calls(logPath), []);
    });
  }
});

test('SwiftPM receipt for the staged tree skips build and tests using a relative path', () => {
  withScenario('swift', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = '.receipts/pass.json';
    receipt(repo, configuredPath, passReceipt(stagedTree, { source: 'consumer-check' }));
    assertSkipped(runSwiftHook({ repo, bin, logPath }, configuredPath), configuredPath, logPath);
  });
});

test('Xcode receipt for the staged tree skips the configured xcodebuild gate using an absolute path', () => {
  withScenario('xcode', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = receipt(repo, '.receipts/xcode-pass.json', passReceipt(stagedTree));
    assertSkipped(
      runSwiftHook({ repo, bin, logPath }, configuredPath, { scheme: 'App' }),
      configuredPath,
      logPath,
    );
  });
});

test('tree-mismatched receipt falls back to the SwiftPM build', () => {
  withScenario('swift', ({ repo, bin, logPath }) => {
    const configuredPath = '.receipts/other-tree.json';
    receipt(repo, configuredPath, passReceipt('another-tree'));
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath),
      configuredPath,
      'tree-mismatch',
      logPath,
      'swift',
    );
  });
});

test('missing receipt falls back to the SwiftPM build', () => {
  withScenario('swift', ({ repo, bin, logPath }) => {
    const configuredPath = '.receipts/missing.json';
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath),
      configuredPath,
      'missing',
      logPath,
      'swift',
    );
  });
});

test('invalid JSON and wrong schema receipts fall back as malformed', () => {
  for (const [name, contents] of [
    ['invalid-json', '{not json'],
    ['wrong-schema', JSON.stringify({ schema: 'other.v1', tree: 'tree', verdict: 'PASS' })],
  ]) {
    withScenario('swift', ({ repo, bin, logPath }) => {
      const configuredPath = `.receipts/${name}.json`;
      receipt(repo, configuredPath, contents);
      assertFallback(
        runSwiftHook({ repo, bin, logPath }, configuredPath),
        configuredPath,
        'malformed',
        logPath,
        'swift',
      );
    });
  }
});

test('receipt without a string tree falls back as malformed', () => {
  withScenario('swift', ({ repo, bin, logPath }) => {
    const configuredPath = '.receipts/no-tree.json';
    receipt(repo, configuredPath, { schema: RECEIPT_SCHEMA, verdict: 'PASS' });
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath),
      configuredPath,
      'malformed',
      logPath,
      'swift',
    );
  });
});

test('non-PASS verdict falls back to the SwiftPM build', () => {
  withScenario('swift', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = '.receipts/fail.json';
    receipt(repo, configuredPath, { schema: RECEIPT_SCHEMA, tree: stagedTree, verdict: 'FAIL' });
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath),
      configuredPath,
      'verdict',
      logPath,
      'swift',
    );
  });
});

test('commit -a with a matching receipt falls back because it can commit worktree changes', () => {
  withScenario('swift', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = '.receipts/pass.json';
    receipt(repo, configuredPath, passReceipt(stagedTree));
    writeRel(repo, 'Sources/Feature.swift', 'let feature = false\n');
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath, { command: 'git commit -a -m audit' }),
      configuredPath,
      'not-plain-commit',
      logPath,
      'swift',
    );
  });
});

test('a commit pathspec with a matching receipt falls back to the SwiftPM build', () => {
  withScenario('swift', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = '.receipts/pass.json';
    receipt(repo, configuredPath, passReceipt(stagedTree));
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath, {
        command: 'git commit -m audit Sources/Feature.swift',
      }),
      configuredPath,
      'not-plain-commit',
      logPath,
      'swift',
    );
  });
});

test('a preceding git add with a matching receipt falls back to the SwiftPM build', () => {
  withScenario('swift', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = '.receipts/pass.json';
    receipt(repo, configuredPath, passReceipt(stagedTree));
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath, {
        command: 'git add -A && git commit -m audit',
      }),
      configuredPath,
      'not-plain-commit',
      logPath,
      'swift',
    );
  });
});

test('a plain commit with a matching receipt falls back when a tracked file is unstaged', () => {
  withScenario('swift', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = '.receipts/pass.json';
    receipt(repo, configuredPath, passReceipt(stagedTree));
    writeRel(repo, 'Sources/Feature.swift', 'let feature = false\n');
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath, { command: 'git commit -m audit' }),
      configuredPath,
      'unstaged',
      logPath,
      'swift',
    );
  });
});

test('a commit using another index never uses the receipt', () => {
  withScenario('swift', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = '.receipts/pass.json';
    receipt(repo, configuredPath, passReceipt(stagedTree));
    const result = runSwiftHook({ repo, bin, logPath }, configuredPath, {
      command: `GIT_INDEX_FILE=${path.join(repo, '.git/alt-index')} git commit -m audit`,
    });
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /not a literal path/);
    assert.doesNotMatch(result.stderr, /SKIPPED \(receipt/);
  });
});

test('git -C with allowed commit options still uses a matching receipt', () => {
  withScenario('swift', ({ repo, bin, logPath, stagedTree }) => {
    const configuredPath = '.receipts/pass.json';
    receipt(repo, configuredPath, passReceipt(stagedTree));
    assertSkipped(
      runSwiftHook({ repo, bin, logPath }, configuredPath, {
        command: `git -C ${repo} commit -q -m audit`,
      }),
      configuredPath,
      logPath,
    );
  });
});

test('a tree-mismatched Xcode receipt falls back to xcodebuild build', () => {
  withScenario('xcode', ({ repo, bin, logPath }) => {
    const configuredPath = '.receipts/other-tree.json';
    receipt(repo, configuredPath, passReceipt('another-tree'));
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath, { scheme: 'App' }),
      configuredPath,
      'tree-mismatch',
      logPath,
      'xcodebuild',
    );
  });
});

test('unmerged index falls back to the SwiftPM build', () => {
  withScenario('swift', ({ repo, bin, logPath }) => {
    git(repo, ['checkout', '-b', 'base']);
    writeRel(repo, 'Sources/Conflict.swift', 'let value = "base"\n');
    stage(repo, ['Sources/Conflict.swift']);
    git(repo, ['commit', '-q', '-m', 'base']);
    git(repo, ['checkout', '-q', '-b', 'other']);
    writeRel(repo, 'Sources/Conflict.swift', 'let value = "other"\n');
    stage(repo, ['Sources/Conflict.swift']);
    git(repo, ['commit', '-q', '-m', 'other']);
    git(repo, ['checkout', '-q', 'base']);
    writeRel(repo, 'Sources/Conflict.swift', 'let value = "base-branch"\n');
    stage(repo, ['Sources/Conflict.swift']);
    git(repo, ['commit', '-q', '-m', 'base branch']);
    const merge = spawnSync('git', ['merge', 'other'], { cwd: repo, encoding: 'utf8' });
    assert.strictEqual(merge.status, 1, merge.stderr);
    writeRel(repo, 'Sources/Feature.swift', 'let feature = false\n');
    stage(repo, ['Sources/Feature.swift']);
    const configuredPath = '.receipts/pass.json';
    receipt(repo, configuredPath, passReceipt('not-computed'));
    assertFallback(
      runSwiftHook({ repo, bin, logPath }, configuredPath),
      configuredPath,
      'unmerged',
      logPath,
      'swift',
    );
  });
});

test('[skip-swift-build] via -m still bypasses the build receipt and build', () => {
  withScenario('swift', ({ repo, bin, logPath }) => {
    const result = runSwiftHook({ repo, bin, logPath }, '.receipts/unused.json', {
      command: "git commit -m '[skip-swift-build]'",
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(calls(logPath), []);
  });
});

test('hook messages and Swift build reference say the marker reads only -m and --message', () => {
  const hookText = fs.readFileSync(HOOK, 'utf8');
  const buildText = fs.readFileSync(BUILD_DOC, 'utf8');
  for (const [name, text] of [['hook', hookText], ['build reference', buildText]]) {
    assert.match(text.replace(/\s+/g, ' '), /only `-m` \/ `--message`/i, `${name} must document the marker limit`);
  }
});

run('pre-commit-swift-receipt');
