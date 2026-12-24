'use strict';

require('./_lib/ungated-installer');

const crypto = require('node:crypto');
const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const HOOK = path.join(REPO, 'scripts', 'hooks', 'install-cursor-harness.sh');
const INVENTORY = JSON.parse(
  fs.readFileSync(path.join(REPO, 'manifests', 'distribution-inventory.json'), 'utf8'),
);
const SKILL_REF_RE = /skills\/([A-Za-z0-9._-]+)\//g;
const ROOT_INSTALL_TIMEOUT_MS = 60_000;
const LINK_TARGET = '../../.agents/skills/dhpk-portable';
const PLAN = ['--copy', '--update', '--plan', '--json', '--force'];

const tmp = (prefix) => fs.realpathSync(makeTempDir(prefix));
const rm = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
const json = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
const saveJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const ok = (res) => assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
const fm = (name, description, extra = '') => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n`;

function projectRoot() {
  const dir = tmp('dhpk-ich-project-');
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function cursorDiscoveryEvidence(status) {
  const pass = status === 'PASS';
  const adapter = { id: 'cursor-project-discovery', version: '1.0.0' };
  return {
    stage: 'CONSUMER',
    producer: 'consumer-platform-probe',
    adapter,
    surfaceResults: [{
      surface: 'cursor-project',
      status,
      adapter,
      commands: [{
        cmd: 'node scripts/release/consumer-platform-probe.js --platform cursor-project',
        exitCode: pass ? 0 : 1,
      }],
      environment: { CI: 'true', DHPK_CONSUMER_PROBE_NETWORK: 'disabled' },
      artifacts: [],
      diagnostics: [],
      reasons: [pass ? 'bounded Cursor project probe PASS' : 'Cursor project probe failed'],
      checkedClaims: ['project-artifact-structure', 'cursor-project-discovery', 'consumer-route'],
    }],
  };
}

function writeCursorEvidence(dir, record) {
  const file = path.join(dir, 'cursor-consumer-evidence.json');
  write(file, `${JSON.stringify(record)}\n`);
  return file;
}

function projectionHost(surface, shape, transformId) {
  return {
    surface,
    evidence_source: 'entry_surfaces',
    shape,
    transform: { id: transformId, version: '1' },
  };
}

function fakePlugin() {
  const plugin = tmp('dhpk-ich-plugin-');
  const portable = fm('dhpk-portable', 'portable') + '# Portable\n';
  const files = {
    '.claude-plugin/plugin.json': JSON.stringify({ name: 'dhpk', version: '9.9.9' }),
    'skills/dhpk-portable/SKILL.md': portable,
    'cursor/skills/dhpk-portable/SKILL.md': portable,
    'cursor/agents/reviewer.md': `${fm('reviewer', 'review', 'model: inherit\nreadonly: true\n')}# Reviewer\n`,
    'cursor/rules/prefer-const.mdc': `${fm('prefer-const', 'prefer const', 'alwaysApply: false\n')}# Prefer const\n`,
    'cursor/commands/review.md': `${fm('review', 'review command')}# Review\n`,
    'agent-traps/_common/prompt-defense.md': '# defense\n',
    'cursor/config.toml.example': 'model = "fixture"\n',
  };
  for (const [rel, content] of Object.entries(files)) write(path.join(plugin, rel), content);
  write(path.join(plugin, 'manifests', 'distribution-inventory.json'), `${JSON.stringify({
    skills: [{
      id: 'portable',
      name: 'dhpk-portable',
      path: 'skills/dhpk-portable',
      lifecycle: 'promoted',
      surfaces: ['cursor-sync', 'cursor-plugin'],
      legacy_names: [],
    }],
    profile_policy: {
      version: 'dhpk.capability-bundle-selection.v1',
      required_core_ids: ['portable'],
      profiles: { common: { selection: 'declared-common', compatibilityMode: 'profile' } },
    },
    supporting_assets: [
      {
        id: 'cursor-trap',
        source: 'agent-traps/_common/prompt-defense.md',
        destination: 'dhpk/agent-traps/_common/prompt-defense.md',
      },
      { id: 'codex-config', source: 'cursor/config.toml.example', destination: 'config.toml.example' },
    ],
    project_agent_projection: {
      schema: 'dhpk.project-agent-projection.v1',
      scope: 'project',
      owner: 'dhpk.project-agent-projection',
      managed_root: '.agents/skills',
      receipt: '.agents/.dhpk-installed.json',
      profiles: {
        'portable-core': {
          version: 'portable-core-v1',
          compatibility_mode: 'portable-core',
          stable_ids: ['portable'],
          hosts: ['agy', 'claude', 'codex', 'cursor'],
        },
      },
      hosts: {
        claude: projectionHost('claude-core', 'project-skill-directory', 'claude-project-skill'),
        codex: projectionHost('codex-sync', 'project-skill-directory', 'codex-project-skill'),
        cursor: projectionHost('cursor-plugin', 'project-skill-directory', 'cursor-project-skill'),
        agy: projectionHost('agy-plugin', 'project-skill-direct-file', 'agy-project-direct-file'),
      },
      dependencies: {},
    },
  }, null, 2)}\n`);
  write(path.join(plugin, 'manifests', 'profile-projection-sets.json'), `${JSON.stringify({
    schema: 'dhpk.profile-projection-sets.v1',
    hostSurfaces: { cursor: 'cursor-sync' },
    profiles: { common: { cursor: ['portable'] } },
  }, null, 2)}\n`);
  return plugin;
}

