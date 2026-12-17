'use strict';
const { test, run, assert } = require('./_lib/tinytest');
const { copyDereferenced } = require('./_lib/copy-dereferenced');

// Behavioral coverage for the installer provider/bootstrap contract.
// Every installer invocation remains a real child process so exit status,
// stdout JSON, process-group cleanup, and cwd restoration stay under test.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const {
  projectCodexInstall,
  flowDriveOracleMessage,
} = require('./_lib/flow-drive-published-files');
const fixtures = require('./_lib/install-codex-skills-fixtures');

const {
  ROOT,
  HOOK,
  INSTALLER_CHILD_TIMEOUT_MS,
  runInstaller,
  projectRoot,
  copyDistributionInventory,
} = fixtures;

const COMMON_SKILL_IDS = [
  'flow-guide',
  'code-trace',
  'change-verdict',
  'diff-review',
  'flow-drive',
  'git-smart-commit',
  'release-creator',
  'tdd',
  'create-pr',
  'git-worktree',
  'failure-diagnose',
  'lesson-learn',
  'proposal-analyze',
  'doc-maintain',
  'precommit',
  'repo-verify',
  'ui-ux-verify',
];

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', HOOK], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, `syntax error: ${res.stderr}`);
});

test('fresh Codex install selects the common collection and keeps Flow Drive portable', () => {
  const scratch = projectRoot();
  try {
    const installed = runInstaller(scratch, ['--copy', '--force']);
    assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    const receipt = JSON.parse(fs.readFileSync(
      path.join(scratch, '.codex', '.dhpk-installed.json'),
      'utf8',
    ));
    assert.strictEqual(receipt.profileId, 'common');
    assert.deepStrictEqual([...receipt.selectedStableIds].sort(), [...COMMON_SKILL_IDS].sort());
    assert.deepStrictEqual([...receipt.emittedStableIds].sort(), [...COMMON_SKILL_IDS].sort());
    assert.deepStrictEqual(receipt.runtimeSupportStableIds, []);
    for (const name of ['dhpk-cli-dispatch-context', 'dhpk-cli-transport', 'dhpk-codex-bridge', 'dhpk-agy-fast-worker']) {
      assert.ok(!receipt.managed_entries.skills[name], `${name} must remain retired`);
    }
    assert.ok(!fs.existsSync(path.join(scratch, '.codex', 'skills', 'flow-drive')));
    const flowDrive = path.join(scratch, '.agents', 'skills', 'flow-drive');
    assert.deepStrictEqual(fs.readdirSync(path.join(flowDrive, 'scripts')), ['plan-tickets.js'],
      'the native task skill installs only the read-only ticket planner, no separate runtime');
    assert.ok(fs.statSync(path.join(flowDrive, 'references', 'migration.md')).isFile());
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('fresh install materializes the current worker and Terra role payload byte-for-byte', () => {
  const scratch = projectRoot();
  try {
    const installed = runInstaller(scratch, ['--copy', '--force']);
    assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    const receiptPath = path.join(scratch, '.codex', '.dhpk-installed.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    for (const role of ['worker.toml', 'ui-verifier.toml', 'scoped-worker.toml']) {
      const source = path.join(ROOT, 'codex', 'agents', role);
      const destination = path.join(scratch, '.codex', 'agents', role);
      assert.strictEqual(fs.readFileSync(destination, 'utf8'), fs.readFileSync(source, 'utf8'), role);
      assert.ok(receipt.managed_entries.agents[role], `receipt must own ${role}`);
    }
    for (const role of ['ui-verifier.toml', 'scoped-worker.toml']) {
      const content = fs.readFileSync(path.join(scratch, '.codex', 'agents', role), 'utf8');
      assert.doesNotMatch(content, /^model\s*=/m);
      assert.match(content, /model_reasoning_effort =/);
      assert.match(content, /developer_instructions =/);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('Codex installer and harness-setup adapter reject retired profile flags before writes', () => {
  for (const args of [['--profile', 'minimal'], ['--profile=compat-v1']]) {
    const scratch = projectRoot();
    try {
      const result = runInstaller(scratch, args);
      assert.strictEqual(result.status, 64, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /profile.*(?:retired|removed|supported)/i);
      assert.strictEqual(fs.existsSync(path.join(scratch, '.codex')), false,
        'a retired profile flag must be rejected before creating the project projection');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  const scratch = projectRoot();
  const adapter = path.join(ROOT, 'skills', 'harness-setup', 'scripts', 'install-codex-project.sh');
  try {
    const result = spawnSync('bash', [adapter, '--profile=full'], {
      cwd: scratch,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(result.status, 64, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /profile.*(?:retired|removed|supported)/i);
    assert.strictEqual(fs.existsSync(path.join(scratch, '.codex')), false,
      'the portable adapter must reject retired profile flags before project writes');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('harness adapter uses the canonical installer only at the exact checkout skill root', () => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-codex-checkout-fallback-')));
  const checkout = path.join(temp, 'checkout');
  const lookalike = path.join(temp, 'lookalike');
  const relativeAdapter = path.join('skills', 'harness-setup', 'scripts', 'install-codex-project.sh');
  const relativeInstaller = path.join('scripts', 'hooks', 'install-codex-skills.sh');
  try {
    fs.mkdirSync(checkout, { recursive: true });
    const initialized = spawnSync('git', ['init', '--quiet', checkout], { encoding: 'utf8', timeout: 10000 });
    assert.strictEqual(initialized.status, 0, initialized.stderr);
    for (const [source, relative, mode] of [
      [HOOK, relativeInstaller, 0o755],
      [path.join(ROOT, 'skills', 'harness-setup', 'scripts', 'install-codex-project.sh'), relativeAdapter, 0o755],
    ]) {
      const target = path.join(checkout, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      fs.chmodSync(target, mode);
    }

    const checkoutAdapter = path.join(checkout, relativeAdapter);
    const checkoutHelp = spawnSync('bash', [checkoutAdapter, '--help'], {
      cwd: temp,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(checkoutHelp.status, 0, `${checkoutHelp.stdout}\n${checkoutHelp.stderr}`);
    assert.match(checkoutHelp.stdout, /--migrate/);

    fs.mkdirSync(lookalike, { recursive: true });
    for (const [source, relative] of [
      [HOOK, relativeInstaller],
      [path.join(ROOT, 'skills', 'harness-setup', 'scripts', 'install-codex-project.sh'), relativeAdapter],
    ]) {
      const target = path.join(lookalike, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      fs.chmodSync(target, 0o755);
    }
    const lookalikeResult = spawnSync('bash', [path.join(lookalike, relativeAdapter), '--help'], {
      cwd: temp,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notStrictEqual(lookalikeResult.status, 0,
      'a similarly named ancestor without Git checkout identity must not supply the helper');
    assert.match(lookalikeResult.stderr, /BLOCKED_RESOURCE_MISSING/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('shared surface diagnostics do not hard-code Codex wording', () => {
  const source = fs.readFileSync(HOOK, 'utf8');
  assert.doesNotMatch(source, /project \.codex (?:install lock|receipt) is not a regular file/);
  assert.doesNotMatch(source, /another Codex installer is already reconciling this project/);
  assert.doesNotMatch(source, /rollback backup symlink escapes the Codex root/);
});

test('--help invocation is a safe no-op (no .codex/ created, exit 0)', () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ics-')));
  try {
    const env = { ...process.env };
    const res = spawnSync('bash', [HOOK, '--help'], {
      cwd: scratch,
      env,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.match(res.stdout, /--migrate/);
    assert.match(res.stdout, /--uninstall/);
    assert.ok(!fs.existsSync(path.join(scratch, '.codex')),
      'expected --help to provably no-op: no .codex/ directory created');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('installer child timeout stays bounded for parallel CI package setup', () => {
  assert.strictEqual(INSTALLER_CHILD_TIMEOUT_MS, 60_000);
});

test('enabled dhpk native plugin blocks project sync before writes even with --force', () => {
  const scratch = projectRoot();
  try {
    const result = runInstaller(scratch, ['--copy', '--force', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_JSON: JSON.stringify({
        installed: [{ pluginId: 'dhpk@dhpk', enabled: true, version: '0.53.0' }],
        available: [],
      }),
    });
    assert.strictEqual(result.status, 2, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.state, 'blocked');
    assert.strictEqual(report.reasonCode, 'CODEX_NATIVE_PLUGIN_ENABLED');
    assert.deepStrictEqual(report.providerCheck, {
      status: 'ENABLED',
      pluginId: 'dhpk@dhpk',
      enabled: true,
      version: '0.53.0',
    });
    assert.ok(!fs.existsSync(path.join(scratch, '.codex')),
      'provider conflict must block before creating the project-local Codex root');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('enabled provider reports stale receipt and owned broken links before migration', () => {
  const scratch = projectRoot();
  const fakePlugin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ics-provider-receipt-plugin-')));
  const unrelatedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ics-provider-receipt-unrelated-')));
  try {
    copyDereferenced(path.join(ROOT, 'codex'), path.join(fakePlugin, 'codex'));
    fs.mkdirSync(path.join(fakePlugin, '.claude-plugin'), { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, '.claude-plugin', 'plugin.json'),
      path.join(fakePlugin, '.claude-plugin', 'plugin.json'),
    );
    const sourceVersion = JSON.parse(fs.readFileSync(
      path.join(fakePlugin, '.claude-plugin', 'plugin.json'),
      'utf8',
    )).version;
    copyDistributionInventory(fakePlugin);

    const inventoryPath = path.join(fakePlugin, 'manifests', 'distribution-inventory.json');
    const inventory = JSON.parse(fs.readFileSync(inventoryPath, 'utf8'));
    const retired = 'legacy-characterization-tests';
    const retiredEntry = inventory.skills.find((entry) => entry.name === retired);
    assert.ok(retiredEntry, 'fixture needs an active prefixed skill to retire');

    const installed = runInstaller(scratch, ['--force', '--skill', retiredEntry.id], fakePlugin);
    assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

    // Keep this provider-gating fixture on a still-prefixed historical skill;
    // the renamed tdd stable ID is covered by the dedicated migration cases.
    const replacement = inventory.skills.find((entry) => entry.id !== retiredEntry.id);
    assert.ok(retiredEntry && replacement, 'fixture needs a retired skill and active replacement');
    inventory.skills = inventory.skills.filter((entry) => entry.name !== retired);
    inventory.retired_skills = [
      {
        id: retiredEntry.id,
        name: retiredEntry.name,
        canonicalPath: retiredEntry.path,
        retiredIn: '0.54.1',
        reasonCode: 'provider-diagnostic-test',
        priorSurfaces: retiredEntry.surfaces,
        replacements: [{ kind: 'skill', id: replacement.id, mode: 'test-successor' }],
        rollback: { release: '0.54.0' },
      },
    ];
    fs.writeFileSync(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);

    const retiredTarget = path.join(scratch, '.codex', 'skills', retired);
    const retiredSource = path.join(fakePlugin, 'codex', 'skills', retired);
    const retiredReceiptPath = path.join(scratch, '.codex', '.dhpk-installed.json');
    const retiredReceipt = JSON.parse(fs.readFileSync(retiredReceiptPath, 'utf8'));
    const managedRetiredEntry = retiredReceipt.managed_entries.skills[retired];
    assert.ok(managedRetiredEntry, 'fixture must record the retired skill before source removal');
    // Recreate the historical symlink representation so this provider-gating
    // test continues to cover receipt-owned broken links after new installs
    // switch skill trees to physical copies.
    fs.rmSync(retiredTarget, { recursive: true, force: true });
    const retiredLink = path.relative(path.dirname(retiredTarget), retiredSource);
    fs.symlinkSync(retiredLink, retiredTarget, 'dir');
    managedRetiredEntry.mode = 'symlink';
    managedRetiredEntry.destination_target = retiredLink;
    managedRetiredEntry.ownership_marker = `symlink:skills/${retired}`;
    fs.rmSync(retiredSource, { recursive: true, force: true });
    fs.writeFileSync(retiredReceiptPath, `${JSON.stringify(retiredReceipt, null, 2)}\n`);
    assert.ok(fs.lstatSync(retiredTarget).isSymbolicLink(), 'historical fixture must be a project symlink');
    const unrelatedTarget = path.join(scratch, '.codex', 'skills', 'user-owned-link');
    fs.symlinkSync(unrelatedRoot, unrelatedTarget, 'dir');

    const receiptPath = retiredReceiptPath;
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    receipt.plugin_version = '0.53.0';
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    const receiptBeforeBlocked = fs.readFileSync(receiptPath, 'utf8');
    const retiredLinkBeforeBlocked = fs.readlinkSync(retiredTarget);
    const unrelatedLinkBeforeBlocked = fs.readlinkSync(unrelatedTarget);

    const enabled = runInstaller(scratch, ['--migrate', '--update', '--force', '--json'], fakePlugin, {
      DHPK_TEST_CODEX_PLUGIN_LIST_JSON: JSON.stringify({
        installed: [{ pluginId: 'dhpk@dhpk', enabled: true, version: sourceVersion }],
        available: [],
      }),
    });
    assert.strictEqual(enabled.status, 2, `${enabled.stdout}\n${enabled.stderr}`);
    const blocked = JSON.parse(enabled.stdout);
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.reasonCode, 'CODEX_NATIVE_PLUGIN_ENABLED');
    assert.strictEqual(blocked.receiptCheck.status, 'FOUND');
    assert.strictEqual(blocked.receiptCheck.pluginVersion, '0.53.0');
    assert.deepStrictEqual(blocked.receiptCheck.brokenSymlinkPaths, [`skills/${retired}`]);
    assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), receiptBeforeBlocked,
      'provider conflict must leave the stale receipt untouched');
    assert.strictEqual(fs.readlinkSync(retiredTarget), retiredLinkBeforeBlocked,
      'provider conflict must leave the broken owned link untouched');
    assert.strictEqual(fs.readlinkSync(unrelatedTarget), unrelatedLinkBeforeBlocked,
      'provider conflict must leave unrelated links untouched');

    const disabled = runInstaller(scratch, ['--migrate', '--update', '--force'], fakePlugin, {
      DHPK_TEST_CODEX_PLUGIN_LIST_JSON: JSON.stringify({
        installed: [{ pluginId: 'dhpk@dhpk', enabled: false, version: sourceVersion }],
        available: [],
      }),
    });
    assert.strictEqual(disabled.status, 0, `${disabled.stdout}\n${disabled.stderr}`);
    assert.throws(() => fs.lstatSync(retiredTarget), /ENOENT/,
      'disabled migration must remove the owned retired link');
    assert.ok(fs.lstatSync(unrelatedTarget).isSymbolicLink(),
      'disabled migration must preserve an unrelated symlink');
    assert.strictEqual(fs.readlinkSync(unrelatedTarget), unrelatedLinkBeforeBlocked);
    const migrated = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.strictEqual(migrated.plugin_version, sourceVersion);
    assert.ok(!migrated.managed_entries.skills[retired],
      'disabled migration must remove the retired entry from managed ownership');
    assert.ok(migrated.reconciliation.retired >= 1, JSON.stringify(migrated.reconciliation));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(fakePlugin, { recursive: true, force: true });
    fs.rmSync(unrelatedRoot, { recursive: true, force: true });
  }
});

test('enabled provider keeps blocked JSON intact for malformed receipt entries', () => {
  const scratch = projectRoot();
  try {
    const codexRoot = path.join(scratch, '.codex');
    const brokenTarget = path.join(codexRoot, 'skills', 'malformed-entry');
    fs.mkdirSync(path.dirname(brokenTarget), { recursive: true });
    fs.symlinkSync('missing-target', brokenTarget, 'dir');
    const receiptPath = path.join(codexRoot, '.dhpk-installed.json');
    const malformedEntryReceipt = {
      schema_version: 3,
      plugin_version: '0.53.0',
      managed_entries: {
        skills: {
          malformed: {
            source: 7,
            destination: 'skills/malformed-entry',
            mode: 'symlink',
            ownership_marker: 'symlink:7',
          },
        },
        agents: {},
        supporting_assets: {},
      },
    };
    fs.writeFileSync(receiptPath, `${JSON.stringify(malformedEntryReceipt, null, 2)}\n`);
    const receiptBefore = fs.readFileSync(receiptPath, 'utf8');

    const result = runInstaller(scratch, ['--update', '--force', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_JSON: JSON.stringify({
        installed: [{ pluginId: 'dhpk@dhpk', enabled: true, version: '0.54.1' }],
        available: [],
      }),
    });
    assert.strictEqual(result.status, 2, `${result.stdout}\n${result.stderr}`);
    const blocked = JSON.parse(result.stdout);
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.reasonCode, 'CODEX_NATIVE_PLUGIN_ENABLED');
    assert.strictEqual(blocked.receiptCheck.status, 'FOUND');
    assert.strictEqual(blocked.receiptCheck.pluginVersion, '0.53.0');
    assert.deepStrictEqual(blocked.receiptCheck.brokenSymlinkPaths, []);
    assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), receiptBefore);
    assert.strictEqual(fs.readlinkSync(brokenTarget), 'missing-target');

    const deeplyNestedReceipt = `${'['.repeat(12000)}${']'.repeat(12000)}`;
    fs.writeFileSync(receiptPath, deeplyNestedReceipt);
    const nestedReceiptBefore = fs.readFileSync(receiptPath, 'utf8');
    const nestedResult = runInstaller(scratch, ['--update', '--force', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_JSON: JSON.stringify({
        installed: [{ pluginId: 'dhpk@dhpk', enabled: true, version: '0.54.1' }],
        available: [],
      }),
    });
    assert.strictEqual(nestedResult.status, 2, `${nestedResult.stdout}\n${nestedResult.stderr}`);
    const nestedBlocked = JSON.parse(nestedResult.stdout);
    assert.strictEqual(nestedBlocked.state, 'blocked');
    assert.strictEqual(nestedBlocked.reasonCode, 'CODEX_NATIVE_PLUGIN_ENABLED');
    assert.strictEqual(nestedBlocked.receiptCheck.status, 'MALFORMED');
    assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), nestedReceiptBefore);
    assert.strictEqual(fs.readlinkSync(brokenTarget), 'missing-target');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('enabled provider evidence wins over malformed or earlier disabled plugin-list entries', () => {
  const payloads = [
    { installed: [{ broken: true }, { pluginId: 'dhpk@dhpk', enabled: true }], available: [] },
    {
      installed: [
        { pluginId: 'dhpk@dhpk', enabled: false },
        { pluginId: 'dhpk@dhpk', enabled: true },
      ],
      available: [],
    },
  ];
  for (const payload of payloads) {
    const scratch = projectRoot();
    try {
      const result = runInstaller(scratch, ['--copy', '--force', '--json'], ROOT, {
        DHPK_TEST_CODEX_PLUGIN_LIST_JSON: JSON.stringify(payload),
      });
      assert.strictEqual(result.status, 2, `${result.stdout}\n${result.stderr}`);
      assert.strictEqual(JSON.parse(result.stdout).providerCheck.status, 'ENABLED');
      assert.ok(!fs.existsSync(path.join(scratch, '.codex')),
        'all plugin-list entries must be inspected before project-local writes');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
});

test('unavailable Codex provider query is reported but does not block planning', () => {
  const scratch = projectRoot();
  try {
    const result = runInstaller(scratch, ['--copy', '--force', '--plan', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_EXIT: '1',
    });
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.providerCheck.status, 'UNAVAILABLE');
    assert.notStrictEqual(report.state, 'blocked');
    assert.ok(!fs.existsSync(path.join(scratch, '.codex')),
      '--plan must remain read-only when the provider query is unavailable');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('a provider query exit 124 is reported with its inner exit code and timeout flag', () => {
  const scratch = projectRoot();
  try {
    const result = runInstaller(scratch, ['--copy', '--force', '--plan', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_EXIT: '124',
    });
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.providerCheck.status, 'UNAVAILABLE');
    assert.strictEqual(report.providerCheck.probe.exitCode, 124, JSON.stringify(report.providerCheck));
    assert.strictEqual(report.providerCheck.probe.timedOut, true);
    assert.strictEqual(report.providerCheck.probe.signal, null);
    assert.ok(Number.isInteger(report.providerCheck.probe.durationMs));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('provider query slower than 3 seconds still reports AVAILABLE', () => {
  const scratch = projectRoot();
  try {
    const startedAt = process.hrtime.bigint();
    const result = runInstaller(scratch, ['--copy', '--force', '--plan', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_SLEEP_SECONDS: '4',
    });
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.strictEqual(JSON.parse(result.stdout).providerCheck.status, 'AVAILABLE');
    assert.ok(elapsedMs >= 4000, `expected the 4s plugin-list query to finish, took ${elapsedMs}ms`);
    assert.ok(elapsedMs < 15000, `expected the query not to wait out a long timeout, took ${elapsedMs}ms`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('DHPK_CODEX_PROBE_TIMEOUT_SECONDS bounds a hung provider query', () => {
  const scratch = projectRoot();
  try {
    const startedAt = Date.now();
    const result = runInstaller(scratch, ['--copy', '--force', '--plan', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_SLEEP_SECONDS: '8',
      DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '1',
    });
    const elapsedMs = Date.now() - startedAt;
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const providerCheck = JSON.parse(result.stdout).providerCheck;
    assert.strictEqual(providerCheck.status, 'UNAVAILABLE');
    assert.strictEqual(providerCheck.probe.timedOut, true, JSON.stringify(providerCheck));
    assert.strictEqual(providerCheck.probe.exitCode, null);
    assert.ok(elapsedMs < 5000, `expected the 1s override to expire promptly, took ${elapsedMs}ms`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('DHPK_CODEX_PROBE_TIMEOUT_MS wins over SECONDS and keeps sub-second precision', () => {
  const scratch = projectRoot();
  try {
    const startedAt = Date.now();
    const result = runInstaller(scratch, ['--copy', '--force', '--plan', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_SLEEP_SECONDS: '4',
      DHPK_CODEX_PROBE_TIMEOUT_MS: '1500',
      DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '9',
    });
    const elapsedMs = Date.now() - startedAt;
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const providerCheck = JSON.parse(result.stdout).providerCheck;
    assert.strictEqual(providerCheck.status, 'UNAVAILABLE');
    assert.strictEqual(providerCheck.probe.timedOut, true, JSON.stringify(providerCheck));
    assert.ok(elapsedMs < 3800, `expected the 1500ms override to expire before the 4s stub, took ${elapsedMs}ms`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('oversized provider output is capped before the child command finishes', () => {
  const scratch = projectRoot();
  try {
    const startedAt = Date.now();
    const result = runInstaller(scratch, ['--copy', '--force', '--plan', '--json'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_OVERSIZED: '1',
    });
    const elapsedMs = Date.now() - startedAt;
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.strictEqual(JSON.parse(result.stdout).providerCheck.status, 'UNAVAILABLE');
    assert.ok(elapsedMs < 2000, `expected capped output to terminate promptly, took ${elapsedMs}ms`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('provider timeout terminates descendants after the direct Codex process exits', () => {
  const scratch = projectRoot();
  const marker = path.join(scratch, 'background-survived');
  try {
    const result = runInstaller(scratch, ['--copy', '--force', '--plan', '--json'], ROOT, {
      DHPK_TEST_CODEX_BACKGROUND_MARKER: marker,
      DHPK_CODEX_PROBE_TIMEOUT_MS: '1000',
    });
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.strictEqual(JSON.parse(result.stdout).providerCheck.status, 'UNAVAILABLE');
    spawnSync('sleep', ['1.5']);
    assert.ok(!fs.existsSync(marker), 'timed-out provider query must terminate its whole process group');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('--uninstall remains available when the dhpk native plugin is enabled', () => {
  const scratch = projectRoot();
  try {
    const installed = runInstaller(scratch, ['--copy', '--force']);
    assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    const removed = runInstaller(scratch, ['--uninstall'], ROOT, {
      DHPK_TEST_CODEX_PLUGIN_LIST_JSON: JSON.stringify({
        installed: [{ pluginId: 'dhpk@dhpk', enabled: true, version: '0.53.0' }],
        available: [],
      }),
    });
    assert.strictEqual(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
    assert.ok(!fs.existsSync(path.join(scratch, '.codex', '.dhpk-installed.json')),
      'uninstall should remove the project receipt without requiring native-plugin removal');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('successful update emits no deprecation warning and preserves UTC receipt timestamps', () => {
  const scratch = projectRoot();
  try {
    const res = runInstaller(scratch, ['--copy', '--update'], ROOT, {
      PYTHONWARNINGS: 'error::DeprecationWarning',
    });
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stderr, /DeprecationWarning/);
    const receipt = JSON.parse(fs.readFileSync(
      path.join(scratch, '.codex', '.dhpk-installed.json'),
      'utf8',
    ));
    assert.match(receipt.installed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

function collectRelativeFiles(root, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...collectRelativeFiles(root, relative));
    else files.push(relative);
  }
  return files.sort();
}

test('Codex sync installs Flow Drive as instructions without a transport runtime', () => {
  const scratch = projectRoot();
  try {
    const result = runInstaller(scratch, ['--copy', '--force']);
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const receipt = JSON.parse(fs.readFileSync(path.join(scratch, '.codex', '.dhpk-installed.json'), 'utf8'));
    assert.ok(!receipt.selectedStableIds.includes('cli-dispatch-context'));
    assert.ok(!receipt.selectedStableIds.includes('cli-transport'));
    assert.ok(!receipt.emittedStableIds.includes('cli-dispatch-context'));
    assert.ok(!receipt.emittedStableIds.includes('cli-transport'));
    assert.deepStrictEqual(receipt.runtimeSupportStableIds, []);
    assert.ok(!receipt.managed_entries.skills['dhpk-cli-dispatch-context']);
    assert.ok(!receipt.managed_entries.skills['dhpk-cli-transport']);
    assert.ok(receipt.emittedStableIds.includes('flow-drive'));
    const expectedFlowDrive = projectCodexInstall();
    const flowDrive = path.join(scratch, '.agents/skills/flow-drive');
    assert.deepStrictEqual(
      fs.readdirSync(flowDrive).sort(),
      expectedFlowDrive.topLevelEntries,
      flowDriveOracleMessage('Codex install entries'),
    );
    assert.deepStrictEqual(
      fs.readdirSync(path.join(flowDrive, 'agents')).sort(),
      expectedFlowDrive.agentEntries,
      flowDriveOracleMessage('Codex install agents'),
    );
    assert.deepStrictEqual(
      fs.readdirSync(path.join(flowDrive, 'references')).sort(),
      expectedFlowDrive.referenceEntries,
      flowDriveOracleMessage('Codex install references'),
    );
    assert.deepStrictEqual(
      collectRelativeFiles(flowDrive),
      expectedFlowDrive.files,
      flowDriveOracleMessage('Codex install file tree'),
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

run('install-codex-skills');
