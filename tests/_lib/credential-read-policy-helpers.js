'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assert } = require('./tinytest');
const { runHook: runHookAt } = require('./hookharness');

// A recursive read of the checkout passes once a bounded scan finishes and finds
// no Protected Path, so outcomes must not depend on the checkout's size or the
// machine's speed. By default the hook runs in a fixed directory that holds one.
const FIXTURE_CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-credential-cwd-')));
fs.writeFileSync(path.join(FIXTURE_CWD, '.env'), 'synthetic');
fs.writeFileSync(path.join(FIXTURE_CWD, 'ordinary'), 'synthetic');
// Matches only the custom policy in the scoped-exclusion test, never a default pattern.
fs.mkdirSync(path.join(FIXTURE_CWD, 'config'));
fs.writeFileSync(path.join(FIXTURE_CWD, 'config', 'private.key'), 'synthetic');
process.on('exit', () => fs.rmSync(FIXTURE_CWD, { recursive: true, force: true }));

const runHook = (hook, options = {}) => runHookAt(hook, { cwd: FIXTURE_CWD, ...options });
const bash = (hook, command, options = {}) => runHook(hook, { ...options, payload: { tool_input: { command } } });

// Run each command through `decide` and assert its status plus optional stderr matchers.
function expectAll(decide, commands, status, ...matchers) {
  for (const command of commands) {
    const result = decide(command);
    assert.strictEqual(result.status, status, `${JSON.stringify(command)}: ${result.stderr}`);
    for (const matcher of matchers) assert.match(result.stderr, matcher, JSON.stringify(command));
  }
}

module.exports = { runHook, bash, expectAll };
