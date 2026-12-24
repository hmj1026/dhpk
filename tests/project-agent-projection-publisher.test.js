'use strict';

const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const publisher = require('../scripts/lib/project-agent-projection-publisher');
const { parseFrontmatter } = require('../scripts/lib/agent-plugin-package');
const { fingerprint } = require('../scripts/lib/distribution-projection-contract');
const { versionBoundaryMessage } = require('../scripts/lib/content-fingerprint');
const { materializeAgentsSkillsProjection, validateAgentsSkillsProjection } = require('../scripts/lib/agents-skills-package');
const { loadLegacyFixture, restoreTree } = require('./_lib/legacy-journal-fixtures');
const {
  pluginFixture, generate, writeSkill, TEST_PLUGIN_PROVISION,
} = require('./_lib/claude-plugin-fixture');
const { classifyClaudeSkillsLink, DEFAULT_TRAVERSAL_LIMITS } = require('../scripts/lib/bounded-filesystem');
const { gitTrackingOfSkillsLink } = require('../scripts/lib/claude-skills-alias');

const { materializeRelocatableAgentsSkillsProjection, validateRelocatableAgentsSkillsProjection } = publisher;
const { inspectSharedProjectionBlockers } = require('../scripts/lib/shared-projection-bindings');
const GEN_CLI = path.join(__dirname, '../scripts/ci/gen-agents-skills.js');
const ALL_HOSTS = ['agy', 'claude', 'codex', 'cursor'];
const ALL_SURFACES = ['claude-core', 'codex-sync', 'cursor-plugin', 'agy-plugin'];
const NO_OWNED = { recursive: true, force: true };

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, NO_OWNED));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
const exists = (...parts) => fs.existsSync(path.join(...parts));
const withoutKey = (value, key) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
const caught = (fn) => { try { fn(); } catch (error) { return error; } return null; };
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode === undefined ? {} : { mode });
  return file;
}

// A project-scope inventory with the given skills ({ id, name }) published to the given surfaces.
function buildInventory(skills, surfaces = ALL_SURFACES) {
  const ids = skills.map((skill) => skill.id);
  const host = (surface, shape, id) => ({ surface, evidence_source: 'entry_surfaces', shape, transform: { id, version: '1' } });
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills: skills.map(({ id, name }) => ({ id, name, path: `skills/${name}`, lifecycle: 'promoted', surfaces })),
    surface_membership: Object.fromEntries(surfaces.map((surface) => [surface, ids.slice()])),
    project_agent_projection: {
      schema: 'dhpk.project-agent-projection.v1',
      scope: 'project',
      owner: 'dhpk.project-agent-projection',
      managed_root: '.agents/skills',
      receipt: '.agents/.dhpk-installed.json',
      profiles: { 'portable-core': { version: 'portable-core-v1', compatibility_mode: 'portable-core', stable_ids: ids.slice(), hosts: ALL_HOSTS } },
      hosts: {
        claude: host('claude-core', 'project-skill-directory', 'claude-project-skill'),
        codex: host('codex-sync', 'project-skill-directory', 'codex-project-skill'),
        cursor: host('cursor-plugin', 'project-skill-directory', 'cursor-project-skill'),
        agy: host('agy-plugin', 'project-skill-direct-file', 'agy-project-direct-file'),
      },
      dependencies: {},
    },
  };
}

const projectInventory = () => buildInventory([{ id: 'sample', name: 'dhpk-sample' }]);
const doc = (body, { name = 'dhpk-sample', description = 'Fixture', front = '' } = {}) => `---\nname: ${name}\ndescription: ${description}\n${front}---\n${body}`;
const METADATA_FRONT = 'metadata:\n  dhpk-next:\n    PASS: $repo-verify\n';

function sealed(receipt) {
  delete receipt.receiptFingerprint;
  receipt.receiptFingerprint = fingerprint(receipt);
  return receipt;
}

const putReceipt = (file, receipt, indent) => write(file, `${JSON.stringify(receipt, null, indent)}\n`);

function asLegacyV1Receipt(receipt, projectRoot) {
  const legacy = clone(receipt);
  legacy.schema = 'dhpk.project-agent-projection-receipt.v1';
  delete legacy.selectedIdentities;
  delete legacy.emittedIdentities;
  if (Array.isArray(legacy.entries)) legacy.entries.forEach((entry) => delete entry.entityKind);
  legacy.sourceFingerprints = Object.fromEntries((legacy.entries || []).map((entry) => [entry.stableId, entry.sourceFingerprint]));
  const legacyClaudeTarget = '../../.agents/skills/dhpk-sample';
  for (const binding of legacy.bindingPaths && legacy.bindingPaths.claude || []) binding.target = legacyClaudeTarget;
  const claudeBinding = legacy.hostBindings && legacy.hostBindings.claude;
  if (claudeBinding && claudeBinding.discovery) claudeBinding.discovery.sourceRoot = '.agents/skills';
  for (const binding of claudeBinding && claudeBinding.bindings || []) binding.target = legacyClaudeTarget;
  legacy.bindings = clone(legacy.hostBindings);
  const discoveryPath = path.join(projectRoot, '.claude/skills/dhpk-sample');
  if (fs.lstatSync(discoveryPath).isSymbolicLink()) {
    fs.rmSync(discoveryPath);
    fs.symlinkSync(legacyClaudeTarget, discoveryPath, 'dir');
  }
  delete legacy.receiptFingerprint;
  return legacy;
}

function asV2Receipt(receipt, { preserveClaude = false } = {}) {
  const fields = [
    'schema', 'generatorVersion', 'scope', 'managedRoot', 'receiptPath', 'projectionOwner',
    'profileId', 'profile', 'profileFingerprint', 'selectionFingerprint',
    'surfaceSelectionFingerprint', 'capabilityEvidenceFingerprint', 'planFingerprint',
    'artifactFingerprint', 'declaredSelection', 'selectedIds', 'emittedIds',
    'selectedIdentities', 'emittedIdentities', 'dependencyClosure', 'hostBindings',
    'bindings', 'bindingPaths', 'entries', 'managedPaths', 'generatedFingerprints',
    'sourceFingerprints', 'rollback', 'fingerprint_algorithm',
  ];
  const v2 = Object.fromEntries(fields
    .filter((field) => Object.prototype.hasOwnProperty.call(receipt, field))
    .map((field) => [field, clone(receipt[field])]));
  v2.schema = 'dhpk.project-agent-projection-receipt.v2';
  if (!preserveClaude) {
    v2.hostBindings = withoutKey(v2.hostBindings, 'claude');
    v2.bindings = withoutKey(v2.bindings, 'claude');
    v2.bindingPaths = withoutKey(v2.bindingPaths, 'claude');
  }
  return sealed(v2);
}

// A source/project pair with shorthands bound to it; `base` holds options every call shares.
function roots() {
  const sourceRoot = tmp('dhpk-publisher-source-');
  const projectRoot = tmp('dhpk-publisher-project-');
  const restores = [];
  const ctx = {
    sourceRoot,
    projectRoot,
    inventory: projectInventory(),
    base: {},
    extra: [],
    receiptPath: path.join(projectRoot, '.agents/.dhpk-installed.json'),
    p: (relative) => path.join(projectRoot, relative),
    opts: (extra = {}) => ({ sourceRoot, projectRoot, inventory: ctx.inventory, ...ctx.base, ...extra }),
    mat: (extra) => materializeRelocatableAgentsSkillsProjection(ctx.opts(extra)),
    validate: (extra) => validateRelocatableAgentsSkillsProjection(ctx.opts(extra)),
    rollback: (extra) => publisher.rollbackAgentsSkillsProjection(ctx.opts(extra)),
    uninstall: (extra) => publisher.uninstallAgentsSkillsProjection(ctx.opts(extra)),
    readReceipt: () => readJson(ctx.receiptPath),
    sample: (body = '# Skill\n', options) => write(path.join(sourceRoot, 'skills/dhpk-sample/SKILL.md'), doc(body, options)),
    patch(method, make) {
      const original = fs[method];
      fs[method] = make(original);
      restores.push(() => { fs[method] = original; });
    },
    unpatch() { while (restores.length) restores.pop()(); },
  };
  return ctx;
}

function using(ctx, body) {
  try {
    return body(ctx);
  } finally {
    ctx.unpatch();
    rm(ctx.sourceRoot, ctx.projectRoot, ...ctx.extra);
  }
}

const scenario = (name, body, make = roots) => test(name, () => using(make(), body));

// remove-legacy-tree-fingerprints task 6: a receipt or manifest without the
// tree-merkle-v1 marker is outside the 0.70.0 version boundary.
function boundaryFixture() {
  const ctx = roots();
  ctx.sample();
  ctx.mat();
  return ctx;
}

function rewriteReceipt(receiptPath, mutate) {
  const receipt = readJson(receiptPath);
  mutate(receipt);
  putReceipt(receiptPath, sealed(receipt));
}

const markerless200 = (receipt) => { delete receipt.fingerprint_algorithm; receipt.generatorVersion = '2.0.0'; };
const boundaryLegacy = (name, body) => scenario(name, (ctx) => {
  rewriteReceipt(ctx.receiptPath, markerless200);
  return body(ctx);
}, boundaryFixture);
const runCli = (args, options = {}) => childProcess.spawnSync(process.execPath, [GEN_CLI, ...args], { encoding: 'utf8', ...options });
const writeInventoryManifest = (ctx, indent) => write(path.join(ctx.sourceRoot, 'manifests/distribution-inventory.json'), JSON.stringify(ctx.inventory, null, indent));
const HOSTS3 = {
  requestedHosts: ['claude', 'codex', 'cursor'],
  selectedStableIds: ['sample'],
  declaredSelection: true,
  hostSelections: { claude: ['sample'], codex: ['sample'], cursor: ['sample'] },
};
const CLAUDE_ONLY = { requestedHosts: ['claude'] };
const CLAUDE_CODEX = { requestedHosts: ['claude', 'codex'] };
const V3 = 'dhpk.project-agent-projection-receipt.v3';
const PORTABLE_TARGET = '../../.agents/skills/dhpk-sample';
const CLAUDE_TARGET = '../../.agents/claude-skills/dhpk-sample';
const SAMPLE_SKILL = '.agents/skills/dhpk-sample/SKILL.md';
const CLAUDE_SIBLING = '.agents/claude-skills/dhpk-sample/SKILL.md';
const CLAUDE_LINK = '.claude/skills/dhpk-sample';
const noBackups = (projectRoot) => !fs.readdirSync(path.join(projectRoot, '.agents')).some((name) => name.startsWith('.dhpk-projection-backup-'));

