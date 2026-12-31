'use strict';

// The CLI registry (ADR 0060): manifests/cli-registry.json of this package, read
// once and checked. It loads no other dhpk module, and no project file, setting,
// or environment variable replaces the file.

const fs = require('node:fs');
const path = require('node:path');

const REGISTRY_PATH = path.join(__dirname, '..', '..', 'manifests', 'cli-registry.json');
const SCHEMA = 'dhpk.cli.registry.v1';
const NAME = /^[a-z0-9-]+$/;
// The highest authority of each canonical Role.
const ROLE_AUTHORITY = Object.freeze({
  planner: 'read-only', reasoner: 'read-only', worker: 'workspace-write', reviewer: 'read-only',
});
const CLI_FIELDS = Object.freeze(['target_agent', 'transport', 'stdin_mode', 'model_required', 'roles']);
const SHARED_FIELDS = Object.freeze(['shared_timeout_key', 'default_timeout_secs']);
const ROLE_FIELDS = Object.freeze(['role', 'authority', 'timeout_key']);
const ALIAS_FIELDS = Object.freeze(['cli', 'role']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';

function refuse(field, reason) {
  throw new Error(`CLI registry: ${field} ${reason}`);
}

/** @param {any} value@param {string} field @param {readonly string[]} required @param {readonly string[]} [optional] */
function checkFields(value, field, required, optional = []) {
  if (!isRecord(value)) refuse(field, 'must be an object');
  const prefix = field === 'file' ? '' : `${field}.`;
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) refuse(`${prefix}${key}`, 'is an unknown field');
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) refuse(`${prefix}${key}`, 'is missing');
  }
}

function checkName(name, field) {
  if (!NAME.test(name)) refuse(field, 'is not a name of lower-case letters, digits, and "-"');
}

function checkCli(cli, field) {
  checkFields(cli, field, CLI_FIELDS, SHARED_FIELDS);
  for (const key of ['target_agent', 'transport', 'stdin_mode']) {
    if (!isText(cli[key])) refuse(`${field}.${key}`, 'must be text');
  }
  if (typeof cli.model_required !== 'boolean') refuse(`${field}.model_required`, 'must be a boolean');
  const [sharedKey, sharedDefault] = SHARED_FIELDS.map((key) => Object.hasOwn(cli, key));
  if (sharedKey !== sharedDefault) refuse(`${field}.${SHARED_FIELDS[sharedKey ? 1 : 0]}`, 'is missing');
  if (!sharedKey) return;
  if (!isText(cli.shared_timeout_key)) refuse(`${field}.shared_timeout_key`, 'must be text');
  if (!Number.isSafeInteger(cli.default_timeout_secs) || cli.default_timeout_secs < 0) {
    refuse(`${field}.default_timeout_secs`, 'must be an integer number of seconds >= 0');
  }
}

function checkRole(entry, field) {
  checkFields(entry, field, ROLE_FIELDS);
  if (!isText(entry.role) || !Object.hasOwn(ROLE_AUTHORITY, entry.role)) refuse(`${field}.role`, 'is not a canonical Role');
  if (entry.authority !== ROLE_AUTHORITY[entry.role]) {
    refuse(`${field}.authority`, `is not the highest authority of the Role ${entry.role}`);
  }
  if (!isText(entry.timeout_key)) refuse(`${field}.timeout_key`, 'must be text');
}

// A role name in more than one CLI is the same Role in each; the authority
// follows the Role. `seen` holds the role names and time-out keys so far.
function checkCliRoles(cli, field, seen) {
  if (!isRecord(cli.roles)) refuse(`${field}.roles`, 'must be an object');
  for (const [name, entry] of Object.entries(cli.roles)) {
    const roleField = `${field}.roles.${name}`;
    checkName(name, roleField);
    checkRole(entry, roleField);
    if (seen.roles.has(name) && seen.roles.get(name) !== entry.role) {
      refuse(`${roleField}.role`, 'is not the Role of this name in another CLI');
    }
    seen.roles.set(name, entry.role);
    if (seen.timeoutKeys.has(entry.timeout_key)) refuse(`${roleField}.timeout_key`, 'is the time-out key of two roles');
    seen.timeoutKeys.add(entry.timeout_key);
  }
}

function checkAliases(data, roleNames) {
  if (!isRecord(data.aliases)) refuse('aliases', 'must be an object');
  for (const [name, alias] of Object.entries(data.aliases)) {
    const field = `aliases.${name}`;
    checkName(name, field);
    checkFields(alias, field, ALIAS_FIELDS);
    if (!isText(alias.cli) || !Object.hasOwn(data.clis, alias.cli)) refuse(`${field}.cli`, 'is not a CLI');
    if (!isText(alias.role) || !Object.hasOwn(data.clis[alias.cli].roles, alias.role)) {
      refuse(`${field}.role`, 'is not a role of its CLI');
    }
    if (roleNames.has(name)) refuse(field, 'is also a role name');
  }
}

function checkRegistry(data) {
  checkFields(data, 'file', ['schema', 'clis', 'aliases']);
  if (data.schema !== SCHEMA) refuse('schema', `must be ${SCHEMA}`);
  if (!isRecord(data.clis)) refuse('clis', 'must be an object');
  const seen = { roles: new Map(), timeoutKeys: new Set() };
  for (const [name, cli] of Object.entries(data.clis)) {
    const field = `clis.${name}`;
    checkName(name, field);
    checkCli(cli, field);
    checkCliRoles(cli, field, seen);
  }
  checkAliases(data, seen.roles);
  return data;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

function loadRegistry(file) {
  return deepFreeze(checkRegistry(JSON.parse(fs.readFileSync(file, 'utf8'))));
}

// The hook matcher that selects exactly the CLI role agents.
function matcherText(roleNames) {
  return `^(dhpk:)?(${[...roleNames].sort().join('|')})$`;
}

// CLI name to its entry, role name to its Role and CLIs, and alias to its target.
const { clis: CLIS, aliases: ALIASES } = loadRegistry(REGISTRY_PATH);

function roleViews() {
  const views = {};
  for (const [cli, { roles }] of Object.entries(CLIS)) {
    for (const [name, { role, authority }] of Object.entries(roles)) {
      views[name] = { role, authority, clis: [...(views[name]?.clis || []), cli] };
    }
  }
  return deepFreeze(views);
}

const ROLES = roleViews();
const ROLE_NAMES = Object.freeze([...Object.keys(ROLES), ...Object.keys(ALIASES)]);

// The role that a CLI runs for a requested name, or null when the name is
// unknown or the CLI does not permit it.
function effectiveRole(requested, cli) {
  const alias = Object.hasOwn(ALIASES, requested) ? ALIASES[requested] : null;
  if (alias && alias.cli !== cli) return null;
  const role = alias ? alias.role : requested;
  return Object.hasOwn(ROLES, role) && ROLES[role].clis.includes(cli) ? role : null;
}

module.exports = Object.freeze({
  ALIASES, CLIS, ROLES, ROLE_AUTHORITY, ROLE_NAMES,
  checkRegistry, effectiveRole, loadRegistry, matcherText,
});
