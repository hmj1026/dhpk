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

function checkRegistry(data) {
  checkFields(data, 'file', ['schema', 'clis']);
  if (data.schema !== SCHEMA) refuse('schema', `must be ${SCHEMA}`);
  if (!isRecord(data.clis)) refuse('clis', 'must be an object');
  const roles = new Set();
  const timeoutKeys = new Set();
  for (const [name, cli] of Object.entries(data.clis)) {
    const field = `clis.${name}`;
    checkName(name, field);
    checkCli(cli, field);
    if (!isRecord(cli.roles)) refuse(`${field}.roles`, 'must be an object');
    for (const [role, entry] of Object.entries(cli.roles)) {
      const roleField = `${field}.roles.${role}`;
      checkName(role, roleField);
      if (roles.has(role)) refuse(roleField, 'is a role of two CLIs');
      roles.add(role);
      checkRole(entry, roleField);
      if (timeoutKeys.has(entry.timeout_key)) refuse(`${roleField}.timeout_key`, 'is the time-out key of two roles');
      timeoutKeys.add(entry.timeout_key);
    }
  }
  return data;
}

function deepFreeze(value) {
  if (isRecord(value)) Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

function loadRegistry(file) {
  return deepFreeze(checkRegistry(JSON.parse(fs.readFileSync(file, 'utf8'))));
}

// The hook matcher that selects exactly the CLI role agents.
function matcherText(roleNames) {
  return `^(dhpk:)?(${[...roleNames].sort().join('|')})$`;
}

// CLI name to its entry, and role name to its entry with the name of its CLI.
const CLIS = loadRegistry(REGISTRY_PATH).clis;
const ROLES = deepFreeze(Object.fromEntries(Object.entries(CLIS).flatMap(([cli, { roles }]) => (
  Object.entries(roles).map(([role, entry]) => [role, { cli, ...entry }])
))));

module.exports = Object.freeze({
  CLIS, ROLES, ROLE_AUTHORITY, checkRegistry, loadRegistry, matcherText,
});