{
  scenario('publisher emits a skill namespace and typed receipt when a module shares its ID', (ctx) => {
    ctx.inventory.modules = [{ ...ctx.inventory.skills[0], path: 'modules/sample' }];
    ctx.inventory.project_agent_projection.profiles['portable-core'].stable_ids = ['skill:sample'];
    ctx.sample();
    const installed = ctx.mat();
    assert.strictEqual(installed.receipt.schema, V3);
    assert.deepStrictEqual(installed.receipt.selectedIdentities, [{ entityKind: 'skill', stableId: 'sample' }]);
    assert.deepStrictEqual(installed.receipt.emittedIdentities, [{ entityKind: 'skill', stableId: 'sample' }]);
    assert.strictEqual(installed.receipt.entries[0].entityKind, 'skill');
    assert.ok(installed.receipt.sourceFingerprints['skill:sample']);
    assert.strictEqual(ctx.validate().ok, true);
  });

  // Task 2.1 characterization of the publisher's path-safety errors.  These
  // codes and messages are a public contract; the shared predicates must keep
  // them byte-for-byte (task 2.2).
  test('publisher rejects unsafe managed_root values with UNSAFE_PATH and its exact message', () => {
    for (const bad of ['C:', 'C:foo', '.', '..', 'a//b', 'a/../b', 'a\\b', '/abs', '', 'a/']) {
      const inventory = projectInventory();
      inventory.project_agent_projection.managed_root = bad;
      const error = caught(() => materializeRelocatableAgentsSkillsProjection({ sourceRoot: path.join(os.tmpdir(), 'dhpk-no-such-source'), projectRoot: path.join(os.tmpdir(), 'dhpk-no-such-project'), inventory }));
      assert.ok(error, `expected a rejection for ${JSON.stringify(bad)}`);
      assert.strictEqual(error.projectionCode, 'UNSAFE_PATH', JSON.stringify(bad));
      assert.strictEqual(error.message, 'project projection managed_root must be a normalized relative path', JSON.stringify(bad));
    }
  });

  scenario('publisher rejects unsafe receipt binding paths and targets with its exact codes and messages', (ctx) => {
    ctx.sample();
    ctx.mat(CLAUDE_ONLY);
    const original = fs.readFileSync(ctx.receiptPath, 'utf8');
    const attempt = (field, value) => {
      const receipt = JSON.parse(original);
      receipt.bindingPaths.claude[0][field] = value;
      putReceipt(ctx.receiptPath, sealed(receipt), 2);
      return caught(() => ctx.mat(CLAUDE_ONLY));
    };
    const expectUnsafe = (field, bads, message) => {
      for (const bad of bads) {
        const error = attempt(field, bad);
        assert.ok(error, `${field} ${JSON.stringify(bad)} must be rejected`);
        assert.strictEqual(error.projectionCode, 'UNSAFE_PATH', `${field} ${JSON.stringify(bad)}`);
        assert.strictEqual(error.message, message, `${field} ${JSON.stringify(bad)}`);
      }
    };
    expectUnsafe('target', ['C:', 'C:foo', '.', 'a//b', '../a/./b', 'x/../y', 'a\\b', '/abs', '', 'a/'], "project projection binding paths 'claude' target must be a normalized relative symlink target");
    // '..' is a well-formed relative target; it is refused by the containment rule instead.
    const escape = attempt('target', '..');
    assert.strictEqual(escape.projectionCode, 'PATH_ESCAPE');
    assert.strictEqual(escape.message, "project projection binding paths 'claude' target must resolve inside a receipt-owned project artifact: ..");
    expectUnsafe('path', ['C:', 'C:foo', '.', '..', 'a//b', '../a/./b', 'x/../y', 'a\\b', '/abs', '', 'a/'], "project projection binding paths 'claude' path must be a normalized relative path");
  });

  scenario('project publisher projects inventory standalone dependencies into each skill and receipt', (ctx) => {
    ctx.inventory.standalone_dependencies = { 'dhpk-sample': { files: [{ source: 'rules/policy.md', destination: 'rules/execution-policy.md' }] } };
    ctx.sample();
    write(path.join(ctx.sourceRoot, 'skills/dhpk-sample/scripts/collect-changes.js'), fs.readFileSync(path.join(__dirname, '../skills/git-smart-commit/scripts/collect-changes.js')));
    write(path.join(ctx.sourceRoot, 'rules/policy.md'), '# consumer policy\n');
    const installed = ctx.mat();
    const projected = ctx.p('.agents/skills/dhpk-sample/references/_dependencies/rules/execution-policy.md');
    assert.strictEqual(fs.readFileSync(projected, 'utf8'), '# consumer policy\n');
    assert.ok(installed.receipt.entries[0].generatedPaths.includes('dhpk-sample/references/_dependencies/rules/execution-policy.md'));
    assert.strictEqual(ctx.validate().ok, true);
    write(path.join(ctx.sourceRoot, 'rules/policy.md'), '# updated consumer policy\n');
    assert.throws(() => ctx.mat(), /source changed.*explicit update authority/i);
    ctx.mat({ update: true });
    assert.strictEqual(fs.readFileSync(projected, 'utf8'), '# updated consumer policy\n');
    assert.strictEqual(ctx.validate().ok, true);
  });

  scenario('project publisher rejects unsafe standalone dependency paths before publication', (ctx) => {
    ctx.inventory.standalone_dependencies = { 'dhpk-sample': { files: [{ source: '../outside.md', destination: 'rules/policy.md' }] } };
    ctx.sample();
    assert.throws(() => ctx.mat(), /safe relative path/);
    assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
  });

  for (const selectedOnly of ['none', 'retired', 'unique', 'ambiguous']) {
    scenario(`v1 receipt migration uses historical source proof and handles ${selectedOnly} selected-only identity safely`, (ctx) => {
      const { inventory, projectRoot, receiptPath } = ctx;
      ctx.sample('# Historical skill\n');
      const installed = ctx.mat();
      const legacy = asLegacyV1Receipt(installed.receipt, projectRoot);
      inventory.modules = [{ ...inventory.skills[0], path: 'modules/sample' }];
      inventory.project_agent_projection.profiles['portable-core'].stable_ids = ['skill:sample'];
      if (selectedOnly === 'retired') {
        legacy.selectedIds.push('retired-support');
      } else if (selectedOnly !== 'none') {
        legacy.selectedIds.push('support');
        inventory.modules.push({ id: 'support', name: 'support', path: 'modules/support' });
        if (selectedOnly === 'ambiguous') inventory.skills.push({ id: 'support', name: 'support', path: 'skills/support' });
      }
      putReceipt(receiptPath, sealed(legacy));
      const foreignPath = write(ctx.p('.agents/skills/foreign/keep.txt'), 'foreign content');
      const previousReceipt = fs.readFileSync(receiptPath);
      const managedPath = ctx.p(SAMPLE_SKILL);
      const previousManaged = fs.readFileSync(managedPath);
      if (selectedOnly === 'ambiguous') {
        assert.throws(() => ctx.mat({ selectedStableIds: ['skill:sample'], declaredSelection: true }), /historical evidence/);
        const removed = publisher.uninstallAgentsSkillsProjection({ projectRoot, inventory });
        assert.strictEqual(removed.ok, false);
        assert.strictEqual(removed.state, 'BLOCKED');
        assert.deepStrictEqual(fs.readFileSync(receiptPath), previousReceipt);
        assert.deepStrictEqual(fs.readFileSync(managedPath), previousManaged);
      } else {
        const updated = ctx.mat();
        assert.strictEqual(updated.receipt.schema, V3);
        assert.deepStrictEqual(updated.receipt.entries.map((entry) => entry.entityKind), ['skill']);
        if (selectedOnly === 'retired') {
          assert.deepStrictEqual(updated.receipt.selectedIdentities, [{ entityKind: 'skill', stableId: 'sample' }]);
          assert.deepStrictEqual(updated.receipt.emittedIdentities, [{ entityKind: 'skill', stableId: 'sample' }]);
          assert.deepStrictEqual(updated.receipt.selectedIds, ['sample']);
        }
        const rolledBack = publisher.rollbackAgentsSkillsProjection({ projectRoot, inventory });
        assert.strictEqual(rolledBack.ok, true, rolledBack.error && rolledBack.error.message);
        assert.strictEqual(rolledBack.receipt.schema, 'dhpk.project-agent-projection-receipt.v1');
      }
      assert.strictEqual(fs.readFileSync(foreignPath, 'utf8'), 'foreign content');
    });
  }

  scenario('v2 receipt rejects a bare fingerprint-map identity before publication', (ctx) => {
    ctx.sample();
    const receipt = clone(ctx.mat().receipt);
    receipt.sourceFingerprints.sample = receipt.sourceFingerprints['skill:sample'];
    putReceipt(ctx.receiptPath, sealed(receipt));
    assert.throws(() => ctx.mat(), /invalid source fingerprint entry/);
  });

  boundaryLegacy('uninstall releases a marker-less 2.0.0 receipt without removing payload or bindings', (ctx) => {
    const payloadPath = ctx.p(SAMPLE_SKILL);
    const payload = fs.readFileSync(payloadPath);
    const linkPath = ctx.p('.cursor/skills/dhpk-sample');
    const link = fs.readlinkSync(linkPath);
    const removed = ctx.uninstall();
    assert.strictEqual(removed.ok, true, JSON.stringify(removed));
    assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
    assert.deepStrictEqual(fs.readFileSync(payloadPath), payload);
    assert.strictEqual(fs.readlinkSync(linkPath), link);
    assert.ok(removed.preservedPaths.includes(SAMPLE_SKILL));
  });

  test('legacy uninstall rejects tampered receipt and unknown marker without changing bytes', () => {
    for (const mutate of [
      (receipt) => { markerless200(receipt); receipt.managedPaths.push('../escape'); },
      (receipt) => { receipt.fingerprint_algorithm = 'legacy'; receipt.generatorVersion = '2.0.0'; },
      (receipt) => { delete receipt.fingerprint_algorithm; receipt.generatorVersion = '2.0.1'; },
    ]) {
      using(boundaryFixture(), (ctx) => {
        rewriteReceipt(ctx.receiptPath, mutate);
        const before = fs.readFileSync(ctx.receiptPath);
        assert.strictEqual(ctx.uninstall().ok, false);
        assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), before);
      });
    }
  });

  test('uninstall releases validated marker-less v1 and v2 receipts', () => {
    for (const version of [1, 2]) {
      using(boundaryFixture(), (ctx) => {
        const current = ctx.readReceipt();
        const receipt = version === 1 ? asLegacyV1Receipt(current, ctx.projectRoot) : asV2Receipt(current);
        markerless200(receipt);
        putReceipt(ctx.receiptPath, sealed(receipt));
        const removed = ctx.uninstall();
        assert.strictEqual(removed.ok, true, JSON.stringify(removed));
        assert.ok(exists(ctx.projectRoot, SAMPLE_SKILL));
      });
    }
  });

  boundaryLegacy('uninstall CLI reports released legacy paths', (ctx) => {
    writeInventoryManifest(ctx);
    const result = runCli(['--source-root', ctx.sourceRoot, '--project-root', ctx.projectRoot, '--uninstall']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /released .*\.agents\/skills\/dhpk-sample\/SKILL\.md/);
    assert.ok(exists(ctx.projectRoot, SAMPLE_SKILL));
  });

  boundaryLegacy('explicit adoption replaces selected legacy paths and retains unselected content and backup', (ctx) => {
    const oldPath = write(ctx.p(SAMPLE_SKILL), 'locally edited legacy payload\n');
    const foreignPath = write(ctx.p('.agents/skills/unselected/SKILL.md'), 'keep this\n');
    const adopted = ctx.mat({ adopt: true });
    assert.strictEqual(adopted.receipt.generatorVersion, '2.1.0');
    assert.match(fs.readFileSync(oldPath, 'utf8'), /Fixture/);
    assert.strictEqual(fs.readFileSync(foreignPath, 'utf8'), 'keep this\n');
    assert.strictEqual(fs.readFileSync(path.join(adopted.backupPath, 'managed/dhpk-sample/SKILL.md'), 'utf8'), 'locally edited legacy payload\n');
  });

  boundaryLegacy('adoption CLI reports the backup containing the original selected file', (ctx) => {
    writeInventoryManifest(ctx);
    write(ctx.p(SAMPLE_SKILL), 'original local content\n');
    const result = runCli(['--source-root', ctx.sourceRoot, '--project-root', ctx.projectRoot, '--claude-plugin-state', 'inactive', '--adopt']);
    assert.strictEqual(result.status, 0, result.stderr);
    const match = result.stdout.match(/^gen-agents-skills: adoption backup (.+)$/m);
    assert.ok(match, result.stdout);
    assert.strictEqual(fs.readFileSync(path.join(match[1], 'managed/dhpk-sample/SKILL.md'), 'utf8'), 'original local content\n');
  });

  // Effect records (transaction v3) prove which candidates this transaction
  // created, so an interrupted adoption is undone completely instead of being
  // left for manual reconciliation.
  test('interrupted adoption restores old files whether or not a candidate was copied', () => {
    for (const failAfterCopy of [false, true]) {
      using(boundaryFixture(), (ctx) => {
        rewriteReceipt(ctx.receiptPath, markerless200);
        const before = fs.readFileSync(ctx.receiptPath);
        const payloadPath = write(ctx.p(SAMPLE_SKILL), 'edited before adoption\n');
        let copies = 0;
        ctx.patch('copyFileSync', (original) => (...args) => {
          if (String(args[1]).startsWith(ctx.p('.agents/skills'))) {
            copies += 1;
            if (copies === (failAfterCopy ? 2 : 1)) throw new Error('injected publish failure');
          }
          return original(...args);
        });
        assert.throws(() => ctx.mat({ adopt: true }), /injected publish failure/);
        ctx.unpatch();
        assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), before, String(failAfterCopy));
        assert.strictEqual(fs.readFileSync(payloadPath, 'utf8'), 'edited before adoption\n');
        assert.strictEqual(exists(ctx.projectRoot, '.agents/.dhpk-installed.transaction.json'), false);
        assert.ok(noBackups(ctx.projectRoot));
      });
    }
  });

  boundaryLegacy('adoption receipt publication failure restores the previous receipt and payload', (ctx) => {
    const before = fs.readFileSync(ctx.receiptPath);
    ctx.patch('renameSync', (original) => (from, to) => {
      if (to === ctx.receiptPath && String(from).includes('.tmp-')) throw new Error('injected receipt failure');
      return original(from, to);
    });
    assert.throws(() => ctx.mat({ adopt: true }), /injected receipt failure/);
    ctx.unpatch();
    assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), before);
    assert.ok(noBackups(ctx.projectRoot));
    assert.strictEqual(exists(ctx.projectRoot, '.agents/.dhpk-installed.transaction.json'), false);
    assert.ok(ctx.mat({ adopt: true }).backupPath);
  });

  boundaryLegacy('adopting one Host preserves and reports other Host links and Claude sibling', (ctx) => {
    const claudeLink = ctx.p(CLAUDE_LINK);
    const codexLink = ctx.p('.codex/skills/dhpk-sample');
    const claudeTarget = fs.readlinkSync(claudeLink);
    const codexTarget = fs.readlinkSync(codexLink);
    const sibling = ctx.p(CLAUDE_SIBLING);
    const siblingBytes = fs.readFileSync(sibling);
    const result = ctx.mat({ adopt: true, requestedHosts: ['cursor'] });
    assert.strictEqual(fs.readlinkSync(claudeLink), claudeTarget);
    assert.strictEqual(fs.readlinkSync(codexLink), codexTarget);
    assert.deepStrictEqual(fs.readFileSync(sibling), siblingBytes);
    assert.ok(result.released.some((entry) => entry.name === CLAUDE_LINK));
    assert.ok(result.released.some((entry) => entry.name === '.codex/skills/dhpk-sample'));
  });

  boundaryLegacy('adoption recovery can resume after an interrupted restore', (ctx) => {
    const before = fs.readFileSync(ctx.receiptPath);
    const payloadPath = write(ctx.p(SAMPLE_SKILL), 'preserve during restore\n');
    const transaction = ctx.p('.agents/.dhpk-installed.transaction.json');
    let restores = 0;
    ctx.patch('copyFileSync', (original) => (from, to, ...rest) => {
      if (String(to).startsWith(ctx.p('.agents/skills'))) throw new Error('injected publish failure');
      return original(from, to, ...rest);
    });
    ctx.patch('renameSync', (original) => (from, to) => {
      if (String(from).includes('.dhpk-projection-backup-') && ++restores === 2) throw new Error('injected restore failure');
      return original(from, to);
    });
    assert.throws(() => ctx.mat({ adopt: true }), /injected publish failure/);
    ctx.unpatch();
    assert.ok(fs.existsSync(transaction));
    assert.throws(() => ctx.mat(), /fingerprint algorithm/);
    assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), before);
    assert.strictEqual(fs.readFileSync(payloadPath, 'utf8'), 'preserve during restore\n');
    assert.strictEqual(fs.existsSync(transaction), false);
  });

  test('a 2.0.0 receipt, a marker-less receipt, and an unknown marker fail closed with the version-boundary diagnostic', () => {
    const cases = [
      ['2.0.0 receipt', markerless200, undefined],
      ['marker-less current-version receipt', (receipt) => { delete receipt.fingerprint_algorithm; }, undefined],
      ['unknown marker', (receipt) => { receipt.fingerprint_algorithm = 'legacy'; }, 'legacy'],
    ];
    for (const [label, mutate, observed] of cases) {
      using(boundaryFixture(), (ctx) => {
        rewriteReceipt(ctx.receiptPath, mutate);
        const before = fs.readFileSync(ctx.receiptPath, 'utf8');
        const expected = versionBoundaryMessage('fingerprint_algorithm', observed);
        assert.throws(() => ctx.mat(), (error) => error.message.includes(expected), label);
        const checked = ctx.validate();
        assert.strictEqual(checked.ok, false, label);
        assert.ok(checked.errors.some((message) => message.includes(expected)), `${label}: ${checked.errors.join('; ')}`);
        assert.strictEqual(fs.readFileSync(ctx.receiptPath, 'utf8'), before, `${label}: nothing written`);
      });
    }
  });

  // Materializes the standalone (non-project) projection of the sample skill into the project's
  // .agents/skills so that a legacy manifest can be mutated and adopted.
  function standaloneManifest(ctx, mutate) {
    const inventory = { ...projectInventory(), skills: [{ ...projectInventory().skills[0], surfaces: ['agent-plugin'] }], surface_membership: { 'agent-plugin': ['sample'] } };
    ctx.sample();
    const oldRoot = path.join(ctx.sourceRoot, '.agents/skills');
    materializeAgentsSkillsProjection({ root: ctx.sourceRoot, inventory, outDir: oldRoot });
    fs.mkdirSync(ctx.p('.agents'), { recursive: true });
    fs.cpSync(oldRoot, ctx.p('.agents/skills'), { recursive: true });
    const manifestPath = ctx.p('.agents/skills/.dhpk-projection.json');
    const manifest = readJson(manifestPath);
    mutate(manifest);
    putReceipt(manifestPath, manifest);
    return manifestPath;
  }

  scenario('an explicit adoption accepts the known marker-less standalone manifest and keeps a backup', (ctx) => {
    standaloneManifest(ctx, (manifest) => { delete manifest.fingerprint_algorithm; });
    const adopted = ctx.mat({ adopt: true, allowCanonicalChanges: true });
    assert.strictEqual(adopted.receipt.generatorVersion, '2.1.0');
    assert.ok(exists(adopted.backupPath, 'managed/.dhpk-projection.json'));
    assert.strictEqual(ctx.validate({ adopt: true, allowCanonicalChanges: true }).ok, true);
  });

  test('standalone adoption rejects unknown versions, markers, and unbound paths without changes', () => {
    for (const mutate of [
      (manifest) => { manifest.generatorVersion = '1.0.0'; delete manifest.fingerprint_algorithm; },
      (manifest) => { manifest.fingerprint_algorithm = 'unknown'; },
      (manifest) => { delete manifest.fingerprint_algorithm; manifest.managedPaths.push('../escape'); manifest.generatedFingerprints['../escape'] = 'a'.repeat(64); },
      (manifest) => { delete manifest.fingerprint_algorithm; manifest.managedPaths.push('foreign/file'); manifest.generatedFingerprints['foreign/file'] = 'a'.repeat(64); },
    ]) {
      using(roots(), (ctx) => {
        const manifestPath = standaloneManifest(ctx, mutate);
        const before = fs.readFileSync(manifestPath);
        assert.throws(() => ctx.mat({ adopt: true }));
        assert.deepStrictEqual(fs.readFileSync(manifestPath), before);
        assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
      });
    }
  });

  scenario('v1 emitted identity requires a normalized canonical skill source proof', (ctx) => {
    ctx.sample();
    const installed = ctx.mat();
    for (const invalid of ['traversal', 'missing-proof']) {
      const receipt = asLegacyV1Receipt(installed.receipt, ctx.projectRoot);
      if (invalid === 'traversal') receipt.entries[0].source = 'skills/../modules/sample';
      else {
        receipt.emittedIds.push('unproved');
        ctx.inventory.modules = [{ id: 'unproved', path: 'modules/unproved' }];
      }
      putReceipt(ctx.receiptPath, sealed(receipt));
      assert.throws(() => ctx.mat(), /receipt source|emitted.*proof/);
    }
  });

  test('project publisher fails closed when materialization inputs are incomplete', () => {
    assert.throws(() => materializeRelocatableAgentsSkillsProjection({}), /sourceRoot and inventory are required/);
  });

  scenario('publisher writes portable metadata as JSON strings and keeps structured Claude metadata in a sibling', (ctx) => {
    ctx.sample('# Portable body.\n', { front: `${METADATA_FRONT}  dhpk-modes:\n    - code\n    - docs\n  retained: keep-me\n` });
    ctx.mat({ requestedHosts: ['claude', 'codex', 'cursor'] });
    const portablePath = ctx.p(SAMPLE_SKILL);
    const claudePath = ctx.p(CLAUDE_SIBLING);
    assert.strictEqual(fs.existsSync(portablePath), true, 'portable skill output exists');
    const portable = parseFrontmatter(fs.readFileSync(portablePath, 'utf8'));
    assert.strictEqual(portable.metadata['dhpk-next'], JSON.stringify({ PASS: '$repo-verify' }));
    assert.strictEqual(portable.metadata['dhpk-modes'], JSON.stringify(['code', 'docs']));
    assert.strictEqual(portable.metadata.retained, 'keep-me');
    assert.strictEqual(fs.existsSync(claudePath), true, 'Claude structured sibling exists');
    const claude = fs.readFileSync(claudePath, 'utf8');
    assert.match(claude, /  dhpk-next:\n    PASS: \$repo-verify/);
    assert.match(claude, /  dhpk-modes:\n    - code\n    - docs/);
    assert.strictEqual(portable.body, '# Portable body.\n');
  });

  scenario('publisher transforms and validates structured metadata in nested SKILL.md files', (ctx) => {
    const relative = 'dhpk-sample/references/child/SKILL.md';
    const source = doc('# Nested child\nBody stays exact.\n', { name: 'child-guide', description: 'Nested fixture', front: METADATA_FRONT });
    const portablePath = ctx.p(`.agents/skills/${relative}`);
    ctx.sample('# Parent\n');
    write(path.join(ctx.sourceRoot, 'skills/dhpk-sample/references/child/SKILL.md'), source);
    ctx.mat({ requestedHosts: ['codex'] });
    assert.strictEqual(fs.existsSync(portablePath), true, 'nested skill is included in the portable projection');
    const portable = parseFrontmatter(fs.readFileSync(portablePath, 'utf8'));
    assert.strictEqual(portable.metadata['dhpk-next'], JSON.stringify({ PASS: '$repo-verify' }));
    assert.strictEqual(portable.body, '# Nested child\nBody stays exact.\n');
    assert.strictEqual(ctx.validate({ requestedHosts: ['codex'] }).ok, true);

    // Re-seal the receipt around raw bytes so validation reaches the semantic
    // portable-metadata check instead of stopping at ordinary fingerprint drift.
    fs.writeFileSync(portablePath, source);
    const receipt = ctx.readReceipt();
    receipt.generatedFingerprints[relative] = sha(source);
    putReceipt(ctx.receiptPath, sealed(receipt));
    const validation = ctx.validate({ requestedHosts: ['codex'] });
    assert.strictEqual(validation.ok, false, 'raw structured metadata in a nested skill must be rejected');
    assert.ok(validation.errors.some((error) => error.includes(relative) && /metadata/i.test(error)), validation.errors.join('\n'));
  });

  scenario('publisher binds Claude to its structured sibling and Codex/Cursor to the portable root', (ctx) => {
    ctx.sample('# Body\n');
    const installed = ctx.mat(HOSTS3);
    const links = { claude: ctx.p(CLAUDE_LINK), codex: ctx.p('.codex/skills/dhpk-sample'), cursor: ctx.p('.cursor/skills/dhpk-sample') };
    for (const [host, link] of Object.entries(links)) assert.strictEqual(fs.existsSync(link), true, `${host} project binding exists`);
    const resolvedLink = (link) => path.resolve(path.dirname(link), fs.readlinkSync(link));
    assert.strictEqual(resolvedLink(links.claude), ctx.p('.agents/claude-skills/dhpk-sample'));
    assert.strictEqual(resolvedLink(links.codex), ctx.p('.agents/skills/dhpk-sample'));
    assert.strictEqual(resolvedLink(links.cursor), ctx.p('.agents/skills/dhpk-sample'));
    assert.strictEqual(installed.receipt.schema, V3);
  });

  for (const host of ['cursor', 'codex']) {
    scenario(`native ${host} update migrates preserved v2 Claude discovery`, (ctx) => {
      const { projectRoot, receiptPath } = ctx;
      const link = ctx.p(CLAUDE_LINK);
      ctx.sample('# Body\n');
      const options = { requestedHosts: ['claude', host], selectedStableIds: ['sample'], declaredSelection: true };
      const installed = ctx.mat(options);
      const v2 = asV2Receipt(installed.receipt, { preserveClaude: true });
      v2.hostBindings.claude.discovery.sourceRoot = '.agents/skills';
      v2.bindings = clone(v2.hostBindings);
      v2.bindingPaths.claude = [{ path: CLAUDE_LINK, target: PORTABLE_TARGET }];
      putReceipt(receiptPath, sealed(v2));
      fs.unlinkSync(link);
      fs.symlinkSync(PORTABLE_TARGET, link);
      fs.rmSync(ctx.p('.agents/claude-skills'), NO_OWNED);
      const update = () => require('../scripts/lib/shared-projection-bindings').syncHostSkillBindings({ sourceRoot: ctx.sourceRoot, projectRoot, inventory: ctx.inventory, host, selectedStableIds: ['sample'], update: true });
      const migrated = update();
      assert.strictEqual(migrated.receipt.hostBindings.claude.discovery.sourceRoot, '.agents/claude-skills');
      assert.strictEqual(fs.readlinkSync(link), CLAUDE_TARGET);
      assert.strictEqual(ctx.validate(options).ok, true);
      assert.deepStrictEqual(migrated.receipt.hostBindings.claude.selectedStableIds, v2.hostBindings.claude.selectedStableIds);
      const restored = publisher.rollbackAgentsSkillsProjection({ projectRoot, inventory: ctx.inventory });
      assert.strictEqual(restored.ok, true, restored.error && restored.error.message);
      assert.strictEqual(restored.receipt.schema, 'dhpk.project-agent-projection-receipt.v2');
      assert.strictEqual(fs.readlinkSync(link), PORTABLE_TARGET);
      assert.strictEqual(update().receipt.schema, V3);
      fs.unlinkSync(link);
      fs.symlinkSync(PORTABLE_TARGET, link);
      const beforeConflict = fs.readFileSync(receiptPath);
      assert.throws(update);
      assert.strictEqual(fs.readFileSync(receiptPath).equals(beforeConflict), true);
      assert.strictEqual(fs.readlinkSync(link), PORTABLE_TARGET);
    });
  }

  // Rewrites the current receipt as the prior v2 contract and drops the Claude representation.
  function downgradeToV2(ctx, installed, extra = (v2) => v2) {
    putReceipt(ctx.receiptPath, extra(asV2Receipt(installed.receipt)));
    const claudeBinding = ctx.p(CLAUDE_LINK);
    if (fs.lstatSync(claudeBinding).isSymbolicLink()) fs.unlinkSync(claudeBinding);
    fs.rmSync(ctx.p('.agents/claude-skills'), NO_OWNED);
  }

  scenario('publisher migrates an unchanged v2 receipt to v3 without changing portable identity or content', (ctx) => {
    ctx.sample('# Body\n');
    const installed = ctx.mat(HOSTS3);
    const previous = installed.receipt;
    const portablePath = ctx.p(SAMPLE_SKILL);
    const portableBefore = fs.readFileSync(portablePath);
    downgradeToV2(ctx, installed);

    const migrated = ctx.mat(HOSTS3);
    assert.strictEqual(migrated.receipt.schema, V3);
    assert.strictEqual(migrated.receipt.rollback.schema, 'dhpk.project-agent-projection-rollback.v2');
    assert.deepStrictEqual(migrated.receipt.selectedIds, previous.selectedIds);
    assert.deepStrictEqual(migrated.receipt.emittedIds, previous.emittedIds);
    assert.strictEqual(fs.readFileSync(portablePath).equals(portableBefore), true);

    const firstRollback = ctx.rollback();
    assert.strictEqual(firstRollback.ok, true, firstRollback.error && firstRollback.error.message);
    assert.strictEqual(firstRollback.receipt.schema, 'dhpk.project-agent-projection-receipt.v2');
    assert.strictEqual(firstRollback.receipt.rollback.schema, 'dhpk.project-agent-projection-rollback.v1');
    assert.strictEqual(ctx.validate(HOSTS3).ok, true);
    assert.strictEqual(exists(ctx.projectRoot, CLAUDE_SIBLING), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(firstRollback.receipt.hostBindings, 'claude'), false);
    assert.strictEqual(exists(ctx.projectRoot, CLAUDE_LINK), false);

    const secondRollback = ctx.rollback();
    assert.strictEqual(secondRollback.ok, true, secondRollback.error && secondRollback.error.message);
    assert.strictEqual(secondRollback.receipt.schema, V3);
    assert.strictEqual(exists(ctx.projectRoot, CLAUDE_SIBLING), true);
    assert.strictEqual(ctx.validate(HOSTS3).ok, true);
    assert.strictEqual(ctx.mat(HOSTS3).receipt.schema, V3);
  });

  scenario('publisher migrates structured legacy v2 metadata through rollback and re-upgrade', (ctx) => {
    const source = doc('# Body\n', { front: METADATA_FRONT });
    const relative = 'dhpk-sample/SKILL.md';
    const portablePath = ctx.p(`.agents/skills/${relative}`);
    const nextMetadata = () => parseFrontmatter(fs.readFileSync(portablePath, 'utf8')).metadata['dhpk-next'];
    const expectValid = (extra) => {
      const checked = ctx.validate(extra);
      assert.strictEqual(checked.ok, true, checked.errors.join('\n'));
    };
    ctx.sample('# Body\n', { front: METADATA_FRONT });
    const installed = ctx.mat(HOSTS3);
    assert.strictEqual(installed.receipt.schema, V3);

    // Recreate the legacy v2 representation: canonical structured metadata
    // remained in its managed SKILL.md instead of being portable-serialized.
    fs.writeFileSync(portablePath, source);
    downgradeToV2(ctx, installed, (v2) => {
      v2.generatedFingerprints[relative] = sha(source);
      return sealed(v2);
    });
    expectValid(HOSTS3);

    assert.strictEqual(ctx.mat(HOSTS3).receipt.schema, V3);
    assert.strictEqual(nextMetadata(), JSON.stringify({ PASS: '$repo-verify' }));
    assert.strictEqual(ctx.validate(HOSTS3).ok, true);

    const rolledBack = ctx.rollback();
    assert.strictEqual(rolledBack.ok, true, rolledBack.error && rolledBack.error.message);
    assert.strictEqual(rolledBack.receipt.schema, 'dhpk.project-agent-projection-receipt.v2');
    assert.strictEqual(fs.readFileSync(portablePath, 'utf8'), source);
    expectValid(HOSTS3);

    assert.strictEqual(ctx.mat(HOSTS3).receipt.schema, V3);
    assert.strictEqual(nextMetadata(), JSON.stringify({ PASS: '$repo-verify' }));
    assert.strictEqual(ctx.validate(HOSTS3).ok, true);
  });

  scenario('publisher refuses a foreign Claude sibling before changing the portable projection or receipt', (ctx) => {
    const foreignPath = ctx.p(CLAUDE_SIBLING);
    ctx.sample('# Canonical\n');
    write(foreignPath, '# User-owned Claude skill\n');
    assert.throws(() => ctx.mat(CLAUDE_CODEX), /conflict|foreign|managed|collision/i);
    assert.strictEqual(exists(ctx.projectRoot, SAMPLE_SKILL), false);
    assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
    assert.strictEqual(fs.readFileSync(foreignPath, 'utf8'), '# User-owned Claude skill\n');
  });

  scenario('rollback restores both portable and Claude representations with their host bindings', (ctx) => {
    const portablePath = ctx.p(SAMPLE_SKILL);
    const claudePath = ctx.p(CLAUDE_SIBLING);
    const original = doc('# Original\n');
    ctx.sample('# Original\n');
    ctx.mat(HOSTS3);
    ctx.sample('# Updated\n');
    ctx.mat({ ...HOSTS3, allowCanonicalChanges: true });
    const rolledBack = publisher.rollbackAgentsSkillsProjection({ projectRoot: ctx.projectRoot });
    assert.strictEqual(rolledBack.ok, true, rolledBack.error && rolledBack.error.message);
    assert.strictEqual(fs.existsSync(portablePath), true, 'portable representation remains after rollback');
    assert.strictEqual(fs.existsSync(claudePath), true, 'Claude representation remains after rollback');
    assert.strictEqual(fs.readFileSync(portablePath, 'utf8'), original);
    assert.strictEqual(fs.readFileSync(claudePath, 'utf8'), original);
    assert.strictEqual(fs.realpathSync(ctx.p(CLAUDE_LINK)), fs.realpathSync(path.dirname(claudePath)));
    assert.strictEqual(fs.realpathSync(ctx.p('.codex/skills/dhpk-sample')), fs.realpathSync(path.dirname(portablePath)));
    assert.strictEqual(fs.realpathSync(ctx.p('.cursor/skills/dhpk-sample')), fs.realpathSync(path.dirname(portablePath)));
  });

  scenario('mixed Host selections keep Claude discovery isolated through update, rollback, and uninstall', (ctx) => {
    const { sourceRoot, projectRoot } = ctx;
    const base = projectInventory();
    ctx.inventory = {
      ...base,
      skills: [...base.skills, { id: 'other', name: 'dhpk-other', path: 'skills/dhpk-other', lifecycle: 'promoted', surfaces: ['codex-sync'] }],
      surface_membership: { ...base.surface_membership, 'codex-sync': ['sample', 'other'] },
    };
    const options = { profileId: 'portable-core', ...CLAUDE_CODEX, selectedStableIds: ['sample', 'other'], declaredSelection: true, hostSelections: { claude: ['sample'], codex: ['other'] } };
    const managedSkill = ctx.p(SAMPLE_SKILL);
    const claudeLink = ctx.p(CLAUDE_LINK);
    const codexLink = ctx.p('.codex/skills/dhpk-other');
    const foreignFile = ctx.p('.claude/skills/foreign/keep.md');
    ctx.sample('# Original\n');
    write(path.join(sourceRoot, 'skills/dhpk-other/SKILL.md'), doc('# Other\n', { name: 'dhpk-other', description: 'Codex fixture' }));
    const installed = ctx.mat(options);
    assert.deepStrictEqual(installed.receipt.bindingPaths.claude.map((entry) => entry.path), [CLAUDE_LINK]);
    assert.deepStrictEqual(installed.receipt.bindingPaths.codex.map((entry) => entry.path), ['.codex/skills/dhpk-other']);
    assert.strictEqual(exists(projectRoot, '.claude/skills/dhpk-other'), false);
    assert.strictEqual(fs.existsSync(claudeLink), true);
    assert.strictEqual(fs.existsSync(codexLink), true);
    const checked = ctx.validate(options);
    assert.strictEqual(checked.ok, true, checked.errors.join('; '));
    write(foreignFile, '# User-owned\n');
    ctx.sample('# Updated\n');
    ctx.mat({ ...options, allowCanonicalChanges: true });
    assert.strictEqual(fs.readFileSync(managedSkill, 'utf8'), doc('# Updated\n'));
    const rolledBack = publisher.rollbackAgentsSkillsProjection({ projectRoot });
    assert.strictEqual(rolledBack.ok, true, rolledBack.error && rolledBack.error.message);
    assert.deepStrictEqual(rolledBack.receipt.bindingPaths.claude.map((entry) => entry.path), [CLAUDE_LINK]);
    assert.strictEqual(fs.readFileSync(managedSkill, 'utf8'), doc('# Original\n'));
    const removed = publisher.uninstallAgentsSkillsProjection({ projectRoot });
    assert.strictEqual(removed.ok, true, removed.error && removed.error.message);
    assert.strictEqual(fs.existsSync(claudeLink), false);
    assert.strictEqual(fs.existsSync(codexLink), false);
    assert.strictEqual(fs.readFileSync(foreignFile, 'utf8'), '# User-owned\n');
  });

  scenario('project publisher installs, validates, rolls back an authorized update, and uninstalls only owned paths', (ctx) => {
    const options = { profileId: 'portable-core', ...CLAUDE_ONLY };
    const fixtureDoc = (body) => doc(body, { description: '"A fixture skill."' });
    const managedSkill = ctx.p(SAMPLE_SKILL);
    const foreignFile = ctx.p('.agents/skills/foreign/keep.md');
    const sample = (body) => write(path.join(ctx.sourceRoot, 'skills/dhpk-sample/SKILL.md'), fixtureDoc(body));
    sample('# Original\n');
    const installed = ctx.mat(options);
    assert.strictEqual(installed.state, 'INSTALLED');
    assert.strictEqual(installed.receipt.schema, V3);
    assert.deepStrictEqual(installed.receipt.managedPaths, ['.dhpk-projection.json', 'dhpk-sample/SKILL.md']);
    assert.strictEqual(fs.readFileSync(managedSkill, 'utf8'), fixtureDoc('# Original\n'));
    const validated = ctx.validate(options);
    assert.strictEqual(validated.ok, true, validated.errors.join('; '));

    write(foreignFile, '# User-owned content\n');
    sample('# Updated\n');
    const updated = ctx.mat({ ...options, allowCanonicalChanges: true });
    assert.strictEqual(updated.state, 'UPDATED');
    assert.strictEqual(fs.readFileSync(managedSkill, 'utf8'), fixtureDoc('# Updated\n'));

    const rolledBack = publisher.rollbackAgentsSkillsProjection({ projectRoot: ctx.projectRoot });
    assert.strictEqual(rolledBack.ok, true, rolledBack.error && rolledBack.error.message);
    assert.strictEqual(fs.readFileSync(managedSkill, 'utf8'), fixtureDoc('# Original\n'));

    const removed = publisher.uninstallAgentsSkillsProjection({ projectRoot: ctx.projectRoot });
    assert.strictEqual(removed.ok, true, removed.error && removed.error.message);
    assert.strictEqual(removed.state, 'REMOVED');
    assert.strictEqual(fs.existsSync(managedSkill), false);
    assert.strictEqual(fs.readFileSync(foreignFile, 'utf8'), '# User-owned content\n');
  });

  scenario('direct uninstall removes an install whose Host link was deleted by hand', (ctx) => {
    ctx.sample();
    ctx.mat();
    fs.unlinkSync(ctx.p('.cursor/skills/dhpk-sample'));
    const removed = ctx.uninstall();
    assert.strictEqual(removed.ok, true, JSON.stringify(removed));
    assert.strictEqual(fs.existsSync(ctx.p(SAMPLE_SKILL)), false);
    assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
  });

  scenario('direct uninstall refuses a replaced Host link and keeps every file', (ctx) => {
    ctx.sample();
    ctx.mat();
    const link = ctx.p('.cursor/skills/dhpk-sample');
    fs.unlinkSync(link);
    fs.symlinkSync('../../elsewhere', link);
    const removed = ctx.uninstall();
    assert.strictEqual(removed.code, 'MANAGED_CONTENT_CHANGED', JSON.stringify(removed));
    assert.strictEqual(fs.readlinkSync(link), '../../elsewhere');
    assert.ok(exists(ctx.projectRoot, SAMPLE_SKILL));
    assert.ok(fs.existsSync(ctx.receiptPath));
  });

  // Rewrites the Claude discovery receipt to the old portable-root shape (the defect the repair targets).
  function legacyClaudeReceipt(ctx, { relink = true } = {}) {
    const receipt = ctx.readReceipt();
    receipt.hostBindings.claude.discovery.sourceRoot = '.agents/skills';
    receipt.bindings = clone(receipt.hostBindings);
    receipt.bindingPaths.claude = receipt.bindingPaths.claude.map((binding) => ({ ...binding, target: PORTABLE_TARGET }));
    putReceipt(ctx.receiptPath, sealed(receipt), 2);
    if (relink) {
      fs.unlinkSync(ctx.p(CLAUDE_LINK));
      fs.symlinkSync(PORTABLE_TARGET, ctx.p(CLAUDE_LINK), 'dir');
    }
    return receipt;
  }

  const repairedClaudeBinding = [{ path: CLAUDE_LINK, target: CLAUDE_TARGET }];

  scenario('v3 Claude discovery repairs the exact portable-root receipt defect only during publication', (ctx) => {
    const options = { profileId: 'portable-core', ...CLAUDE_ONLY };
    const claudeLink = ctx.p(CLAUDE_LINK);
    ctx.sample();
    ctx.mat(options);
    const receipt = legacyClaudeReceipt(ctx);
    assert.strictEqual(receipt.receiptFingerprint, fingerprint(withoutKey(receipt, 'receiptFingerprint')));
    assert.strictEqual(validateRelocatableAgentsSkillsProjection({ projectRoot: ctx.projectRoot }).ok, false);

    const repaired = ctx.mat(options);
    assert.strictEqual(repaired.receipt.hostBindings.claude.discovery.sourceRoot, '.agents/claude-skills');
    assert.deepStrictEqual(repaired.receipt.bindingPaths.claude, repairedClaudeBinding);
    assert.strictEqual(fs.readlinkSync(claudeLink), CLAUDE_TARGET);
    assert.strictEqual(repaired.receipt.receiptFingerprint, fingerprint(withoutKey(repaired.receipt, 'receiptFingerprint')));
    assert.strictEqual(validateRelocatableAgentsSkillsProjection({ projectRoot: ctx.projectRoot }).ok, true);
  });

  test('v3 Claude lifecycle read rejects a mismatched legacy target and a changed fingerprint', () => {
    for (const corruption of ['mismatched target', 'changed fingerprint']) {
      using(roots(), (ctx) => {
        ctx.sample();
        ctx.mat(CLAUDE_ONLY);
        const receipt = legacyClaudeReceipt(ctx, { relink: false });
        if (corruption === 'mismatched target') {
          receipt.bindingPaths.claude[0].target = '../../.agents/claude-skills/wrong-name';
          sealed(receipt);
        } else {
          receipt.receiptFingerprint = '0'.repeat(64);
        }
        putReceipt(ctx.receiptPath, receipt, 2);
        assert.throws(() => ctx.mat(CLAUDE_ONLY), /invalid receipt|fingerprint|binding|target/i, corruption);
        assert.strictEqual(fs.readFileSync(ctx.receiptPath, 'utf8'), `${JSON.stringify(receipt, null, 2)}\n`);
      });
    }
  });

  scenario('direct uninstall removes a fingerprint-valid v3 Claude receipt with the old portable discovery root', (ctx) => {
    ctx.sample();
    ctx.mat(CLAUDE_ONLY);
    legacyClaudeReceipt(ctx);
    const removed = publisher.uninstallAgentsSkillsProjection({ projectRoot: ctx.projectRoot });
    assert.strictEqual(removed.ok, true, removed.error && removed.error.message);
    assert.strictEqual(removed.state, 'REMOVED');
    assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
    assert.strictEqual(fs.existsSync(ctx.p(CLAUDE_LINK)), false);
    assert.strictEqual(exists(ctx.projectRoot, SAMPLE_SKILL), false);
  });

  scenario('gen-agents-skills CLI --update repairs the v3 Claude portable-root discovery receipt', (ctx) => {
    ctx.sample();
    writeInventoryManifest(ctx, 2);
    ctx.mat(CLAUDE_ONLY);
    legacyClaudeReceipt(ctx);
    const result = runCli(['--source-root', ctx.sourceRoot, '--project-root', ctx.projectRoot, '--claude-plugin-state', 'inactive', '--host', 'claude', '--update'], { timeout: 20000 });
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const repaired = ctx.readReceipt();
    assert.strictEqual(repaired.hostBindings.claude.discovery.sourceRoot, '.agents/claude-skills');
    assert.deepStrictEqual(repaired.bindingPaths.claude, repairedClaudeBinding);
    assert.strictEqual(fs.readlinkSync(ctx.p(CLAUDE_LINK)), CLAUDE_TARGET);
  });

  function throwsCode(fn, code, pattern) {
    assert.throws(fn, (error) => error.projectionCode === code && (!pattern || pattern.test(error.message)));
  }

  function receiptlessManifestFixture(mutate) {
    const ctx = boundaryFixture();
    fs.rmSync(ctx.receiptPath);
    ctx.manifestPath = ctx.p('.agents/skills/.dhpk-projection.json');
    if (mutate) {
      const manifest = readJson(ctx.manifestPath);
      mutate(manifest);
      putReceipt(ctx.manifestPath, manifest);
    }
    return ctx;
  }

  const asGenerator200Manifest = (manifest) => {
    delete manifest.fingerprint_algorithm;
    manifest.generatorVersion = '2.0.0';
    manifest.selectionSurface = 'project-agent-projection';
  };
  const ADOPT_UPDATE = { adopt: true, update: true };
  const receiptless = (name, mutate, body) => scenario(name, body, () => receiptlessManifestFixture(mutate));

  test('testAdoptLegacyManifest_generator200ManifestWithoutReceipt_sealsCurrentV3Receipt', () => {
    for (const mutate of [asGenerator200Manifest, null]) {
      using(receiptlessManifestFixture(mutate), (ctx) => {
        const adopted = ctx.mat(ADOPT_UPDATE);
        assert.strictEqual(adopted.receipt.schema, V3);
        assert.strictEqual(adopted.receipt.fingerprint_algorithm, 'tree-merkle-v1');
        assert.strictEqual(adopted.receipt.generatorVersion, '2.1.0');
        assert.ok(adopted.receipt.bindingPaths.claude.some((entry) => entry.path === CLAUDE_LINK));
        assert.strictEqual(ctx.validate().ok, true);
      });
    }
  });

  test('testAdoptLegacyManifest_generator200ManifestWithoutAdopt_failsLegacyUnbound', () => {
    for (const flags of [{}, { repair: true }]) {
      using(receiptlessManifestFixture(asGenerator200Manifest), (ctx) => {
        throwsCode(() => ctx.mat(flags), 'LEGACY_UNBOUND');
        assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
      });
    }
  });

  test('testAdoptLegacyManifest_unknownGeneratorOrSurface_failsClosedWithoutChanges', () => {
    for (const mutate of [
      (manifest) => { asGenerator200Manifest(manifest); manifest.generatorVersion = '9.9.9'; },
      (manifest) => { asGenerator200Manifest(manifest); manifest.selectionSurface = 'agent-plugin'; },
    ]) {
      using(receiptlessManifestFixture(mutate), (ctx) => {
        const before = fs.readFileSync(ctx.manifestPath);
        throwsCode(() => ctx.mat(ADOPT_UPDATE), 'LEGACY_UNBOUND');
        assert.deepStrictEqual(fs.readFileSync(ctx.manifestPath), before);
        assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
      });
    }
  });

  // Edits a managed file under a generator 2.0.0 manifest and expects adoption to fail closed.
  function expectEditedPathRefused(ctx, relative) {
    const edited = write(ctx.p(relative), 'locally edited\n');
    throwsCode(() => ctx.mat(ADOPT_UPDATE), 'LEGACY_UNBOUND', /cannot prove ownership/);
    assert.strictEqual(fs.readFileSync(edited, 'utf8'), 'locally edited\n');
    assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
  }

  test('testAdoptLegacyManifest_generator200ManagedFileDigestMismatch_failsClosedWithoutChanges', () => {
    for (const relative of [SAMPLE_SKILL, CLAUDE_SIBLING]) {
      using(receiptlessManifestFixture(asGenerator200Manifest), (ctx) => expectEditedPathRefused(ctx, relative));
    }
  });

  receiptless('testAdoptLegacyManifest_generator200ManifestOmitsEditedPath_failsClosedWithoutChanges', (manifest) => {
    asGenerator200Manifest(manifest);
    manifest.managedPaths = manifest.managedPaths.filter((entry) => entry !== 'dhpk-sample/SKILL.md');
    delete manifest.generatedFingerprints['dhpk-sample/SKILL.md'];
  }, (ctx) => expectEditedPathRefused(ctx, SAMPLE_SKILL));

  // agy uses a direct file and has no Host Binding link.
  const BINDING_HOST_TARGETS = { claude: CLAUDE_TARGET, codex: PORTABLE_TARGET, cursor: PORTABLE_TARGET };

  function untrackedClaudeHostFixture(linkTarget, hostId = 'claude') {
    const ctx = roots();
    ctx.sample();
    ctx.mat({ requestedHosts: ALL_HOSTS.filter((host) => host !== hostId) });
    ctx.base = { requestedHosts: ALL_HOSTS };
    ctx.claudeLink = ctx.p(`.${hostId}/skills/dhpk-sample`);
    fs.mkdirSync(path.dirname(ctx.claudeLink), { recursive: true });
    if (linkTarget !== null) fs.symlinkSync(linkTarget, ctx.claudeLink, 'dir');
    return ctx;
  }

  const untracked = (name, linkTarget, body) => scenario(name, body, () => untrackedClaudeHostFixture(linkTarget));
  const bindingOf = (result, hostId) => (result.receipt.bindingPaths[hostId] || []).find((entry) => entry.path === `.${hostId}/skills/dhpk-sample`);

  test('testHostBindingAdoption_untrackedInRootSymlinkWithAdoptOrRepair_isReplacedAndRecorded', () => {
    for (const linkTarget of [CLAUDE_TARGET, PORTABLE_TARGET]) {
      for (const flags of [ADOPT_UPDATE, { repair: true, update: true }]) {
        using(untrackedClaudeHostFixture(linkTarget), (ctx) => {
          const result = ctx.mat(flags);
          const binding = bindingOf(result, 'claude');
          assert.ok(binding, JSON.stringify(result.receipt.bindingPaths));
          assert.strictEqual(fs.readlinkSync(ctx.claudeLink), binding.target);
          assert.ok(fs.statSync(ctx.claudeLink).isDirectory());
          assert.strictEqual(ctx.validate().ok, true);
        });
      }
    }
  });

  test('testHostBindingAdoption_untrackedCodexOrCursorSymlinkWithAdopt_isReplacedAndRecorded', () => {
    for (const hostId of ['codex', 'cursor']) {
      for (const linkTarget of [BINDING_HOST_TARGETS[hostId], '../../.agents/skills/missing-skill']) {
        using(untrackedClaudeHostFixture(linkTarget, hostId), (ctx) => {
          const result = ctx.mat(ADOPT_UPDATE);
          const binding = bindingOf(result, hostId);
          assert.ok(binding, `${hostId}: ${JSON.stringify(result.receipt.bindingPaths)}`);
          assert.strictEqual(binding.target, BINDING_HOST_TARGETS[hostId]);
          assert.strictEqual(fs.readlinkSync(ctx.claudeLink), binding.target);
          assert.strictEqual(ctx.validate().ok, true);
        });
      }
    }
  });

  untracked('testHostBindingAdoption_rollbackAfterAdoption_restoresOriginalSymlink', PORTABLE_TARGET, (ctx) => {
    ctx.mat(ADOPT_UPDATE);
    assert.strictEqual(fs.readlinkSync(ctx.claudeLink), BINDING_HOST_TARGETS.claude);
    const rolledBack = ctx.rollback();
    assert.strictEqual(rolledBack.ok, true, JSON.stringify(rolledBack));
    assert.strictEqual(fs.readlinkSync(ctx.claudeLink), PORTABLE_TARGET);
    assert.strictEqual((ctx.readReceipt().bindingPaths.claude || []).length, 0);
  });

  receiptless('testAdoptLegacyManifest_generator200ForeignBindingSymlink_failsCollisionWithoutChanges', asGenerator200Manifest, (ctx) => {
    const codexLink = ctx.p('.codex/skills/dhpk-sample');
    fs.rmSync(codexLink);
    fs.mkdirSync(ctx.p('vendor/skill'), { recursive: true });
    fs.symlinkSync('../../vendor/skill', codexLink, 'dir');
    throwsCode(() => ctx.mat(ADOPT_UPDATE), 'GENERATED_PATH_COLLISION');
    assert.strictEqual(fs.readlinkSync(codexLink), '../../vendor/skill');
    assert.strictEqual(fs.existsSync(ctx.receiptPath), false);
  });

  untracked('testHostBindingAdoption_untrackedSymlinkWithoutAdopt_failsCollision', CLAUDE_TARGET, (ctx) => {
    throwsCode(() => ctx.mat({ update: true }), 'GENERATED_PATH_COLLISION');
    assert.strictEqual(fs.readlinkSync(ctx.claudeLink), CLAUDE_TARGET);
  });

  test('testHostBindingAdoption_regularFileOrForeignSymlinkWithAdopt_failsCollisionWithoutChanges', () => {
    for (const kind of ['file', 'foreign-link', 'foreign-dangling-link']) {
      using(untrackedClaudeHostFixture(null), (ctx) => {
        const { claudeLink } = ctx;
        if (kind === 'file') write(claudeLink, 'user content\n');
        if (kind === 'foreign-link') {
          fs.mkdirSync(ctx.p('vendor/skill'), { recursive: true });
          fs.symlinkSync('../../vendor/skill', claudeLink, 'dir');
        }
        if (kind === 'foreign-dangling-link') fs.symlinkSync('../../missing/skill', claudeLink, 'dir');
        const receiptBefore = fs.readFileSync(ctx.receiptPath);
        const linkBefore = kind === 'file' ? null : fs.readlinkSync(claudeLink);
        throwsCode(() => ctx.mat(ADOPT_UPDATE), 'GENERATED_PATH_COLLISION');
        if (kind === 'file') assert.strictEqual(fs.readFileSync(claudeLink, 'utf8'), 'user content\n');
        else assert.strictEqual(fs.readlinkSync(claudeLink), linkBefore);
        assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), receiptBefore);
      });
    }
  });

  // Runs one publisher call in a child process that is SIGKILLed when `trigger`
  // matches an fs call, so no in-process catch or finally block can clean up.
  function runUntilKilled(call, options, patch) {
    const script = `
      const fs = require('node:fs');
      const publisher = require(${JSON.stringify(require.resolve('../scripts/lib/project-agent-projection-publisher'))});
      const [call, options, patch] = JSON.parse(process.argv[1]);
      const original = fs[patch.method];
      fs[patch.method] = (...args) => {
        if (String(args[patch.argument]).includes(patch.match)) process.kill(process.pid, 'SIGKILL');
        return original(...args);
      };
      const result = publisher[call](options);
      process.stdout.write(JSON.stringify(result && result.ok));
    `;
    return childProcess.spawnSync(process.execPath, ['-e', script, JSON.stringify([call, options, patch])], { encoding: 'utf8' });
  }

  function transientEntries(projectRoot) {
    return fs.readdirSync(path.join(projectRoot, '.agents'))
      .filter((name) => /^\.dhpk-(?:projection-backup|projection-rollback-stage|installed\.transaction)/.test(name));
  }

  const MATERIALIZE = 'materializeRelocatableAgentsSkillsProjection';
  const ROLLBACK = 'rollbackAgentsSkillsProjection';
  const expectKilled = (ctx, call, extra, patch) => {
    const killed = runUntilKilled(call, ctx.opts(extra), patch);
    assert.strictEqual(killed.signal, 'SIGKILL', killed.stderr);
  };

  untracked('testRollbackAdoptedBindingRestore_killedMidRestore_nextRollbackRestoresOriginalSymlink', PORTABLE_TARGET, (ctx) => {
    ctx.mat(ADOPT_UPDATE);
    expectKilled(ctx, ROLLBACK, {}, { method: 'symlinkSync', argument: 1, match: CLAUDE_LINK });
    const rolledBack = ctx.rollback();
    assert.strictEqual(rolledBack.ok, true, JSON.stringify(rolledBack));
    assert.strictEqual(fs.readlinkSync(ctx.claudeLink), PORTABLE_TARGET);
    assert.strictEqual((ctx.readReceipt().bindingPaths.claude || []).length, 0);
    assert.deepStrictEqual(transientEntries(ctx.projectRoot), []);
  });

  test('testRollbackAdoptedBindingRestore_killedBeforeAdoptedLinkBackup_recoveryKeepsLiveLink', () => {
    // Same target: the adopted link already pointed at the candidate target.
    // Different target: adoption replaced it, so the restore target differs.
    for (const linkTarget of [BINDING_HOST_TARGETS.claude, PORTABLE_TARGET]) {
      using(untrackedClaudeHostFixture(linkTarget), (ctx) => {
        ctx.mat(ADOPT_UPDATE);
        const receiptBefore = fs.readFileSync(ctx.receiptPath);
        const adoptedTarget = fs.readlinkSync(ctx.claudeLink);
        expectKilled(ctx, ROLLBACK, {}, { method: 'renameSync', argument: 0, match: CLAUDE_LINK });
        assert.ok(exists(ctx.projectRoot, '.agents/.dhpk-installed.transaction.json'), linkTarget);
        const validation = ctx.validate();
        assert.strictEqual(validation.ok, true, `${linkTarget}: ${JSON.stringify(validation)}`);
        assert.strictEqual(fs.readlinkSync(ctx.claudeLink), adoptedTarget, linkTarget);
        assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), receiptBefore, linkTarget);
        const rolledBack = ctx.rollback();
        assert.strictEqual(rolledBack.ok, true, `${linkTarget}: ${JSON.stringify(rolledBack)}`);
        assert.strictEqual(fs.readlinkSync(ctx.claudeLink), linkTarget);
        assert.deepStrictEqual(transientEntries(ctx.projectRoot), []);
      });
    }
  });

  untracked('testPublishBackup_killedMidBackupOfUnchangedContent_recoveryKeepsLiveFilesAndBindings', null, (ctx) => {
    const receiptBefore = fs.readFileSync(ctx.receiptPath);
    const skillPath = ctx.p(SAMPLE_SKILL);
    const skillBefore = fs.readFileSync(skillPath);
    // The first managed file is already in the backup; the unchanged SKILL.md
    // and every Host binding are still live and equal to their candidates.
    expectKilled(ctx, MATERIALIZE, { update: true }, { method: 'renameSync', argument: 0, match: path.join('.agents', 'skills', 'dhpk-sample', 'SKILL.md') });
    // Validation runs recovery against the receipt that was live before the kill.
    const validation = ctx.validate({ requestedHosts: ALL_HOSTS.filter((host) => host !== 'claude') });
    assert.strictEqual(validation.ok, true, JSON.stringify(validation.errors));
    assert.deepStrictEqual(fs.readFileSync(skillPath), skillBefore);
    assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), receiptBefore);
    for (const hostId of ['codex', 'cursor']) {
      assert.strictEqual(fs.readlinkSync(ctx.p(`.${hostId}/skills/dhpk-sample`)), BINDING_HOST_TARGETS[hostId]);
    }
    assert.deepStrictEqual(transientEntries(ctx.projectRoot), []);
  });

  untracked('testRollbackAdoptedBindingRestore_unmanagedContentAtRestorePath_failsBeforeMutation', PORTABLE_TARGET, (ctx) => {
    ctx.mat(ADOPT_UPDATE);
    // Drop the binding from the receipt so the restore path is unmanaged, then occupy it.
    rewriteReceipt(ctx.receiptPath, (receipt) => { receipt.bindingPaths.claude = []; });
    fs.rmSync(ctx.claudeLink, { force: true });
    write(ctx.claudeLink, 'user content\n');
    const receiptBefore = fs.readFileSync(ctx.receiptPath);
    const failed = ctx.rollback();
    assert.strictEqual(failed.ok, false, JSON.stringify(failed));
    assert.strictEqual(fs.readFileSync(ctx.claudeLink, 'utf8'), 'user content\n');
    assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), receiptBefore);
    assert.deepStrictEqual(transientEntries(ctx.projectRoot), []);
  });

  untracked('testRollbackAdoptedBindingRestore_restoreFails_rollbackLeavesPreviousStateIntact', PORTABLE_TARGET, (ctx) => {
    ctx.mat(ADOPT_UPDATE);
    const receiptBefore = fs.readFileSync(ctx.receiptPath);
    const adoptedTarget = fs.readlinkSync(ctx.claudeLink);
    ctx.patch('symlinkSync', (original) => (target, destination, ...rest) => {
      if (destination === ctx.claudeLink && target === PORTABLE_TARGET) throw new Error('injected restore failure');
      return original(target, destination, ...rest);
    });
    const failed = ctx.rollback();
    ctx.unpatch();
    assert.strictEqual(failed.ok, false, JSON.stringify(failed));
    assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), receiptBefore);
    assert.strictEqual(fs.readlinkSync(ctx.claudeLink), adoptedTarget);
    assert.deepStrictEqual(transientEntries(ctx.projectRoot), []);
  });

  untracked('testPublishTransientStaging_killedBeforePublishing_nextRunRemovesBackupAndRollbackStage', null, (ctx) => {
    expectKilled(ctx, MATERIALIZE, { update: true }, { method: 'copyFileSync', argument: 1, match: '.dhpk-projection-rollback-stage-' });
    ctx.mat({ update: true });
    assert.deepStrictEqual(transientEntries(ctx.projectRoot), []);
    assert.strictEqual(ctx.validate().ok, true);
  });

  const JOURNAL = '.agents/.dhpk-installed.transaction.json';

  function heldFixture() {
    const ctx = untrackedClaudeHostFixture(null);
    ctx.base = { requestedHosts: ALL_HOSTS.filter((host) => host !== 'claude') };
    return ctx;
  }

  function snapshotFiles(projectRoot, relatives) {
    return Object.fromEntries(relatives.map((relative) => {
      const target = path.join(projectRoot, relative);
      return [relative, fs.lstatSync(target).isSymbolicLink() ? `link:${fs.readlinkSync(target)}` : fs.readFileSync(target, 'utf8')];
    }));
  }

  const HELD_PATHS = ['.agents/.dhpk-installed.json', SAMPLE_SKILL, '.codex/skills/dhpk-sample', '.cursor/skills/dhpk-sample'];

  // The hold producer is gone and so is its resolver (dhpk 0.75.0, #1321). A
  // project can still carry a v3 journal that a 0.72/0.73 installer left held;
  // these tests lay recordings of those journals
  // (tests/fixtures/legacy-journals/README.md) over the sample project and
  // require every entry to fail closed.

  // The sample project and source with the recorded held state (`held`) laid
  // over the project.
  function heldFromRecording(name) {
    const recording = loadLegacyFixture(name);
    const ctx = heldFixture();
    write(path.join(ctx.sourceRoot, 'skills/dhpk-sample/SKILL.md'), doc('# Skill v2\n'));
    for (const entry of fs.readdirSync(ctx.projectRoot)) fs.rmSync(path.join(ctx.projectRoot, entry), NO_OWNED);
    restoreTree(recording.held, ctx.projectRoot, { '@@PROJECT@@': ctx.projectRoot, '@@SOURCE@@': ctx.sourceRoot });
    return ctx;
  }

  test('testHeldProjection_recordedInstall_everyEntry_failsClosedNamingLastRecoveringRelease', () => {
    for (const name of ['held-v3-install', 'held-v3-install-killed']) {
      using(heldFromRecording(name), (ctx) => {
        const { projectRoot } = ctx;
        // The killed recording stopped before every path existed; compare what is there.
        const present = [...HELD_PATHS, JOURNAL].filter((relative) => fs.existsSync(path.join(projectRoot, relative)) || fs.lstatSync(path.join(projectRoot, relative), { throwIfNoEntry: false }));
        const snapshot = snapshotFiles(projectRoot, present);
        const failsClosed = (error) => error.projectionCode === 'UNSAFE_TRANSACTION' && /dhpk 0\.74\.x/.test(error.message) && /--recover/.test(error.message);
        assert.throws(() => ctx.mat({ update: true }), failsClosed);
        for (const outcome of [ctx.uninstall(), ctx.rollback()]) {
          assert.strictEqual(outcome.code, 'UNSAFE_TRANSACTION', JSON.stringify(outcome));
          assert.match(outcome.error.message, /dhpk 0\.74\.x/);
        }
        const validation = ctx.validate();
        assert.strictEqual(validation.ok, false);
        assert.ok(validation.errors.some((error) => /dhpk 0\.74\.x/.test(error)), JSON.stringify(validation.errors));
        assert.deepStrictEqual(snapshotFiles(projectRoot, present), snapshot);
      });
    }
  });

  // The producer is removed: a caller that still asks for a held publication is
  // refused before anything is written, never silently given an unheld one.
  scenario('testHoldOption_isRefusedByInstallAndUninstallWithoutWriting', (ctx) => {
    ctx.sample('# Skill v2\n');
    const before = snapshotFiles(ctx.projectRoot, HELD_PATHS);
    const hold = { transactionId: 'run-1', host: 'codex' };
    assert.throws(() => ctx.mat({ update: true, hold }), (error) => error.projectionCode === 'INVALID_HOLD' && /no longer produced/.test(error.message));
    const removed = ctx.uninstall({ hold });
    assert.strictEqual(removed.ok, false);
    assert.strictEqual(removed.code, 'INVALID_HOLD', JSON.stringify(removed));
    assert.deepStrictEqual(snapshotFiles(ctx.projectRoot, HELD_PATHS), before);
    assert.deepStrictEqual(transientEntries(ctx.projectRoot), []);
  }, heldFixture);

  scenario('testSecretScan_urlEmbeddedCredentialInCanonicalSkill_blocksPublication', (ctx) => {
    ctx.sample('# Skill\nConnect with postgres://admin:hunter2@db.internal/app\n');
    assert.throws(() => ctx.mat({ update: true }), (error) => error.projectionCode === 'SECRET_DETECTED');
  }, heldFixture);

  untracked('testHostBindingAdoption_publishFailure_restoresAdoptedSymlinkAndReceipt', PORTABLE_TARGET, (ctx) => {
    const receiptBefore = fs.readFileSync(ctx.receiptPath);
    ctx.patch('symlinkSync', (original) => (target, destination, ...rest) => {
      if (destination === ctx.claudeLink) throw new Error('injected binding failure');
      return original(target, destination, ...rest);
    });
    assert.throws(() => ctx.mat(ADOPT_UPDATE), /injected binding failure/);
    ctx.unpatch();
    assert.strictEqual(fs.readlinkSync(ctx.claudeLink), PORTABLE_TARGET);
    assert.deepStrictEqual(fs.readFileSync(ctx.receiptPath), receiptBefore);
    assert.strictEqual(exists(ctx.projectRoot, JOURNAL), false);
  });

  untracked('testHostBindingAdoption_cliAdoptUpdate_adoptsUntrackedSymlink', CLAUDE_TARGET, (ctx) => {
    writeInventoryManifest(ctx);
    const hostArgs = ALL_HOSTS.flatMap((host) => ['--host', host]);
    const result = runCli(['--source-root', ctx.sourceRoot, '--project-root', ctx.projectRoot, '--profile', 'portable-core', '--claude-plugin-state', 'inactive', ...hostArgs, '--adopt', '--update']);
    assert.strictEqual(result.status, 0, result.stderr);
    const receipt = ctx.readReceipt();
    const binding = (receipt.bindingPaths.claude || []).find((entry) => entry.path === CLAUDE_LINK);
    assert.ok(binding, JSON.stringify(receipt.bindingPaths));
    assert.strictEqual(fs.readlinkSync(ctx.claudeLink), binding.target);
  });
}

