'use strict';

const { test, run, assert } = require('./_lib/tinytest');

// Issue #2241: status of a legacy AGY install and of the Cursor marketplace
// cache, which is distinguishable from a stale install when the only drift is
// host-owned.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');
const { materializeAgentsSkillsProjection } = require('../scripts/lib/agents-skills-package');
const { cursorCacheDrift } = require('../scripts/lib/dhpk-install-status');
const { LAST_UNINSTALL_RELEASE } = require('../scripts/lib/retired-install-routes');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const PROBE = path.join(ROOT, 'scripts', 'release', 'consumer-platform-probe.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const COMMIT = 'b'.repeat(40);
const LEGACY = path.join('.gemini', 'antigravity-cli', 'plugins', 'dhpk');

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-2241-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, project, home, codexHome: path.join(home, '.codex') };
}

function runCli(args, env, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      HOME: env.home,
      CODEX_HOME: env.codexHome,
      PATH: extraEnv.PATH || NODE_BASH_ONLY_PATH,
      XDG_STATE_HOME: path.join(path.dirname(env.home), 'xdg-state'),
      ...extraEnv,
    },
  });
}

function statusReport(surface, env, extraEnv = {}) {
  const res = runCli([surface, 'status', '--project-root', env.project, '--offline', '--json'], env, extraEnv);
  assert.ok(res.stdout, `${surface} status produced no stdout: ${res.stderr}`);
  return JSON.parse(res.stdout).surfaces[surface];
}

function remediationCommands(surface) {
  return (surface.remediation || []).map((entry) => entry.command).filter(Boolean);
}

function remediationText(surface) {
  return (surface.remediation || []).map((entry) => `${entry.summary}\n${entry.command || ''}`).join('\n');
}

function agyInventory() {
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{ id: 'sample', path: 'skills/dhpk-sample', surfaces: ['agy-plugin'] }],
    modules: [],
    surface_membership: { 'agy-plugin': ['sample'] },
    agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
  };
}

function buildAgyPackage(root) {
  const source = path.join(root, 'agy-source');
  const output = path.join(root, 'agy-package');
  writeFile(path.join(source, 'agents', 'sample.md'), '---\nname: sample\ndescription: Sample\ntools: ["view_file"]\nmodel: inherit\n---\n\n# Agent\n');
  writeFile(path.join(source, 'rules', 'sample.md'), '# Rule\n');
  writeFile(path.join(source, 'skills', 'dhpk-sample', 'SKILL.md'), '---\nname: dhpk-sample\ndescription: Sample\n---\n# Skill\n');
  materializeAgyPluginPackage({
    root: source,
    inventory: agyInventory(),
    outDir: output,
    version: SOURCE_VERSION,
    sourceVersion: SOURCE_VERSION,
    sourceCommit: COMMIT,
  });
  return output;
}

function installLegacyAgy(env) {
  const source = buildAgyPackage(env.root);
  const target = path.join(env.home, LEGACY);
  installAgyPlugin({ sourceRoot: source, targetRoot: target, mode: 'install' });
  return { target };
}

function cursorCacheFile(home, version) {
  const file = path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash', '.claude-plugin', 'plugin.json');
  writeFile(file, `${JSON.stringify({ name: 'dhpk', version })}\n`);
}

test('legacy receipt-owned AGY status remediation offers no command, not even a migration', () => {
  const env = setup('agy-legacy');
  const { target } = installLegacyAgy(env);
  const report = statusReport('agy-plugin', env);
  assert.strictEqual(report.state, 'STALE', JSON.stringify(report.diagnostics));
  assert.ok(report.diagnostics.some((entry) => entry.code === 'RETIRED_ROUTE'), JSON.stringify(report.diagnostics));
  assert.deepStrictEqual(remediationCommands(report), []);
  const text = remediationText(report);
  assert.ok(text.includes(`Back up ${target}`) && text.includes(LAST_UNINSTALL_RELEASE), text);
});

test('absent AGY install suggests no migrate command', () => {
  const env = setup('agy-absent');
  const report = statusReport('agy-plugin', env);
  assert.strictEqual(report.state, 'ABSENT');
  assert.ok(!remediationCommands(report).some((command) => /migrate/.test(command)), JSON.stringify(report.remediation));
  assert.doesNotMatch(remediationText(report), /migrate/);
});

