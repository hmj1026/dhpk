'use strict';

// Behavioral tests for `dhpk-install <surface> status` and `dhpk-install status --all` (#1586).

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { inspectStatus } = require('../scripts/lib/dhpk-install-status');
const { addCursorCacheDriftWarnings } = require('../scripts/lib/install-adapters/project-sync');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

function writeJson(file, value) {
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeSkill(parent, name) {
  const dir = path.join(parent, name);
  writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Demo ${name}\n---\n# ${name}\n`);
  return dir;
}

function writeStub(binDir, name, body) {
  writeFile(path.join(binDir, name), body, 0o755);
}

const CLAUDE_DUAL_STUB = `#!/bin/sh
if [ -n "\${DHPK_TEST_PROBE_MARKER:-}" ]; then
  printf '%s\\n' "$*" >> "$DHPK_TEST_PROBE_MARKER"
fi
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  if [ -n "\${DHPK_TEST_CLAUDE_JSON_STDERR:-}" ]; then
    printf '%s\\n' "$DHPK_TEST_CLAUDE_JSON_STDERR" >&2
  fi
  if [ -n "\${DHPK_TEST_CLAUDE_JSON_FILE:-}" ]; then
    /bin/cat "$DHPK_TEST_CLAUDE_JSON_FILE"
  else
    printf '[]\\n'
  fi
  exit "\${DHPK_TEST_CLAUDE_JSON_EXIT:-0}"
fi
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ -z "$3" ]; then
  if [ -n "\${DHPK_TEST_CLAUDE_SKILL_TO_ACTIVATE:-}" ]; then
    /bin/mv "$DHPK_TEST_CLAUDE_SKILL_TO_ACTIVATE" "$HOME/.claude/skills/" || exit 2
  fi
  if [ -n "\${DHPK_TEST_CLAUDE_TEXT_STDERR:-}" ]; then
    printf '%s\\n' "$DHPK_TEST_CLAUDE_TEXT_STDERR" >&2
  fi
  if [ -n "\${DHPK_TEST_CLAUDE_TEXT_FILE:-}" ]; then
    /bin/cat "$DHPK_TEST_CLAUDE_TEXT_FILE"
  else
    printf 'Installed plugins:\\n'
  fi
  exit "\${DHPK_TEST_CLAUDE_TEXT_EXIT:-0}"
fi
exit 2
`;

const CODEX_DUAL_STUB = `#!/bin/sh
if [ -n "\${DHPK_TEST_PROBE_MARKER:-}" ]; then
  printf '%s\\n' "$*" >> "$DHPK_TEST_PROBE_MARKER"
fi
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  if [ -n "\${DHPK_TEST_CODEX_PLUGIN_FILE:-}" ]; then
    /bin/cat "$DHPK_TEST_CODEX_PLUGIN_FILE"
  else
    printf '{"installed":[],"available":[]}\\n'
  fi
  exit "\${DHPK_TEST_CODEX_PLUGIN_EXIT:-0}"
fi
if [ "$1" = "debug" ] && [ "$2" = "prompt-input" ]; then
  if [ -n "\${DHPK_TEST_CODEX_PROMPT_FILE:-}" ]; then
    /bin/cat "$DHPK_TEST_CODEX_PROMPT_FILE"
  else
    printf '[{"type":"message","content":[{"type":"input_text","text":"<skills_instructions>\\\\n### Skill roots\\\\n### Available skills\\\\n</skills_instructions>"}]}]\\n'
  fi
  exit "\${DHPK_TEST_CODEX_PROMPT_EXIT:-0}"
fi
exit 2
`;

function runInstallCli(args, { home, codexHome, binDir, env = {}, cwd = ROOT } = {}) {
  const pathEnv = binDir ? `${binDir}:/usr/bin:/bin` : '/usr/bin:/bin';
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      ...(home ? { HOME: home } : {}),
      ...(codexHome ? { CODEX_HOME: codexHome } : {}),
      PATH: pathEnv,
      ...env,
    },
  });
}