function dependencyFixturePlugin() {
  const plugin = fakePlugin();
  const inventoryPath = path.join(plugin, 'manifests', 'distribution-inventory.json');
  const inventory = JSON.parse(fs.readFileSync(inventoryPath, 'utf8'));
  inventory.skills.push({ id: 'code-trace', name: 'code-trace', path: 'skills/code-trace', lifecycle: 'promoted', surfaces: ['cursor-sync', 'cursor-plugin'], legacy_names: [] });
  inventory.internal_runtime_skills = { 'codex-native': [], 'cursor-sync': [] };
  inventory.project_agent_projection.profiles['portable-core'].stable_ids.push('code-trace');
  write(path.join(plugin, 'manifests', 'install-profiles.json'), `${JSON.stringify({ version: 1, profiles: { common: { modules: [], skillIds: ['portable'], commandIds: [], compatibilityMode: 'profile' } } })}\n`);
  write(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);
  const skill = `${fm('code-trace', 'dependency fixture')}# Code trace\n`;
  const agent = (name, desc, body) => `${fm(name, desc, 'model: inherit\nreadonly: true\n')}${body}\n`;
  write(path.join(plugin, 'skills', 'code-trace', 'SKILL.md'), skill);
  write(path.join(plugin, 'cursor', 'skills', 'code-trace', 'SKILL.md'), skill);
  write(path.join(plugin, 'cursor', 'commands', 'trace-fixture.md'), '# Trace\nRead skills/code-trace/SKILL.md\n');
  write(path.join(plugin, 'cursor', 'agents', 'trace-reviewer.md'), agent('trace-reviewer', 'fixture reviewer', 'Read skills/code-trace/SKILL.md'));
  write(path.join(plugin, 'cursor', 'agents', 'ui-ux-verifier.md'), agent('ui-ux-verifier', 'external dependency fixture', 'Read ~/.agents/skills/playwright-cli/SKILL.md and .claude/skills/openspec-new-change/SKILL.md'));
  return plugin;
}

function runInstaller(project, args, pluginRoot, extraEnv, timeoutMs) {
  return spawnSync('bash', [HOOK, ...args], {
    cwd: project,
    env: { ...process.env, DHPK_INSTALLER_ROOT: pluginRoot, ...(extraEnv || {}) },
    encoding: 'utf8',
    timeout: timeoutMs || 20000,
  });
}

// Run the installer, assert success, return the result.
function install(project, args, plugin, env, timeoutMs) {
  const res = runInstaller(project, args, plugin, env, timeoutMs);
  ok(res);
  return res;
}

// Run a body against a fresh project + plugin fixture, always cleaning up.
function withFixture(body, makePlugin = fakePlugin) {
  const scratch = projectRoot();
  const plugin = makePlugin();
  try {
    return body(scratch, plugin);
  } finally {
    rm(scratch, plugin);
  }
}

function skillTokenMap() {
  const tokens = new Map();
  for (const skill of INVENTORY.skills || []) {
    if (!skill || typeof skill.id !== 'string' || !skill.id) continue;
    tokens.set(skill.id, skill);
    if (typeof skill.name === 'string' && skill.name) tokens.set(skill.name, skill);
    if (typeof skill.path === 'string' && skill.path) {
      tokens.set(path.basename(skill.path.replace(/\/+$/, '')), skill);
    }
  }
  return tokens;
}

function referencedSkillIds(text) {
  const tokens = skillTokenMap();
  const ids = new Set();
  SKILL_REF_RE.lastIndex = 0;
  let match;
  while ((match = SKILL_REF_RE.exec(text))) {
    const skill = tokens.get(match[1]);
    if (skill) ids.add(skill.id);
  }
  return [...ids].sort();
}

function readProjectedText(target) {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || stat.isFile()) {
    return fs.readFileSync(target, 'utf8');
  }
  if (!stat.isDirectory()) return '';
  let text = '';
  for (const name of fs.readdirSync(target).sort()) {
    text += `\n${readProjectedText(path.join(target, name))}`;
  }
  return text;
}

function projectedSkillIds(projectDir) {
  const names = new Set();
  for (const dir of [path.join(projectDir, '.cursor', 'skills'), path.join(projectDir, '.agents', 'skills')]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) names.add(name);
  }
  return new Set((INVENTORY.skills || []).filter((skill) => skill && names.has(skill.name)).map((skill) => skill.id));
}

function assertProjectedDependencyClosure(projectDir) {
  const available = projectedSkillIds(projectDir);
  for (const kind of ['commands', 'agents']) {
    const dir = path.join(projectDir, '.cursor', kind);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const missing = referencedSkillIds(readProjectedText(path.join(dir, name)))
        .filter((id) => !available.has(id));
      assert.deepStrictEqual(
        missing,
        [],
        `${kind}/${name} references dhpk skills missing from the projected tree: ${missing.join(', ')}`,
      );
    }
  }
}

