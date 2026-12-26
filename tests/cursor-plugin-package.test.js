'use strict';

const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { builtPackage } = require('./_lib/on-demand-packages-fixture');
const { validateCursorPackage } = require('../scripts/lib/cursor-package-validator');

const ROOT = path.join(__dirname, '..');
const INVENTORY = JSON.parse(require('node:fs').readFileSync(path.join(ROOT, 'manifests/distribution-inventory.json'), 'utf8'));

test('tracked Cursor package exposes physical native components and no symlinks', () => {
  const result = validateCursorPackage({ packageRoot: path.join(builtPackage('cursor-plugin')), inventory: INVENTORY });
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
  assert.strictEqual(result.skippedSkills.length, 0);
});

test('Cursor validator fails closed for an unloadable skill entry', () => {
  const root = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'dhpk-cursor-package-invalid-skill-'));
  try {
    const fs = require('node:fs');
    fs.mkdirSync(require('node:path').join(root, '.cursor-plugin'), { recursive: true });
    fs.mkdirSync(require('node:path').join(root, 'skills', 'broken'), { recursive: true });
    fs.writeFileSync(require('node:path').join(root, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk-cursor', version: '1.0.0', description: 'fixture', skills: './skills/', variables: { type: 'object', properties: {} } }));
    fs.writeFileSync(require('node:path').join(root, '.cursor-plugin', 'marketplace.json'), JSON.stringify({ name: 'test', owner: { name: 'test' }, plugins: [{ name: 'dhpk-cursor', source: '.' }] }));
    const result = validateCursorPackage({ packageRoot: root, expectedManifestName: 'dhpk-cursor' });
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((error) => /broken|SKILL\.md|invalid/i.test(error)));
  } finally { require('node:fs').rmSync(root, { recursive: true, force: true }); }
});

