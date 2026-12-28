'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { MACOS_INSTALLER_FILES, runMacosInstallerSubset } = require('./_lib/macos-installer-files');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { setup, runCli, runLifecycle, parseJson, leftoverReceipt, writeFile } = require('./_lib/dhpk-install-update-fixtures');
const { stubCodex } = require('./_lib/dhpk-install-probe-stub');
const { completeSurfaceRemediation } = require('../scripts/lib/dhpk-install-status-remediation');
const routes = require('../scripts/lib/retired-install-routes');
const { agyNativeSteps } = require('../scripts/lib/agy-plugin-install');
const { loadAgyPathContract } = require('../scripts/lib/agy-path-contract');

// --- installer route contract ---

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');

// The native steps depend on what the home holds, so the runs get an empty one.
const HOME = makeTempDir('dhpk-route-home-');

function invoke(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME } });
}

test('Agent Plugin and AGY help list the kept wrapper action', () => {
  for (const surface of ['agent-plugin', 'agy-plugin']) {
    const result = invoke([surface, '--help']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`usage: dhpk install ${surface}`));
    assert.match(result.stdout, /^actions: status$/m);
  }
});

test('unsupported writes remain parseable and return structured blocking results', () => {
  for (const args of [['agent-plugin', 'uninstall', '--scope', 'user', '--json'], ['agy-plugin', 'uninstall', '--json']]) {
    const result = invoke(args);
    assert.strictEqual(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.lifecycle.verdict, 'BLOCKED');
    assert.ok(report.diagnostics.some((diagnostic) => diagnostic.code === 'NOT_IMPLEMENTED'));
  }
});

// A dhpk checkout as `--source` reads it: the inventory and the plugin name.
function checkout(pluginName) {
  const root = makeTempDir('dhpk-route-source-');
  fs.mkdirSync(path.join(root, 'manifests'));
  fs.mkdirSync(path.join(root, '.claude-plugin'));
  fs.copyFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), path.join(root, 'manifests', 'distribution-inventory.json'));
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: pluginName, version: '1.0.0' }));
  return root;
}

test('cursor status reports a leftover receipt with a source checkout that has no cursor/ tree', () => {
  const project = makeTempDir('dhpk-route-project-');
  const receipt = path.join(project, '.cursor', '.dhpk-installed.json');
  fs.mkdirSync(path.dirname(receipt));
  fs.writeFileSync(receipt, '{}');
  const result = invoke(['cursor', 'status', '--source', checkout('dhpk'), '--project-root', project, '--offline', '--json']);
  const report = JSON.parse(result.stdout);
  assert.ok(!report.summary.blockedReasons.includes('INVALID_SOURCE'), result.stdout);
  assert.ok(report.diagnostics.some((diagnostic) => (diagnostic.affectedPaths || []).some((file) => file.endsWith(path.join('.cursor', '.dhpk-installed.json')))), result.stdout);
});

test('cursor status refuses a source that is no dhpk checkout', () => {
  for (const source of [path.join(ROOT, 'absent-source'), checkout('other'), makeTempDir('dhpk-route-empty-')]) {
    const result = invoke(['cursor', 'status', '--source', source, '--offline', '--json']);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.deepStrictEqual(JSON.parse(result.stdout).summary.blockedReasons, ['INVALID_SOURCE']);
  }
});

test('agent-plugin version drift remediation names the linked checkout rebuild', () => {
  const report = completeSurfaceRemediation({
    surface: 'agent-plugin',
    diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
    remediation: [],
  }, { projectRoot: '/tmp/project', root: ROOT });
  assert.ok(report.remediation.some((entry) => /matrix/.test(entry.summary)));
});

