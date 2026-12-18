'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isInside, readFileBounded, readBoundedJson } = require('./bounded-filesystem');

const CLAUDE_PLUGIN_CATALOG_SCHEMA = 'dhpk.claude-marketplace-catalog.v1';
const PORTABLE_CORE_CATALOG_SCHEMA = 'dhpk.portable-core-package.v1';
const PORTABLE_CORE_INVENTORY_PATH = 'com.anthropic.claude-code/manifests/distribution-inventory.json';
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MANIFEST_LIMIT_BYTES = 1024 * 1024;
const CATALOG_LIMIT_BYTES = 4 * 1024 * 1024;
const SKILL_LIMIT_BYTES = 4 * 1024 * 1024;
function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function realpathOrResolve(candidate) {
  try {
    return fs.realpathSync(candidate);
  } catch (_) {
    return path.resolve(candidate);
  }
}

function readPackageFile(physicalRoot, relative, maxBytes) {
  const target = path.resolve(physicalRoot, ...relative.split('/'));
  if (!isInside(physicalRoot, target)) return { ok: false, reason: 'UNSAFE_PATH' };
  let current = physicalRoot;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: false, reason: 'MISSING' };
      return { ok: false, reason: 'UNSAFE_PATH' };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: 'UNSAFE_PATH' };
    if (current === target ? !stat.isFile() : !stat.isDirectory()) return { ok: false, reason: 'UNSAFE_PATH' };
  }
  try {
    return { ok: true, bytes: readFileBounded(target, { maxBytes }) };
  } catch (_) {
    return { ok: false, reason: 'UNSAFE_PATH' };
  }
}

function parseJson(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (_) {
    return null;
  }
}

function failure(reason) {
  return { ok: false, reason };
}

