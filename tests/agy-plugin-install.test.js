'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { writeOwnedAgyInstall } = require('./_lib/agy-owned-install-fixture');
const {
  resolveAgyInstallCandidates,
  observeAgyInstallCandidate,
  installedAgyRoots,
} = require('../scripts/lib/agy-plugin-install');
const {
  DEFAULT_PATH_CONTRACT,
  agyPathMatchers,
  loadAgyPathContract,
  resolveAgyInstallPaths,
  validateAgyPathContract,
} = require('../scripts/lib/agy-path-contract');
const { rewriteCursorHarnessBody, rewriteCursorNativeAgentBody } = require('../scripts/lib/cursor-harness-adapt');
const {
  NATIVE_AGENT_SUPPORT_FILES,
  rewriteAgyNativeAgentBody,
  rewriteAgyNativeSupportBody,
  rewriteCursorNativeSupportBody,
} = require('../scripts/lib/native-agent-support');
const { NATIVE_AGENT_TRAP_FILES } = require('../scripts/lib/standalone-package-assets');

// --- agy plugin install ---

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
const withTmp = (fn) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agy-install-test-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
};
const rt = (name, fn) => test(name, () => withTmp((root) => fn(root, path.join(root, 'package'))));
const ownedInstall = (home, relative = CANONICAL) => writeOwnedAgyInstall(path.join(home, relative), { version: SOURCE_VERSION });
const observe = (root) => observeAgyInstallCandidate({ role: 'target', root });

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

// --- native agent support ---

const CLAUDE_ROOT = '${' + 'CLAUDE_PLUGIN_ROOT}';
const CURSOR_ROOT = '${' + 'CURSOR_PLUGIN_ROOT}';
const CLI_WORKER_CONTRACT = 'agent-traps/_common/cli-worker-contract.md';

test('CLI agent roles link the shared worker contract and native packages ship it', () => {
  assert.ok(NATIVE_AGENT_TRAP_FILES.includes(CLI_WORKER_CONTRACT));
});

test('project-sync Cursor rewrite still targets the consumer .cursor tree', () => {
  const rewritten = rewriteCursorHarnessBody(`Load ${CLAUDE_ROOT}/agent-traps/_common/prompt-defense.md`);
  assert.match(rewritten, /\.cursor\/dhpk\/agent-traps\/_common\/prompt-defense\.md/);
  assert.ok(!rewritten.includes(CURSOR_ROOT));
});

test('Cursor native agents locate support files and adapters in the package', () => {
  const rewritten = rewriteCursorNativeAgentBody([
    `Load ${CLAUDE_ROOT}/agent-traps/_common/prompt-defense.md`,
    `Policy ${CLAUDE_ROOT}/rules/execution-policy.md`,
    `Routing ${CLAUDE_ROOT}/rules/tool-routing.md`,
    `Artifacts ${CLAUDE_ROOT}/docs/contracts/artifact-contract.md`,
    `bash "${CLAUDE_ROOT}/scripts/cli-dispatch/adapters/run-codex.sh"`,
  ].join('\n'));
  assert.match(rewritten, /\$\{CURSOR_PLUGIN_ROOT\}\/agent-traps\/_common\/prompt-defense\.md/);
  assert.match(rewritten, /\$\{CURSOR_PLUGIN_ROOT\}\/rules\/execution-policy\.mdc/);
  assert.match(rewritten, /\$\{CURSOR_PLUGIN_ROOT\}\/rules\/tool-routing\.mdc/);
  assert.match(rewritten, /\$\{CURSOR_PLUGIN_ROOT\}\/scripts\/cli-dispatch\/adapters\/run-codex\.sh/);
  assert.ok(rewritten.includes('https://github.com/hmj1026/dhpk/blob/main/docs/contracts/artifact-contract.md'));
  assert.ok(!rewritten.includes('.cursor/dhpk/'));
  assert.ok(!rewritten.includes(`${CURSOR_ROOT}/skills/flow-drive/`));
  assert.ok(!rewritten.includes(CLAUDE_ROOT));
});

test('AGY native agents use plugin-relative support paths', () => {
  const rewritten = rewriteAgyNativeAgentBody([
    `Load ${CLAUDE_ROOT}/agent-traps/_common/prompt-defense.md`,
    `Policy ${CLAUDE_ROOT}/rules/execution-policy.md`,
    `bash "${CLAUDE_ROOT}/scripts/cli-dispatch/adapters/run-codex.sh"`,
    `Selector ${CLAUDE_ROOT}/scripts/fast-worker-selector.js`,
    `Artifacts ${CLAUDE_ROOT}/docs/contracts/artifact-contract.md`,
  ].join('\n'));
  assert.match(rewritten, /agent-traps\/_common\/prompt-defense\.md/);
  assert.match(rewritten, /rules\/execution-policy\.md/);
  assert.match(rewritten, /scripts\/cli-dispatch\/adapters\/run-codex\.sh/);
  assert.match(rewritten, /scripts\/fast-worker-selector\.js/);
  assert.ok(rewritten.includes('https://github.com/hmj1026/dhpk/blob/main/docs/contracts/artifact-contract.md'));
  assert.ok(!rewritten.includes(CLAUDE_ROOT));
});

