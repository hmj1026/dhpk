'use strict';

const path = require('node:path');
const net = require('node:net');

const POLICY_KEYS = ['version', 'protected', 'writable', 'read', 'network', 'env', 'capabilities'];
const PROFILE_KEYS = ['version', 'network', 'env', 'capabilities'];
const RESOURCES = ['state', 'token', 'cache', 'socket'];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CAPABILITY_NAME = /^[a-z][a-z0-9-]*$/;
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertKeys(record, allowed, label) {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new TypeError(`${label} contains unknown field '${key}'`);
  }
}

function assertArray(value, label, validateEntry) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\0')) {
      throw new TypeError(`${label} entries must be non-empty strings`);
    }
    validateEntry(entry);
  }
}

function validateGlob(pattern, label) {
  if (pattern.includes('\\')) throw new TypeError(`${label} must use '/' path separators`);
  if (pattern.endsWith('/')) throw new TypeError(`${label} must not end with '/'`);
  if (/[{}]/.test(pattern)) throw new TypeError(`${label} cannot use brace expansion`);
  if (/[!@+?*]\(/.test(pattern)) throw new TypeError(`${label} cannot use extglob`);
  if (/\*{3,}/.test(pattern)) throw new TypeError(`${label} has an unsupported star sequence`);
}

function validateRelativeGlob(pattern, label) {
  validateGlob(pattern, label);
  if (pattern.startsWith('/') || /^[A-Za-z]:\//.test(pattern) || pattern.startsWith('~')) {
    throw new TypeError(`${label} must be relative to the workspace`);
  }
  if (pattern.split('/').includes('..')) throw new TypeError(`${label} cannot escape the workspace`);
}

function parseNetwork(value, label) {
  if (typeof value !== 'string' || value.length === 0 || /[\s/*?{}]/.test(value) || value.includes('://')) {
    throw new TypeError(`${label} must be a host with an optional port`);
  }

  let host;
  let portText;
  if (value.startsWith('[')) {
    const match = /^\[([0-9A-Fa-f:.]+)\](?::([0-9]+))?$/.exec(value);
    if (!match || !net.isIPv6(match[1])) throw new TypeError(`${label} has an invalid host`);
    host = `[${match[1].toLowerCase()}]`;
    portText = match[2];
  } else {
    const match = /^([^:]+)(?::([0-9]+))?$/.exec(value);
    if (!match) throw new TypeError(`${label} must use bracketed IPv6 or a DNS host`);
    host = match[1].toLowerCase();
    portText = match[2];
    if (host.length > 253 || host.endsWith('.') || !host.split('.').every((part) => (
      part.length > 0 && part.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part)
    ))) {
      throw new TypeError(`${label} has an invalid host`);
    }
  }

  let port = null;
  if (portText !== undefined) {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError(`${label} has an invalid port`);
  }
  return { host, port };
}

function validateProfile(profile) {
  if (!isRecord(profile)) throw new TypeError('profile must be an object');
  assertKeys(profile, PROFILE_KEYS, 'profile');
  if (profile.version !== 1) throw new TypeError('profile version must be 1');
  assertArray(profile.network, 'profile.network', (entry) => parseNetwork(entry, 'profile.network entry'));
  assertArray(profile.env, 'profile.env', (entry) => {
    if (!ENV_NAME.test(entry)) throw new TypeError('profile.env contains an invalid variable name');
  });
  if (!isRecord(profile.capabilities)) throw new TypeError('profile.capabilities must be an object');

  for (const [capability, agents] of Object.entries(profile.capabilities)) {
    if (!CAPABILITY_NAME.test(capability)) throw new TypeError('profile has an invalid capability name');
    if (!isRecord(agents)) throw new TypeError(`profile capability '${capability}' must map agent names`);
    for (const [agent, resources] of Object.entries(agents)) {
      if (!AGENT_NAME.test(agent)) throw new TypeError('profile has an invalid agent name');
      if (!isRecord(resources)) throw new TypeError(`profile agent '${agent}' resources must be an object`);
      assertKeys(resources, RESOURCES, `profile agent '${agent}' resources`);
      for (const [resource, hostPath] of Object.entries(resources)) {
        if (typeof hostPath !== 'string' || hostPath.length === 0 || hostPath.includes('\0')) {
          throw new TypeError(`profile resource '${resource}' must be a non-empty path`);
        }
        if (hostPath.includes('*') || hostPath.includes('{') || hostPath.includes('}')) {
          throw new TypeError(`profile resource '${resource}' must be a literal path`);
        }
        const normalizedHostPath = slashPath(hostPath);
        if (normalizedHostPath !== '~' && !normalizedHostPath.startsWith('~/') && !normalizeAbsolute(normalizedHostPath)) {
          throw new TypeError(`profile resource '${resource}' must be an absolute host path`);
        }
      }
    }
  }
}

/** Validate a repository policy and return an immutable copy. */
function loadPolicy(obj) {
  if (!isRecord(obj)) throw new TypeError('policy must be an object');
  assertKeys(obj, POLICY_KEYS, 'policy');
  if (obj.version !== 1) throw new TypeError('policy version must be 1');
  for (const key of POLICY_KEYS.slice(1, 4)) {
    assertArray(obj[key], `policy.${key}`, (entry) => {
      if (key === 'writable' || key === 'protected') validateRelativeGlob(entry, `policy.${key} entry`);
      else validateGlob(entry, `policy.${key} entry`);
    });
  }
  assertArray(obj.network, 'policy.network', (entry) => parseNetwork(entry, 'policy.network entry'));
  assertArray(obj.env, 'policy.env', (entry) => {
    if (!ENV_NAME.test(entry)) throw new TypeError('policy.env contains an invalid variable name');
  });
  assertArray(obj.capabilities, 'policy.capabilities', (entry) => {
    if (!CAPABILITY_NAME.test(entry)) throw new TypeError('policy.capabilities contains an invalid name');
  });

  return Object.freeze({
    version: 1,
    protected: Object.freeze([...obj.protected]),
    writable: Object.freeze([...obj.writable]),
    read: Object.freeze([...obj.read]),
    network: Object.freeze([...obj.network]),
    env: Object.freeze([...obj.env]),
    capabilities: Object.freeze([...obj.capabilities]),
  });
}

function slashPath(value) {
  return value.replace(/\\/g, '/');
}

function isWindowsAbsolute(value) {
  const normalized = slashPath(value);
  return /^[A-Za-z]:\//.test(normalized) || /^\/\/(?![?.](?:\/|$))[^/]+\/[^/]+(?:\/|$)/.test(normalized);
}

function normalizeAbsolute(value) {
  const normalizedInput = slashPath(value);
  if (isWindowsAbsolute(normalizedInput)) return slashPath(path.win32.normalize(normalizedInput));
  if (normalizedInput.startsWith('/')) return path.posix.normalize(normalizedInput);
  return null;
}

function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/')) return `${home.replace(/\/$/, '')}/${value.slice(2)}`;
  return value;
}

function resolvePath(value, workspace, home) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return null;
  const expanded = expandHome(slashPath(value), home);
  if (isWindowsAbsolute(workspace) && (/^[A-Za-z]:(?!\/)/.test(expanded)
    || /^\/(?!\/)/.test(expanded) || (expanded.startsWith('//') && !isWindowsAbsolute(expanded)))) {
    return null;
  }
  const absolute = normalizeAbsolute(expanded);
  if (absolute !== null) return absolute;
  if (isWindowsAbsolute(workspace)) return slashPath(path.win32.resolve(workspace, expanded));
  return path.posix.resolve(workspace, expanded);
}

function normalizePattern(value, workspace, home) {
  const expanded = expandHome(value, home);
  const absolute = normalizeAbsolute(expanded);
  const resolved = absolute === null
    ? (isWindowsAbsolute(workspace)
      ? slashPath(path.win32.resolve(workspace, expanded))
      : path.posix.resolve(workspace, expanded))
    : absolute;
  return slashPath(resolved);
}

function compileGlob(pattern) {
  let source = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      if (pattern[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else if (index + 2 === pattern.length && source.endsWith('/')) {
        source = `${source.slice(0, -1)}(?:/.*)?`;
        index += 1;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`${source}$`);
}

function matchesAny(value, patterns) {
  return patterns.some((pattern) => compileGlob(pattern).test(value));
}

function relativePath(base, target) {
  const relative = isWindowsAbsolute(base)
    ? slashPath(path.win32.relative(base, target))
    : path.posix.relative(base, target);
  if (relative === '') return '';
  if (relative === '..' || relative.startsWith('../') || /^[A-Za-z]:/.test(relative) || relative.startsWith('//')) {
    return null;
  }
  return relative;
}

function isWithin(root, target) {
  const relative = relativePath(root, target);
  return relative !== null;
}

function networkAllows(ruleValue, destination) {
  const rule = parseNetwork(ruleValue, 'network rule');
  const target = parseNetwork(destination, 'destination');
  if (rule.host !== target.host) return false;
  return rule.port === null || (target.port !== null && rule.port === target.port);
}

function allowedResourcePaths(policy, profile, agent, resourceNames) {
  if (typeof agent !== 'string' || !AGENT_NAME.test(agent)) return [];
  const paths = [];
  for (const capability of policy.capabilities) {
    if (!Object.hasOwn(profile.capabilities, capability)) continue;
    const agents = profile.capabilities[capability];
    if (!Object.hasOwn(agents, agent)) continue;
    const resources = agents[agent];
    for (const name of resourceNames) {
      if (Object.hasOwn(resources, name) && resources[name]) paths.push(resources[name]);
    }
  }
  return paths;
}

function deny(reason) {
  return { allowed: false, reason };
}

function allow(reason) {
  return { allowed: true, reason };
}

/** Decide one operation without reading the filesystem. */
function decide(input) {
  if (!isRecord(input)) return deny('invalid-request');
  let policy;
  let profile;
  try {
    policy = loadPolicy(input.policy);
    validateProfile(input.profile);
    profile = input.profile;
  } catch (error) {
    return deny(error.message.startsWith('profile') ? 'invalid-profile' : 'invalid-policy');
  }

  const { op, path: requestedPath, workspace, home, agent } = input;
  if (!['read', 'write', 'connect', 'env'].includes(op)) return deny('unsupported-operation');
  if (typeof requestedPath !== 'string' || requestedPath.length === 0 || requestedPath.includes('\0')) {
    return deny('invalid-path');
  }

  if (op === 'env') {
    if (!ENV_NAME.test(requestedPath)) return deny('invalid-environment-name');
    return policy.env.includes(requestedPath) && profile.env.includes(requestedPath)
      ? allow('environment-allowlisted')
      : deny('environment-denied');
  }

  if (op === 'connect') {
    try {
      parseNetwork(requestedPath, 'destination');
      return policy.network.some((rule) => networkAllows(rule, requestedPath))
        && profile.network.some((rule) => networkAllows(rule, requestedPath))
        ? allow('network-allowlisted')
        : deny('network-denied');
    } catch (error) {
      return deny('invalid-destination');
    }
  }

  if (typeof workspace !== 'string' || typeof home !== 'string') return deny('invalid-context');
  const normalizedWorkspace = normalizeAbsolute(slashPath(workspace));
  const normalizedHome = normalizeAbsolute(slashPath(home));
  if (!normalizedWorkspace || !normalizedHome
    || (isWindowsAbsolute(normalizedWorkspace) && !isWindowsAbsolute(normalizedHome))) {
    return deny('invalid-context');
  }
  let candidate = resolvePath(requestedPath, normalizedWorkspace, normalizedHome);
  if (!candidate) return deny('invalid-path');

  if (op === 'write' && isWithin(normalizedWorkspace, candidate)
    && relativePath(normalizedWorkspace, candidate) === '.agent-safety.json') {
    return deny('policy-file-protected');
  }

  if (typeof input.realpath !== 'function') return deny('missing-realpath-resolver');
  try {
    const resolved = input.realpath(candidate);
    if (typeof resolved !== 'string' || resolved.length === 0) return deny('unresolvable-path');
    const normalizedResolved = normalizeAbsolute(slashPath(resolved));
    if (!normalizedResolved
      || (isWindowsAbsolute(normalizedWorkspace) && !isWindowsAbsolute(normalizedResolved))) {
      return deny('unresolvable-path');
    }
    candidate = resolvePath(normalizedResolved, normalizedWorkspace, normalizedHome);
    if (!candidate) return deny('unresolvable-path');
  } catch (error) {
    return deny('unresolvable-path');
  }

  const insideWorkspace = isWithin(normalizedWorkspace, candidate);
  const relative = insideWorkspace ? relativePath(normalizedWorkspace, candidate) : null;
  if (op === 'write' && relative === '.agent-safety.json') return deny('policy-file-protected');
  if (insideWorkspace && matchesAny(relative, policy.protected)) return deny('protected-path');

  if (op === 'read') {
    if (insideWorkspace) return allow('workspace-readable');
    const readPatterns = policy.read.map((pattern) => normalizePattern(pattern, normalizedWorkspace, normalizedHome));
    if (!matchesAny(candidate, readPatterns)) return deny('outside-read-not-declared');
    const resourcePaths = allowedResourcePaths(policy, profile, agent, ['state', 'token', 'cache']);
    const mapped = resourcePaths
      .map((resourcePath) => resolvePath(resourcePath, normalizedWorkspace, normalizedHome))
      .some((resourcePath) => resourcePath !== null && isWithin(resourcePath, candidate));
    return mapped ? allow('outside-read-profile-granted') : deny('outside-read-not-profile-granted');
  }

  if (insideWorkspace) {
    const writablePatterns = policy.writable.map((pattern) => compileGlob(pattern));
    return writablePatterns.some((pattern) => pattern.test(relative))
      ? allow('workspace-write-declared')
      : deny('workspace-write-not-declared');
  }

  const resourcePaths = allowedResourcePaths(policy, profile, agent, ['state', 'token', 'cache']);
  const mapped = resourcePaths
    .map((resourcePath) => resolvePath(resourcePath, normalizedWorkspace, normalizedHome))
    .some((resourcePath) => resourcePath !== null && isWithin(resourcePath, candidate));
  return mapped ? allow('profile-resource-write') : deny('outside-write-not-profile-granted');
}

module.exports = { loadPolicy, decide };
