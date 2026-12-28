'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const {
  REPO,
  writeJson: writeJsonClaudeBaseline,
  writeSkill: writeSkillClaudeBaseline,
  link,
  newTree,
  pluginFixture,
  generate,
} = require('./_lib/claude-plugin-fixture');
const { run: runDuplicateCheck } = require('../scripts/ci/check-duplicate-discovery');

// CLI boundary for dual-layer Duplicate Discovery (#1583). Host CLIs are
// PATH stubs; project and home roots are disposable directories.

const CLI = path.join(__dirname, '..', 'scripts', 'ci', 'check-duplicate-discovery.js');

// The 13 Codex pairs left after #1558 retired only change-verdict.
const CODEX_PAIRS = Object.freeze([
  'code-trace',
  'create-pr',
  'doc-maintain',
  'flow-drive',
  'flow-guide',
  'git-smart-commit',
  'git-worktree',
  'precommit',
  'proposal-analyze',
  'release-creator',
  'repo-verify',
  'tdd-workflow',
  'ui-ux-verify',
]);

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeSkill(parent, name) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `# ${name}\n`);
  return dir;
}

function writeStub(bin, name, body) {
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
}

const CODEX_STUB = `#!/bin/sh
if [ -n "\${DHPK_TEST_HOST_MARKER:-}" ]; then
  : > "$DHPK_TEST_HOST_MARKER"
fi
printf '%s\\n' 'stub-stderr' >&2
if [ "$1" = "debug" ] && [ "$2" = "prompt-input" ]; then
  if [ -n "\${DHPK_TEST_CODEX_SKILLS_FILE:-}" ]; then
    /bin/cat "$DHPK_TEST_CODEX_SKILLS_FILE"
  fi
  exit "\${DHPK_TEST_CODEX_EXIT:-0}"
fi
exit 2
`;

const CLAUDE_STUB = `#!/bin/sh
if [ -n "\${DHPK_TEST_HOST_MARKER:-}" ]; then
  : > "$DHPK_TEST_HOST_MARKER"
fi
printf '%s\\n' 'stub-stderr' >&2
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  if [ -n "\${DHPK_TEST_CLAUDE_PLUGINS_FILE:-}" ]; then
    /bin/cat "$DHPK_TEST_CLAUDE_PLUGINS_FILE"
  fi
  exit "\${DHPK_TEST_CLAUDE_EXIT:-0}"
fi
exit 2
`;

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 20000,
  });
}

function parseReport(result) {
  assert.strictEqual(result.error, undefined, result.stderr);
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`stdout is not JSON (${error.message}): ${result.stdout}\n${result.stderr}`);
  }
  return report;
}

function codexPrompt(skills) {
  const roots = [];
  const rootIds = new Map();
  const lines = ['<skills_instructions>', '### Skill roots'];
  for (const skill of skills) {
    if (!rootIds.has(skill.root)) {
      const id = `r${rootIds.size}`;
      rootIds.set(skill.root, id);
      roots.push(`- \`${id}\` = \`${skill.root}\``);
    }
  }
  lines.push(...roots, '### Available skills');
  for (const skill of skills) {
    lines.push(`- ${skill.name}: demo (file: ${rootIds.get(skill.root)}/${skill.name}/SKILL.md)`);
  }
  lines.push('</skills_instructions>');
  return JSON.stringify([{
    type: 'message',
    content: [{ type: 'input_text', text: lines.join('\n') }],
  }]);
}

