'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { materializeAgyPluginPackage, validateAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const {
  resolveAgyInstallRoot, inspectAgyInstallTargets, observeAgyInstallCandidate, resolveAgyInstallTarget,
  installAgyPlugin, migrateAgyPlugin, inspectAgyPlugin, sourceFileDigests, compareSourceInventory, rollbackAgyPlugin,
} = require('../scripts/lib/agy-plugin-install');
const { createTraversalBudget } = require('../scripts/lib/bounded-filesystem');
const {
  DEFAULT_PATH_CONTRACT, agyPathMatchers, loadAgyPathContract, resolveAgyConsumerPath, resolveAgyInstallPaths, validateAgyPathContract,
} = require('../scripts/lib/agy-path-contract');

const COMMIT = 'b'.repeat(40);
const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'install-agy-plugin.js');
const STATUS_CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const CANONICAL = '.gemini/config/plugins/dhpk';
const LEGACY = '.gemini/antigravity-cli/plugins/dhpk';

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const put = (root, relative, body = '', options) => {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), body, options);
};
const exists = (...parts) => fs.existsSync(path.join(...parts));
const withTmp = (fn) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agy-install-test-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
};
const rt = (name, fn) => test(name, () => withTmp((root) => fn(root, path.join(root, 'package'))));
const mat = (root, inventory, outDir, extra = {}) => materializeAgyPluginPackage({
  root, inventory, outDir, version: '0.39.0', sourceVersion: extra.version || '0.39.0', sourceCommit: COMMIT, ...extra,
});
const install = (output, targetRoot, mode = 'install') => installAgyPlugin({ sourceRoot: output, targetRoot, mode });
const inspect = (output, targetRoot) => inspectAgyPlugin({ sourceRoot: output, targetRoot });

function fixture(root, body = '# Agent\n') {
  put(root, 'agents/sample.md', ['---', 'name: sample', 'description: Sample', 'tools: ["view_file"]', 'model: inherit', '---', '', body].join('\n'));
  put(root, 'rules/sample.md', '# Rule\n');
  put(root, 'skills/dhpk-sample/SKILL.md', '---\nname: dhpk-sample\ndescription: Sample\n---\n# Skill\n');
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{ id: 'sample', path: 'skills/dhpk-sample', surfaces: ['agy-plugin'] }],
    modules: [],
    surface_membership: { 'agy-plugin': ['sample'] },
    agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
  };
}

function build(root, sourceName, outName, { body, version = '0.39.0', includeRule = true, extraRule } = {}) {
  const source = path.join(root, sourceName);
  const output = path.join(root, outName);
  const inventory = fixture(source, body);
  if (!includeRule) inventory.agy_plugin.rules = [];
  if (extraRule) {
    const relative = extraRule.path || 'rules/added.md';
    put(source, relative, extraRule.body || '# Added\n');
    inventory.agy_plugin.rules = [...inventory.agy_plugin.rules, relative];
  }
  mat(source, inventory, output, { version });
  return { source, output };
}

const packageFixture = (root, body) => build(root, 'source', 'package', { body });
const packageVariantFixture = (root, name, options) => build(root, `${name}-source`, `${name}-package`, options);

function installedVariant(root, options = {}) {
  const installed = packageVariantFixture(root, 'installed', options);
  const target = path.join(root, 'owned-target');
  install(installed.output, target);
  return { ...installed, target };
}

function inspectVariantDrift(root, oldOptions, newOptions) {
  const target = path.join(root, 'owned-target');
  install(packageVariantFixture(root, 'old', oldOptions).output, target);
  return inspect(packageVariantFixture(root, 'new', newOptions).output, target);
}

test('canonical AGY package agent selections resolve to existing source files', () => {
  const inventory = require('../manifests/distribution-inventory.json');
  const missing = inventory.agy_plugin.agents.filter((agent) => !fs.existsSync(path.join(ROOT, 'agents', agent)));
  assert.deepStrictEqual(missing, [], 'AGY package selections must resolve before materialization');
});

rt('AGY skill selection preserves canonical skills when a module shares the ID', (root, output) => {
  const source = path.join(root, 'source');
  const inventory = fixture(source);
  inventory.modules = [{ id: 'sample', path: 'modules/sample', surfaces: ['claude-module'] }];
  mat(source, inventory, output);
  assert.strictEqual(read(output, 'skills/dhpk-sample/SKILL.md'), read(source, 'skills/dhpk-sample/SKILL.md'));
});

rt('AGY skill selection rejects module-only IDs even when their path resembles a skill', (root, output) => {
  const source = path.join(root, 'source');
  const inventory = fixture(source);
  inventory.modules = inventory.skills;
  inventory.skills = [];
  assert.throws(() => mat(source, inventory, output), /unknown skill ID: sample/);
});

test('resolves the documented user AGY install location', () => {
  assert.strictEqual(resolveAgyInstallRoot('/tmp/demo-home'), '/tmp/demo-home/.gemini/config/plugins/dhpk');
});

rt('classifies an absent target as canonical and a legacy target without mutating it', (root) => {
  const first = packageFixture(root, '# First\n');
  const absent = inspectAgyInstallTargets({ sourceRoot: first.output, homeDirectory: root });
  assert.strictEqual(absent.status, 'PASS');
  assert.strictEqual(absent.target_role, 'canonical');
  assert.strictEqual(absent.state, 'READY');

  const legacy = path.join(root, LEGACY);
  install(first.output, legacy);
  const before = read(legacy, 'provenance.json');
  const report = inspectAgyInstallTargets({ sourceRoot: first.output, homeDirectory: root });
  assert.strictEqual(report.status, 'PASS');
  assert.strictEqual(report.classification, 'LEGACY_OWNED');
  assert.strictEqual(report.state, 'LEGACY');
  assert.match(report.next_action, /migrate/);
  assert.strictEqual(read(legacy, 'provenance.json'), before);
  assert.throws(() => resolveAgyInstallTarget({ homeDirectory: root }), /legacy installation/);
});

rt('blocks ambiguous canonical and legacy targets and migrates only with explicit intent', (root) => {
  const first = packageFixture(root, '# First\n');
  const canonical = path.join(root, CANONICAL);
  const legacy = path.join(root, LEGACY);
  install(first.output, canonical);
  install(first.output, legacy);
  const ambiguous = inspectAgyInstallTargets({ sourceRoot: first.output, homeDirectory: root });
  assert.strictEqual(ambiguous.status, 'BLOCKED');
  assert.strictEqual(ambiguous.classification, 'AMBIGUOUS_TARGETS');
  assert.throws(() => resolveAgyInstallTarget({ homeDirectory: root }), /ambiguous/);

  fs.rmSync(canonical, { recursive: true, force: true });
  const migrated = migrateAgyPlugin({ sourceRoot: first.output, homeDirectory: root });
  assert.strictEqual(migrated.status, 'PASS');
  assert.strictEqual(migrated.classification, 'MIGRATED_LEGACY');
  assert.ok(exists(canonical, 'provenance.json'));
  assert.ok(!exists(legacy, 'provenance.json'));
});

rt('ignores empty and incidental legacy directories after migration', (root) => {
  const first = packageFixture(root, '# First\n');
  install(first.output, path.join(root, LEGACY));
  migrateAgyPlugin({ sourceRoot: first.output, homeDirectory: root });

  const empty = inspectAgyInstallTargets({ sourceRoot: first.output, homeDirectory: root });
  assert.strictEqual(empty.status, 'PASS', JSON.stringify(empty));
  assert.strictEqual(empty.target_role, 'canonical');

  put(root, `${LEGACY}/.DS_Store`, 'incidental\n');
  const incidental = inspectAgyInstallTargets({ sourceRoot: first.output, homeDirectory: root });
  assert.strictEqual(incidental.status, 'PASS', JSON.stringify(incidental));
  assert.strictEqual(incidental.target_role, 'canonical');
  assert.ok(exists(root, CANONICAL, 'provenance.json'));
});