function entrySkillName(destination) {
  const match = /^skills\/([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md$/.exec(destination);
  return match ? match[1] : null;
}

function physicalSkillNames(physicalRoot) {
  const skillsRoot = path.join(physicalRoot, 'skills');
  const names = [];
  for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
    const skillFile = path.join(skillsRoot, entry.name, 'SKILL.md');
    let stat = null;
    try { stat = fs.lstatSync(skillFile); } catch (_) { stat = null; }
    if (stat) names.push(entry.name);
  }
  return names.sort();
}

function verifySkillFilesAndDrift(physicalRoot, expectedEntries) {
  const identities = [];
  const seenIds = new Set();
  const seenNames = new Set();
  for (const entry of expectedEntries) {
    if (!isNonEmptyString(entry.stableId) || !isNonEmptyString(entry.name) || !SHA256_HEX.test(entry.sha256 || '')) {
      return failure('CATALOG_INVALID');
    }
    if (seenIds.has(entry.stableId) || seenNames.has(entry.name)) return failure('CATALOG_INVALID');
    seenIds.add(entry.stableId);
    seenNames.add(entry.name);
    const read = readPackageFile(physicalRoot, entry.destination, SKILL_LIMIT_BYTES);
    if (!read.ok) return failure(read.reason === 'MISSING' ? 'CATALOG_DRIFT' : read.reason);
    if (sha256(read.bytes) !== entry.sha256) return failure('CATALOG_HASH_MISMATCH');
    identities.push({ stableId: entry.stableId, name: entry.name });
  }
  const skillsRoot = path.join(physicalRoot, 'skills');
  let skillsStat;
  try {
    skillsStat = fs.lstatSync(skillsRoot);
  } catch (error) {
    return failure(error && error.code === 'ENOENT' ? 'CATALOG_DRIFT' : 'UNSAFE_PATH');
  }
  if (skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) return failure('UNSAFE_PATH');
  const names = identities.map((identity) => identity.name);
  let physical;
  try {
    physical = physicalSkillNames(physicalRoot);
  } catch (_) {
    return failure('CATALOG_DRIFT');
  }
  if (physical.join('\0') !== names.slice().sort().join('\0')) return failure('CATALOG_DRIFT');
  return { ok: true, identities: identities.sort((left, right) => left.stableId.localeCompare(right.stableId)) };
}

function verifyProvidedEntries(physicalRoot, catalog) {
  if (!Array.isArray(catalog.publicEntryIds) || !Array.isArray(catalog.hostOnlyIds) || !Array.isArray(catalog.files)) {
    return failure('CATALOG_INVALID');
  }
  const ids = [...catalog.publicEntryIds, ...catalog.hostOnlyIds];
  if (ids.some((id) => !isNonEmptyString(id)) || new Set(ids).size !== ids.length) return failure('CATALOG_INVALID');
  const expectedEntries = [];
  for (const stableId of ids) {
    const entries = catalog.files.filter((file) => isObject(file) && file.skillId === stableId && file.kind === 'entry'
      && typeof file.destination === 'string' && entrySkillName(file.destination) !== null);
    if (entries.length !== 1) return failure('CATALOG_INVALID');
    expectedEntries.push({
      stableId,
      name: entrySkillName(entries[0].destination),
      destination: entries[0].destination,
      sha256: entries[0].sha256,
    });
  }
  return verifySkillFilesAndDrift(physicalRoot, expectedEntries);
}

function verifyPortableCoreEntries(physicalRoot, catalog, expectedVersion) {
  if (!Array.isArray(catalog.files) || catalog.sourceVersion !== expectedVersion) {
    return failure('CATALOG_INVALID');
  }
  const inventoryEntries = catalog.files.filter((file) => isObject(file) && file.path === PORTABLE_CORE_INVENTORY_PATH);
  if (inventoryEntries.length !== 1 || !SHA256_HEX.test(inventoryEntries[0].sha256 || '')) {
    return failure('CATALOG_INVALID');
  }
  const inventoryRead = readPackageFile(physicalRoot, PORTABLE_CORE_INVENTORY_PATH, CATALOG_LIMIT_BYTES);
  if (!inventoryRead.ok) return failure(inventoryRead.reason === 'MISSING' ? 'CATALOG_DRIFT' : inventoryRead.reason);
  if (sha256(inventoryRead.bytes) !== inventoryEntries[0].sha256) return failure('CATALOG_HASH_MISMATCH');
  const inventory = parseJson(inventoryRead.bytes);
  if (!isObject(inventory) || !Array.isArray(inventory.skills)) return failure('CATALOG_INVALID');
  const nameToId = new Map();
  for (const skill of inventory.skills) {
    if (!isObject(skill) || !isNonEmptyString(skill.name) || !isNonEmptyString(skill.id)) {
      return failure('CATALOG_INVALID');
    }
    if (nameToId.has(skill.name)) return failure('CATALOG_INVALID');
    nameToId.set(skill.name, skill.id);
  }
  const expectedEntries = [];
  for (const file of catalog.files) {
    if (!isObject(file) || typeof file.path !== 'string') continue;
    const name = entrySkillName(file.path);
    if (name === null) continue;
    expectedEntries.push({
      stableId: nameToId.get(name),
      name,
      destination: file.path,
      sha256: file.sha256,
    });
  }
  return verifySkillFilesAndDrift(physicalRoot, expectedEntries);
}

// Reads and verifies the package catalog of one plugin root. The catalog, not
// the physical directory listing, is the identity source; the listing is only
// compared against it to prove nothing drifted.
function readVerifiedClaudePluginCatalog(root, { expectedVersion } = {}) {
  let physicalRoot;
  try {
    physicalRoot = fs.realpathSync(root);
    if (!fs.statSync(physicalRoot).isDirectory()) return failure('UNSAFE_PATH');
  } catch (_) {
    return failure('ROOT_MISSING');
  }
  const manifestRead = readPackageFile(physicalRoot, '.claude-plugin/plugin.json', MANIFEST_LIMIT_BYTES);
  if (!manifestRead.ok) return failure(manifestRead.reason === 'MISSING' ? 'PLUGIN_MANIFEST_INVALID' : manifestRead.reason);
  const manifest = parseJson(manifestRead.bytes);
  if (!isObject(manifest) || manifest.name !== 'dhpk' || !isNonEmptyString(manifest.version)
    || (Object.prototype.hasOwnProperty.call(manifest, 'skills') && manifest.skills !== './skills/')) {
    return failure('PLUGIN_MANIFEST_INVALID');
  }
  if (manifest.version !== expectedVersion) return failure('VERSION_MISMATCH');
  const catalogRead = readPackageFile(physicalRoot, 'provenance.json', CATALOG_LIMIT_BYTES);
  if (!catalogRead.ok) return failure(catalogRead.reason === 'MISSING' ? 'CATALOG_MISSING' : catalogRead.reason);
  const catalog = parseJson(catalogRead.bytes);
  if (!isObject(catalog)) return failure('CATALOG_INVALID');
  let verified;
  if (catalog.schema === CLAUDE_PLUGIN_CATALOG_SCHEMA) verified = verifyProvidedEntries(physicalRoot, catalog);
  else if (catalog.schema === PORTABLE_CORE_CATALOG_SCHEMA) verified = verifyPortableCoreEntries(physicalRoot, catalog, manifest.version);
  else return failure('CATALOG_INVALID');
  if (!verified.ok) return verified;
  return {
    ok: true,
    pluginVersion: manifest.version,
    catalogDigest: sha256(catalogRead.bytes),
    providedIdentities: verified.identities,
  };
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function addName(names, value) {
  if (typeof value === 'string' && SKILL_NAME.test(value)) names.add(value);
}

function addRelativeSkill(names, relative) {
  if (typeof relative !== 'string' || relative.includes('..')) return;
  const parts = relative.split('/');
  if (parts[parts.length - 1] === 'SKILL.md' && parts.length >= 2) addName(names, parts[parts.length - 2]);
  else if (parts[0] === 'skills') addName(names, parts[1]);
}

function extractReceiptSkillNames(document) {
  const names = new Set();
  if (!document || typeof document !== 'object' || Array.isArray(document)) return names;
  const skills = document.managed_entries && document.managed_entries.skills;
  if (skills && typeof skills === 'object' && !Array.isArray(skills)) {
    for (const [name, entry] of Object.entries(skills)) {
      addName(names, name);
      if (entry && typeof entry === 'object') addRelativeSkill(names, entry.destination);
    }
  }
  if (Array.isArray(document.entries)) {
    for (const entry of document.entries) {
      if (!entry || typeof entry !== 'object') continue;
      addName(names, entry.name);
      addName(names, entry.id);
      addName(names, entry.stableId);
    }
  }
  if (Array.isArray(document.managedPaths)) {
    for (const relative of document.managedPaths) addRelativeSkill(names, relative);
  }
  if (Array.isArray(document.selectedIds)) {
    for (const id of document.selectedIds) addName(names, id);
  }
  return names;
}

function evaluateVersionPins(pinDocument, versionsToCheck) {
  const toPrefixes = (entries) => (Array.isArray(entries) ? entries : [])
    .map((item) => (item && typeof item.range === 'string' ? item.range.trim().replace(/\.x$/, '').replace(/\.+$/, '') : ''))
    .filter(Boolean);
  const verifiedPrefixes = toPrefixes(pinDocument?.verified);
  const incompatPrefixes = toPrefixes(pinDocument?.incompatible);
  const matches = (ver, prefixes) => prefixes.some((prefix) => ver === prefix || ver.startsWith(`${prefix}.`));
  const flagged = [];
  for (const ver of [...new Set(versionsToCheck.filter(Boolean))].sort()) {
    if (matches(ver, incompatPrefixes)) flagged.push({ version: ver, status: 'incompatible' });
    else if (!matches(ver, verifiedPrefixes)) flagged.push({ version: ver, status: 'unverified' });
  }
  let state = 'verified';
  if (flagged.some((item) => item.status === 'incompatible')) state = 'incompatible';
  else if (flagged.length > 0) state = 'unverified';
  return { state, verifiedRanges: verifiedPrefixes, incompatibleRanges: incompatPrefixes, flagged };
}

function recordAppliesToProject(record, projectRoot) {
  const scope = record.scope || 'user';
  if (scope === 'user' || scope === 'managed') return true;
  if (scope !== 'project' && scope !== 'local') return false;
  const projectPath = record.projectPath || record.project_path;
  return isNonEmptyString(projectRoot) && isNonEmptyString(projectPath) && path.isAbsolute(projectPath)
    && isInside(realpathOrResolve(projectPath), realpathOrResolve(projectRoot));
}

// One reader for the Claude plugin registry and the user, project, and local
// settings layers. The registry is strict (a symlink is refused); settings
// layers follow a symlink to a regular file, as Claude Code does. Callers keep
// their own response to an invalid file.
function settingsChainLayer(label, file, maxBytes) {
  const parsed = readBoundedJson(file, maxBytes, { follow: true });
  const base = { label, path: file };
  if (!parsed.present) return { ...base, present: false, valid: true, unsafe: false, error: null, enabledPlugins: {} };
  const invalid = (error) => ({ ...base, present: true, valid: false, unsafe: parsed.unsafe, error, enabledPlugins: {} });
  if (!parsed.valid) return invalid(parsed.error || 'invalid settings JSON');
  if (!isObject(parsed.data)) return invalid('invalid settings JSON');
  const enabled = parsed.data.enabledPlugins;
  if (enabled !== undefined && !isObject(enabled)) return invalid('enabledPlugins must be an object');
  return { ...base, present: true, valid: true, unsafe: false, error: null, enabledPlugins: enabled || {} };
}

function readClaudePluginSettingsChain({ home, projectRoot, maxBytes = 4 * 1024 * 1024 } = {}) {
  const registry = readBoundedJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), maxBytes);
  const layers = [
    ['user', path.join(home, '.claude', 'settings.json')],
    ['project', path.join(projectRoot, '.claude', 'settings.json')],
    ['local', path.join(projectRoot, '.claude', 'settings.local.json')],
  ].map(([label, file]) => settingsChainLayer(label, file, maxBytes));
  return { registry, layers };
}