test('codex baseline reports 13 receipt-owned pairs, plugin overlap, and preserved third-party skills', () => {
  const root = makeTempDir('dhpk-dup-codex-');
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const pluginRoot = path.join(root, 'codex-plugin');
  const disabledRoot = path.join(root, 'codex-plugin-disabled');
  const marker = path.join(root, 'spawned');
  for (const name of CODEX_PAIRS) {
    writeSkill(path.join(project, '.agents', 'skills'), name);
    writeSkill(path.join(project, '.codex', 'skills'), name);
  }
  writeSkill(path.join(project, '.codex', 'skills'), 'code-review');
  writeSkill(path.join(codexHome, 'skills'), 'code-simplify');
  writeSkill(path.join(codexHome, 'skills'), 'library-author');
  writeSkill(path.join(pluginRoot, 'skills'), 'code-simplify');
  writeSkill(path.join(disabledRoot, 'skills'), 'library-author');
  writeJson(path.join(project, '.agents', '.dhpk-installed.json'), {
    entries: CODEX_PAIRS.map((name) => ({ name, stableId: name })),
  });
  writeJson(path.join(project, '.codex', '.dhpk-installed.json'), {
    managed_entries: {
      skills: Object.fromEntries(CODEX_PAIRS.map((name) => [name, { destination: `skills/${name}` }])),
    },
  });
  writeJson(path.join(codexHome, 'plugins', 'installed_plugins.json'), {
    installed: [
      { pluginId: 'dhpk@dhpk', enabled: true, installPath: pluginRoot },
      { pluginId: 'dhpk@dhpk', enabled: false, installPath: disabledRoot },
    ],
  });

  const result = runCli([
    '--project-root', project,
    '--home', home,
    '--codex-home', codexHome,
    '--host', 'codex',
    '--offline',
  ], { HOME: home, CODEX_HOME: codexHome, DHPK_TEST_HOST_MARKER: marker, PATH: path.join(root, 'empty-path') });
  assert.strictEqual(result.status, 1, result.stderr);
  const report = parseReport(result);
  assert.strictEqual(report.schema, 'dhpk.duplicate-discovery.v1');
  assert.strictEqual(report.offline, true);
  const baseline = report.hosts.codex.baseline;
  const pairs = baseline.duplicates.filter((duplicate) => CODEX_PAIRS.includes(duplicate.skillIdentity));
  assert.strictEqual(pairs.length, 13, JSON.stringify(baseline.duplicates.map((duplicate) => duplicate.skillIdentity)));
  for (const pair of pairs) {
    assert.strictEqual(pair.entries.length, 2, pair.skillIdentity);
    assert.deepStrictEqual(pair.entries.map((entry) => entry.discoverySource).sort(), ['codex-project-skills', 'shared-projection']);
    assert.ok(pair.entries.every((entry) => entry.ownershipClass === 'receipt-owned' && entry.scope === 'project' && entry.pluginId === null));
    assert.deepStrictEqual(pair.entries.map((entry) => entry.path).sort(), [
      path.join(project, '.agents', 'skills', pair.skillIdentity),
      path.join(project, '.codex', 'skills', pair.skillIdentity),
    ].sort());
  }
  const simplify = baseline.duplicates.find((duplicate) => duplicate.skillIdentity === 'code-simplify');
  assert.ok(simplify, 'enabled plugin root must participate in the baseline');
  assert.deepStrictEqual(simplify.entries.map((entry) => entry.ownershipClass).sort(), ['plugin', 'unmanaged']);
  assert.strictEqual(simplify.entries.find((entry) => entry.ownershipClass === 'plugin').pluginId, 'dhpk@dhpk');
  assert.strictEqual(simplify.entries.find((entry) => entry.ownershipClass === 'plugin').path, path.join(pluginRoot, 'skills', 'code-simplify'));
  assert.ok(!baseline.duplicates.some((duplicate) => duplicate.skillIdentity === 'library-author'), 'disabled plugin root is not a discovery source');
  assert.ok(!baseline.duplicates.some((duplicate) => duplicate.skillIdentity === 'code-review'));
  const preserved = baseline.preserved.find((entry) => entry.skillIdentity === 'code-review');
  assert.ok(preserved);
  assert.strictEqual(preserved.ownershipClass, 'third-party');
  assert.strictEqual(preserved.path, path.join(project, '.codex', 'skills', 'code-review'));
  assert.strictEqual(baseline.verdict, 'DUPLICATE');
  assert.strictEqual(report.hosts.codex.live.verdict, 'NOT_RUN');
  assert.notStrictEqual(report.hosts.codex.live.verdict, 'PASS');
  assert.strictEqual(report.hosts.codex.live.probe, null);
  assert.strictEqual(fs.existsSync(marker), false, 'offline must not spawn a Host CLI');
});

test('claude baseline names bare-name and enabled plugin overlaps offline, including user scope', () => {
  const root = makeTempDir('dhpk-dup-claude-');
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const fullPlugin = path.join(root, 'full-plugin');
  const litePlugin = path.join(root, 'lite-plugin');
  const disabledPlugin = path.join(root, 'disabled-plugin');
  const marker = path.join(root, 'spawned');
  const bin = path.join(root, 'bin');
  writeStub(bin, 'claude', CLAUDE_STUB);
  writeStub(bin, 'codex', CODEX_STUB);
  writeSkill(path.join(project, '.claude', 'skills'), 'flow-guide');
  writeSkill(path.join(home, '.claude', 'skills'), 'tdd-workflow');
  writeSkill(path.join(home, '.claude', 'skills'), 'vendor-skill');
  writeSkill(path.join(project, '.claude', 'skills'), 'library-author');
  writeSkill(path.join(fullPlugin, 'skills'), 'flow-guide');
  writeSkill(path.join(litePlugin, 'skills'), 'tdd-workflow');
  writeSkill(path.join(disabledPlugin, 'skills'), 'library-author');
  writeJson(path.join(project, '.agents', '.dhpk-installed.json'), {
    entries: [{ name: 'flow-guide', stableId: 'flow-guide' }],
  });
  writeJson(path.join(home, '.claude', 'settings.json'), {
    enabledPlugins: {
      'dhpk@dhpk': true,
      'dhpk-lite@claude-plugins-official': true,
      'dhpk-lite@disabled': false,
    },
  });
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [{ scope: 'user', installPath: fullPlugin, version: '1.2.3' }],
      'dhpk-lite@claude-plugins-official': [{ scope: 'user', installPath: litePlugin, version: '1.2.3' }],
      'dhpk-lite@disabled': [{ scope: 'user', installPath: disabledPlugin, version: '1.2.3' }],
    },
  });

  const result = runCli([
    '--project-root', project,
    '--home', home,
    '--host', 'claude',
    '--offline',
  ], { HOME: home, PATH: bin, DHPK_TEST_HOST_MARKER: marker });
  assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
  const report = parseReport(result);
  const baseline = report.hosts.claude.baseline;
  const flow = baseline.duplicates.find((duplicate) => duplicate.skillIdentity === 'flow-guide');
  const workflow = baseline.duplicates.find((duplicate) => duplicate.skillIdentity === 'tdd-workflow');
  assert.ok(flow && workflow);
  assert.strictEqual(flow.entries.find((entry) => entry.ownershipClass === 'receipt-owned').path, path.join(project, '.claude', 'skills', 'flow-guide'));
  assert.strictEqual(flow.entries.find((entry) => entry.ownershipClass === 'receipt-owned').scope, 'project');
  assert.strictEqual(flow.entries.find((entry) => entry.ownershipClass === 'plugin').path, path.join(fullPlugin, 'skills', 'flow-guide'));
  assert.strictEqual(flow.entries.find((entry) => entry.ownershipClass === 'plugin').pluginId, 'dhpk@dhpk');
  assert.strictEqual(workflow.entries.find((entry) => entry.ownershipClass === 'unmanaged').path, path.join(home, '.claude', 'skills', 'tdd-workflow'));
  assert.strictEqual(workflow.entries.find((entry) => entry.ownershipClass === 'unmanaged').scope, 'user');
  assert.strictEqual(workflow.entries.find((entry) => entry.ownershipClass === 'plugin').pluginId, 'dhpk-lite@claude-plugins-official');
  assert.ok(!baseline.duplicates.some((duplicate) => duplicate.skillIdentity === 'library-author'));
  const preserved = baseline.preserved.find((entry) => entry.skillIdentity === 'vendor-skill');
  assert.ok(preserved);
  assert.strictEqual(preserved.ownershipClass, 'third-party');
  assert.strictEqual(report.hosts.claude.live.verdict, 'NOT_RUN');
  assert.notStrictEqual(report.hosts.claude.live.verdict, 'PASS');
  assert.strictEqual(report.hosts.claude.live.probe, null);
  assert.strictEqual(fs.existsSync(marker), false);
});