const CHECK_SKILL = doc('Run scripts/check.js.\n', { name: 'repo-check', description: '"Run the packaged check."' });
const NEW_SKILL = (name, label) => doc(`${label} body.\n`, { name, description: `"${label} check."` });
const runNode = (file) => childProcess.spawnSync(process.execPath, [file], { cwd: os.tmpdir(), encoding: 'utf8', env: { PATH: process.env.PATH } });
const put = (root, relative, content, mode = 0o644) => write(path.join(root, relative), content, mode);
const renameEntry = (id) => ({ id, oldName: 'repo-check-old', oldPath: 'skills/repo-check-old', newName: 'repo-check-new', newPath: 'skills/repo-check-new', rollback: { release: '1.0.0' } });

{
  // Runtime assets: the Skill-local runner ships with the project artifact.
  const inventory = (runtimeAssets) => ({
    ...buildInventory([{ id: 'check', name: 'repo-check' }], ['claude-core']),
    ...(runtimeAssets === undefined ? {} : { runtimeAssets }),
  });

  function runtimeFixture(staleRuntimeAssets) {
    const ctx = roots();
    put(ctx.sourceRoot, 'skills/repo-check/SKILL.md', CHECK_SKILL);
    put(ctx.sourceRoot, 'skills/repo-check/scripts/check.js', "process.stdout.write(require('./lib/value'));\n", 0o755);
    put(ctx.sourceRoot, 'skills/repo-check/scripts/lib/value.js', "module.exports = 'modern runtime passed';\n");
    if (staleRuntimeAssets) {
      // A stale retired descriptor is inert: it cannot inject or escape.
      put(ctx.sourceRoot, 'skills/repo-check/skill-package.json', JSON.stringify({
        schema: 'dhpk.skill-package.v1', id: 'check', version: '1.0.0', entry: 'SKILL.md',
        resources: [{ path: 'SKILL.md', kind: 'entry', required: true }],
        runtimeAssets: staleRuntimeAssets,
      }));
      put(ctx.sourceRoot, 'scripts/overlay-only.js', "module.exports = 'overlay';\n");
    }
    return ctx;
  }

  const publish = (ctx, sourceInventory = inventory()) => materializeRelocatableAgentsSkillsProjection({
    sourceRoot: ctx.sourceRoot, projectRoot: ctx.projectRoot, inventory: sourceInventory, profileId: 'portable-core', requestedHosts: ['claude'],
  });

  function renamedInventory(name) {
    const value = inventory();
    value.skills = [{ ...value.skills[0], name, path: `skills/${name}` }];
    value.renamed_skill_names = [renameEntry('check')];
    return value;
  }

  const runnerOf = (ctx) => path.join(ctx.projectRoot, '.agents', 'skills', 'repo-check', 'scripts', 'check.js');

  scenario('relocatable project projection ships the Skill-local runner after source removal', (ctx) => {
    publish(ctx);
    const runner = runnerOf(ctx);
    assert.ok(fs.existsSync(runner), 'Skill-local runner was not published into the project artifact');
    assert.strictEqual(fs.statSync(runner).mode & 0o111, 0o111);
    rm(ctx.sourceRoot);
    const execution = runNode(runner);
    assert.strictEqual(execution.status, 0, execution.stderr);
    assert.strictEqual(execution.stdout, 'modern runtime passed');
    const checked = validateRelocatableAgentsSkillsProjection({ projectRoot: ctx.projectRoot });
    assert.strictEqual(checked.ok, true, checked.errors.join('; '));
  }, runtimeFixture);

  scenario('relocatable project projection detects runtime output tamper and source drift', (ctx) => {
    publish(ctx);
    const runner = runnerOf(ctx);
    assert.ok(fs.existsSync(runner), 'Skill-local runner was not published into the project artifact');
    fs.appendFileSync(runner, '\n// local tamper\n');
    const tampered = validateRelocatableAgentsSkillsProjection({ projectRoot: ctx.projectRoot });
    assert.strictEqual(tampered.ok, false);
    assert.match(tampered.errors.join('\n'), /fingerprint|managed|modified/i);

    fs.writeFileSync(runner, "process.stdout.write(require('./lib/value'));\n", { mode: 0o755 });
    put(ctx.sourceRoot, 'skills/repo-check/scripts/lib/value.js', "module.exports = 'changed source runtime';\n");
    assert.throws(() => publish(ctx), /source|drift|fingerprint/i);
  }, runtimeFixture);

  test('a stale descriptor cannot inject or escape, and a symlinked Skill script is rejected', () => {
    using(runtimeFixture([
      { source: 'scripts/overlay-only.js', destination: 'SKILL.md', required: true },
      { source: '../outside.js', destination: 'scripts/outside.js', required: true },
    ]), (stale) => {
      publish(stale);
      const skill = path.join(stale.projectRoot, '.agents', 'skills', 'repo-check');
      assert.match(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8'), /Run the packaged check/);
      assert.strictEqual(exists(skill, 'scripts', 'outside.js'), false);
    });

    using(runtimeFixture(), (linked) => {
      const outside = tmp('dhpk-project-runtime-outside-');
      linked.extra.push(outside);
      const runner = path.join(linked.sourceRoot, 'skills', 'repo-check', 'scripts', 'check.js');
      put(outside, 'check.js', 'outside\n');
      fs.rmSync(runner);
      fs.symlinkSync(path.join(outside, 'check.js'), runner);
      assert.throws(() => publish(linked), /symlink|unsafe/i);
      assert.strictEqual(exists(linked.projectRoot, '.agents', '.dhpk-installed.json'), false);
    });
  });

  scenario('relocatable project projection migrates an approved stable-ID rename by identity', (ctx) => {
    const oldInventory = renamedInventory('repo-check-old');
    const newInventory = renamedInventory('repo-check-new');
    delete oldInventory.renamed_skill_names;
    put(ctx.sourceRoot, 'skills/repo-check-old/SKILL.md', NEW_SKILL('repo-check-old', 'Old'));
    publish(ctx, oldInventory);
    put(ctx.sourceRoot, 'skills/repo-check-new/SKILL.md', NEW_SKILL('repo-check-new', 'New'));
    publish(ctx, newInventory);

    const outputRoot = path.join(ctx.projectRoot, '.agents', 'skills');
    const receipt = ctx.readReceipt();
    assert.deepStrictEqual(receipt.entries.map((entry) => ({ stableId: entry.stableId, name: entry.name })), [{ stableId: 'check', name: 'repo-check-new' }]);
    assert.strictEqual(exists(outputRoot, 'repo-check-old', 'SKILL.md'), false);
    assert.strictEqual(exists(outputRoot, 'repo-check-new', 'SKILL.md'), true);
    const checked = validateRelocatableAgentsSkillsProjection({ sourceRoot: ctx.sourceRoot, projectRoot: ctx.projectRoot, inventory: newInventory, requestedHosts: ['claude'] });
    assert.strictEqual(checked.ok, true, checked.errors.join('; '));
  });
}

{
  // Standalone (non-project) projection: runner closure and rename migration.
  const simpleInventory = (id, name) => ({
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{ id, name, path: `skills/${name}`, lifecycle: 'promoted', surfaces: ['agent-plugin'] }],
    surface_membership: { 'agent-plugin': [id] },
  });

  function renamePair() {
    const oldInventory = simpleInventory('rename-check', 'repo-check-old');
    const newInventory = {
      ...oldInventory,
      skills: [{ ...oldInventory.skills[0], name: 'repo-check-new', path: 'skills/repo-check-new' }],
      renamed_skill_names: [renameEntry('rename-check')],
    };
    return { oldInventory, newInventory };
  }

  // Runs body with the fixture root, the standalone output directory, and the receipt reader.
  const standalone = (name, body) => scenario(name, ({ sourceRoot: root }) => {
    const outDir = path.join(root, '.agents', 'skills');
    return body({ root, outDir, receipt: () => readJson(path.join(outDir, '.dhpk-projection.json')) });
  });

  standalone('project skill projection ships its physical runner closure without an ambient source checkout', ({ root, outDir }) => {
    const inventory = simpleInventory('check', 'repo-check');
    put(root, 'manifests/distribution-inventory.json', JSON.stringify(inventory));
    put(root, 'skills/repo-check/SKILL.md', CHECK_SKILL);
    put(root, 'skills/repo-check/scripts/check.js', "process.stdout.write(require('./lib/value'));\n");
    put(root, 'skills/repo-check/scripts/lib/value.js', "module.exports = 'independent package check passed';\n");
    // A stale retired descriptor naming a repository overlay must be inert.
    put(root, 'skills/repo-check/skill-package.json', JSON.stringify({
      schema: 'dhpk.skill-package.v1', id: 'check', version: '1.0.0', entry: 'SKILL.md',
      resources: [{ path: 'SKILL.md', kind: 'entry', required: true }],
      runtimeAssets: [{ source: 'scripts/overlay-only.js', destination: 'scripts/overlay-only.js', required: true }],
    }));
    put(root, 'scripts/overlay-only.js', "module.exports = 'overlay';\n");
    materializeAgentsSkillsProjection({ root, inventory, outDir });
    const validation = validateAgentsSkillsProjection({ root, inventory, outDir });
    assert.strictEqual(validation.ok, true, JSON.stringify(validation.errors));
    assert.strictEqual(exists(outDir, 'repo-check', 'scripts', 'overlay-only.js'), false, 'a repository overlay must never be injected into the projection');
    // Removing only the disposable fixture's source proves the runner cannot
    // fall back to a parent checkout or unprojected source library.
    fs.rmSync(path.join(root, 'scripts'), { recursive: true });
    fs.rmSync(path.join(root, 'skills'), { recursive: true });
    const execution = runNode(path.join(outDir, 'repo-check/scripts/check.js'));
    assert.strictEqual(execution.status, 0, execution.stderr);
    assert.strictEqual(execution.stdout, 'independent package check passed');
  });

  standalone('legacy projection migrates an approved stable-ID public-name rename without duplicate ownership', ({ root, outDir, receipt }) => {
    const { oldInventory, newInventory } = renamePair();
    put(root, 'skills/repo-check-old/SKILL.md', NEW_SKILL('repo-check-old', 'Old'));
    materializeAgentsSkillsProjection({ root, inventory: oldInventory, outDir });
    put(root, 'skills/repo-check-new/SKILL.md', NEW_SKILL('repo-check-new', 'New'));

    // Unmanaged content inside the tree blocks the whole-tree replace (REQ-9) and leaves it unchanged.
    put(outDir, 'repo-check-old/foreign.txt', 'foreign skill content.\n');
    const receiptBefore = fs.readFileSync(path.join(outDir, '.dhpk-projection.json'), 'utf8');
    assert.throws(() => materializeAgentsSkillsProjection({ root, inventory: newInventory, outDir }), /OWNERSHIP_REFUSED/);
    assert.strictEqual(fs.readFileSync(path.join(outDir, '.dhpk-projection.json'), 'utf8'), receiptBefore);
    assert.strictEqual(exists(outDir, 'repo-check-old', 'SKILL.md'), true);
    fs.rmSync(path.join(outDir, 'repo-check-old', 'foreign.txt'));

    materializeAgentsSkillsProjection({ root, inventory: newInventory, outDir });

    assert.deepStrictEqual(receipt().entries.map((entry) => ({ id: entry.id, name: entry.name })), [{ id: 'rename-check', name: 'repo-check-new' }]);
    for (const [relative, expected] of [['repo-check-old/SKILL.md', false], ['repo-check-old.md', false], ['repo-check-old', false], ['repo-check-new/SKILL.md', true], ['repo-check-new.md', true]]) {
      assert.strictEqual(exists(outDir, relative), expected, relative);
    }
    const validation = validateAgentsSkillsProjection({ root, inventory: newInventory, outDir });
    assert.strictEqual(validation.ok, true, validation.errors.join('; '));
  });

  standalone('legacy rename migration preserves edited receipt-owned content as a conflict', ({ root, outDir }) => {
    const { oldInventory, newInventory } = renamePair();
    put(root, 'skills/repo-check-old/SKILL.md', NEW_SKILL('repo-check-old', 'Old'));
    materializeAgentsSkillsProjection({ root, inventory: oldInventory, outDir });
    fs.appendFileSync(path.join(outDir, 'repo-check-old', 'SKILL.md'), '\nuser edit.\n');
    put(root, 'skills/repo-check-new/SKILL.md', NEW_SKILL('repo-check-new', 'New'));
    assert.throws(
      () => materializeAgentsSkillsProjection({ root, inventory: newInventory, outDir }),
      /receipt-owned renamed skill file.*(modified|foreign)|modified|foreign/i,
    );
    assert.match(fs.readFileSync(path.join(outDir, 'repo-check-old', 'SKILL.md'), 'utf8'), /user edit/);
    assert.strictEqual(exists(outDir, 'repo-check-new', 'SKILL.md'), false);
  });
}

