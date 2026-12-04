'use strict';

// Real process spawner. Unit tests inject a fake `spawn` (second argument) or a fake spawner, so no test ever starts
// bwrap, slirp4netns or a model.
//
// Network isolation: bwrap runs with --unshare-net --info-fd 3 --block-fd 4. The sandbox child pid arrives on fd 3,
// slirp4netns is attached to it (host loopback disabled), and only when slirp4netns reports ready is fd 4 closed so the
// agent starts with a working network. slirp4netns lives exactly as long as the cell: it is killed when bwrap exits, on
// timeout, on signal (via safety.trackProcess), and its --exit-fd closes if this process dies.
const fs = require('node:fs');
const childProcess = require('node:child_process');
const { trackProcess } = require('./safety');

const NET_SETUP_MS = 20000;

const slirpArgs = (pid) => ['--configure', '--mtu=65520', '--disable-host-loopback', '--ready-fd', '3', '--exit-fd', '4', String(pid), 'tap0'];

// Sandbox pid from bwrap's JSON status, or null while the JSON is incomplete.
function childPid(text) {
  try {
    const pid = JSON.parse(text)['child-pid'];
    return Number.isInteger(pid) ? pid : null;
  } catch { return null; }
}

// spawner({ argv, env, cwd, stdoutPath, stderrPath, timeoutMs, net }) -> Promise<{ code, timedOut, spawnError, netError }>
// net: { slirpBin } when the argv was built with --unshare-net; null/absent for the host network.
function spawner({ argv, env, cwd, stdoutPath, stderrPath, timeoutMs, net = null }, deps = {}) {
  const spawn = deps.spawn || childProcess.spawn;
  return new Promise((resolve) => {
    const out = fs.openSync(stdoutPath, 'w');
    const err = fs.openSync(stderrPath, 'w');
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', out, err, ...(net ? ['pipe', 'pipe'] : [])], env });
    const untrackChild = trackProcess(child);
    let slirp = null;
    let untrackSlirp = () => {};
    let netError = null;
    let timedOut = false;
    let killer = null;
    let netTimer = null;
    let finished = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killer = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, timeoutMs);

    const finish = (code, spawnError = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(netTimer);
      if (killer) clearTimeout(killer);
      if (slirp) slirp.kill('SIGTERM');
      untrackChild();
      untrackSlirp();
      if (netError) fs.writeSync(err, `${netError}\n`);
      fs.closeSync(out);
      fs.closeSync(err);
      resolve({ code, timedOut, spawnError: spawnError || Boolean(netError), netError });
    };

    const failNetwork = (message) => {
      if (finished || netError) return;
      netError = message;
      child.kill('SIGKILL');
    };

    const attachNetwork = (pid) => {
      let slirpErr = '';
      let ready = false;
      slirp = spawn(net.slirpBin, slirpArgs(pid), { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
      untrackSlirp = trackProcess(slirp);
      slirp.stdio[2].on('data', (d) => { slirpErr += d; });
      slirp.stdio[3].once('data', () => {
        ready = true;
        clearTimeout(netTimer);
        child.stdio[4].end();
      });
      slirp.on('error', (e) => failNetwork(`slirp4netns could not start: ${e.message}`));
      slirp.on('close', (code) => {
        if (!ready) failNetwork(`slirp4netns exited (${code}) before the network was ready: ${slirpErr.trim().slice(0, 300)}`);
      });
    };

    if (net) {
      let info = '';
      netTimer = setTimeout(() => failNetwork(`network setup did not finish within ${NET_SETUP_MS / 1000}s`), NET_SETUP_MS);
      child.stdio[3].on('data', (d) => {
        if (slirp) return;
        info += d;
        const pid = childPid(info);
        if (pid !== null) attachNetwork(pid);
      });
    }
    child.on('error', () => finish(-1, true));
    child.on('exit', (code) => finish(code));
  });
}

module.exports = { spawner };
