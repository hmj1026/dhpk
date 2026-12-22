'use strict';

// Remediation contract for `dhpk-install status` (#1620): every drift or
// blocked diagnostic leaves its surface with at least one entry that names a
// next step, and a status diagnostic code cannot ship without a mapping.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const {
  AGY_BLOCKED_CLASSIFICATIONS, CACHE_OWNER_BY_SURFACE, DOC_SECTIONS, REMEDIATION_BY_CODE, WARNING_ONLY_CODES, completeSurfaceRemediation,
} = require('../scripts/lib/dhpk-install-status-remediation');
const { pluginFixture, generate, writeSkill } = require('./_lib/claude-plugin-fixture');
const { ALL_SURFACES } = require('../scripts/lib/dhpk-install-status');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const STATUS_SOURCE = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'dhpk-install-status.js'), 'utf8');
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
  const options = ['codex-sync', 'cursor'].includes(surface)
    ? { projectRoot: PROJECT, root: ROOT, skillIds: [] }
    : { projectRoot: PROJECT, root: ROOT };
  return completeSurfaceRemediation({ surface, state: 'DRIFT', diagnostics, remediation }, options);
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

function assertSupportedCommand(command) {
  const tokens = command.split(' ');
  if (tokens[0] === 'bin/dhpk' || tokens[0] === path.join(ROOT, 'bin/dhpk')) {
    assert.strictEqual(tokens[1], 'distribution', command);
    assert.strictEqual(tokens[2], 'build', command);
    assert.strictEqual(tokens[3], tokens[0] === 'bin/dhpk' ? 'agent-plugin' : 'agy-plugin', command);
    assert.strictEqual(tokens[4], '--json', command);
    assert.ok(fs.existsSync(path.join(ROOT, 'bin', 'dhpk')), command);
    return;
  }
  if (tokens[0] === 'dhpk-install') {
    const [, surface, action] = tokens;
    assert.ok(ALL_SURFACES.includes(surface), command);
    const projectWrite = ['codex-sync', 'cursor'].includes(surface) && ['update', 'install', 'uninstall'].includes(action);
    assert.ok(['status', 'plan'].includes(action) || projectWrite, `not an enabled action: ${command}`);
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
  const result = completed('codex-sync', [diag('LEGACY_HOST_JOURNAL', 'codex-sync', { severity: 'blocked', remediation: own })], own);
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

test('codex-sync CODEX_PROBE_FAILED carries remediation naming the probe command', () => {
  const env = setup('codex-probe');
  stub(env.binDir, 'codex', 'exit 7');
  const report = status(env, ['status', '--all']);
  const sync = report.surfaces['codex-sync'];
  assert.strictEqual(sync.state, 'BLOCKED');
  assert.ok(sync.diagnostics.some((d) => d.code === 'CODEX_PROBE_FAILED'));
  assert.ok(sync.remediation.some((e) => e.command === 'codex debug prompt-input'), JSON.stringify(sync.remediation));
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

test('an AGY target that dhpk does not own carries remediation with a read-only plan command', () => {
  const env = setup('agy');
  const target = path.join(env.home, '.gemini', 'antigravity-cli', 'plugins', 'dhpk', 'agents');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'sample.md'), '# unowned\n');
  const report = status(env, ['status', '--all', '--offline']);
  const agy = report.surfaces['agy-plugin'];
  assert.strictEqual(agy.state, 'BLOCKED');
  assert.ok(agy.remediation.some((e) => / plan /.test(e.command || '')), JSON.stringify(agy.remediation));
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
  fs.mkdirSync(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk-agent'), { recursive: true });
  fs.writeFileSync(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'), JSON.stringify({ name: 'dhpk-agent', version: SOURCE_VERSION }));
  const report = status(env, ['status', '--all', '--offline']);
  assert.strictEqual(report.surfaces['agent-plugin'].state, 'CURRENT');
  assert.deepStrictEqual(report.surfaces['agent-plugin'].remediation, []);
  assert.strictEqual(report.surfaces['codex-sync'].state, 'ABSENT');
  assert.deepStrictEqual(report.surfaces['codex-sync'].remediation, []);
  assert.deepStrictEqual(report.remediation, []);
});

// #2395: each user-level Cursor package is compared with the source version.
const CURSOR_PACKAGES = {
  'dhpk-cursor': ['.cursor-plugin', 'plugin.json'],
  'dhpk-agent': ['plugin.json'],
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

test('a stale dhpk-cursor package is VERSION_DRIFT with remediation and fails --strict', () => {
  const env = setup('cursor-package-stale');
  writeCursorPackage(env, 'dhpk-cursor', { version: '0.0.1' });
  const report = status(env, ['status', '--all', '--offline']);
  const cursor = report.surfaces.cursor;
  assert.strictEqual(cursor.state, 'DRIFT', JSON.stringify(cursor.diagnostics));
  const [drift] = packageDrift(cursor);
  assert.strictEqual(drift.scope, 'user');
  assert.deepStrictEqual(drift.affectedPaths, [cursorPackageDir(env, 'dhpk-cursor')]);
  for (const text of ['dhpk-cursor', '0.0.1', SOURCE_VERSION, cursorPackageDir(env, 'dhpk-cursor')]) {
    assert.ok(drift.message.includes(text), drift.message);
  }
  const summary = cursor.remediation.map((entry) => entry.summary).join('\n');
  assert.match(summary, /dhpk does not replace the user-level package `dhpk-cursor`/);
  assert.match(summary, /bin\/dhpk distribution build cursor-plugin/);
  assert.doesNotMatch(summary, /\brm\b|delete|0\.0\.1/i);
  assertContract(report);
  const strict = spawnSync(process.execPath, [CLI, 'status', '--all', '--offline', '--strict', '--project-root', env.project], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: `${env.binDir}:/usr/bin:/bin` },
  });
  assert.notStrictEqual(strict.status, 0, strict.stdout);
});

test('one current and one stale Cursor package give one diagnostic naming the stale one', () => {
  for (const [stale, current] of [['dhpk-cursor', 'dhpk-agent'], ['dhpk-agent', 'dhpk-cursor']]) {
    const env = setup(`cursor-package-${stale}`);
    writeCursorPackage(env, stale, { version: '0.0.1' });
    writeCursorPackage(env, current, { version: SOURCE_VERSION });
    const cursor = cursorStatus(env);
    const drift = packageDrift(cursor);
    assert.ok(cursor.remediation.some(({ summary }) =>
      summary.includes(stale) && summary.includes('docs/platform-installation.md#cursor-local-package-upgrade')
    ), stale);
    assert.deepStrictEqual(drift.map((d) => d.packageName), [stale]);
  }
});

test('a Cursor package manifest without a version string is drift with an unknown version', () => {
  for (const manifest of [{}, { version: '' }, { version: 7 }, { version: { text: 'x' } }]) {
    const env = setup('cursor-package-no-version');
    writeCursorPackage(env, 'dhpk-agent', manifest);
    const cursor = cursorStatus(env);
    const drift = packageDrift(cursor);
    assert.strictEqual(drift.length, 1, JSON.stringify(manifest));
    assert.match(drift[0].message, /version unknown/);
    assert.strictEqual(cursor.scopes.user.installedVersion, null, JSON.stringify(manifest));
  }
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
  const codexVersion = remediationFor('codex-sync', 'VERSION_DRIFT');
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
  const purge = result.remediation.find((entry) => entry.summary.includes('To remove stale dhpk copies'));
  assert.ok(purge, JSON.stringify(result.remediation));
  const quotedRoot = verify.command.split(' --project-root ')[1].replace(/ --json$/, '');
  assert.ok(
    purge.summary.includes('dhpk-install cursor update --reset --purge --yes --project-root ' + quotedRoot),
    purge.summary,
  );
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
  assert.match(section, /dhpk-install cursor update --reset --purge --yes --project-root <dir>/);
  const resetSection = doc.slice(doc.indexOf('`--purge` is the opt-in for the Cursor marketplace cache'));
  assert.match(resetSection, /dhpk-install cursor update --reset --purge --yes --project-root <dir>/);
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
  summary: 'dhpk cannot update Claude Code plugin state. In Claude Code run `/plugin marketplace update dhpk`, then `/reload-plugins`. See docs/platform-installation.md#cross-host-installation-matrix.',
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
  summary: 'dhpk cannot refresh or remove Cursor\'s marketplace cache (`~/.cursor/plugins/cache/dhpk/`). Update or uninstall the `dhpk` marketplace plugin in Cursor\'s Plugins/Marketplace UI, then reload or restart Cursor. To remove stale dhpk copies, run `dhpk-install cursor update --reset --purge --yes --project-root /tmp/dhpk-remediation-project`. See docs/platform-installation.md#cross-host-installation-matrix.',
  command: null,
  kind: 'manual-inspection',
};
const AGY_UPDATE_ENTRY = {
  summary: 'Preview the built AGY package, then run its direct installer update route. See docs/platform-installation.md#agy-install-path-contract.',
  command: `node ${ROOT}/scripts/ci/install-agy-plugin.js plan --source ${ROOT}/dist/on-demand/dhpk-agy --json`,
  kind: 'update',
};

// Captured from completeSurfaceRemediation before the cache-owner table (#2087).
const PRECHANGE_DRIFT_REMEDIATION = Object.freeze({
  claude: {
    CACHE_DRIFT: [CLAUDE_HOST_UPDATE_ENTRY, statusVerify('claude')],
    VERSION_DRIFT: [CLAUDE_HOST_UPDATE_ENTRY, statusVerify('claude')],
  },
  'codex-sync': {
    CACHE_DRIFT: [MATRIX_UPDATE_ROUTE_ENTRY, statusVerify('codex-sync')],
    VERSION_DRIFT: [MATRIX_UPDATE_ROUTE_ENTRY, statusVerify('codex-sync')],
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
    CACHE_DRIFT: [AGY_UPDATE_ENTRY, statusVerify('agy-plugin')],
    VERSION_DRIFT: [AGY_UPDATE_ENTRY, statusVerify('agy-plugin')],
  },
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

test('the cache-owner table names every status surface', () => {
  assert.ok(CACHE_OWNER_BY_SURFACE, 'CACHE_OWNER_BY_SURFACE must be exported');
  assert.ok(Object.isFrozen(CACHE_OWNER_BY_SURFACE));
  assert.deepStrictEqual(
    Object.keys(CACHE_OWNER_BY_SURFACE).slice().sort(),
    [...ALL_SURFACES].slice().sort(),
  );
  assert.strictEqual(CACHE_OWNER_BY_SURFACE.cursor, 'host-ui');
  for (const surface of ALL_SURFACES) {
    if (surface === 'cursor') continue;
    assert.strictEqual(CACHE_OWNER_BY_SURFACE[surface], 'update-route', surface);
  }
});

test('CACHE_DRIFT with absent or empty affectedPaths keeps the pre-change output', () => {
  for (const surface of ['cursor', 'codex-sync']) {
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
  const neverEmits = completed('codex-sync', [diag('CACHE_DRIFT', 'codex-sync')]);
  assertRemediationJson(
    neverEmits.diagnostics[0].remediation,
    PRECHANGE_DRIFT_REMEDIATION['codex-sync'].CACHE_DRIFT,
  );
});

test('completeSurfaceRemediation uses projectSyncCommand for stale surface and codex-native duplicate discovery', () => {
  const stale = completeSurfaceRemediation({
    surface: 'cursor',
    state: 'STALE',
    scopes: { project: { mode: 'copy' } },
    diagnostics: [diag('SURFACE_STALE', 'cursor')],
    remediation: [],
  }, { projectRoot: PROJECT, root: ROOT, plan: { requires_structural_migration: true }, skillIds: ['merge-prep'] });
  const staleUpdate = stale.remediation.find((entry) => entry.kind === 'update');
  assert.strictEqual(
    staleUpdate.command,
    `dhpk-install cursor update --migrate --mode copy --skill merge-prep --project-root ${PROJECT}`,
  );

  const env = setup('codex-native-dup-remediation');
  fs.mkdirSync(path.join(env.project, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), JSON.stringify({
    mode: 'copy',
    selectedStableIds: ['merge-prep'],
  }));
  const dup = completeSurfaceRemediation({
    surface: 'codex-native',
    state: 'DRIFT',
    diagnostics: [diag('DUPLICATE_DISCOVERY', 'codex-native')],
    remediation: [],
  }, { projectRoot: env.project, root: ROOT });
  const dupUpdate = dup.remediation.find((entry) => entry.kind === 'update');
  assert.strictEqual(
    dupUpdate.command,
    `dhpk-install codex-sync update --migrate --mode copy --skill merge-prep --yes --project-root ${env.project}`,
  );
});

test('completeSurfaceRemediation throws TypeError when skillIds is missing on a project-sync stale surface', () => {
  for (const surface of ['codex-sync', 'cursor']) {
    assert.throws(
      () => completeSurfaceRemediation({
        surface,
        state: 'STALE',
        scopes: { project: { mode: 'copy' } },
        diagnostics: [diag('SURFACE_STALE', surface)],
        remediation: [],
      }, { projectRoot: PROJECT, root: ROOT }),
      (e) => e instanceof TypeError && /\bskillIds\b/.test(e.message),
      surface,
    );
  }
});

run('dhpk-install-status-remediation');
