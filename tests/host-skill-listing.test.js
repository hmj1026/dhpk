'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { writeJson, writeSkill, newTree } = require('./_lib/claude-plugin-fixture');
const { parseCodexSkillListing, codexLiveDuplicates, liveLayer } = require('../scripts/lib/host-skill-listing');
const hostObservation = require('../scripts/lib/host-observation');
const { createDuplicateDiscoveryReport, reportExitCode } = require('../scripts/lib/host-observation');
const { compareHarnesses, main } = require('../scripts/lib/cross-cli-parity');

// --- host skill listing ---

const PROJECT_ROOT = '/work/proj/.agents/skills';
const USER_ROOT = '/home/user/.agents/skills';

function skillsBlock(entries) {
  return [
    '<skills_instructions>',
    '## Skills',
    '### Skill roots',
    `- \`r0\` = \`${USER_ROOT}\``,
    `- \`r1\` = \`${PROJECT_ROOT}\``,
    '### Available skills',
    ...entries,
    '</skills_instructions>',
  ].join('\n');
}

// Mirrors the codex-cli prompt-input shape: many unrelated strings before the
// skills block, which itself sits several levels deep.
function payloadWith(block, leadingStrings = 60) {
  const filler = Array.from({ length: leadingStrings }, (_, i) => ({ type: 'input_text', text: `filler ${i}` }));
  return JSON.stringify([
    { role: 'developer', content: filler },
    { role: 'developer', content: [{ type: 'input_text', text: block }] },
  ]);
}

const NAMESPACED = [
  '- proj:alpha: Alpha skill. (file: r1/alpha/SKILL.md)',
  '- proj:beta: Beta skill. (file: r1/beta/SKILL.md)',
  '- alpha: User alpha skill. (file: r0/alpha/SKILL.md)',
];

test('testParseCodexSkillListing_blockAfterManyStrings_parsesSkills', () => {
  const result = parseCodexSkillListing(payloadWith(skillsBlock(NAMESPACED), 200));
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.skills.length, 3);
});

test('testParseCodexSkillListing_namespacedEntries_yieldSkillIdentityAndKeepExposedName', () => {
  const { skills } = parseCodexSkillListing(payloadWith(skillsBlock(NAMESPACED)));
  assert.deepStrictEqual(skills.map((skill) => skill.name), ['alpha', 'beta', 'alpha']);
  assert.deepStrictEqual(skills.map((skill) => skill.exposedName), ['proj:alpha', 'proj:beta', 'alpha']);
  assert.strictEqual(skills[0].path, path.resolve(PROJECT_ROOT, 'alpha'));
  assert.strictEqual(skills[2].path, path.resolve(USER_ROOT, 'alpha'));
});

test('testCodexLiveDuplicates_namespacedAndPlainSameIdentity_reportsOneGroupWithTwoPaths', () => {
  const { skills } = parseCodexSkillListing(payloadWith(skillsBlock(NAMESPACED)));
  const groups = codexLiveDuplicates(skills);
  assert.strictEqual(groups.length, 1, JSON.stringify(groups));
  assert.strictEqual(groups[0].skillIdentity, 'alpha');
  assert.deepStrictEqual(
    groups[0].entries.map((entry) => entry.path),
    [path.resolve(PROJECT_ROOT, 'alpha'), path.resolve(USER_ROOT, 'alpha')].sort(),
  );
  assert.ok(!groups.some((group) => group.skillIdentity === 'proj'));
});

test('testParseCodexSkillListing_descriptionWithColons_nameStaysCorrect', () => {
  const block = skillsBlock([
    '- proj:gamma: Use when: a user asks about foo:bar or key: value pairs. (file: r1/gamma/SKILL.md)',
    '- delta: Note: colons: everywhere (file: r0/delta/SKILL.md)',
  ]);
  const { skills } = parseCodexSkillListing(payloadWith(block));
  assert.deepStrictEqual(skills.map((skill) => skill.name), ['gamma', 'delta']);
  assert.deepStrictEqual(skills.map((skill) => skill.exposedName), ['proj:gamma', 'delta']);
});

