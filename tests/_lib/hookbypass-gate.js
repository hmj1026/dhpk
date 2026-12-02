'use strict';

// hookbypass-gate - table registration for the git-gate bypass suite
// (tests/hook-bypass-git-gate.test.js). One variant registers, per table row,
// a batchTest that drives `hooks` over the chosen fixture repos and asserts
// the exit status (plus an optional per-result check). Behaviour matches the
// hand-written withRepos/for-hook/expectStatus bodies it replaces.

const { batchTest: test } = require('./hookreplay');
const {
  BLOCK_MODE,
  ALL_BASH_HOOKS,
  GUARD_AND_DISPATCH,
  withRepos,
  bashHook,
  expectStatus,
} = require('./hookbypass');

const GATE_AND_DISPATCH = ['pretool-git-gate.sh', 'pre-bash-dispatch.sh'];
const MAIN = ['protectedRepo'];
const FEATURE = ['featureRepo'];
const BOTH = ['protectedRepo', 'featureRepo'];

// runGate - every cwd x hook pair must exit `status`; `check(res)` adds asserts.
function runGate(cwds, command, { hooks, status, check, env = BLOCK_MODE }) {
  for (const cwd of cwds) {
    for (const hook of hooks) {
      const res = bashHook(hook, command, { cwd, env });
      expectStatus(res, status, `${hook}: ${command}`);
      if (check) check(res, hook);
    }
  }
}

// gateRows(rows, ...variants) - variant: { name(row), cmd = 1, repos, hooks, status, check(res, hook, row) }.
// Variants of one row register together so test order follows the table.
function gateRows(rows, ...variants) {
  for (const row of rows) {
    for (const v of variants) {
      const command = row[v.cmd === undefined ? 1 : v.cmd];
      const opts = { hooks: v.hooks, status: v.status, env: v.env, check: v.check && ((res, hook) => v.check(res, hook, row)) };
      test(v.name(row), () => {
        withRepos((repos) => runGate(v.repos.map((key) => repos[key]), command, opts));
      });
    }
  }
}

module.exports = {
  ALL_BASH_HOOKS,
  GUARD_AND_DISPATCH,
  GATE_AND_DISPATCH,
  MAIN,
  FEATURE,
  BOTH,
  runGate,
  gateRows,
};