test('live Host readback stays separate from the baseline and preserves probe status', () => {
  const root = makeTempDir('dhpk-dup-live-');
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const bin = path.join(root, 'bin');
  const baseArgs = ['--project-root', project, '--home', home, '--codex-home', codexHome];
  fs.mkdirSync(project, { recursive: true });
  writeStub(bin, 'codex', CODEX_STUB);
  writeStub(bin, 'claude', CLAUDE_STUB);
  const skillsFile = path.join(root, 'skills.json');
  const left = path.join(root, 'live-a');
  const right = path.join(root, 'live-b');
  fs.writeFileSync(skillsFile, codexPrompt([
    { name: 'flow-guide', root: left },
    { name: 'flow-guide', root: right },
    { name: 'imagegen', root: left },
  ]));
  const listed = runCli([
    ...baseArgs,
    '--host', 'codex',
  ], {
    HOME: home,
    CODEX_HOME: codexHome,
    PATH: bin,
    DHPK_TEST_CODEX_SKILLS_FILE: skillsFile,
    DHPK_TEST_CODEX_EXIT: '0',
  });
  assert.strictEqual(listed.status, 1, `${listed.stdout}\n${listed.stderr}`);
  const listedReport = parseReport(listed);
  assert.strictEqual(listedReport.hosts.codex.baseline.verdict, 'PASS');
  assert.strictEqual(listedReport.hosts.codex.live.verdict, 'DUPLICATE');
  assert.notStrictEqual(listedReport.hosts.codex.live.verdict, listedReport.hosts.codex.baseline.verdict);
  const livePair = listedReport.hosts.codex.live.duplicates.find((duplicate) => duplicate.skillIdentity === 'flow-guide');
  assert.ok(livePair);
  assert.deepStrictEqual(livePair.entries.map((entry) => entry.path).sort(), [
    path.join(left, 'flow-guide'),
    path.join(right, 'flow-guide'),
  ].sort());
  assert.ok(!listedReport.hosts.codex.live.duplicates.some((duplicate) => duplicate.skillIdentity === 'imagegen'));
  assert.strictEqual(listedReport.hosts.codex.live.probe.command, 'codex');
  assert.deepStrictEqual(listedReport.hosts.codex.live.probe.args, ['debug', 'prompt-input']);
  assert.strictEqual(listedReport.hosts.codex.live.probe.exitCode, 0);
  assert.strictEqual(listedReport.hosts.codex.live.probe.timedOut, false);
  assert.strictEqual(typeof listedReport.hosts.codex.live.probe.durationMs, 'number');
  assert.match(listedReport.hosts.codex.live.probe.stdoutTail, /flow-guide/);
  assert.match(listedReport.hosts.codex.live.probe.stderrTail, /stub-stderr/);

  const timedOut = runCli([
    ...baseArgs,
    '--host', 'codex',
  ], { HOME: home, CODEX_HOME: codexHome, PATH: bin, DHPK_TEST_CODEX_EXIT: '124', DHPK_TEST_CODEX_SKILLS_FILE: skillsFile });
  assert.strictEqual(timedOut.status, 0, timedOut.stderr);
  const timedReport = parseReport(timedOut);
  assert.strictEqual(timedReport.hosts.codex.baseline.verdict, 'PASS');
  assert.strictEqual(timedReport.hosts.codex.live.verdict, 'UNAVAILABLE');
  assert.notStrictEqual(timedReport.hosts.codex.live.verdict, 'PASS');
  assert.strictEqual(timedReport.hosts.codex.live.probe.exitCode, 124);
  assert.strictEqual(timedReport.hosts.codex.live.probe.timedOut, true);
  assert.match(timedReport.hosts.codex.live.probe.stderrTail, /stub-stderr/);

  const failed = runCli([
    ...baseArgs,
    '--host', 'claude',
  ], { HOME: home, CODEX_HOME: codexHome, PATH: bin, DHPK_TEST_CLAUDE_EXIT: '7' });
  assert.strictEqual(failed.status, 0, failed.stderr);
  const failedReport = parseReport(failed);
  assert.strictEqual(failedReport.hosts.claude.baseline.verdict, 'PASS');
  assert.strictEqual(failedReport.hosts.claude.live.verdict, 'UNAVAILABLE');
  assert.strictEqual(failedReport.hosts.claude.live.probe.exitCode, 7);
  assert.strictEqual(failedReport.hosts.claude.live.probe.timedOut, false);
  assert.deepStrictEqual(failedReport.hosts.claude.live.probe.args, ['plugin', 'list', '--json']);

  const pluginsFile = path.join(root, 'plugins.json');
  fs.writeFileSync(pluginsFile, JSON.stringify({
    plugins: [
      { id: 'dhpk@dhpk', enabled: true, scope: 'user', installPath: path.join(root, 'full') },
      { id: 'dhpk-lite@claude-plugins-official', enabled: true, scope: 'user', installPath: path.join(root, 'lite') },
      { id: 'other@example', enabled: true, scope: 'user' },
    ],
  }));
  const both = runCli([
    ...baseArgs,
    '--host', 'claude',
  ], { HOME: home, CODEX_HOME: codexHome, PATH: bin, DHPK_TEST_CLAUDE_PLUGINS_FILE: pluginsFile, DHPK_TEST_CLAUDE_EXIT: '0' });
  assert.strictEqual(both.status, 1, `${both.stdout}\n${both.stderr}`);
  const bothReport = parseReport(both);
  assert.strictEqual(bothReport.hosts.claude.baseline.verdict, 'PASS');
  assert.strictEqual(bothReport.hosts.claude.live.verdict, 'DUPLICATE');
  const pluginIds = bothReport.hosts.claude.live.duplicates.flatMap((duplicate) => duplicate.entries.map((entry) => entry.pluginId)).sort();
  assert.deepStrictEqual(pluginIds, ['dhpk-lite@claude-plugins-official', 'dhpk@dhpk']);

  const missing = runCli([
    ...baseArgs,
    '--host', 'all',
  ], { HOME: home, CODEX_HOME: codexHome, PATH: path.join(root, 'missing-bin') });
  assert.strictEqual(missing.status, 0, missing.stderr);
  const missingReport = parseReport(missing);
  assert.strictEqual(missingReport.hosts.codex.baseline.verdict, 'PASS');
  assert.strictEqual(missingReport.hosts.claude.baseline.verdict, 'PASS');
  assert.strictEqual(missingReport.hosts.codex.live.verdict, 'UNAVAILABLE');
  assert.strictEqual(missingReport.hosts.claude.live.verdict, 'UNAVAILABLE');
  assert.notStrictEqual(missingReport.hosts.codex.live.verdict, 'PASS');
  assert.strictEqual(missingReport.hosts.codex.live.probe.exitCode, null);
  assert.strictEqual(missingReport.hosts.codex.live.probe.timedOut, false);
});