function hashCopiedFile(file) {
  return crypto.createHash('sha256').update('file\0').update(fs.readFileSync(file)).digest('hex');
}

// tree-merkle-v1 for a tree without empty subdirectories (the recipe the
// installer writes next to `fingerprint_algorithm` in its receipt).
function hashCopiedPath(target) {
  if (fs.lstatSync(target).isFile()) return hashCopiedFile(target);
  const digest = crypto.createHash('sha256');
  digest.update('directory\0');
  for (const name of fs.readdirSync(target).sort()) {
    digest.update(name);
    digest.update('\0');
    digest.update(hashCopiedPath(path.join(target, name)));
    digest.update('\0');
  }
  return digest.digest('hex');
}

function snapshotTree(root) {
  const lines = [];
  function walk(current) {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) lines.push(`${rel}->${fs.readlinkSync(full)}`);
      else if (stat.isDirectory()) walk(full);
      else lines.push(`${rel}:${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
    }
  }
  if (fs.existsSync(root)) walk(root);
  return lines.join('\n');
}

function copyDir(source, destination) {
  fs.mkdirSync(destination, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name);
    const to = path.join(destination, name);
    if (fs.statSync(from).isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

function setManagedEntry(receipt, kind, name, entry) {
  receipt.managed_entries[kind] = receipt.managed_entries[kind] || {};
  receipt.managed_entries[kind][name] = entry;
}

function copyManagedEntry(receipt, kind, name, source, destination) {
  const fingerprint = hashCopiedFile(destination);
  const relative = `${kind}/${name}`;
  setManagedEntry(receipt, kind, name, {
    destination: relative,
    source: relative,
    mode: 'copy',
    source_fingerprint: hashCopiedFile(source),
    destination_fingerprint: fingerprint,
    fingerprint,
    ownership_marker: `copy:${relative}`,
  });
}

const projectionOf = (scratch) => json(scratch, '.agents', '.dhpk-installed.json');
const assertBindingShape = (scratch, shape) => assert.strictEqual(projectionOf(scratch).hostBindings.cursor.bindingShape, shape);
const nativeSkillOf = (scratch) => path.join(scratch, '.cursor', 'skills', 'dhpk-portable');
const receiptPathOf = (scratch) => path.join(scratch, '.cursor', '.dhpk-installed.json');
const hasSkillEntry = (receipt) => Boolean(receipt.managed_entries.skills && receipt.managed_entries.skills['dhpk-portable']);
const assertNativeLink = (skill) => {
  assert.ok(fs.lstatSync(skill).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(skill), LINK_TARGET);
};

// Install in copy mode, then rewind the native skill to a legacy physical copy.
// Returns the pieces tests need; the receipt is left untouched on disk.
function legacyNativeCopy(scratch, plugin, { receiptFingerprint } = {}) {
  install(scratch, ['--copy', '--force'], plugin);
  const nativeSkill = nativeSkillOf(scratch);
  rm(path.join(scratch, '.agents'), nativeSkill);
  copyDir(path.join(plugin, 'skills', 'dhpk-portable'), nativeSkill);
  const receiptPath = receiptPathOf(scratch);
  const receipt = json(receiptPath);
  const own = (fingerprint) => setManagedEntry(receipt, 'skills', 'dhpk-portable', {
    destination: 'skills/dhpk-portable',
    source: 'skills/dhpk-portable',
    mode: 'copy',
    source_fingerprint: fingerprint,
    destination_fingerprint: fingerprint,
    fingerprint,
    ownership_marker: 'copy:skills/dhpk-portable',
  });
  return { nativeSkill, receiptPath, receipt, own, save: () => saveJson(receiptPath, receipt) };
}

function collisionFor(planned, relPath) {
  assert.notStrictEqual(planned.status, 0, `${planned.stdout}\n${planned.stderr}`);
  const report = JSON.parse(planned.stdout);
  const collision = report.collisions.find((entry) => entry.path === relPath);
  assert.ok(collision, planned.stdout);
  return collision;
}

const adoptArg = (relPath, collision) => `--adopt=${relPath}@${collision.destination_fingerprint}@${collision.source_fingerprint}`;

function legacyRow(plugin, scratch) {
  const planned = runInstaller(scratch, PLAN, plugin);
  const report = JSON.parse(planned.stdout);
  const row = (report.legacyNativeSkills || []).find((entry) => entry.path === 'skills/dhpk-portable');
  assert.ok(row, planned.stdout);
  return { planned, report, row };
}

// Make prefer-const.mdc unowned (drop it from the receipt) with user content on disk.
function unownRule(scratch, receipt, receiptPath) {
  delete receipt.managed_entries.rules['prefer-const.mdc'];
  saveJson(receiptPath, receipt);
  const target = path.join(scratch, '.cursor', 'rules', 'prefer-const.mdc');
  fs.writeFileSync(target, '# keep me\n');
  return target;
}

function cacheDriftReport(homePrefix, setup) {
  return withFixture((scratch, plugin) => {
    const home = tmp(homePrefix);
    try {
      const versioned = (version) => JSON.stringify({ name: 'dhpk', version });
      setup(home, versioned);
      install(scratch, ['--copy', '--force'], plugin, { HOME: home });
      const planned = runInstaller(scratch, ['--update', '--plan', '--json', '--force'], plugin, { HOME: home });
      const report = JSON.parse(planned.stdout);
      return { planned, report, warning: (report.warnings || []).find((entry) => entry.code === 'cursor_marketplace_hash_cache_drift') };
    } finally {
      rm(home);
    }
  });
}

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', HOOK], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, `syntax error: ${res.stderr}`);
});

test('--help is a no-op and documents Codex-parity flags', () => {
  const scratch = tmp('dhpk-ich-help-');
  try {
    const res = spawnSync('bash', [HOOK, '--help'], {
      cwd: scratch,
      env: process.env,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /--migrate/);
    assert.match(res.stdout, /--uninstall/);
    assert.ok(!fs.existsSync(path.join(scratch, '.cursor')));
  } finally {
    rm(scratch);
  }
});

test('copy mode materializes native assets and delegates skills via native-link bindings', () => withFixture((scratch, plugin) => {
  install(scratch, ['--copy', '--force'], plugin);
  const cursor = path.join(scratch, '.cursor');
  const sharedSkill = path.join(scratch, '.agents', 'skills', 'dhpk-portable');
  const nativeSkill = path.join(cursor, 'skills', 'dhpk-portable');
  assert.ok(fs.existsSync(path.join(sharedSkill, 'SKILL.md')));
  assert.ok(!fs.lstatSync(sharedSkill).isSymbolicLink());
  assertNativeLink(nativeSkill);
  for (const rel of [['agents', 'reviewer.md'], ['rules', 'prefer-const.mdc'], ['commands', 'review.md'], ['dhpk', 'agent-traps', '_common', 'prompt-defense.md']]) {
    assert.ok(fs.existsSync(path.join(cursor, ...rel)));
  }
  assert.ok(!fs.existsSync(path.join(cursor, 'config.toml.example')));
  assert.ok(!fs.existsSync(path.join(cursor, 'hooks.json')));
  const receipt = json(cursor, '.dhpk-installed.json');
  assert.strictEqual(receipt.schema_version, 3);
  assert.strictEqual(receipt.mode, 'copy');
  assert.ok(!hasSkillEntry(receipt));
  assert.ok(receipt.managed_entries.rules['prefer-const.mdc']);
  assert.ok(receipt.managed_entries.commands['review.md']);
  assert.ok(receipt.managed_entries.supporting_assets['dhpk/agent-traps/_common/prompt-defense.md']);
  assert.ok(!receipt.managed_entries.supporting_assets['config.toml.example']);
  const projection = projectionOf(scratch);
  assert.strictEqual(projection.hostBindings.cursor.bindingShape, 'native-link');
  const binding = (projection.hostBindings.cursor.bindings || []).find((entry) => entry.stableId === 'portable');
  assert.ok(binding, JSON.stringify(projection.hostBindings.cursor));
  assert.strictEqual(binding.shape, 'native-link');
}));

test('copy and symlink installs both project the Cursor skill through the shared native link', () => {
  for (const args of [['--copy', '--force'], ['--force']]) {
    withFixture((scratch, plugin) => {
      install(scratch, args, plugin);
      const skill = nativeSkillOf(scratch);
      assert.strictEqual(json(receiptPathOf(scratch)).mode, args.includes('--copy') ? 'copy' : 'symlink');
      assertNativeLink(skill);
      assert.match(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8'), /# Portable/);
    });
  }
});

test('cursor supporting assets prefer the rewritten cursor/dhpk projection', () => withFixture((scratch, plugin) => {
  const token = '${' + 'CLAUDE_PLUGIN_ROOT}';
  const trap = ['agent-traps', '_common', 'prompt-defense.md'];
  write(path.join(plugin, 'codex', 'supporting', ...trap), [
    '# Codex copy',
    'Read .codex/dhpk/agent-traps/_common/prompt-defense.md',
    `Load ${token}/agent-traps/_common/prompt-defense.md`,
    '',
  ].join('\n'));
  write(path.join(plugin, 'cursor', 'dhpk', ...trap), '# Cursor copy\nRead .cursor/dhpk/agent-traps/_common/prompt-defense.md\n');
  const inventoryPath = path.join(plugin, 'manifests', 'distribution-inventory.json');
  const inventory = json(inventoryPath);
  inventory.supporting_assets[0].source = 'codex/supporting/agent-traps/_common/prompt-defense.md';
  saveJson(inventoryPath, inventory);
  install(scratch, ['--copy', '--force'], plugin);
  const installed = fs.readFileSync(path.join(scratch, '.cursor', 'dhpk', ...trap), 'utf8');
  assert.match(installed, /Cursor copy/);
  assert.match(installed, /\.cursor\/dhpk\/agent-traps\/_common\/prompt-defense\.md/);
  assert.ok(!installed.includes('.codex/dhpk'));
  assert.ok(!installed.includes(token));
}));

test('native-link cursor skills stay linked on --update and user-owned skills stay untouched', () => withFixture((scratch, plugin) => {
  install(scratch, ['--force'], plugin);
  const nativeSkill = nativeSkillOf(scratch);
  assert.ok(fs.lstatSync(nativeSkill).isSymbolicLink());
  const userSkill = path.join(scratch, '.cursor', 'skills', 'my-own-skill');
  fs.mkdirSync(userSkill, { recursive: true });
  fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# mine\n');

  install(scratch, ['--copy', '--update', '--force'], plugin);
  assert.ok(fs.lstatSync(nativeSkill).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8'), '# mine\n');
  install(scratch, ['--copy', '--force'], plugin);
  assert.strictEqual(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8'), '# mine\n');
}));

test('symlinked Cursor skills directory fails with a clean diagnostic', () => withFixture((scratch, plugin) => {
  fs.mkdirSync(path.join(scratch, '.cursor'), { recursive: true });
  fs.mkdirSync(path.join(scratch, '.agents', 'skills'), { recursive: true });
  fs.symlinkSync('../../.agents/skills', path.join(scratch, '.cursor', 'skills'));
  const result = runInstaller(scratch, ['--copy', '--update', '--force', '--json'], plugin);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /symlinked managed directory|symlinked directory/i);
  assert.match(result.stderr, /replace|physical directory/i);
  assert.doesNotMatch(result.stderr, /Traceback|NotADirectoryError/);
  assert.ok(fs.lstatSync(path.join(scratch, '.cursor', 'skills')).isSymbolicLink());
}));

test('copy-mode --update replaces unchanged receipt-owned native skills with native-link bindings', () => withFixture((scratch, plugin) => {
  const legacy = legacyNativeCopy(scratch, plugin);
  legacy.own(hashCopiedPath(legacy.nativeSkill));
  legacy.save();

  install(scratch, ['--copy', '--update', '--force'], plugin);
  assertNativeLink(legacy.nativeSkill);
  assert.ok(!hasSkillEntry(json(legacy.receiptPath)));
  assertBindingShape(scratch, 'native-link');
}));

test('--update --adopt of a rule still replaces unchanged receipt-owned native skills with native-link bindings', () => withFixture((scratch, plugin) => {
  const legacy = legacyNativeCopy(scratch, plugin);
  legacy.own(hashCopiedPath(legacy.nativeSkill));
  unownRule(scratch, legacy.receipt, legacy.receiptPath);
  const collision = collisionFor(runInstaller(scratch, PLAN, plugin), 'rules/prefer-const.mdc');

  install(scratch, ['--copy', '--update', adoptArg('rules/prefer-const.mdc', collision), '--force'], plugin);
  assertNativeLink(legacy.nativeSkill);
  const after = json(legacy.receiptPath);
  assert.ok(!hasSkillEntry(after));
  assert.ok(after.managed_entries.rules['prefer-const.mdc']);
  assertBindingShape(scratch, 'native-link');
}));

test('unowned native skill directories are preserved; --plan --json then --adopt still works for rules', () => withFixture((scratch, plugin) => {
  install(scratch, ['--copy', '--force'], plugin);
  const receiptPath = receiptPathOf(scratch);
  const target = unownRule(scratch, json(receiptPath), receiptPath);
  const collision = collisionFor(runInstaller(scratch, PLAN, plugin), 'rules/prefer-const.mdc');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), '# keep me\n');

  install(scratch, ['--update', adoptArg('rules/prefer-const.mdc', collision), '--force'], plugin);
  const after = json(receiptPath);
  assert.ok(after.managed_entries.rules['prefer-const.mdc']);
  assert.ok(after.reconciliation.adopted >= 1, JSON.stringify(after.reconciliation));
}));

test('--uninstall removes unchanged owned entries and leaves unowned files and hooks.json alone', () => withFixture((scratch, plugin) => {
  install(scratch, ['--copy', '--force'], plugin);
  const hooks = path.join(scratch, '.cursor', 'hooks.json');
  fs.writeFileSync(hooks, '{"hooks":{"afterFileEdit":[]}}\n');
  const unrelated = path.join(scratch, '.cursor', 'skills', 'unrelated');
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(path.join(unrelated, 'keep.txt'), 'keep\n');
  install(scratch, ['--uninstall', '--force'], plugin);
  assert.ok(!fs.existsSync(nativeSkillOf(scratch)));
  assert.ok(fs.existsSync(path.join(unrelated, 'keep.txt')));
  assert.strictEqual(fs.readFileSync(hooks, 'utf8'), '{"hooks":{"afterFileEdit":[]}}\n');
}));

test('project-root heuristic requires a project marker unless --force is passed', () => {
  const empty = tmp('dhpk-ich-empty-');
  const marked = tmp('dhpk-ich-marked-');
  const plugin = fakePlugin();
  try {
    const blocked = runInstaller(empty, [], plugin);
    assert.notStrictEqual(blocked.status, 0);
    assert.match(`${blocked.stdout}\n${blocked.stderr}`, /does not look like a project root/);
    install(empty, ['--force'], plugin);
    fs.mkdirSync(path.join(marked, '.cursor'));
    install(marked, ['--copy'], plugin);
  } finally {
    rm(empty, marked, plugin);
  }
});

test('--plan --json warns when marketplace hash cache version drifts from local packages', () => {
  const { planned, warning } = cacheDriftReport('dhpk-ich-home-', (home, versioned) => {
    write(path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'deadbeefcafe', '.claude-plugin', 'plugin.json'), versioned('0.38.2'));
    write(path.join(home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'), versioned('9.9.9'));
    write(path.join(home, '.cursor', 'plugins', 'local', 'dhpk-cursor', '.cursor-plugin', 'plugin.json'), versioned('9.9.9'));
  });
  assert.ok(warning, planned.stdout);
  assert.strictEqual(warning.cache_version, '0.38.2');
  assert.ok((warning.ssot_versions || []).includes('9.9.9'), JSON.stringify(warning));
});

test('--plan --json does not warn when hash cache version matches local packages', () => {
  const { report, warning } = cacheDriftReport('dhpk-ich-home-match-', (home, versioned) => {
    write(path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'cafebabe0001', '.claude-plugin', 'plugin.json'), versioned('9.9.9'));
    write(path.join(home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'), versioned('9.9.9'));
  });
  assert.ok(!warning, JSON.stringify(report.warnings || []));
});

test('default common Cursor install keeps command and agent skill-path dependencies closed', () => withFixture((scratch, plugin) => {
  const planned = runInstaller(scratch, ['--copy', '--plan', '--json', '--force'], plugin, undefined, ROOT_INSTALL_TIMEOUT_MS);
  const excluded = JSON.parse(planned.stdout).excluded || [];
  const ghostCommand = excluded.find((item) => item.kind === 'commands' && item.name === 'trace-fixture.md');
  const ghostAgent = excluded.find((item) => item.kind === 'agents' && item.name === 'trace-reviewer.md');
  for (const ghost of [ghostCommand, ghostAgent]) {
    assert.ok(ghost, planned.stdout);
    assert.strictEqual(ghost.reason, 'unmet-skill-dependency');
    assert.ok(ghost.missing.includes('code-trace'), JSON.stringify(ghost));
  }
  assert.ok(
    !excluded.some((item) => item.kind === 'agents' && item.name === 'ui-ux-verifier.md'),
    'external skill paths must not exclude ui-ux-verifier.md',
  );

  const human = runInstaller(scratch, ['--copy', '--plan', '--force'], plugin, undefined, ROOT_INSTALL_TIMEOUT_MS);
  const humanText = `${human.stdout}\n${human.stderr}`;
  assert.match(humanText, /excluded: commands\/trace-fixture\.md/);
  assert.match(humanText, /reason=unmet-skill-dependency/);
  assert.match(humanText, /missing=code-trace/);

  install(scratch, ['--copy', '--force'], plugin, undefined, ROOT_INSTALL_TIMEOUT_MS);
  const cursor = path.join(scratch, '.cursor');
  assert.ok(!fs.existsSync(path.join(cursor, 'commands', 'trace-fixture.md')));
  assert.ok(!fs.existsSync(path.join(cursor, 'agents', 'trace-reviewer.md')));
  assert.ok(fs.existsSync(path.join(cursor, 'commands', 'review.md')));
  assert.ok(fs.existsSync(path.join(cursor, 'agents', 'ui-ux-verifier.md')), 'external-only dependency agent must remain installed');
  assertNativeLink(path.join(cursor, 'skills', 'dhpk-portable'));
  assert.ok(fs.existsSync(path.join(scratch, '.agents', 'skills', 'dhpk-portable', 'SKILL.md')));
  assertBindingShape(scratch, 'native-link');
  assertProjectedDependencyClosure(scratch);
}, dependencyFixturePlugin));

test('an explicit skill overlay that includes code-trace projects the gated command and agent', () => withFixture((scratch, plugin) => {
  install(scratch, ['--copy', '--force', '--skill', 'code-trace'], plugin, undefined, ROOT_INSTALL_TIMEOUT_MS);
  const cursor = path.join(scratch, '.cursor');
  assert.ok(fs.existsSync(path.join(cursor, 'skills', 'code-trace')));
  assert.ok(fs.existsSync(path.join(cursor, 'commands', 'trace-fixture.md')));
  assert.ok(fs.existsSync(path.join(cursor, 'agents', 'trace-reviewer.md')));
  assertProjectedDependencyClosure(scratch);
}, dependencyFixturePlugin));

test('--update removes unchanged excluded commands and keeps modified ones', () => withFixture((scratch, plugin) => {
  const slow = [undefined, ROOT_INSTALL_TIMEOUT_MS];
  install(scratch, ['--copy', '--force'], plugin, ...slow);
  const cursor = path.join(scratch, '.cursor');
  const receiptPath = path.join(cursor, '.dhpk-installed.json');
  const receipt = json(receiptPath);
  assert.strictEqual(receipt.profileId, 'common');

  const unchangedSource = path.join(plugin, 'cursor', 'commands', 'trace-fixture.md');
  const unchangedDest = path.join(cursor, 'commands', 'trace-fixture.md');
  fs.copyFileSync(unchangedSource, unchangedDest);
  copyManagedEntry(receipt, 'commands', 'trace-fixture.md', unchangedSource, unchangedDest);

  const modifiedSource = path.join(plugin, 'cursor', 'agents', 'trace-reviewer.md');
  const modifiedDest = path.join(cursor, 'agents', 'trace-reviewer.md');
  fs.copyFileSync(modifiedSource, modifiedDest);
  copyManagedEntry(receipt, 'agents', 'trace-reviewer.md', modifiedSource, modifiedDest);
  fs.appendFileSync(modifiedDest, '\nuser edit\n');
  saveJson(receiptPath, receipt);

  const planned = runInstaller(scratch, PLAN, plugin, ...slow);
  const report = JSON.parse(planned.stdout);
  const excludedCommand = (report.excluded || []).find(
    (item) => item.kind === 'commands' && item.name === 'trace-fixture.md',
  );
  assert.ok(excludedCommand, planned.stdout);
  assert.strictEqual(excludedCommand.reason, 'unmet-skill-dependency');
  const retiredUnchanged = (report.retired || []).find((item) => item.path === 'commands/trace-fixture.md');
  const retiredModified = (report.retired || []).find((item) => item.path === 'agents/trace-reviewer.md');
  assert.ok(retiredUnchanged, planned.stdout);
  assert.strictEqual(retiredUnchanged.reason, 'unchanged-receipt-owned');
  assert.ok(retiredModified, planned.stdout);
  assert.ok(/modified|unowned|orphaned/.test(retiredModified.reason || retiredModified.ownership || ''), JSON.stringify(retiredModified));

  const updated = runInstaller(scratch, ['--copy', '--update', '--force'], plugin, ...slow);
  assert.notStrictEqual(updated.status, 0, `${updated.stdout}\n${updated.stderr}`);
  assert.match(`${updated.stdout}\n${updated.stderr}`, /orphaned preserved: agents\/trace-reviewer\.md/);
  assert.ok(!fs.existsSync(unchangedDest), 'unchanged excluded command must be pruned');
  assert.ok(fs.existsSync(modifiedDest), 'modified excluded agent must be preserved');
  assert.match(fs.readFileSync(modifiedDest, 'utf8'), /user edit/);
  const nextReceipt = json(receiptPath);
  assert.ok(!nextReceipt.managed_entries.commands['trace-fixture.md']);
  assert.ok(nextReceipt.managed_entries.agents['trace-reviewer.md']);
  assert.strictEqual(nextReceipt.managed_entries.agents['trace-reviewer.md'].orphaned, true);
}, dependencyFixturePlugin));

test('PASS probe record installs Cursor direct bindings without native skill entries', () => withFixture((scratch, plugin) => {
  const evidence = writeCursorEvidence(scratch, cursorDiscoveryEvidence('PASS'));
  install(scratch, ['--copy', '--force'], plugin, { DHPK_CURSOR_CONSUMER_EVIDENCE: evidence });
  assert.ok(!fs.existsSync(nativeSkillOf(scratch)), 'direct bindings must not create dhpk native skill entries');
  assert.ok(fs.existsSync(path.join(scratch, '.agents', 'skills', 'dhpk-portable', 'SKILL.md')));
  const projection = projectionOf(scratch);
  assert.strictEqual(projection.hostBindings.cursor.bindingShape, 'direct');
  assert.deepStrictEqual(projection.bindingPaths.cursor || [], []);
  const binding = (projection.hostBindings.cursor.bindings || []).find((entry) => entry.stableId === 'portable');
  assert.ok(binding, JSON.stringify(projection.hostBindings.cursor));
  assert.strictEqual(binding.shape, 'direct');
  assert.ok(!binding.path && !binding.target);
}));

test('FAIL or missing probe record keeps Cursor native-link bindings', () => {
  for (const evidence of [null, cursorDiscoveryEvidence('FAIL')]) {
    withFixture((scratch, plugin) => {
      const extraEnv = {};
      if (evidence) extraEnv.DHPK_CURSOR_CONSUMER_EVIDENCE = writeCursorEvidence(scratch, evidence);
      install(scratch, ['--copy', '--force'], plugin, extraEnv);
      assert.ok(fs.lstatSync(nativeSkillOf(scratch)).isSymbolicLink());
      assertBindingShape(scratch, 'native-link');
    });
  }
});

test('--plan --json reports the Cursor binding shape and evidence reason', () => withFixture((scratch, plugin) => {
  const planArgs = ['--copy', '--plan', '--json', '--force'];
  const missingReport = JSON.parse(runInstaller(scratch, planArgs, plugin).stdout);
  assert.strictEqual(missingReport.cursorBindingShape, 'native-link');
  assert.match(String(missingReport.cursorBindingReason || ''), /missing/i);

  const evidence = writeCursorEvidence(scratch, cursorDiscoveryEvidence('PASS'));
  const passingReport = JSON.parse(runInstaller(scratch, planArgs, plugin, { DHPK_CURSOR_CONSUMER_EVIDENCE: evidence }).stdout);
  assert.strictEqual(passingReport.cursorBindingShape, 'direct');
  assert.match(String(passingReport.cursorBindingReason || ''), /PASS/i);
  assert.ok(!fs.existsSync(path.join(scratch, '.agents', '.dhpk-installed.json')));
}));

test('reinstall after PASS converts native-link bindings to direct and removes the links', () => withFixture((scratch, plugin) => {
  install(scratch, ['--copy', '--force'], plugin);
  const nativeSkill = nativeSkillOf(scratch);
  assert.ok(fs.lstatSync(nativeSkill).isSymbolicLink());
  const evidence = writeCursorEvidence(scratch, cursorDiscoveryEvidence('PASS'));
  install(scratch, ['--copy', '--force'], plugin, { DHPK_CURSOR_CONSUMER_EVIDENCE: evidence });
  assert.ok(!fs.existsSync(nativeSkill), 'PASS reinstall must remove previous native-link dests');
  assertBindingShape(scratch, 'direct');
}));

test('a static .agents skill tree is not treated as Cursor discovery PASS evidence', () => withFixture((scratch, plugin) => {
  write(path.join(scratch, '.agents', 'notes.md'), 'planted\n');
  install(scratch, ['--copy', '--force'], plugin);
  assert.ok(fs.lstatSync(nativeSkillOf(scratch)).isSymbolicLink());
  assertBindingShape(scratch, 'native-link');
}));

test('--plan --json reports a legacy native skill copy as migrate without writing', () => withFixture((scratch, plugin) => {
  const legacy = legacyNativeCopy(scratch, plugin);
  legacy.own(hashCopiedPath(legacy.nativeSkill));
  legacy.save();
  const before = snapshotTree(scratch);
  const planned = runInstaller(scratch, PLAN, plugin);
  assert.notStrictEqual(planned.status, 0, `${planned.stdout}\n${planned.stderr}`);
  const row = (JSON.parse(planned.stdout).legacyNativeSkills || []).find((entry) => entry.path === 'skills/dhpk-portable');
  assert.ok(row, planned.stdout);
  assert.strictEqual(row.handling, 'migrate');
  assert.strictEqual(before, snapshotTree(scratch));
}));

test('a hand-edited legacy Cursor skill survives --update and migrates only with --adopt', () => withFixture((scratch, plugin) => {
  const legacy = legacyNativeCopy(scratch, plugin);
  const nativeSkill = legacy.nativeSkill;
  fs.appendFileSync(path.join(nativeSkill, 'SKILL.md'), '\n# local edit\n');
  legacy.own(hashCopiedPath(path.join(plugin, 'skills', 'dhpk-portable')));
  legacy.save();
  const { report, row } = legacyRow(plugin, scratch);
  assert.strictEqual(row.handling, 'keep-modified');
  assert.match(String(row.action || ''), /--adopt=skills\/dhpk-portable@/);
  install(scratch, ['--copy', '--update', '--force'], plugin);
  assert.ok(!fs.lstatSync(nativeSkill).isSymbolicLink());
  assert.match(fs.readFileSync(path.join(nativeSkill, 'SKILL.md'), 'utf8'), /# local edit/);
  const collision = (report.collisions || []).find((entry) => entry.path === 'skills/dhpk-portable') || row;
  install(scratch, ['--copy', '--update', adoptArg('skills/dhpk-portable', collision), '--force'], plugin);
  assertNativeLink(nativeSkill);
  const checked = require('../scripts/lib/project-agent-projection-publisher')
    .validateRelocatableAgentsSkillsProjection({ projectRoot: scratch });
  assert.strictEqual(checked.ok, true, (checked.errors || []).join('\n'));
}));

test('unowned Cursor native skill copies stay put and are reported as unowned', () => withFixture((scratch, plugin) => {
  const legacy = legacyNativeCopy(scratch, plugin);
  if (legacy.receipt.managed_entries && legacy.receipt.managed_entries.skills) {
    delete legacy.receipt.managed_entries.skills['dhpk-portable'];
  }
  legacy.save();
  assert.strictEqual(legacyRow(plugin, scratch).row.handling, 'unowned');
  install(scratch, ['--copy', '--update', '--force'], plugin);
  assert.ok(!fs.lstatSync(legacy.nativeSkill).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(legacy.nativeSkill, 'SKILL.md')));
}));

test('Cursor wrapper accepts a bound historical terminal journal in plan and install', () => withFixture((project, plugin) => {
  const root = path.join(project, '.cursor');
  fs.mkdirSync(root);
  const runId = '20261102T000000Z-4194302';
  const name = `.dhpk-transaction-${runId}.json`;
  const journal = {
    relative: name, run: runId, pid: 4194301, started: true,
    phase: 'committed', plugin_version: '0.68.3', source_fingerprint: 'a'.repeat(64),
    receipt_snapshot_present: false, receipt_snapshot: null,
  };
  write(path.join(root, name), JSON.stringify(journal));
  for (const args of [['--copy', '--plan', '--json', '--force'], ['--copy', '--force']]) {
    const res = runInstaller(project, args, plugin);
    assert.notStrictEqual(res.status, 2, `${res.stdout}\n${res.stderr}`);
  }
  assert.deepStrictEqual(json(root, name), journal);
}));

run('install-cursor-harness');