{
  // ADR-0039: the enabled official Claude plugin provides a Skill Identity, so the
  // project must not publish the duplicate .claude/skills binding. The provision
  // object is injected; no test depends on the real machine's Claude plugin state.
  const CATALOG_DIGEST = 'c'.repeat(64);
  const NAMES = { sample: 'dhpk-sample', other: 'dhpk-other', fresh: 'dhpk-fresh' };
  const pluginInventory = (ids = ['other', 'sample']) => buildInventory(ids.map((id) => ({ id, name: NAMES[id] })));
  const PROVISION_SCHEMA = 'dhpk.claude-plugin-provision.v1';

  const enabledProvision = (identities = [{ stableId: 'sample', name: 'dhpk-sample' }]) => ({
    schema: PROVISION_SCHEMA,
    status: 'ENABLED',
    source: 'claude-plugin-list',
    pluginId: 'dhpk@dhpk',
    pluginVersion: '1.0.0',
    catalogDigest: CATALOG_DIGEST,
    providedIdentities: identities,
  });
  const statusProvision = (status, extra = {}) => ({ schema: PROVISION_SCHEMA, status, pluginId: 'dhpk@dhpk', ...extra });
  const UNKNOWN = statusProvision('UNKNOWN', { reason: 'CLAUDE_CLI_FAILED' });
  const widenedInventory = () => pluginInventory(['fresh', 'other', 'sample']);

  function setup(ids = ['other', 'sample']) {
    const ctx = roots();
    for (const id of ['sample', 'other', 'fresh']) put(ctx.sourceRoot, `skills/${NAMES[id]}/SKILL.md`, doc(`# ${NAMES[id]}\n`, { name: NAMES[id] }));
    // The project roots exist before the transaction; ensuring them is not part of it.
    fs.mkdirSync(ctx.p('.agents'), { recursive: true });
    ctx.inventory = pluginInventory(ids);
    return ctx;
  }

  // Publishes with an injected Claude plugin provision; `context.inventory` may be swapped via spread.
  function run1(context, provision, extra = {}) {
    return materializeRelocatableAgentsSkillsProjection({
      sourceRoot: context.sourceRoot,
      projectRoot: context.projectRoot,
      inventory: context.inventory,
      ...(provision === undefined ? {} : { claudePluginProvision: provision }),
      ...extra,
    });
  }

  const plugin = (name, body, ids) => scenario(name, body, () => setup(ids));
  const pair = (name, body) => test(name, () => using(setup(), (first) => using(setup(), (second) => body(first, second))));
  const lstat = (context, relative) => { try { return fs.lstatSync(path.join(context.projectRoot, relative)); } catch (_) { return null; } };
  const readLink = (context, relative) => fs.readlinkSync(path.join(context.projectRoot, relative));
  const receiptOf = (context) => context.readReceipt();
  const receiptText = (context) => fs.readFileSync(context.receiptPath, 'utf8');
  const entryOf = (context, stableId) => receiptOf(context).entries.find((entry) => entry.stableId === stableId);
  const noPluginTraces = (context) => {
    const text = receiptText(context);
    assert.ok(!text.includes('claudePluginProvided') && !text.includes('pluginProvision'));
  };
  const codeOf = (fn) => { const error = caught(fn); return error ? error.projectionCode || `UNCODED:${error.message}` : null; };
  const validatesOk = (context) => validateRelocatableAgentsSkillsProjection({ sourceRoot: context.sourceRoot, projectRoot: context.projectRoot, inventory: context.inventory }).ok;
  const foreignAt = (context, relative = CLAUDE_SAMPLE) => {
    const foreign = path.join(context.projectRoot, relative);
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, 'SKILL.md'), 'foreign\n');
    return foreign;
  };
  const expectBlocked = (context, run, code) => {
    const before = snapshotTree(context.projectRoot);
    assert.strictEqual(codeOf(run), code);
    assert.deepStrictEqual(snapshotTree(context.projectRoot), before);
  };

  function snapshotTree(root) {
    const result = {};
    const walk = (directory) => {
      for (const name of fs.readdirSync(directory).sort()) {
        const full = path.join(directory, name);
        const relative = path.relative(root, full).split(path.sep).join('/');
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) result[relative] = `link:${fs.readlinkSync(full)}`;
        else if (stat.isDirectory()) { result[relative] = 'dir'; walk(full); }
        else result[relative] = `file:${sha(fs.readFileSync(full))}`;
      }
    };
    walk(root);
    return result;
  }

  const CLAUDE_SAMPLE = '.claude/skills/dhpk-sample';
  const CLAUDE_OTHER = '.claude/skills/dhpk-other';

  plugin('testInstall_enabled_omitsClaudeBindingKeepsSelectionAndSibling', (ctx) => {
    const result = run1(ctx, enabledProvision());
    assert.strictEqual(lstat(ctx, CLAUDE_SAMPLE), null);
    assert.ok(lstat(ctx, CLAUDE_OTHER).isSymbolicLink());
    const receipt = receiptOf(ctx);
    assert.deepStrictEqual(receipt.bindingPaths.claude.map((entry) => entry.path), [CLAUDE_OTHER]);
    assert.ok(receipt.hostBindings.claude.selectedStableIds.includes('sample'), 'selection is preserved');
    assert.strictEqual(entryOf(ctx, 'sample').claudePluginProvided, true);
    assert.strictEqual(entryOf(ctx, 'other').claudePluginProvided, undefined);
    assert.deepStrictEqual(receipt.hostBindings.claude.pluginProvision, {
      schema: PROVISION_SCHEMA,
      status: 'ENABLED',
      pluginId: 'dhpk@dhpk',
      pluginVersion: '1.0.0',
      catalogDigest: CATALOG_DIGEST,
      pluginProvidedStableIds: ['sample'],
    });
    assert.ok(exists(ctx.projectRoot, receipt.claudeManagedRoot, 'dhpk-sample/SKILL.md'), 'Claude sibling is still produced');
    assert.ok(lstat(ctx, '.codex/skills/dhpk-sample').isSymbolicLink(), 'Codex binding is unaffected');
    assert.ok(lstat(ctx, '.cursor/skills/dhpk-sample').isSymbolicLink(), 'Cursor binding is unaffected');
    assert.strictEqual(result.claudeDiscovery.status, 'ENABLED');
    assert.strictEqual(result.claudeDiscovery.mode, 'observed');
    assert.strictEqual(validatesOk(ctx), true);
  });

  for (const status of ['DISABLED', 'ABSENT', 'NOT_APPLICABLE', 'INACTIVE', 'CLI_NOT_INSTALLED']) {
    plugin(`testInstall_${status.toLowerCase()}_publishesAll`, (ctx) => {
      const result = run1(ctx, statusProvision(status));
      assert.ok(lstat(ctx, CLAUDE_SAMPLE).isSymbolicLink());
      assert.ok(lstat(ctx, CLAUDE_OTHER).isSymbolicLink());
      noPluginTraces(ctx);
      assert.strictEqual(result.claudeDiscovery.status, status);
    });
  }

  plugin('testInstall_unknownFresh_blocksWithoutWrites', (ctx) => {
    const before = snapshotTree(ctx.projectRoot);
    const error = caught(() => run1(ctx, UNKNOWN));
    assert.ok(error, 'expected a block');
    assert.strictEqual(error.projectionCode, 'CLAUDE_PLUGIN_STATE_UNKNOWN');
    assert.deepStrictEqual(snapshotTree(ctx.projectRoot), before);
  });

  plugin('testUpdate_enabledAfterPublished_withdrawsOwnedUnchangedLink', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    assert.ok(lstat(ctx, CLAUDE_SAMPLE).isSymbolicLink());
    const result = run1(ctx, enabledProvision());
    assert.strictEqual(lstat(ctx, CLAUDE_SAMPLE), null);
    assert.ok(lstat(ctx, CLAUDE_OTHER).isSymbolicLink());
    assert.deepStrictEqual(result.claudeDiscovery.withdrawnPaths, [CLAUDE_SAMPLE]);
    assert.deepStrictEqual(result.claudeDiscovery.restoredPaths, []);
    assert.ok(exists(ctx.projectRoot, SAMPLE_SKILL));
  });

  plugin('testUpdate_enabledRetargetedLink_blocksModifiedManaged', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    const link = ctx.p(CLAUDE_SAMPLE);
    fs.rmSync(link);
    fs.symlinkSync('../../.agents/skills/dhpk-other', link, 'dir');
    expectBlocked(ctx, () => run1(ctx, enabledProvision()), 'MANAGED_CONTENT_CHANGED');
  });

  plugin('testUpdate_enabledReplacedByDirectory_blocksAndPreserves', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    const link = ctx.p(CLAUDE_SAMPLE);
    fs.rmSync(link);
    fs.mkdirSync(link);
    fs.writeFileSync(path.join(link, 'SKILL.md'), 'user content\n');
    expectBlocked(ctx, () => run1(ctx, enabledProvision()), 'MANAGED_CONTENT_CHANGED');
  });

  plugin('testUpdate_enabledMissingOwnedLink_succeeds', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    fs.rmSync(ctx.p(CLAUDE_SAMPLE));
    run1(ctx, enabledProvision());
    assert.strictEqual(lstat(ctx, CLAUDE_SAMPLE), null);
    assert.strictEqual(entryOf(ctx, 'sample').claudePluginProvided, true);
  });

  plugin('testUpdate_enabledForeignEntryAtPath_preservedAndReported', (ctx) => {
    run1(ctx, enabledProvision());
    const foreign = foreignAt(ctx);
    const result = run1(ctx, enabledProvision());
    assert.strictEqual(fs.readFileSync(path.join(foreign, 'SKILL.md'), 'utf8'), 'foreign\n');
    assert.deepStrictEqual(result.claudeDiscovery.conflicts, [{ path: CLAUDE_SAMPLE, reason: 'UNOWNED_ENTRY_PRESERVED' }]);
  });

  plugin('testUpdate_disabledAfterWithdraw_restoresBinding', (ctx) => {
    run1(ctx, enabledProvision());
    const result = run1(ctx, statusProvision('DISABLED'));
    assert.ok(lstat(ctx, CLAUDE_SAMPLE).isSymbolicLink());
    assert.strictEqual(readLink(ctx, CLAUDE_SAMPLE), CLAUDE_TARGET);
    assert.deepStrictEqual(result.claudeDiscovery.restoredPaths, [CLAUDE_SAMPLE]);
    noPluginTraces(ctx);
  });

  plugin('testUpdate_disabledForeignEntryAtRestorePath_blocksCollision', (ctx) => {
    run1(ctx, enabledProvision());
    foreignAt(ctx);
    expectBlocked(ctx, () => run1(ctx, statusProvision('DISABLED')), 'GENERATED_PATH_COLLISION');
  });

  plugin('testRepeat_enabledTwice_receiptByteIdentical', (ctx) => {
    run1(ctx, enabledProvision());
    const first = receiptOf(ctx);
    run1(ctx, enabledProvision());
    const second = receiptOf(ctx);
    const strip = (receipt) => { const copy = { ...receipt }; delete copy.rollback; delete copy.receiptFingerprint; return copy; };
    assert.deepStrictEqual(strip(second), strip(first));
    assert.deepStrictEqual(second.hostBindings.claude.pluginProvision, first.hostBindings.claude.pluginProvision);
  });

  pair('testRepeat_noPlugin_receiptUnchangedFromLegacyShape', (legacy, probed) => {
    run1(legacy, undefined);
    run1(probed, statusProvision('ABSENT'));
    assert.deepStrictEqual(receiptOf(probed), receiptOf(legacy));
  });

  plugin('testUnknown_unchangedBindingSet_carriesForward', (ctx) => {
    run1(ctx, enabledProvision());
    const result = run1(ctx, UNKNOWN);
    assert.strictEqual(lstat(ctx, CLAUDE_SAMPLE), null, 'carry-forward must not restore');
    assert.ok(lstat(ctx, CLAUDE_OTHER).isSymbolicLink(), 'carry-forward must not delete');
    assert.strictEqual(entryOf(ctx, 'sample').claudePluginProvided, true);
    assert.strictEqual(result.claudeDiscovery.mode, 'carry-forward');
  });

  plugin('testUnknown_newClaudeId_blocks', (ctx) => {
    run1(ctx, enabledProvision());
    const widened = { ...ctx, inventory: widenedInventory() };
    const before = snapshotTree(ctx.projectRoot);
    const error = caught(() => run1(widened, UNKNOWN, { update: true }));
    assert.ok(error, 'expected a block');
    assert.strictEqual(error.projectionCode, 'CLAUDE_PLUGIN_STATE_UNKNOWN');
    assert.deepStrictEqual(error.projectionDetails.paths, ['.claude/skills/dhpk-fresh']);
    assert.deepStrictEqual(snapshotTree(ctx.projectRoot), before);
  });

  plugin('testOmittedProvision_carriesWithdrawalAndNeverBlocks', (ctx) => {
    run1(ctx, enabledProvision());
    run1({ ...ctx, inventory: widenedInventory() }, undefined, { update: true });
    assert.strictEqual(lstat(ctx, CLAUDE_SAMPLE), null);
    assert.ok(lstat(ctx, '.claude/skills/dhpk-fresh').isSymbolicLink());
  });

  pair('testCodexCursorBindings_identicalAcrossStates', (enabled, absent) => {
    run1(enabled, enabledProvision());
    run1(absent, statusProvision('ABSENT'));
    const left = receiptOf(enabled);
    const right = receiptOf(absent);
    assert.deepStrictEqual(left.bindingPaths.codex, right.bindingPaths.codex);
    assert.deepStrictEqual(left.bindingPaths.cursor, right.bindingPaths.cursor);
    assert.deepStrictEqual(left.hostBindings.codex, right.hostBindings.codex);
    assert.deepStrictEqual(left.hostBindings.cursor, right.hostBindings.cursor);
  });

  pair('testPortableTree_identicalAcrossStates', (enabled, absent) => {
    run1(enabled, enabledProvision());
    run1(absent, statusProvision('ABSENT'));
    const tree = (context) => Object.fromEntries(Object.entries(snapshotTree(context.projectRoot)).filter(([name]) => name.startsWith('.agents/') && name !== '.agents/.dhpk-installed.json' && !name.startsWith('.agents/.dhpk-projection-backup')));
    assert.deepStrictEqual(tree(enabled), tree(absent));
    assert.strictEqual(receiptOf(enabled).artifactFingerprint, receiptOf(absent).artifactFingerprint);
    assert.deepStrictEqual(receiptOf(enabled).generatedFingerprints, receiptOf(absent).generatedFingerprints);
    assert.deepStrictEqual(receiptOf(enabled).claudeGeneratedFingerprints, receiptOf(absent).claudeGeneratedFingerprints);
  });

  plugin('testUninstall_afterWithdraw_removesOnlyOwned', (ctx) => {
    run1(ctx, enabledProvision());
    const foreign = foreignAt(ctx);
    const result = publisher.uninstallAgentsSkillsProjection({ projectRoot: ctx.projectRoot, inventory: ctx.inventory });
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(lstat(ctx, CLAUDE_OTHER), null);
    assert.strictEqual(fs.readFileSync(path.join(foreign, 'SKILL.md'), 'utf8'), 'foreign\n');
  });

  plugin('testRollback_toPreWithdrawSnapshot_restoresLinkExactly', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    const target = readLink(ctx, CLAUDE_SAMPLE);
    run1(ctx, enabledProvision());
    assert.strictEqual(lstat(ctx, CLAUDE_SAMPLE), null);
    const result = publisher.rollbackAgentsSkillsProjection({ projectRoot: ctx.projectRoot, inventory: ctx.inventory });
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(readLink(ctx, CLAUDE_SAMPLE), target);
    assert.ok(!receiptText(ctx).includes('claudePluginProvided'));
  });

  plugin('testOldV3Receipt_withoutFlags_readsAsNoWithdrawals', (ctx) => {
    run1(ctx, undefined);
    assert.strictEqual(validatesOk(ctx), true);
    run1(ctx, undefined);
    assert.ok(lstat(ctx, CLAUDE_SAMPLE).isSymbolicLink());
    assert.ok(lstat(ctx, CLAUDE_OTHER).isSymbolicLink());
  });

  plugin('testReport_deselectedWithPluginDisabled_withdrawnPathsCountsOnlyPluginWithdrawals', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    const result = run1(ctx, statusProvision('DISABLED'), { hostSelections: { claude: ['sample'] } });
    assert.strictEqual(lstat(ctx, CLAUDE_OTHER), null, 'the deselected binding is removed');
    assert.deepStrictEqual(result.claudeDiscovery.withdrawnPaths, []);
  });

  plugin('testReport_deselectedWithPluginEnabled_withdrawnPathsListsOnlyThePluginIdentity', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    const result = run1(ctx, enabledProvision(), { hostSelections: { claude: ['other', 'sample'] } });
    assert.deepStrictEqual(result.claudeDiscovery.withdrawnPaths, [CLAUDE_SAMPLE]);
    const narrowed = run1(ctx, enabledProvision(), { hostSelections: { claude: ['sample'] } });
    assert.deepStrictEqual(narrowed.claudeDiscovery.withdrawnPaths, [], 'a deselected identity is not a plugin withdrawal');
    assert.strictEqual(lstat(ctx, CLAUDE_OTHER), null);
  });

  // Runs `swap` once, after the first publish step, via the injected afterStep hook.
  const afterFirstStep = (swap) => {
    let swapped = false;
    return { swapped: () => swapped, hook: { after: () => { if (!swapped) swapped = swap(); } } };
  };

  // The link is replaced after validation but before the publish step renames it.
  plugin('testPublish_withdrawnLinkReplacedAfterValidation_blocksAndPreservesDirectory', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    const link = ctx.p(CLAUDE_SAMPLE);
    const step = afterFirstStep(() => {
      fs.rmSync(link);
      fs.mkdirSync(link);
      fs.writeFileSync(path.join(link, 'SKILL.md'), 'user content\n');
      return true;
    });
    assert.strictEqual(codeOf(() => run1(ctx, enabledProvision(), { afterStep: step.hook })), 'MANAGED_CONTENT_CHANGED');
    assert.ok(step.swapped(), 'the replacement ran');
    assert.strictEqual(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8'), 'user content\n');
    assert.ok(lstat(ctx, CLAUDE_OTHER).isSymbolicLink());
  });

  plugin('testPublish_deselectedLinkRetargetedAfterValidation_blocksAndKeepsEntry', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    const link = ctx.p(CLAUDE_OTHER);
    const step = afterFirstStep(() => {
      fs.rmSync(link);
      fs.symlinkSync('../../elsewhere', link, 'dir');
      return true;
    });
    assert.strictEqual(codeOf(() => run1(ctx, statusProvision('ABSENT'), { hostSelections: { claude: ['sample'] }, afterStep: step.hook })), 'MANAGED_CONTENT_CHANGED');
    assert.strictEqual(fs.readlinkSync(link), '../../elsewhere');
  });

  // The moved backup is swapped right after the rename; the run must notice and
  // put the entry back instead of publishing a state built on a replaced link.
  plugin('testPublish_withdrawnBackupReplacedAfterRename_blocksAndLeavesEntryInPlace', (ctx) => {
    run1(ctx, statusProvision('ABSENT'));
    const agents = ctx.p('.agents');
    let swappedOnce = false;
    const hook = { after: () => {
      if (swappedOnce) return;
      for (const name of fs.readdirSync(agents)) {
        if (!name.startsWith('.dhpk-projection-backup-')) continue;
        const moved = path.join(agents, name, 'bindings', CLAUDE_SAMPLE);
        let stat = null;
        try { stat = fs.lstatSync(moved); } catch (_) { stat = null; }
        if (!stat || !stat.isSymbolicLink()) continue;
        fs.rmSync(moved);
        fs.mkdirSync(moved);
        fs.writeFileSync(path.join(moved, 'SKILL.md'), 'replaced after rename\n');
        swappedOnce = true;
      }
    } };
    assert.strictEqual(codeOf(() => run1(ctx, enabledProvision(), { afterStep: hook })), 'MANAGED_CONTENT_CHANGED');
    assert.ok(swappedOnce, 'the backup was replaced after the rename');
    assert.ok(lstat(ctx, CLAUDE_SAMPLE), 'the entry is back in place');
    assert.deepStrictEqual(fs.readdirSync(agents).filter((name) => name.startsWith('.dhpk-projection-backup-')), []);
  });

  const resealReceipt = (context, mutate) => rewriteReceipt(context.receiptPath, mutate);
  const dropDescriptor = (receipt) => {
    delete receipt.hostBindings.claude.pluginProvision;
    receipt.bindings = clone(receipt.hostBindings);
  };

  plugin('testReceipt_flagWithoutDescriptor_invalidReceipt', (ctx) => {
    run1(ctx, enabledProvision());
    resealReceipt(ctx, dropDescriptor);
    assert.strictEqual(codeOf(() => run1(ctx, enabledProvision())), 'INVALID_RECEIPT');
    assert.strictEqual(validatesOk(ctx), false);
  });

  plugin('testReceipt_flagWithRestoredLinkSet_invalidReceipt', (ctx) => {
    run1(ctx, enabledProvision());
    resealReceipt(ctx, (receipt) => {
      delete receipt.entries.find((entry) => entry.stableId === 'sample').claudePluginProvided;
      dropDescriptor(receipt);
    });
    // Flags removed but the binding set still omits the sample link: bindings no longer match.
    assert.strictEqual(codeOf(() => run1(ctx, enabledProvision())), 'INVALID_RECEIPT');
  });
}