test('testCodexLiveDuplicates_projectNamespaceOnly_noGroupNamedAfterNamespace', () => {
  const { skills } = parseCodexSkillListing(payloadWith(skillsBlock([
    '- proj:alpha: A. (file: r1/alpha/SKILL.md)',
    '- proj:beta: B. (file: r1/beta/SKILL.md)',
  ])));
  assert.deepStrictEqual(codexLiveDuplicates(skills), []);
});

test('testParseCodexSkillListing_noSkillsBlock_isUnparseable', () => {
  const result = parseCodexSkillListing(JSON.stringify([{ content: [{ text: 'nothing here' }] }]));
  assert.deepStrictEqual(result, { ok: false, reason: 'host-cli-unparseable' });
});

test('testParseCodexSkillListing_invalidJson_isUnparseable', () => {
  assert.deepStrictEqual(parseCodexSkillListing('not json'), { ok: false, reason: 'host-cli-unparseable' });
});

test('testHostObservation_reExportsTheLiveLayerParsers_sameFunctions', () => {
  assert.strictEqual(hostObservation.parseCodexSkillListing, parseCodexSkillListing);
  assert.strictEqual(hostObservation.codexLiveDuplicates, codexLiveDuplicates);
  assert.strictEqual(typeof hostObservation.parseClaudePluginListing, 'function');
});

test('testLiveLayer_refusedShim_givesShimReason', () => {
  const live = liveLayer('claude', {
    offline: false, probes: { claude: { errorCode: 'CLI_VERSION_MANAGER_SHIM', exitCode: null } },
  });
  assert.deepStrictEqual([live.verdict, live.reason], ['UNAVAILABLE', 'host-cli-version-manager-shim']);
});

// --- host skill listing ownership ---

// Ownership classes for Duplicate Discovery (#1619). A same-name collision is
// dhpk drift only when it involves a dhpk capability: the Skill Identity is in
// the dhpk inventory, or an entry is plugin-owned, receipt-owned or an
// unmanaged copy of an inventory skill. Collisions between third-party or
// Codex system entries are reported in `foreignCollisions` and change no
// verdict, diagnostic, surface state or exit code. All fixtures are disposable.

const REPO = path.join(__dirname, '..');
const INSTALL_CLI = path.join(REPO, 'scripts', 'dhpk-install.js');
const DISCOVERY_CLI = path.join(REPO, 'scripts', 'ci', 'check-duplicate-discovery.js');

function codexLayout(label) {
  const tree = newTree(label);
  const codexHome = path.join(tree.home, '.codex');
  return { ...tree, codexHome, userAgents: path.join(tree.home, '.agents', 'skills'), projectAgents: path.join(tree.project, '.agents', 'skills') };
}

function codexProbe(skills) {
  const roots = [...new Set(skills.map((skill) => skill.root))];
  const lines = ['<skills_instructions>', '### Skill roots'];
  roots.forEach((root, index) => lines.push(`- \`r${index}\` = \`${root}\``));
  lines.push('### Available skills');
  for (const skill of skills) lines.push(`- ${skill.name}: demo (file: r${roots.indexOf(skill.root)}/${skill.name}/SKILL.md)`);
  lines.push('</skills_instructions>');
  return {
    command: 'codex', args: ['debug', 'prompt-input'], exitCode: 0, signal: null, timedOut: false, durationMs: 1,
    stdoutTail: '', stderrTail: '', errorCode: null, outputLimited: false,
    stdout: JSON.stringify([{ content: [{ type: 'input_text', text: lines.join('\n') }] }]),
  };
}

