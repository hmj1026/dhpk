'use strict';

// bwrap argv helpers shared by the host adapters. The sandbox starts from an empty root and mounts an
// allowlist read-only: the real home (repo, user rules, plugins, memory), /run (sockets), /opt, /srv, /media and /mnt
// are not visible, the environment is cleared, and only the listed variables are set. The network stays on.
const fs = require('node:fs');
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

// WSL points /etc/resolv.conf at /mnt/wsl/resolv.conf, which the sandbox does not mount.
// Returns the real target only when /etc/resolv.conf is a symlink into /mnt, else null.
function detectResolv(resolvPath = '/etc/resolv.conf') {
  try {
    if (!fs.lstatSync(resolvPath).isSymbolicLink()) return null;
    const real = fs.realpathSync(resolvPath);
    return real.startsWith('/mnt/') ? real : null;
  } catch { return null; }
}

function resolvConfBind(real) {
  return real ? ['--ro-bind', real, real] : [];
}

const under = (file, dir) => Boolean(file) && (file === dir || file.startsWith(`${dir}/`));

// Install prefix of the running node (bin/node -> prefix), or null when it already lives under /usr.
function detectNodePrefix(execPath = process.execPath) {
  const real = fs.realpathSync(execPath);
  const prefix = path.dirname(path.dirname(real));
  return under(real, '/usr') || prefix === '/' ? null : prefix;
}

// Environment shared by every host: bwrap presence, resolv bind, linuxbrew availability and the node prefix.
function detectSystem() {
  requireBwrap();
  return { resolv: detectResolv(), linuxbrew: fs.existsSync(LINUXBREW), nodePrefix: detectNodePrefix() };
}

// Linuxbrew is mounted only when a binary the run needs resolves under it.
function needsBrew(env) {
  if (!env.linuxbrew) return false;
  const required = [env.claudeBin, env.cursorBin, env.agyBin, env.cursorData, env.nodePrefix];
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

// roBinds: [[hostPath, sandboxPath]] mounted after the fake home so they overlay it.
// setenv: host-specific flags; everything else is cleared.
function bwrapArgs({ env, home, work, roBinds = [], extra = [], path: pathValue, setenv = {}, hostEnv = process.env }) {
  const vars = {
    HOME: env.homeDir, PATH: pathValue, LANG: hostEnv.LANG || 'C.UTF-8', TERM: hostEnv.TERM || 'dumb', ...setenv,
  };
  return [
    'bwrap', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session', '--die-with-parent', '--clearenv',
    ...systemBinds(),
    ...(needsBrew(env) ? ['--ro-bind', LINUXBREW, LINUXBREW] : []),
    '--bind', home, env.homeDir,
    ...(env.nodePrefix ? ['--ro-bind', env.nodePrefix, env.nodePrefix] : []),
    ...roBinds.flatMap(([src, dest]) => ['--ro-bind', src, dest]),
    '--tmpfs', '/tmp', ...resolvConfBind(env.resolv),
    '--bind', work, SANDBOX_WORK,
    ...extra,
    '--dev', '/dev', '--proc', '/proc', '--chdir', SANDBOX_WORK,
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
  SANDBOX_WORK, ENV_ALLOW, requireFile, requireBwrap, detectBinary, detectResolv, resolvConfBind, detectSystem,
  sandboxPath, bwrapArgs, childEnv, touchStub,
};
