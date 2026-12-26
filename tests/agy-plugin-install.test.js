'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { writeOwnedAgyInstall } = require('./_lib/agy-owned-install-fixture');
const { writeAgyPackage } = require('./_lib/on-demand-packages-fixture');
const { validateAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { resolveAgyInstallCandidates, observeAgyInstallCandidate, installedAgyRoots } = require('../scripts/lib/agy-plugin-install');
const {
  DEFAULT_PATH_CONTRACT, agyPathMatchers, loadAgyPathContract,resolveAgyInstallPaths, validateAgyPathContract,
} = require('../scripts/lib/agy-path-contract');

const COMMIT = 'b'.repeat(40);
const ROOT = path.join(__dirname, '..');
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
const mat = (root, inventory, outDir, extra = {}) => writeAgyPackage({
  root, inventory, outDir, version: '0.39.0', sourceVersion: extra.version || '0.39.0', sourceCommit: COMMIT, ...extra,
});
const ownedInstall = (home, relative = CANONICAL) => writeOwnedAgyInstall(path.join(home, relative), { version: SOURCE_VERSION });
const observe = (root) => observeAgyInstallCandidate({ role: 'target', root });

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
  assert.strictEqual(resolveAgyInstallCandidates('/tmp/demo-home').canonical, '/tmp/demo-home/.gemini/config/plugins/dhpk');
});

rt('lifecycle observation distinguishes invalid receipts and modified managed content', (root) => {
  const target = ownedInstall(root);
  fs.appendFileSync(path.join(target, 'agents/sample.md'), '\n# local edit\n');
  const modified = observeAgyInstallCandidate({ role: 'canonical', root: target });
  assert.strictEqual(modified.installed, true);
  assert.strictEqual(modified.classification, 'MODIFIED_MANAGED');

  put(target, 'provenance.json', '{not-json}\n');
  const invalid = observeAgyInstallCandidate({ role: 'canonical', root: target });
  assert.strictEqual(invalid.installed, true);
  assert.strictEqual(invalid.classification, 'INVALID_RECEIPT');
});

rt('observation reports owned installs on the canonical and the legacy path without mutating them', (root) => {
  const targets = [ownedInstall(root), ownedInstall(root, LEGACY)];
  const before = targets.map((target) => read(target, 'provenance.json'));
  assert.deepStrictEqual(targets.map((target) => observe(target).classification), ['AGY_OWNED', 'AGY_OWNED']);
  assert.deepStrictEqual(installedAgyRoots(root), targets);
  assert.deepStrictEqual(targets.map((target) => read(target, 'provenance.json')), before);
});

rt('observation treats an absent, empty or incidental directory as not installed', (root) => {
  const target = path.join(root, LEGACY);
  const state = () => [observe(target).classification, observe(target).installed];
  assert.deepStrictEqual(state(), ['ABSENT', false]);
  fs.mkdirSync(target, { recursive: true });
  assert.deepStrictEqual(state(), ['EMPTY_INCIDENTAL', false]);
  put(target, '.DS_Store', 'incidental\n');
  assert.deepStrictEqual(state(), ['EMPTY_INCIDENTAL', false]);
});

rt('observation reports a directory without a receipt as unbound', (root) => {
  put(root, 'target/plugin.json', '{"name":"dhpk"}\n');
  assert.strictEqual(observe(path.join(root, 'target')).classification, 'LEGACY_UNBOUND');
});

rt('observation reports a Git checkout or a non-directory root as foreign', (root) => {
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
  put(checkout, 'plugin.json', '{"name":"dhpk"}\n');
  const without = observe(checkout);
  assert.deepStrictEqual([without.classification, without.receipt], ['FOREIGN_CHECKOUT', { present: false, valid: false }]);

  put(checkout, 'provenance.json', '{not-json}\n');
  const invalid = observe(checkout);
  assert.deepStrictEqual([invalid.classification, invalid.receipt], ['FOREIGN_CHECKOUT', { present: true, valid: false }]);

  put(root, 'file-root', 'not a directory\n');
  assert.strictEqual(observe(path.join(root, 'file-root')).classification, 'FOREIGN_CHECKOUT');
});

