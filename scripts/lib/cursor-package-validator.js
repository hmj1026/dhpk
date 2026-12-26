'use strict';

// Structural validation of a physical Cursor package, with the path and
// frontmatter rules that the builder (cursor-plugin-package.js) shares.  A
// structurally valid package is not evidence that a Cursor client loaded it.

const fs = require('node:fs');
const path = require('node:path');
const { SECRET_PATTERNS: SHARED_SECRET_PATTERNS } = require('./secret-patterns');
const {
  packageInventoryDigest,
  packageFingerprintAlgorithm,
  readProvenanceForValidation,
} = require('./platform-provenance');
const { fingerprintPath } = require('./content-fingerprint');
const { validatePortableSkillMetadata } = require('./portable-skill-metadata');
const { runtimeSupportSkillIds } = require('./internal-runtime-skills');
const { cursorNativeAgentClosureErrors } = require('./native-agent-support');
const {
  createTraversalBudget,
  readFileBounded,
  readDirectoryEntries,
  listFilesNamedRecursively,
  lstatOrNull,
  isInside,
  physicalPackageRootError,
  findSymlinks,
} = require('./bounded-filesystem');
const { retainsClaudePluginRoot } = require('./cursor-harness-adapt');

const CURSOR_MANIFEST_FIELDS = new Set([
  '$schema',
  'name',
  'description',
  'version',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'logo',
  'rules',
  'agents',
  'skills',
  'commands',
  'hooks',
  'variables',
]);
const CURSOR_HOOK_EVENTS = new Set([
  'sessionStart',
  'sessionEnd',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'subagentStart',
  'subagentStop',
  'beforeShellExecution',
  'afterShellExecution',
  'beforeMCPExecution',
  'afterMCPExecution',
  'beforeReadFile',
  'afterFileEdit',
  'beforeSubmitPrompt',
  'preCompact',
  'stop',
  'afterAgentResponse',
  'afterAgentThought',
  'beforeTabFileRead',
  'afterTabFileEdit',
  'workspaceOpen',
]);
const COMPONENT_EXTENSIONS = Object.freeze({
  rules: new Set(['.md', '.mdc', '.markdown']),
  agents: new Set(['.md', '.mdc', '.markdown']),
  commands: new Set(['.md', '.mdc', '.markdown', '.txt']),
});
// The shared base (#1252) plus Cursor-specific rules for MCP settings and
// quoted configuration values.
const SECRET_PATTERNS = Object.freeze([
  ...SHARED_SECRET_PATTERNS,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/i,
  /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][^"'\n$]{8,}["']/i,
  /["'](?:api[_-]?key|secret|password|token|authorization)["']\s*:\s*["'](?!\$\{)[^"'\n]{8,}["']/i,
]);
const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_COMMAND_PATH = /^(?:\.?\/?[A-Za-z0-9._-]+)(?:\/[A-Za-z0-9._-]+)*$/;
const URL_CREDENTIAL_PATTERN = /\bhttps?:\/\/[^\s/@]+:[^\s/@]+@/i;
const CONNECTION_SECRET_PATTERN = /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis):\/\/[^\s/@]+:[^\s/@]+@/i;

function stripLeadingDotSlash(value) {
  return String(value).replace(/^\.\//, '');
}

function isSafeRelativePath(value, { allowDot = false } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || value.includes('\\')) return false;
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  if (allowDot && (value === '.' || value === './')) return true;
  const normalizedInput = stripLeadingDotSlash(value);
  if (!normalizedInput || normalizedInput === '.' || normalizedInput.startsWith('../') || normalizedInput.includes('/../') || normalizedInput.endsWith('/..')) return false;
  const normalized = path.posix.normalize(normalizedInput);
  return normalized === normalizedInput && normalized !== '..' && !normalized.startsWith('../');
}

function resolveContained(root, relative, { allowDot = false } = {}) {
  if (!isSafeRelativePath(relative, { allowDot })) return null;
  const resolved = path.resolve(root, stripLeadingDotSlash(relative));
  return isInside(root, resolved) ? resolved : null;
}

function parseScalar(value) {
  const trimmed = String(value == null ? '' : value).trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) && trimmed.length >= 2) return trimmed.slice(1, -1).replace(/''/g, "'");
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) && trimmed.length >= 2) {
    try { return JSON.parse(trimmed); } catch (_) { return trimmed.slice(1, -1); }
  }
  return trimmed;
}

