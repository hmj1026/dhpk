'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { validateCursorPackage } = require('../scripts/lib/cursor-package-validator');
const { rewriteCursorHarnessBody, rewriteCursorNativeAgentBody } = require('../scripts/lib/cursor-harness-adapt');
const { NATIVE_AGENT_SUPPORT_FILES,rewriteAgyNativeAgentBody, rewriteAgyNativeSupportBody, rewriteCursorNativeSupportBody, cursorNativeAgentClosureErrors } = require('../scripts/lib/native-agent-support');
const { NATIVE_AGENT_TRAP_FILES } = require('../scripts/lib/standalone-package-assets');

const CLAUDE_ROOT = '${' + 'CLAUDE_PLUGIN_ROOT}';
const CURSOR_ROOT = '${' + 'CURSOR_PLUGIN_ROOT}';
const ROOT = path.join(__dirname, '..');
const CLI_WORKER_CONTRACT = 'agent-traps/_common/cli-worker-contract.md';

test('CLI agent roles link the shared worker contract and native packages ship it', () => {
  assert.ok(NATIVE_AGENT_TRAP_FILES.includes(CLI_WORKER_CONTRACT));
});

test('project-sync Cursor rewrite still targets the consumer .cursor tree', () => {
  const rewritten = rewriteCursorHarnessBody(`Load ${CLAUDE_ROOT}/agent-traps/_common/prompt-defense.md`);
  assert.match(rewritten, /\.cursor\/dhpk\/agent-traps\/_common\/prompt-defense\.md/);
  assert.ok(!rewritten.includes(CURSOR_ROOT));
});

