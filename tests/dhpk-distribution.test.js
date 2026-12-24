'use strict';

const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const distribution = require('../scripts/lib/dhpk-distribution');
const { resolveCapabilitySelection } = require('../scripts/lib/capability-bundle-selection');
const agentPackage = require('../scripts/lib/agent-plugin-package');
const cursorPackage = require('../scripts/lib/cursor-plugin-package');
const agyPackage = require('../scripts/lib/agy-plugin-package');
const { createPreviewSourceSnapshot } = require('../scripts/lib/distribution-preview');

const ROOT = path.join(__dirname, '..');
const DISTRIBUTION_CHILD_TIMEOUT_MS = 120000;

function invoke(args, cwd = ROOT) {
  return spawnSync('bash', [path.join(cwd, 'bin', 'dhpk'), 'distribution', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: DISTRIBUTION_CHILD_TIMEOUT_MS,
  });
}

function invokeStandalone(args, cwd = ROOT) {
  return spawnSync('bash', [path.join(cwd, 'bin', 'dhpk-distribution'), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: DISTRIBUTION_CHILD_TIMEOUT_MS,
  });
}

function withCleanWorktree(callback) {
  const worktreeParent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-distribution-clean-'));
  const worktreeRoot = path.join(worktreeParent, 'checkout');
  let worktreeAdded = false;
  try {
    execFileSync('git', ['worktree', 'add', '--detach', worktreeRoot, 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    worktreeAdded = true;
    return callback(worktreeRoot);
  } finally {
    if (worktreeAdded) {
      execFileSync('git', ['worktree', 'remove', '--force', worktreeRoot], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    fs.rmSync(worktreeParent, { recursive: true, force: true });
  }
}

const AGY_ROUTE = /agy plugin (uninstall dhpk && agy plugin )?install \S*dist\/plugin/;
const CURSOR_ROUTE = /cp -R \S*dist\/plugin\S* ~\/\.cursor\/plugins\/local\/dhpk/;
const RETIRED = [
  ['agent-plugin', 'Cursor', CURSOR_ROUTE],
  ['cursor-plugin', 'Cursor', CURSOR_ROUTE],
  ['agy-plugin', 'Antigravity CLI', AGY_ROUTE],
];

test('retired codex-native CLI surface points to the Portable Core', () => {
  for (const operation of ['generate', 'preview', 'validate', 'verify', '--help']) {
    const result = invoke(['codex-native', operation]);
    assert.strictEqual(result.status, 64, operation);
    assert.match(result.stderr, /codex-native.*retired.*dist\/plugin/);
  }
});

test('every operation of a retired package surface ends with 64, names the native route and writes nothing', () => {
  withCleanWorktree((worktreeRoot) => {
    const output = path.join(path.dirname(worktreeRoot), 'package');
    for (const [surface, hostName, route] of RETIRED) {
      const commands = [
        ...['generate', 'preview', 'validate', 'verify', '--help'].map((operation) => [surface, operation]),
        ['build', surface],
        ['build', surface, '--help'],
        [surface],
        [surface, 'generate', '--output', output, '--version', '1.2.3'],
      ];
      for (const args of commands) {
        const label = args.join(' ');
        const text = invoke(args, worktreeRoot);
        assert.strictEqual(text.status, 64, `${label}: ${text.stdout}${text.stderr}`);
        assert.strictEqual(text.stdout, '', label);
        const opening = `dhpk distribution: ${surface} was retired by ADR-0045; ${hostName} installs dhpk from dist/plugin (`;
        assert.ok(text.stderr.startsWith(opening), `${label}: ${text.stderr}`);
        assert.match(text.stderr, route, label);
        const json = invoke([...args, '--json'], worktreeRoot);
        assert.deepStrictEqual([json.status, json.stdout, json.stderr], [64, '', text.stderr], `${label} --json`);
      }
    }
    assert.strictEqual(fs.existsSync(output), false);
    const status = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all', '--ignored'], {
      cwd: worktreeRoot, encoding: 'utf8',
    });
    assert.strictEqual(status, '', 'a refusal must write nothing');
  });
});

test('a retired surface is refused behind a leading option and through the standalone command', () => {
  for (const [surface] of RETIRED) {
    for (const result of [invoke(['--json', surface, 'validate']), invokeStandalone([surface, 'generate'])]) {
      assert.strictEqual(result.status, 64, result.stdout);
      assert.match(result.stderr, new RegExp(`${surface} was retired by ADR-0045`));
    }
  }
});

test('build is no longer a command for any other surface', () => {
  for (const args of [['build'], ['build', 'openai-submission', '--json'], ['build', '--help']]) {
    const result = invoke(args);
    assert.strictEqual(result.status, 64, args.join(' '));
    assert.match(result.stderr, /build is removed \(ADR-0045\)/);
  }
});

test('rejects an unknown retained surface before any package operation runs', () => {
  const result = invoke(['unknown-plugin', 'validate']);
  assert.strictEqual(result.status, 64);
  assert.match(result.stderr, /unknown surface/i);
});

test('rejects missing option values as usage instead of silently using defaults', () => {
  for (const args of [
    ['openai-submission', 'validate', '--output', '--json'],
    ['openai-submission', 'validate', '--output='],
    ['openai-submission', 'validate', '--version='],
  ]) {
    const result = invoke(args);
    assert.strictEqual(result.status, 64, result.stderr);
    assert.match(result.stderr, /option value is required/i);
  }
});

test('rejects every public profile selector before package generation can write output', () => {
  const retiredSelectors = [
    ['--profile', 'minimal'],
    ['--profile=full'],
    ['--profile', 'compat-v1'],
    ['--profile=common'],
  ];
  for (const selector of retiredSelectors) {
    const parsed = distribution.parseRequest(['openai-submission', 'validate', ...selector]);
    assert.strictEqual(parsed.ok, false, selector.join(' '));
    assert.strictEqual(parsed.status, 64);
    assert.match(parsed.error, /--profile.*(retired|unsupported|no longer)/i);
  }

  const temporaryRoot = makeTempDir('dhpk-distribution-profile-option-');
  const output = path.join(temporaryRoot, 'package');
  try {
    const result = invoke(['openai-submission', 'generate', '--output', output, '--profile', 'full', '--json']);
    assert.strictEqual(result.status, 64, result.stderr);
    assert.match(result.stderr, /--profile.*(retired|unsupported|no longer)/i);
    assert.strictEqual(fs.existsSync(output), false, 'a rejected profile selector must not materialize a package');
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('rejects preview for the formal OpenAI submission surface', () => {
  const parsed = distribution.parseRequest(['openai-submission', 'preview']);
  assert.strictEqual(parsed.ok, false);
  assert.strictEqual(parsed.status, 64);
  assert.match(parsed.error, /unknown operation 'preview'/);
});

test('preview snapshot rejects a source symlink that escapes it', () => {
  const root = fs.realpathSync(makeTempDir('dhpk-preview-escape-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Preview Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'preview-test@example.invalid'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base', '--allow-empty'], { cwd: root });
    fs.symlinkSync('/tmp', path.join(root, 'preview-escape-link'));
    assert.throws(() => createPreviewSourceSnapshot(root), /symlink escapes snapshot root/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('preview snapshot retains tracked files that match ignore rules', () => {
  const root = fs.realpathSync(makeTempDir('dhpk-preview-tracked-ignored-'));
  try {
    fs.writeFileSync(path.join(root, '.gitignore'), 'tracked-ignored.txt\n');
    fs.writeFileSync(path.join(root, 'tracked-ignored.txt'), 'base bytes\n');
    const binaryPath = path.join(root, 'tracked-binary.bin');
    fs.writeFileSync(binaryPath, Buffer.alloc(2 * 1024 * 1024, 0x41));
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Preview Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'preview-test@example.invalid'], { cwd: root });
    execFileSync('git', ['add', '-f', '.gitignore', 'tracked-ignored.txt', 'tracked-binary.bin'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    fs.writeFileSync(path.join(root, 'tracked-ignored.txt'), 'preview bytes\n');
    fs.writeFileSync(binaryPath, Buffer.alloc(2 * 1024 * 1024, 0xB2));
    const snapshot = createPreviewSourceSnapshot(root);
    try {
      assert.strictEqual(fs.readFileSync(path.join(snapshot.root, 'tracked-ignored.txt'), 'utf8'), 'preview bytes\n');
      assert.deepStrictEqual(fs.readFileSync(path.join(snapshot.root, 'tracked-binary.bin')), Buffer.alloc(2 * 1024 * 1024, 0xB2));
      assert.match(execFileSync('git', ['ls-files', '--error-unmatch', 'tracked-ignored.txt'], { cwd: snapshot.root, encoding: 'utf8' }), /tracked-ignored\.txt/);
    } finally {
      snapshot.cleanup();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dirty tracked text preview snapshot matches the source worktree', () => {
  const root = fs.realpathSync(makeTempDir('dhpk-preview-tracked-text-'));
  try {
    fs.writeFileSync(path.join(root, 'CONTEXT.md'), 'old\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Preview Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'preview-test@example.invalid'], { cwd: root });
    execFileSync('git', ['add', 'CONTEXT.md'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    fs.writeFileSync(path.join(root, 'CONTEXT.md'), 'new\n');
    const before = {
      head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }),
      index: execFileSync('git', ['diff', '--cached', '--binary'], { cwd: root, encoding: 'buffer' }),
      worktree: fs.readFileSync(path.join(root, 'CONTEXT.md')),
    };
    const snapshot = createPreviewSourceSnapshot(root);
    try {
      assert.strictEqual(fs.readFileSync(path.join(snapshot.root, 'CONTEXT.md'), 'utf8'), 'new\n');
      assert.strictEqual(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }), before.head);
      assert.deepStrictEqual(execFileSync('git', ['diff', '--cached', '--binary'], { cwd: root, encoding: 'buffer' }), before.index);
      assert.deepStrictEqual(fs.readFileSync(path.join(root, 'CONTEXT.md')), before.worktree);
      const snapshotRoot = snapshot.root;
      snapshot.cleanup();
      assert.strictEqual(fs.existsSync(snapshotRoot), false);
    } catch (error) {
      snapshot.cleanup();
      throw error;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('standalone flow-guide materializes its declared dependency closure on every native surface', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const expected = [
    'rules/execution-policy-kernel.md',
    'rules/execution-policy.md',
    'scripts/lib/flow-handoff-contract.js',
  ];
  const physicalTmp = fs.realpathSync(os.tmpdir());
  const temporaryRoot = fs.mkdtempSync(path.join(physicalTmp, 'dhpk-standalone-surfaces-'));
  const sourceCommit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  try {
    const compileCases = [
      ['agent-plugin', agentPackage.compileAgentPluginPackage],
      ['cursor-plugin', cursorPackage.compileCursorPackage],
    ];
    for (const [surface, compile] of compileCases) {
      const selection = resolveCapabilitySelection({ inventory, surface, standaloneSkillIds: ['flow-guide'] });
      assert.strictEqual(selection.ok, true, `${surface}: ${selection.error && selection.error.message}`);
      const compiled = compile({
        root: ROOT,
        outDir: path.join(temporaryRoot, surface),
        inventory,
        profileSelection: selection.value,
      });
      const destinations = new Set(compiled.plan.entries.map((entry) => entry.destination));
      for (const relative of expected) assert.ok(destinations.has(relative), `${surface} is missing ${relative}`);
    }

    const agySelection = resolveCapabilitySelection({ inventory, surface: 'agy-plugin', standaloneSkillIds: ['flow-guide'] });
    assert.strictEqual(agySelection.ok, true, agySelection.error && agySelection.error.message);
    const agyRoot = path.join(temporaryRoot, 'agy-plugin');
    const agy = agyPackage.materializeAgyPluginPackage({
      root: ROOT,
      inventory,
      outDir: agyRoot,
      sourceCommit,
      profileSelection: agySelection.value,
    });
    for (const relative of expected) assert.ok(agy.files.includes(relative), `agy-plugin is missing ${relative}`);
    assert.strictEqual(agyPackage.validateAgyPluginPackage(agyRoot, {
      inventory,
      profileSelection: agySelection.value,
    }).ok, true);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('help flags, zero args, and valid prefixes emit canonical usage on stdout while invalid args fail 64', () => {
  const runners = [
    ['bin/dhpk distribution', (args) => invoke(args)],
    ['bin/dhpk-distribution', (args) => invokeStandalone(args)],
  ];
  for (const [name, runCli] of runners) {
    for (const args of [[], ['--help'], ['-h']]) {
      const result = runCli(args);
      const label = `${name} ${args.join(' ') || '(no args)'}`;
      assert.strictEqual(result.status, 0, `${label}: ${result.stderr}`);
      assert.strictEqual(result.stderr, '', label);
      assert.match(result.stdout, /^usage: dhpk distribution <surface> <operation> \[options\]/m, label);
      assert.match(result.stdout, /^surfaces: openai-submission$/m, label);
      assert.match(result.stdout, /^operations: generate \| validate \| verify$/m, label);
      assert.doesNotMatch(result.stdout, /build|preview|agent-plugin|cursor-plugin|agy-plugin/, label);
    }
    const validPrefixes = [
      ['openai-submission', '--help'],
      ['openai-submission', 'validate', '--json', '--help'],
      ['openai-submission', 'validate', '--json', '-h'],
    ];
    for (const args of validPrefixes) {
      const result = runCli(args);
      const label = `${name} ${args.join(' ')}`;
      assert.strictEqual(result.status, 0, `${label}: ${result.stderr}`);
      assert.strictEqual(result.stderr, '', label);
      assert.match(result.stdout, /^usage: dhpk distribution /m, label);
    }
    const invalidWithHelp = [
      ['help'],
      ['--bogus', '--help'],
      ['bogus', '--help'],
      ['--output', '--help'],
      ['--output', '-h'],
      ['build', 'codex-native', '--help'],
      ['codex-native', 'bogus', '--help'],
      ['openai-submission', 'preview', '--help'],
      ['openai-submission', 'validate', '--bogus', '--help'],
      ['openai-submission', 'validate', 'extra', '--help'],
    ];
    for (const args of invalidWithHelp) {
      const result = runCli(args);
      const label = `${name} ${args.join(' ')}`;
      assert.strictEqual(result.status, 64, label);
      assert.strictEqual(result.stdout, '', label);
      assert.match(result.stderr, /^dhpk distribution: /, label);
    }
  }
});

run('dhpk-distribution');
