'use strict';

// bwrap argv helpers shared by the host adapters. The sandbox starts from an empty root and mounts an
// allowlist read-only: the real home (repo, user rules, plugins, memory), /run (sockets), /opt, /srv, /media and /mnt
// are not visible, the environment is cleared, and only the listed variables are set. The network is a private
// namespace (--unshare-net) bridged to the internet by slirp4netns with host loopback disabled, so agents cannot reach
// host services (databases, sockets on 127.0.0.1) or list host unix sockets; --allow-host-network restores the old shared netns.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SANDBOX_WORK = '/tmp/work';
const LINUXBREW = '/home/linuxbrew';
// Variables set inside the sandbox (and passed to the bwrap process itself). Host adapters add their own flags.
const ENV_ALLOW = ['HOME', 'PATH', 'LANG', 'TERM'];
// System directories mounted read-only when present. Symlinked ones (/bin -> usr/bin) are recreated as symlinks.
const SYSTEM_DIRS = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/lib32'];

function requireFile(file, option) {
  if (!file || !fs.existsSync(file)) {
    throw new Error(`required file not found: ${file || '(unset)'}; pass ${option} or install it`);
  }
  return file;
}

// realpath of `command -v <name>`, or null.
function detectBinary(name) {
  const found = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' });
  const resolved = found.status === 0 ? found.stdout.trim() : '';
  return resolved ? fs.realpathSync(resolved) : null;
}

function requireBwrap(find = detectBinary) {
  const found = find('bwrap');
  if (!found) throw new Error('bwrap not found on PATH; install bubblewrap (the eval runs every agent inside it)');
  return found;
}

// slirp4netns resolver inside the sandbox; the per-cell resolv.conf points at it.
const SLIRP_DNS = '10.0.2.3';
const RESOLV_CONF_TEXT = `nameserver ${SLIRP_DNS}\n`;

// Where the sandbox must place its resolv.conf: when /etc/resolv.conf is a symlink (WSL points it into /mnt) the
// generated file has to land on the link target, because the symlink itself lives on the read-only /etc bind.
// Returns the real target of a symlinked /etc/resolv.conf, else null (bind straight onto /etc/resolv.conf).
function detectResolv(resolvPath = '/etc/resolv.conf') {
  try {
    if (!fs.lstatSync(resolvPath).isSymbolicLink()) return null;
    return fs.realpathSync(resolvPath);
  } catch { return null; }
}

// Isolated network: bind the generated file (nameserver 10.0.2.3). Host network: the old behaviour, expose the link target.
function resolvBinds(env, resolvConf) {
  if (env.hostNetwork) return env.resolv ? ['--ro-bind', env.resolv, env.resolv] : [];
  return resolvConf ? ['--ro-bind', resolvConf, env.resolv || '/etc/resolv.conf'] : [];
}

// Hosts that serve the upstream repository. The per-run hosts file maps them to 0.0.0.0 so shell fetches fail.
const UPSTREAM_HOSTS = [
  'github.com', 'www.github.com', 'api.github.com', 'codeload.github.com', 'raw.githubusercontent.com',
  'objects.githubusercontent.com', 'gist.github.com', 'gist.githubusercontent.com',
];

function writeHostsFile(file) {
  const lines = ['127.0.0.1 localhost', '::1 localhost', ...UPSTREAM_HOSTS.map((name) => `0.0.0.0 ${name}`)];
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o644 });
  return file;
}

function writeResolvConf(file) {
  fs.writeFileSync(file, RESOLV_CONF_TEXT, { mode: 0o644 });
  return file;
}

// slirp4netns bridges the private netns to the internet. Missing it is a preflight error unless the caller
// accepts the shared host network, in which case the run goes ahead with a loud warning.
function requireSlirp(find = detectBinary, { allowHostNetwork = false, warn = (m) => process.stderr.write(`${m}\n`) } = {}) {
  const found = find('slirp4netns');
  if (found) return { slirpBin: found, hostNetwork: false };
  if (!allowHostNetwork) {
    throw new Error('slirp4netns not found on PATH; install it (the eval isolates every agent in a private network namespace) or pass --allow-host-network to share the host network');
  }
  warn('WARNING: --allow-host-network: the sandbox shares the host network, so agents can reach host loopback services (databases, sockets) and the network; run only with a dedicated low-privilege account');
  return { slirpBin: null, hostNetwork: true };
}

const under = (file, dir) => Boolean(file) && (file === dir || file.startsWith(`${dir}/`));

// The node install tree (bin/node -> prefix) that gets bound read-only, or null when node already lives under /usr.
// Binding the real home, a directory containing it, or a directory inside it (~/.local, ~/bin) would expose far more than
// node itself, so those are refused: only a dedicated install tree such as a Cellar or version directory outside the home.
function detectNodePrefix(execPath = process.execPath, home = os.homedir()) {
  const real = fs.realpathSync(execPath);
  const prefix = path.dirname(path.dirname(real));
  if (under(real, '/usr') || prefix === '/') return null;
  const realHome = fs.realpathSync(home);
  if (under(prefix, realHome) || under(realHome, prefix)) {
    throw new Error(`node install prefix ${prefix} is the real home (${realHome}), contains it, or is inside it; the sandbox will not bind that. Run the eval with a node installed outside your home (system package, Homebrew Cellar, /opt)`);
  }
  return prefix;
}

