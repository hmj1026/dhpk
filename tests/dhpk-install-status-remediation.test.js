'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { pluginFixture, generate, writeSkill } = require('./_lib/claude-plugin-fixture');
const { setup: setupPrintedCommands, runCli, setup: setupQueryIdentity } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/snapshot-tree');
const {
  AGY_BLOCKED_CLASSIFICATIONS,
  DOC_SECTIONS,
  REMEDIATION_BY_CODE,
  WARNING_ONLY_CODES,
  completeSurfaceRemediation,
} = require('../scripts/lib/dhpk-install-status-remediation');
const { ALL_SURFACES } = require('../scripts/lib/dhpk-install-surfaces');
const { nativeRemediation, nativeUpdateRemediation } = require('../scripts/lib/retired-install-routes');
const lifecycle = require('../scripts/lib/dhpk-install-lifecycle');
const { createHostQueryCache } = require('../scripts/lib/dhpk-install-lifecycle');

// --- status remediation ---

// Remediation contract for `dhpk-install status` (#1620): every drift or
// blocked diagnostic leaves its surface with at least one entry that names a
// next step, and a status diagnostic code cannot ship without a mapping.

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
// The status sources that emit diagnostic codes.
const STATUS_SOURCE = ['dhpk-install-status.js', 'dhpk-install-status-grok.js', 'shared-projection-status.js']
  .map((name) => fs.readFileSync(path.join(ROOT, 'scripts', 'lib', name), 'utf8'))
  .join('\n');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PROJECT = '/tmp/dhpk-remediation-project';

function emittedCodes() {
  const codes = new Set(AGY_BLOCKED_CLASSIFICATIONS);
  for (const [, expression] of STATUS_SOURCE.matchAll(/^\s*code: (.*),$/gm)) {
    for (const [, code] of expression.matchAll(/'([A-Z][A-Z0-9_]+)'/g)) codes.add(code);
  }
  return codes;
}

function diag(code, surface, extra = {}) {
  return { surface, scope: 'project', code, severity: 'drift', message: `${code} on ${surface}`, affectedPaths: [`${PROJECT}/affected`], ...extra };
}

function completed(surface, diagnostics, remediation = []) {
  return completeSurfaceRemediation({ surface, state: 'DRIFT', diagnostics, remediation }, { projectRoot: PROJECT, root: ROOT });
}

function githubSlug(heading) {
  return heading.toLowerCase().replace(/`/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
}

function docAnchors(file) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const ids = [...text.matchAll(/<a id="([^"]+)">/g)].map((match) => match[1]);
  const headings = [...text.matchAll(/^#{1,6} (.+)$/gm)].map((match) => githubSlug(match[1]));
  return new Set([...ids, ...headings]);
}

// The native steps of the retired surfaces, as status prints them.
const NATIVE_COMMANDS = [...nativeRemediation('agy-plugin'), nativeUpdateRemediation('agy-plugin')]
  .map((entry) => entry.command);

function assertSupportedCommand(command) {
  const tokens = command.split(' ');
  if (NATIVE_COMMANDS.includes(command)) return;
  if (tokens[0] === 'dhpk-install') {
    const [, surface, action] = tokens;
    assert.ok(ALL_SURFACES.includes(surface), command);
    assert.ok(['status', 'plan'].includes(action), `not an enabled action: ${command}`);
    assert.ok(!/\bclaude (update|install|uninstall|rollback)\b/.test(command), command);
    return;
  }
  if (['node', 'bash'].includes(tokens[0])) {
    const script = tokens[1].replace(/'/g, '');
    assert.ok(fs.existsSync(script), `script does not exist: ${script}`);
    return;
  }
  assert.ok(/^(claude plugin list|codex plugin list --json|codex plugin remove dhpk@dhpk|codex plugin marketplace upgrade dhpk|codex debug prompt-input)/.test(command), command);
}

test('guard: every status diagnostic code has a remediation mapping or is warning-only', () => {
  const missing = [...emittedCodes()].filter((code) => !REMEDIATION_BY_CODE[code] && !WARNING_ONLY_CODES.includes(code));
  assert.deepStrictEqual(missing, [], `status emits codes with no remediation mapping: ${missing.join(', ')}`);
});

test('guard: the mapping has no entry for a code status never emits', () => {
  const emitted = emittedCodes();
  const stale = Object.keys(REMEDIATION_BY_CODE).filter((code) => !emitted.has(code));
  assert.deepStrictEqual(stale, []);
});

test('every documentation section a remediation entry points to exists', () => {
  for (const [name, section] of Object.entries(DOC_SECTIONS)) {
    assert.ok(docAnchors(section.file).has(section.anchor), `${name}: ${section.file}#${section.anchor} does not exist`);
  }
});