function report(layout, { host = 'codex', inventory = [], probes = {}, offline = true } = {}) {
  return createDuplicateDiscoveryReport({
    projectRoot: layout.project,
    home: layout.home,
    codexHome: layout.codexHome,
    hosts: [host],
    offline,
    inventoryNames: new Set(inventory),
    probes,
  });
}

function enableCodexPlugin(layout, names) {
  const pluginRoot = path.join(layout.root, 'codex-plugin');
  for (const name of names) writeSkill(path.join(pluginRoot, 'skills'), name);
  writeJson(path.join(layout.codexHome, 'plugins', 'installed_plugins.json'), {
    installed: [{ pluginId: 'dhpk@dhpk', enabled: true, installPath: pluginRoot }],
  });
  return pluginRoot;
}

test('baseline: two third-party entries of one name are a foreign collision and the verdict stays PASS', () => {
  const layout = codexLayout('foreign-baseline');
  const user = writeSkill(layout.userAgents, 'vendor-skill');
  const project = writeSkill(layout.projectAgents, 'vendor-skill');
  fs.writeFileSync(path.join(project, 'SKILL.md'), '# different content\n');
  const result = report(layout);
  const { baseline } = result.hosts.codex;
  assert.strictEqual(baseline.verdict, 'PASS');
  assert.deepStrictEqual(baseline.duplicates, []);
  assert.strictEqual(baseline.foreignCollisions.length, 1, JSON.stringify(baseline));
  const [group] = baseline.foreignCollisions;
  assert.strictEqual(group.skillIdentity, 'vendor-skill');
  assert.strictEqual(group.managedByDhpk, false);
  assert.match(group.guidance, /does not manage/);
  assert.match(group.guidance, /remove or rename/);
  assert.deepStrictEqual(group.entries.map((entry) => [entry.path, entry.ownershipClass, entry.scope]).sort(), [
    [project, 'third-party', 'project'],
    [user, 'third-party', 'user'],
  ].sort());
  assert.strictEqual(reportExitCode(result), 0);
});

test('baseline: a dhpk inventory skill in the plugin and the project projection stays a drift duplicate', () => {
  const layout = codexLayout('dhpk-baseline');
  const pluginRoot = enableCodexPlugin(layout, ['change-verdict']);
  writeSkill(layout.projectAgents, 'change-verdict');
  const result = report(layout, { inventory: ['change-verdict'] });
  const { baseline } = result.hosts.codex;
  assert.strictEqual(baseline.verdict, 'DUPLICATE');
  assert.strictEqual(baseline.duplicates.length, 1);
  assert.deepStrictEqual(baseline.foreignCollisions, []);
  assert.ok(baseline.duplicates[0].entries.some((entry) => entry.ownershipClass === 'plugin' && entry.path === path.join(pluginRoot, 'skills', 'change-verdict')));
  assert.strictEqual(reportExitCode(result), 1);
});

test('baseline: two copies of an inventory skill name are dhpk-relevant even with no receipt or plugin', () => {
  const layout = codexLayout('inventory-name');
  writeSkill(layout.userAgents, 'change-verdict');
  writeSkill(layout.projectAgents, 'change-verdict');
  const { baseline } = report(layout, { inventory: ['change-verdict'] }).hosts.codex;
  assert.strictEqual(baseline.verdict, 'DUPLICATE');
  assert.deepStrictEqual(baseline.foreignCollisions, []);
});

test('baseline: a receipt-owned entry beside a third-party-looking name makes the group dhpk-relevant', () => {
  const layout = codexLayout('receipt');
  writeSkill(layout.userAgents, 'old-public-name');
  writeSkill(layout.projectAgents, 'old-public-name');
  writeJson(path.join(layout.project, '.agents', '.dhpk-installed.json'), { entries: [{ name: 'old-public-name', stableId: 'old-public-name' }] });
  const { baseline } = report(layout).hosts.codex;
  assert.strictEqual(baseline.verdict, 'DUPLICATE');
  assert.deepStrictEqual(baseline.duplicates[0].entries.map((entry) => entry.ownershipClass).sort(), ['receipt-owned', 'third-party']);
});