function parseFrontmatter(content) {
  const clean = String(content).replace(/^\uFEFF/, '');
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { present: false, fields: {}, body: clean };
  const lines = match[1].split(/\r?\n/);
  const fields = Object.create(null);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s/.test(line)) continue;
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    const raw = keyMatch[2].trim();
    if (/^[|>]/.test(raw)) {
      const block = [];
      let next = index + 1;
      while (next < lines.length && (/^\s+/.test(lines[next]) || lines[next].trim() === '')) {
        block.push(lines[next].replace(/^\s{2}/, ''));
        next += 1;
      }
      fields[key] = block.join(raw.startsWith('>') ? ' ' : '\n').trim();
      index = next - 1;
    } else {
      fields[key] = parseScalar(raw);
    }
  }
  return { present: true, fields, body: clean.slice(match[0].length) };
}

function listComponentFiles(directory, extensions) {
  if (!fs.existsSync(directory)) return [];
  return readDirectoryEntries(directory)
    .filter((entry) => entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase()) && !/^(?:INDEX|README)\./i.test(entry.name))
    .map((entry) => path.join(directory, entry.name))
    .sort();
}

function collectPackageFiles(directory) {
  const files = [];
  const budget = createTraversalBudget();
  const walk = (current, depth) => {
    const stat = lstatOrNull(current);
    if (!stat || stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const realDirectory = budget.enterDirectory(current, depth);
      try {
        for (const entry of readDirectoryEntries(current, { budget, sort: true, localeSort: true })) {
          const child = path.join(current, entry.name);
          walk(child, depth + 1);
        }
      } finally {
        budget.leaveDirectory(realDirectory);
      }
    } else {
      if (stat.isFile()) budget.accountFile(current, stat);
      files.push(current);
    }
  };
  walk(directory, 0);
  return files;
}

function scanSecrets(packageRoot) {
  const findings = [];
  for (const file of collectPackageFiles(packageRoot)) {
    const relative = path.relative(packageRoot, file).split(path.sep).join('/');
    const extension = path.extname(relative).toLowerCase();
    let executable = false;
    try { executable = Boolean(fs.statSync(file).mode & 0o111); } catch (_) { /* file disappeared */ }
    const configuration = ['.json', '.yaml', '.yml', '.toml', '.ini', '.env', '.conf'].includes(extension);
    const executableArtifact = executable || ['.sh', '.bash', '.cmd', '.bat', '.ps1', '.js', '.mjs', '.cjs', '.ts'].includes(extension);
    if (!configuration && !executableArtifact) continue;
    const text = readFileBounded(file).toString('utf8');
    for (const pattern of [...SECRET_PATTERNS, URL_CREDENTIAL_PATTERN, CONNECTION_SECRET_PATTERN]) {
      if (pattern.test(text)) {
        findings.push(`${relative} contains a literal credential-like value`);
        break;
      }
    }
  }
  return findings;
}

function validateManifestPathField({ packageRoot, field, value, errors }) {
  const values = Array.isArray(value) ? value : [value];
  if (!values.length || values.some((candidate) => typeof candidate !== 'string')) {
    errors.push(`manifest ${field} must be a relative path or array of relative paths`);
    return [];
  }
  const resolved = [];
  for (const candidate of values) {
    if (!isSafeRelativePath(candidate)) {
      errors.push(`manifest ${field} path must be package-relative and contained: '${candidate}'`);
      continue;
    }
    const target = resolveContained(packageRoot, candidate);
    if (!target) {
      errors.push(`manifest ${field} path escapes package root: '${candidate}'`);
      continue;
    }
    if (!fs.existsSync(target)) errors.push(`manifest ${field} path does not exist: '${candidate}'`);
    resolved.push(target);
  }
  return resolved;
}