test('invalid AGY receipt stays INVALID_RECEIPT and suggests no migrate', () => {
  const env = setup('agy-invalid');
  const { target } = installLegacyAgy(env);
  writeFile(path.join(target, 'provenance.json'), '{not-json}\n');
  const report = statusReport('agy-plugin', env);
  assert.strictEqual(report.state, 'BLOCKED');
  assert.ok(report.diagnostics.some((entry) => entry.code === 'INVALID_RECEIPT'), JSON.stringify(report.diagnostics));
  assert.ok(!report.diagnostics.some((entry) => entry.code === 'LEGACY_MIGRATED_LINK'), JSON.stringify(report.diagnostics));
  assert.ok(!remediationCommands(report).some((command) => /migrate/.test(command)), JSON.stringify(report.remediation));
});

test('missing agy binary keeps the AGY runtime probe UNAVAILABLE', () => {
  const env = setup('agy-unavailable');
  const sourceRoot = path.join(env.root, 'probe-source');
  const projectRoot = path.join(env.root, 'probe-project');
  fs.mkdirSync(sourceRoot, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  writeFile(path.join(sourceRoot, 'skills', 'dhpk-probe', 'SKILL.md'), '---\nname: dhpk-probe\ndescription: Sample\n---\n# Skill\n');
  materializeAgentsSkillsProjection({
    root: sourceRoot,
    sourceRoot,
    projectRoot,
    inventory: {
      schema: 'dhpk.distribution-inventory.v2',
      skills: [{
        id: 'probe',
        name: 'dhpk-probe',
        path: 'skills/dhpk-probe',
        lifecycle: 'promoted',
        surfaces: ['agy-plugin'],
      }],
      surface_membership: { 'agy-plugin': ['probe'] },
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
            stable_ids: ['probe'],
            hosts: ['agy'],
          },
        },
        hosts: {
          agy: {
            surface: 'agy-plugin',
            evidence_source: 'entry_surfaces',
            shape: 'project-skill-direct-file',
            transform: { id: 'agy-project-direct-file', version: '1' },
          },
          claude: {
            surface: 'claude-core',
            evidence_source: 'entry_surfaces',
            shape: 'project-skill-directory',
            transform: { id: 'claude-project-skill', version: '1' },
          },
          codex: {
            surface: 'codex-sync',
            evidence_source: 'entry_surfaces',
            shape: 'project-skill-directory',
            transform: { id: 'codex-project-skill', version: '1' },
          },
          cursor: {
            surface: 'cursor-plugin',
            evidence_source: 'entry_surfaces',
            shape: 'project-skill-directory',
            transform: { id: 'cursor-project-skill', version: '1' },
          },
        },
        dependencies: {},
      },
    },
    profileId: 'portable-core',
    requestedHosts: ['agy'],
  });
  const probe = spawnSync(process.execPath, [
    PROBE, '--platform', 'agy-project', '--package-root', projectRoot, '--execute',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH, HOME: env.home },
  });
  assert.strictEqual(probe.status, 0, `${probe.stdout}\n${probe.stderr}`);
  const payload = JSON.parse(probe.stdout);
  assert.strictEqual(payload.status, 'UNAVAILABLE', JSON.stringify(payload));
  const report = statusReport('agy-plugin', env, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(report.state, 'ABSENT');
  assert.ok(!remediationCommands(report).some((command) => /migrate/.test(command)));
});

test('foreign or modified AGY targets never receive a migrate suggestion', () => {
  const foreignEnv = setup('agy-foreign');
  const foreign = path.join(foreignEnv.home, LEGACY);
  fs.mkdirSync(path.join(foreign, '.git'), { recursive: true });
  writeFile(path.join(foreign, 'plugin.json'), '{"name":"foreign"}\n');
  const foreignReport = statusReport('agy-plugin', foreignEnv);
  assert.strictEqual(foreignReport.state, 'BLOCKED');
  assert.ok(foreignReport.diagnostics.some((entry) => entry.code === 'FOREIGN_CHECKOUT'), JSON.stringify(foreignReport.diagnostics));
  assert.ok(!remediationCommands(foreignReport).some((command) => /migrate/.test(command)), JSON.stringify(foreignReport.remediation));

  const modifiedEnv = setup('agy-modified');
  const { target } = installLegacyAgy(modifiedEnv);
  fs.appendFileSync(path.join(target, 'agents', 'sample.md'), '\n# local edit\n');
  const modifiedReport = statusReport('agy-plugin', modifiedEnv);
  assert.strictEqual(modifiedReport.state, 'BLOCKED');
  assert.ok(modifiedReport.diagnostics.some((entry) => entry.code === 'MODIFIED_MANAGED'), JSON.stringify(modifiedReport.diagnostics));
  assert.ok(!remediationCommands(modifiedReport).some((command) => /migrate/.test(command)), JSON.stringify(modifiedReport.remediation));
});