test('baseline: Claude third-party collisions use the same classification', () => {
  const layout = codexLayout('claude-foreign');
  writeSkill(path.join(layout.home, '.claude', 'skills'), 'vendor-skill');
  writeSkill(path.join(layout.project, '.claude', 'skills'), 'vendor-skill');
  const { baseline } = report(layout, { host: 'claude' }).hosts.claude;
  assert.strictEqual(baseline.verdict, 'PASS');
  assert.strictEqual(baseline.foreignCollisions.length, 1);
});

test('live: a Codex system skill and an unrelated user skill of one name are informational with host-system ownership', () => {
  const layout = codexLayout('live-system');
  const systemRoot = path.join(layout.codexHome, 'skills', '.system');
  const system = writeSkill(systemRoot, 'skill-creator');
  const user = writeSkill(layout.userAgents, 'skill-creator');
  const result = report(layout, {
    offline: false,
    probes: { codex: codexProbe([{ name: 'skill-creator', root: systemRoot }, { name: 'skill-creator', root: layout.userAgents }]) },
  });
  const { live, baseline } = result.hosts.codex;
  assert.strictEqual(baseline.verdict, 'PASS');
  assert.strictEqual(live.verdict, 'PASS', JSON.stringify(live));
  assert.deepStrictEqual(live.duplicates, []);
  assert.strictEqual(live.foreignCollisions.length, 1);
  const byPath = Object.fromEntries(live.foreignCollisions[0].entries.map((entry) => [entry.path, entry]));
  assert.strictEqual(byPath[system].ownershipClass, 'host-system');
  assert.strictEqual(byPath[user].ownershipClass, 'third-party');
  assert.strictEqual(byPath[user].scope, 'user');
  assert.strictEqual(live.foreignCollisions[0].managedByDhpk, false);
  assert.strictEqual(reportExitCode(result), 0);
});

test('live: entries that match no baseline path stay unclassified and the group is informational', () => {
  const layout = codexLayout('live-unclassified');
  const left = path.join(layout.root, 'live-a');
  const right = path.join(layout.root, 'live-b');
  const { live } = report(layout, {
    offline: false,
    probes: { codex: codexProbe([{ name: 'vendor-skill', root: left }, { name: 'vendor-skill', root: right }]) },
  }).hosts.codex;
  assert.strictEqual(live.verdict, 'PASS');
  assert.deepStrictEqual(live.foreignCollisions[0].entries.map((entry) => entry.ownershipClass), [null, null]);
});

test('live: a group with an entry that matches a plugin-owned baseline path is a drift duplicate', () => {
  const layout = codexLayout('live-plugin');
  const pluginRoot = enableCodexPlugin(layout, ['vendor-skill']);
  const user = writeSkill(layout.userAgents, 'vendor-skill');
  const result = report(layout, {
    offline: false,
    probes: { codex: codexProbe([{ name: 'vendor-skill', root: path.join(pluginRoot, 'skills') }, { name: 'vendor-skill', root: layout.userAgents }]) },
  });
  const { live } = result.hosts.codex;
  assert.strictEqual(live.verdict, 'DUPLICATE');
  assert.deepStrictEqual(live.foreignCollisions, []);
  const byPath = Object.fromEntries(live.duplicates[0].entries.map((entry) => [entry.path, entry]));
  assert.strictEqual(byPath[path.join(pluginRoot, 'skills', 'vendor-skill')].ownershipClass, 'plugin');
  assert.strictEqual(byPath[path.join(pluginRoot, 'skills', 'vendor-skill')].pluginId, 'dhpk@dhpk');
  assert.strictEqual(byPath[user].ownershipClass, 'third-party');
  assert.strictEqual(reportExitCode(result), 1);
});

