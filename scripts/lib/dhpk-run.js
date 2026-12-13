'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isWithin } = require('./agent-safety-policy');
const { loadWorkspacePolicy } = require('./agent-safety-policy-loader');
const { run: checkPaths } = require('./dhpk-check-paths');
const { projectSrt } = require('./dhpk-project-srt');

function readJson(name) {
  try {
    if (!fs.lstatSync(name).isFile()) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(name)));
  } catch {
    throw new Error('cannot load ' + path.basename(name));
  }
}

function findSrt() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'srt');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue searching executable entries on PATH.
    }
  }
  throw new Error('srt unavailable on PATH');
}

function privateDirectory(home, forbidden) {
  const base = path.join(home, '.local/state/agent-safety');
  if (forbidden.some(root => isWithin(root, base))) throw new Error('state directory is worker-writable');
  // Check each component before creating descendants through a possible alias.
  for (const dir of [path.join(home, '.local'), path.join(home, '.local/state'), base]) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) {
      throw new Error('unsafe state directory');
    }
  }
  return fs.mkdtempSync(path.join(base, 'run-'));
}

function launch(srt, command, settings, env, forbidden) {
  const dir = privateDirectory(env.HOME, forbidden);
  try {
    const file = path.join(dir, 'settings.json');
    const serialized = Buffer.from(JSON.stringify(settings));
    fs.writeFileSync(file, serialized, { mode: 0o600, flag: 'wx' });
    if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(serialized)) {
      throw new Error('settings changed');
    }
    for (const name of ['/tmp/claude', '/private/tmp/claude']) {
      if (fs.lstatSync(name, { throwIfNoEntry: false })) throw new Error(name + ' must be absent');
    }
    // Node copies these from process.env even with an explicit spawn environment.
    const autoCopied = process.platform === 'os390'
      ? ['NODE_V8_COVERAGE', '_BPXK_AUTOCVT', '_CEE_RUNOPTS', '_TAG_REDIR_ERR', '_TAG_REDIR_IN',
        '_TAG_REDIR_OUT', 'STEPLIB', 'LIBPATH', '_EDC_SIG_DFLT', '_EDC_SUSV3']
      : ['NODE_V8_COVERAGE'];
    for (const name of autoCopied) {
      if (!Object.hasOwn(env, name)) delete process.env[name];
    }
    const result = spawnSync(srt, ['--settings', file, '--', ...command], { env, stdio: 'inherit' });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main(args) {
  const separator = args.indexOf('--');
  if (!(separator === 0 || (separator === 2 && args[0] === '--agent'
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(args[1]))) || !args[separator + 1]) {
    throw new Error('usage: dhpk run [--agent NAME] -- <cmd...>');
  }
  const srt = findSrt();
  const status = checkPaths([], { stdout: { write() {} }, stderr: process.stderr });
  if (status !== 0) throw new Error('check paths exited ' + status);
  const workspace = fs.realpathSync(process.cwd());
  const { repositoryRoot, gitDirectories } = loadWorkspacePolicy(workspace);
  if (gitDirectories[0] !== gitDirectories[1]) throw new Error('linked worktree requires an independent clone');
  if (workspace !== repositoryRoot) throw new Error('run from the repository root');

  const home = fs.realpathSync(os.homedir());
  const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  if (!path.isAbsolute(config)) throw new Error('XDG_CONFIG_HOME must be absolute');
  const profileFile = path.join(config, 'agent-safety/profile.json');
  const profile = readJson(profileFile);
  const policy = readJson(path.join(workspace, '.agent-safety.json'));
  const agent = separator === 2 ? args[1] : undefined;
  const settings = projectSrt({ workspace, home, policy, profile, agent });
  const forbidden = [workspace, ...settings.filesystem.allowWrite];
  for (const file of [profileFile, srt]) {
    const target = fs.realpathSync(file);
    if (forbidden.some(root => isWithin(root, target))) throw new Error('worker-writable launcher or profile');
  }
  const inherited = policy.env.filter(name => profile.env.includes(name) && Object.hasOwn(process.env, name));
  const env = {
    ...Object.fromEntries(inherited.map(name => [name, process.env[name]])),
    HOME: home,
    PATH: process.env.PATH.split(path.delimiter).filter(dir => {
      if (!path.isAbsolute(dir) || !fs.existsSync(dir)) return false;
      const target = fs.realpathSync(dir);
      return !forbidden.some(root => isWithin(root, target) || isWithin(root, path.resolve(dir)));
    }).join(path.delimiter),
  };
  return launch(srt, args.slice(separator + 1), settings, env, forbidden);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write('dhpk run: ' + error.message + '\n');
  process.exitCode = 1;
}