function cacheManifest(home, hash, content) {
  const file = path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', hash, '.claude-plugin', 'plugin.json');
  writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

function localManifest(home, relative, version) {
  writeFile(path.join(home, '.cursor', 'plugins', 'local', relative), JSON.stringify({ version }));
}

test('a drifted Cursor cache gives one warning with the exact shape', () => {
  const { home } = setup('cache-shape');
  assert.deepStrictEqual(cursorCacheDrift(home, '1.0.0'), []);
  const manifest = cacheManifest(home, 'abc123', { version: '0.1.0' });
  const [warning, ...rest] = cursorCacheDrift(home, '1.0.0');
  assert.deepStrictEqual(rest, []);
  assert.deepStrictEqual(
    [warning.code, warning.path, warning.cache_version, warning.ssot_versions],
    ['cursor_marketplace_hash_cache_drift', manifest, '0.1.0', ['1.0.0']],
  );
  assert.match(warning.message, /Do not hand-delete the hash cache/);
  cacheManifest(home, 'abc123', { version: '1.0.0' });
  assert.deepStrictEqual(cursorCacheDrift(home, '1.0.0'), []);
});

test('local package versions join the expected versions, sorted', () => {
  const { home } = setup('cache-local');
  localManifest(home, path.join('dhpk-agent', 'plugin.json'), '2.0.0');
  localManifest(home, path.join('dhpk-cursor', '.cursor-plugin', 'plugin.json'), '1.5.0');
  localManifest(home, path.join('dhpk', '.cursor-plugin', 'plugin.json'), '1.2.0');
  cacheManifest(home, 'matches-local', { version: '2.0.0' });
  const stale = cacheManifest(home, 'stale', { version: '0.9.0' });
  assert.deepStrictEqual(
    cursorCacheDrift(home, '1.0.0').map((item) => [item.path, item.ssot_versions]),
    [[stale, ['1.0.0', '1.2.0', '1.5.0', '2.0.0']]],
  );
  // A local package alone defines the expected versions.
  assert.deepStrictEqual(cursorCacheDrift(home, null).map((item) => item.path), [stale]);
});

test('without any expected version no cache warns', () => {
  const { home } = setup('cache-no-version');
  cacheManifest(home, 'abc123', { version: '0.1.0' });
  for (const version of [undefined, null, '', 7]) assert.deepStrictEqual(cursorCacheDrift(home, version), []);
});

test('drifted caches are listed in code-point order; hidden and unusable ones are skipped', () => {
  const { home } = setup('cache-order');
  const second = cacheManifest(home, 'a', { version: '0.2.0' });
  const first = cacheManifest(home, 'M', { version: '0.1.0' });
  const third = cacheManifest(home, 'z', { version: '0.3.0' });
  cacheManifest(home, '.hidden', { version: '0.1.0' });
  cacheManifest(home, 'broken', '{not json');
  cacheManifest(home, 'list', '[1, 2]');
  cacheManifest(home, 'missing-version', { name: 'dhpk' });
  cacheManifest(home, 'empty-version', { version: '' });
  cacheManifest(home, 'numeric-version', { version: 3 });
  fs.mkdirSync(path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'no-manifest'), { recursive: true });
  assert.deepStrictEqual(cursorCacheDrift(home, '1.0.0').map((item) => item.path), [first, second, third]);
});

test('Cursor cache drift beside a leftover receipt names no write of it', () => {
  const env = setup('cursor-cache-retired');
  writeFile(path.join(env.project, '.cursor', '.dhpk-installed.json'), '{}\n');
  cursorCacheFile(env.home, '0.0.1');
  const report = statusReport('cursor', env);
  assert.strictEqual(report.state, 'STALE', JSON.stringify(report.diagnostics));
  assert.ok(report.diagnostics.some((entry) => entry.code === 'CACHE_DRIFT' && entry.scope === 'user'), JSON.stringify(report.diagnostics));
  assert.ok(report.diagnostics.some((entry) => entry.code === 'RETIRED_ROUTE'), JSON.stringify(report.diagnostics));
  assert.ok(!remediationCommands(report).some((command) => /cursor (update|install)/.test(command)), JSON.stringify(report.remediation));
});

run('dhpk-install-status-agy-legacy-cursor-cache');