test('Cursor native agents locate support files in the package and adapters in the co-installed Agent Plugin', () => {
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
  assert.match(rewritten, /\$\{CURSOR_PLUGIN_ROOT\}\/\.\.\/dhpk-agent\/scripts\/cli-dispatch\/adapters\/run-codex\.sh/);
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

function writeCursorPackage(root, { planner, worker, withFiles }) {
  fs.mkdirSync(path.join(root, '.cursor-plugin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(root, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cursor-plugin', 'plugin.json'), JSON.stringify({
    name: 'dhpk-cursor',
    version: '1.0.0',
    description: 'fixture',
    agents: './agents/',
    rules: './rules/',
    variables: { type: 'object', properties: {} },
  }));
  fs.writeFileSync(path.join(root, '.cursor-plugin', 'marketplace.json'), JSON.stringify({
    name: 'test',
    owner: { name: 'test' },
    plugins: [{ name: 'dhpk-cursor', source: '.' }],
  }));
  // A hand-built package must name its fingerprint recipe (remove-legacy-tree-fingerprints).
  fs.writeFileSync(path.join(root, 'provenance.json'), JSON.stringify({ fingerprintAlgorithm: 'tree-merkle-v1' }));
  fs.writeFileSync(path.join(root, 'rules', 'execution-policy.mdc'), '---\nname: execution-policy\ndescription: policy\nalwaysApply: false\n---\n# policy\n');
  fs.writeFileSync(path.join(root, 'rules', 'tool-routing.mdc'), '---\nname: tool-routing\ndescription: routing\nalwaysApply: false\n---\n# routing\n');
  fs.writeFileSync(path.join(root, 'agents', 'planner.md'), planner);
  fs.writeFileSync(path.join(root, 'agents', 'code-reviewer.md'), planner.replace(/name: planner/g, 'name: code-reviewer'));
  fs.writeFileSync(path.join(root, 'agents', 'e2e-runner.md'), planner.replace(/name: planner/g, 'name: e2e-runner'));
  fs.writeFileSync(path.join(root, 'agents', 'codex-worker.md'), worker);
  fs.writeFileSync(path.join(root, 'agents', 'agy-worker.md'), worker.replace('run-codex.sh', 'run-agy.sh').replace(/name: codex-worker/g, 'name: agy-worker'));
  fs.writeFileSync(path.join(root, 'agents', 'codex-reasoner.md'), worker.replace(/name: codex-worker/g, 'name: codex-reasoner'));
  if (withFiles) {
    for (const relative of [
      'agent-traps/_common/prompt-defense.md',
      'agent-traps/_common/trap-sheet-loader.md',
      'agent-traps/_common/cli-prompt-composition.md',
      'agent-traps/_common/cli-worker-contract.md',
      'agent-traps/_common/build-resolver-skeleton.md',
      'agent-traps/e2e-runner/playwright.md',
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      fs.writeFileSync(path.join(root, relative), '# support\n');
    }
  }
}

test('Cursor validator rejects project-sync locators and missing support files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-native-cursor-bad-'));
  try {
    writeCursorPackage(root, {
      planner: [
        '---',
        'name: planner',
        'description: plan',
        '---',
        'Load .cursor/dhpk/agent-traps/_common/prompt-defense.md',
        'Policy .cursor/dhpk/policies/execution-policy.md',
        `Sheet .cursor/dhpk/agent-traps/_common/trap-sheet-loader.md`,
        'Route .cursor/rules/tool-routing.mdc',
        'Load .cursor/dhpk/agent-traps/e2e-runner/playwright.md',
      ].join('\n'),
      worker: [
        '---',
        'name: codex-worker',
        'description: worker',
        '---',
        `bash "${CURSOR_ROOT}/scripts/cli-dispatch/adapters/run-codex.sh"`,
      ].join('\n'),
      withFiles: false,
    });
    const result = validateCursorPackage({ packageRoot: root, expectedManifestName: 'dhpk-cursor' });
    assert.strictEqual(result.ok, false);
    const joined = result.errors.join('\n');
    assert.match(joined, /native agent support locator is not package-local: agents\/planner\.md/);
    assert.match(joined, /native agent support file is missing: agent-traps\/_common\/prompt-defense\.md/);
    assert.match(joined, /native agent support locator is not package-local: agents\/codex-worker\.md/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Cursor validator accepts package-local support and a portable-owner adapter', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-native-cursor-good-'));
  try {
    const planner = [
      '---',
      'name: planner',
      'description: plan',
      '---',
      `Load ${CURSOR_ROOT}/agent-traps/_common/prompt-defense.md`,
      `Policy ${CURSOR_ROOT}/rules/execution-policy.mdc`,
      `Sheet ${CURSOR_ROOT}/agent-traps/_common/trap-sheet-loader.md`,
      `Route ${CURSOR_ROOT}/rules/tool-routing.mdc`,
      `Load ${CURSOR_ROOT}/agent-traps/e2e-runner/playwright.md`,
      `Compose ${CURSOR_ROOT}/agent-traps/_common/cli-prompt-composition.md`,
      `Load ${CURSOR_ROOT}/agent-traps/_common/cli-worker-contract.md`,
      `Skeleton ${CURSOR_ROOT}/agent-traps/_common/build-resolver-skeleton.md`,
    ].join('\n');
    const worker = [
      '---',
      'name: codex-worker',
      'description: worker',
      '---',
      `Load ${CURSOR_ROOT}/agent-traps/_common/prompt-defense.md`,
      `Compose ${CURSOR_ROOT}/agent-traps/_common/cli-prompt-composition.md`,
      `Load ${CURSOR_ROOT}/agent-traps/_common/cli-worker-contract.md`,
      `Skeleton ${CURSOR_ROOT}/agent-traps/_common/build-resolver-skeleton.md`,
      `bash "${CURSOR_ROOT}/../dhpk-agent/scripts/cli-dispatch/adapters/run-codex.sh"`,
    ].join('\n');
    writeCursorPackage(root, { planner, worker, withFiles: true });
    assert.deepStrictEqual(cursorNativeAgentClosureErrors(root), []);
    const result = validateCursorPackage({ packageRoot: root, expectedManifestName: 'dhpk-cursor' });
    assert.strictEqual(result.ok, true, result.errors.join('\n'));
    fs.rmSync(path.join(root, 'agent-traps', '_common', 'prompt-defense.md'));
    const removed = validateCursorPackage({ packageRoot: root, expectedManifestName: 'dhpk-cursor' });
    assert.ok(removed.errors.some((error) => error.includes('native agent support file is missing: agent-traps/_common/prompt-defense.md')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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
  assert.ok(read('com.cursor/agents/codex-worker.md').includes(CURSOR_ROOT + '/../dhpk-agent/scripts/cli-dispatch/adapters/run-codex.sh'));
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

run('native-agent-support');