test('each mapped code yields a non-empty, supported remediation on every surface for both drift and blocked', () => {
  for (const surface of ALL_SURFACES) {
    for (const code of Object.keys(REMEDIATION_BY_CODE)) {
      for (const severity of ['drift', 'blocked']) {
        const { remediation } = completed(surface, [diag(code, surface, { severity })]);
        assert.ok(remediation.length > 0, `${surface} ${code} ${severity}`);
        for (const entry of remediation) {
          assert.ok(entry.kind && entry.summary, JSON.stringify(entry));
          assert.ok(entry.command !== null || /\bdocs\/[\w.-]+\.md#|`\/plugin marketplace update dhpk`/.test(entry.summary), `${code}: entry names no command or doc section: ${entry.summary}`);
          assert.ok(!/claude update/.test(`${entry.summary} ${entry.command || ''}`), `${code}: ${entry.summary}`);
          if (entry.command) assertSupportedCommand(entry.command);
        }
      }
    }
  }
});

test('an unmapped code still gets a documented fallback entry', () => {
  const { remediation } = completed('claude', [diag('FUTURE_CODE', 'claude', { severity: 'blocked' })]);
  assert.ok(remediation.length > 0);
});

test('warning diagnostics and a blocker that carries its own remediation add nothing', () => {
  assert.deepStrictEqual(completed('codex-native', [diag('CODEX_PROBE_TIMEOUT', 'codex-native', { severity: 'warning' })]).remediation, []);
  const own = [{ kind: 'recover', summary: 'own', command: null, transitionVersion: null, releasesEntries: false }];
  const result = completed('codex-native', [diag('LEGACY_HOST_JOURNAL', 'codex-native', { severity: 'blocked', remediation: own })], own);
  assert.deepStrictEqual(result.remediation, own);
});

test('the Claude duplicate entries from the duplicate path are not doubled', () => {
  const existing = [{ kind: 'update', summary: 'existing', command: 'node x', transitionVersion: null, releasesEntries: false }];
  assert.deepStrictEqual(completed('claude', [diag('DUPLICATE_DISCOVERY', 'claude')], existing).remediation, existing);
  assert.ok(completed('claude', [diag('DUPLICATE_DISCOVERY', 'claude')]).remediation.length > 0);
});

test('identical entries from repeated diagnostics appear once, and the input is not mutated', () => {
  const diagnostics = [diag('VERSION_DRIFT', 'claude', { scope: 'user' }), diag('VERSION_DRIFT', 'claude', { scope: 'project' })];
  const single = completed('claude', diagnostics.slice(0, 1)).remediation;
  const report = { surface: 'claude', diagnostics, remediation: [] };
  const result = completeSurfaceRemediation(report, { projectRoot: PROJECT, root: ROOT });
  assert.deepStrictEqual(result.remediation, single);
  assert.deepStrictEqual(report.remediation, []);
});

test('the Claude host update is named as a host action and never as dhpk-install claude update', () => {
  const { remediation } = completed('claude', [diag('VERSION_DRIFT', 'claude')]);
  const text = remediation.map((entry) => entry.summary).join('\n');
  assert.match(text, /\/plugin marketplace update dhpk/);
  assert.match(text, /\/reload-plugins/);
  assert.match(text, /dhpk cannot update Claude Code plugin state/);
  assert.ok(!remediation.some((entry) => /dhpk-install claude (update|install)/.test(`${entry.summary} ${entry.command}`)));
});

function setup(label) {
  const root = makeTempDir(`dhpk-remediation-${label}-`);
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  return { root, project, home, codexHome: path.join(home, '.codex'), binDir };
}

function stub(binDir, name, body) {
  fs.writeFileSync(path.join(binDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function status(env, args) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--project-root', env.project, '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: `${env.binDir}:/usr/bin:/bin` },
  });
  assert.strictEqual(result.error, undefined, result.stderr);
  return JSON.parse(result.stdout);
}

function assertContract(report) {
  const keys = new Set();
  for (const [name, surface] of Object.entries(report.surfaces)) {
    const needsNextStep = ['DRIFT', 'STALE', 'BLOCKED'].includes(surface.state);
    const unresolved = surface.diagnostics.some((d) => d.severity === 'drift' || d.severity === 'blocked');
    if (needsNextStep) assert.ok(surface.remediation.length > 0, `${name} is ${surface.state} with no remediation`);
    if (!unresolved) assert.deepStrictEqual(surface.remediation.filter((e) => !/DHPK_CODEX_PROBE_TIMEOUT/.test(e.summary)), [], `${name} is ${surface.state}`);
    for (const entry of surface.remediation) if (entry.command) assertSupportedCommand(entry.command);
    surface.remediation.forEach((entry) => keys.add(JSON.stringify(entry)));
  }
  assert.strictEqual(report.remediation.length, new Set(report.remediation.map((e) => JSON.stringify(e))).size, 'top-level entries repeat');
  assert.deepStrictEqual(new Set(report.remediation.map((e) => JSON.stringify(e))), keys);
}

test('codex-native CODEX_PROBE_FAILED carries remediation naming the probe command', () => {
  const env = setup('codex-probe');
  stub(env.binDir, 'codex', 'exit 7');
  const report = status(env, ['status', '--all']);
  const native = report.surfaces['codex-native'];
  assert.strictEqual(native.state, 'BLOCKED');
  assert.ok(native.diagnostics.some((d) => d.code === 'CODEX_PROBE_FAILED'));
  assert.ok(native.remediation.some((e) => e.command === 'codex plugin list --json --marketplace dhpk'), JSON.stringify(native.remediation));
  assertContract(report);
});