function resolveApplicableClaudePluginRecords(document, { projectRoot, pluginIds, settingsChain = [] } = {}) {
  const selected = typeof pluginIds === 'function' ? pluginIds : (id) => !pluginIds || Array.from(pluginIds).includes(id);
  const plugins = document?.plugins;
  if (!isObject(plugins)) return [];
  const applicable = [];
  for (const [id, records] of Object.entries(plugins)) {
    if (!selected(id)) continue;
    let explicitEnabled;
    for (const layer of settingsChain) {
      if (!layer || layer.valid === false) continue;
      const map = layer.enabledPlugins || layer.map || layer;
      if (Object.hasOwn(map, id) && typeof map[id] === 'boolean') explicitEnabled = map[id];
    }
    for (const record of Array.isArray(records) ? records : [records]) {
      if (!isObject(record) || !recordAppliesToProject(record, projectRoot)) continue;
      applicable.push({
        ...record,
        id,
        scope: record.scope || 'user',
        enabled: explicitEnabled ?? (typeof record.enabled === 'boolean' ? record.enabled : null),
        raw: record,
      });
    }
  }
  return applicable;
}

const PROJECT_BOUND_SCOPES = new Set(['project', 'local']);

function sameIdAndScope(left, right) {
  return left.id === right.id && (left.scope || 'user') === (right.scope || 'user');
}