test('the built package resolves representative native support without a source checkout', () => {
  const plugin = path.join(ROOT, 'dist', 'plugin');
  const read = (relative) => fs.readFileSync(path.join(plugin, relative), 'utf8');
  const has = (relative) => fs.existsSync(path.join(plugin, relative));
  const planner = read('com.cursor/agents/planner.md');
  assert.ok(planner.includes(CURSOR_ROOT + '/com.cursor/agent-traps/_common/prompt-defense.md'));
  for (const relative of ['prompt-defense.md', 'trap-sheet-loader.md', 'cli-worker-contract.md']) {
    assert.ok(has('com.cursor/agent-traps/_common/' + relative), relative);
  }
  assert.ok(has('com.cursor/rules/execution-policy.mdc'));
  assert.ok(read('com.cursor/agents/codex-worker.md').includes(CURSOR_ROOT + '/scripts/cli-dispatch/adapters/run-codex.sh'));
  const agyPlanner = read('agents/planner.md');
  assert.match(agyPlanner, /agent-traps\/_common\/prompt-defense\.md/);
  assert.ok(!agyPlanner.includes(CLAUDE_ROOT));
  for (const relative of ['agent-traps/_common/prompt-defense.md', 'agent-traps/_common/cli-worker-contract.md', 'agent-traps/e2e-runner/playwright.md', ...NATIVE_AGENT_SUPPORT_FILES]) {
    assert.ok(has(relative), relative);
  }
});

// Independent oracle: the files a package must carry are those reachable by
// require() (and JSON loads) from the selector and the CLI dispatch runtime.
function requireClosure(entries) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!file.endsWith('.js')) return;
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const match of source.matchAll(/require\((['"])(\.[^'"]+)\1\)/g)) {
      const base = path.join(path.dirname(file), match[2]);
      const found = [base, `${base}.js`, `${base}.json`].find((candidate) => {
        const absolute = path.join(ROOT, candidate);
        return fs.existsSync(absolute) && fs.statSync(absolute).isFile();
      });
      if (found) visit(path.normalize(found));
    }
  };
  entries.forEach(visit);
  return [...seen].sort();
}

test('native agent support files carry the full require closure of the selector and CLI runtime', () => {
  const runtime = fs.readdirSync(path.join(ROOT, 'scripts/cli-dispatch/dispatch-runtime'))
    .filter((name) => name.endsWith('.js'))
    .map((name) => `scripts/cli-dispatch/dispatch-runtime/${name}`);
  const closure = requireClosure(['scripts/fast-worker-selector.js', ...runtime]);
  const missing = closure.filter((file) => !NATIVE_AGENT_SUPPORT_FILES.includes(file));
  assert.deepStrictEqual(missing, []);
  assert.ok(closure.includes('scripts/lib/dispatch-config.js'));
  assert.ok(closure.includes('manifests/host-profiles.json'));
});

test('support file prose carries no Claude plugin-root token on either host', () => {
  const body = `Read ${CLAUDE_ROOT}/agent-traps/x.md and ${CLAUDE_ROOT}/rules/execution-policy.md, as in \`${CLAUDE_ROOT}\`.`;
  const cursor = rewriteCursorNativeSupportBody(body);
  assert.ok(!cursor.includes(CLAUDE_ROOT));
  assert.ok(cursor.includes(`${CURSOR_ROOT}/rules/execution-policy.mdc`));
  assert.equal(
    rewriteCursorNativeSupportBody(`${CLAUDE_ROOT}/rules/a.md, ${CLAUDE_ROOT}/rules/b-kernel.md. ${CLAUDE_ROOT}/agent-traps/c.md`),
    `${CURSOR_ROOT}/rules/a.mdc, ${CURSOR_ROOT}/rules/b-kernel.mdc. ${CURSOR_ROOT}/agent-traps/c.md`,
  );
  const agy = rewriteAgyNativeSupportBody(body);
  assert.ok(!agy.includes(CLAUDE_ROOT));
  assert.ok(agy.includes('agent-traps/x.md') && agy.includes('rules/execution-policy.md'));
});

run('agy-plugin-install');