// Cursor has no supported native route, so its step has no command (#2542).
test('AGY and Agent Plugin plans are refused with the step of their Host', () => {
  for (const surface of ['agy-plugin', 'agent-plugin']) {
    const result = invoke([surface, 'plan', ...(surface === 'agent-plugin' ? ['--scope', 'user'] : []), '--json']);
    assert.strictEqual(result.status, 2, `${surface}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE']);
    if (surface === 'agy-plugin') {
      assert.ok(report.remediation.some((entry) => /dist\/plugin/.test(entry.command || '')), result.stdout);
      continue;
    }
    assert.deepStrictEqual(report.remediation.map((entry) => [entry.kind, entry.command]),
      [['manual-inspection', null]], result.stdout);
    assert.match(report.remediation[0].summary, /^This release has no supported native route for Cursor: /);
  }
});

test('AGY drift remediation names the native step, not a package preview', () => {
  const report = completeSurfaceRemediation({
    surface: 'agy-plugin',
    diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
    remediation: [],
  }, { projectRoot: '/tmp/project', root: ROOT });
  const commands = report.remediation.map((entry) => entry.command || '');
  assert.ok(commands.some((command) => command.includes('agy plugin install ')), commands.join('\n'));
  assert.ok(!commands.some((command) => command.includes('install-agy-plugin.js')), commands.join('\n'));
});

// --- macos installer files ---

test('Darwin installer subset lists existing files', () => {
  const files = MACOS_INSTALLER_FILES.map((entry) => entry.file);
  assert.deepStrictEqual(files, [
    'tests/physical-tmpdir.test.js',
    'tests/cli-dispatch-launcher.test.js',
    'tests/run-bounded-node-test.test.js',
    'tests/content-fingerprint.test.js',
    'tests/content-fingerprint-tree-merkle.test.js',
    'tests/harness-operation-receipts.test.js',
  ]);
  for (const entry of MACOS_INSTALLER_FILES) {
    assert.ok(fs.existsSync(path.join(ROOT, entry.file)), entry.file);
  }
});

test('macos-installer job runs the shared installer subset list', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const job = workflow.split(/\n  macos-installer:\n/)[1];
  assert.ok(job, 'ci.yml must define macos-installer');
  const untilLint = job.split(/\n  lint:\n/)[0];
  assert.match(untilLint, /run: node tests\/_lib\/macos-installer-files\.js/);
  assert.doesNotMatch(untilLint, /run: node tests\/install-codex-skills\.test\.js/);
});

test('macOS runner preserves order and environment overrides and stops on failure', () => {
  const calls = [];
  const stopAt = 1;
  const result = runMacosInstallerSubset({
    execPath: '/node',
    cwd: '/checkout',
    env: { PATH: '/safe/bin', TMPDIR: '/parent/tmp', TEST_MARKER: 'keep' },
    spawn(execPath, args, options) {
      calls.push({ execPath, args, options });
      return { status: args[0] === MACOS_INSTALLER_FILES[stopAt].file ? 7 : 0 };
    },
  });

  assert.strictEqual(result, 7);
  assert.deepStrictEqual(
    calls.map((call) => call.args[0]),
    MACOS_INSTALLER_FILES.slice(0, stopAt + 1).map((entry) => entry.file),
  );
  for (const call of calls) {
    assert.strictEqual(call.execPath, '/node');
    assert.strictEqual(call.args.length, 1);
    assert.deepStrictEqual(call.options.stdio, 'inherit');
    assert.strictEqual(call.options.cwd, '/checkout');
    assert.strictEqual(call.options.env.PATH, '/safe/bin');
    assert.strictEqual(call.options.env.TEST_MARKER, 'keep');
  }
  assert.strictEqual(calls[0].options.env.TMPDIR, '/parent/tmp');
});

test('macos-installer job runs the subset once, under the runner interpreter only', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const job = workflow.split(/\n  macos-installer:\n/)[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0];
  assert.strictEqual(job.split('run: node tests/_lib/macos-installer-files.js').length - 1, 1);
  assert.doesNotMatch(job, /apple-python|python3/i, 'the installers no longer use python3');
});

test('the subset runner accepts no arguments', () => {
  const { main } = require('./_lib/macos-installer-files');
  const errors = [];
  assert.strictEqual(main(['--apple-python'], { logError: (message) => errors.push(message) }), 2);
  assert.match(errors[0], /unknown argument\(s\): --apple-python/);
  assert.strictEqual(main([], { runSubset: () => 0 }), 0);
});

// --- node only path ---

// Guard for the node-only PATH shared by the consumer and harness CLI tests:
// globally installed agent CLIs must not leak onto it.

function resolveOnPath(name) {
  for (const dir of NODE_BASH_ONLY_PATH.split(path.delimiter)) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (_error) {
      // Not present or not executable in this entry.
    }
  }
  return null;
}

for (const cli of ['claude', 'codex', 'cursor-agent', 'agy']) {
  test(`${cli} does not resolve on the node-only PATH`, () => {
    assert.strictEqual(resolveOnPath(cli), null);
  });
}

test('node resolves on the node-only PATH', () => {
  assert.ok(resolveOnPath('node'));
});

// --- retired installer removed ---

// ADR-0045, #2482: the project sync installer is deleted. What stays is one
// message for its commands and one status diagnostic for a leftover receipt.

const RECEIPTS = [
  { host: 'Codex', surface: 'codex-native', receipt: path.join('.codex', '.dhpk-installed.json'), native: /codex plugin add dhpk@dhpk/ },
  { host: 'Cursor', surface: 'cursor', receipt: path.join('.cursor', '.dhpk-installed.json'), native: /^This release has no supported native route for Cursor: / },
];
const SECRET = 'leftover-receipt-content-marker';

function lastRelease() {
  assert.match(String(routes.LAST_UNINSTALL_RELEASE), /^\d+\.\d+\.\d+$/);
  return routes.LAST_UNINSTALL_RELEASE;
}

// A project copy needs a temporary directory, and this one cannot exist.
const noCopy = (env) => ({ ...env, extraEnv: { TMPDIR: path.join(env.root, 'absent', 'tmp') } });

test('a deleted surface or recover ends with exit status 64 and one message', () => {
  const release = lastRelease();
  const env = setup('removed-commands');
  const calls = [
    ['codex-sync', 'status'], ['codex-sync', 'install'], ['codex-sync', 'uninstall'], ['codex-sync', '--help'],
    ['--recover'], ['cursor', 'recover'], ['claude', 'recover'],
  ];
  const messages = new Set();
  for (const args of calls) {
    const label = args.join(' ');
    const result = runCli([...args, '--project-root', env.project], noCopy(env));
    assert.strictEqual(result.status, 64, `${label}\n${result.stdout}\n${result.stderr}`);
    assert.strictEqual(result.stdout, '', label);
    assert.match(result.stderr, /native route/, label);
    assert.match(result.stderr, /Cursor has no supported one/, label);
    assert.ok(result.stderr.includes(release), `${label}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /\n\s+at /, label);
    messages.add(result.stderr);
  }
  assert.strictEqual(messages.size, 1, [...messages].join(''));
  assert.deepStrictEqual(fs.readdirSync(env.project), ['.git']);
});