test('invalid arguments exit 2 without a JSON body', () => {
  const result = runCli(['--host', 'cursor'], {});
  assert.strictEqual(result.status, 2, result.stderr);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, /check-duplicate-discovery/);
});

function runCheckWithSourceRoot(argv, sourceRoot, env = process.env) {
  let stdout = '';
  const origWrite = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    return true;
  };
  let status;
  try {
    status = runDuplicateCheck(argv, env, { sourceRoot });
  } finally {
    process.stdout.write = origWrite;
  }
  return { status, report: JSON.parse(stdout) };
}

test('testDuplicateDiscovery_unknownHost_isRefused', () => {
  assert.throws(() => runDuplicateCheck(['--host', 'windsurf', '--offline']), /unknown host 'windsurf'/);
});

test('testDuplicateDiscovery_canonicalCheckoutOverlap_skipsSharedProjectionPair', () => {
  const root = makeTempDir('dup-canonical-overlap-');
  const sourceRoot = path.join(root, 'dhpk-source');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  writeJson(path.join(sourceRoot, 'manifests', 'distribution-inventory.json'), {
    skills: [{ id: 'flow-drive', name: 'flow-drive' }],
  });
  writeSkill(path.join(sourceRoot, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(sourceRoot, '.codex', 'skills'), 'flow-drive');

  const { status, report } = runCheckWithSourceRoot([
    '--project-root', sourceRoot,
    '--home', home,
    '--codex-home', codexHome,
    '--host', 'codex',
    '--offline',
  ], sourceRoot);

  assert.strictEqual(status, 0);
  assert.strictEqual(report.hosts.codex.baseline.verdict, 'PASS');
  assert.deepStrictEqual(report.hosts.codex.baseline.duplicates, []);
});

test('testDuplicateDiscovery_nonOverlappingConsumer_reportsDuplicate', () => {
  const root = makeTempDir('dup-non-overlapping-');
  const sourceRoot = path.join(root, 'dhpk-source');
  const project = path.join(root, 'consumer');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  writeJson(path.join(sourceRoot, 'manifests', 'distribution-inventory.json'), {
    skills: [{ id: 'flow-drive', name: 'flow-drive' }],
  });
  writeSkill(path.join(project, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(project, '.codex', 'skills'), 'flow-drive');

  const { status, report } = runCheckWithSourceRoot([
    '--project-root', project,
    '--home', home,
    '--codex-home', codexHome,
    '--host', 'codex',
    '--offline',
  ], sourceRoot);

  assert.strictEqual(status, 1);
  assert.strictEqual(report.hosts.codex.baseline.verdict, 'DUPLICATE');
  assert.strictEqual(report.hosts.codex.baseline.duplicates.length, 1);
  assert.strictEqual(report.hosts.codex.baseline.duplicates[0].skillIdentity, 'flow-drive');
});

test('testDuplicateDiscovery_canonicalCheckoutOwnPairPlusUserScope_reportsDuplicateInBothLayers', () => {
  const root = makeTempDir('dup-canonical-plus-user-');
  const sourceRoot = path.join(root, 'dhpk-source');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const bin = path.join(root, 'bin');
  const payloadFile = path.join(root, 'codex-prompt.json');
  writeStub(bin, 'codex', CODEX_STUB);
  fs.mkdirSync(codexHome, { recursive: true });
  writeJson(path.join(sourceRoot, 'manifests', 'distribution-inventory.json'), {
    skills: [{ id: 'flow-drive', name: 'flow-drive' }],
  });
  const agentsSkill = writeSkill(path.join(sourceRoot, '.agents', 'skills'), 'flow-drive');
  const codexSkill = writeSkill(path.join(sourceRoot, '.codex', 'skills'), 'flow-drive');
  const userSkill = writeSkill(path.join(home, '.agents', 'skills'), 'flow-drive');
  fs.writeFileSync(payloadFile, codexPrompt([
    { root: path.join(sourceRoot, '.agents', 'skills'), name: 'flow-drive' },
    { root: path.join(sourceRoot, '.codex', 'skills'), name: 'flow-drive' },
    { root: path.join(home, '.agents', 'skills'), name: 'flow-drive' },
  ]));

  const { status, report } = runCheckWithSourceRoot([
    '--project-root', sourceRoot,
    '--home', home,
    '--codex-home', codexHome,
    '--host', 'codex',
  ], sourceRoot, {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    DHPK_TEST_CODEX_SKILLS_FILE: payloadFile,
  });

  assert.strictEqual(status, 1);
  assert.strictEqual(report.hosts.codex.baseline.verdict, 'DUPLICATE');
  assert.strictEqual(report.hosts.codex.baseline.duplicates[0].entries.length, 3);
  assert.ok(report.hosts.codex.baseline.duplicates[0].entries.some((e) => e.path === agentsSkill));
  assert.ok(report.hosts.codex.baseline.duplicates[0].entries.some((e) => e.path === codexSkill));
  assert.ok(report.hosts.codex.baseline.duplicates[0].entries.some((e) => e.path === userSkill));
  assert.strictEqual(report.hosts.codex.live.verdict, 'DUPLICATE');
  assert.strictEqual(report.hosts.codex.live.duplicates[0].entries.length, 3);
});

test('testDuplicateDiscovery_canonicalCheckoutOwnPairLiveOnly_passes', () => {
  const root = makeTempDir('dup-canonical-live-own-');
  const sourceRoot = path.join(root, 'dhpk-source');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const bin = path.join(root, 'bin');
  const payloadFile = path.join(root, 'codex-prompt.json');
  writeStub(bin, 'codex', CODEX_STUB);
  fs.mkdirSync(codexHome, { recursive: true });
  writeJson(path.join(sourceRoot, 'manifests', 'distribution-inventory.json'), {
    skills: [{ id: 'flow-drive', name: 'flow-drive' }],
  });
  writeSkill(path.join(sourceRoot, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(sourceRoot, '.codex', 'skills'), 'flow-drive');
  fs.writeFileSync(payloadFile, codexPrompt([
    { root: path.join(sourceRoot, '.agents', 'skills'), name: 'flow-drive' },
    { root: path.join(sourceRoot, '.codex', 'skills'), name: 'flow-drive' },
  ]));

  const { status, report } = runCheckWithSourceRoot([
    '--project-root', sourceRoot,
    '--home', home,
    '--codex-home', codexHome,
    '--host', 'codex',
  ], sourceRoot, {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    DHPK_TEST_CODEX_SKILLS_FILE: payloadFile,
  });

  assert.strictEqual(status, 0);
  assert.strictEqual(report.hosts.codex.baseline.verdict, 'PASS');
  assert.strictEqual(report.hosts.codex.live.verdict, 'PASS');
});

test('testDuplicateDiscovery_canonicalCheckoutProjectAgentsPlusCodexPluginCache_reportsDuplicate', () => {
  const root = makeTempDir('dup-canonical-plugin-');
  const sourceRoot = path.join(root, 'dhpk-source');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const pluginInstall = path.join(codexHome, 'plugins', 'cache', 'dhpk', 'dhpk', '1.0.0');
  fs.mkdirSync(codexHome, { recursive: true });
  writeJson(path.join(sourceRoot, 'manifests', 'distribution-inventory.json'), {
    skills: [{ id: 'flow-drive', name: 'flow-drive' }],
  });
  writeSkill(path.join(sourceRoot, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(pluginInstall, 'skills'), 'flow-drive');
  writeJson(path.join(codexHome, 'plugins', 'installed_plugins.json'), {
    installed: [{ pluginId: 'dhpk@dhpk', installPath: pluginInstall, scope: 'user', enabled: true }],
  });

  const { status, report } = runCheckWithSourceRoot([
    '--project-root', sourceRoot,
    '--home', home,
    '--codex-home', codexHome,
    '--host', 'codex',
    '--offline',
  ], sourceRoot);

  assert.strictEqual(status, 1);
  assert.strictEqual(report.hosts.codex.baseline.verdict, 'DUPLICATE');
  assert.strictEqual(report.hosts.codex.baseline.duplicates[0].entries.length, 2);
});

test('testDuplicateDiscovery_cliSpawn_reportsCanonicalCheckoutMarkerAndNonOverlappingDuplicate', () => {
  const root = makeTempDir('dup-cli-marker-');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const consumer = path.join(root, 'consumer');
  const repoRoot = path.join(__dirname, '..');
  fs.mkdirSync(codexHome, { recursive: true });

  const canonicalResult = runCli([
    '--project-root', repoRoot,
    '--home', home,
    '--codex-home', codexHome,
    '--host', 'codex',
    '--offline',
  ], { HOME: home, CODEX_HOME: codexHome });
  assert.strictEqual(canonicalResult.status, 0, canonicalResult.stderr);
  const canonicalReport = parseReport(canonicalResult);
  assert.strictEqual(canonicalReport.hosts.codex.canonicalCheckout, true);
  assert.strictEqual(canonicalReport.hosts.codex.baseline.verdict, 'PASS');

  writeSkill(path.join(consumer, '.agents', 'skills'), 'flow-drive');
  writeSkill(path.join(consumer, '.codex', 'skills'), 'flow-drive');
  const consumerResult = runCli([
    '--project-root', consumer,
    '--home', home,
    '--codex-home', codexHome,
    '--host', 'codex',
    '--offline',
  ], { HOME: home, CODEX_HOME: codexHome });
  assert.strictEqual(consumerResult.status, 1, consumerResult.stderr);
  const consumerReport = parseReport(consumerResult);
  assert.notStrictEqual(consumerReport.hosts.codex.canonicalCheckout, true);
  assert.strictEqual(consumerReport.hosts.codex.baseline.verdict, 'DUPLICATE');
});

// --- claude baseline ---

// Claude baseline roots and physical-path merging (#1610, #1604). The baseline
// counts only entries Claude Code loads: user and project Claude skill
// directories plus enabled plugin skill roots. Shared projection trees count
// only through a Claude Host Binding link. All fixtures are disposable trees.

const CLAUDE_BASELINE_CLI = path.join(REPO, 'scripts', 'ci', 'check-duplicate-discovery.js');

function enablePlugin({ home, root }, names) {
  const plugin = path.join(root, 'plugin');
  for (const name of names) writeSkillClaudeBaseline(path.join(plugin, 'skills'), name);
  writeJsonClaudeBaseline(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': true } });
  writeJsonClaudeBaseline(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { 'dhpk@dhpk': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] },
  });
  return plugin;
}

function receipt(project, names) {
  writeJsonClaudeBaseline(path.join(project, '.agents', 'skills', '.dhpk-projection.json'), {
    entries: names.map((name) => ({ name, stableId: name })),
  });
}

function baseline({ project, home }) {
  const result = spawnSync(process.execPath, [
    CLAUDE_BASELINE_CLI, '--host', 'claude', '--offline', '--project-root', project, '--home', home,
  ], { encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 20000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  return JSON.parse(result.stdout).hosts.claude.baseline;
}

function sources(group) {
  return group.entries.map((entry) => entry.discoverySource).sort();
}

test('claude baseline ignores an unbound shared projection entry beside an enabled plugin skill', () => {
  const tree = newTree('shared');
  writeSkillClaudeBaseline(path.join(tree.project, '.agents', 'skills'), 'flow-guide');
  receipt(tree.project, ['flow-guide']);
  enablePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'PASS', JSON.stringify(report.duplicates));
  assert.deepStrictEqual(report.duplicates, []);
});

test('claude baseline ignores an unbound sibling-artifact skill beside an enabled plugin skill', () => {
  const tree = newTree('sibling');
  writeSkillClaudeBaseline(path.join(tree.project, '.agents', 'claude-skills'), 'flow-guide');
  enablePlugin(tree, ['flow-guide']);
  assert.strictEqual(baseline(tree).verdict, 'PASS');
});

test('claude baseline counts a user-level shared skill only through a user Claude skill link', () => {
  const tree = newTree('user-shared');
  writeSkillClaudeBaseline(path.join(tree.home, '.agents', 'skills'), 'flow-guide');
  enablePlugin(tree, ['code-trace']);
  assert.strictEqual(baseline(tree).verdict, 'PASS');

  enablePlugin(tree, ['flow-guide']);
  link('../../.agents/skills/flow-guide', path.join(tree.home, '.claude', 'skills', 'flow-guide'));
  const report = baseline(tree);
  assert.strictEqual(report.duplicates.length, 1);
  const [group] = report.duplicates;
  assert.deepStrictEqual(sources(group), ['claude-user-skills', 'plugin']);
  assert.strictEqual(group.entries.find((entry) => entry.discoverySource === 'claude-user-skills').path,
    path.join(tree.home, '.claude', 'skills', 'flow-guide'));
});

test('claude baseline reports a project Host Binding once as receipt-owned and keeps the plugin pair a duplicate', () => {
  const tree = newTree('binding');
  writeSkillClaudeBaseline(path.join(tree.project, '.agents', 'skills'), 'flow-guide');
  receipt(tree.project, ['flow-guide']);
  link('../../.agents/skills/flow-guide', path.join(tree.project, '.claude', 'skills', 'flow-guide'));
  assert.strictEqual(baseline(tree).verdict, 'PASS');

  enablePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'DUPLICATE');
  const [group] = report.duplicates;
  assert.deepStrictEqual(sources(group), ['claude-project-skills', 'plugin']);
  const binding = group.entries.find((entry) => entry.discoverySource === 'claude-project-skills');
  assert.strictEqual(binding.ownershipClass, 'receipt-owned');
  assert.strictEqual(binding.path, path.join(tree.project, '.claude', 'skills', 'flow-guide'));
});

test('claude baseline keeps a bare real project skill plus an enabled plugin skill a duplicate', () => {
  const tree = newTree('bare');
  writeSkillClaudeBaseline(path.join(tree.project, '.claude', 'skills'), 'flow-guide');
  enablePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'DUPLICATE');
  assert.deepStrictEqual(sources(report.duplicates[0]), ['claude-project-skills', 'plugin']);
});

test('claude baseline is clean after the project update withdraws the binding for an enabled plugin', () => {
  const fixture = pluginFixture('update-enabled');
  generate(fixture, ['--claude-plugin-state', 'inactive']);
  generate(fixture, ['--update']);
  assert.strictEqual(fs.existsSync(path.join(fixture.project, '.claude', 'skills', 'flow-guide')), false);
  const report = baseline(fixture);
  assert.strictEqual(report.verdict, 'PASS', JSON.stringify(report.duplicates.map((d) => [d.skillIdentity, sources(d)])));
});

test('claude baseline reports exactly the binding and plugin entry when the project was synced while the plugin was inactive', () => {
  const fixture = pluginFixture('update-inactive');
  generate(fixture, ['--claude-plugin-state', 'inactive']);
  const report = baseline(fixture);
  assert.strictEqual(report.verdict, 'DUPLICATE');
  assert.deepStrictEqual(report.duplicates.map((d) => d.skillIdentity), ['flow-guide']);
  assert.deepStrictEqual(sources(report.duplicates[0]), ['claude-project-skills', 'plugin']);
});

// #1604: entries that resolve to one physical directory merge into one.
test('claude baseline merges a user Claude skill link to a user-level shared skill into one entry', () => {
  const tree = newTree('alias-user');
  writeSkillClaudeBaseline(path.join(tree.home, '.agents', 'skills'), 'code-review');
  link('../../.agents/skills/code-review', path.join(tree.home, '.claude', 'skills', 'code-review'));
  assert.strictEqual(baseline(tree).verdict, 'PASS');
});

test('claude baseline merges a project Claude skill link to a sibling artifact into the Claude skill path', () => {
  const tree = newTree('alias-sibling');
  writeSkillClaudeBaseline(path.join(tree.project, '.agents', 'claude-skills'), 'flow-guide');
  link('../../.agents/claude-skills/flow-guide', path.join(tree.project, '.claude', 'skills', 'flow-guide'));
  assert.strictEqual(baseline(tree).verdict, 'PASS');
  enablePlugin(tree, ['flow-guide']);
  const [group] = baseline(tree).duplicates;
  assert.strictEqual(group.entries.length, 2);
  assert.strictEqual(group.entries.find((entry) => entry.discoverySource !== 'plugin').path,
    path.join(tree.project, '.claude', 'skills', 'flow-guide'));
});

test('claude baseline gives one entry per skill for a directory-level link to the shared tree', () => {
  const tree = newTree('alias-dirlink');
  writeSkillClaudeBaseline(path.join(tree.project, '.agents', 'skills'), 'flow-guide');
  writeSkillClaudeBaseline(path.join(tree.project, '.agents', 'skills'), 'code-trace');
  fs.mkdirSync(path.join(tree.project, '.claude'), { recursive: true });
  link('../.agents/skills', path.join(tree.project, '.claude', 'skills'));
  enablePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.deepStrictEqual(report.duplicates.map((d) => d.skillIdentity), ['flow-guide']);
  assert.strictEqual(report.duplicates[0].entries.length, 2);
});

test('claude baseline reports two real third-party directories with one name as a foreign collision, not a duplicate', () => {
  const tree = newTree('two-real');
  writeSkillClaudeBaseline(path.join(tree.home, '.claude', 'skills'), 'vendor-skill');
  writeSkillClaudeBaseline(path.join(tree.project, '.claude', 'skills'), 'vendor-skill');
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'PASS');
  assert.deepStrictEqual(report.duplicates, []);
  assert.strictEqual(report.foreignCollisions.length, 1);
  assert.deepStrictEqual(sources(report.foreignCollisions[0]), ['claude-project-skills', 'claude-user-skills']);
});

test('claude baseline keeps two real directories of a dhpk inventory skill in user and project skills a duplicate', () => {
  const tree = newTree('two-real-inventory');
  writeSkillClaudeBaseline(path.join(tree.home, '.claude', 'skills'), 'flow-guide');
  writeSkillClaudeBaseline(path.join(tree.project, '.claude', 'skills'), 'flow-guide');
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'DUPLICATE');
  assert.strictEqual(report.duplicates.length, 1);
  assert.deepStrictEqual(sources(report.duplicates[0]), ['claude-project-skills', 'claude-user-skills']);
});

