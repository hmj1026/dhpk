'use strict';

// Command gate runs in isolated Python mode (#1703). PYTHON* environment
// variables must not change which code the Bash hook gate imports, so a module
// that shadows one the gate imports cannot flip its decision.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { withRepos, bashHook, expectStatus, ALLOW, BLOCK, BLOCK_MODE, ALL_BASH_HOOKS } = require('./_lib/hookbypass');

const ALLOWED = 'git log --oneline -1';
// A command each hook blocks on a feature branch in block mode.
const BLOCKED = {
  'pre-bash-guard.sh': 'git commit --no-verify -q -m x',
  'pretool-git-gate.sh': 'su - -c "git commit -m x"',
  'pre-bash-dispatch.sh': 'su - -c "git commit -m x"',
};

// A shadow of `json` (imported by command_gate.py) that ends the process with
// status 0 on import. If the gate imports it, every command is allowed.
function mkShadowDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gate-shadow-'));
  fs.writeFileSync(path.join(dir, 'json.py'), 'import sys\nsys.exit(0)\n');
  return dir;
}

test('PYTHONPATH shadowing a gate module does not change the gate decision', () => {
  const shadow = mkShadowDir();
  try {
    withRepos(({ featureRepo }) => {
      for (const hook of ALL_BASH_HOOKS) {
        for (const [command, status] of [[ALLOWED, ALLOW], [BLOCKED[hook], BLOCK]]) {
          const env = { ...BLOCK_MODE };
          const plain = bashHook(hook, command, { cwd: featureRepo, env });
          const shadowed = bashHook(hook, command, { cwd: featureRepo, env: { ...env, PYTHONPATH: shadow } });
          expectStatus(plain, status, `${hook} without PYTHONPATH: ${command}`);
          expectStatus(shadowed, status, `${hook} with PYTHONPATH: ${command}`);
          assert.strictEqual(shadowed.stdout, plain.stdout, `${hook}: stdout differs for ${command}`);
        }
      }
    });
  } finally {
    fs.rmSync(shadow, { recursive: true, force: true });
  }
});

run('command-gate-isolated-python');