test('cursor install stays RETIRED_ROUTE with exit status 2 and keeps only status', () => {
  const env = setup('removed-cursor-install');
  const result = runCli(['cursor', 'install', '--project-root', env.project, '--json'], noCopy(env));
  assert.strictEqual(result.status, 2, `${result.stdout}\n${result.stderr}`);
  const report = parseJson(result, 'cursor install');
  assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE']);
  assert.match(report.diagnostics[0].message, /Only status remains for this surface\./);
  assert.ok(!report.remediation.some((entry) => /uninstall/.test(entry.command || '')), JSON.stringify(report.remediation));
});

for (const { host, surface, receipt, native } of RECEIPTS) {
  test(`status reports a leftover ${host} receipt once, by its presence alone`, () => {
    const release = lastRelease();
    const env = setup('removed-receipt');
    // Not valid JSON: the content is never read.
    writeFile(path.join(env.project, receipt), `{${SECRET}`);
    const result = runCli([surface, 'status', '--offline', '--json', '--project-root', env.project], noCopy(env));
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(SECRET));
    const report = parseJson(result, host).surfaces[surface];
    const found = report.diagnostics.filter((item) => item.code === 'RETIRED_ROUTE');
    assert.strictEqual(found.length, 1, JSON.stringify(report.diagnostics));
    assert.strictEqual(found[0].severity, 'drift');
    assert.deepStrictEqual(found[0].affectedPaths, [path.join(env.project, receipt)]);
    const [first, ...steps] = found[0].remediation;
    assert.match(first.summary, /this release cannot uninstall it/i);
    assert.ok(first.summary.includes(release), first.summary);
    // A Host without a supported native route has a step without a command.
    assert.match(steps.map((entry) => entry.command || entry.summary).join('\n'), native);
    assert.ok(!found[0].remediation.some((entry) => /dhpk-install \S+ uninstall|--uninstall/.test(entry.command || '')));
  });
}

test('status gives a project without a receipt no RETIRED_ROUTE diagnostic', () => {
  const env = setup('removed-no-receipt');
  for (const { surface } of RECEIPTS) {
    const result = runCli([surface, 'status', '--offline', '--json', '--project-root', env.project], noCopy(env));
    const report = parseJson(result, surface);
    assert.ok(!report.diagnostics.some((item) => item.code === 'RETIRED_ROUTE'), JSON.stringify(report.diagnostics));
  }
});

// The fragment of this change leaves changelog.d with the release bump that
// follows it, so until then the constant is the version in package.json.
test('the last release with the uninstall follows package.json until the release bump', () => {
  if (!fs.existsSync(path.join(ROOT, 'changelog.d', 'feat.delete-retired-installers.md'))) return;
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(lastRelease(), version);
});