function contentFindings(projectRoot) {
  return publisher.inspectProjectProjectionBoundaries({ projectRoot })
    .filter((item) => item.code === 'MANAGED_CONTENT_MISSING' || item.code === 'MANAGED_CONTENT_CHANGED');
}

scenario('boundary inspection reports missing, changed, and symlinked receipt-owned files', (ctx) => {
  ctx.sample();
  ctx.mat();
  const receipt = ctx.readReceipt();
  const relative = receipt.managedPaths.find((item) => item.endsWith('/SKILL.md'));
  assert.ok(relative, JSON.stringify(receipt.managedPaths));
  const display = `.agents/skills/${relative}`;
  const file = ctx.p(display);
  const skillDir = path.dirname(file);
  const backup = path.join(ctx.projectRoot, '.skill-backup');
  fs.cpSync(skillDir, backup, { recursive: true });
  const restore = () => {
    fs.rmSync(skillDir, { recursive: true, force: true });
    fs.cpSync(backup, skillDir, { recursive: true });
  };
  assert.deepStrictEqual(contentFindings(ctx.projectRoot), []);

  fs.rmSync(skillDir, { recursive: true });
  const missing = contentFindings(ctx.projectRoot).find((item) => item.code === 'MANAGED_CONTENT_MISSING');
  assert.ok(missing, 'a removed receipt-owned skill must be MANAGED_CONTENT_MISSING');
  for (const owned of receipt.managedPaths.filter((item) => item === relative || item.startsWith(`${relative.split('/')[0]}/`))) {
    assert.ok(missing.paths.includes(`.agents/skills/${owned}`), JSON.stringify(missing.paths));
  }
  const blocker = inspectSharedProjectionBlockers(ctx.projectRoot).find((item) => item.reasonCode === 'MANAGED_CONTENT_MISSING');
  assert.ok(blocker, 'shared projection blockers must carry MANAGED_CONTENT_MISSING');
  assert.ok(blocker.affectedPaths.includes(display), JSON.stringify(blocker.affectedPaths));
  assert.ok(Array.isArray(blocker.remediation) && blocker.remediation.length > 0 && blocker.remediation[0].summary);

  restore();
  assert.deepStrictEqual(contentFindings(ctx.projectRoot), []);
  fs.appendFileSync(file, '\n# local edit\n');
  const changed = contentFindings(ctx.projectRoot).find((item) => item.code === 'MANAGED_CONTENT_CHANGED');
  assert.ok(changed, 'a modified receipt-owned file must be MANAGED_CONTENT_CHANGED');
  assert.ok(changed.paths.includes(display), JSON.stringify(changed.paths));
  const changedBlocker = inspectSharedProjectionBlockers(ctx.projectRoot).find((item) => item.reasonCode === 'MANAGED_CONTENT_CHANGED');
  assert.ok(changedBlocker && changedBlocker.remediation.length > 0);

  restore();
  const outside = path.join(os.tmpdir(), `dhpk-2057-secret-${process.pid}`);
  ctx.extra.push(outside);
  fs.writeFileSync(outside, 'SECRET_TARGET_CONTENT\n');
  fs.rmSync(file);
  fs.symlinkSync(outside, file);
  const linked = publisher.inspectProjectProjectionBoundaries({ projectRoot: ctx.projectRoot });
  const linkedFinding = linked.find((item) => item.code === 'MANAGED_CONTENT_MISSING');
  assert.ok(linkedFinding, JSON.stringify(linked));
  assert.ok(linkedFinding.paths.includes(display), JSON.stringify(linkedFinding.paths));
  assert.ok(!JSON.stringify(linked).includes('SECRET_TARGET_CONTENT'), 'inspection must not follow a receipt-owned symlink');
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'SECRET_TARGET_CONTENT\n');
  assert.ok(fs.lstatSync(file).isSymbolicLink());

  restore();
  const canary = path.join(ctx.projectRoot, '.agents', 'outside-canary.txt');
  fs.writeFileSync(canary, 'CANARY_OUTSIDE_CONTENT\n');
  const escaped = ctx.readReceipt();
  escaped.managedPaths.push('../outside-canary.txt');
  escaped.generatedFingerprints['../outside-canary.txt'] = sha('CANARY_OUTSIDE_CONTENT\n');
  putReceipt(ctx.receiptPath, escaped);
  const traversed = publisher.inspectProjectProjectionBoundaries({ projectRoot: ctx.projectRoot });
  assert.ok(traversed.some((item) => item.code === 'MANAGED_CONTENT_MISSING' && item.paths.includes('.agents/skills/../outside-canary.txt')));
  assert.ok(!JSON.stringify(traversed).includes('CANARY_OUTSIDE_CONTENT'), 'a traversal path must not be read');
  assert.strictEqual(fs.readFileSync(canary, 'utf8'), 'CANARY_OUTSIDE_CONTENT\n');

  restore();
  fs.rmSync(file);
  const missingAgain = contentFindings(ctx.projectRoot).find((item) => item.code === 'MANAGED_CONTENT_MISSING');
  assert.ok(missingAgain, 'an absent receipt-owned file must stay MANAGED_CONTENT_MISSING');

  restore();
  fs.chmodSync(file, 0);
  try {
    const denied = contentFindings(ctx.projectRoot).find((item) => item.code === 'MANAGED_CONTENT_MISSING');
    assert.ok(denied, 'an unreadable receipt-owned file must stay MANAGED_CONTENT_MISSING');
    assert.ok(denied.paths.includes(display), JSON.stringify(denied.paths));
  } finally {
    fs.chmodSync(file, 0o644);
  }
});

