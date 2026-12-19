'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const PATH_CONTRACT_SCHEMA = 'dhpk.agy-install-path.v1';
const OBSERVED_AGY_VERSION_RE = /^\d+\.\d+\.\d+$/;
const CANONICAL_RELATIVE = '.gemini/config/plugins/dhpk';
const LEGACY_RELATIVE = '.gemini/antigravity-cli/plugins/dhpk';
const DEFAULT_PATH_CONTRACT = Object.freeze({
  schema: PATH_CONTRACT_SCHEMA,
  plugin_name: 'dhpk',
  canonical_relative: CANONICAL_RELATIVE,
  legacy_relatives: Object.freeze([LEGACY_RELATIVE]),
  sandbox_home: '/home/agy',
  observed_agy_versions: Object.freeze({
    [CANONICAL_RELATIVE]: '1.5.32',
    [LEGACY_RELATIVE]: '1.4.12',
  }),
});

function isSafeRelative(value) {
  return typeof value === 'string'
    && value.length > 0
    && !path.isAbsolute(value)
    && value.split(/[\\/]+/).every((part) => part && part !== '.' && part !== '..');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function contractedRelatives(contract) {
  const relatives = [];
  if (typeof contract.canonical_relative === 'string') relatives.push(contract.canonical_relative);
  if (Array.isArray(contract.legacy_relatives)) {
    for (const relative of contract.legacy_relatives) {
      if (typeof relative === 'string' && !relatives.includes(relative)) relatives.push(relative);
    }
  }
  return relatives;
}

function validateObservedAgyVersions(contract, errors) {
  if (!Object.prototype.hasOwnProperty.call(contract, 'observed_agy_versions')) return;
  const observed = contract.observed_agy_versions;
  if (!isPlainObject(observed)) {
    errors.push('AGY path contract observed_agy_versions must be an object');
    return;
  }
  const expected = new Set(contractedRelatives(contract));
  for (const key of Object.keys(observed)) {
    if (!expected.has(key)) errors.push(`AGY path contract observed_agy_versions has an unknown path: ${key}`);
    const version = observed[key];
    if (typeof version !== 'string' || !OBSERVED_AGY_VERSION_RE.test(version)) {
      errors.push(`AGY path contract observed AGY version is malformed: ${key}`);
    }
  }
  for (const relative of expected) {
    if (!Object.prototype.hasOwnProperty.call(observed, relative)) {
      errors.push(`AGY path contract observed_agy_versions is missing ${relative}`);
    }
  }
}

function validateAgyPathContract(input) {
  const contract = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  const errors = [];
  if (!contract) return { ok: false, errors: ['AGY path contract must be an object'] };
  if (contract.schema !== PATH_CONTRACT_SCHEMA) errors.push(`AGY path contract schema must be ${PATH_CONTRACT_SCHEMA}`);
  if (contract.plugin_name !== 'dhpk') errors.push("AGY path contract plugin_name must be 'dhpk'");
  if (!isSafeRelative(contract.canonical_relative)) errors.push('AGY path contract canonical_relative must be a safe relative path');
  if (!Array.isArray(contract.legacy_relatives) || contract.legacy_relatives.length === 0) {
    errors.push('AGY path contract legacy_relatives must be a non-empty array');
  } else {
    const seen = new Set();
    for (const relative of contract.legacy_relatives) {
      if (!isSafeRelative(relative)) errors.push(`AGY path contract legacy path is unsafe: ${relative}`);
      if (seen.has(relative)) errors.push(`AGY path contract legacy path is duplicated: ${relative}`);
      seen.add(relative);
      if (relative === contract.canonical_relative) errors.push('AGY path contract canonical path must not be listed as legacy');
    }
  }
  if (contract.sandbox_home !== '/home/agy') {
    errors.push("AGY path contract sandbox_home must be '/home/agy'");
  }
  validateObservedAgyVersions(contract, errors);
  return { ok: errors.length === 0, errors };
}

function cloneContract(contract) {
  const cloned = {
    schema: contract.schema,
    plugin_name: contract.plugin_name,
    canonical_relative: contract.canonical_relative,
    legacy_relatives: [...contract.legacy_relatives],
    sandbox_home: contract.sandbox_home,
  };
  if (isPlainObject(contract.observed_agy_versions)) {
    cloned.observed_agy_versions = { ...contract.observed_agy_versions };
  }
  return cloned;
}

function loadAgyPathContract(root = ROOT) {
  const manifestPath = path.join(root, 'manifests', 'distribution-inventory.json');
  let inventory;
  try {
    inventory = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`cannot load AGY path contract: ${error.message}`);
  }
  const contract = inventory && inventory.agy_plugin && inventory.agy_plugin.install_paths;
  const checked = validateAgyPathContract(contract);
  if (!checked.ok) throw new Error(checked.errors.join('; '));
  return cloneContract(contract);
}