function parseJson(result, label) {
  assert.strictEqual(result.error, undefined, `${label}: ${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`${label}: expected JSON stdout (${error.message})\nstatus=${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return null;
}

function setupCleanEnv(label) {
  const root = makeTempDir(`dhpk-status-${label}-`);
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, project, home, codexHome, binDir };
}

test('rejects ambiguous codex surface alias with exit 64 and actionable guidance', () => {
  for (const args of [['codex', 'status'], ['codex', 'install'], ['codex', '--help']]) {
    const res = runInstallCli(args, {});
    assert.strictEqual(res.status, 64, `${args.join(' ')}: ${res.stderr}`);
    assert.strictEqual(res.stdout, '', `${args.join(' ')}: stdout must stay empty on usage error`);
    assert.match(res.stderr, /codex-sync/);
    assert.match(res.stderr, /codex-native/);
    assert.match(res.stderr, /dhpk-install status --all/);
  }
});

test('validates status CLI arguments and rejects invalid flag combinations with exit 64', () => {
  const invalidCases = [
    ['status'],
    ['status', '--bogus'],
    ['claude', 'status', '--all'],
    ['claude', 'plan', '--strict'],
    ['claude', 'plan', '--all'],
    ['status', '--all', '--project-root'],
  ];
  for (const args of invalidCases) {
    const res = runInstallCli(args, {});
    assert.strictEqual(res.status, 64, `${args.join(' ')}: ${res.stderr}`);
    assert.strictEqual(res.stdout, '', args.join(' '));
    assert.match(res.stderr, /^dhpk-install: /, args.join(' '));
  }
  const helpRes = runInstallCli(['status', '--help'], {});
  assert.strictEqual(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /status --all/);
  assert.match(helpRes.stdout, /--strict/);
});

test('status --all and single-surface status perform zero filesystem writes and exit 0 when hosts are absent', () => {
  const { root, project, home, codexHome } = setupCleanEnv('absent');
  const beforeRoot = snapshotTree(root);

  const allRes = runInstallCli([
    'status', '--all', '--project-root', project, '--offline', '--json',
  ], { home, codexHome });
  assert.strictEqual(allRes.status, 0, allRes.stderr);
  const allJson = parseJson(allRes, 'status --all absent');
  assert.strictEqual(allJson.schema, 'dhpk.install-status.v1');
  assert.strictEqual(allJson.mode, 'all');
  assert.strictEqual(allJson.offline, true);
  assert.strictEqual(allJson.mutation.performed, false);
  assert.notStrictEqual(allJson.lifecycle.verdict, 'NOT_RUN');
  assert.strictEqual(allJson.lifecycle.verdict, 'INSTALL_PASS');
  assert.strictEqual(allJson.source.version, SOURCE_VERSION);
  assert.deepStrictEqual(
    Object.keys(allJson.surfaces).sort(),
    ['agent-plugin', 'agy-plugin', 'claude', 'codex-native', 'codex-sync', 'cursor'],
  );
  for (const surface of Object.keys(allJson.surfaces)) {
    assert.strictEqual(allJson.surfaces[surface].state, 'ABSENT', `${surface} should be ABSENT`);
  }

  // Strict on clean absent environment should still exit 0 (no drift/duplicate/blocked/probe-fail).
  const strictRes = runInstallCli([
    'status', '--all', '--project-root', project, '--offline', '--strict', '--json',
  ], { home, codexHome });
  assert.strictEqual(strictRes.status, 0, strictRes.stderr);

  // Single-surface without explicit --scope must succeed for claude, codex-native, agent-plugin.
  for (const surface of ['claude', 'codex-sync', 'codex-native', 'agent-plugin', 'cursor', 'agy-plugin']) {
    const single = runInstallCli([
      surface, 'status', '--project-root', project, '--offline', '--json',
    ], { home, codexHome });
    assert.strictEqual(single.status, 0, `${surface} status: ${single.stderr}`);
    const parsed = parseJson(single, `${surface} status`);
    assert.strictEqual(parsed.mode, 'single');
    assert.strictEqual(parsed.requestedSurface, surface);
    assert.notStrictEqual(parsed.lifecycle.verdict, 'NOT_RUN');
    assert.ok(parsed.surfaces[surface], `${surface} entry must exist`);
  }

  // Human-readable output check
  const human = runInstallCli(['status', '--all', '--project-root', project, '--offline'], { home, codexHome });
  assert.strictEqual(human.status, 0, human.stderr);
  assert.match(human.stdout, /claude/);
  assert.match(human.stdout, /codex-sync/);

  assert.strictEqual(snapshotTree(root), beforeRoot, 'status must perform zero filesystem writes');
});

test('claude status skips CLI probes cleanly under --offline and respects registry + settings', () => {
  const { project, home, codexHome, binDir } = setupCleanEnv('claude-offline');
  const marker = path.join(path.dirname(binDir), 'probe-marker');
  writeStub(binDir, 'claude', CLAUDE_DUAL_STUB);
  const cacheInstall = path.join(home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', SOURCE_VERSION);
  writeJson(path.join(cacheInstall, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [{
        scope: 'user',
        installPath: cacheInstall,
        version: SOURCE_VERSION,
        gitCommitSha: 'a'.repeat(40),
      }],
    },
  });
  writeJson(path.join(home, '.claude', 'settings.json'), {
    enabledPlugins: { 'dhpk@dhpk': true },
  });

  const res = runInstallCli([
    'claude', 'status', '--project-root', project, '--offline', '--json',
  ], { home, codexHome, binDir, env: { DHPK_TEST_PROBE_MARKER: marker } });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(fs.existsSync(marker), false, '--offline must not invoke claude CLI');
  const report = parseJson(res, 'claude offline');
  const claude = report.surfaces.claude;
  assert.strictEqual(claude.installed, true);
  assert.strictEqual(claude.enabled, true);
  assert.strictEqual(claude.cli.text.status, 'NOT_RUN');
  assert.strictEqual(claude.cli.json.status, 'NOT_RUN');
  assert.strictEqual(claude.discovery.live.verdict, 'NOT_RUN');
  assert.strictEqual(claude.scopes.user.installedVersion, SOURCE_VERSION);
  assert.strictEqual(claude.scopes.user.sourceSha, 'a'.repeat(40));
  assert.strictEqual(claude.scopes.user.enabled, true);
});

test('claude status compares plain-text plugin list vs JSON vs registry and emits VERSION_DRIFT and SOURCE_MISMATCH with dual raw evidence', () => {
  const { root, project, home, codexHome, binDir } = setupCleanEnv('claude-dual-drift');
  writeStub(binDir, 'claude', CLAUDE_DUAL_STUB);
  const cachePath = path.join(home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', '0.0.1');
  const folderPath = path.join(root, 'folder-checkout', 'dist', 'claude-marketplace', 'package');
  const textOtherPath = path.join(root, 'other-folder', 'package');
  writeJson(path.join(cachePath, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '0.0.1' });
  writeJson(path.join(folderPath, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  writeJson(path.join(textOtherPath, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });

  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [{
        scope: 'project',
        projectPath: project,
        installPath: cachePath,
        version: '0.0.1',
        gitCommitSha: 'b'.repeat(40),
      }],
    },
  });
  writeJson(path.join(project, '.claude', 'settings.json'), {
    enabledPlugins: { 'dhpk@dhpk': true },
  });

  const textFile = path.join(root, 'claude-text.txt');
  writeFile(textFile, [
    'Installed plugins:',
    '',
    '  \u276f dhpk@dhpk',
    `    Version: ${SOURCE_VERSION}`,
    `    Read from: ${textOtherPath}`,
    '    Scope: project',
    '    Status: \u2714 enabled',
    '',
  ].join('\n'));

  const jsonFile = path.join(root, 'claude-json.json');
  writeJson(jsonFile, [
    {
      id: 'dhpk@dhpk',
      version: '0.0.1',
      scope: 'project',
      enabled: true,
      installPath: cachePath,
      readFromFolder: folderPath,
      folderVersion: SOURCE_VERSION,
      projectPath: project,
    },
  ]);

  const defaultRes = runInstallCli([
    'claude', 'status', '--project-root', project, '--json',
  ], {
    home,
    codexHome,
    binDir,
    env: {
      DHPK_TEST_CLAUDE_TEXT_FILE: textFile,
      DHPK_TEST_CLAUDE_JSON_FILE: jsonFile,
    },
  });
  assert.strictEqual(defaultRes.status, 0, 'default mode exits 0 even on drift');
  const report = parseJson(defaultRes, 'claude dual drift');
  const claude = report.surfaces.claude;
  const versionDiag = claude.diagnostics.find((d) => d.code === 'VERSION_DRIFT');
  const sourceDiag = claude.diagnostics.find((d) => d.code === 'SOURCE_MISMATCH');
  assert.ok(versionDiag, `expected VERSION_DRIFT in ${JSON.stringify(claude.diagnostics)}`);
  assert.ok(sourceDiag, `expected SOURCE_MISMATCH in ${JSON.stringify(claude.diagnostics)}`);
  const versionText = (versionDiag.remediation || []).map((entry) => entry.summary).join('\n');
  assert.match(versionText, /dhpk cannot update Claude Code plugin state/);
  assert.match(versionText, /\/plugin marketplace update dhpk/);
  assert.doesNotMatch(versionText, /cannot refresh or remove Cursor's marketplace cache/);
  assert.ok(versionDiag.evidence && versionDiag.evidence.text && versionDiag.evidence.json, 'VERSION_DRIFT must include both raw evidence blocks');
  assert.match(versionDiag.evidence.text.raw, new RegExp(SOURCE_VERSION.replace(/\./g, '\\.')));
  assert.strictEqual(versionDiag.evidence.json.raw.version, '0.0.1');
  assert.ok(sourceDiag.evidence && sourceDiag.evidence.text && sourceDiag.evidence.json, 'SOURCE_MISMATCH must include both raw evidence blocks');
  assert.match(sourceDiag.evidence.text.raw, /other-folder/);
  assert.strictEqual(sourceDiag.evidence.json.raw.readFromFolder, folderPath);

  const strictRes = runInstallCli([
    'claude', 'status', '--project-root', project, '--strict', '--json',
  ], {
    home,
    codexHome,
    binDir,
    env: {
      DHPK_TEST_CLAUDE_TEXT_FILE: textFile,
      DHPK_TEST_CLAUDE_JSON_FILE: jsonFile,
    },
  });
  assert.strictEqual(strictRes.status, 1, 'strict exits 1 on VERSION_DRIFT / SOURCE_MISMATCH');

  // Human output must also show both raw blocks and the explicit diagnostics
  const humanRes = runInstallCli([
    'claude', 'status', '--project-root', project,
  ], {
    home,
    codexHome,
    binDir,
    env: {
      DHPK_TEST_CLAUDE_TEXT_FILE: textFile,
      DHPK_TEST_CLAUDE_JSON_FILE: jsonFile,
    },
  });
  assert.strictEqual(humanRes.status, 0);
  assert.match(humanRes.stdout, /VERSION_DRIFT/);
  assert.match(humanRes.stdout, /SOURCE_MISMATCH/);
  assert.match(humanRes.stdout, /other-folder/);
  assert.match(humanRes.stdout, /folder-checkout/);
});

test('Claude diagnostics and top-level discovery use the same observation within one status request', () => {
  const { root, project, home, codexHome, binDir } = setupCleanEnv('claude-discovery-snapshot');
  writeStub(binDir, 'claude', CLAUDE_DUAL_STUB);
  writeSkill(path.join(project, '.claude', 'skills'), 'flow-guide');
  const userSkills = path.join(home, '.claude', 'skills');
  fs.mkdirSync(userSkills, { recursive: true });
  const incoming = writeSkill(path.join(root, 'incoming'), 'flow-guide');
  const args = ['claude', 'status', '--project-root', project, '--json'];
  const result = runInstallCli(args, {
    home, codexHome, binDir, env: { DHPK_TEST_CLAUDE_SKILL_TO_ACTIVATE: incoming },
  });
  const report = parseJson(result, 'status while user skills change');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(userSkills, 'flow-guide', 'SKILL.md')));
  assert.ok(!report.surfaces.claude.diagnostics.some(({ code }) => code === 'DUPLICATE_DISCOVERY'));
  assert.strictEqual(report.discovery.hosts.claude.baseline.verdict, 'PASS');

  const next = parseJson(runInstallCli([...args, '--offline'], { home, codexHome, binDir }), 'next status');
  assert.strictEqual(next.discovery.hosts.claude.baseline.verdict, 'DUPLICATE');
  assert.ok(next.surfaces.claude.diagnostics.some(({ code }) => code === 'DUPLICATE_DISCOVERY'));
});