rt('keeps a foreign legacy checkout visible beside the canonical target', (root) => {
  const first = packageFixture(root, '# First\n');
  install(first.output, path.join(root, CANONICAL));
  fs.mkdirSync(path.join(root, LEGACY, '.git'), { recursive: true });
  put(root, `${LEGACY}/plugin.json`, '{"name":"foreign"}\n');

  const report = inspectAgyInstallTargets({ sourceRoot: first.output, homeDirectory: root });
  assert.strictEqual(report.status, 'BLOCKED');
  assert.strictEqual(report.classification, 'AMBIGUOUS_TARGETS');
  assert.ok(report.candidates.some((candidate) => candidate.role === 'legacy-1' && candidate.exists));
  assert.match(report.next_action, /target|ambiguity/i);
});

rt('lifecycle observation distinguishes invalid receipts and modified managed content', (root) => {
  const first = packageFixture(root, '# First\n');
  const target = path.join(root, CANONICAL);
  install(first.output, target);
  fs.appendFileSync(path.join(target, 'agents/sample.md'), '\n# local edit\n');
  const modified = observeAgyInstallCandidate({ role: 'canonical', root: target });
  assert.strictEqual(modified.installed, true);
  assert.strictEqual(modified.classification, 'MODIFIED_MANAGED');

  put(target, 'provenance.json', '{not-json}\n');
  const invalid = observeAgyInstallCandidate({ role: 'canonical', root: target });
  assert.strictEqual(invalid.installed, true);
  assert.strictEqual(invalid.classification, 'INVALID_RECEIPT');
});

rt('installs, updates, and rolls back only receipt-owned files', (root) => {
  const target = path.join(root, 'home', LEGACY);
  const installed = install(packageFixture(root, '# First\n').output, target);
  assert.ok(installed.installed.includes('provenance.json'));
  assert.ok(exists(target, 'agents/sample.md'));
  put(target, 'user-owned.txt', 'keep\n');

  const updated = install(packageFixture(root, '# Second\n').output, target, 'update');
  assert.ok(updated.previousReceipt);
  assert.ok(read(target, 'agents/sample.md').includes('# Second'));

  const rolledBack = rollbackAgyPlugin({ targetRoot: target });
  assert.ok(rolledBack.removed.includes('provenance.json'));
  assert.ok(exists(target, 'user-owned.txt'));
  assert.ok(!exists(target, 'agents/sample.md'));
});

rt('rejects foreign collisions and changed owned files', (root) => {
  const first = packageFixture(root, '# First\n');
  const foreign = path.join(root, 'foreign-target');
  put(foreign, 'plugin.json', '{"name":"someone-else"}\n');
  assert.throws(() => install(first.output, foreign), /collision/);
  assert.strictEqual(read(foreign, 'plugin.json'), '{"name":"someone-else"}\n');

  const target = path.join(root, 'owned-target');
  install(first.output, target);
  fs.appendFileSync(path.join(target, 'agents/sample.md'), '\nuser edit\n');
  assert.throws(() => rollbackAgyPlugin({ targetRoot: target }), /collision/);
  assert.ok(exists(target, 'provenance.json'));

  const metadataTarget = path.join(root, 'metadata-target');
  install(first.output, metadataTarget);
  fs.appendFileSync(path.join(metadataTarget, 'fingerprints.json'), '\n');
  assert.throws(() => rollbackAgyPlugin({ targetRoot: metadataTarget }), /collision/);
  assert.ok(exists(metadataTarget, 'plugin.json'));

  const symlinkTarget = path.join(root, 'symlink-target');
  install(first.output, symlinkTarget);
  const outsideMetadata = path.join(root, 'outside-fingerprints.json');
  const metadata = path.join(symlinkTarget, 'fingerprints.json');
  fs.copyFileSync(metadata, outsideMetadata);
  fs.unlinkSync(metadata);
  fs.symlinkSync(outsideMetadata, metadata);
  assert.throws(() => rollbackAgyPlugin({ targetRoot: symlinkTarget }), /collision|symlink|regular file/);
  assert.ok(exists(symlinkTarget, 'plugin.json'));
});

test('keeps the live installation unchanged when staging fails', () => {
  const originalCopyFileSync = fs.copyFileSync;
  try {
    withTmp((root) => {
      const target = path.join(root, 'atomic-target');
      install(packageFixture(root, '# First\n').output, target);
      put(target, 'user-owned.txt', 'keep\n');
      const beforeReceipt = read(target, 'provenance.json');

      const second = packageFixture(root, '# Second\n');
      fs.copyFileSync = (...args) => {
        if (String(args[1]).endsWith(path.join('rules', 'sample.md'))) throw new Error('injected AGY staging failure');
        return originalCopyFileSync(...args);
      };
      assert.throws(() => install(second.output, target, 'update'), /injected AGY staging failure/);
      assert.strictEqual(read(target, 'provenance.json'), beforeReceipt);
      assert.ok(read(target, 'agents/sample.md').includes('# First'));
      assert.strictEqual(read(target, 'user-owned.txt'), 'keep\n');
      assert.deepStrictEqual(
        fs.readdirSync(path.dirname(target)).filter((name) => name.includes('.agy-plugin-stage-') || name.includes('.agy-plugin-backup-')),
        [],
      );
    });
  } finally {
    fs.copyFileSync = originalCopyFileSync;
  }
});

rt('read-only inspection classifies a foreign Git checkout with bounded evidence', (root) => {
  const first = packageFixture(root, '# Source\n');
  const target = path.join(root, 'foreign-target');
  fs.mkdirSync(path.join(target, '.git'), { recursive: true });
  put(target, 'plugin.json', JSON.stringify({ name: 'dhpk', version: '0.38.0' }) + '\n');
  const beforeManifest = read(target, 'plugin.json');
  const report = inspect(first.output, target);
  assert.strictEqual(report.status, 'BLOCKED');
  assert.strictEqual(report.state, 'BLOCKED');
  assert.strictEqual(report.classification, 'FOREIGN_CHECKOUT');
  assert.strictEqual(report.target.git_marker.present, true);
  assert.strictEqual(report.target.manifest.version, '0.38.0');
  assert.strictEqual(report.target.receipt.present, false);
  assert.ok(report.diff.counts.changed >= 1, JSON.stringify(report));
  assert.ok(report.diff.counts.missing >= 1, JSON.stringify(report));
  assert.ok(report.diff.changed_preview.length <= report.diff.preview_limit);
  assert.ok(report.diff.missing_preview.length <= report.diff.preview_limit);
  assert.match(report.next_action, /back up|move|retire/i);
  assert.strictEqual(report.mutation.performed, false);
  assert.strictEqual(read(target, 'plugin.json'), beforeManifest);
  assert.deepStrictEqual(fs.readdirSync(target).sort(), ['.git', 'plugin.json']);
});

rt('read-only inspection reports an owned current target without mutation', (root) => {
  const first = packageFixture(root, '# Current\n');
  const target = path.join(root, 'owned-target');
  install(first.output, target);
  const beforeReceipt = read(target, 'provenance.json');
  const report = inspect(first.output, target);
  assert.strictEqual(report.status, 'PASS');
  assert.strictEqual(report.state, 'CURRENT');
  assert.strictEqual(report.classification, 'AGY_OWNED');
  assert.strictEqual(report.diff.counts.changed, 0);
  assert.strictEqual(report.diff.counts.missing, 0);
  assert.strictEqual(report.diff.counts.same, report.source.file_count);
  assert.strictEqual(report.mutation.performed, false);
  assert.strictEqual(read(target, 'provenance.json'), beforeReceipt);
});

rt('read-only inspection treats intact same-version source drift as stale', (root) => {
  const target = path.join(root, 'owned-target');
  install(packageFixture(root, '# First\n').output, target);
  const beforeTargetReceipt = read(target, 'provenance.json');

  const second = packageFixture(root, '# Second\n');
  const beforeSource = read(second.output, 'agents/sample.md');
  const report = inspect(second.output, target);

  assert.strictEqual(report.status, 'PASS');
  assert.strictEqual(report.state, 'STALE');
  assert.strictEqual(report.classification, 'AGY_OWNED');
  assert.ok(report.diff.counts.changed >= 1, JSON.stringify(report));
  assert.match(report.next_action, /update/i);
  assert.strictEqual(read(second.output, 'agents/sample.md'), beforeSource);
  assert.strictEqual(read(target, 'provenance.json'), beforeTargetReceipt);
});