test('live: a group with a receipt-owned baseline entry is a drift duplicate', () => {
  const layout = codexLayout('live-receipt');
  const project = writeSkill(layout.projectAgents, 'old-public-name');
  const user = writeSkill(layout.userAgents, 'old-public-name');
  writeJson(path.join(layout.project, '.agents', '.dhpk-installed.json'), { entries: [{ name: 'old-public-name', stableId: 'old-public-name' }] });
  const { live } = report(layout, {
    offline: false,
    probes: { codex: codexProbe([{ name: 'old-public-name', root: layout.projectAgents }, { name: 'old-public-name', root: layout.userAgents }]) },
  }).hosts.codex;
  assert.strictEqual(live.verdict, 'DUPLICATE');
  const byPath = Object.fromEntries(live.duplicates[0].entries.map((entry) => [entry.path, entry.ownershipClass]));
  assert.strictEqual(byPath[project], 'receipt-owned');
  assert.strictEqual(byPath[user], 'third-party');
});

test('live: unclassified entries of an inventory skill name stay a drift duplicate', () => {
  const layout = codexLayout('live-inventory');
  const left = path.join(layout.root, 'live-a');
  const right = path.join(layout.root, 'live-b');
  const { live } = report(layout, {
    inventory: ['flow-guide'],
    offline: false,
    probes: { codex: codexProbe([{ name: 'flow-guide', root: left }, { name: 'flow-guide', root: right }]) },
  }).hosts.codex;
  assert.strictEqual(live.verdict, 'DUPLICATE');
  assert.deepStrictEqual(live.foreignCollisions, []);
});