test('claude probe failure and invalid Asset Receipt carry remediation', () => {
  const env = setup('claude-blocked');
  stub(env.binDir, 'claude', 'exit 7');
  fs.mkdirSync(path.join(env.project, '.claude', 'dhpk'), { recursive: true });
  fs.writeFileSync(path.join(env.project, '.claude', 'dhpk', '.dhpk-asset-receipt.json'), '{not-json');
  const report = status(env, ['status', '--all']);
  const claude = report.surfaces.claude;
  assert.strictEqual(claude.state, 'BLOCKED');
  const codes = claude.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('CLAUDE_JSON_PROBE_FAILED') && codes.includes('INVALID_ASSET_RECEIPT'), codes.join(','));
  assert.ok(claude.remediation.some((e) => e.command === 'claude plugin list --json'));
  assertContract(report);
});

// The installer cannot remove a target without its receipt, so no command is named.
test('an AGY target that dhpk does not own carries a manual inspection and no command', () => {
  const env = setup('agy');
  const target = path.join(env.home, '.gemini', 'antigravity-cli', 'plugins', 'dhpk', 'agents');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'sample.md'), '# unowned\n');
  const report = status(env, ['status', '--all', '--offline']);
  const agy = report.surfaces['agy-plugin'];
  assert.strictEqual(agy.state, 'BLOCKED');
  assert.deepStrictEqual(agy.remediation.map((e) => [e.kind, e.command]), [['manual-inspection', null]]);
  assert.ok(agy.remediation[0].summary.includes(path.dirname(target)), agy.remediation[0].summary);
  assertContract(report);
});

test('a stale Claude plugin version gets the host update entry and the surface stays CURRENT elsewhere', () => {
  const env = setup('claude-drift');
  fs.mkdirSync(path.join(env.home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'dhpk@dhpk': [{ scope: 'user', installPath: path.join(env.home, 'cache'), version: '0.0.1' }] },
  }));
  const report = status(env, ['status', '--all', '--offline']);
  assert.strictEqual(report.surfaces.claude.state, 'DRIFT');
  assert.match(report.surfaces.claude.remediation.map((e) => e.summary).join('\n'), /\/plugin marketplace update dhpk/);
  assertContract(report);
});

test('surfaces that are CURRENT or ABSENT keep an empty remediation', () => {
  const env = setup('current');
  const report = status(env, ['status', '--all', '--offline']);
  assert.strictEqual(report.surfaces['agent-plugin'].state, 'ABSENT');
  assert.deepStrictEqual(report.surfaces['agent-plugin'].remediation, []);
  assert.strictEqual(report.surfaces['codex-native'].state, 'ABSENT');
  assert.deepStrictEqual(report.surfaces['codex-native'].remediation, []);
  assert.deepStrictEqual(report.remediation, []);
});

// #2395: each user-level Cursor package is compared with the source version.
const CURSOR_PACKAGES = {
  dhpk: ['.cursor-plugin', 'plugin.json'],
  'dhpk-cursor': ['.cursor-plugin', 'plugin.json'],
};

function cursorPackageDir(env, name) {
  return path.join(env.home, '.cursor', 'plugins', 'local', name);
}

function writeCursorPackage(env, name, manifest) {
  const file = path.join(cursorPackageDir(env, name), ...CURSOR_PACKAGES[name]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ name, ...manifest }));
}

function cursorStatus(env) {
  return status(env, ['status', '--all', '--offline']).surfaces.cursor;
}

function packageDrift(cursor) {
  return cursor.diagnostics.filter((d) => d.code === 'VERSION_DRIFT');
}

test('a retired dhpk-cursor package is RETIRED_ROUTE with removal by hand and fails --strict', () => {
  const env = setup('cursor-package-stale');
  writeCursorPackage(env, 'dhpk-cursor', { version: '0.0.1' });
  const report = status(env, ['status', '--all', '--offline']);
  const cursor = report.surfaces.cursor;
  assert.strictEqual(cursor.state, 'DRIFT', JSON.stringify(cursor.diagnostics));
  assert.deepStrictEqual(cursor.diagnostics.map((d) => [d.code, d.scope]), [['RETIRED_ROUTE', 'user']]);
  assert.deepStrictEqual(cursor.diagnostics[0].affectedPaths, [cursorPackageDir(env, 'dhpk-cursor')]);
  const summary = cursor.remediation.map((entry) => entry.summary).join('\n');
  assert.match(summary, /Remove these retired Cursor packages by hand/);
  assert.doesNotMatch(summary, /\brm\b|delete|distribution build|0\.0\.1/i);
  assertContract(report);
  const strict = spawnSync(process.execPath, [CLI, 'status', '--all', '--offline', '--strict', '--project-root', env.project], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: `${env.binDir}:/usr/bin:/bin` },
  });
  assert.notStrictEqual(strict.status, 0, strict.stdout);
});

