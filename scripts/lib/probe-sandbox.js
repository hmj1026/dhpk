'use strict';

// The OS sandbox of the release consumer probes: a verified bubblewrap
// namespace with a read-only root, masked secret roots and no network.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findSymlinks } = require('./bounded-filesystem');

const SANDBOX_PREFLIGHT_TIMEOUT_MS = 2_000;
const MASKED_SANDBOX_ROOTS = Object.freeze([
  '/home',
  '/root',
  '/run/user',
  '/run/secrets',
  '/var/run/secrets',
  '/etc/ssh',
  '/etc/ssl/private',
]);

function verifiedSandboxExecutable(name, pathValue = process.env.PATH) {
  const directories = [...new Set([
    ...String(pathValue || '').split(path.delimiter),
  ].filter(Boolean))];
  for (const directoryValue of directories) {
    try {
      const directory = fs.realpathSync(path.resolve(directoryValue));
      if (!fs.statSync(directory).isDirectory()) continue;
      const lexical = path.join(directory, name);
      const lexicalStat = fs.lstatSync(lexical);
      // A PATH entry is not a trust boundary: reject symlinks and regular
      // files owned by a user-writable directory before executing them.
      if (lexicalStat.isSymbolicLink() || !lexicalStat.isFile() || !(lexicalStat.mode & 0o111)) continue;
      const resolved = fs.realpathSync(lexical);
      if (resolved !== lexical) continue;
      const resolvedStat = fs.statSync(resolved);
      if (!resolvedStat.isFile() || !(resolvedStat.mode & 0o111)) continue;
      if (process.platform === 'linux') {
        if (resolvedStat.uid !== 0) continue;
        let parent = path.dirname(resolved);
        let trustedParents = true;
        while (true) {
          const parentStat = fs.statSync(parent);
          if (parentStat.uid !== 0 || (parentStat.mode & 0o022)) {
            trustedParents = false;
            break;
          }
          if (parent === '/') break;
          parent = path.dirname(parent);
        }
        if (!trustedParents) continue;
      }
      return resolved;
    } catch (_) {
      // The candidate may be absent, inaccessible, or invalid; continue to
      // the next trusted PATH entry.
    }
  }
  return null;
}

function bubblewrapPrefix() {
  return [
    '--ro-bind', '/', '/',
    ...MASKED_SANDBOX_ROOTS
      .filter((root) => fs.existsSync(root))
      .flatMap((root) => ['--tmpfs', root]),
    '--dev', '/dev',
    '--proc', '/proc',
    '--unshare-net', '--die-with-parent',
  ];
}

function sandboxPreflight(command, args, pathValue) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    env: { PATH: pathValue || '/usr/local/bin:/usr/bin:/bin' },
    timeout: SANDBOX_PREFLIGHT_TIMEOUT_MS,
    maxBuffer: 4096,
    killSignal: 'SIGKILL',
  });
}

function networkSandboxProbe(pathValue = process.env.PATH) {
  if (process.platform !== 'linux') return false;
  // Bubblewrap is required for every consumer route because unshare(2) only
  // changes the network namespace and cannot apply the masked read-only
  // filesystem/private-path contract. Keep the root read-only and preflight
  // the exact network shape before accepting this backend.
  const bwrap = verifiedSandboxExecutable('bwrap', pathValue);
  if (!bwrap) return null;
  const prefix = bubblewrapPrefix();
  const result = sandboxPreflight(bwrap, [...prefix, '--', 'true'], pathValue);
  if (!result.error && result.status === 0) {
    return {
      command: bwrap,
      prefix,
    };
  }
  return null;
}

function existingAbsolutePaths(values) {
  return [...new Set(values.filter((value) => (
    typeof value === 'string' && path.isAbsolute(value) && fs.existsSync(value)
  )))];
}