function textEntryMatchesRecord(entry, record) {
  const versions = [record.version, record.folderVersion].filter(isNonEmptyString);
  if (!isNonEmptyString(entry.version) || !versions.includes(entry.version)) return false;
  const textSource = entry.readFromFolder || entry.path;
  const recordSources = [record.readFromFolder, record.installPath, record.path].filter(isNonEmptyString);
  if (!isNonEmptyString(textSource) || recordSources.length === 0) return true;
  return recordSources.some((source) => realpathOrResolve(source) === realpathOrResolve(textSource));
}

// `claude plugin list` text output lists project-scope and local-scope plugins of every
// project and carries no projectPath. An entry of those scopes belongs to the current project
// only when an applicable JSON or registry record (same id and scope) corroborates it; with
// sibling entries of the same id and scope it must also pair with a record unambiguously.
function attributeClaudeTextEntries(textEntries, applicableRecords) {
  const entries = Array.isArray(textEntries) ? textEntries : [];
  const records = Array.isArray(applicableRecords) ? applicableRecords : [];
  return entries.filter((entry) => {
    if (!PROJECT_BOUND_SCOPES.has(entry.scope || 'user')) return true;
    const candidates = records.filter((record) => sameIdAndScope(record, entry));
    if (candidates.length === 0) return false;
    const siblings = entries.filter((other) => other !== entry && sameIdAndScope(other, entry));
    if (siblings.length === 0) return true;
    const paired = candidates.filter((record) => textEntryMatchesRecord(entry, record));
    if (paired.length === 0) return false;
    return siblings.every((other) => !paired.some((record) => textEntryMatchesRecord(other, record)));
  });
}

function readStateJson(file) {
  const physical = fs.realpathSync(file);
  return JSON.parse(readFileBounded(physical, { maxBytes: 4 * 1024 * 1024 }).toString('utf8'));
}

function versionParts(version) {
  const parts = String(version).split('-')[0].split('.');
  return [0, 1, 2].map((index) => /^[+-]?\d+$/.test(parts[index]) ? Number(parts[index]) : 0);
}