function runStatus(layout, args) {
  const env = { ...process.env, HOME: layout.home, PATH: NODE_BASH_ONLY_PATH };
  delete env.CODEX_HOME;
  const result = spawnSync(process.execPath, [
    INSTALL_CLI, 'status', '--all', ...args, '--project-root', layout.project, '--offline', '--json',
  ], { cwd: REPO, encoding: 'utf8', env, timeout: 60000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  return { exitCode: result.status, json: JSON.parse(result.stdout) };
}

function duplicateDiagnostics(json) {
  return Object.values(json.surfaces).flatMap((surface) => surface.diagnostics || [])
    .filter((diagnostic) => diagnostic.code === 'DUPLICATE_DISCOVERY');
}

test('status --strict: a third-party collision adds no diagnostic, keeps the surface state and the exit code', () => {
  const layout = codexLayout('status-foreign');
  const control = runStatus(layout, ['--strict']);
  writeSkill(layout.userAgents, 'vendor-skill');
  writeSkill(layout.projectAgents, 'vendor-skill');
  writeSkill(path.join(layout.home, '.claude', 'skills'), 'other-vendor');
  writeSkill(path.join(layout.project, '.claude', 'skills'), 'other-vendor');
  const { exitCode, json } = runStatus(layout, ['--strict']);
  assert.deepStrictEqual(duplicateDiagnostics(json), []);
  assert.strictEqual(exitCode, control.exitCode);
  for (const surface of ['claude', 'codex-native']) {
    assert.strictEqual(json.surfaces[surface].state, control.json.surfaces[surface].state, surface);
    assert.deepStrictEqual(json.surfaces[surface].remediation, control.json.surfaces[surface].remediation, surface);
  }
  assert.strictEqual(json.surfaces['codex-native'].discovery.baseline.foreignCollisions[0].skillIdentity, 'vendor-skill');
  assert.strictEqual(json.surfaces.claude.discovery.baseline.foreignCollisions[0].skillIdentity, 'other-vendor');
  assert.strictEqual(json.summary.counts.duplicates, 0);
});

test('status: an inventory skill copied into both Codex roots still reports a drift diagnostic', () => {
  const layout = codexLayout('status-dhpk');
  writeSkill(layout.userAgents, 'flow-guide');
  writeSkill(layout.projectAgents, 'flow-guide');
  const { json } = runStatus(layout, []);
  const diagnostics = duplicateDiagnostics(json);
  assert.ok(diagnostics.length >= 1, JSON.stringify(json.surfaces['codex-native']));
  assert.ok(diagnostics.every((diagnostic) => diagnostic.severity === 'drift'));
});

test('check-duplicate-discovery exits 0 for a third-party collision and 1 for a dhpk one', () => {
  const layout = codexLayout('cli-exit');
  const run = () => spawnSync(process.execPath, [
    DISCOVERY_CLI, '--host', 'codex', '--offline', '--project-root', layout.project, '--home', layout.home, '--codex-home', layout.codexHome,
  ], { encoding: 'utf8', env: { ...process.env, HOME: layout.home, PATH: NODE_BASH_ONLY_PATH }, timeout: 20000 });
  writeSkill(layout.userAgents, 'vendor-skill');
  writeSkill(layout.projectAgents, 'vendor-skill');
  const foreign = run();
  assert.strictEqual(foreign.status, 0, foreign.stderr);
  assert.strictEqual(JSON.parse(foreign.stdout).hosts.codex.baseline.foreignCollisions.length, 1);
  writeSkill(layout.userAgents, 'flow-guide');
  writeSkill(layout.projectAgents, 'flow-guide');
  assert.strictEqual(run().status, 1);
});

// --- cross cli parity ---

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cross-cli-parity-'));
  fs.mkdirSync(path.join(root, '.claude', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(root, '.codex', 'skills'), { recursive: true });
  return root;
}

test('reports content differences and source-only files', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, '.claude', 'skills', 'same.md'), 'canonical\n');
    fs.writeFileSync(path.join(root, '.codex', 'skills', 'same.md'), 'stale\n');
    fs.writeFileSync(path.join(root, '.claude', 'skills', 'missing.md'), 'new\n');
    const result = compareHarnesses(root);
    assert.deepStrictEqual(result.different, ['skills/same.md']);
    assert.deepStrictEqual(result.missing, ['skills/missing.md']);
    assert.strictEqual(result.drift, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('target-only files and explicit allowlist entries do not create false drift', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, '.claude', 'skills', 'shared.md'), 'canonical\n');
    fs.writeFileSync(path.join(root, '.codex', 'skills', 'shared.md'), 'stale\n');
    fs.writeFileSync(path.join(root, '.codex', 'skills', 'native.md'), 'native\n');

    const unallowlisted = compareHarnesses(root);
    assert.deepStrictEqual(unallowlisted.different, ['skills/shared.md']);
    assert.deepStrictEqual(unallowlisted.missing, []);
    assert.strictEqual(unallowlisted.drift, true);

    fs.writeFileSync(path.join(root, '.cross-cli-allowlist.json'), JSON.stringify({ '.codex': ['skills/shared.md'] }));
    const result = compareHarnesses(root);
    assert.deepStrictEqual(result.different, []);
    assert.deepStrictEqual(result.missing, []);
    assert.strictEqual(result.source_files, 1);
    assert.strictEqual(result.target_files, 2);
    assert.strictEqual(result.drift, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('symlinked .claude/skills -> ../.agents/skills does not report shared skills missing in .codex while preserving other dir drift', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cross-cli-parity-ssot-'));
  try {
    fs.mkdirSync(path.join(root, '.agents', 'skills', 'shared-skill'), { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', 'skills', 'shared-skill', 'SKILL.md'), '# Shared Skill\n');
    fs.mkdirSync(path.join(root, '.claude', 'commands'), { recursive: true });
    fs.mkdirSync(path.join(root, '.claude', 'agents'), { recursive: true });
    fs.mkdirSync(path.join(root, '.claude', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(root, '.claude', 'rules'), { recursive: true });
    fs.symlinkSync('../.agents/skills', path.join(root, '.claude', 'skills'));

    fs.writeFileSync(path.join(root, '.claude', 'commands', 'cmd.md'), 'command v2\n');
    fs.writeFileSync(path.join(root, '.claude', 'agents', 'a.md'), 'agent v1\n');
    fs.writeFileSync(path.join(root, '.claude', 'hooks', 'h.sh'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(root, '.claude', 'rules', 'r.md'), 'rule v1\n');

    fs.mkdirSync(path.join(root, '.codex', 'commands'), { recursive: true });
    fs.mkdirSync(path.join(root, '.codex', 'agents'), { recursive: true });
    fs.mkdirSync(path.join(root, '.codex', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(root, '.codex', 'commands', 'cmd.md'), 'command v1\n');
    fs.writeFileSync(path.join(root, '.codex', 'agents', 'a.md'), 'agent v1\n');
    fs.writeFileSync(path.join(root, '.codex', 'rules', 'r.md'), 'rule v1\n');

    const result = compareHarnesses(root);
    assert.deepStrictEqual(result.missing, ['hooks/h.sh']);
    assert.deepStrictEqual(result.different, ['commands/cmd.md']);
    assert.strictEqual(result.drift, true);

    // Matching all non-skill files leaves zero drift even without .codex/skills.
    fs.mkdirSync(path.join(root, '.codex', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.codex', 'commands', 'cmd.md'), 'command v2\n');
    fs.writeFileSync(path.join(root, '.codex', 'hooks', 'h.sh'), '#!/bin/sh\n');
    const clean = compareHarnesses(root);
    assert.deepStrictEqual(clean.missing, []);
    assert.deepStrictEqual(clean.different, []);
    assert.strictEqual(clean.drift, false);

    // A stale physical override in .codex/skills still flags content drift unless allowlisted.
    fs.mkdirSync(path.join(root, '.codex', 'skills', 'shared-skill'), { recursive: true });
    fs.writeFileSync(path.join(root, '.codex', 'skills', 'shared-skill', 'SKILL.md'), '# Stale Override\n');
    const staleOverride = compareHarnesses(root);
    assert.deepStrictEqual(staleOverride.missing, []);
    assert.deepStrictEqual(staleOverride.different, ['skills/shared-skill/SKILL.md']);
    assert.strictEqual(staleOverride.drift, true);

    fs.writeFileSync(path.join(root, '.cross-cli-allowlist.json'), JSON.stringify({ '.codex': ['skills/shared-skill/SKILL.md'] }));
    const allowlisted = compareHarnesses(root);
    assert.deepStrictEqual(allowlisted.different, []);
    assert.strictEqual(allowlisted.drift, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('physical .claude/skills matching .agents/skills does not report missing in .codex', () => {
  const root = fixture();
  try {
    fs.mkdirSync(path.join(root, '.agents', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', 'skills', 'shared.md'), 'canonical\n');
    fs.writeFileSync(path.join(root, '.claude', 'skills', 'shared.md'), 'canonical\n');
    const result = compareHarnesses(root);
    assert.deepStrictEqual(result.missing, []);
    assert.deepStrictEqual(result.different, []);
    assert.strictEqual(result.drift, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('main() drift advisory replaces retired /multi-ai-sync with dhpk-install', () => {
  const root = fixture();
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    fs.writeFileSync(path.join(root, '.claude', 'skills', 'only-claude.md'), 'new\n');
    const code = main(['--root', root, '--source', '.claude', '--target', '.codex']);
    assert.strictEqual(code, 0);
    assert.strictEqual(logs.length, 1);
    assert.ok(!logs[0].includes('/multi-ai-sync'), logs[0]);
    assert.ok(logs[0].includes('dhpk-install'), logs[0]);
  } finally {
    console.log = origLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Consolidated source suite: check-cross-cli-drift (tests/check-cross-cli-drift.test.js).
{
  // Coverage for scripts/check-cross-cli-drift.sh — advisory drift detector
  // comparing newest-file mtimes under .claude/ versus sibling .codex/
  // harness dirs. Always exits 0; only stdout content varies.

  const path = require('node:path');
  const fs = require('node:fs');
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');

  const ROOT = path.join(__dirname, '..');
  const SCRIPT = path.join(ROOT, 'scripts', 'check-cross-cli-drift.sh');

  function mkTmp() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'cross-cli-drift-'));
  }

  function touch(file, mtimeSeconds) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    const t = new Date(mtimeSeconds * 1000);
    fs.utimesSync(file, t, t);
  }

  function runScript(projectDir, extraEnv) {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir, ...extraEnv };
    return spawnSync('bash', [SCRIPT], { cwd: projectDir, env, encoding: 'utf8', timeout: 10000 });
  }

  test('bash -n syntax check passes', () => {
    const res = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stderr);
  });

  test('no .claude dir at all: exits 0 silently', () => {
    const tmp = mkTmp();
    try {
      const res = runScript(tmp);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout.trim(), '');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('.claude present but no sibling .codex: exits 0 silently', () => {
    const tmp = mkTmp();
    try {
      touch(path.join(tmp, '.claude', 'skills', 'a.md'), Math.floor(Date.now() / 1000));
      const res = runScript(tmp);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout.trim(), '');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('does not treat a retired .gemini project harness as a drift target', () => {
    const tmp = mkTmp();
    try {
      const now = Math.floor(Date.now() / 1000);
      touch(path.join(tmp, '.claude', 'skills', 'a.md'), now);
      touch(path.join(tmp, '.gemini', 'skills', 'a.md'), now - 3 * 3600 - 60);
      const res = runScript(tmp, { DHPK_CROSS_CLI_DRIFT_THRESHOLD: '3600' });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout.trim(), '');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('drift under threshold: no advisory printed', () => {
    const tmp = mkTmp();
    try {
      const now = Math.floor(Date.now() / 1000);
      touch(path.join(tmp, '.claude', 'skills', 'a.md'), now);
      touch(path.join(tmp, '.codex', 'skills', 'a.md'), now - 100);
      const res = runScript(tmp, { DHPK_CROSS_CLI_DRIFT_THRESHOLD: '3600' });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout.trim(), '');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('drift over threshold: prints advisory naming the stale sibling with hour delta', () => {
    const tmp = mkTmp();
    try {
      const now = Math.floor(Date.now() / 1000);
      touch(path.join(tmp, '.claude', 'skills', 'a.md'), now);
      touch(path.join(tmp, '.codex', 'skills', 'a.md'), now - 3 * 3600 - 60);
      const res = runScript(tmp, { DHPK_CROSS_CLI_DRIFT_THRESHOLD: '3600' });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.ok(res.stdout.includes('cross-cli drift'), res.stdout);
      assert.ok(res.stdout.includes('.codex(+3h)'), res.stdout);
      assert.ok(!res.stdout.includes('/multi-ai-sync'), res.stdout);
      assert.ok(res.stdout.includes('dhpk-install'), res.stdout);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('symlinked .claude/skills -> ../.agents/skills produces no false content or mtime drift', () => {
    const tmp = mkTmp();
    try {
      const now = Math.floor(Date.now() / 1000);
      touch(path.join(tmp, '.agents', 'skills', 'shared', 'SKILL.md'), now);
      fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
      fs.symlinkSync('../.agents/skills', path.join(tmp, '.claude', 'skills'));
      touch(path.join(tmp, '.claude', 'rules', 'r.md'), now - 3 * 3600 - 60);
      touch(path.join(tmp, '.codex', 'rules', 'r.md'), now - 3 * 3600 - 60);
      const res = runScript(tmp, { DHPK_CROSS_CLI_DRIFT_THRESHOLD: '3600' });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout.trim(), '');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

run('host-skill-listing');