test('every text that names the last release with the uninstall names the same one', () => {
  const release = lastRelease();
  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
  for (const file of ['docs/platform-installation.md', 'docs/platform-installation.zh-TW.md']) {
    const section = read(file).split('<a id="last-release-with-uninstall"></a>')[1].split('<a id=')[0];
    assert.ok(section.includes(`**${release}**`), file);
    assert.ok(section.includes(`git clone --branch v${release} `), file);
  }
  assert.ok(read('skills/dhpk-setup/scripts/codex-agents.js').includes(`use dhpk ${release}, the last release that can`));
  const fragment = path.join('changelog.d', 'feat.delete-retired-installers.md');
  if (fs.existsSync(path.join(ROOT, fragment))) assert.ok(read(fragment).includes(`${release} is the last release with the uninstall`));
});

const codexRow = (report) => report.rows.find((row) => row.surface === 'codex-native');

test('update --all keeps the Codex plugin update when only the skill listing fails', () => {
  const env = setup('removed-listing-fails');
  stubCodex(env, { enabled: true, listing: '[]' });
  const report = runLifecycle(env, ['update', '--all', '--dry-run']);
  assert.strictEqual(codexRow(report).result, 'HOST_OWNED', JSON.stringify(codexRow(report)));
  assert.strictEqual(report.exitCode, 0);
  assert.ok(report.hostActions.some((item) => item.surface === 'codex-native'));
});

test('a leftover Codex receipt beside the installed native plugin keeps the plugin update', () => {
  const env = setup('removed-receipt-and-plugin');
  stubCodex(env, { enabled: true });
  leftoverReceipt(env);
  const report = runLifecycle(env, ['update', '--all', '--dry-run']);
  assert.strictEqual(codexRow(report).result, 'RETIRED');
  assert.ok(report.hostActions.some((item) => item.surface === 'codex-native'));
  const { remediation } = codexRow(report);
  assert.match(remediation[0].summary, /must not be active together/);
  assert.ok(!remediation.some((entry) => /codex plugin (add|marketplace)/.test(entry.command || '')), JSON.stringify(remediation));
});

test('a Cursor row prints each step once', () => {
  const env = setup('removed-cursor-steps');
  leftoverReceipt(env, '.cursor');
  for (const name of ['dhpk', 'dhpk-cursor']) {
    writeFile(path.join(env.home, '.cursor', 'plugins', 'local', name, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name, version: '0.0.1' }));
  }
  const row = runLifecycle(env, ['update', '--all', '--dry-run']).rows.find((item) => item.surface === 'cursor');
  const steps = row.remediation.map((entry) => JSON.stringify(entry));
  assert.ok(steps.length > 1, steps.join());
  assert.strictEqual(new Set(steps).size, steps.length, steps.join('\n'));
});

test('cursor uninstall names the last release that can do it', () => {
  const report = runLifecycle(setup('removed-cursor-uninstall'), ['cursor', 'uninstall']);
  assert.strictEqual(report.exitCode, 2);
  assert.ok(report.remediation[0].summary.includes(lastRelease()), JSON.stringify(report.remediation));
});

test('the AGY help says that the native install replaces the directory', () => {
  const env = setup('removed-agy-help');
  const { stdout } = runCli(['agy-plugin', '--help'], env);
  assert.match(stdout, /replaces an existing directory[\s\S]*docs\/platform-installation\.md#native-agy/);
});

test('only an install at the canonical path is one that the native AGY install replaces', () => {
  const contract = loadAgyPathContract(ROOT);
  const summaryOf = (relative) => {
    const env = setup('removed-agy-path');
    const root = path.join(env.home, relative);
    writeFile(path.join(root, 'note.md'), 'mine\n');
    return agyNativeSteps([root]).map((entry) => entry.summary).join('\n');
  };
  assert.match(summaryOf(contract.canonical_relative), /native install replaces the directory at /);
  const legacy = summaryOf(contract.legacy_relatives[0]);
  assert.match(legacy, /Back up /);
  assert.doesNotMatch(legacy, /replaces the directory/);
});

// #2483: the AGY install library keeps only what status and dhpk-install read.
test('the AGY install library exports only what status and dhpk-install read', () => {
  assert.deepStrictEqual(Object.keys(require('../scripts/lib/agy-plugin-install')).sort(), [
    'agyNativeSteps',
    'agyRemovalRemediation',
    'installedAgyRoots',
    'observeAgyInstallCandidate',
    'ownedAgyRemovals',
    'readNativeAgyPackage',
    'resolveAgyInstallCandidates',
  ]);
});

run('installer-files');