scenario('boundary inspection refuses a managed file over the shared byte budget without reading it', (ctx) => {
  ctx.sample();
  ctx.mat();
  const receipt = ctx.readReceipt();
  const relative = receipt.managedPaths.find((item) => item.endsWith('/SKILL.md'));
  assert.ok(relative, JSON.stringify(receipt.managedPaths));
  const display = `.agents/skills/${relative}`;
  const file = ctx.p(display);
  const oversize = DEFAULT_TRAVERSAL_LIMITS.maxBytes + 1;
  const fd = fs.openSync(file, 'w');
  try {
    fs.ftruncateSync(fd, oversize);
  } finally {
    fs.closeSync(fd);
  }
  assert.strictEqual(fs.lstatSync(file).size, oversize);

  const opened = new Set();
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  const originalReadSync = fs.readSync;
  const originalReadFile = fs.readFileSync;
  let contentReads = 0;
  fs.openSync = (target, ...args) => {
    const handle = originalOpen(target, ...args);
    if (target === file) opened.add(handle);
    return handle;
  };
  fs.closeSync = (handle, ...args) => {
    opened.delete(handle);
    return originalClose(handle, ...args);
  };
  fs.readSync = (handle, ...args) => {
    if (opened.has(handle)) contentReads += 1;
    return originalReadSync(handle, ...args);
  };
  fs.readFileSync = (target, ...args) => {
    if (target === file || opened.has(target)) contentReads += 1;
    return originalReadFile(target, ...args);
  };
  let findings;
  try {
    findings = publisher.inspectProjectProjectionBoundaries({ projectRoot: ctx.projectRoot });
  } finally {
    fs.openSync = originalOpen;
    fs.closeSync = originalClose;
    fs.readSync = originalReadSync;
    fs.readFileSync = originalReadFile;
  }
  const finding = findings.find((item) => item.code === 'MANAGED_CONTENT_MISSING');
  assert.ok(finding, JSON.stringify(findings));
  assert.ok(finding.paths.includes(display), JSON.stringify(finding.paths));
  assert.match(finding.message, new RegExp(`maximum fingerprint byte budget \\(${DEFAULT_TRAVERSAL_LIMITS.maxBytes} bytes\\) exceeded`));
  assert.strictEqual(contentReads, 0, 'an oversize managed file must not be read into memory');
});

