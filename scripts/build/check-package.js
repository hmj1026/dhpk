'use strict';

// Structural check for the single multi-Host core package (dist/plugin/).
// Accepts either an in-memory Map<relPath, {content, mode, symlink?}> or a
// directory path, and returns every violation so one run lists them all.

const fs = require('node:fs');
const path = require('node:path');
const { isNestedSkillMarkdown } = require('../lib/claude-directory-reduction');

// Entries at the package root that at least one Host loads or rejects by default.
const FORBIDDEN_ROOT_ENTRIES = Object.freeze([
  'plugin.json',
  'hooks',
  'hooks.json',
  'commands',
  'bin',
  '.mcp.json',
  'mcp.json',
  'mcp_config.json',
]);

const MANIFESTS = Object.freeze([
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.antigravity-plugin/plugin.json',
]);

// Manifest fields whose string values are package-relative component paths.
const COMPONENT_FIELDS = Object.freeze([
  'icon', 'skills', 'agents', 'hooks', 'commands', 'rules', 'mcpServers', 'lspServers', 'outputStyles',
]);
const INTERFACE_PATH_FIELDS = Object.freeze(['composerIcon', 'logo']);

function readDirectory(directory) {
  const entries = [];
  const walk = (current, relative) => {
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      const childRelative = relative ? `${relative}/${dirent.name}` : dirent.name;
      const child = path.join(current, dirent.name);
      if (dirent.isSymbolicLink()) entries.push({ path: childRelative, symlink: true });
      else if (dirent.isDirectory()) walk(child, childRelative);
      else entries.push({ path: childRelative, symlink: false, read: () => fs.readFileSync(child) });
    }
  };
  walk(directory, '');
  return entries;
}

function readMap(files) {
  return [...files.entries()].map(([relative, file]) => ({
    path: relative,
    symlink: Boolean(file && file.symlink),
    read: () => file.content,
  }));
}

function listEntries(input) {
  if (input instanceof Map) return readMap(input);
  if (typeof input === 'string') return readDirectory(input);
  throw new TypeError('checkPackage requires a Map of files or a directory path');
}

function violation(entry, rule, message) {
  return { entry, rule, message };
}

function checkForbiddenRoot(entries) {
  const found = new Set();
  const violations = [];
  for (const { path: relative } of entries) {
    const root = relative.split('/')[0];
    if (!FORBIDDEN_ROOT_ENTRIES.includes(root) || found.has(root)) continue;
    found.add(root);
    violations.push(violation(root, 'forbidden-root-entry', `package root must not contain ${root}`));
  }
  return violations;
}

function checkSymlinks(entries) {
  return entries.filter((entry) => entry.symlink)
    .map((entry) => violation(entry.path, 'symlink', `package must not contain a symlink: ${entry.path}`));
}

function checkSkillsTree(entries) {
  const violations = [];
  const directories = new Map();
  for (const { path: relative } of entries) {
    const parts = relative.split('/');
    if (parts[0] !== 'skills') continue;
    if (parts.length === 2) {
      violations.push(violation(relative, 'skills-loose-file', `skills/ must hold only skill directories, found file ${relative}`));
    } else if (parts.length > 2) {
      const skill = `skills/${parts[1]}`;
      directories.set(skill, directories.get(skill) || relative === `${skill}/SKILL.md`);
    }
  }
  for (const [skill, hasManifest] of directories) {
    if (!hasManifest) violations.push(violation(skill, 'skill-without-skill-md', `${skill} has no SKILL.md`));
  }
  return violations;
}

// Codex scans skills/ recursively; a nested SKILL.md would surface as a
// standalone skill, so Specialist Reference entries must be REFERENCE.md.
function checkNestedSkillEntries(entries) {
  return entries.filter((entry) => isNestedSkillMarkdown(entry.path))
    .map((entry) => violation(
      entry.path,
      'no-nested-skill-md',
      'nested Specialist Reference files under skills/*/references/** must be renamed to REFERENCE.md',
    ));
}

function componentPaths(manifest) {
  const values = [];
  const collect = (field, value) => {
    if (typeof value === 'string') values.push({ field, value });
    else if (Array.isArray(value)) value.forEach((item) => collect(field, item));
  };
  for (const field of COMPONENT_FIELDS) collect(field, manifest[field]);
  const iface = manifest.interface;
  if (iface && typeof iface === 'object') {
    for (const field of INTERFACE_PATH_FIELDS) collect(`interface.${field}`, iface[field]);
  }
  return values;
}

// Every file path and every directory above one, so a component path resolves
// to a file or a directory that holds at least one file.
function packageLocations(entries) {
  const locations = new Set();
  for (const { path: relative } of entries) {
    const parts = relative.split('/');
    for (let length = 1; length <= parts.length; length += 1) locations.add(parts.slice(0, length).join('/'));
  }
  return locations;
}

function checkManifestFiles(entries) {
  const present = new Set(entries.map((entry) => entry.path));
  return MANIFESTS.filter((manifest) => !present.has(manifest))
    .map((manifest) => violation(manifest, 'manifest-missing', `package must carry the Host manifest ${manifest}`));
}

function checkManifest(entry, locations) {
  let manifest;
  try {
    manifest = JSON.parse(entry.read().toString('utf8'));
  } catch (error) {
    return [violation(entry.path, 'manifest-json', `${entry.path} is not valid JSON: ${error.message}`)];
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [violation(entry.path, 'manifest-json', `${entry.path} must be a JSON object`)];
  }
  const violations = [];
  for (const { field, value } of componentPaths(manifest)) {
    if (!value.startsWith('./')) {
      violations.push(violation(entry.path, 'manifest-path-prefix', `${entry.path} ${field} path must start with ./: ${value}`));
    }
    if (value.split('/').includes('..')) {
      violations.push(violation(entry.path, 'manifest-path-escape', `${entry.path} ${field} path must not contain ..: ${value}`));
      continue;
    }
    const target = path.posix.normalize(value).replace(/^\.\//, '').replace(/\/+$/, '');
    if (target !== '.' && !locations.has(target)) {
      violations.push(violation(entry.path, 'manifest-path-missing', `${entry.path} ${field} path does not exist in the package: ${value}`));
    }
  }
  return violations;
}

function checkManifests(entries) {
  const locations = packageLocations(entries);
  return entries.filter((entry) => MANIFESTS.includes(entry.path) && !entry.symlink)
    .flatMap((entry) => checkManifest(entry, locations));
}

function checkPackage(input) {
  const entries = listEntries(input);
  const violations = [
    ...checkForbiddenRoot(entries),
    ...checkSymlinks(entries),
    ...checkSkillsTree(entries),
    ...checkNestedSkillEntries(entries),
    ...checkManifestFiles(entries),
    ...checkManifests(entries),
  ];
  return { ok: violations.length === 0, violations };
}

module.exports = { FORBIDDEN_ROOT_ENTRIES, checkPackage };