function validateVariables(variables, errors) {
  if (!variables || typeof variables !== 'object' || Array.isArray(variables) || variables.type !== 'object' || !variables.properties || typeof variables.properties !== 'object' || Array.isArray(variables.properties)) {
    errors.push('manifest variables must be an object JSON Schema with type=object and properties');
    return;
  }
  const required = variables.required || [];
  if (!Array.isArray(required) || required.some((name) => typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(variables.properties, name))) {
    errors.push('manifest variables.required must name declared properties');
  }
  for (const [name, schema] of Object.entries(variables.properties)) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema) || schema.type !== 'string') errors.push(`manifest variables property '${name}' must declare a type`);
    if (schema && Object.prototype.hasOwnProperty.call(schema, 'default') && /(api[_-]?key|token|secret|password|credential|authorization)/i.test(name) && String(schema.default).trim() !== '') {
      errors.push(`manifest variables property '${name}' must not declare a secret default`);
    }
    if (schema && Object.prototype.hasOwnProperty.call(schema, 'default') && [...SECRET_PATTERNS, URL_CREDENTIAL_PATTERN, CONNECTION_SECRET_PATTERN].some((pattern) => pattern.test(JSON.stringify(schema.default)))) {
      errors.push(`manifest variables property '${name}' contains a literal credential-like default`);
    }
    if (schema && Object.prototype.hasOwnProperty.call(schema, 'default') && URL_CREDENTIAL_PATTERN.test(String(schema.default))) {
      errors.push(`manifest variables property '${name}' must not contain URL credentials`);
    }
  }
  const scan = (value, location) => {
    if (typeof value === 'string') {
      if ([...SECRET_PATTERNS, URL_CREDENTIAL_PATTERN, CONNECTION_SECRET_PATTERN].some((pattern) => pattern.test(value))) {
        errors.push(`manifest variables value '${location}' contains a literal credential-like value`);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => scan(item, `${location}[${index}]`));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) scan(child, `${location}.${key}`);
    }
  };
  scan(variables, 'variables');
}

function validateSkills(packageRoot, skillRoots, errors, skippedSkills) {
  for (const root of skillRoots) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
    for (const entry of readDirectoryEntries(root, { sort: true, localeSort: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const skillPath = path.join(root, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillPath)) {
        const relative = path.relative(packageRoot, path.join(root, entry.name)).split(path.sep).join('/');
        skippedSkills.push({ path: relative, reason: 'missing SKILL.md' });
        errors.push(`${relative} is invalid: missing SKILL.md`);
        continue;
      }
      const content = readFileBounded(skillPath).toString('utf8');
      const parsed = parseFrontmatter(content);
      const portableMetadata = validatePortableSkillMetadata(content);
      if (!portableMetadata.ok) {
        errors.push(...portableMetadata.errors.map((error) => `${path.relative(packageRoot, skillPath).split(path.sep).join('/')} is invalid: ${error}`));
      }
      if (!parsed.present || !parsed.fields.name || !parsed.fields.description || parsed.fields.name !== entry.name || !NAME_PATTERN.test(parsed.fields.name)) {
        const relative = path.relative(packageRoot, skillPath).split(path.sep).join('/');
        skippedSkills.push({ path: relative, reason: 'invalid Cursor skill frontmatter' });
        errors.push(`${relative} is invalid: invalid Cursor skill frontmatter`);
      }
      if (retainsClaudePluginRoot(content)) {
        const relative = path.relative(packageRoot, skillPath).split(path.sep).join('/');
        errors.push(`${relative} retains Claude plugin-root interpolation`);
      }
      for (const nestedSkillPath of listNestedCursorSkillMarkdownFiles(path.join(root, entry.name)).filter((file) => file !== skillPath)) {
        const nestedContent = readFileBounded(nestedSkillPath).toString('utf8');
        const nestedMetadata = validatePortableSkillMetadata(nestedContent);
        if (!nestedMetadata.ok) {
          const relative = path.relative(packageRoot, nestedSkillPath).split(path.sep).join('/');
          errors.push(...nestedMetadata.errors.map((error) => `${relative} is invalid: ${error}`));
        }
      }
    }
  }
}

function listNestedCursorSkillMarkdownFiles(directory, options = {}) {
  return listFilesNamedRecursively(directory, 'SKILL.md', { ...options, localeSort: true });
}

function validateNativeDocuments(packageRoot, roots, kind, errors) {
  const extensions = COMPONENT_EXTENSIONS[kind];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const file of listComponentFiles(root, extensions)) {
      const content = readFileBounded(file).toString('utf8');
      const parsed = parseFrontmatter(content);
      const relative = path.relative(packageRoot, file).split(path.sep).join('/');
      if (kind === 'rules' && path.extname(file).toLowerCase() !== '.mdc') {
        errors.push(`${relative} must use the .mdc extension`);
      }
      if (retainsClaudePluginRoot(content)) {
        errors.push(`${relative} retains Claude plugin-root interpolation`);
      }
      if (!parsed.present || !parsed.fields.name || !parsed.fields.description || !NAME_PATTERN.test(parsed.fields.name)) {
        errors.push(`${relative} has invalid Cursor ${kind} frontmatter (name and description are required)`);
      }
      if (kind === 'rules' && parsed.fields.alwaysApply !== true && !['true', 'false'].includes(String(parsed.fields.alwaysApply).toLowerCase())) {
        errors.push(`${relative} Cursor rule frontmatter must declare boolean alwaysApply`);
      }
    }
  }
}