scenario('boundary inspection ignores managed files when the receipt is absent, unreadable, or superseded', (ctx) => {
  assert.deepStrictEqual(contentFindings(ctx.projectRoot), []);
  write(ctx.receiptPath, '{');
  const unreadable = publisher.inspectProjectProjectionBoundaries({ projectRoot: ctx.projectRoot });
  assert.ok(unreadable.some((item) => item.kind === 'receipt-unreadable'));
  assert.deepStrictEqual(unreadable.filter((item) => item.code === 'MANAGED_CONTENT_MISSING'), []);

  fs.rmSync(ctx.receiptPath);
  ctx.sample();
  ctx.mat();
  const file = ctx.p(SAMPLE_SKILL);
  fs.rmSync(file);
  rewriteReceipt(ctx.receiptPath, (receipt) => { receipt.generatorVersion = '2.0.0'; });
  const superseded = publisher.inspectProjectProjectionBoundaries({ projectRoot: ctx.projectRoot });
  assert.ok(superseded.some((item) => item.kind === 'receipt-generator-superseded'));
  assert.deepStrictEqual(superseded.filter((item) => item.code === 'MANAGED_CONTENT_MISSING' || item.code === 'MANAGED_CONTENT_CHANGED'), []);
});

function directoryProvision() {
  return {
    ...TEST_PLUGIN_PROVISION,
    status: 'ENABLED',
    providedIdentities: [{ stableId: 'flow-guide', name: 'flow-guide' }],
  };
}

