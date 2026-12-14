'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  loadPolicy, validateProfile, matchesProtectedPath, parseNetwork,
  allowedResourcePaths, canonicalizeRoots, normalizePattern, isWithin,
} = require('./agent-safety-policy');
const { scanWorkspace } = require('./dhpk-check-paths');

const implicitTmp = ['/tmp/claude', '/private/tmp/claude'];
const literal = (path) => ({ path, literal: true });
const unique = (values) => [...new Set(values)];

function domains(policy, profile) {
  const result = new Set();
  for (const entry of policy.network) {
    const rule = parseNetwork(entry, 'network');
    for (const grant of profile.network) {
      const limit = parseNetwork(grant, 'network');
      if (rule.host !== limit.host) continue;
      if (rule.port && limit.port && rule.port !== limit.port) continue;
      // parseNetwork already validates bracketed IPv6 and DNS labels. srt 0.0.83 also requires a dot except for localhost.
      if (!rule.host.startsWith('[') && rule.host !== 'localhost' && !rule.host.includes('.')) {
        throw new Error('invalid srt domain ' + entry);
      }
      const port = rule.port ?? limit.port;
      result.add(port === null ? rule.host : rule.host + ':' + port);
    }
  }
  return [...result];
}

function directoryBase(pattern) {
  const base = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern;
  if (!base || base.includes('*')) throw new Error('srt cannot enforce post-launch glob ' + pattern);
  return base;
}

function exists(name) {
  return fs.lstatSync(name, { throwIfNoEntry: false }) !== undefined;
}

function checkDefaults(present) {
  for (const name of implicitTmp) {
    if (present(name)) throw new Error(name + ' must be absent: srt sandbox-utils.js always adds this readable default');
  }
}

function projectSrt(input, present = exists) {
  checkDefaults(present);
  const { home, profile, agent } = input;
  const workspace = fs.realpathSync(input.workspace);
  const policy = loadPolicy(input.policy);
  validateProfile(profile);
  const protectedRoots = policy.protected.map(directoryBase);
  const reads = policy.read.map((pattern) => ({
    root: normalizePattern(directoryBase(pattern), workspace, home),
    subtree: pattern.endsWith('/**'),
  }));

  const roots = (entries) => {
    const paths = canonicalizeRoots(entries, workspace, home, fs.realpathSync, false);
    if (!paths || paths.some((name) => !name.startsWith('/'))) throw new Error('unresolvable profile paths');
    return paths;
  };
  const runtime = roots(profile.runtimeRead ?? []);
  const resources = roots(allowedResourcePaths(policy, profile, agent, ['state', 'token', 'cache']));
  const outside = resources.filter((name) => !isWithin(workspace, name));
  for (const name of outside) {
    // A writable bind also exposes its contents. A narrower read cannot cover it.
    const readable = runtime.some((root) => isWithin(root, name))
      || reads.some(({ root, subtree }) => subtree ? isWithin(root, name)
        : root === name && fs.statSync(name, { throwIfNoEntry: false })?.isFile());
    if (!readable || isWithin(name, workspace)) throw new Error('srt writable bind would widen access: ' + name);
  }

  const writable = policy.writable.map((pattern) => {
    if (pattern === '**') return workspace;
    const base = directoryBase(pattern);
    const target = path.join(workspace, base);
    if (path.relative(workspace, target) !== base || roots([target])[0] !== target) {
      throw new Error('srt cannot safely bind writable ' + pattern);
    }
    return target;
  });
  const matches = scanWorkspace(workspace, (name) => matchesProtectedPath(policy, name));
  // Include absent literals as well as ignored files and aliases found by the walk.
  const denied = unique([...protectedRoots, ...matches].map((name) => path.join(workspace, name)));
  // Keep runtime entry points such as /bin as well as their resolved targets.
  const aliases = (profile.runtimeRead ?? []).map((name) => normalizePattern(name, workspace, home));
  if (aliases.some((name, index) => roots([name])[0] !== runtime[index])) {
    throw new Error('ambiguous runtimeRead path');
  }
  const allowRead = unique([workspace, ...aliases, ...runtime, ...outside]);
  const allowWrite = unique([...writable, ...outside]);
  for (const name of [...allowRead, ...allowWrite]) {
    if (/[*?{}\[\]\\]/.test(name)) throw new Error('ambiguous srt allow path ' + name);
  }
  const defaults = ['.npm/_logs', '.claude/debug'].map((name) => path.join(home, name))
    .filter((name) => !allowWrite.some((root) => isWithin(root, name)));
  return {
    filesystem: {
      denyRead: ['/', ...denied.map(literal)],
      allowRead,
      allowWrite,
      denyWrite: unique([...denied, path.join(workspace, '.agent-safety.json'), ...implicitTmp, ...defaults]).map(literal),
    },
    network: { allowedDomains: domains(policy, profile), deniedDomains: [] },
  };
}