test('a native Cursor package manifest without a version string is drift with an unknown version', () => {
  for (const manifest of [{}, { version: '' }, { version: 7 }, { version: { text: 'x' } }]) {
    const env = setup('cursor-package-no-version');
    writeCursorPackage(env, 'dhpk', manifest);
    const cursor = cursorStatus(env);
    const drift = packageDrift(cursor);
    assert.strictEqual(drift.length, 1, JSON.stringify(manifest));
    assert.match(drift[0].message, /version unknown/);
    assert.strictEqual(cursor.scopes.user.installedVersion, null, JSON.stringify(manifest));
  }
});

// #2542: no release gate verifies a Cursor command, so the drift names the guide.
test('a drifted native Cursor package points to the native-cursor section without a command', () => {
  const item = diag('VERSION_DRIFT', 'cursor', { packageName: 'dhpk' });
  assertRemediationJson(completed('cursor', [item]).remediation, [{
    summary: 'Replace the local `dhpk` package by hand; no release gate verifies its commands. See docs/platform-installation.md#native-cursor.',
    command: null,
    kind: 'manual-inspection',
  }, statusVerify('cursor')]);
});

test('CANONICAL_CHECKOUT_OVERLAP is in WARNING_ONLY_CODES', () => {
  assert.ok(WARNING_ONLY_CODES.includes('CANONICAL_CHECKOUT_OVERLAP'));
});

const CURSOR_CACHE_SUMMARY = /dhpk cannot refresh or remove Cursor's marketplace cache \(`~\/\.cursor\/plugins\/cache\/dhpk\/`\)/;
const CURSOR_CACHE_ACTION = /Update or uninstall the `dhpk` marketplace plugin in Cursor's Plugins\/Marketplace UI, then reload or restart Cursor/;
const CURSOR_CACHE_DOC = /docs\/platform-installation\.md#cross-host-installation-matrix/;

function remediationFor(surface, code, extra = {}) {
  return completed(surface, [diag(code, surface, extra)]).remediation;
}

test('cursor CACHE_DRIFT names the Cursor marketplace action and offers no delete command', () => {
  const remediation = remediationFor('cursor', 'CACHE_DRIFT');
  const text = remediation.map((entry) => entry.summary).join('\n');
  assert.match(text, CURSOR_CACHE_SUMMARY);
  assert.match(text, CURSOR_CACHE_ACTION);
  assert.match(text, CURSOR_CACHE_DOC);
  assert.ok(remediation.some((entry) => entry.command === `dhpk-install cursor status --project-root ${PROJECT} --json`));
  assert.ok(remediation.every((entry) => entry.kind === 'manual-inspection'));
  for (const entry of remediation) {
    assert.doesNotMatch(`${entry.summary}\n${entry.command || ''}`, /\brm\b|\bunlink\b|\brmdir\b/);
    assert.ok(!(entry.command || '').includes('.cursor/plugins/cache'));
  }
});

test('claude CACHE_DRIFT and VERSION_DRIFT stay on the Claude host update', () => {
  const claudeCache = remediationFor('claude', 'CACHE_DRIFT');
  const claudeVersion = remediationFor('claude', 'VERSION_DRIFT');
  const cursorVersion = remediationFor('cursor', 'VERSION_DRIFT');
  const codexVersion = remediationFor('codex-native', 'VERSION_DRIFT');
  assert.deepStrictEqual(claudeCache, claudeVersion);
  const claudeText = claudeCache.map((entry) => entry.summary).join('\n');
  assert.match(claudeText, /dhpk cannot update Claude Code plugin state/);
  assert.match(claudeText, /\/plugin marketplace update dhpk/);
  assert.match(claudeText, /\/reload-plugins/);
  assert.doesNotMatch(claudeText, CURSOR_CACHE_SUMMARY);
  assert.deepStrictEqual(cursorVersion.map((entry) => entry.summary), codexVersion.map((entry) => entry.summary));
  const versionText = cursorVersion.map((entry) => entry.summary).join('\n');
  assert.match(versionText, /"Update \/ remove"/);
  assert.doesNotMatch(versionText, CURSOR_CACHE_SUMMARY);
});

test('cursor CACHE_DRIFT remediation stays valid when affectedPaths are absent or empty', () => {
  for (const paths of [undefined, []]) {
    const item = diag('CACHE_DRIFT', 'cursor');
    if (paths === undefined) delete item.affectedPaths;
    else item.affectedPaths = paths;
    const { remediation } = completed('cursor', [item]);
    assert.ok(remediation.length > 0, JSON.stringify(paths));
    assert.match(remediation.map((entry) => entry.summary).join('\n'), CURSOR_CACHE_SUMMARY);
    assert.ok(remediation.some((entry) => entry.command && entry.command.startsWith('dhpk-install cursor status ')));
  }
});

