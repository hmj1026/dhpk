'use strict';

// Agent Plugins 1.0.0 package validation, and the portable skill rules that the
// other Host packages share.
//
// This module deliberately does not share the Codex-native manifest or its
// ownership rules.  The portable package has a closed root plugin.json,
// immediate-child skills/, and an optional schema-versioned mcp.json.

const fs = require('node:fs');
const path = require('node:path');
const { SECRET_PATTERNS: SHARED_SECRET_PATTERNS } = require('./secret-patterns');
const { extractMetadata } = require('../ci/_lib/frontmatter');
const {
  serializePortableSkillMetadata,
  validatePortableSkillMetadata,
} = require('./portable-skill-metadata');
const {
  packageFingerprintAlgorithm,
  readProvenanceForValidation,
} = require('./platform-provenance');
const {
  readFileBounded,
  readDirectoryEntries,
  listFilesNamedRecursively,
  lstatOrNull,
  isInside,
  physicalPackageRootError,
  findSymlinks,
} = require('./bounded-filesystem');
const {
  canonicalJson: stableStringify,
  fingerprintPath: fingerprintDir,
} = require('./content-fingerprint');
const { parseFrontmatter } = require('./agent-frontmatter');

const AGENT_PLUGIN_VERSION = '1.0.0';
const AGENT_PLUGIN_SCHEMA = `https://agent-plugins.org/schemas/${AGENT_PLUGIN_VERSION}/plugin.schema.json`;
const MCP_SCHEMA = `https://agent-plugins.org/schemas/${AGENT_PLUGIN_VERSION}/mcp.schema.json`;
const GENERATOR_VERSION = '1.1.0';

