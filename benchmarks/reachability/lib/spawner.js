'use strict';

// Real process spawner. Unit tests inject a fake with the same signature, so no test ever starts bwrap or a model.
const fs = require('node:fs');
const { spawn } = require('node:child_process');

// spawner({ argv, env, cwd, stdoutPath, stderrPath, timeoutMs }) -> Promise<{ code, timedOut }>
function spawner({ argv, env, cwd, stdoutPath, stderrPath, timeoutMs }) {
  return new Promise((resolve) => {
    const out = fs.openSync(stdoutPath, 'w');
    const err = fs.openSync(stderrPath, 'w');
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', out, err], env });
    let timedOut = false;
    let killer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killer = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, timeoutMs);
    let finished = false;
    const finish = (code, spawnError = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killer) clearTimeout(killer);
      fs.closeSync(out);
      fs.closeSync(err);
      resolve({ code, timedOut, spawnError });
    };
    child.on('error', () => finish(-1, true));
    child.on('exit', (code) => finish(code));
  });
}

module.exports = { spawner };