// Environment shared by every host: bwrap and slirp4netns presence, resolv bind, linuxbrew availability and the node prefix.
function detectSystem(opts = {}) {
  requireBwrap();
  return {
    resolv: detectResolv(), linuxbrew: fs.existsSync(LINUXBREW), nodePrefix: detectNodePrefix(),
    ...requireSlirp(detectBinary, { allowHostNetwork: Boolean(opts.allowHostNetwork) }),
  };
}

// Linuxbrew is mounted only when a binary the run needs resolves under it.
function needsBrew(env) {
  if (!env.linuxbrew) return false;
  const required = [env.claudeBin, env.cursorBin, env.agyBin, env.cursorData, env.codexBin, env.codexPackage, env.grokBin, env.nodePrefix];
  return required.some((p) => under(p, LINUXBREW));
}

function sandboxPath(env, first = []) {
  const brew = needsBrew(env) ? [`${LINUXBREW}/.linuxbrew/bin`] : [];
  const node = env.nodePrefix ? [path.join(env.nodePrefix, 'bin')] : [];
  return [...first, ...node, ...brew, '/usr/bin', '/bin'].join(':');
}

// Existing system directories as bwrap args: symlinks are recreated, real directories bound read-only.
function systemBinds(dirs = SYSTEM_DIRS) {
  return dirs.flatMap((dir) => {
    let stat;
    try { stat = fs.lstatSync(dir); } catch { return []; }
    return stat.isSymbolicLink() ? ['--symlink', fs.readlinkSync(dir), dir] : ['--ro-bind', dir, dir];
  });
}

// Only allowlisted variables survive from the coordinator's environment; `extra` carries the host flags.
function childEnv(processEnv, extra = {}) {
  const picked = Object.fromEntries(ENV_ALLOW.filter((k) => processEnv[k] !== undefined).map((k) => [k, processEnv[k]]));
  return { ...picked, ...extra };
}

// Private netns. The spawner learns the sandbox child pid on fd 3 (--info-fd), attaches slirp4netns to it and then
// releases fd 4 (--block-fd) so the agent never starts before the network exists. env.hostNetwork keeps the host netns.
const netArgs = (env) => (env.hostNetwork ? [] : ['--unshare-net', '--info-fd', '3', '--block-fd', '4']);

// A minimal /dev built from host device nodes. bwrap's own `--dev` makes slirp4netns unable to join the sandbox netns
// (setns(CLONE_NEWNET) fails with EPERM), so the few nodes agents need are bound by hand.
const DEV_NODES = ['null', 'zero', 'full', 'random', 'urandom'];
const DEV_ARGS = [
  '--tmpfs', '/dev', ...DEV_NODES.flatMap((n) => ['--dev-bind', `/dev/${n}`, `/dev/${n}`]),
  '--symlink', '/proc/self/fd', '/dev/fd', '--symlink', '/proc/self/fd/0', '/dev/stdin',
  '--symlink', '/proc/self/fd/1', '/dev/stdout', '--symlink', '/proc/self/fd/2', '/dev/stderr', '--dir', '/dev/shm',
];

// roBinds: [[hostPath, sandboxPath]] mounted after the fake home so they overlay it.
// setenv: host-specific flags; everything else is cleared.
function bwrapArgs({ env, home, work, resolvConf = null, roBinds = [], extra = [], devTty = false, path: pathValue, setenv = {}, hostEnv = process.env }) {
  const vars = {
    HOME: env.homeDir, PATH: pathValue, LANG: hostEnv.LANG || 'C.UTF-8', TERM: hostEnv.TERM || 'dumb', ...setenv,
  };
  return [
    'bwrap', '--unshare-pid', '--unshare-ipc', '--unshare-uts', ...netArgs(env), '--new-session', '--die-with-parent', '--clearenv',
    ...systemBinds(),
    ...(needsBrew(env) ? ['--ro-bind', LINUXBREW, LINUXBREW] : []),
    '--bind', home, env.homeDir,
    ...(env.nodePrefix ? ['--ro-bind', env.nodePrefix, env.nodePrefix] : []),
    ...roBinds.flatMap(([src, dest]) => ['--ro-bind', src, dest]),
    '--tmpfs', '/tmp', ...resolvBinds(env, resolvConf),
    ...(env.hostsFile ? ['--ro-bind', env.hostsFile, '/etc/hosts'] : []),
    '--bind', work, SANDBOX_WORK,
    ...extra,
    ...DEV_ARGS, ...(devTty ? ['--dev-bind', '/dev/tty', '/dev/tty'] : []), '--proc', '/proc', '--chdir', SANDBOX_WORK,
    ...Object.entries(vars).flatMap(([k, v]) => ['--setenv', k, v]),
    '--',
  ];
}

// Create empty mount points (files or directories) inside a fake home so ro-binds have a target.
function touchStub(home, relative, { dir = false } = {}) {
  const target = path.join(home, relative);
  fs.mkdirSync(dir ? target : path.dirname(target), { recursive: true });
  if (!dir) fs.writeFileSync(target, '');
}

module.exports = {
  SANDBOX_WORK, ENV_ALLOW, requireFile, requireBwrap, detectBinary, detectResolv, resolvBinds, writeResolvConf, writeHostsFile, UPSTREAM_HOSTS, requireSlirp,
  detectNodePrefix, detectSystem, SLIRP_DNS, sandboxPath, bwrapArgs, childEnv, touchStub, under,
};
