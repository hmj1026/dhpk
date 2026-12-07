'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'block-raw-gh-pr-merge.js');

function runHook(command) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  return spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
}

function assertBlocked(command) {
  const r = runHook(command);
  assert.strictEqual(r.status, 2, `expected exit 2 for: ${command}\n${r.stderr}`);
  assert.ok(r.stderr.includes('node scripts/maintainer/delivery-gate.js --help'), 'message must name the gate help command');
  assert.ok(r.stderr.includes('--execute'), 'message must name --execute');
  return r;
}

function assertAllowed(command) {
  const r = runHook(command);
  assert.strictEqual(r.status, 0, `expected exit 0 for: ${command}\n${r.stderr}`);
  assert.strictEqual(r.stderr, '', 'allowed command must not print');
}

test('testHook_pastMergeCommand_blockedNamingDeliveryGate', () => {
  assertBlocked('gh pr merge 1770 --repo hmj1026/dhpk --merge');
});

test('testHook_mergeAfterSeparators_blocked', () => {
  assertBlocked('git push && gh pr merge 5 --merge');
  assertBlocked('echo done; gh pr merge 5');
  assertBlocked('cat x | gh pr merge 5');
  assertBlocked('echo ok\ngh pr merge 5');
  assertBlocked('echo "$(gh pr merge 5)"');
  assertBlocked('x=$(gh pr merge 5 --squash)');
  assertBlocked('GH_TOKEN=abc gh pr merge 5');
  assertBlocked('gh --repo hmj1026/dhpk pr merge 5');
});

test('testHook_mergeAfterShellKeyword_blocked', () => {
  assertBlocked('if true; then gh pr merge 1; fi');
  assertBlocked('for n in 1 2; do gh pr merge $n; done');
  assertBlocked('{ gh pr merge 1; }');
  assertBlocked('! gh pr merge 1');
  assertBlocked('while true; do gh pr merge 1; done');
  assertBlocked('until false; do gh pr merge 1; done');
  assertBlocked('if false; then true; else gh pr merge 1; fi');
  assertBlocked('if false; then true; elif true; then gh pr merge 1; fi');
  assertBlocked('time gh pr merge 1');
});

test('testHook_mergeBehindWrapper_blocked', () => {
  assertBlocked('command gh pr merge 1');
  assertBlocked('env GH_TOKEN=x gh pr merge 1');
  assertBlocked('exec gh pr merge 1');
  assertBlocked('nohup gh pr merge 1');
  assertBlocked('/usr/bin/gh pr merge 1');
  assertBlocked('env -i /usr/bin/gh pr merge 1');
});

test('testHook_flagAndSpacingVariants_blocked', () => {
  assertBlocked('gh -R o/r pr merge 1');
  assertBlocked('gh pr  merge 1');
  assertBlocked('gh pr merge --help');
});

test('testHook_commentAndEchoMentions_allowed', () => {
  assertAllowed('echo gh pr merge');
  assertAllowed('echo ok # gh pr merge 1');
  assertAllowed('# gh pr merge 1');
  assertAllowed('echo then gh pr merge');
  assertAllowed('gh alias set m "pr merge"');
});

test('testHook_mentionInQuotedArgument_allowed', () => {
  assertAllowed('git commit -m "fix: stop using gh pr merge directly"');
  assertAllowed("git commit -m 'note; gh pr merge is blocked && more'");
  assertAllowed('gh issue comment 12 --body "do not run\ngh pr merge 5"');
  assertAllowed('git commit -F - <<\'EOF\'\nfix: block\n\ngh pr merge 5\nEOF');
});

test('testHook_otherGhAndGateCommands_allowed', () => {
  assertAllowed('gh pr view 1770 --repo hmj1026/dhpk');
  assertAllowed('gh pr create --base develop --title x');
  assertAllowed('gh pr checks 5');
  assertAllowed('node scripts/maintainer/delivery-gate.js --pr 1770 --execute');
  assertAllowed('node scripts/maintainer/delivery-gate.js --help');
});

test('testHook_malformedInput_allowed', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' });
  assert.strictEqual(r.status, 0);
});

run('block-raw-gh-pr-merge-hook');