const added = { path: 'rules/added.md', body: '# Added\n' };
const drift = (name, oldOptions, newOptions, check) => rt(name, (root) => {
  const report = inspectVariantDrift(root, oldOptions, newOptions);
  assert.strictEqual(report.status, 'PASS');
  assert.strictEqual(report.state, 'STALE');
  assert.strictEqual(report.classification, 'AGY_OWNED');
  check(report);
});
const changedDrift = (report) => {
  assert.ok(report.diff.counts.changed >= 1, JSON.stringify(report));
  assert.match(report.next_action, /update/i);
};
const addedDrift = (report) => assert.ok(report.diff.missing_preview.includes('rules/added.md'), JSON.stringify(report));
const removedDrift = (version) => (report) => {
  assert.strictEqual(report.source.version, version);
  assert.strictEqual(report.source.file_count, 5);
};

drift('read-only inspection reports changed source as stale across versions',
  { version: '0.39.0', body: '# First\n' }, { version: '0.40.0', body: '# Second\n' }, changedDrift);
drift('read-only inspection reports added source as stale across versions',
  { version: '0.39.0', includeRule: false }, { version: '0.40.0', extraRule: added }, addedDrift);
drift('read-only inspection reports removed source as stale across versions',
  { version: '0.39.0' }, { version: '0.40.0', includeRule: false }, removedDrift('0.40.0'));
drift('read-only inspection reports added source as stale at the same version',
  { version: '0.39.0', includeRule: false }, { version: '0.39.0', extraRule: added }, addedDrift);
drift('read-only inspection reports removed source as stale at the same version',
  { version: '0.39.0' }, { version: '0.39.0', includeRule: false }, removedDrift('0.39.0'));

const blocked = (name, classification, { options, prepare = () => {}, after = () => {} } = {}) => rt(name, (root) => {
  const installed = installedVariant(root, options);
  const sourceRoot = prepare(installed, root) || installed.output;
  const report = inspect(sourceRoot, installed.target);
  assert.strictEqual(report.status, 'BLOCKED');
  assert.strictEqual(report.state, 'BLOCKED');
  assert.strictEqual(report.classification, classification);
  after(report, root);
});
const nextWithoutRule = (root) => packageVariantFixture(root, 'next', { version: '0.40.0', includeRule: false }).output;
const appendTo = (relative, text) => ({ target }) => fs.appendFileSync(path.join(target, relative), text);

blocked('read-only inspection blocks a changed receipt-owned file', 'OWNED_CHANGED', {
  prepare: appendTo('agents/sample.md', '\nuser edit\n'),
});
blocked('read-only inspection blocks a missing receipt-owned file after source removal', 'OWNED_CHANGED', {
  prepare: ({ target }, root) => {
    fs.unlinkSync(path.join(target, 'rules/sample.md'));
    return nextWithoutRule(root);
  },
});
blocked('read-only inspection blocks missing receipt fingerprint metadata', 'OWNED_CHANGED', {
  prepare: ({ target }) => fs.unlinkSync(path.join(target, 'fingerprints.json')),
});
blocked('read-only inspection blocks tampered receipt metadata', 'OWNED_CHANGED', {
  prepare: appendTo('provenance.json', ' '),
});
blocked('read-only inspection blocks tampered fingerprint metadata', 'OWNED_CHANGED', {
  prepare: appendTo('fingerprints.json', ' '),
});
blocked('read-only inspection blocks an unsafe removed receipt-owned path', 'UNSAFE_TARGET', {
  prepare: ({ target }, root) => {
    fs.writeFileSync(path.join(root, 'outside-rule.md'), '# outside\n');
    fs.unlinkSync(path.join(target, 'rules/sample.md'));
    fs.symlinkSync(path.join(root, 'outside-rule.md'), path.join(target, 'rules/sample.md'));
    return nextWithoutRule(root);
  },
  after: (report, root) => assert.strictEqual(read(root, 'outside-rule.md'), '# outside\n'),
});
blocked('read-only inspection blocks an unowned file colliding with a new source path', 'OWNED_CHANGED', {
  options: { includeRule: false },
  prepare: ({ target }, root) => {
    put(target, 'rules/new-rule.md', '# New\n');
    return packageVariantFixture(root, 'next', {
      version: '0.40.0', includeRule: false, extraRule: { path: 'rules/new-rule.md', body: '# New\n' },
    }).output;
  },
  after: (report) => assert.ok(report.diff.counts.same >= 1, JSON.stringify(report)),
});

rt('inspection does not follow a symlinked target ancestor', (root) => {
  const first = packageFixture(root, '# Source\n');
  const target = path.join(root, 'unsafe-target');
  const outside = path.join(root, 'outside-agy');
  fs.mkdirSync(path.join(outside, 'agents'), { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(path.join(outside, 'agents'), path.join(target, 'agents'));
  const report = inspect(first.output, target);
  assert.strictEqual(report.status, 'BLOCKED');
  assert.ok(report.diff.unsafe_preview.includes('agents/sample.md'), JSON.stringify(report));
  assert.strictEqual(fs.readdirSync(outside, { withFileTypes: true }).length, 1);
});

rt('read-only inspection classifies an invalid receipt as foreign', (root) => {
  const first = packageFixture(root, '# Source\n');
  const target = path.join(root, 'invalid-receipt-target');
  fs.mkdirSync(path.join(target, '.git'), { recursive: true });
  put(target, 'plugin.json', '{"name":"dhpk","version":"0.38.0"}\n');
  put(target, 'provenance.json', '{not-json}\n');
  const report = inspect(first.output, target);
  assert.strictEqual(report.status, 'BLOCKED');
  assert.strictEqual(report.classification, 'FOREIGN_CHECKOUT');
  assert.strictEqual(report.target.receipt.present, true);
  assert.strictEqual(report.target.receipt.valid, false);
});

rt('inventory reads enforce one aggregate byte budget across files', (root) => {
  put(root, 'one.txt', '12345');
  put(root, 'two.txt', '67890');
  const files = ['one.txt', 'two.txt'];
  const budget = () => createTraversalBudget({ maxBytes: 9 });
  assert.throws(() => sourceFileDigests(root, files, budget()), /maximum fingerprint byte budget/);
  const target = path.join(root, 'target');
  for (const file of files) {
    put(target, file);
    fs.copyFileSync(path.join(root, file), path.join(target, file));
  }
  assert.throws(() => compareSourceInventory(root, target, files, {}, budget()), /maximum fingerprint byte budget/);
});

// ---- AGY package suite ----

function writeFixture(root, { includeHarnessReference = false, withProjectionContract = false, omitSelectionPolicy = false } = {}) {
  put(root, 'agents/sample.md', ['---', 'name: sample', 'description: Sample agent', 'tools: Read, Bash', 'model: sonnet', 'color: blue', '---', '', '# Sample', ''].join('\n'));
  put(root, 'rules/sample.md', '# Rule\n');
  put(root, 'skills/dhpk-sample/references/guide.md', '# Guide\n');
  const skillLines = ['---', 'name: dhpk-sample', 'description: Sample skill', '---', '', '# Skill', ''];
  if (includeHarnessReference) {
    put(root, 'skills/harness-setup/SKILL.md', ['---', 'name: harness-setup', 'description: Harness governance skill', '---', '', '# Harness Revise', ''].join('\n'));
    skillLines.push('Use @skills/harness-setup/references/harness-directory-contract.md when resolving a harness.');
  }
  put(root, 'skills/dhpk-sample/SKILL.md', `${skillLines.join('\n')}\n`);
  const inventory = {
    schema: 'dhpk.distribution-inventory.v2',
    surfaces: ['agy-plugin'],
    skills: [
      { id: 'sample', path: 'skills/dhpk-sample', surfaces: ['agy-plugin'] },
      ...(includeHarnessReference ? [{ id: 'harness-setup', path: 'skills/harness-setup', surfaces: ['agy-plugin'] }] : []),
    ],
    modules: [],
    surface_membership: { 'agy-plugin': ['sample', ...(includeHarnessReference ? ['harness-setup'] : [])] },
    agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
  };
  if (withProjectionContract) {
    inventory.projection_contract = {
      schema: 'dhpk.distribution-projection-contract.v1',
      compiler: { id: 'distribution-compiler', version: '1' },
      symlink_policies: ['forbid'],
      surfaces: {
        'agy-plugin': {
          adapter: 'agy-plugin',
          owner: 'agy-plugin',
          symlink_policy: 'forbid',
          verification_stages: ['structural'],
          ...(omitSelectionPolicy ? {} : { selection_policy: { source: 'surface_membership', precedence: ['surface_membership'] } }),
        },
      },
    };
  }
  return inventory;
}

const materializeFixture = (root, outDir, options) => mat(root, writeFixture(root, options), outDir);

function brokenRelativeMarkdownLinks(packageRoot) {
  const broken = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!entry.name.endsWith('.md')) continue;
      const relative = path.relative(packageRoot, absolute).split(path.sep).join('/');
      for (const match of fs.readFileSync(absolute, 'utf8').matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        const target = match[1].trim();
        if (!target || target.startsWith('#') || /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/)/.test(target)) continue;
        const pathPart = target.split('#', 1)[0].trim();
        if (pathPart && !fs.existsSync(path.resolve(path.dirname(absolute), pathPart))) broken.push(`${relative} -> ${target}`);
      }
    }
  };
  walk(packageRoot);
  return broken;
}

