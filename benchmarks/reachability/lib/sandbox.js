'use strict';

// bwrap argv helpers shared by the host adapters. Same isolation as the 2026-12-04 sb*.sh wrappers:
// the real home (repo, user rules, plugins, memory), /tmp and /mnt are hidden; the network stays on.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SANDBOX_WORK = '/tmp/work';
const LINUXBREW = '/home/linuxbrew';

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

// WSL points /etc/resolv.conf at /mnt/wsl/resolv.conf, which `--tmpfs /mnt` would hide.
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

// Environment shared by every host: resolv bind and linuxbrew presence.
function detectSystem() {
  return { resolv: detectResolv(), linuxbrew: fs.existsSync(LINUXBREW) };
}

function sandboxPath(env, first = []) {
  const brew = env.linuxbrew ? [`${LINUXBREW}/.linuxbrew/bin`] : [];
  return [...first, ...brew, '/usr/bin', '/bin'].join(':');
}

// roBinds: [[hostPath, sandboxPath]] mounted after the fake home so they overlay it.
function bwrapArgs({ env, home, work, roBinds = [], extra = [], path: pathValue }) {
  return [
    'bwrap', '--ro-bind', '/', '/', '--tmpfs', '/home',
    ...(env.linuxbrew ? ['--ro-bind', LINUXBREW, LINUXBREW] : []),
    '--bind', home, env.homeDir,
    ...roBinds.flatMap(([src, dest]) => ['--ro-bind', src, dest]),
    '--tmpfs', '/tmp', '--tmpfs', '/mnt', ...resolvConfBind(env.resolv),
    '--bind', work, SANDBOX_WORK,
    ...extra,
    '--dev', '/dev', '--proc', '/proc', '--chdir', SANDBOX_WORK, '--die-with-parent',
    '--setenv', 'HOME', env.homeDir, '--setenv', 'PATH', pathValue,
    '--',
  ];
}

// Create empty mount points (files or directories) inside a fake home so ro-binds have a target.
function touchStub(home, relative, { dir = false } = {}) {
  const target = path.join(home, relative);
  fs.mkdirSync(dir ? target : path.dirname(target), { recursive: true });
  if (!dir) fs.writeFileSync(target, '');
}

module.exports = { SANDBOX_WORK, requireFile, detectBinary, detectResolv, resolvConfBind, detectSystem, sandboxPath, bwrapArgs, touchStub };