test('claude baseline never merges a link into a plugin skill directory with the plugin entry', () => {
  const tree = newTree('plugin-link');
  const plugin = enablePlugin(tree, ['flow-guide']);
  link(path.join(plugin, 'skills', 'flow-guide'), path.join(tree.home, '.claude', 'skills', 'flow-guide'));
  const report = baseline(tree);
  assert.strictEqual(report.duplicates.length, 1);
  assert.deepStrictEqual(sources(report.duplicates[0]), ['claude-user-skills', 'plugin']);
});

test('claude baseline skips a dangling link and does not modify the tree', () => {
  const tree = newTree('dangling');
  link('../../.agents/skills/gone', path.join(tree.home, '.claude', 'skills', 'gone'));
  writeSkillClaudeBaseline(path.join(tree.home, '.agents', 'skills'), 'code-review');
  link('../../.agents/skills/code-review', path.join(tree.home, '.claude', 'skills', 'code-review'));
  const before = treeListing(tree.root);
  assert.strictEqual(baseline(tree).verdict, 'PASS');
  assert.deepStrictEqual(treeListing(tree.root), before);
});

test('claude baseline merges user and project Claude skill links to one physical directory, keeping a stable path', () => {
  const tree = newTree('alias-both');
  const shared = writeSkillClaudeBaseline(path.join(tree.root, 'elsewhere'), 'flow-guide');
  link(shared, path.join(tree.home, '.claude', 'skills', 'flow-guide'));
  link(shared, path.join(tree.project, '.claude', 'skills', 'flow-guide'));
  assert.strictEqual(baseline(tree).verdict, 'PASS');
  enablePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.strictEqual(report.duplicates.length, 1);
  const kept = report.duplicates[0].entries.filter((entry) => entry.discoverySource !== 'plugin');
  assert.deepStrictEqual(kept.map((entry) => entry.path), [path.join(tree.home, '.claude', 'skills', 'flow-guide')]);
  assert.deepStrictEqual(baseline(tree), report);
});