function safeWritablePaths(values, privateRoot = null) {
  const paths = existingAbsolutePaths(values);
  if (!privateRoot) return paths;
  // privateRoot is commonly os.tmpdir(), which on macOS returns the /var
  // alias rather than its /private/var realpath. Canonicalize it here so a
  // genuinely-contained writable path (already realpath'd below) is not
  // misclassified as outside the boundary (issue #436).
  let root;
  try {
    root = fs.realpathSync(path.resolve(privateRoot));
  } catch (_) {
    return null;
  }
  const rootPrefix = `${root}${path.sep}`;
  for (const value of paths) {
    try {
      const lexical = path.resolve(value);
      const lexicalStat = fs.lstatSync(lexical);
      if (lexicalStat.isSymbolicLink() || !lexicalStat.isDirectory() || (lexicalStat.mode & 0o022)) return null;
      const resolved = fs.realpathSync(lexical);
      if (resolved !== lexical || !resolved.startsWith(rootPrefix)) return null;
    } catch (_) {
      return null;
    }
  }
  return paths;
}

function sandboxClientBindArguments(command) {
  let resolved;
  try { resolved = fs.realpathSync(command); } catch (_) { return null; }
  const homeRoots = ['/home', '/root'];
  for (const root of homeRoots) {
    if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) continue;
    const relative = path.relative(root, resolved);
    const owner = relative.split(path.sep)[0];
    if (!owner || owner === '..') return null;
    const ownerHome = path.join(root, owner);
    const brewRoot = path.join(ownerHome, '.linuxbrew');
    if (!resolved.startsWith(`${ownerHome}${path.sep}`)) return null;
    // The home tree is masked before this bind is applied. Rebinding the
    // entire ~/.local root would reopen unrelated user data (for example
    // ~/.local/share/opencode), so bind only the physical directory containing
    // the resolved executable. Homebrew's self-contained prefix is a runtime
    // tree whose binaries use absolute sibling libraries, so it remains the
    // narrowest usable prefix for that layout.
    const executableDirectory = path.dirname(resolved);
    const relativeDirectory = path.relative(ownerHome, executableDirectory);
    if (!relativeDirectory || relativeDirectory === '.local') return null;
    const sensitiveHomeRoots = ['.config', '.ssh', '.gnupg', '.aws', '.azure', '.kube'];
    if (sensitiveHomeRoots.some((name) => relativeDirectory === name || relativeDirectory.startsWith(`${name}${path.sep}`))) return null;
    const bindRoot = resolved.startsWith(`${brewRoot}${path.sep}`) ? brewRoot : executableDirectory;
    try {
      const directoryStat = fs.lstatSync(bindRoot);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return null;
      if (fs.realpathSync(bindRoot) !== bindRoot) return null;
      if (bindRoot !== brewRoot) {
        const symlinks = findSymlinks(bindRoot, { maxEntries: 20_000 });
        if (symlinks.some((link) => {
          // A broken link is just as unsafe as an escaping link: the bind
          // tree must be a complete, physical runtime tree before it enters
          // the namespace.
          try { return !fs.realpathSync(link).startsWith(`${bindRoot}${path.sep}`); } catch (_) { return true; }
        })) return null;
      }
    } catch (_) { return null; }
    return ['--ro-bind', bindRoot, bindRoot];
  }
  return [];
}

function sandboxInvocation(sandbox, command, args, writablePaths = [], privateRoot = null) {
  const safePaths = safeWritablePaths(writablePaths, privateRoot);
  if (!safePaths) return null;
  if (path.basename(sandbox.command).replace(/\.exe$/i, '') === 'unshare') {
    return [sandbox.command, [...sandbox.prefix, command, ...args]];
  }
  const clientBinds = sandboxClientBindArguments(command);
  if (!clientBinds || !safePaths) return null;
  const bindArgs = safePaths.flatMap((directory) => ['--bind', directory, directory]);
  let commandForNamespace = command;
  try {
    const resolved = fs.realpathSync(command);
    if (resolved !== command && /^\/(?:home|root)\//.test(resolved)) commandForNamespace = resolved;
  } catch (_) {
    return null;
  }
  return [sandbox.command, [...sandbox.prefix, ...clientBinds, ...bindArgs, '--', commandForNamespace, ...args]];
}

module.exports = { networkSandboxProbe, sandboxInvocation };