test('cursor CACHE_DRIFT shell-quotes an untrusted project root and never executes the cache path', () => {
  const projectRoot = "/tmp/dhpk-remediation/proj'ect";
  const cachePath = "/tmp/cache/dhpk/bad;name/.claude-plugin/plugin.json";
  const result = completeSurfaceRemediation({
    surface: 'cursor',
    state: 'STALE',
    diagnostics: [diag('CACHE_DRIFT', 'cursor', { affectedPaths: [cachePath] })],
    remediation: [],
  }, { projectRoot, root: ROOT });
  const verify = result.remediation.find((entry) => entry.command);
  assert.strictEqual(
    verify.command,
    `dhpk-install cursor status --project-root '/tmp/dhpk-remediation/proj'\\''ect' --json`,
  );
  // The purge is a reset of the retired `cursor` route, so none is named.
  assert.doesNotMatch(JSON.stringify(result.remediation), /--reset|--purge/);
  assert.ok(result.remediation.every((entry) => !(entry.command || '').includes('bad;name')));
  const parsed = spawnSync('sh', ['-c', `set -- ${verify.command}\nprintf '%s' "$5"`], { encoding: 'utf8' });
  assert.strictEqual(parsed.status, 0, parsed.stderr);
  assert.strictEqual(parsed.stdout, projectRoot);
});

test('the status remediation map documents the Cursor CACHE_DRIFT host action', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'platform-installation.md'), 'utf8');
  const start = doc.indexOf('<a id="dhpk-install-status-remediation"></a>');
  assert.ok(start >= 0);
  const section = doc.slice(start, doc.indexOf('<a id="claude-plugin-cache-orphaned"></a>'));
  assert.match(section, /`CACHE_DRIFT` \(`cursor`\)/);
  assert.match(section, CURSOR_CACHE_SUMMARY);
  assert.match(section, CURSOR_CACHE_ACTION);
  // The Plugins/Marketplace UI is the only step: the `cursor` reset is retired.
  const row = section.split('\n').find((line) => line.startsWith('| `CACHE_DRIFT` (`cursor`)'));
  assert.match(row, /Plugins\/Marketplace UI, then reload or restart Cursor/);
  assert.doesNotMatch(row, /--reset|--purge|dhpk-install cursor (?!status\b)/);
  assert.match(row, /notice/);
  assert.match(section, /`VERSION_DRIFT`, `CACHE_DRIFT` \(`claude`\)/);
  assert.match(section, /\/plugin marketplace update dhpk/);
});