rt('materializes and validates a contained AGY package', (root, outDir) => {
  const result = materializeFixture(root, outDir);
  const checked = validateAgyPluginPackage(outDir, { inventory: writeFixture(root), expectedVersion: '0.39.0' });
  assert.strictEqual(checked.ok, true, checked.errors.join('; '));
  assert.ok(result.files.includes('agents/sample.md'));
  assert.ok(result.files.includes('skills/dhpk-sample/SKILL.md'));
  assert.ok(!read(root, 'agents', 'sample.md').includes('model: pro'));
});

rt('AGY generation requires the inventory-owned selection policy', (root, outDir) => {
  assert.throws(
    () => materializeFixture(root, outDir, { withProjectionContract: true, omitSelectionPolicy: true }),
    /selection policy/,
  );
});

rt('AGY selection policy can use entry surfaces without a duplicate membership map', (root, outDir) => {
  const inventory = writeFixture(root, { withProjectionContract: true });
  delete inventory.surface_membership['agy-plugin'];
  inventory.projection_contract.surfaces['agy-plugin'].selection_policy = { source: 'entry_surfaces', precedence: ['entry_surfaces'] };
  assert.deepStrictEqual(mat(root, inventory, outDir).receipt.selection.selectedStableIds, ['sample']);
});

rt('rewrites source-tree harness references to an AGY skill target', (root, outDir) => {
  materializeFixture(root, outDir, { includeHarnessReference: true });
  const projected = read(outDir, 'skills', 'dhpk-sample', 'SKILL.md');
  assert.ok(projected.includes('harness-setup'));
  assert.ok(!projected.includes('@skills/harness-setup/references/harness-directory-contract.md'));
});

rt('copies selected skill reference assets so relative links stay reachable', (root, outDir) => {
  const result = materializeFixture(root, outDir);
  assert.ok(result.files.includes('skills/dhpk-sample/references/guide.md'));
  assert.strictEqual(read(outDir, 'skills', 'dhpk-sample', 'references', 'guide.md'), '# Guide\n');
});

rt('AGY projection rewrites canonical documentation links instead of emitting broken relative paths', (root, outDir) => {
  const canonicalUrl = 'https://github.com/hmj1026/dhpk/blob/main/docs/contracts/reviewer-contract.md';
  const inventory = writeFixture(root);
  put(root, 'docs/contracts/reviewer-contract.md', '# Reviewer contract\n');
  put(root, 'agents/sample.md', [
    '---', 'name: sample', 'description: Sample agent', 'tools: Read, Bash', 'model: sonnet', '---', '', '# Sample', '',
    '[Reviewer contract](../docs/contracts/reviewer-contract.md)', '',
  ].join('\n'));
  mat(root, inventory, outDir);

  const projected = read(outDir, 'agents', 'sample.md');
  assert.match(projected, new RegExp(`\\(${canonicalUrl.replace(/[.*+?^${}()|[\\]\\]/g, '\\\\$&')}\\)`));
  assert.doesNotMatch(projected, /\]\(\.\.\/docs\//);
  assert.deepStrictEqual(brokenRelativeMarkdownLinks(outDir), []);
});

rt('AGY projection preserves the complete execution-policy mechanics reference', (root, outDir) => {
  const inventory = writeFixture(root);
  put(root, 'rules/sample.md', [
    '# Execution policy fixture',
    '',
    'Full checkpoint mechanics and envelope rules live in `${CLAUDE_PLUGIN_ROOT}/skills/flow-guide/references/review-gate-mechanics.md`.',
    '',
  ].join('\n'));
  mat(root, inventory, outDir);
  assert.match(read(outDir, 'rules', 'sample.md'), /Full checkpoint mechanics\s+and envelope rules live in `?\$\{CLAUDE_PLUGIN_ROOT\}\/skills\/flow-guide\/references\/review-gate-mechanics\.md`?\./);
});

rt('minimal AGY profile carries declared transport runtime support without widening receipt selection', (root, outDir) => {
  const inventory = writeFixture(root, { withProjectionContract: true });
  put(root, 'skills/dhpk-runtime/SKILL.md', ['---', 'name: dhpk-runtime', 'description: Runtime support', '---', '', '# Runtime', ''].join('\n'));
  put(root, 'skills/dhpk-runtime/scripts/run-runtime.sh', '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  put(root, 'skills/dhpk-runtime/scripts/report-schema.json', '{"type":"object"}\n');
  inventory.skills.push({ id: 'runtime', path: 'skills/dhpk-runtime', surfaces: ['agy-plugin'] });
  inventory.surface_membership['agy-plugin'].push('runtime');
  inventory.internal_runtime_skills = { 'agy-plugin': ['runtime'] };
  const result = mat(root, inventory, outDir, {
    profileSelection: {
      profileId: 'minimal',
      selectedStableIds: ['sample'],
      selectionFingerprint: 'a'.repeat(64),
      compatibilityMode: 'profile',
      selectionPolicyVersion: 'fixture-v1',
    },
  });
  assert.deepStrictEqual(result.receipt.selectedStableIds, ['sample']);
  assert.deepStrictEqual(result.receipt.selectedIds.skills, ['sample', 'runtime']);
  assert.deepStrictEqual(result.receipt.selection.selectedStableIds, ['sample']);
  assert.strictEqual(result.receipt.selection.selectionPolicy.source, 'surface_membership');
  const runtime = path.join(outDir, 'skills', 'dhpk-runtime');
  assert.ok(exists(runtime, 'SKILL.md'));
  assert.ok(exists(runtime, 'scripts', 'run-runtime.sh'));
  assert.ok(exists(runtime, 'scripts', 'report-schema.json'));
  assert.strictEqual(fs.statSync(path.join(runtime, 'scripts', 'run-runtime.sh')).mode & 0o777, 0o755);
});

rt('rejects a rewritten reference when its target skill is not selected', (root, outDir) => {
  const inventory = writeFixture(root);
  fs.appendFileSync(
    path.join(root, 'skills', 'dhpk-sample', 'SKILL.md'),
    '\nUse @skills/harness-setup/references/harness-directory-contract.md when resolving a harness.\n',
  );
  assert.throws(() => mat(root, inventory, outDir), /AGY skill reference target is not selected: harness-setup/);
});

rt('equivalent inputs produce byte-identical package files', (root) => {
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const firstResult = materializeFixture(root, first);
  materializeFixture(root, second);
  for (const file of firstResult.files.concat(['provenance.json', 'fingerprints.json']).sort()) {
    assert.strictEqual(read(first, file), read(second, file), `output drift: ${file}`);
  }
  assert.strictEqual(read(first, 'agents', 'sample.md'), read(second, 'agents', 'sample.md'));
});

rt('rejects foreign receipt, undeclared files, and secrets', (root, outDir) => {
  materializeFixture(root, outDir);
  const provenancePath = path.join(outDir, 'provenance.json');
  const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
  provenance.owner = 'plugins/dhpk-cursor';
  provenance.surface = 'cursor-plugin';
  fs.writeFileSync(provenancePath, `${JSON.stringify(provenance)}\n`);
  put(outDir, 'foreign.txt', 'foreign\n');
  put(outDir, 'agents/foreign.txt', 'foreign agent payload\n');
  fs.appendFileSync(path.join(outDir, 'skills', 'dhpk-sample', 'SKILL.md'), '\napi_key=sk_12345678901234567890\n');
  const checked = validateAgyPluginPackage(outDir, { inventory: writeFixture(root) });
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.errors.some((error) => error.includes('foreign.txt')));
  assert.ok(checked.errors.some((error) => error.includes('undeclared AGY package file: agents/foreign.txt')));
  assert.ok(checked.errors.some((error) => error.includes('surface')));
  assert.ok(checked.errors.some((error) => error.includes('secret')));
});

rt('fails closed on traversal and source symlinks', (root) => {
  const inventory = writeFixture(root);
  inventory.agy_plugin.agents = ['../outside.md'];
  assert.throws(() => mat(root, inventory, path.join(root, 'package')), /AGY agent selection|escapes/);

  withTmp((symlinkRoot) => {
    writeFixture(symlinkRoot);
    fs.symlinkSync(path.join(symlinkRoot, 'rules', 'sample.md'), path.join(symlinkRoot, 'rules', 'link.md'));
    const symlinkInventory = writeFixture(symlinkRoot);
    symlinkInventory.agy_plugin.rules = ['rules/link.md'];
    assert.throws(() => mat(symlinkRoot, symlinkInventory, path.join(symlinkRoot, 'package')), /symlink/);
  });

  withTmp((symlinkAgentRoot) => {
    writeFixture(symlinkAgentRoot);
    const outside = path.join(symlinkAgentRoot, 'outside.md');
    fs.writeFileSync(outside, ['---', 'name: outside', 'description: Outside', 'tools: ["read_file"]', 'model: inherit', '---', ''].join('\n'));
    fs.unlinkSync(path.join(symlinkAgentRoot, 'agents', 'sample.md'));
    fs.symlinkSync(outside, path.join(symlinkAgentRoot, 'agents', 'sample.md'));
    assert.throws(() => mat(symlinkAgentRoot, writeFixture(symlinkAgentRoot), path.join(symlinkAgentRoot, 'package')), /symlink/);
  });
});

rt('invalid generation never removes an existing output root', (root, outDir) => {
  put(outDir, 'user-owned.txt', 'keep\n');
  assert.throws(() => mat(root, { schema: 'dhpk.distribution-inventory.v2' }, outDir), /inventory\.agy_plugin/);
  assert.strictEqual(read(outDir, 'user-owned.txt'), 'keep\n');
});

rt('rejects manifest escapes and provenance fingerprint drift', (root, outDir) => {
  const rewriteJson = (file, mutate) => {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    mutate(parsed);
    fs.writeFileSync(file, `${JSON.stringify(parsed)}\n`);
  };
  materializeFixture(root, outDir);
  rewriteJson(path.join(outDir, 'plugin.json'), (manifest) => { manifest.agents = ['../../outside/']; });
  let checked = validateAgyPluginPackage(outDir, { inventory: writeFixture(root) });
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.errors.some((error) => error.includes('plugin.json agents')));

  const secondOutDir = path.join(root, 'second-package');
  materializeFixture(root, secondOutDir);
  rewriteJson(path.join(secondOutDir, 'provenance.json'), (provenance) => { provenance.fingerprints = {}; });
  checked = validateAgyPluginPackage(secondOutDir, { inventory: writeFixture(root) });
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.errors.some((error) => error.includes('provenance fingerprints')));
});