function publisherAlias(label) {
  const fixture = pluginFixture(label);
  generate(fixture, ['--claude-plugin-state', 'inactive']);
  const skills = path.join(fixture.project, '.claude', 'skills');
  fs.rmSync(skills, { recursive: true, force: true });
  fs.symlinkSync('../.agents/skills', skills);
  writeSkill(path.join(fixture.project, '.agents', 'skills'), 'local-skill');
  return fixture;
}

test('directory symlink conversion preview classifies skills and apply swaps in two renames', () => {
  const fixture = publisherAlias('publisher-directory');
  const projectRoot = fixture.project;
  assert.strictEqual(classifyClaudeSkillsLink(projectRoot).kind, 'alias');
  const preview = publisher.previewClaudeSkillsDirectoryConversion({
    projectRoot, pluginProvision: directoryProvision(),
  });
  assert.strictEqual(preview.ok, true, JSON.stringify(preview));
  assert.strictEqual(preview.mode, 'directory-symlink');
  assert.strictEqual(preview.state, 'PREVIEW');
  assert.strictEqual(preview.tracked, false);
  assert.strictEqual(preview.requiresOptIn, false);
  assert.ok(preview.excluded.some((entry) => entry.stableId === 'flow-guide' && entry.path === '.claude/skills/flow-guide'));
  assert.ok(preview.retained.some((entry) => entry.name === 'local-skill' && entry.reason === 'project-owned'));
  assert.ok(preview.retained.some((entry) => entry.reason === 'receipt-owned'));
  assert.strictEqual(preview.receipt, undefined);
  const applied = publisher.applyClaudeSkillsDirectoryConversion({
    projectRoot, pluginProvision: directoryProvision(),
  });
  assert.strictEqual(applied.state, 'UPDATED');
  assert.strictEqual(applied.receipt, undefined);
  const skills = path.join(projectRoot, '.claude', 'skills');
  assert.ok(fs.lstatSync(skills).isDirectory() && !fs.lstatSync(skills).isSymbolicLink());
  assert.strictEqual(fs.existsSync(path.join(skills, 'flow-guide')), false);
  assert.strictEqual(fs.readlinkSync(path.join(skills, 'local-skill')), '../../.agents/skills/local-skill');
  assert.strictEqual(classifyClaudeSkillsLink(projectRoot).kind, 'absent');
});

test('directory symlink conversion refuses invalid, untrusted, and unknown inputs before writing', () => {
  const missingRoot = tmp('dhpk-skills-link-');
  try {
    assert.strictEqual(classifyClaudeSkillsLink(path.join(missingRoot, 'missing')).kind, 'absent');
  } finally {
    rm(missingRoot);
  }
  const fixture = publisherAlias('publisher-directory-refuse');
  const projectRoot = fixture.project;
  const link = path.join(projectRoot, '.claude', 'skills');
  const original = fs.readlinkSync(link);
  fs.writeFileSync(path.join(projectRoot, '.agents', 'skills', 'flow-guide', 'notes.txt'), 'extra\n');
  const unknownFiles = publisher.previewClaudeSkillsDirectoryConversion({
    projectRoot, pluginProvision: directoryProvision(),
  });
  assert.strictEqual(unknownFiles.retained.find((entry) => entry.name === 'flow-guide').reason, 'unknown-files');
  fs.rmSync(path.join(projectRoot, '.agents', 'skills', 'flow-guide', 'notes.txt'));

  const skillDir = path.join(projectRoot, '.agents', 'skills', 'flow-guide');
  const skillsRoot = path.join(projectRoot, '.agents', 'skills');
  const preview = () => publisher.previewClaudeSkillsDirectoryConversion({
    projectRoot, pluginProvision: directoryProvision(),
  });
  const outsideTree = path.join(fixture.root, 'outside-skill-tree');
  fs.mkdirSync(outsideTree);
  for (let index = 0; index < 501; index += 1) {
    fs.writeFileSync(path.join(outsideTree, `secret-${index}.txt`), 'SECRET_SKILL_LEAF\n');
  }
  const linkedLeaf = path.join(skillDir, 'escape-link');
  fs.symlinkSync(outsideTree, linkedLeaf);
  const linked = preview();
  assert.strictEqual(linked.retained.find((entry) => entry.name === 'flow-guide').reason, 'unknown-files');
  assert.ok(!JSON.stringify(linked).includes('SECRET_SKILL_LEAF'), 'a skill-tree symlink must not be followed');
  fs.rmSync(linkedLeaf);

  const emptyNested = path.join(skillDir, 'empty-nested');
  fs.mkdirSync(emptyNested);
  assert.strictEqual(preview().ok, true);
  fs.rmSync(emptyNested, { recursive: true });

  const locked = path.join(skillDir, 'locked');
  fs.mkdirSync(locked);
  fs.chmodSync(locked, 0);
  try {
    assert.throws(
      preview,
      (error) => error.projectionCode === 'SKILLS_LINK_UNREADABLE'
        && error.message === 'skill directory cannot be read: locked',
    );
  } finally {
    fs.chmodSync(locked, 0o755);
    fs.rmSync(locked, { recursive: true, force: true });
  }

  const searchless = path.join(skillDir, 'searchless');
  fs.mkdirSync(path.join(searchless, 'nested'), { recursive: true });
  fs.chmodSync(searchless, 0o444);
  try {
    assert.throws(
      preview,
      (error) => error.projectionCode === 'SKILLS_LINK_UNREADABLE'
        && error.message === 'skill directory cannot be read: searchless/nested',
    );
  } finally {
    fs.chmodSync(searchless, 0o755);
    fs.rmSync(searchless, { recursive: true, force: true });
  }

  let deepest = skillDir;
  for (let depth = 1; depth <= 9; depth += 1) {
    deepest = path.join(deepest, `d${depth}`);
    fs.mkdirSync(deepest);
  }
  assert.throws(
    preview,
    (error) => !error.projectionCode
      && error.message === `maximum directory depth (8) exceeded: ${deepest}`,
  );
  fs.rmSync(path.join(skillDir, 'd1'), { recursive: true, force: true });

  const existing = fs.readdirSync(skillDir).length;
  for (let index = existing; index < 501; index += 1) {
    fs.writeFileSync(path.join(skillDir, `extra-${String(index).padStart(3, '0')}.txt`), 'x');
  }
  assert.strictEqual(fs.readdirSync(skillDir).length, 501);
  assert.throws(
    preview,
    (error) => !error.projectionCode
      && String(error.message).startsWith('maximum fingerprint entry count (500) exceeded:'),
  );
  for (const name of fs.readdirSync(skillDir)) {
    if (name.startsWith('extra-')) fs.rmSync(path.join(skillDir, name));
  }

  fs.chmodSync(skillsRoot, 0o111);
  try {
    assert.throws(
      preview,
      (error) => error.projectionCode === 'SKILLS_LINK_UNREADABLE'
        && error.message === '.agents/skills cannot be read',
    );
  } finally {
    fs.chmodSync(skillsRoot, 0o755);
  }
  assert.strictEqual(preview().ok, true);

  assert.throws(
    () => publisher.previewClaudeSkillsDirectoryConversion({ projectRoot, pluginProvision: TEST_PLUGIN_PROVISION }),
    (error) => error.projectionCode === 'CLAUDE_PLUGIN_STATE_UNKNOWN',
  );
  assert.strictEqual(fs.readlinkSync(link), original);

  const hiddenGit = { ...process.env, PATH: path.join(fixture.root, 'bin') };
  assert.strictEqual(gitTrackingOfSkillsLink(projectRoot, hiddenGit).state, 'unknown');
  assert.throws(
    () => publisher.applyClaudeSkillsDirectoryConversion({
      projectRoot, pluginProvision: directoryProvision(), env: hiddenGit,
    }),
    (error) => error.projectionCode === 'GIT_TRACKING_UNKNOWN',
  );
  assert.strictEqual(fs.readlinkSync(link), original);

  assert.strictEqual(spawnGit(projectRoot, ['init']), 0);
  assert.strictEqual(spawnGit(projectRoot, ['add', '--', '.claude/skills']), 0);
  assert.throws(
    () => publisher.applyClaudeSkillsDirectoryConversion({ projectRoot, pluginProvision: directoryProvision() }),
    (error) => error.projectionCode === 'TRACKED_SYMLINK_REQUIRES_OPT_IN',
  );
  assert.strictEqual(fs.readlinkSync(link), original);

  fs.rmSync(link);
  fs.symlinkSync('../.agents/missing-skills', link);
  assert.throws(
    () => publisher.previewClaudeSkillsDirectoryConversion({ projectRoot, pluginProvision: directoryProvision() }),
    (error) => error.projectionCode === 'INVALID_SKILLS_LINK',
  );
  fs.rmSync(link);
  const outside = path.join(fixture.root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, link);
  assert.throws(
    () => publisher.applyClaudeSkillsDirectoryConversion({ projectRoot, pluginProvision: directoryProvision() }),
    (error) => error.projectionCode === 'PATH_ESCAPE',
  );
  fs.rmSync(link);
  fs.symlinkSync('../.agents/skills', link);
  const claudeDir = path.join(projectRoot, '.claude');
  fs.chmodSync(claudeDir, 0);
  try {
    assert.throws(
      () => publisher.previewClaudeSkillsDirectoryConversion({ projectRoot, pluginProvision: directoryProvision() }),
      (error) => error.projectionCode === 'SKILLS_LINK_UNREADABLE',
    );
  } finally {
    fs.chmodSync(claudeDir, 0o755);
  }
  assert.strictEqual(fs.readlinkSync(link), original);
  fs.writeFileSync(path.join(projectRoot, '.agents', '.dhpk-installed.json'), '{');
  assert.throws(
    () => publisher.previewClaudeSkillsDirectoryConversion({ projectRoot, pluginProvision: directoryProvision() }),
    (error) => error.projectionCode === 'INVALID_RECEIPT',
  );
});

test('directory alias conversion still lexically checks skipped Claude bindings', () => {
  const fixture = publisherAlias('publisher-directory-lexical-bindings');
  const projectRoot = fixture.project;
  const receiptPath = path.join(projectRoot, '.agents/.dhpk-installed.json');
  const original = fs.readFileSync(receiptPath, 'utf8');
  const claudeBinding = (JSON.parse(original).bindingPaths.claude || [])[0];
  assert.ok(claudeBinding, JSON.stringify(JSON.parse(original).bindingPaths));
  for (const [field, value] of [['path', '../outside-skill'], ['target', '/tmp/escape']]) {
    const receipt = JSON.parse(original);
    receipt.bindingPaths.claude[0][field] = value;
    putReceipt(receiptPath, sealed(receipt));
    const error = caught(() => publisher.previewClaudeSkillsDirectoryConversion({
      projectRoot, pluginProvision: directoryProvision(),
    }));
    assert.ok(error, `an out-of-scope binding ${field} must still be rejected`);
    assert.strictEqual(error.projectionCode, 'UNSAFE_PATH');
  }
});

function spawnGit(projectRoot, args) {
  return childProcess.spawnSync('git', args, { cwd: projectRoot, encoding: 'utf8' }).status;
}

run('project-agent-projection-publisher');