const MANIFEST_FIELDS = new Set([
  '$schema', 'name', 'version', 'description', 'author', 'homepage',
  'repository', 'license', 'keywords', 'extensions',
]);
const FRONTMATTER_DEFAULT_ALLOWLIST = [
  'name', 'description', 'license', 'compatibility', 'metadata',
];
const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const PLUGIN_NAME = /^(?=.{1,64}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SUPPORTED_MCP_TRANSPORTS = new Set(['stdio', 'streamable-http', 'sse']);
const SAFE_MCP_PLACEHOLDER = /^(?:\$\{PLUGIN_ROOT\}|\$\{PLUGIN_DATA\})(?:\/[^/\\]+)*$/;
const SAFE_ENV_PLACEHOLDER = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
// The shared base (#1252) plus MCP-specific rules for connection settings:
// authorization schemes and looser key=value assignments.
const MCP_SECRET_PATTERNS = Object.freeze([
  ...SHARED_SECRET_PATTERNS,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+\/-]{8,}/i,
  /\b(?:api[_-]?key|token|secret|password|credential|authorization)\s*[:=]\s*["']?(?!\$\{)[^\s,"'}]{8,}/i,
]);

function safeRelative(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false;
  if (value.includes('\\') || path.posix.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return false;
  const normalized = path.posix.normalize(value);
  return normalized === value && normalized !== '.' && normalized !== '..' && !normalized.startsWith('../');
}

function safeMcpPlaceholder(value) {
  if (!SAFE_MCP_PLACEHOLDER.test(value)) return false;
  const segments = String(value).split('/').slice(1);
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function containsMcpCredential(value) {
  return typeof value === 'string' && MCP_SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function listNestedSkillMarkdownFiles(directory, options = {}) {
  return listFilesNamedRecursively(directory, 'SKILL.md', { ...options, localeSort: true });
}

function yamlScalar(value) {
  return JSON.stringify(String(value));
}

function hasSerializedKnownMetadata(values) {
  if (Object.prototype.hasOwnProperty.call(values, 'dhpk-next')) {
    if (typeof values['dhpk-next'] !== 'string') return false;
    try {
      const decoded = JSON.parse(values['dhpk-next']);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return false;
    } catch (_) { return false; }
  }
  if (Object.prototype.hasOwnProperty.call(values, 'dhpk-modes')) {
    if (typeof values['dhpk-modes'] !== 'string') return false;
    try {
      const decoded = JSON.parse(values['dhpk-modes']);
      if (!Array.isArray(decoded) || decoded.some((mode) => typeof mode !== 'string')) return false;
    } catch (_) { return false; }
  }
  return Object.values(values).every((value) => typeof value === 'string');
}

function normalizePortableFrontmatter(content, options = {}) {
  const parsed = parseFrontmatter(content);
  // A portable package may be normalized repeatedly. Its dhpk-next and
  // dhpk-modes values are JSON text inside YAML strings, so the canonical
  // nested-map validator must not reinterpret that output as source metadata.
  const alreadyPortable = validatePortableSkillMetadata(content).ok
    && hasSerializedKnownMetadata(parsed.metadata);
  const metadata = alreadyPortable && Object.keys(parsed.metadata).length > 0
    ? { values: parsed.metadata, errors: [] }
    : extractMetadata(content);
  const portableMetadata = { ...parsed.metadata, ...metadata.values };
  const errors = [...metadata.errors];
  if (!parsed.present) errors.push('SKILL.md is missing YAML frontmatter');
  if (parsed.duplicates.length > 0) errors.push(`duplicate frontmatter keys: ${parsed.duplicates.join(', ')}`);

  const allowlist = Array.isArray(options.allowlist) && options.allowlist.length > 0
    ? options.allowlist
    : FRONTMATTER_DEFAULT_ALLOWLIST;
  const values = parsed.values;
  const name = String(values.name == null ? '' : values.name);
  const description = String(values.description == null ? '' : values.description);
  if (!SKILL_NAME.test(name) || name.includes('--')) errors.push(`invalid Agent Skills name: '${name || '(missing)'}'`);
  if (description.length < 1 || description.length > 1024) errors.push('description must be a non-empty string of at most 1024 characters');

  const output = { name, description };
  for (const field of allowlist) {
    if (field === 'name' || field === 'description' || field === 'metadata') continue;
    if (Object.prototype.hasOwnProperty.call(values, field)) output[field] = String(values[field]);
  }
  if (allowlist.includes('metadata') && Object.keys(portableMetadata).length > 0) {
    output.metadata = Object.fromEntries(Object.keys(portableMetadata).sort().map((key) => [key, portableMetadata[key]]));
  }
  // Values which are not part of the explicit portable allowlist are policy
  // owned by Claude/Codex/Cursor and intentionally omitted from the output.
  const lines = ['---'];
  for (const field of ['name', 'description', 'license', 'compatibility']) {
    if (Object.prototype.hasOwnProperty.call(output, field)) {
      const rendered = field === 'name' ? output[field] : yamlScalar(output[field]);
      lines.push(`${field}: ${rendered}`);
    }
  }
  if (output.metadata && Object.keys(output.metadata).length > 0) {
    lines.push('metadata:');
    for (const [key, value] of Object.entries(output.metadata)) {
      if (Array.isArray(value)) {
        lines.push(`  ${key}: [${value.map(yamlScalar).join(', ')}]`);
      } else if (value && typeof value === 'object') {
        lines.push(`  ${key}:`);
        for (const [state, target] of Object.entries(value)) lines.push(`    ${state}: ${yamlScalar(target)}`);
      } else {
        lines.push(`  ${key}: ${yamlScalar(value)}`);
      }
    }
  }
  lines.push('---');
  const header = `${lines.join('\n')}\n`;
  const portable = serializePortableSkillMetadata(`${header}${parsed.body}`);
  errors.push(...portable.errors);
  return {
    ok: errors.length === 0,
    errors,
    name,
    description,
    unknown: parsed.unknown,
    output: portable.output,
    frontmatter: output,
  };
}

function validatePortableManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, errors: ['plugin.json must contain a top-level object'] };
  for (const key of Object.keys(manifest)) if (!MANIFEST_FIELDS.has(key)) errors.push(`unknown portable plugin.json field '${key}'`);
  if (manifest.$schema !== AGENT_PLUGIN_SCHEMA) errors.push(`plugin.json $schema must be '${AGENT_PLUGIN_SCHEMA}'`);
  if (typeof manifest.name !== 'string' || !PLUGIN_NAME.test(manifest.name) || manifest.name.includes('--') || manifest.name.includes('..')) errors.push(`plugin.json name must be a lowercase Agent Plugins name: '${manifest.name || '(missing)'}'`);
  for (const field of ['version', 'description', 'homepage', 'repository', 'license']) {
    if (manifest[field] !== undefined && typeof manifest[field] !== 'string') errors.push(`plugin.json ${field} must be a string`);
  }
  if (manifest.author !== undefined) {
    if (!manifest.author || typeof manifest.author !== 'object' || Array.isArray(manifest.author)) errors.push('plugin.json author must be an object');
    else {
      for (const key of Object.keys(manifest.author)) {
        if (!['name', 'email', 'url'].includes(key)) errors.push(`plugin.json author has unknown field '${key}'`);
        else if (typeof manifest.author[key] !== 'string') errors.push(`plugin.json author.${key} must be a string`);
      }
    }
  }
  if (manifest.keywords !== undefined && (!Array.isArray(manifest.keywords) || manifest.keywords.some((value) => typeof value !== 'string'))) errors.push('plugin.json keywords must be a string array');
  if (manifest.extensions !== undefined) {
    if (!manifest.extensions || typeof manifest.extensions !== 'object' || Array.isArray(manifest.extensions)) errors.push('plugin.json extensions must be an object');
    else for (const [namespace, value] of Object.entries(manifest.extensions)) {
      if (!/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*\.[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(namespace)) errors.push(`plugin.json extension namespace must be reverse-domain: '${namespace}'`);
      if (!value || typeof value !== 'object' || Array.isArray(value)) errors.push(`plugin.json extension '${namespace}' must contain an object`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function pathValueInsidePackage(value, packageRoot, label, allowData = true) {
  if (typeof value !== 'string' || value.length === 0) return { ok: false, error: `${label} must be a non-empty string` };
  if (value.startsWith('./')) {
    if (!safeRelative(value.slice(2)) || value === './' || value.includes('/../')) return { ok: false, error: `${label} must be a contained './' path: '${value}'` };
    const resolved = path.resolve(packageRoot, value);
    if (!isInside(packageRoot, resolved)) return { ok: false, error: `${label} escapes package root: '${value}'` };
    return { ok: true, resolved };
  }
  if (allowData && safeMcpPlaceholder(value)) return { ok: true };
  return { ok: false, error: `${label} must be a './' package path or PLUGIN_ROOT/PLUGIN_DATA placeholder: '${value}'` };
}

function validateMcpPackagePath(value, packageRoot, label, kind) {
  const checked = pathValueInsidePackage(value, packageRoot, label);
  if (!checked.ok) return checked;
  if (!checked.resolved) return checked;
  const stat = lstatOrNull(checked.resolved);
  if (!stat) return { ok: false, error: `${label} does not exist: '${value}'` };
  if (stat.isSymbolicLink()) return { ok: false, error: `${label} must not be a symlink: '${value}'` };
  let real;
  try { real = fs.realpathSync(checked.resolved); } catch (error) { return { ok: false, error: `${label} cannot resolve: '${value}' (${error.message})` }; }
  if (!isInside(packageRoot, real)) return { ok: false, error: `${label} realpath escapes package root: '${value}'` };
  if (kind === 'file' && !stat.isFile()) return { ok: false, error: `${label} must be a regular file: '${value}'` };
  if (kind === 'directory' && !stat.isDirectory()) return { ok: false, error: `${label} must be a directory: '${value}'` };
  return { ok: true, resolved: checked.resolved };
}

function isRemoteUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash;
  } catch (_) {
    return false;
  }
}

function validateMcpServer(name, server, packageRoot) {
  const errors = [];
  if (!server || typeof server !== 'object' || Array.isArray(server)) return [`MCP server '${name}' must be an object`];
  if (!SUPPORTED_MCP_TRANSPORTS.has(server.type)) errors.push(`MCP server '${name}' has unsupported transport '${server.type || '(missing)'}'`);
  const allowed = server.type === 'stdio'
    ? new Set(['type', 'command', 'args', 'env', 'cwd'])
    : new Set(['type', 'url', 'headers']);
  for (const key of Object.keys(server)) if (!allowed.has(key)) errors.push(`MCP server '${name}' has unknown field '${key}'`);
  if (server.type === 'stdio') {
    if (typeof server.command !== 'string' || server.command.trim() === '' || /\s/.test(server.command.trim())) errors.push(`MCP server '${name}' command must be one executable token`);
    else if (server.command.startsWith('./') || server.command.startsWith('${')) {
      const checked = validateMcpPackagePath(server.command, packageRoot, `MCP server '${name}' command`, 'file');
      if (!checked.ok) errors.push(checked.error);
    } else if (!/^[A-Za-z0-9._:+@%=-]+$/.test(server.command) || path.isAbsolute(server.command) || server.command.startsWith('../') || server.command.includes('\\')) errors.push(`MCP server '${name}' command is not a safe executable token: '${server.command}'`);
    if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== 'string'))) errors.push(`MCP server '${name}' args must be a string array`);
    if (Array.isArray(server.args)) server.args.forEach((arg, index) => {
      if (containsMcpCredential(arg)) errors.push(`MCP server '${name}' args[${index}] contains a literal credential-like value`);
    });
    if (server.env !== undefined) {
      if (!server.env || typeof server.env !== 'object' || Array.isArray(server.env)) errors.push(`MCP server '${name}' env must be an object`);
      else for (const [key, value] of Object.entries(server.env)) {
        if (key === 'PLUGIN_ROOT' || key === 'PLUGIN_DATA') errors.push(`MCP server '${name}' may not override reserved environment variable '${key}'`);
        if (typeof value !== 'string') errors.push(`MCP server '${name}' env.${key} must be a string`);
        else {
          if (containsMcpCredential(value)) errors.push(`MCP server '${name}' env.${key} contains a literal credential-like value`);
          if (/(?:api[_-]?key|token|secret|password|credential|authorization)/i.test(key) && !SAFE_ENV_PLACEHOLDER.test(value)) {
            errors.push(`MCP server '${name}' env.${key} must use a variable placeholder`);
          }
        }
      }
    }
    if (server.cwd !== undefined) {
      const checked = validateMcpPackagePath(server.cwd, packageRoot, `MCP server '${name}' cwd`, 'directory');
      if (!checked.ok) errors.push(checked.error);
    }
  } else {
    if (typeof server.url !== 'string' || !isRemoteUrl(server.url)) errors.push(`MCP server '${name}' url must be an absolute HTTP(S) URL without credentials or fragments`);
    if (server.headers !== undefined) {
      if (!server.headers || typeof server.headers !== 'object' || Array.isArray(server.headers)) errors.push(`MCP server '${name}' headers must be an object`);
      else for (const [key, value] of Object.entries(server.headers)) {
        if (typeof value !== 'string') errors.push(`MCP server '${name}' header '${key}' must be a string`);
        if (/authorization|token|secret|password|api[-_]?key/i.test(key) || /^(?:bearer|basic)\s+/i.test(String(value))) errors.push(`MCP server '${name}' header '${key}' must not contain credentials`);
      }
    }
  }
  return errors;
}

function validateMcpConfig(config, packageRoot) {
  const errors = [];
  const valid = [];
  const invalid = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { ok: false, errors: ['mcp.json must contain a top-level object'], valid, invalid };
  if (config.$schema !== MCP_SCHEMA) errors.push(`mcp.json $schema must be '${MCP_SCHEMA}'`);
  for (const key of Object.keys(config)) if (!['$schema', 'mcpServers'].includes(key)) errors.push(`unknown mcp.json field '${key}'`);
  if (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
    errors.push('mcp.json mcpServers must be an object');
    return { ok: false, errors, valid, invalid };
  }
  for (const name of Object.keys(config.mcpServers).sort()) {
    const serverErrors = validateMcpServer(name, config.mcpServers[name], packageRoot);
    if (serverErrors.length > 0) {
      invalid.push({ name, errors: serverErrors });
      errors.push(...serverErrors);
    } else valid.push({ name, config: config.mcpServers[name] });
  }
  return { ok: errors.length === 0, errors, valid, invalid };
}

function matrixEntries(inventory, surface) {
  const matrix = inventory && inventory.platform_matrix;
  const entries = Array.isArray(matrix) ? matrix : matrix && Array.isArray(matrix.entries) ? matrix.entries : [];
  return entries.filter((entry) => entry && entry.surface === surface);
}

function projectionIds(inventory, surface) {
  const projections = inventory && inventory.projections;
  if (!projections) return [];
  const value = Array.isArray(projections) ? projections.filter((item) => !item || typeof item === 'string' || !item.surface || item.surface === surface) : projections[surface];
  if (Array.isArray(value)) return value.map((item) => typeof item === 'string' ? item : item && (item.source_id || item.id || item.skill_id)).filter(Boolean);
  if (value && typeof value === 'object') return Object.values(value).flatMap((item) => Array.isArray(item) ? item : [item]).map((item) => typeof item === 'string' ? item : item && (item.source_id || item.id || item.skill_id)).filter(Boolean);
  return [];
}

function idsFromMatrixRow(row) {
  const values = [];
  for (const field of ['source_id', 'skill_id', 'sourceId', 'skillId']) if (typeof row[field] === 'string') values.push(row[field]);
  for (const field of ['source_ids', 'skill_ids', 'selected_ids', 'selectedIds']) if (Array.isArray(row[field])) values.push(...row[field].filter((value) => typeof value === 'string'));
  return values;
}

function selectPortableSkills(inventory, surface = 'agent-plugin', selectedStableIds = null) {
  const entries = Array.isArray(inventory && inventory.skills) ? inventory.skills : [];
  const byId = new Map(entries.map((entry) => [entry && entry.id, entry]));
  const byName = new Map(entries.map((entry) => [entry && entry.name, entry]));
  if (Array.isArray(selectedStableIds)) {
    const selected = selectedStableIds.map((id) => byId.get(id) || byName.get(id)).filter(Boolean);
    const membership = inventory && inventory.surface_membership && inventory.surface_membership[surface];
    const allowed = Array.isArray(membership) ? new Set(membership) : null;
    return selected
      .filter((entry) => entry.lifecycle !== 'deprecated')
      .filter((entry) => !allowed || allowed.has(entry.id))
      .filter((entry, index, all) => all.findIndex((candidate) => candidate.id === entry.id) === index)
      .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
  }
  const membership = inventory && inventory.surface_membership && inventory.surface_membership[surface];
  const direct = entries.filter((entry) => {
    if (!entry || entry.lifecycle === 'deprecated') return false;
    if (Array.isArray(entry.surfaces) && entry.surfaces.includes(surface)) return true;
    if (Array.isArray(entry.surface_membership)) return entry.surface_membership.includes(surface);
    return Boolean(entry.surface_membership && Array.isArray(entry.surface_membership[surface]));
  });
  let selected = Array.isArray(membership) ? membership.map((id) => byId.get(id) || byName.get(id)).filter(Boolean) : direct;
  const projection = projectionIds(inventory, surface);
  if (projection.length > 0) selected = projection.map((id) => byId.get(id) || byName.get(id)).filter(Boolean);
  const rows = matrixEntries(inventory, surface);
  const matrixIds = rows.flatMap(idsFromMatrixRow);
  if (matrixIds.length > 0) selected = matrixIds.map((id) => byId.get(id) || byName.get(id)).filter(Boolean);
  if (rows.length > 0 && matrixIds.length === 0) {
    const paths = rows.flatMap((row) => Array.isArray(row.source_paths) ? row.source_paths : []);
    if (paths.length > 0) {
      selected = selected.filter((entry) => paths.some((source) => source === 'skills/' || source === entry.path || (source.endsWith('/') && entry.path && entry.path.startsWith(source))));
    }
  }
  const seen = new Set();
  return selected.filter((entry) => {
    const id = entry && entry.id;
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return entry.lifecycle !== 'deprecated';
  }).sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
}


function validateAgentPluginPackage(input, maybeOptions = {}) {
  const packageRoot = typeof input === 'string' ? path.resolve(input) : path.resolve(input.packageRoot);
  const options = typeof input === 'string' ? maybeOptions : input;
  const errors = [];
  const warnings = [];
  const skills = { valid: [], invalid: [] };
  const mcp = { valid: [], invalid: [] };
  const packageRootError = physicalPackageRootError(packageRoot, 'Agent Plugin package root');
  if (packageRootError) return { ok: false, errors: [packageRootError], warnings, skills, mcp };
  const rootStat = lstatOrNull(packageRoot);
  if (!rootStat || !rootStat.isDirectory()) return { ok: false, errors: [`package root is not a directory: ${packageRoot}`], warnings, skills, mcp };
  if (rootStat.isSymbolicLink()) errors.push('package root must not be a symlink');
  const links = findSymlinks(packageRoot);
  if (links.length > 0) errors.push(`package contains symlinks: ${links.map((link) => path.relative(packageRoot, link)).join(', ')}`);
  const manifestPath = path.join(packageRoot, 'plugin.json');
  const manifestStat = lstatOrNull(manifestPath);
  if (!manifestStat || !manifestStat.isFile()) errors.push('package root must contain a regular plugin.json');
  let manifest = null;
  if (manifestStat && manifestStat.isFile()) {
    try { manifest = JSON.parse(readFileBounded(manifestPath).toString('utf8')); } catch (error) { errors.push(`plugin.json is not valid JSON: ${error.message}`); }
  }
  if (manifest) errors.push(...validatePortableManifest(manifest).errors);
  const recipe = packageFingerprintAlgorithm(packageRoot);
  if (recipe.error) errors.push(`provenance.json: ${recipe.error}`);

  const skillsRoot = path.join(packageRoot, 'skills');
  const skillsStat = lstatOrNull(skillsRoot);
  if (skillsStat && !skillsStat.isDirectory()) errors.push('skills must be a directory when present');
  if (skillsStat && skillsStat.isDirectory()) {
    for (const entry of readDirectoryEntries(skillsRoot, { sort: true, localeSort: true })) {
      if (!entry.isDirectory()) {
        errors.push(`skills contains a non-directory immediate child '${entry.name}'`);
        continue;
      }
      const directory = path.join(skillsRoot, entry.name);
      const skillFile = path.join(directory, 'SKILL.md');
      const stat = lstatOrNull(skillFile);
      if (!stat || !stat.isFile()) {
        const invalid = { name: entry.name, errors: ['SKILL.md is missing or not a regular file'] };
        skills.invalid.push(invalid);
        errors.push(`skill '${entry.name}' is invalid: ${invalid.errors.join('; ')}`);
        continue;
      }
      const normalized = normalizePortableFrontmatter(readFileBounded(skillFile).toString('utf8'), { allowlist: options.allowlist });
      const skillErrors = [...normalized.errors];
      const rawMetadata = validatePortableSkillMetadata(readFileBounded(skillFile).toString('utf8'));
      skillErrors.push(...rawMetadata.errors);
      if (normalized.name !== entry.name) skillErrors.push(`frontmatter name '${normalized.name || '(missing)'}' does not match directory '${entry.name}'`);
      if (skillErrors.length > 0) {
        skills.invalid.push({ name: entry.name, errors: skillErrors });
        errors.push(`skill '${entry.name}' is invalid: ${skillErrors.join('; ')}`);
      }
      else {
        try {
          skills.valid.push({ name: entry.name, fingerprint: recipe.algorithm ? fingerprintDir(directory, { algorithm: recipe.algorithm }) : null });
        } catch (error) {
          const diagnostic = `skill '${entry.name}' fingerprint failed: ${error.message}`;
          skills.invalid.push({ name: entry.name, errors: [diagnostic] });
          errors.push(diagnostic);
        }
      }
      for (const nestedSkillFile of listNestedSkillMarkdownFiles(directory).filter((file) => file !== skillFile)) {
        const nestedContent = readFileBounded(nestedSkillFile).toString('utf8');
        const nestedMetadata = validatePortableSkillMetadata(nestedContent);
        if (!nestedMetadata.ok) {
          const relative = path.relative(packageRoot, nestedSkillFile).split(path.sep).join('/');
          const invalid = { name: entry.name, errors: nestedMetadata.errors };
          skills.invalid.push(invalid);
          errors.push(`${relative} is invalid: ${nestedMetadata.errors.join('; ')}`);
        }
      }
    }
  }

  const mcpPath = path.join(packageRoot, 'mcp.json');
  if (fs.existsSync(mcpPath)) {
    try {
      const config = JSON.parse(readFileBounded(mcpPath).toString('utf8'));
      const checked = validateMcpConfig(config, packageRoot);
      mcp.valid.push(...checked.valid);
      mcp.invalid.push(...checked.invalid);
      errors.push(...checked.errors);
    } catch (error) { errors.push(`mcp.json is not valid JSON: ${error.message}`); }
  }

  const fingerprintsPath = path.join(packageRoot, 'fingerprints.json');
  if (fs.existsSync(fingerprintsPath)) {
    try {
      const recorded = JSON.parse(readFileBounded(fingerprintsPath).toString('utf8'));
      if (recipe.algorithm) for (const skill of skills.valid) if (recorded.skills && recorded.skills[skill.name] && recorded.skills[skill.name] !== skill.fingerprint) errors.push(`fingerprint drifted for skill '${skill.name}'`);
    } catch (error) { errors.push(`fingerprints.json is not valid JSON: ${error.message}`); }
  }
  const provenanceRead = readProvenanceForValidation(packageRoot);
  if (provenanceRead) {
    try {
      if (provenanceRead.error !== undefined) throw new Error(provenanceRead.error);
      const provenance = provenanceRead.provenance;
      if (provenance.surface !== undefined && provenance.surface !== 'agent-plugin') errors.push(`provenance surface must be agent-plugin, got '${provenance.surface}'`);
      if (provenance.schemaVersion !== undefined && provenance.schemaVersion !== AGENT_PLUGIN_VERSION) errors.push(`provenance schemaVersion must be ${AGENT_PLUGIN_VERSION}`);
      const actualNames = skills.valid.map((skill) => skill.name).sort();
      if (Array.isArray(provenance.selectedSkillNames) && JSON.stringify(provenance.selectedSkillNames) !== JSON.stringify(actualNames)) errors.push('provenance selectedSkillNames does not match generated skills');
    } catch (error) { errors.push(`provenance.json is not valid JSON: ${error.message}`); }
  }
  return { ok: errors.length === 0, errors, warnings, manifest, skills, mcp };
}

module.exports = {
  MCP_SECRET_PATTERNS,
  AGENT_PLUGIN_SCHEMA,
  MCP_SCHEMA,
  GENERATOR_VERSION,
  parseFrontmatter,
  normalizePortableFrontmatter,
  validatePortableManifest,
  validateMcpConfig,
  selectPortableSkills,
  matrixEntries,
  validateAgentPluginPackage,
  fingerprintDir,
  stableStringify,
};