function resolveAgyInstallPaths(homeDirectory, contract = DEFAULT_PATH_CONTRACT) {
  if (typeof homeDirectory !== 'string' || homeDirectory.length === 0 || !path.isAbsolute(homeDirectory)) {
    throw new Error('homeDirectory must be an absolute path');
  }
  const checked = validateAgyPathContract(contract);
  if (!checked.ok) throw new Error(checked.errors.join('; '));
  return {
    canonical: path.join(homeDirectory, contract.canonical_relative),
    legacy: contract.legacy_relatives.map((relative) => path.join(homeDirectory, relative)),
    contract: cloneContract(contract),
  };
}

function resolveAgyConsumerPath(contract = DEFAULT_PATH_CONTRACT) {
  const checked = validateAgyPathContract(contract);
  if (!checked.ok) throw new Error(checked.errors.join('; '));
  return path.join(contract.sandbox_home, contract.canonical_relative);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function contractRelativeParts(relative) {
  return String(relative).split(/[\\/]+/).filter(Boolean);
}

function contractPartsPattern(parts) {
  return parts.map(escapeRegExp).join('[\\\\/]');
}

function pluginsDhpkPrefixParts(relative) {
  const parts = contractRelativeParts(relative);
  if (parts.length >= 2 && parts[parts.length - 2] === 'plugins' && parts[parts.length - 1] === 'dhpk') {
    return parts.slice(0, -2);
  }
  return parts.slice(0, -1);
}

function uniqueNonEmptyParts(values) {
  const seen = [];
  const keys = new Set();
  for (const parts of values) {
    if (!parts.length) continue;
    const key = parts.join('/');
    if (keys.has(key)) continue;
    keys.add(key);
    seen.push(parts);
  }
  return seen;
}

function agyPathMatchers(contract) {
  const checked = validateAgyPathContract(contract);
  if (!checked.ok) throw new Error(checked.errors.join('; '));

  const boundStart = '(?:^|[\\\\/])';
  const boundEnd = '(?:[\\\\/]|$)';
  const legacyRoots = uniqueNonEmptyParts(contract.legacy_relatives.map((relative) => (
    contractRelativeParts(relative).slice(0, -1)
  )));
  const exemptions = uniqueNonEmptyParts([
    ['.agents'],
    ['.claude'],
    pluginsDhpkPrefixParts(contract.canonical_relative),
    ...contract.legacy_relatives.map(pluginsDhpkPrefixParts),
  ]);

  return {
    legacyAgyConfig: new RegExp(
      `${boundStart}(?:${legacyRoots.map(contractPartsPattern).join('|')})${boundEnd}`,
    ),
    retiredCodexPackage: new RegExp(
      `(?<!${boundStart}(?:${exemptions.map(contractPartsPattern).join('|')}))${boundStart}plugins[\\\\/]dhpk${boundEnd}`,
    ),
  };
}

module.exports = {
  PATH_CONTRACT_SCHEMA,
  DEFAULT_PATH_CONTRACT,
  validateAgyPathContract,
  loadAgyPathContract,
  resolveAgyInstallPaths,
  resolveAgyConsumerPath,
  agyPathMatchers,
};