function validateHooks(packageRoot, hookRoots, errors) {
  for (const hooksPath of hookRoots) {
    let config;
    try { config = JSON.parse(readFileBounded(hooksPath).toString('utf8')); } catch (error) {
      errors.push(`${path.relative(packageRoot, hooksPath).split(path.sep).join('/')} is invalid JSON: ${error.message}`);
      continue;
    }
    if (config && typeof config === 'object' && !(Number.isInteger(config.version) && config.version > 0)) {
      errors.push(`${path.relative(packageRoot, hooksPath).split(path.sep).join('/')} must declare a positive-integer version`);
    }
    if (!config || typeof config !== 'object' || !config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) {
      errors.push('Cursor hooks config must contain a hooks object');
      continue;
    }
    for (const [event, entries] of Object.entries(config.hooks)) {
      if (!CURSOR_HOOK_EVENTS.has(event)) errors.push(`unsupported Cursor hook event '${event}'`);
      if (!Array.isArray(entries)) {
        errors.push(`Cursor hook event '${event}' must be an array`);
        continue;
      }
      for (const [index, hook] of entries.entries()) {
        if (!hook || typeof hook !== 'object' || typeof hook.command !== 'string') {
          errors.push(`Cursor hook '${event}[${index}]' must declare a command`);
          continue;
        }
        for (const key of Object.keys(hook)) if (!['command', 'matcher'].includes(key)) errors.push(`Cursor hook '${event}[${index}]' has unknown field '${key}'`);
        if (hook.matcher !== undefined && typeof hook.matcher !== 'string') errors.push(`Cursor hook '${event}[${index}]' matcher must be a string`);
        if (!SAFE_COMMAND_PATH.test(stripLeadingDotSlash(hook.command))) errors.push(`Cursor hook '${event}[${index}]' command contains unsafe executable characters: '${hook.command}'`);
        const target = resolveContained(packageRoot, hook.command);
        if (!target) errors.push(`Cursor hook '${event}[${index}]' command must be package-relative and contained: '${hook.command}'`);
        else {
          const stat = lstatOrNull(target);
          if (!stat || stat.isSymbolicLink() || !stat.isFile()) errors.push(`Cursor hook '${event}[${index}]' command must be a regular file: '${hook.command}'`);
          else if (!isInside(packageRoot, fs.realpathSync(target))) errors.push(`Cursor hook '${event}[${index}]' command realpath escapes package root: '${hook.command}'`);
        }
      }
    }
  }
}

function validateMarketplace(packageRoot, errors) {
  const file = path.join(packageRoot, '.cursor-plugin', 'marketplace.json');
  if (!fs.existsSync(file)) {
    errors.push('.cursor-plugin/marketplace.json is missing');
    return;
  }
  let marketplace;
  try { marketplace = JSON.parse(readFileBounded(file).toString('utf8')); } catch (error) {
    errors.push(`.cursor-plugin/marketplace.json is invalid JSON: ${error.message}`);
    return;
  }
  if (!marketplace || typeof marketplace.name !== 'string' || !marketplace.owner || typeof marketplace.owner.name !== 'string' || !Array.isArray(marketplace.plugins)) {
    errors.push('.cursor-plugin/marketplace.json must declare name, owner.name, and plugins[]');
    return;
  }
  for (const [index, plugin] of marketplace.plugins.entries()) {
    if (!plugin || typeof plugin.name !== 'string' || !NAME_PATTERN.test(plugin.name)) errors.push(`marketplace plugin[${index}] has invalid name`);
    if (!plugin || typeof plugin.source !== 'string' || !isSafeRelativePath(plugin.source, { allowDot: true })) errors.push(`marketplace plugin[${index}] source must be relative and contained`);
    else if (!resolveContained(packageRoot, plugin.source, { allowDot: true })) errors.push(`marketplace plugin[${index}] source escapes package root`);
  }
}