rt('publishes the complete physical Skill directory without descriptor selection', (root, outDir) => {
  const inventory = writeFixture(root);
  inventory.skills[0].id = 'dhpk-sample';
  inventory.surface_membership['agy-plugin'] = ['dhpk-sample'];
  const skill = 'skills/dhpk-sample';
  put(root, `${skill}/scripts/run.sh`, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  put(root, `${skill}/scripts/lib/helper.js`, 'module.exports = 1;\n');
  put(root, `${skill}/scripts/__pycache__/x.pyc`, 'bytecode');
  put(root, `${skill}/templates/report.md`, '# Report\n');
  put(root, `${skill}/agents/openai.yaml`, 'interface: {}\n');

  const result = mat(root, inventory, outDir);
  for (const relative of ['references/guide.md', 'scripts/run.sh', 'scripts/lib/helper.js', 'templates/report.md']) {
    assert.ok(result.files.includes(`${skill}/${relative}`), `missing ${relative}`);
  }
  assert.ok(!result.files.some((file) => /__pycache__|\.pyc$/.test(file)), 'ignored bytecode must not be published');
  assert.ok(!result.files.includes(`${skill}/agents/openai.yaml`), 'Codex-only interface metadata is not an AGY file');
});

rt('validation rejects files of an unselected Skill whose name extends a selected one', (root, outDir) => {
  const inventory = writeFixture(root);
  inventory.skills[0].id = 'dhpk-sample';
  inventory.surface_membership['agy-plugin'] = ['dhpk-sample'];
  mat(root, inventory, outDir);
  put(outDir, 'skills/dhpk-sample-extra/SKILL.md', '# injected\n');
  const validation = validateAgyPluginPackage(outDir, { inventory });
  assert.strictEqual(validation.ok, false);
  assert.match(validation.errors.join('\n'), /undeclared AGY package file: skills\/dhpk-sample-extra\/SKILL\.md/);
});

rt('projected AGY rules carry stable triggers and plugin.json lists only skills', (root, outDir) => {
  const bundleTailSentinel = 'DHPK_TEST_POLICY_BUNDLE_TAIL_SENTINEL';
  const bundleReference = 'rules/referenced-policy-detail.md';
  const bodies = {
    'rules/execution-policy-kernel.md': '# Execution Policy Kernel\n\nThis is the short, always-visible safety kernel.\n',
    'rules/execution-policy.md': `# Execution Policy\n\nSee \`\${POLICY_BUNDLE_ROOT}/${bundleReference}\`.\n\n${bundleTailSentinel}\n`,
    'rules/anti-rationalization.md': '# Anti-Rationalization Patterns\n\nNot always-on; referenced from the policy.\n',
    'rules/model-economics.md': '# Model Economics — tier map & cost rules\n\nOpt-in cost lens referenced from the policy.\n',
    'rules/tool-routing.md': '# Tool Routing — gitnexus / cx / claude-mem / Read / Grep\n\nCompact reference card.\n',
  };
  const frontmatter = {
    'rules/execution-policy-kernel.md': '---\ntrigger: always_on\ndescription: Always-visible execution policy kernel\n---\n',
    'rules/anti-rationalization.md': '---\ntrigger: model_decision\ndescription: Anti-rationalization patterns stop-loss reference\n---\n',
    'rules/model-economics.md': '---\ntrigger: model_decision\ndescription: Opt-in model tier and cost rules\n---\n',
    'rules/tool-routing.md': '---\ntrigger: model_decision\ndescription: Tool routing reference card\n---\n',
  };
  const inventory = writeFixture(root);
  const bundleRulesRel = 'skills/flow-guide/references/execution-bundle/rules';
  put(root, 'skills/flow-guide/SKILL.md', '---\nname: flow-guide\ndescription: Flow Guide\n---\n# Flow Guide\n');
  put(root, `${bundleRulesRel}/execution-policy.md`, bodies['rules/execution-policy.md']);
  put(root, `skills/flow-guide/references/execution-bundle/${bundleReference}`, '# Referenced fixture resource\n');
  inventory.skills.push({ id: 'flow-guide', path: 'skills/flow-guide', surfaces: ['agy-plugin'] });
  inventory.surface_membership['agy-plugin'].push('flow-guide');
  for (const [relative, body] of Object.entries(bodies)) put(root, relative, body);
  inventory.agy_plugin.rules = ['rules/sample.md', ...Object.keys(bodies)];
  mat(root, inventory, outDir);

  for (const [relative, body] of Object.entries(bodies)) {
    const projectedPath = path.join(outDir, relative);
    const projected = fs.readFileSync(projectedPath, 'utf8');
    if (relative === 'rules/execution-policy.md') {
      const policyFrontmatter = projected.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      assert.ok(policyFrontmatter, 'execution policy has parseable trigger metadata');
      assert.match(policyFrontmatter[1], /^trigger:\s*model_decision\s*$/m);
      const policyLink = projected.match(/\[[^\]]+\]\(([^)]+)\)/);
      assert.ok(policyLink, 'execution policy points to its selected bundle resource');
      const resolvedResource = path.resolve(path.dirname(projectedPath), policyLink[1]);
      assert.strictEqual(resolvedResource, path.join(outDir, bundleRulesRel, 'execution-policy.md'));
      assert.ok(fs.statSync(resolvedResource).isFile(), 'relative policy link resolves to a package resource');
      continue;
    }
    assert.strictEqual(projected, frontmatter[relative] + body, relative);
  }
  const bundledPolicyPath = path.join(outDir, bundleRulesRel, 'execution-policy.md');
  const bundledPolicy = fs.readFileSync(bundledPolicyPath, 'utf8');
  assert.ok(bundledPolicy.endsWith(`${bundleTailSentinel}\n`), 'the selected policy bundle retains its tail');
  const bundleRoot = path.dirname(path.dirname(bundledPolicyPath));
  const references = [...bundledPolicy.matchAll(/\$\{POLICY_BUNDLE_ROOT\}\/([^\s`"<>]+)/g)]
    .map((match) => match[1].replace(/[),;:]+$/, ''));
  assert.deepStrictEqual(references, [bundleReference]);
  for (const reference of references) {
    assert.ok(fs.existsSync(path.resolve(bundleRoot, reference)), `missing policy bundle reference: ${reference}`);
  }
  assert.strictEqual(read(outDir, 'rules', 'sample.md'), '# Rule\n');
  assert.deepStrictEqual(JSON.parse(read(outDir, 'plugin.json')), {
    description: 'dhpk native Antigravity CLI plugin',
    name: 'dhpk',
    skills: ['./skills/'],
    version: '0.39.0',
  });
  assert.ok(fs.statSync(path.join(outDir, 'agents')).isDirectory());
  assert.ok(fs.statSync(path.join(outDir, 'rules')).isDirectory());
  const checked = validateAgyPluginPackage(outDir, { inventory, expectedVersion: '0.39.0' });
  assert.strictEqual(checked.ok, true, checked.errors.join('; '));
});

rt('AGY execution policy points to the complete on-demand bundle and preserves its references', (root, outDir) => {
  const inventory = require('../manifests/distribution-inventory.json');
  const policyRelative = 'rules/execution-policy.md';
  mat(ROOT, inventory, outDir);

  const projectedPath = path.join(outDir, policyRelative);
  const projected = fs.readFileSync(projectedPath, 'utf8');
  const selectedFlowGuide = inventory.skills.find((skill) => skill.id === 'flow-guide');
  assert.ok(selectedFlowGuide, 'the package inventory selects Flow Guide');
  const expectedResourcePath = path.join(outDir, selectedFlowGuide.path, 'references', 'execution-bundle', 'rules', 'execution-policy.md');
  const policyFrontmatter = projected.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(policyFrontmatter, 'execution policy has parseable trigger metadata');
  assert.match(policyFrontmatter[1], /^trigger:\s*model_decision\s*$/m);
  const policyLink = projected.match(/\[[^\]]+\]\(([^)]+)\)/);
  assert.ok(policyLink, 'execution policy points to its selected bundle resource');
  assert.ok(!path.isAbsolute(policyLink[1]), 'execution policy link is relative');
  const resourcePath = path.resolve(path.dirname(projectedPath), policyLink[1]);
  const packageRelativeResource = path.relative(outDir, resourcePath);
  assert.ok(
    packageRelativeResource && packageRelativeResource !== '..' && !packageRelativeResource.startsWith(`..${path.sep}`),
    'policy resource stays inside the package',
  );
  assert.strictEqual(resourcePath, expectedResourcePath);
  assert.ok(Buffer.byteLength(projected, 'utf8') <= 24_000, 'AGY Host rules must stay within the 24,000-byte limit');
  assert.ok(fs.statSync(resourcePath).isFile(), 'relative policy pointer resolves inside the package');

  const canonicalPolicy = fs.readFileSync(path.join(ROOT, policyRelative));
  assert.deepStrictEqual(fs.readFileSync(resourcePath), canonicalPolicy, 'the complete canonical policy remains in the Flow Guide bundle');
  const bundleRoot = path.dirname(path.dirname(resourcePath));
  const references = [...canonicalPolicy.toString('utf8').matchAll(/\$\{POLICY_BUNDLE_ROOT\}\/([^\s`"<>]+)/g)]
    .map((match) => match[1].replace(/[),;:]+$/, ''))
    .filter((reference) => reference !== '...');
  assert.ok(references.length > 0, 'canonical policy should retain its on-demand resource references');
  for (const reference of references) {
    assert.ok(fs.existsSync(path.resolve(bundleRoot, reference)), `missing policy bundle reference: ${reference}`);
  }
});

rt('AGY generation rejects an execution policy without its selected bundle resource', (root, outDir) => {
  const inventory = writeFixture(root);
  put(root, 'rules/execution-policy.md', '# Execution Policy\n');
  inventory.agy_plugin.rules.push('rules/execution-policy.md');
  assert.throws(() => mat(root, inventory, outDir), /AGY execution policy bundle resource is missing/);
  assert.strictEqual(fs.existsSync(outDir), false, 'generation must not publish a dangling policy pointer');
});

rt('an AGY rule that already has trigger frontmatter is not wrapped again', (root, outDir) => {
  const projected = [
    '---', 'trigger: always_on', 'description: Always-visible execution policy kernel', '---',
    '# Execution Policy Kernel', '', 'Already projected.', '',
  ].join('\n');
  const inventory = writeFixture(root);
  put(root, 'rules/execution-policy-kernel.md', projected);
  inventory.agy_plugin.rules = ['rules/sample.md', 'rules/execution-policy-kernel.md'];
  mat(root, inventory, outDir);
  assert.strictEqual(read(outDir, 'rules', 'execution-policy-kernel.md'), projected);
});

rt('AGY validation rejects plugin.json agents and rules and still requires skills plus component directories', (root, outDir) => {
  const inventory = writeFixture(root);
  mat(root, inventory, outDir);
  const manifestPath = path.join(outDir, 'plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const validate = () => validateAgyPluginPackage(outDir, { inventory, expectedVersion: '0.39.0' });
  const saveManifest = () => fs.writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
  manifest.agents = ['./agents/'];
  manifest.rules = ['./rules/'];
  saveManifest();
  const rejected = validate();
  assert.strictEqual(rejected.ok, false);
  assert.ok(rejected.errors.some((error) => error === 'plugin.json agents is an unknown field'));
  assert.ok(rejected.errors.some((error) => error === 'plugin.json rules is an unknown field'));

  delete manifest.agents;
  delete manifest.rules;
  manifest.skills = ['./agents/'];
  saveManifest();
  const skills = validate();
  assert.strictEqual(skills.ok, false);
  assert.ok(skills.errors.some((error) => error === 'plugin.json skills must declare only ./skills/'));

  manifest.skills = ['./skills/'];
  saveManifest();
  fs.rmSync(path.join(outDir, 'agents'), { recursive: true, force: true });
  fs.rmSync(path.join(outDir, 'rules'), { recursive: true, force: true });
  const directories = validate();
  assert.strictEqual(directories.ok, false);
  assert.ok(directories.errors.some((error) => error === 'AGY package agents directory is missing'));
  assert.ok(directories.errors.some((error) => error === 'AGY package rules directory is missing'));
});

// ---- AGY path contract suite ----

test('loads the inventory-owned canonical and legacy AGY paths', () => {
  const contract = loadAgyPathContract();
  assert.strictEqual(contract.canonical_relative, '.gemini/config/plugins/dhpk');
  assert.deepStrictEqual(contract.legacy_relatives, ['.gemini/antigravity-cli/plugins/dhpk']);
  assert.deepStrictEqual(contract.observed_agy_versions, {
    '.gemini/config/plugins/dhpk': '1.5.32',
    '.gemini/antigravity-cli/plugins/dhpk': '1.4.12',
  });
  assert.strictEqual(resolveAgyConsumerPath(contract), '/home/agy/.gemini/config/plugins/dhpk');
});

test('resolves canonical and legacy paths under an isolated home', () => {
  const paths = resolveAgyInstallPaths('/tmp/agy-home', DEFAULT_PATH_CONTRACT);
  assert.strictEqual(paths.canonical, '/tmp/agy-home/.gemini/config/plugins/dhpk');
  assert.deepStrictEqual(paths.legacy, ['/tmp/agy-home/.gemini/antigravity-cli/plugins/dhpk']);
  assert.deepStrictEqual(paths.contract.observed_agy_versions, DEFAULT_PATH_CONTRACT.observed_agy_versions);
});

test('rejects unsafe, duplicate, and incomplete path contracts', () => {
  const cases = [
    { canonical_relative: '/outside/dhpk' },
    { canonical_relative: '../outside/dhpk' },
    { legacy_relatives: ['.gemini/antigravity-cli/plugins/dhpk', '.gemini/antigravity-cli/plugins/dhpk'] },
    { legacy_relatives: ['.gemini/config/plugins/dhpk'] },
    { legacy_relatives: [] },
  ];
  for (const override of cases) assert.strictEqual(validateAgyPathContract({ ...DEFAULT_PATH_CONTRACT, ...override }).ok, false);
});

test('rejects malformed observed AGY version metadata and keeps the field optional', () => {
  const malformed = [
    { observed_agy_versions: null },
    { observed_agy_versions: [] },
    { observed_agy_versions: '1.5.32' },
    { observed_agy_versions: { [CANONICAL]: '1.5', [LEGACY]: '1.4.12' } },
    { observed_agy_versions: { [CANONICAL]: 'v1.5.32', [LEGACY]: '1.4.12' } },
    { observed_agy_versions: { [CANONICAL]: '1.5.32' } },
    { observed_agy_versions: { [CANONICAL]: '1.5.32', [LEGACY]: '1.4.12', 'plugins/dhpk': '1.0.0' } },
  ];
  for (const override of malformed) {
    const checked = validateAgyPathContract({ ...DEFAULT_PATH_CONTRACT, ...override });
    assert.strictEqual(checked.ok, false, JSON.stringify(override));
    assert.ok(checked.errors.some((error) => /observed_agy_versions|observed AGY version/.test(error)), checked.errors.join('; '));
  }
  const withoutVersions = { ...DEFAULT_PATH_CONTRACT };
  delete withoutVersions.observed_agy_versions;
  assert.strictEqual(validateAgyPathContract(withoutVersions).ok, true);
});

test('rejects a non-absolute home and malformed sandbox home', () => {
  assert.throws(() => resolveAgyInstallPaths('relative-home', DEFAULT_PATH_CONTRACT), /absolute/);
  assert.strictEqual(validateAgyPathContract({ ...DEFAULT_PATH_CONTRACT, sandbox_home: 'home/agy' }).ok, false);
});

test('DEFAULT_PATH_CONTRACT equals the inventory-owned AGY path contract', () => {
  assert.deepStrictEqual(DEFAULT_PATH_CONTRACT, loadAgyPathContract());
});

test('a changed AGY path contract changes every derived matcher', () => {
  const changed = {
    ...DEFAULT_PATH_CONTRACT,
    canonical_relative: '.gemini/next/plugins/dhpk',
    legacy_relatives: ['.gemini/config/plugins/dhpk'],
    observed_agy_versions: {
      '.gemini/next/plugins/dhpk': '1.6.0',
      '.gemini/config/plugins/dhpk': '1.5.32',
    },
  };
  const matchers = agyPathMatchers(changed);
  assert.strictEqual(matchers.retiredCodexPackage.test('/h/.gemini/next/plugins/dhpk'), false);
  assert.strictEqual(matchers.legacyAgyConfig.test('/h/.gemini/config/plugins/dhpk'), true);
  assert.strictEqual(matchers.legacyAgyConfig.test('/h/.gemini/antigravity-cli/plugins/dhpk'), false);
});

test('derived AGY matchers keep current contract paths segment-bounded', () => {
  const matchers = agyPathMatchers(loadAgyPathContract());
  for (const [matcher, target, expected] of [
    ['legacyAgyConfig', '/h/.gemini/antigravity-cli/plugins/other', true],
    ['legacyAgyConfig', '/h/.gemini/antigravity-cli/plugins/dhpk', true],
    ['retiredCodexPackage', '/h/.gemini/config/plugins/dhpk', false],
    ['retiredCodexPackage', '/h/.agents/plugins/dhpk', false],
    ['retiredCodexPackage', '/h/.claude/plugins/dhpk', false],
    ['retiredCodexPackage', '/h/checkout/plugins/dhpk', true],
    ['retiredCodexPackage', '/h/antigravity-cli/plugins/dhpk', true],
    ['legacyAgyConfig', '/h/.gemini/config/plugins/dhpkevil', false],
    ['retiredCodexPackage', '/h/.gemini/config/plugins/dhpkevil', false],
    ['legacyAgyConfig', '/h/x.gemini/antigravity-cli/plugins/dhpk', false],
    ['legacyAgyConfig', 'C:\\h\\.gemini\\antigravity-cli\\plugins\\dhpk', true],
    ['retiredCodexPackage', 'C:\\checkout\\plugins\\dhpk', true],
    ['retiredCodexPackage', 'C:\\h\\.gemini\\config\\plugins\\dhpk', false],
  ]) {
    assert.strictEqual(matchers[matcher].test(target), expected, `${matcher} ${target}`);
  }
});

test('derived AGY matchers treat contract metacharacters as literal text', () => {
  const contract = {
    ...DEFAULT_PATH_CONTRACT,
    canonical_relative: 'foo+/plugins/dhpk',
    observed_agy_versions: {
      'foo+/plugins/dhpk': '1.5.32',
      [LEGACY]: '1.4.12',
    },
  };
  const matchers = agyPathMatchers(contract);
  assert.strictEqual(matchers.retiredCodexPackage.test('/h/foo+/plugins/dhpk'), false);
  assert.strictEqual(matchers.retiredCodexPackage.test('/h/fooo/plugins/dhpk'), true);
});

test('an invalid AGY path contract throws its validation errors', () => {
  assert.throws(
    () => agyPathMatchers({ ...DEFAULT_PATH_CONTRACT, canonical_relative: '/outside/dhpk' }),
    /AGY path contract canonical_relative must be a safe relative path/,
  );
});

rt('a missing AGY path contract surfaces the load error and is not read at require time', (root) => {
  fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
  const copied = path.join(root, 'scripts', 'lib', 'agy-path-contract.js');
  fs.copyFileSync(path.join(ROOT, 'scripts', 'lib', 'agy-path-contract.js'), copied);
  const isolated = require(copied);
  assert.throws(() => isolated.loadAgyPathContract(), /cannot load AGY path contract/);
  assert.throws(() => isolated.agyPathMatchers(isolated.loadAgyPathContract()), /cannot load AGY path contract/);
});

// ---- install CLI suite ----

const spawnCli = (args, env) => spawnSync(process.execPath, [SCRIPT, ...args, '--json'], {
  cwd: ROOT, encoding: 'utf8', timeout: 30000, ...(env ? { env: { ...process.env, ...env } } : {}),
});
const invokeForSource = (action, source, target) => spawnCli([action, '--source', source, '--target', target]);
const invokeWithHome = (action, source, home) => spawnCli([action, '--source', source], { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') });
const invokeReportForSource = (action, source, target) => {
  const result = invokeForSource(action, source, target);
  return { result, report: JSON.parse(result.stdout) };
};
const scratchPackage = (root, name, version, body) => build(root, `${name}-canonical`, `${name}-package`, { body, version }).output;

function statusPackage(root) {
  const onDemand = path.join(ROOT, 'dist', 'on-demand', 'dhpk-agy');
  const provenancePath = path.join(onDemand, 'provenance.json');
  if (fs.existsSync(provenancePath)) {
    const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
    if (provenance.sourceVersion === SOURCE_VERSION) return onDemand;
  }
  return scratchPackage(root, 'status-source', SOURCE_VERSION, '# Status\n');
}

function agyPluginStatus(home, project) {
  return spawnSync(process.execPath, [
    STATUS_CLI, 'agy-plugin', 'status', '--project-root', project, '--offline', '--strict', '--json',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      HOME: home,
      CODEX_HOME: path.join(home, '.codex'),
      PATH: NODE_BASH_ONLY_PATH,
      XDG_STATE_HOME: path.join(home, 'xdg-state'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
    },
  });
}

rt('dhpk-install agy-plugin status is CURRENT on the canonical path and DRIFT on the legacy path', (root) => {
  const source = statusPackage(root);
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });

  const currentHome = path.join(root, 'home-current');
  fs.mkdirSync(currentHome, { recursive: true });
  install(source, path.join(currentHome, CANONICAL));
  const current = agyPluginStatus(currentHome, project);
  assert.strictEqual(current.status, 0, `${current.stdout}\n${current.stderr}`);
  const currentReport = JSON.parse(current.stdout).surfaces['agy-plugin'];
  assert.strictEqual(currentReport.state, 'CURRENT', JSON.stringify(currentReport.diagnostics));
  assert.ok(!currentReport.diagnostics.some((entry) => entry.code === 'LEGACY_MIGRATED_LINK'));

  const legacyHome = path.join(root, 'home-legacy');
  fs.mkdirSync(legacyHome, { recursive: true });
  install(source, path.join(legacyHome, LEGACY));
  const legacy = agyPluginStatus(legacyHome, project);
  assert.strictEqual(legacy.status, 1, `${legacy.stdout}\n${legacy.stderr}`);
  const legacyReport = JSON.parse(legacy.stdout).surfaces['agy-plugin'];
  assert.strictEqual(legacyReport.state, 'DRIFT', JSON.stringify(legacyReport.diagnostics));
  assert.ok(legacyReport.diagnostics.some((entry) => entry.code === 'LEGACY_MIGRATED_LINK'), JSON.stringify(legacyReport.diagnostics));
});
const expectStatus = (result, status) => assert.strictEqual(result.status, status, `${result.stdout}\n${result.stderr}`);
const cli = (name, fn) => rt(name, (temp) => fn(temp, path.join(temp, 'target')));

function snapshotFiles(root) {
  const files = {};
  const walk = (directory, prefix = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute, relative);
      else if (entry.isFile()) files[relative] = fs.readFileSync(absolute);
      else files[relative] = `non-regular:${entry.name}`;
    }
  };
  walk(root);
  return files;
}

cli('CLI installs and rolls back the receipt-owned AGY package', (temp, target) => {
  const source = scratchPackage(temp, 'source', '0.39.0', '# Source\n');
  const installed = invokeReportForSource('install', source, target);
  expectStatus(installed.result, 0);
  assert.ok(installed.report.installed.length > 0, 'install report must identify receipt-owned package files');
  const targetRoot = path.resolve(target);
  for (const relative of installed.report.installed) {
    const installedPath = path.resolve(targetRoot, relative);
    const targetRelative = path.relative(targetRoot, installedPath);
    assert.ok(targetRelative && !targetRelative.startsWith(`..${path.sep}`)
      && targetRelative !== '..' && !path.isAbsolute(targetRelative),
    `install report path escapes target: ${relative}`);
    assert.ok(fs.existsSync(installedPath), `install report path was not created: ${relative}`);
  }
  assert.ok(exists(target, 'provenance.json'));

  const rolledBack = invokeReportForSource('rollback', source, target);
  expectStatus(rolledBack.result, 0);
  assert.deepStrictEqual(rolledBack.report.removed, installed.report.installed);
  for (const relative of installed.report.installed) {
    assert.strictEqual(exists(target, relative), false, `rollback retained owned path ${relative}`);
  }
  assert.strictEqual(exists(target, 'provenance.json'), false);
});

cli('CLI plan and status report a foreign checkout without mutation', (temp, target) => {
  const source = scratchPackage(temp, 'source', '0.39.0', '# Source\n');
  fs.mkdirSync(path.join(target, '.git'), { recursive: true });
  put(target, 'plugin.json', '{"name":"dhpk","version":"0.38.0"}\n');
  for (const action of ['plan', 'status']) {
    const { result, report } = invokeReportForSource(action, source, target);
    expectStatus(result, action === 'plan' ? 2 : 1);
    assert.strictEqual(report.status, 'BLOCKED');
    assert.strictEqual(report.classification, 'FOREIGN_CHECKOUT');
    assert.strictEqual(report.verdict, 'BLOCKED');
    assert.strictEqual(report.reasonCode, 'FOREIGN_CHECKOUT');
    assert.strictEqual(report.mutation.performed, false);
  }
  assert.ok(!exists(target, 'provenance.json'));
  assert.deepStrictEqual(fs.readdirSync(target).sort(), ['.git', 'plugin.json']);
});

cli('CLI plan and status pass equivalently without mutating source or target', (temp, target) => {
  const source = scratchPackage(temp, 'source', '0.39.0', '# Source\n');
  expectStatus(invokeForSource('install', source, target), 0);
  const sourceBefore = snapshotFiles(source);
  const targetBefore = snapshotFiles(target);
  assert.deepStrictEqual(targetBefore, sourceBefore);

  const plan = invokeReportForSource('plan', source, target);
  const status = invokeReportForSource('status', source, target);
  expectStatus(plan.result, 0);
  expectStatus(status.result, 0);
  assert.deepStrictEqual({ ...plan.report, action: undefined }, { ...status.report, action: undefined });
  assert.strictEqual(plan.report.status, 'PASS');
  assert.strictEqual(plan.report.state, 'CURRENT');
  assert.strictEqual(plan.report.classification, 'AGY_OWNED');
  assert.deepStrictEqual(snapshotFiles(source), sourceBefore);
  assert.deepStrictEqual(snapshotFiles(target), targetBefore);
});

cli('CLI plan and status pass for a stale owned upgrade without mutation', (temp, target) => {
  const sourceN = scratchPackage(temp, 'version-n', '0.39.0', '# Version N\n');
  const sourceNext = scratchPackage(temp, 'version-next', '0.40.0', '# Version N+1\n');
  expectStatus(invokeForSource('install', sourceN, target), 0);
  const sourceBefore = snapshotFiles(sourceNext);
  const targetBefore = snapshotFiles(target);

  const plan = invokeReportForSource('plan', sourceNext, target);
  const status = invokeReportForSource('status', sourceNext, target);
  // A pending update is the plan's non-fatal reconciliation exit (#1584).
  expectStatus(plan.result, 1);
  assert.strictEqual(plan.report.verdict, 'CHANGES_PENDING');
  expectStatus(status.result, 0);
  assert.deepStrictEqual({ ...plan.report, action: undefined }, { ...status.report, action: undefined });
  assert.strictEqual(plan.report.status, 'PASS');
  assert.strictEqual(plan.report.state, 'STALE');
  assert.strictEqual(plan.report.classification, 'AGY_OWNED');
  assert.match(plan.report.next_action, /update/i);
  assert.deepStrictEqual(snapshotFiles(sourceNext), sourceBefore);
  assert.deepStrictEqual(snapshotFiles(target), targetBefore);
});

rt('CLI migration moves an explicit legacy installation to the canonical home path', (temp) => {
  const legacy = path.join(temp, LEGACY);
  const source = scratchPackage(temp, 'source', '0.39.0', '# Source\n');
  expectStatus(invokeForSource('install', source, legacy), 0);
  const migrated = invokeWithHome('migrate', source, temp);
  expectStatus(migrated, 0);
  assert.strictEqual(JSON.parse(migrated.stdout).classification, 'MIGRATED_LEGACY');
  assert.ok(exists(temp, CANONICAL, 'provenance.json'));
  assert.ok(!exists(legacy, 'provenance.json'));
});

run('agy-plugin-install');