test('claude status reports shared caches, version pins, Asset Receipt status, broken links, legacy migrated links, and duplicates', () => {
  const { root, project, home, codexHome } = setupCleanEnv('claude-checks');
  // 1. Stale shared cache
  writeJson(path.join(home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', '0.0.1', '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '0.0.1' });
  // 2. Incompatible version pin
  writeJson(path.join(project, '.claude', 'dhpk-versions.json'), {
    verified: [{ range: '0.0.1', note: 'pinned old' }],
    incompatible: [{ range: SOURCE_VERSION, note: 'blocked by pin' }],
  });
  // 3. Asset receipt (#1585) with a modified file (drift)
  const assetTarget = path.join(project, '.claude', 'dhpk');
  writeFile(path.join(assetTarget, 'hooks', 'hooks.json'), '{"modified":true}\n');
  writeJson(path.join(assetTarget, '.dhpk-asset-receipt.json'), {
    schema: 'dhpk.asset-receipt.v1',
    source_version: '0.0.1',
    entries: [
      { anchor: 'target', path: 'hooks/hooks.json', sha256: '0'.repeat(64), source_version: '0.0.1' },
    ],
  });
  // 4. Broken symlink and legacy migrated link (generated/ and plugins/)
  fs.mkdirSync(path.join(project, '.claude', 'skills'), { recursive: true });
  fs.symlinkSync(path.join(root, 'missing-target'), path.join(project, '.claude', 'skills', 'broken-skill'));
  const legacyTarget = path.join(root, 'generated', 'skills', 'flow-guide');
  writeSkill(path.join(root, 'generated', 'skills'), 'flow-guide');
  fs.symlinkSync(legacyTarget, path.join(project, '.claude', 'skills', 'flow-guide'));
  // Same-name skill in the user Claude skills as well (a different physical directory)
  writeSkill(path.join(home, '.claude', 'skills'), 'flow-guide');

  const res = runInstallCli([
    'claude', 'status', '--project-root', project, '--offline', '--strict', '--json',
  ], { home, codexHome });
  assert.strictEqual(res.status, 1, `strict should exit 1 on drift/links/pins/duplicates\n${res.stdout}\n${res.stderr}`);
  const report = parseJson(res, 'claude checks');
  const claude = report.surfaces.claude;
  const codes = new Set(claude.diagnostics.map((d) => d.code));
  assert.ok(codes.has('CACHE_DRIFT'), `expected CACHE_DRIFT in ${[...codes]}`);
  const claudeCache = claude.diagnostics.find((d) => d.code === 'CACHE_DRIFT');
  assert.match(claudeCache.message, /^Stale Claude plugin cache dhpk@0\.0\.1 at /);
  assert.doesNotMatch(claudeCache.message, /alongside project skills/);
  const claudeCacheText = claude.remediation.map((entry) => entry.summary).join('\n');
  assert.match(claudeCacheText, /dhpk cannot update Claude Code plugin state/);
  assert.doesNotMatch(claudeCacheText, /cannot refresh or remove Cursor's marketplace cache/);
  assert.ok(codes.has('VERSION_PIN_MISMATCH'), `expected VERSION_PIN_MISMATCH in ${[...codes]}`);
  assert.ok(codes.has('BROKEN_LINK'), `expected BROKEN_LINK in ${[...codes]}`);
  assert.ok(codes.has('LEGACY_MIGRATED_LINK'), `expected LEGACY_MIGRATED_LINK in ${[...codes]}`);
  assert.ok(codes.has('DUPLICATE_DISCOVERY'), `expected DUPLICATE_DISCOVERY in ${[...codes]}`);
  assert.strictEqual(report.assetReceipt.present, true);
  assert.strictEqual(report.assetReceipt.valid, true);
  assert.strictEqual(report.assetReceipt.state, 'STALE');
  assert.strictEqual(report.assetReceipt.sourceVersion, '0.0.1');
  assert.strictEqual(claude.discovery.baseline.verdict, 'DUPLICATE');
});

test('status reports unchanged target-parent assets and edited receipt-owned assets per path', () => {
  const { root, project, home, codexHome } = setupCleanEnv('asset-entry-status');
  const assetTarget = path.join(project, '.claude', 'dhpk');
  const rulesPath = 'rules/dhpk-overrides.md';
  const rules = '# project rules\n';
  const digest = createHash('sha256').update(rules).digest('hex');
  writeFile(path.join(project, '.claude', rulesPath), rules);
  writeJson(path.join(assetTarget, '.dhpk-asset-receipt.json'), {
    schema: 'dhpk.asset-receipt.v1',
    source_version: SOURCE_VERSION,
    entries: [{ anchor: 'target-parent', path: rulesPath, sha256: digest }],
  });
  const args = ['claude', 'status', '--project-root', project, '--offline', '--strict', '--json'];
  for (const [contents, state, exitCode, classification] of [
    [rules, 'CURRENT', 0, 'unchanged'],
    ['# edited project rules\n', 'STALE', 1, 'user-modified'],
  ]) {
    writeFile(path.join(project, '.claude', rulesPath), contents);
    const before = snapshotTree(root);
    const result = runInstallCli(args, { home, codexHome });
    assert.strictEqual(result.status, exitCode, result.stderr);
    const { assetReceipt } = parseJson(result, 'asset entry');
    assert.strictEqual(assetReceipt.state, state);
    assert.deepStrictEqual(assetReceipt.classifications, [
      { anchor: 'target-parent', path: rulesPath, state: classification },
    ]);
    assert.strictEqual(snapshotTree(root), before);
  }
});

test('strict exits 2 on blocked receipts (boundary blockers, invalid asset receipt, AGY blocked) and probe failures', () => {
  // Case A: codex-sync boundary blocker (0.66.6 receipt missing fingerprint_algorithm)
  {
    const { project, home, codexHome } = setupCleanEnv('blocked-codex');
    writeJson(path.join(project, '.codex', '.dhpk-installed.json'), {
      schema_version: 3,
      plugin_version: '0.66.6', // dhpk:historical-version-fixture
      mode: 'copy',
      state: 'partial',
      entries: {},
    });
    const before = snapshotTree(project);

    const defRes = runInstallCli(['codex-sync', 'status', '--project-root', project, '--offline', '--json'], { home, codexHome });
    assert.strictEqual(defRes.status, 0, defRes.stderr);
    const defReport = parseJson(defRes, 'codex blocked default');
    assert.strictEqual(defReport.surfaces['codex-sync'].state, 'BLOCKED');
    assert.ok(defReport.surfaces['codex-sync'].boundaryBlockers.some((b) => b.reasonCode === 'MISSING_FINGERPRINT_ALGORITHM'));

    const strictRes = runInstallCli(['codex-sync', 'status', '--project-root', project, '--offline', '--strict', '--json'], { home, codexHome });
    assert.strictEqual(strictRes.status, 2, strictRes.stderr);
    assert.strictEqual(snapshotTree(project), before);
  }

  // Case B: invalid Asset Receipt blocks under --strict with exit 2
  {
    const { project, home, codexHome } = setupCleanEnv('blocked-asset');
    writeFile(path.join(project, '.claude', 'dhpk', '.dhpk-asset-receipt.json'), '{not-json');
    const strictRes = runInstallCli(['claude', 'status', '--project-root', project, '--offline', '--strict', '--json'], { home, codexHome });
    assert.strictEqual(strictRes.status, 2, strictRes.stderr);
    const report = parseJson(strictRes, 'invalid asset receipt');
    assert.strictEqual(report.assetReceipt.valid, false);
  }

  // Case C: AGY unowned/foreign checkout blocks under --strict with exit 2
  {
    const { project, home, codexHome } = setupCleanEnv('blocked-agy');
    writeFile(path.join(home, '.gemini', 'antigravity-cli', 'plugins', 'dhpk', 'agents', 'sample.md'), '# unowned\n');
    const strictRes = runInstallCli(['agy-plugin', 'status', '--project-root', project, '--offline', '--strict', '--json'], { home, codexHome });
    assert.strictEqual(strictRes.status, 2, strictRes.stderr);
    const report = parseJson(strictRes, 'agy blocked');
    assert.strictEqual(report.surfaces['agy-plugin'].state, 'BLOCKED');
  }

  // Case D: Claude probe failure exits 0 by default and 2 under --strict
  {
    const { project, home, codexHome, binDir } = setupCleanEnv('probe-fail');
    writeStub(binDir, 'claude', CLAUDE_DUAL_STUB);
    const defRes = runInstallCli(['claude', 'status', '--project-root', project, '--json'], {
      home, codexHome, binDir, env: { DHPK_TEST_CLAUDE_JSON_EXIT: '7' },
    });
    assert.strictEqual(defRes.status, 0, defRes.stderr);
    const strictRes = runInstallCli(['claude', 'status', '--project-root', project, '--strict', '--json'], {
      home, codexHome, binDir, env: { DHPK_TEST_CLAUDE_JSON_EXIT: '7' },
    });
    assert.strictEqual(strictRes.status, 2, strictRes.stderr);
    const report = parseJson(strictRes, 'probe failure');
    assert.ok(report.surfaces.claude.diagnostics.some((d) => d.severity === 'blocked'));
  }

  // Case E: Codex live prompt-input probe failure exits 0 by default and 2 under --strict
  {
    const { project, home, codexHome, binDir } = setupCleanEnv('codex-probe-fail');
    writeStub(binDir, 'codex', CODEX_DUAL_STUB);
    const defRes = runInstallCli(['codex-sync', 'status', '--project-root', project, '--json'], {
      home, codexHome, binDir, env: { DHPK_TEST_CODEX_PROMPT_EXIT: '7' },
    });
    assert.strictEqual(defRes.status, 0, defRes.stderr);
    const strictRes = runInstallCli(['codex-sync', 'status', '--project-root', project, '--strict', '--json'], {
      home, codexHome, binDir, env: { DHPK_TEST_CODEX_PROMPT_EXIT: '7' },
    });
    assert.strictEqual(strictRes.status, 2, strictRes.stderr);
    const report = parseJson(strictRes, 'codex probe failure');
    assert.ok(report.surfaces['codex-sync'].diagnostics.some((d) => d.code === 'CODEX_PROBE_FAILED' && d.severity === 'blocked'));
  }
});

test('cursor status reports hash-cache drift warnings and codex-native reports package + live CLI probe', () => {
  const { root, project, home, codexHome, binDir } = setupCleanEnv('cursor-codex-native');
  writeStub(binDir, 'codex', CODEX_DUAL_STUB);
  const codexPluginFile = path.join(root, 'codex-plugin.json');
  writeJson(codexPluginFile, {
    installed: [{ pluginId: 'dhpk@dhpk', enabled: true, version: '0.0.1' }],
  });
  // Cursor stale hash cache + local symlink pointing to legacy plugins/
  writeJson(path.join(home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'), { name: 'dhpk-agent', version: SOURCE_VERSION });
  writeJson(path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash', '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '0.0.1' });

  const res = runInstallCli([
    'status', '--all', '--project-root', project, '--strict', '--json',
  ], {
    home,
    codexHome,
    binDir,
    env: { DHPK_TEST_CODEX_PLUGIN_FILE: codexPluginFile },
  });
  assert.strictEqual(res.status, 1, `expected exit 1 for cache drift + codex-native version drift\n${res.stdout}\n${res.stderr}`);
  const report = parseJson(res, 'cursor and codex-native');
  const cursorDrift = report.surfaces.cursor.diagnostics.find((d) => d.code === 'CACHE_DRIFT');
  assert.ok(cursorDrift, 'expected CACHE_DRIFT on cursor');
  assert.match(cursorDrift.message, /cache=0\.0\.1/);
  assert.match(cursorDrift.message, /Cursor loads this stale cached marketplace copy alongside project skills, which can cause duplicate skills with mismatched content/);
  const cursorText = report.surfaces.cursor.remediation.map((entry) => `${entry.summary}\n${entry.command || ''}`).join('\n');
  assert.match(cursorText, /dhpk cannot refresh or remove Cursor's marketplace cache \(`~\/\.cursor\/plugins\/cache\/dhpk\/`\)/);
  assert.match(cursorText, /Update or uninstall the `dhpk` marketplace plugin in Cursor's Plugins\/Marketplace UI, then reload or restart Cursor/);
  assert.match(cursorText, /dhpk-install cursor status --project-root /);
  assert.doesNotMatch(cursorText, /\brm\b|\bunlink\b|\brmdir\b/);
  assert.strictEqual(report.surfaces['codex-native'].cli.status, 'ENABLED');
  assert.ok(report.surfaces['codex-native'].diagnostics.some((d) => d.code === 'VERSION_DRIFT'));
});

function cursorCacheFile(home, hash, content) {
  const file = path.join(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', hash, '.claude-plugin', 'plugin.json');
  if (typeof content === 'string') writeFile(file, content);
  else writeJson(file, content);
  return file;
}

function cursorStatus(env, project = env.project, extra = []) {
  return runInstallCli(['cursor', 'status', '--project-root', project, '--json', ...extra], {
    home: env.home,
    codexHome: env.codexHome,
    binDir: env.binDir,
  });
}

test('cursor status emits no CACHE_DRIFT when the marketplace cache is absent', () => {
  const env = setupCleanEnv('cursor-cache-absent');
  const res = cursorStatus(env, env.project, ['--offline']);
  assert.strictEqual(res.status, 0, res.stderr);
  const report = parseJson(res, 'absent cache');
  assert.ok(!report.surfaces.cursor.diagnostics.some((d) => d.code === 'CACHE_DRIFT'));
  assert.deepStrictEqual(report.surfaces.cursor.remediation, []);
  assert.deepStrictEqual(addCursorCacheDriftWarnings({ plugin_version: SOURCE_VERSION }, {}).warnings, []);
});

test('cursor status skips a malformed or versionless marketplace cache', () => {
  const env = setupCleanEnv('cursor-cache-invalid');
  cursorCacheFile(env.home, 'broken', '{not-json');
  cursorCacheFile(env.home, 'no-version', { name: 'dhpk' });
  cursorCacheFile(env.home, 'empty-version', { version: '' });
  cursorCacheFile(env.home, 'numeric-version', { version: 3 });
  const res = cursorStatus(env, env.project, ['--offline']);
  assert.strictEqual(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const report = parseJson(res, 'invalid cache');
  assert.ok(!report.surfaces.cursor.diagnostics.some((d) => d.code === 'CACHE_DRIFT'));
  assert.deepStrictEqual(report.surfaces.cursor.remediation, []);
});

test('cursor CACHE_DRIFT stays read-only when Cursor is unavailable or status is offline', () => {
  const env = setupCleanEnv('cursor-cache-unavailable');
  const marker = path.join(env.root, 'cursor-invoked');
  writeStub(env.binDir, 'cursor', `#!/bin/sh\nprintf invoked >> '${marker}'\nexit 0\n`);
  const manifest = cursorCacheFile(env.home, 'stalehash', { name: 'dhpk', version: '0.0.1' });
  const before = fs.readFileSync(manifest);
  for (const extra of [['--offline'], []]) {
    const res = cursorStatus(env, env.project, extra);
    assert.strictEqual(res.status, 0, `${extra.join(' ')}: ${res.stderr}`);
    const report = parseJson(res, `unavailable ${extra.join(' ') || 'online'}`);
    const drift = report.surfaces.cursor.diagnostics.find((d) => d.code === 'CACHE_DRIFT');
    assert.ok(drift, extra.join(' ') || 'online');
    assert.match(drift.message, /alongside project skills/);
    const text = report.surfaces.cursor.remediation.map((entry) => `${entry.summary}\n${entry.command || ''}`).join('\n');
    assert.match(text, /dhpk cannot refresh or remove Cursor's marketplace cache/);
    assert.match(text, /Plugins\/Marketplace UI/);
    assert.ok(report.surfaces.cursor.remediation.every((entry) => entry.kind === 'manual-inspection'));
    assert.doesNotMatch(text, /\brm\b|\bunlink\b|\brmdir\b/);
    assert.ok(!fs.existsSync(marker), `cursor CLI was invoked for ${extra.join(' ') || 'online'}`);
    assert.deepStrictEqual(fs.readFileSync(manifest), before);
  }
});

test('cursor status treats an untrusted cache version as drift and shell-quotes the project root', () => {
  const env = setupCleanEnv('cursor-cache-untrusted');
  const project = path.join(env.root, "proj'ect");
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const manifest = cursorCacheFile(env.home, 'bad;name', { name: 'dhpk', version: '0.54.0' });
  const before = fs.readFileSync(manifest);
  const res = cursorStatus(env, project, ['--offline']);
  assert.strictEqual(res.status, 0, res.stderr);
  const report = parseJson(res, 'untrusted cache');
  const drift = report.surfaces.cursor.diagnostics.find((d) => d.code === 'CACHE_DRIFT');
  assert.ok(drift);
  assert.match(drift.message, /cache=0\.54\.0/);
  assert.match(drift.message, /alongside project skills, which can cause duplicate skills with mismatched content/);
  assert.ok(drift.affectedPaths.some((item) => item.includes('bad;name')));
  const verify = report.surfaces.cursor.remediation.find((entry) => entry.command);
  assert.strictEqual(
    verify.command,
    `dhpk-install cursor status --project-root '${project.replace(/'/g, `'\\''`)}' --json`,
  );
  assert.ok(report.surfaces.cursor.remediation.every((entry) => !(entry.command || '').includes('bad;name')));
  assert.ok(report.surfaces.cursor.remediation.every((entry) => !(entry.command || '').includes('0.54.0')));
  const parsed = spawnSync('sh', ['-c', `set -- ${verify.command}\nprintf '%s' "$5"`], { encoding: 'utf8' });
  assert.strictEqual(parsed.status, 0, parsed.stderr);
  assert.strictEqual(parsed.stdout, project);
  assert.deepStrictEqual(fs.readFileSync(manifest), before);
});

for (const [surface, hostDir, extension] of [
  ['codex-sync', '.codex', '.toml'],
  ['cursor', '.cursor', '.md'],
]) {
  test(`${surface} status reports each unowned collision as blocked without writes`, () => {
    const { root, project, home, codexHome } = setupCleanEnv(`${surface}-collisions`);
    const cliOptions = { home, codexHome, env: { XDG_STATE_HOME: path.join(root, 'xdg-state') } };
    const install = runInstallCli([surface, 'install', '--project-root', project, '--mode', 'copy', '--json'], cliOptions);
    assert.strictEqual(install.status, 0, install.stderr);

    const agents = path.join(project, hostDir, 'agents');
    const changed = fs.readdirSync(agents).filter((name) => name.endsWith(extension)).sort().slice(0, 2);
    assert.strictEqual(changed.length, 2, 'fixture needs two receipt-owned agents');
    for (const name of changed) fs.appendFileSync(path.join(agents, name), '\n# local edit\n');
    const before = snapshotTree(root);

    const args = [surface, 'status', '--project-root', project, '--offline', '--json'];
    for (const [flags, exitCode] of [[[], 0], [['--strict'], 2]]) {
      const res = runInstallCli([...args, ...flags], cliOptions);
      const report = parseJson(res, `${surface} collisions`).surfaces[surface];
      assert.strictEqual(report.installed, true);
      assert.strictEqual(report.state, 'BLOCKED');
      assert.strictEqual(res.status, exitCode, `${res.stdout}\n${res.stderr}`);
      const blockers = report.boundaryBlockers.filter((blocker) => blocker.reasonCode === 'UNOWNED_COLLISION');
      assert.deepStrictEqual(blockers.flatMap((blocker) => blocker.affectedPaths).sort(),
        changed.map((name) => `${hostDir}/agents/${name}`));
      assert.ok(blockers.every((blocker) => blocker.remediation.some((item) => item.kind === 'adopt')));
    }
    assert.strictEqual(snapshotTree(root), before, 'status must leave project, home and Install History untouched');
  });
}

test('agent-plugin status records the selected version manifest in JSON and text', () => {
  const { home, codexHome, projectRoot, binDir } = setupCleanEnv('agent-version-source');
  const preferred = path.join(home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json');
  const fallback = path.join(home, '.agents', 'plugins', 'dhpk-agent', 'plugin.json');
  const options = { home, codexHome, binDir };
  const flags = ['--project-root', projectRoot, '--offline', '--strict'];
  const single = ['agent-plugin', 'status', ...flags];
  writeJson(fallback, { version: '0.82.0' });
  for (const scenario of [
    { local: JSON.stringify({ version: SOURCE_VERSION }), version: SOURCE_VERSION, path: preferred, fallback: false, state: 'CURRENT', exit: 0 },
    { local: '{}', version: '0.82.0', path: fallback, fallback: true, state: 'DRIFT', exit: 1 },
    { local: '{', version: '0.82.0', path: fallback, fallback: true, state: 'DRIFT', exit: 1 },
  ]) {
    writeFile(preferred, scenario.local);
    const before = snapshotTree(home);
    for (const args of [single, ['status', '--all', ...flags]]) {
      const result = runInstallCli([...args, '--json'], options);
      const surface = parseJson(result, 'agent-plugin version source').surfaces['agent-plugin'];
      assert.equal(result.status, scenario.exit, result.stderr);
      assert.equal(surface.state, scenario.state);
      assert.equal(surface.scopes.user.installedVersion, scenario.version);
      assert.equal(surface.scopes.user.resolvedPath, fs.realpathSync(path.dirname(preferred)));
      assert.deepEqual(surface.scopes.user.versionSource, { manifestPath: fs.realpathSync(scenario.path), fallback: scenario.fallback });
    }
    const human = runInstallCli(single, options);
    assert.ok(human.stdout.includes(`version-manifest=${fs.realpathSync(scenario.path)}`));
    assert.equal(human.stdout.includes('Cursor-local manifest supplied no version'), scenario.fallback);
    assert.deepEqual(snapshotTree(home), before);
  }
  writeJson(fallback, {});
  const result = runInstallCli([...single, '--json'], options);
  const { user } = parseJson(result, 'no version source').surfaces['agent-plugin'].scopes;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(user.installedVersion, null);
  assert.equal(user.versionSource, null);
});

test('status performs zero filesystem writes (including install-history) on installed codex-sync and cursor projects', () => {
  const { root, project, home, codexHome } = setupCleanEnv('installed-zero-writes');
  const xdgStateHome = path.join(root, 'xdg-state');
  const historyFile = path.join(xdgStateHome, 'dhpk', 'install-history.jsonl');
  const cliOptions = { home, codexHome, env: { XDG_STATE_HOME: xdgStateHome } };
  for (const host of ['codex-sync', 'cursor']) {
    const install = runInstallCli([host, 'install', '--project-root', project, '--mode', 'copy', '--json'], cliOptions);
    assert.strictEqual(install.status, 0, `${host} install: ${install.stderr}`);
  }

  const historyAfterInstall = fs.readFileSync(historyFile, 'utf8');
  const beforeRoot = snapshotTree(root);

  for (const args of [
    ['status', '--all', '--project-root', project, '--offline', '--json'],
    ['codex-sync', 'status', '--project-root', project, '--offline', '--json'],
    ['cursor', 'status', '--project-root', project, '--offline', '--json'],
  ]) {
    const res = runInstallCli(args, cliOptions);
    assert.strictEqual(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    assert.strictEqual(res.stderr, '', `${args.join(' ')} unexpected stderr: ${res.stderr}`);
  }

  assert.strictEqual(fs.readFileSync(historyFile, 'utf8'), historyAfterInstall, 'status must not append install-history');
  assert.strictEqual(snapshotTree(root), beforeRoot, 'status must perform zero filesystem writes across project, home, and XDG_STATE_HOME');
});

test('status reuses receipt-recorded additive skill selections for Cursor and Codex Sync', () => {
  const { root, project, home, codexHome } = setupCleanEnv('receipt-selection');
  const cliOptions = { home, codexHome, env: { XDG_STATE_HOME: path.join(root, 'xdg-state') } };
  const selections = [
    ['codex-sync', 'merge-prep'],
    ['cursor', 'harness-setup'],
  ];
  for (const [surface, skill] of selections) {
    const install = runInstallCli([
      surface, 'install', '--project-root', project, '--mode', 'copy', '--offline', '--yes', '--json', '--skill', skill,
    ], cliOptions);
    assert.strictEqual(install.status, 0, `${surface} install: ${install.stderr}`);

    const status = runInstallCli([
      surface, 'status', '--project-root', project, '--mode', 'copy', '--offline', '--strict', '--json',
    ], cliOptions);
    assert.strictEqual(status.status, 0, `${surface} status: ${status.stderr}\n${status.stdout}`);
    const report = parseJson(status, `${surface} receipt selection`).surfaces[surface];
    assert.strictEqual(report.state, 'CURRENT');
    assert.ok(!report.diagnostics.some((diagnostic) => diagnostic.code === 'SURFACE_STALE'));
    if (surface === 'cursor') assert.ok(!report.diagnostics.some((diagnostic) => diagnostic.code === 'UNMET_SKILL_DEPENDENCY'));
  }
});

test('status reads historical shared bindings when hostBindings is absent', () => {
  const { root, project, home, codexHome } = setupCleanEnv('historical-bindings');
  const cliOptions = { home, codexHome, env: { XDG_STATE_HOME: path.join(root, 'xdg-state') } };
  const install = runInstallCli([
    'codex-sync', 'install', '--project-root', project, '--mode', 'copy', '--offline', '--yes', '--json', '--skill', 'merge-prep',
  ], cliOptions);
  assert.strictEqual(install.status, 0, `${install.stderr}\n${install.stdout}`);
  const sharedReceiptPath = path.join(project, '.agents', '.dhpk-installed.json');
  const sharedReceipt = JSON.parse(fs.readFileSync(sharedReceiptPath, 'utf8'));
  sharedReceipt.bindings = sharedReceipt.hostBindings;
  delete sharedReceipt.hostBindings;
  writeJson(sharedReceiptPath, sharedReceipt);
  const status = runInstallCli([
    'codex-sync', 'status', '--project-root', project, '--mode', 'copy', '--offline', '--strict', '--json',
  ], cliOptions);
  // The update refuses this ledger, so status reports that refusal.
  assert.strictEqual(status.status, 2, `${status.stderr}\n${status.stdout}`);
  const surface = parseJson(status, 'historical bindings').surfaces['codex-sync'];
  assert.strictEqual(surface.state, 'BLOCKED');
  const refusal = surface.diagnostics.find((diagnostic) => diagnostic.code === 'INVALID_RECEIPT');
  assert.ok(refusal?.remediation.length > 0, JSON.stringify(surface.diagnostics));
});

test('Cursor status explains expected dependency exclusions and the supported opt-in', () => {
  const { root, project, home, codexHome } = setupCleanEnv('cursor-exclusion-notice');
  const cliOptions = { home, codexHome, env: { XDG_STATE_HOME: path.join(root, 'xdg-state') } };
  const install = runInstallCli([
    'cursor', 'install', '--project-root', project, '--mode', 'copy', '--offline', '--yes', '--json',
  ], cliOptions);
  assert.strictEqual(install.status, 0, `${install.stderr}\n${install.stdout}`);
  const status = runInstallCli([
    'cursor', 'status', '--project-root', project, '--mode', 'copy', '--offline', '--strict', '--json',
  ], cliOptions);
  assert.strictEqual(status.status, 0, `${status.stderr}\n${status.stdout}`);
  const report = parseJson(status, 'cursor exclusion notice').surfaces.cursor;
  assert.strictEqual(report.state, 'CURRENT');
  const notice = report.diagnostics.find((diagnostic) => diagnostic.code === 'UNMET_SKILL_DEPENDENCY');
  assert.ok(notice, JSON.stringify(report.diagnostics));
  assert.deepStrictEqual(notice.missingSkills, ['harness-setup']);
  assert.match(notice.message, /harness-reviser/);
  assert.match(notice.message, /--skill harness-setup/);
});

test('status and plan agree on receipt-only selection drift for an installed overlay', () => {
  const { root, project, home, codexHome } = setupCleanEnv('receipt-only-drift');
  const cliOptions = { home, codexHome, env: { XDG_STATE_HOME: path.join(root, 'xdg-state') } };
  const install = runInstallCli([
    'cursor', 'install', '--project-root', project, '--mode', 'copy', '--offline', '--yes', '--json', '--skill', 'harness-setup',
  ], cliOptions);
  assert.strictEqual(install.status, 0, `${install.stderr}\n${install.stdout}`);
  const planArgs = ['cursor', 'plan', '--project-root', project, '--mode', 'copy', '--offline', '--json', '--skill', 'harness-setup'];
  const initialPlan = parseJson(runInstallCli(planArgs, cliOptions), 'unchanged plan');
  assert.strictEqual(initialPlan.plan.state, 'current');
  const receiptPath = path.join(project, '.cursor', '.dhpk-installed.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  receipt.selectionFingerprint = 'receipt-only-drift';
  writeJson(receiptPath, receipt);
  const projectFingerprint = () => createHash('sha256').update(snapshotTree(project)).digest('hex');
  const before = projectFingerprint();
  const plan = parseJson(runInstallCli(planArgs, cliOptions), 'drifted plan');
  assert.strictEqual(plan.plan.state, 'stale');
  assert.ok(plan.plan.reasons.includes('receipt capability selection fingerprint differs from the current selection'));
  const status = runInstallCli([
    'cursor', 'status', '--project-root', project, '--mode', 'copy', '--offline', '--strict', '--json',
  ], cliOptions);
  assert.strictEqual(status.status, 1, `${status.stderr}\n${status.stdout}`);
  const report = parseJson(status, 'receipt-only drift').surfaces.cursor;
  assert.ok(report.diagnostics.some((diagnostic) => diagnostic.code === 'SURFACE_STALE'));
  assert.strictEqual(report.scopes.project.receipt.state, plan.plan.state);
  assert.strictEqual(projectFingerprint(), before);
});

function createMinimalSourceFixture(rootDir, skillName = 'flow-drive') {
  writeJson(path.join(rootDir, 'package.json'), { name: 'dhpk', version: SOURCE_VERSION });
  writeJson(path.join(rootDir, 'manifests', 'distribution-inventory.json'), {
    skills: [{ id: skillName, name: skillName }],
  });
  writeJson(path.join(rootDir, 'manifests', 'profile-projection-sets.json'), {
    profiles: { common: { 'codex-sync': [skillName] } },
  });
  writeSkill(path.join(rootDir, 'skills'), skillName);
}

test('testCodexSyncStatus_canonicalCheckoutOverlap_emitsNoticeAndExitsZeroStrict', () => {
  const { root, home, codexHome } = setupCleanEnv('codex-sync-canonical-overlap');
  const sourceRoot = path.join(root, 'dhpk-source');
  createMinimalSourceFixture(sourceRoot, 'flow-drive');
  writeSkill(path.join(sourceRoot, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(sourceRoot, '.codex', 'skills'), 'flow-drive');

  const report = inspectStatus({
    request: {
      surface: 'codex-sync',
      action: 'status',
      all: false,
      offline: true,
      strict: true,
      json: true,
      projectRoot: sourceRoot,
    },
    root: sourceRoot,
    inventory: { skills: [{ id: 'flow-drive', name: 'flow-drive' }] },
    profiles: { profiles: { common: { 'codex-sync': ['flow-drive'] } } },
    sourceVersion: SOURCE_VERSION,
    env: { HOME: home, CODEX_HOME: codexHome },
  });

  const surface = report.surfaces['codex-sync'];
  assert.strictEqual(report.exitCode, 0, JSON.stringify(surface.diagnostics));
  assert.notStrictEqual(surface.state, 'STALE');
  assert.notStrictEqual(surface.state, 'DRIFT');
  assert.strictEqual(report.summary.verdict, 'ABSENT');
  assert.deepStrictEqual(report.summary.driftReasons, []);
  assert.deepStrictEqual(report.summary.blockedReasons, []);
  assert.strictEqual(surface.diagnostics.some((d) => d.code === 'DUPLICATE_DISCOVERY'), false);
  const notices = surface.diagnostics.filter((d) => d.severity === 'notice');
  assert.strictEqual(notices.length, 1, JSON.stringify(surface.diagnostics));
  assert.strictEqual(notices[0].code, 'CANONICAL_CHECKOUT_OVERLAP');
  assert.match(notices[0].message, /canonical.*source checkout/i);
  assert.match(notices[0].message, /confined to the checkout's own skill trees/);
});

test('testCodexSyncStatus_nonOverlappingConsumerDuplicate_reportsDuplicateDiscoveryDrift', () => {
  const { root, project, home, codexHome } = setupCleanEnv('codex-sync-consumer-dup');
  const sourceRoot = path.join(root, 'dhpk-source');
  createMinimalSourceFixture(sourceRoot, 'flow-drive');
  writeSkill(path.join(project, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(project, '.codex', 'skills'), 'flow-drive');

  const report = inspectStatus({
    request: {
      surface: 'codex-sync',
      action: 'status',
      all: false,
      offline: true,
      strict: true,
      json: true,
      projectRoot: project,
    },
    root: sourceRoot,
    inventory: { skills: [{ id: 'flow-drive', name: 'flow-drive' }] },
    profiles: { profiles: { common: { 'codex-sync': ['flow-drive'] } } },
    sourceVersion: SOURCE_VERSION,
    env: { HOME: home, CODEX_HOME: codexHome },
  });

  const surface = report.surfaces['codex-sync'];
  assert.strictEqual(report.exitCode, 1);
  assert.strictEqual(surface.state, 'STALE');
  assert.strictEqual(report.summary.verdict, 'DRIFT');
  assert.ok(surface.diagnostics.some((d) => d.code === 'DUPLICATE_DISCOVERY' && d.severity === 'drift'));
  assert.strictEqual(surface.diagnostics.some((d) => d.code === 'CANONICAL_CHECKOUT_OVERLAP'), false);
});

test('testCodexSyncStatus_canonicalCheckoutPlusUserAgentsDuplicate_reportsDuplicateDiscoveryDrift', () => {
  const { root, home, codexHome } = setupCleanEnv('codex-sync-canonical-plus-user-agents');
  const sourceRoot = path.join(root, 'dhpk-source');
  createMinimalSourceFixture(sourceRoot, 'flow-drive');
  writeSkill(path.join(sourceRoot, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(sourceRoot, '.codex', 'skills'), 'flow-drive');
  writeSkill(path.join(home, '.agents', 'skills'), 'flow-drive');

  const report = inspectStatus({
    request: {
      surface: 'codex-sync',
      action: 'status',
      all: false,
      offline: true,
      strict: true,
      json: true,
      projectRoot: sourceRoot,
    },
    root: sourceRoot,
    inventory: { skills: [{ id: 'flow-drive', name: 'flow-drive' }] },
    profiles: { profiles: { common: { 'codex-sync': ['flow-drive'] } } },
    sourceVersion: SOURCE_VERSION,
    env: { HOME: home, CODEX_HOME: codexHome },
  });

  const surface = report.surfaces['codex-sync'];
  assert.strictEqual(report.exitCode, 1, JSON.stringify(surface.diagnostics));
  assert.strictEqual(report.summary.verdict, 'DRIFT');
  assert.ok(surface.diagnostics.some((d) => d.code === 'DUPLICATE_DISCOVERY' && d.severity === 'drift'));
});

test('testCodexSyncStatus_canonicalCheckoutProjectAgentsPlusUserCodex_reportsDuplicateDiscoveryDrift', () => {
  const { root, home, codexHome } = setupCleanEnv('codex-sync-canonical-plus-user-codex');
  const sourceRoot = path.join(root, 'dhpk-source');
  createMinimalSourceFixture(sourceRoot, 'flow-drive');
  writeSkill(path.join(sourceRoot, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(codexHome, 'skills'), 'flow-drive');

  const report = inspectStatus({
    request: {
      surface: 'codex-sync',
      action: 'status',
      all: false,
      offline: true,
      strict: true,
      json: true,
      projectRoot: sourceRoot,
    },
    root: sourceRoot,
    inventory: { skills: [{ id: 'flow-drive', name: 'flow-drive' }] },
    profiles: { profiles: { common: { 'codex-sync': ['flow-drive'] } } },
    sourceVersion: SOURCE_VERSION,
    env: { HOME: home, CODEX_HOME: codexHome },
  });

  const surface = report.surfaces['codex-sync'];
  assert.strictEqual(report.exitCode, 1, JSON.stringify(surface.diagnostics));
  assert.strictEqual(report.summary.verdict, 'DRIFT');
  assert.ok(surface.diagnostics.some((d) => d.code === 'DUPLICATE_DISCOVERY' && d.severity === 'drift'));
});

test('testCodexSyncStatus_canonicalCheckoutSymlinkedProjectAgentsToUserScope_reportsDuplicateDiscoveryDrift', () => {
  const { root, home, codexHome } = setupCleanEnv('codex-sync-canonical-symlink-user');
  const sourceRoot = path.join(root, 'dhpk-source');
  createMinimalSourceFixture(sourceRoot, 'flow-drive');
  const userAgentsSkills = path.join(home, '.agents', 'skills');
  writeSkill(userAgentsSkills, 'flow-drive');
  fs.mkdirSync(path.join(sourceRoot, '.agents'), { recursive: true });
  fs.symlinkSync(userAgentsSkills, path.join(sourceRoot, '.agents', 'skills'));

  const report = inspectStatus({
    request: {
      surface: 'codex-sync',
      action: 'status',
      all: false,
      offline: true,
      strict: true,
      json: true,
      projectRoot: sourceRoot,
    },
    root: sourceRoot,
    inventory: { skills: [{ id: 'flow-drive', name: 'flow-drive' }] },
    profiles: { profiles: { common: { 'codex-sync': ['flow-drive'] } } },
    sourceVersion: SOURCE_VERSION,
    env: { HOME: home, CODEX_HOME: codexHome },
  });

  const surface = report.surfaces['codex-sync'];
  assert.strictEqual(report.exitCode, 1, JSON.stringify(surface.diagnostics));
  assert.strictEqual(report.summary.verdict, 'DRIFT');
  assert.ok(surface.diagnostics.some((d) => d.code === 'DUPLICATE_DISCOVERY' && d.severity === 'drift'));
});

test('testCodexSyncStatus_parentOfSourceRootWithDuplicate_reportsDriftWithoutOverlapNotice', () => {
  const { root, home, codexHome } = setupCleanEnv('codex-sync-parent-of-source');
  const parentProject = path.join(root, 'workspace');
  const sourceRoot = path.join(parentProject, 'dhpk-source');
  createMinimalSourceFixture(sourceRoot, 'flow-drive');
  writeSkill(path.join(parentProject, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(parentProject, '.codex', 'skills'), 'flow-drive');

  const report = inspectStatus({
    request: {
      surface: 'codex-sync',
      action: 'status',
      all: false,
      offline: true,
      strict: true,
      json: true,
      projectRoot: parentProject,
    },
    root: sourceRoot,
    inventory: { skills: [{ id: 'flow-drive', name: 'flow-drive' }] },
    profiles: { profiles: { common: { 'codex-sync': ['flow-drive'] } } },
    sourceVersion: SOURCE_VERSION,
    env: { HOME: home, CODEX_HOME: codexHome },
  });

  const surface = report.surfaces['codex-sync'];
  assert.strictEqual(report.exitCode, 1, JSON.stringify(surface.diagnostics));
  assert.strictEqual(report.summary.verdict, 'DRIFT');
  assert.ok(surface.diagnostics.some((d) => d.code === 'DUPLICATE_DISCOVERY' && d.severity === 'drift'));
  assert.strictEqual(surface.diagnostics.some((d) => d.code === 'CANONICAL_CHECKOUT_OVERLAP'), false);
});

run('dhpk-install-status');