test('DUPLICATE_DISCOVERY for a .claude/skills directory symlink names a working conversion', () => {
  const fixture = pluginFixture('remediation-directory-alias');
  generate(fixture, ['--claude-plugin-state', 'inactive']);
  const skills = path.join(fixture.project, '.claude', 'skills');
  fs.rmSync(skills, { recursive: true, force: true });
  fs.symlinkSync('../.agents/skills', skills);
  writeSkill(path.join(fixture.project, '.agents', 'skills'), 'local-skill');
  const result = spawnSync(process.execPath, [
    CLI, 'status', '--all', '--project-root', fixture.project, '--offline', '--json',
  ], { cwd: ROOT, encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  const report = JSON.parse(result.stdout);
  const claude = report.surfaces.claude;
  const diagnostic = claude.diagnostics.find((entry) => entry.code === 'DUPLICATE_DISCOVERY');
  assert.ok(diagnostic, JSON.stringify(claude.diagnostics.map((entry) => entry.code)));
  assert.ok(claude.remediation.length > 0);
  const commands = claude.remediation.filter((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js'));
  assert.strictEqual(commands.length, 2, JSON.stringify(claude.remediation, null, 2));
  for (const entry of commands) {
    assert.ok(entry.summary.includes('--replace-tracked-symlink'), entry.summary);
    assert.ok(entry.summary.includes('no longer appears in Claude automatically'), entry.summary);
    assertSupportedCommand(entry.command);
  }
  for (const entry of claude.remediation) {
    if (entry.command) assertSupportedCommand(entry.command);
  }
  assert.ok(commands.some((entry) => entry.command.includes('--preview')));
  assert.ok(commands.some((entry) => entry.command.includes('--apply')));
  const echoed = report.remediation.filter((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js'));
  assert.strictEqual(echoed.length, commands.filter((entry) => entry.command.includes('claude-duplicate-remediation.js')).length);
  const completed = completeSurfaceRemediation(claude, { projectRoot: fixture.project, root: ROOT });
  const completedCommands = completed.remediation.filter((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js'));
  assert.strictEqual(completedCommands.length, echoed.length);
});

function remediationShape(entries) {
  return (entries || []).map((entry) => ({
    summary: entry.summary,
    command: entry.command,
    kind: entry.kind,
  }));
}

function assertRemediationJson(actualEntries, expected, message) {
  assert.strictEqual(
    JSON.stringify(remediationShape(actualEntries)),
    JSON.stringify(expected),
    message,
  );
}

function statusVerify(surface) {
  return {
    summary: 'Re-run status for this surface to confirm the result.',
    command: `dhpk-install ${surface} status --project-root ${PROJECT} --json`,
    kind: 'manual-inspection',
  };
}

const CLAUDE_HOST_UPDATE_ENTRY = {
  summary: 'dhpk cannot update Claude Code plugin state. In Claude Code run `/plugin marketplace update dhpk`, then `/reload-plugins`. If the drift stays, run `claude plugin update <plugin>@dhpk` for each plugin that the diagnostic names, then restart Claude Code. See docs/platform-installation.md#cross-host-installation-matrix.',
  command: null,
  kind: 'manual-inspection',
};
const MATRIX_UPDATE_ROUTE_ENTRY = {
  summary: 'Check the installed and source versions, then use the update route for this surface in the "Update / remove" column. See docs/platform-installation.md#cross-host-installation-matrix.',
  command: null,
  kind: 'manual-inspection',
};
const AGENT_PLUGIN_UPDATE_ENTRY = {
  summary: 'Use the client-owned update route for a managed package, or follow the linked-checkout rebuild step in the matrix. See docs/platform-installation.md#cross-host-installation-matrix.',
  command: null,
  kind: 'manual-inspection',
};
const CURSOR_CACHE_DRIFT_ENTRY = {
  summary: 'dhpk cannot refresh or remove Cursor\'s marketplace cache (`~/.cursor/plugins/cache/dhpk/`). Update or uninstall the `dhpk` marketplace plugin in Cursor\'s Plugins/Marketplace UI, then reload or restart Cursor. See docs/platform-installation.md#cross-host-installation-matrix.',
  command: null,
  kind: 'manual-inspection',
};
const AGY_NATIVE_UPDATE_ENTRY = {
  summary: 'Replace the native package.',
  command: `agy plugin uninstall dhpk && agy plugin install ${ROOT}/dist/plugin`,
  kind: 'native-route',
};

// Captured from completeSurfaceRemediation before the cache-owner table (#2087).
const PRECHANGE_DRIFT_REMEDIATION = Object.freeze({
  claude: {
    CACHE_DRIFT: [CLAUDE_HOST_UPDATE_ENTRY, statusVerify('claude')],
    VERSION_DRIFT: [CLAUDE_HOST_UPDATE_ENTRY, statusVerify('claude')],
  },
  'codex-native': {
    CACHE_DRIFT: [MATRIX_UPDATE_ROUTE_ENTRY, statusVerify('codex-native')],
    VERSION_DRIFT: [MATRIX_UPDATE_ROUTE_ENTRY, statusVerify('codex-native')],
  },
  'agent-plugin': {
    CACHE_DRIFT: [AGENT_PLUGIN_UPDATE_ENTRY, statusVerify('agent-plugin')],
    VERSION_DRIFT: [AGENT_PLUGIN_UPDATE_ENTRY, statusVerify('agent-plugin')],
  },
  cursor: {
    CACHE_DRIFT: [CURSOR_CACHE_DRIFT_ENTRY, statusVerify('cursor')],
    VERSION_DRIFT: [MATRIX_UPDATE_ROUTE_ENTRY, statusVerify('cursor')],
  },
  'agy-plugin': {
    CACHE_DRIFT: [MATRIX_UPDATE_ROUTE_ENTRY, statusVerify('agy-plugin')],
    VERSION_DRIFT: [AGY_NATIVE_UPDATE_ENTRY, statusVerify('agy-plugin')],
  },
  // Without the client's answer about the owner of the copy.
  grok: {
    CACHE_DRIFT: [MATRIX_UPDATE_ROUTE_ENTRY, statusVerify('grok')],
    VERSION_DRIFT: [MATRIX_UPDATE_ROUTE_ENTRY, statusVerify('grok')],
  },
});

test('a grok finding takes the step that its report names', () => {
  const nextStep = { kind: 'native-route', summary: 'Update the plugin.', command: 'grok plugin update dhpk' };
  for (const code of ['PLUGIN_DISABLED', 'PLUGIN_UNTRUSTED', 'VERSION_DRIFT', 'AGENTS_MISSING']) {
    const { remediation } = completeSurfaceRemediation(
      { surface: 'grok', state: 'DRIFT', nextStep, diagnostics: [diag(code, 'grok')], remediation: [] },
      { projectRoot: PROJECT, root: ROOT },
    );
    assertRemediationJson(remediation, remediationShape([nextStep]).concat(statusVerify('grok')), code);
  }
});

const UNKNOWN_SURFACE_CACHE_DRIFT = Object.freeze([
  MATRIX_UPDATE_ROUTE_ENTRY,
  statusVerify('future-host'),
]);

test('CACHE_DRIFT and VERSION_DRIFT remediation stays byte-identical on every status surface', () => {
  for (const surface of ALL_SURFACES) {
    for (const code of ['CACHE_DRIFT', 'VERSION_DRIFT']) {
      const result = completed(surface, [diag(code, surface)]);
      const expected = PRECHANGE_DRIFT_REMEDIATION[surface][code];
      assertRemediationJson(result.diagnostics[0].remediation, expected, `${surface} ${code} diagnostic`);
      assertRemediationJson(result.remediation, expected, `${surface} ${code} surface`);
    }
  }
});

test('the CACHE_DRIFT notice keeps its step and other notices get none', () => {
  const cache = completed('cursor', [diag('CACHE_DRIFT', 'cursor', { severity: 'notice' })]);
  assertRemediationJson(cache.diagnostics[0].remediation, PRECHANGE_DRIFT_REMEDIATION.cursor.CACHE_DRIFT);
  const link = completed('codex-native', [diag('BROKEN_LINK', 'codex-native', { severity: 'notice' })]);
  assert.deepStrictEqual(link.remediation, []);
});

test('CACHE_DRIFT with absent or empty affectedPaths keeps the pre-change output', () => {
  for (const surface of ['cursor', 'codex-native']) {
    for (const paths of [undefined, []]) {
      const item = diag('CACHE_DRIFT', surface);
      if (paths === undefined) delete item.affectedPaths;
      else item.affectedPaths = paths;
      const result = completed(surface, [item]);
      assertRemediationJson(
        result.diagnostics[0].remediation,
        PRECHANGE_DRIFT_REMEDIATION[surface].CACHE_DRIFT,
        `${surface} ${JSON.stringify(paths)}`,
      );
    }
  }
});

test('an unknown surface or a surface that never emits CACHE_DRIFT takes the update route', () => {
  const unknown = completed('future-host', [diag('CACHE_DRIFT', 'future-host')]);
  assertRemediationJson(unknown.diagnostics[0].remediation, UNKNOWN_SURFACE_CACHE_DRIFT);
  const neverEmits = completed('codex-native', [diag('CACHE_DRIFT', 'codex-native')]);
  assertRemediationJson(
    neverEmits.diagnostics[0].remediation,
    PRECHANGE_DRIFT_REMEDIATION['codex-native'].CACHE_DRIFT,
  );
});

test('codex-native duplicate discovery lists the duplicates and names no project sync command', () => {
  const { remediation } = completed('codex-native', [diag('DUPLICATE_DISCOVERY', 'codex-native')]);
  const commands = remediation.map((entry) => entry.command).filter(Boolean);
  assert.strictEqual(commands.length, 1, JSON.stringify(remediation));
  assert.match(commands[0], /check-duplicate-discovery\.js .*--host codex$/);
});

test('the projection removal command quotes a project path with a space', () => {
  const { remediation } = completeSurfaceRemediation(
    { surface: 'agy-plugin', state: 'DRIFT', diagnostics: [diag('PROJECTION_BESIDE_NATIVE', 'agy-plugin')], remediation: [] },
    { projectRoot: '/tmp/dhpk project', root: ROOT },
  );
  const [command] = remediation.map((entry) => entry.command).filter((entry) => entry && entry.startsWith('node '));
  assert.ok(command.endsWith("gen-agents-skills.js --project-root '/tmp/dhpk project' --uninstall"), command);
});

test('CODEX_ROLE_FILE_MISSING names the config file, both ways out and a new session', () => {
  const { remediation } = completed('codex-native', [diag('CODEX_ROLE_FILE_MISSING', 'codex-native')]);
  const text = remediation.map((entry) => entry.summary).join('\n');
  assert.ok(text.includes(`${PROJECT}/affected`), text);
  assert.match(text, /remove each named `\[agents\.<name>\]` table, or restore its role file/);
  assert.match(text, /start a new Codex session/);
  assert.match(text, /dhpk never edits config\.toml/);
});

// --- printed commands ---

test('surface help lists reset after the read-only actions', () => {
  for (const surface of ['claude', 'codex-native']) {
    const lines = lifecycle.helpFor({ surface }).split('\n');
    assert.strictEqual(lines[lines.findIndex((line) => line.startsWith('actions:')) + 1],
      `reset: dhpk install ${surface} update --reset [--purge] [--dry-run] [--yes]`);
  }
});

const GUIDES = ['README', 'docs/platform-installation', 'docs/basic-operations']
  .flatMap((name) => [`${name}.md`, `${name}.zh-TW.md`]);
// The guides name this form only to say that it is not enabled.
const NOT_A_ROUTE = new Set(['claude update']);

// Each form that a guide gives: without its optional parts and with all of them.
function documentedForms(text) {
  const variants = [text.replace(/\s*\[[^\]]*\]/g, ''), text.replace(/[[\]]/g, '')];
  return variants.flatMap((form) => {
    const choice = /<(\w[\w-]*(?:\|[\w-]+)+)>/.exec(form);
    return choice ? choice[1].split('|').map((value) => form.replace(choice[0], value)) : [form];
  }).map((form) => form.replace('<surface>', 'claude').replace(/<scope>/g, 'user').replace(/<list>/g, 'claude'));
}

function refusedCommands(markdown) {
  return markdown.split('\n').flatMap((line, index) => {
    const spans = [...line.replaceAll('\\|', '|').matchAll(/(?:`|^|\/)dhpk-install ([a-z][^`#]*)/g)].map((match) => match[1].trim());
    return spans.filter((span) => !span.includes('...') && !line.includes('dhpk-last-uninstall') && /\s/.test(span))
      .flatMap(documentedForms).filter((form) => !NOT_A_ROUTE.has(form)).flatMap((form) => {
        try {
          lifecycle.parseRequest(form.split(/\s+/));
          return [];
        } catch (error) {
          return [`${index + 1}: dhpk-install ${form}: ${error.message}`];
        }
      });
  });
}

test('dhpk-install accepts each command that a guide gives', () => {
  const problems = GUIDES.flatMap((rel) => refusedCommands(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'))
    .map((problem) => `${rel}:${problem}`));
  assert.deepStrictEqual(problems, [], problems.join('\n'));
});

test('a documented command without a required option is reported', () => {
  assert.deepStrictEqual(refusedCommands('Run `dhpk-install claude <plan\\|status>`.'),
    ["1: dhpk-install claude plan: --scope is required for 'claude'", "1: dhpk-install claude plan: --scope is required for 'claude'"]);
});

test('a reset needs no scope, and a write that is not retired does', () => {
  for (const surface of ['claude', 'codex-native']) {
    assert.strictEqual(lifecycle.parseRequest([surface, 'update', '--reset', '--yes']).scope, null);
    assert.throws(() => lifecycle.parseRequest([surface, 'update']), /--scope is required/);
  }
});

test('status refuses an option that it does not read', () => {
  for (const option of [['--yes'], ['--dry-run'], ['--mode', 'copy'], ['--source', '/x'], ['--skill', 'x'], ['--skill=x'], ['--standalone', 'x']]) {
    assert.throws(() => lifecycle.parseRequest(['claude', 'status', ...option]), new RegExp(`^Error: ${option[0].split('=')[0]} has no effect with status`), option.join(' '));
  }
  assert.throws(() => lifecycle.parseRequest(['grok', 'status', '--yes']), /no effect with status/);
  assert.strictEqual(lifecycle.parseRequest(['cursor', 'status', '--source', '/x']).source, '/x');
  assert.strictEqual(lifecycle.parseRequest(['claude', 'status', '--scope', 'user', '--strict', '--offline', '--json']).scope, 'user');
  assert.doesNotMatch(lifecycle.helpFor({ surface: 'claude', action: 'status' }), /--yes|--mode/);
});

test('surface help names no option that the surface refuses', () => {
  for (const surface of ['claude', 'codex-native']) assert.doesNotMatch(lifecycle.helpFor({ surface }), /--agent/);
  assert.match(lifecycle.helpFor({ action: 'status' }), /--scope/);
});

test('a removed action fails before changing a project', () => {
  const env = setupPrintedCommands('refuse-rollback');
  const before = snapshotTree(env.project);
  const result = runCli(['cursor', 'rollback', '--yes', '--json', '--project-root', env.project], env);
  assert.strictEqual(result.status, 64, result.stderr);
  assert.ok(result.stderr.includes("unknown action 'rollback'"), result.stderr);
  assert.strictEqual(snapshotTree(env.project), before);
});

// --- codex query identity ---

test('only equivalent Codex plugin lists share the status reply', () => {
  const { home, project, binDir, codexHome } = setupQueryIdentity('identity');
  const binary = path.join(binDir, 'launcher.js');
  const args = ['plugin', 'list', '--json', '--marketplace', 'dhpk'];
  const env = { HOME: home, CODEX_HOME: codexHome };
  let calls = 0;
  const cache = createHostQueryCache((_command, _args, options) =>
    ({ status: 0, call: ++calls, cwd: options.cwd }));
  const installer = { HOME: home, DHPK_PROJECT_ROOT: project, DHPK_HARNESS_KIND: 'codex' };
  const query = (overrides = {}, command = binary) =>
    cache.spawn(command, args, { env: { ...installer, ...overrides } }, 'codex').call;

  assert.strictEqual(cache.spawn(binary, args, { cwd: project, env }, 'codex').call, 1);
  assert.strictEqual(query(), 1);
  assert.strictEqual(query({ CODEX_HOME: path.join(home, 'other') }), 2);
  assert.strictEqual(query({ DHPK_PROJECT_ROOT: home }), 3);
  assert.strictEqual(cache.spawn(binary, args, { cwd: home, env }, 'codex').cwd, home);
  assert.strictEqual(query({ LANG: 'C' }), 4);
  assert.strictEqual(query({}, path.join(home, 'codex')), 5);
  const debug = ['debug', 'prompt-input'];
  const plan = { ...env, DHPK_PLAN: '1' };
  assert.strictEqual(cache.spawn(binary, debug, { cwd: project, env }, 'codex').call, 6);
  assert.strictEqual(cache.spawn(binary, debug, { cwd: project, env: plan }, 'codex').call, 7);
  assert.strictEqual(cache.spawn(binary, args, { cwd: project, env }, 'claude').call, 8);
  assert.strictEqual(cache.spawn(binary, args, { cwd: project, env: plan }, 'claude').call, 9);
});

run('dhpk-install-status-remediation');