test('Cursor validator rejects .md rules and leftover plugin-root interpolation', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cursor-package-native-docs-'));
  const token = '${' + 'CLAUDE_PLUGIN_ROOT}';
  try {
    fs.mkdirSync(path.join(root, '.cursor-plugin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.cursor-plugin', 'plugin.json'), JSON.stringify({
      name: 'dhpk-cursor',
      version: '1.0.0',
      description: 'fixture',
      rules: './rules/',
      agents: './agents/',
      variables: { type: 'object', properties: {} },
    }));
    fs.writeFileSync(path.join(root, '.cursor-plugin', 'marketplace.json'), JSON.stringify({
      name: 'test',
      owner: { name: 'test' },
      plugins: [{ name: 'dhpk-cursor', source: '.' }],
    }));
    fs.writeFileSync(path.join(root, 'rules', 'legacy.md'), '---\nname: legacy\ndescription: leftover markdown rule\nalwaysApply: false\n---\n# leftover\n');
    fs.writeFileSync(path.join(root, 'agents', 'dirty.md'), `---\nname: dirty\ndescription: leftover plugin root\nmodel: inherit\nreadonly: true\n---\nLoad ${token}/docs/contracts/x.md\n`);
    const result = validateCursorPackage({ packageRoot: root, expectedManifestName: 'dhpk-cursor' });
    assert.strictEqual(result.ok, false);
    const joined = result.errors.join('\n');
    assert.match(joined, /\.mdc extension/);
    assert.match(joined, /plugin-root interpolation/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Consolidated source suite: validate-cursor-plugin-package.
{

  const path = require('node:path');
  const fs = require('node:fs');
  const { test, assert } = require('./_lib/tinytest');
  const { validateSurfaceReceipt } = require('../scripts/lib/platform-provenance');

  test('a built Cursor receipt is valid and another schema is refused', () => {
    const receipt = JSON.parse(fs.readFileSync(path.join(builtPackage('cursor-plugin'), 'provenance.json'), 'utf8'));
    const built = validateSurfaceReceipt(receipt, 'cursor-plugin');
    assert.strictEqual(built.ok, true, built.errors.join('\n'));
    const changed = validateSurfaceReceipt({ ...receipt, schema: 'invalid-schema' }, 'cursor-plugin');
    assert.strictEqual(changed.ok, false);
    assert.ok(changed.errors.some((error) => /provenance schema must be/i.test(error)), changed.errors.join('\n'));
  });
}


// Consolidated source suite: cursor-harness-adapt.
{

  const { test, assert } = require('./_lib/tinytest');
  const {
    cursorAgentModel,
    cursorDocumentDestinationName,
    rewriteCursorHarnessBody,
    rewriteCursorNativeAgentBody,
    rewriteCursorSupportingAssetBody,
    retainsClaudePluginRoot,
  } = require('../scripts/lib/cursor-harness-adapt');

  const PLUGIN_ROOT_TOKEN = '${' + 'CLAUDE_PLUGIN_ROOT}';

  test('cursorAgentModel maps doc roles to Composer and every other role to Grok', () => {
    assert.strictEqual(cursorAgentModel('doc-reviewer.md'), 'composer-2.5-fast');
    assert.strictEqual(cursorAgentModel('docs-lookup'), 'composer-2.5-fast');
    assert.strictEqual(cursorAgentModel('doc-updater.md'), 'composer-2.5-fast');
    assert.strictEqual(cursorAgentModel('code-reviewer.md'), 'cursor-grok-4.6-high');
    assert.strictEqual(cursorAgentModel('fast-worker'), 'cursor-grok-4.6-high');
  });

  test('cursorAgentModel maps quick-worker to Composer while fast-worker stays on Grok', () => {
    assert.strictEqual(cursorAgentModel('quick-worker.md'), 'composer-2.5-fast');
    assert.strictEqual(cursorAgentModel('quick-worker'), 'composer-2.5-fast');
    assert.strictEqual(cursorAgentModel('fast-worker.md'), 'cursor-grok-4.6-high');
  });

  test('cursorDocumentDestinationName only rewrites rules to .mdc', () => {
    assert.strictEqual(cursorDocumentDestinationName('rules', 'prefer-const.md'), 'prefer-const.mdc');
    assert.strictEqual(cursorDocumentDestinationName('agents', 'reviewer.md'), 'reviewer.md');
    assert.strictEqual(cursorDocumentDestinationName('commands', 'review.md'), 'review.md');
  });

  test('rewriteCursorHarnessBody maps plugin-root paths onto the Cursor tree', () => {
    const rewritten = rewriteCursorHarnessBody([
      'Load ' + PLUGIN_ROOT_TOKEN + '/agent-traps/_common/prompt-defense.md',
      'Policy ' + PLUGIN_ROOT_TOKEN + '/rules/execution-policy.md',
      'Economics ' + PLUGIN_ROOT_TOKEN + '/rules/model-economics.md',
      'Peer ' + PLUGIN_ROOT_TOKEN + '/agents/reviewer.md',
      'Contracts ' + PLUGIN_ROOT_TOKEN + '/docs/contracts/output.md',
      'Bare leftover ' + PLUGIN_ROOT_TOKEN,
    ].join('\n'));
    assert.match(rewritten, /\.cursor\/dhpk\/agent-traps\/_common\/prompt-defense\.md/);
    assert.match(rewritten, /\.cursor\/dhpk\/policies\/execution-policy\.md/);
    assert.match(rewritten, /\.cursor\/rules\/model-economics\.mdc/);
    assert.match(rewritten, /\.cursor\/agents\/reviewer\.md/);
    assert.match(rewritten, /\.cursor\/dhpk\/contracts\/output\.md/);
    assert.match(rewritten, /Bare leftover \.cursor\/dhpk/);
    assert.ok(!rewritten.includes(PLUGIN_ROOT_TOKEN));
  });

  test('rewriteCursorHarnessBody maps doc-reviewer local rules to the Cursor project path', () => {
    const rewritten = rewriteCursorHarnessBody(
      '   `.claude/docs/doc-review-local.md` for Claude and AGY,\n'
      + '   `.codex/docs/doc-review-local.md` for Codex, or\n'
      + '   `.cursor/docs/doc-review-local.md` for Cursor.',
    );
    assert.match(rewritten, /\.cursor\/docs\/doc-review-local\.md/);
    assert.match(rewritten, /for Cursor/);
    assert.doesNotMatch(rewritten, /for Claude and AGY/);
    assert.doesNotMatch(rewritten, /for Codex/);
  });

  test('native Cursor agents use the co-installed shared dispatch support package', () => {
    const rewritten = rewriteCursorNativeAgentBody(
      'bash "' + PLUGIN_ROOT_TOKEN + '/scripts/cli-dispatch/adapters/run-codex.sh" read-only /work prompt.txt',
    );
    assert.match(rewritten, /bash "\$\{CURSOR_PLUGIN_ROOT\}\/\.\.\/dhpk-agent\/scripts\/cli-dispatch\/adapters\/run-codex\.sh"/);
    assert.ok(!rewritten.includes(PLUGIN_ROOT_TOKEN));
  });

  test('rewriteCursorSupportingAssetBody rewrites Codex support roots', () => {
    const rewritten = rewriteCursorSupportingAssetBody(
      'Read .codex/dhpk/agent-traps/_common/loader.md and ' +
        'write .codex/artifacts/sessions/partial.json and ' +
        PLUGIN_ROOT_TOKEN + '/manifests/x.json',
    );
    assert.match(rewritten, /\.cursor\/dhpk\/agent-traps\/_common\/loader\.md/);
    assert.match(rewritten, /\.cursor\/artifacts\/sessions\/partial\.json/);
    assert.match(rewritten, /\.cursor\/dhpk\/manifests\/x\.json/);
    assert.ok(!rewritten.includes('.codex/dhpk'));
    assert.ok(!rewritten.includes('.codex/artifacts'));
    assert.ok(!rewritten.includes(PLUGIN_ROOT_TOKEN));
  });

  test('retention helper detects a leftover Claude root', () => {
    assert.strictEqual(retainsClaudePluginRoot('ok .cursor/dhpk'), false);
    assert.strictEqual(retainsClaudePluginRoot('Load ' + PLUGIN_ROOT_TOKEN + '/rules/x.md'), true);
  });
}


run('cursor-plugin-package');