const { projectClaude } = require('./dhpk-project-claude');

const CODEX_PROFILE = 'dhpk-agent-safety';

function classifyCodexProtected(pattern) {
  if (/[\[\]{}!@+]/.test(pattern)) throw new Error('codex cannot enforce glob ' + pattern);
  if (pattern.endsWith('/**')) {
    const base = pattern.slice(0, -3);
    if (!base || /[*?]/.test(base)) throw new Error('codex cannot enforce glob ' + pattern);
    return { kind: 'literal', relative: base };
  }
  if (/[*?]/.test(pattern)) return { kind: 'workspaceGlob', pattern };
  return { kind: 'literal', relative: pattern };
}

function tomEscape(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function projectCodex(input) {
  const workspace = fs.realpathSync(input.workspace);
  const policy = loadPolicy(input.policy);
  validateProfile(input.profile);

  const literalRelatives = new Set();
  const workspaceGlobs = new Set();
  for (const entry of policy.protected) {
    const classified = classifyCodexProtected(entry);
    if (classified.kind === 'literal') literalRelatives.add(classified.relative);
    else workspaceGlobs.add(classified.pattern);
  }

  const matches = scanWorkspace(workspace, (name) => matchesProtectedPath(policy, name));
  for (const name of unique([...literalRelatives, ...matches])) literalRelatives.add(name);

  const denies = {};
  for (const name of [...literalRelatives].sort()) denies[path.join(workspace, name)] = 'deny';

  const workspace_roots = {};
  for (const pattern of [...workspaceGlobs].sort()) workspace_roots[pattern] = 'none';

  return {
    default_permissions: CODEX_PROFILE,
    filesystem: { denies },
    workspace_roots,
  };
}

function formatCodexProfile(projection) {
  const lines = [`default_permissions = "${tomEscape(projection.default_permissions)}"`, ''];
  const entries = Object.entries(projection.filesystem.denies).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > 0) {
    lines.push(`[permissions.${projection.default_permissions}.filesystem]`);
    for (const [target, mode] of entries) lines.push(`"${tomEscape(target)}" = "${mode}"`);
    lines.push('');
  }
  const globs = Object.entries(projection.workspace_roots).sort(([a], [b]) => a.localeCompare(b));
  if (globs.length > 0) {
    lines.push(`[permissions.${projection.default_permissions}.filesystem.":workspace_roots"]`);
    for (const [pattern, mode] of globs) lines.push(`"${tomEscape(pattern)}" = "${mode}"`);
    lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

function readJson(name) {
  try {
    if (!fs.lstatSync(name).isFile()) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(name)));
  } catch {
    throw new Error('cannot load ' + path.basename(name));
  }
}

const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseProjectFlags(target, args) {
  if (args.includes('--write')) throw new Error(`project ${target} does not support --write`);
  const flags = args[0] === '--print' ? args.slice(1) : args;
  if (flags.length && !(flags.length === 2 && flags[0] === '--agent' && AGENT_NAME_RE.test(flags[1]))) {
    throw new Error(`usage: dhpk project ${target} [--print] [--agent NAME]`);
  }
  return flags;
}

function loadProjectInputs(flags) {
  const home = os.homedir();
  const workspace = process.cwd();
  const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  if (!path.isAbsolute(config)) throw new Error('XDG_CONFIG_HOME must be absolute');
  const policyFile = path.join(workspace, '.agent-safety.json');
  if (!fs.lstatSync(policyFile).isFile()) throw new Error('expected regular .agent-safety.json');
  return {
    workspace, home, agent: flags[1], policy: readJson(policyFile),
    profile: readJson(path.join(config, 'agent-safety/profile.json')),
  };
}

function main([target, ...args]) {
  if (target !== 'srt' && target !== 'claude' && target !== 'codex') {
    throw new Error('usage: dhpk project srt [--print] [--agent NAME]\n'
      + '       dhpk project claude [--print] [--agent NAME]\n'
      + '       dhpk project codex [--print] [--agent NAME]');
  }
  const flags = parseProjectFlags(target, args);
  const inputs = loadProjectInputs(flags);
  if (target === 'srt') {
    checkDefaults(exists);
    process.stdout.write(JSON.stringify(projectSrt(inputs), null, 2) + '\n');
    return;
  }
  if (target === 'claude') {
    process.stdout.write(JSON.stringify(projectClaude(inputs), null, 2) + '\n');
    return;
  }
  process.stdout.write(formatCodexProfile(projectCodex(inputs)));
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write('dhpk project: ' + error.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = { projectSrt, projectCodex, formatCodexProfile, PROFILE: CODEX_PROFILE };