function inspectLocalMarketplaceFreshness({ pluginsDir, pluginKey, pluginName, projectRoot }) {
  try {
    const document = readStateJson(path.join(pluginsDir, 'installed_plugins.json'));
    const records = document.plugins?.[pluginKey];
    if (!Array.isArray(records)) return null;
    const applicable = resolveApplicableClaudePluginRecords(document, { projectRoot, pluginIds: [pluginKey] });
    const currentProject = isNonEmptyString(projectRoot) ? realpathOrResolve(projectRoot) : null;
    // Freshness uses the exact project receipt before falling back to user scope.
    const record = applicable.find((entry) => {
      if (!currentProject || (entry.scope !== 'local' && entry.scope !== 'project')) return false;
      return realpathOrResolve(entry.projectPath || entry.project_path) === currentProject;
    })
      || applicable.find(({ scope }) => scope === 'user')
      || records.find((entry) => isObject(entry) && entry.scope && !entry.projectPath && !entry.project_path);
    const installed = record?.version;
    if (!isNonEmptyString(installed) || installed === 'unknown') return null;

    const marketplaces = readStateJson(path.join(pluginsDir, 'known_marketplaces.json'));
    const marketplace = marketplaces[pluginKey.includes('@') ? pluginKey.split('@')[1] : pluginName];
    const location = marketplace?.installLocation;
    if (!isNonEmptyString(location)) return null;
    const catalog = readStateJson(path.join(location, '.claude-plugin', 'marketplace.json'));
    const plugin = catalog.plugins?.find((entry) => entry?.name === pluginName);
    if (!plugin) return null;
    const relative = typeof plugin.source === 'string' ? plugin.source : plugin.source?.path || '.';
    const manifest = readStateJson(path.resolve(location, relative, '.claude-plugin', 'plugin.json'));
    const available = manifest.version;
    if (!isNonEmptyString(available)) return null;

    const a = versionParts(installed);
    const b = versionParts(available);
    const changed = a.findIndex((value, index) => value !== b[index]);
    const gap = changed < 0 ? 'none' : a[changed] > b[changed] ? 'ahead' : ['major', 'minor', 'patch'][changed];
    const source = marketplace.source?.source || 'unknown';
    const stamp = marketplace.lastUpdated;
    const date = typeof stamp === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(stamp)
      ? Date.parse(`${stamp}Z`) : Date.parse(stamp);
    const age_days = Number.isFinite(date) ? Math.max(0, Math.floor((Date.now() - date) / 86400000)) : -1;
    return { installed, available, gap, ask: Number(source !== 'directory' && (gap === 'minor' || gap === 'major')), scope: record.scope || 'user', source, age_days };
  } catch (_) {
    return null;
  }
}

function inspectProjectVersionPins({ projectRoot, pluginRoot, cacheDir, versions } = {}) {
  try {
    const document = readStateJson(path.join(projectRoot, '.claude', 'dhpk-versions.json'));
    if (!isObject(document)) return null;
    let detected = versions;
    if (!detected) {
      let running;
      try {
        if (pluginRoot) running = readStateJson(path.join(pluginRoot, '.claude-plugin', 'plugin.json')).version;
      } catch (_) {
        // A missing or unreadable running manifest falls back to cached versions.
      }
      if (isNonEmptyString(running)) detected = [running];
      else {
        detected = [];
        if (cacheDir && fs.existsSync(cacheDir)) {
          detected = fs.readdirSync(cacheDir).filter((name) => /^\d+\.\d+(?:\.\d+)?$/.test(name)
            && fs.statSync(path.join(cacheDir, name), { throwIfNoEntry: false })?.isDirectory());
        }
      }
    }
    return evaluateVersionPins(document, detected);
  } catch (_) {
    return null;
  }
}

function main(argv) {
  const options = {};
  for (let index = 0; index + 1 < argv.length; index += 2) options[argv[index]] = argv[index + 1];
  const projectRoot = options['--project-root'];
  if (options['--mode'] === 'session-freshness') {
    const state = inspectLocalMarketplaceFreshness({
      projectRoot,
      pluginsDir: options['--plugins-dir'],
      pluginKey: options['--plugin-key'],
      pluginName: options['--plugin-name'],
    });
    if (state) console.log(Object.entries(state).map(([key, value]) => `${key}=${value}`).join(' '));
  } else if (options['--mode'] === 'check-pins') {
    const format = options['--format'];
    const result = inspectProjectVersionPins({
      projectRoot,
      pluginRoot: options['--plugin-root'],
      cacheDir: options['--cache-dir'],
      versions: format === 'coverage' ? [options['--installed'], options['--available']] : undefined,
    });
    if (!result) return;
    if (format === 'coverage') {
      const flagged = new Set(result.flagged.map(({ version }) => version));
      console.log(['--installed', '--available'].map((name) => flagged.has(options[name]) ? '0' : '1').join(' '));
    } else if (result.flagged.length) {
      console.log(result.flagged.map(({ version, status }) => `${version}(${status})`).join(' '));
    }
  }
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (_) { /* Advisory hook. */ }
}

module.exports = {
  CLAUDE_PLUGIN_CATALOG_SCHEMA,
  isObject, isNonEmptyString, failure, recordAppliesToProject,
  resolveApplicableClaudePluginRecords, readClaudePluginSettingsChain, attributeClaudeTextEntries, inspectLocalMarketplaceFreshness,
  evaluateVersionPins, inspectProjectVersionPins, readVerifiedClaudePluginCatalog, extractReceiptSkillNames,
};