function validateCursorPackage(input = {}) {
  const packageRoot = typeof input === 'string' ? input : input.packageRoot;
  const expectedManifestName = typeof input === 'string' ? null : input.expectedManifestName || null;
  const inventory = typeof input === 'string' ? null : input.inventory || null;
  const errors = [];
  const skippedSkills = [];
  if (!packageRoot) return { ok: false, errors: ['Cursor packageRoot is required'], skippedSkills };
  const root = path.resolve(packageRoot);
  const packageRootError = physicalPackageRootError(root, 'Cursor package root');
  if (packageRootError) return { ok: false, errors: [packageRootError], skippedSkills };
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return { ok: false, errors: [`Cursor package root does not exist: ${packageRoot}`], skippedSkills };
  for (const link of findSymlinks(root)) errors.push(`Cursor package contains symlink: ${path.relative(root, link).split(path.sep).join('/')}`);
  const manifestPath = path.join(root, '.cursor-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) errors.push('.cursor-plugin/plugin.json is missing');
  let manifest = null;
  if (fs.existsSync(manifestPath)) {
    try { manifest = JSON.parse(readFileBounded(manifestPath).toString('utf8')); } catch (error) { errors.push(`.cursor-plugin/plugin.json is invalid JSON: ${error.message}`); }
  }
  const componentRoots = {};
  if (manifest) {
    for (const key of Object.keys(manifest)) if (!CURSOR_MANIFEST_FIELDS.has(key)) errors.push(`.cursor-plugin/plugin.json contains unknown field '${key}'`);
    if (typeof manifest.name !== 'string' || !NAME_PATTERN.test(manifest.name)) errors.push('Cursor manifest name must be lowercase kebab-case');
    if (expectedManifestName && manifest.name !== expectedManifestName) errors.push(`Cursor manifest name '${manifest.name}' does not match '${expectedManifestName}'`);
    if (manifest.version !== undefined && (typeof manifest.version !== 'string' || !VERSION_PATTERN.test(manifest.version))) errors.push('Cursor manifest version must be semver');
    if (typeof manifest.description !== 'string' || !manifest.description.trim()) errors.push('Cursor manifest description is required');
    for (const field of ['skills', 'rules', 'agents', 'commands']) {
      if (manifest[field] !== undefined) componentRoots[field] = validateManifestPathField({ packageRoot: root, field, value: manifest[field], errors });
    }
    if (manifest.hooks !== undefined) {
      if (typeof manifest.hooks === 'string' || Array.isArray(manifest.hooks)) componentRoots.hooks = validateManifestPathField({ packageRoot: root, field: 'hooks', value: manifest.hooks, errors });
      else if (!manifest.hooks || typeof manifest.hooks !== 'object') errors.push('manifest hooks must be a relative path or inline object');
      else errors.push('manifest hooks inline objects are not accepted in generated packages; use hooks/hooks.json');
    }
    if (manifest.variables !== undefined) validateVariables(manifest.variables, errors);
  }
  if (componentRoots.skills) validateSkills(root, componentRoots.skills, errors, skippedSkills);
  if (componentRoots.rules) validateNativeDocuments(root, componentRoots.rules, 'rules', errors);
  if (componentRoots.agents) validateNativeDocuments(root, componentRoots.agents, 'agents', errors);
  if (componentRoots.commands) validateNativeDocuments(root, componentRoots.commands, 'commands', errors);
  if (componentRoots.hooks) validateHooks(root, componentRoots.hooks, errors);
  if (fs.existsSync(path.join(root, 'mcp.json')) || (manifest && Object.prototype.hasOwnProperty.call(manifest, 'mcpServers'))) {
    errors.push('Cursor mcpServers/mcp.json is rejected until a closed transport schema validator is available');
  }
  validateMarketplace(root, errors);
  const recipe = packageFingerprintAlgorithm(root);
  if (recipe.error) errors.push(`provenance.json: ${recipe.error}`);
  if (recipe.algorithm && fs.existsSync(path.join(root, 'fingerprints.json'))) {
    try {
      const fingerprints = JSON.parse(readFileBounded(path.join(root, 'fingerprints.json')).toString('utf8'));
      // The Agent Plugin overlay validated here carries its own fingerprint
      // format: a `surface` string plus a nested `skills` object. Every other
      // shape is Cursor format: path -> Merkle digest pairs recomputed from
      // the package, so an added non-digest key cannot switch the check off.
      const skills = fingerprints && fingerprints.skills;
      const agentOverlay = Boolean(fingerprints) && typeof fingerprints.surface === 'string'
        && Boolean(skills) && typeof skills === 'object' && !Array.isArray(skills);
      for (const [key, expected] of Object.entries(fingerprints || {})) {
        if (!isSafeRelativePath(key)) {
          errors.push(`fingerprint path escapes package root: '${key}'`);
          continue;
        }
        if (agentOverlay) continue;
        if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) {
          errors.push(`fingerprints.json entry '${key}' is not a SHA-256 hex digest`);
          continue;
        }
        let actual;
        try { actual = fingerprintPath(path.join(root, key), { algorithm: recipe.algorithm }); } catch (error) { actual = `unreadable: ${error.message}`; }
        if (actual !== expected) errors.push(`fingerprints.json entry '${key}' does not match package content`);
      }
    } catch (error) { errors.push(`fingerprints.json is invalid JSON: ${error.message}`); }
  }
  const provenanceRead = readProvenanceForValidation(root);
  if (provenanceRead) {
    try {
      if (provenanceRead.error !== undefined) throw new Error(provenanceRead.error);
      const provenance = provenanceRead.provenance;
      const sharedIds = Array.isArray(provenance.sharedSkillIds) ? provenance.sharedSkillIds : [];
      const selectedIds = Array.isArray(provenance.selectedSkillIds) ? provenance.selectedSkillIds : [];
      const declaredRuntimeSupportIds = Array.isArray(provenance.runtimeSupportStableIds)
        ? [...provenance.runtimeSupportStableIds].sort()
        : [];
      if (provenance.skillProjectionMode !== undefined && !['shared', 'overlay', null].includes(provenance.skillProjectionMode)) {
        errors.push('Cursor provenance skillProjectionMode must be shared, overlay, or null');
      }
      if (provenance.skillProjectionMode === 'shared' && (fs.existsSync(path.join(root, 'skills')) || manifest && manifest.skills !== undefined)) {
        errors.push('shared Cursor skill projection must not contain a duplicate skills directory');
      }
      if (sharedIds.length > 0 && provenance.sharedSkillSurface !== 'agent-plugin') {
        errors.push('shared Cursor skills must identify agent-plugin as their owning surface');
      }
      if (sharedIds.length > 0 && provenance.sharedSkillSource !== 'plugins/dhpk-agent/skills/') {
        errors.push('shared Cursor skills must identify plugins/dhpk-agent/skills/ as their physical source');
      }
      let allowedRuntimeSupportIds = new Set();
      if (inventory) {
        let expectedRuntimeSupportIds = [];
        try {
          expectedRuntimeSupportIds = runtimeSupportSkillIds(inventory, 'cursor-plugin').slice().sort();
        } catch (error) {
          errors.push(`Cursor runtime support inventory is invalid: ${error.message}`);
        }
        if (provenance.inventoryDigest !== packageInventoryDigest('cursor-plugin', inventory)) {
          errors.push('Cursor provenance inventoryDigest does not match the validation inventory');
        } else if (JSON.stringify(declaredRuntimeSupportIds) !== JSON.stringify(expectedRuntimeSupportIds)) {
          errors.push('Cursor provenance runtime support IDs do not match the validation inventory');
        } else {
          allowedRuntimeSupportIds = new Set(expectedRuntimeSupportIds);
        }
      }
      const overlap = selectedIds.filter((id) => sharedIds.includes(id) && !allowedRuntimeSupportIds.has(id));
      if (overlap.length > 0) errors.push(`Cursor overlay repeats shared skill IDs: ${overlap.sort().join(', ')}`);
    } catch (error) { errors.push(`provenance.json is invalid JSON: ${error.message}`); }
  }
  for (const finding of scanSecrets(root)) errors.push(`secret-safety: ${finding}`);
  errors.push(...cursorNativeAgentClosureErrors(root));
  return { ok: errors.length === 0, errors, warnings: [], skippedSkills, manifest };
}

module.exports = {
  CURSOR_HOOK_EVENTS,
  CURSOR_SECRET_PATTERNS: SECRET_PATTERNS,
  COMPONENT_EXTENSIONS,
  NAME_PATTERN,
  SAFE_COMMAND_PATH,
  isSafeRelativePath,
  listComponentFiles,
  parseFrontmatter,
  resolveContained,
  stripLeadingDotSlash,
  validateCursorPackage,
};