// #2397: one plugin installed at user and project scope is one entry per skill.
function enableTwoScopePlugin(tree, names) {
  enablePlugin(tree, names);
  const projectPlugin = path.join(tree.root, 'project-plugin');
  for (const name of names) writeSkillClaudeBaseline(path.join(projectPlugin, 'skills'), name);
  writeJsonClaudeBaseline(path.join(tree.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [
        { scope: 'user', installPath: path.join(tree.root, 'plugin'), version: '1.0.0' },
        { scope: 'project', projectPath: tree.project, installPath: projectPlugin, version: '2.0.0' },
      ],
    },
  });
}

test('claude baseline counts one plugin installed at two scopes once', () => {
  const tree = newTree('two-scope');
  enableTwoScopePlugin(tree, ['flow-guide', 'code-trace']);
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'PASS', JSON.stringify(report.duplicates));
});

test('claude baseline keeps a project skill beside a two-scope plugin a duplicate with one plugin entry', () => {
  const tree = newTree('two-scope-project-skill');
  writeSkillClaudeBaseline(path.join(tree.project, '.claude', 'skills'), 'flow-guide');
  enableTwoScopePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.strictEqual(report.duplicates.length, 1);
  assert.deepStrictEqual(sources(report.duplicates[0]), ['claude-project-skills', 'plugin']);
});

function treeListing(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) out.push(`${full} -> ${fs.readlinkSync(full)}`);
      else if (stat.isDirectory()) { out.push(full); walk(full); } else out.push(`${full} ${fs.readFileSync(full, 'utf8')}`);
    }
  };
  walk(dir);
  return out;
}

run('duplicate-discovery');
