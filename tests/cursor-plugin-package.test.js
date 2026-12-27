'use strict';

const { test, run, assert } = require('./_lib/tinytest');

// Consolidated source suite: cursor-harness-adapt.
{

  const { test, assert } = require('./_lib/tinytest');
  const {
    cursorAgentModel,
    rewriteCursorHarnessBody,
    rewriteCursorNativeAgentBody,
    rewriteCursorSupportingAssetBody,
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
}


run('cursor-plugin-package');