rt('observation reports a root that cannot be read as foreign', (root) => {
  const target = ownedInstall(root);
  const originalOpendirSync = fs.opendirSync;
  fs.opendirSync = (directory, ...rest) => {
    if (directory === target) throw new Error('injected read failure');
    return originalOpendirSync(directory, ...rest);
  };
  try {
    const observed = observe(target);
    assert.strictEqual(observed.classification, 'FOREIGN_CHECKOUT');
    assert.match(observed.reason, /cannot be inspected: injected read failure/);
  } finally {
    fs.opendirSync = originalOpendirSync;
  }
});

const modified = (name, key, relative, change) => rt(name, (root) => {
  const target = ownedInstall(root);
  change(path.join(target, relative), root);
  const observed = observe(target);
  assert.strictEqual(observed.classification, 'MODIFIED_MANAGED', JSON.stringify(observed));
  assert.ok(observed.receipt[key].includes(relative), JSON.stringify(observed.receipt));
});
const append = (file) => fs.appendFileSync(file, ' ');
const linkOutside = (file, root) => {
  const outside = path.join(root, 'outside');
  fs.renameSync(file, outside);
  fs.symlinkSync(outside, file);
};

modified('observation reports a missing receipt-owned file', 'changed', 'rules/sample.md', (file) => fs.unlinkSync(file));
modified('observation reports missing fingerprint metadata', 'changed', 'fingerprints.json', (file) => fs.unlinkSync(file));
modified('observation reports tampered receipt metadata', 'changed', 'provenance.json', append);
modified('observation reports tampered fingerprint metadata', 'changed', 'fingerprints.json', append);
modified('observation does not follow a symlinked receipt-owned file', 'unsafe', 'rules/sample.md', linkOutside);
modified('observation does not follow symlinked fingerprint metadata', 'unsafe', 'fingerprints.json', linkOutside);

rt('observation does not follow a symlinked ancestor of an owned file', (root) => {
  const target = ownedInstall(root);
  linkOutside(path.join(target, 'agents'), root);
  const observed = observe(target);
  assert.strictEqual(observed.classification, 'MODIFIED_MANAGED', JSON.stringify(observed));
  assert.ok(observed.receipt.unsafe.includes('agents/sample.md'), JSON.stringify(observed.receipt));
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

// ---- status of an installed package ----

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

rt('dhpk-install agy-plugin status is retired on the canonical and the legacy path', (root) => {
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });

  for (const relative of [CANONICAL, LEGACY]) {
    const home = path.join(root, `home-${path.basename(path.dirname(path.dirname(relative)))}`);
    fs.mkdirSync(home, { recursive: true });
    ownedInstall(home, relative);
    const result = agyPluginStatus(home, project);
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout).surfaces['agy-plugin'];
    assert.strictEqual(report.state, 'STALE', JSON.stringify(report.diagnostics));
    assert.deepStrictEqual(report.diagnostics.map((entry) => entry.code), ['RETIRED_ROUTE']);
  }
});

test('the installed AGY view loads no package compiler', () => {
  const view = path.join(ROOT, 'scripts', 'lib', 'agy-plugin-install.js');
  const probe = `require(process.argv[1]);
const compilers = ['agy-plugin-package.js', 'cursor-plugin-package.js', 'cursor-package-validator.js', 'host-package-pipeline.js'];
const loaded = Object.keys(require.cache).filter((file) => compilers.some((name) => file.endsWith(name)));
if (loaded.length > 0) { console.error(loaded.join('\\n')); process.exit(1); }`;
  const result = spawnSync(process.execPath, ['-e', probe, view], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
});

run('agy-plugin-install');
