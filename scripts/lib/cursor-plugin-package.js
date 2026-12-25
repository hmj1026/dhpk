'use strict';

// Deterministic Cursor Plugin projection.
//
// The canonical Claude tree remains the authoring source.  This module emits a
// physical Cursor package with Cursor-owned frontmatter and paths; it never
// creates symlink projections and it deliberately keeps Codex/Claude policy
// fields out of Cursor documents.  The generated package is an interoperability
// artifact.  A structurally valid package is not evidence that a Cursor client
// loaded it.  The OS sandbox helpers here also serve the release consumer probe.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { SECRET_PATTERNS: SHARED_SECRET_PATTERNS } = require('./secret-patterns');
const {
  RECEIPT_SCHEMA,
  SURFACE_OWNERS,
  resolveGeneratedFromTree,
  createInstallationReceiptIdentity,
  packageInventoryDigest,
  packageFingerprintAlgorithm,
  readProvenanceForValidation,
  serializePackageReceipt,
} = require('./platform-provenance');
const {
  externalSkillPackagesFingerprint,
  resolveInventoryRevision,
  skillProjectionMetadata,
} = require('./distribution-projection-contract');
const {
  TREE_FINGERPRINT_ALGORITHM,
  sha256Hex,
  treeNodeFingerprints,
  fingerprintPath,
  fingerprintPath: fingerprintDir,
} = require('./content-fingerprint');
const { selectPortableSkills } = require('./agent-plugin-package');
const {
  serializePortableSkillMetadata,
  validatePortableSkillMetadata,
} = require('./portable-skill-metadata');
const { compileDistribution } = require('./distribution-compiler');
const { hostPackageAdapter, skillEntryFields } = require('./host-package-pipeline');
const { sanitizeMarkdownLinks } = require('./markdown-link-sanitizer');
const { bindSurfaceSelection } = require('./capability-bundle-selection');
const { runtimeSupportSkillIds } = require('./internal-runtime-skills');
const { RULE_ACTIVATION_MAP, canonicalRulePath, isMaintainerOnlyRule } = require('./rule-activation-map');
const { collectStandalonePackageAssets, collectNativeAgentTrapAssets } = require('./standalone-package-assets');
const { cursorNativeAgentClosureErrors, rewriteCursorNativeSupportBody } = require('./native-agent-support');
const { compileMarketplaceSkillContent } = require('./marketplace-skill-content');
const { loadMarketplaceHostPublication } = require('./marketplace-host-publication');
const {
  createTraversalBudget,
  readFileBounded,
  readDirectoryEntries,
  listFilesNamedRecursively,
  lstatOrNull,
  isInside,
  assertProjectionDestination,
  ensurePhysicalDirectory,
  physicalPackageRootError,
  findSymlinks,
} = require('./bounded-filesystem');
const {
  parseToolList,
  rewriteCursorHarnessBody,
  rewriteCursorNativeAgentBody,
  cursorAgentModel,
  cursorDocumentDestinationName,
  retainsClaudePluginRoot,
} = require('./cursor-harness-adapt');

const GENERATOR_VERSION = '1.1.0';
const SANDBOX_PREFLIGHT_TIMEOUT_MS = 2_000;
const MAX_OPERATOR_STAGE_ENTRIES = 20_000;
const MAX_OPERATOR_STAGE_BYTES = 128 * 1024 * 1024;
const MASKED_SANDBOX_ROOTS = Object.freeze([
  '/home',
  '/root',
  '/run/user',
  '/run/secrets',
  '/var/run/secrets',
  '/etc/ssh',
  '/etc/ssl/private',
]);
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

function boundedPhysicalPackageScan(directory, options = {}) {
  const budget = createTraversalBudget({
    maxEntries: options.maxEntries === undefined ? MAX_OPERATOR_STAGE_ENTRIES : options.maxEntries,
    maxBytes: options.maxBytes === undefined ? MAX_OPERATOR_STAGE_BYTES : options.maxBytes,
    maxDepth: options.maxDepth,
    maxFiles: options.maxFiles,
  });
  const walk = (current, depth) => {
    const stat = lstatOrNull(current);
    if (!stat) throw new Error(`package entry disappeared during physical scan: ${current}`);
    if (stat.isSymbolicLink()) throw new Error(`package contains symlink entry: ${current}`);
    if (stat.isFile()) {
      budget.accountFile(current, stat, current);
      return;
    }
    if (!stat.isDirectory()) throw new Error(`package contains non-regular entry: ${current}`);
    const realDirectory = budget.enterDirectory(current, depth);
    try {
      for (const entry of readDirectoryEntries(current, { budget })) {
        walk(path.join(current, entry.name), depth + 1);
      }
    } finally {
      budget.leaveDirectory(realDirectory);
    }
  };
  walk(path.resolve(directory), 0);
  return { entries: budget.entries, files: budget.files, bytes: budget.bytes };
}

function assertPhysicalPackageRoot(directory, label = 'package') {
  const resolved = path.resolve(directory);
  const error = physicalPackageRootError(resolved, 'Cursor package root');
  if (error) throw new Error(`${label} is not a physical package root: ${error}`);
  try {
    // Keep the physical staging scan separate from the package identity
    // fingerprint: generated bytecode is intentionally omitted from the
    // identity hash, but it must still be bounded and symlink-free before a
    // caller copies or executes the package.
    boundedPhysicalPackageScan(resolved);
    fingerprintDir(resolved);
  } catch (scanError) {
    throw new Error(`${label} failed bounded physical scan: ${scanError.message}`);
  }
  return resolved;
}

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

function firstHeading(body, fallback) {
  const heading = String(body).match(/^#\s+(.+?)\s*$/m);
  return heading ? heading[1].trim() : fallback;
}

function renderFrontmatter(fields, body) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) lines.push(`${key}: ${JSON.stringify(value)}`);
    else if (typeof value === 'boolean') lines.push(`${key}: ${value ? 'true' : 'false'}`);
    else if (key === 'name' && NAME_PATTERN.test(String(value))) lines.push(`${key}: ${String(value)}`);
    else lines.push(`${key}: ${JSON.stringify(String(value))}`);
  }
  lines.push('---');
  const normalizedBody = String(body || '').replace(/^\r?\n/, '');
  return `${lines.join('\n')}\n${normalizedBody}${normalizedBody.endsWith('\n') || normalizedBody.length === 0 ? '' : '\n'}`;
}

function adaptSkill(content, publicName) {
  const parsed = parseFrontmatter(content);
  const name = parsed.fields.name;
  const description = parsed.fields.description;
  if (!parsed.present || !name || !description) return { ok: false, reason: 'requires name and description frontmatter' };
  if (name !== publicName) return { ok: false, reason: `frontmatter name '${name}' does not match public name '${publicName}'` };
  if (!NAME_PATTERN.test(name)) return { ok: false, reason: `frontmatter name '${name}' is not Cursor-safe` };
  const body = rewriteCursorHarnessBody(parsed.body);
  if (retainsClaudePluginRoot(body)) return { ok: false, reason: 'retains unsupported Claude plugin-root interpolation' };
  return { ok: true, content: renderFrontmatter({ name, description }, body), transform: 'agent-skills-frontmatter' };
}

function adaptNativeDocument(content, kind, basename, sourceFile = null, canonicalRoot = null, locator = 'project-sync') {
  const parsed = parseFrontmatter(content);
  const fallbackName = basename.replace(/\.(?:md|mdc|markdown|txt)$/i, '').toLowerCase().replace(/[^a-z0-9.-]+/g, '-');
  const name = parsed.fields.name || fallbackName;
  let rulePolicy = null;
  if (kind === 'rules') {
    const rulePath = canonicalRulePath(basename);
    rulePolicy = RULE_ACTIVATION_MAP[rulePath];
    if (!rulePolicy) throw new Error(`Cursor rule has no entry in the rule activation map: ${rulePath}`);
  }
  const description = rulePolicy ? rulePolicy.description : parsed.fields.description || firstHeading(parsed.body, `${kind} component ${name}`);
  if (!name || !description || !NAME_PATTERN.test(name)) return { ok: false, reason: 'requires Cursor-safe name and description' };
  const fields = { name, description };
  if (kind === 'rules') {
    fields.alwaysApply = rulePolicy.alwaysOn;
    if (parsed.fields.globs) fields.globs = parsed.fields.globs;
  }
  if (kind === 'agents') {
    fields.model = cursorAgentModel(parsed.fields.name || basename);
    const tools = parseToolList(parsed.fields.tools);
    fields.readonly = !(tools.includes('Write') || tools.includes('Edit'));
  }
  const rewriteBody = kind === 'agents' && locator === 'native' ? rewriteCursorNativeAgentBody : rewriteCursorHarnessBody;
  let body = rewriteBody(parsed.body);
  if (sourceFile && canonicalRoot) body = sanitizeMarkdownLinks(body, sourceFile, canonicalRoot);
  if (retainsClaudePluginRoot(body)) {
    return { ok: false, reason: 'retains unsupported Claude plugin-root interpolation' };
  }
  return { ok: true, content: renderFrontmatter(fields, body), transform: `cursor-${kind}-frontmatter` };
}

function listComponentFiles(directory, extensions) {
  if (!fs.existsSync(directory)) return [];
  return readDirectoryEntries(directory)
    .filter((entry) => entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase()) && !/^(?:INDEX|README)\./i.test(entry.name))
    .map((entry) => path.join(directory, entry.name))
    .sort();
}

function surfaceIds(inventory, surface) {
  const membership = inventory && inventory.surface_membership;
  if (membership && Object.prototype.hasOwnProperty.call(membership, surface)) return new Set((membership[surface] || []).filter((id) => typeof id === 'string'));
  return new Set((inventory && inventory.skills || []).filter((skill) => (skill.surfaces || []).includes(surface)).map((skill) => skill.id));
}

function matrixSelection(inventory, surface, kind) {
  const entries = inventory && inventory.platform_matrix && Array.isArray(inventory.platform_matrix.entries)
    ? inventory.platform_matrix.entries.filter((entry) => entry && entry.surface === surface)
    : [];
  const ids = [];
  const keys = [
    'stable_ids', 'stableIds',
    'source_id', 'sourceId', 'source_ids', 'sourceIds',
    'skill_id', 'skillId', 'skill_ids', 'skillIds',
    'selected_id', 'selectedId', 'selected_ids', 'selectedIds',
    'ids',
  ];
  for (const entry of entries) {
    if (kind && entry.public_name && !new RegExp(kind, 'i').test(`${entry.public_name} ${entry.destination || ''} ${entry.transform || ''}`)) continue;
    for (const key of keys) {
      if (Array.isArray(entry[key])) ids.push(...entry[key]);
      else if (typeof entry[key] === 'string') ids.push(entry[key]);
    }
  }
  return new Set(ids.filter((id) => typeof id === 'string'));
}

function projectionSelection(inventory, surface) {
  const projections = inventory && inventory.projections;
  if (!projections) return new Set();
  const selected = Array.isArray(projections) ? projections : projections[surface];
  const values = Array.isArray(selected)
    ? selected
    : selected && typeof selected === 'object' ? Object.values(selected).flatMap((value) => Array.isArray(value) ? value : [value]) : [];
  const ids = values.map((value) => {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return null;
    return value.source_id || value.sourceId || value.skill_id || value.skillId || value.id;
  });
  return new Set(ids.filter((id) => typeof id === 'string'));
}

function selectCursorSkills(inventory, selectedStableIds = null) {
  if (Array.isArray(selectedStableIds)) {
    const selected = new Set(selectedStableIds);
    return (inventory && inventory.skills || [])
      .filter((skill) => skill && skill.lifecycle !== 'deprecated' && (selected.has(skill.id) || selected.has(skill.name)))
      .sort((left, right) => String(left.name || left.id).localeCompare(String(right.name || right.id)));
  }
  const explicit = surfaceIds(inventory, 'cursor-plugin');
  const projection = projectionSelection(inventory, 'cursor-plugin');
  const matrix = matrixSelection(inventory, 'cursor-plugin', 'skill');
  const selectedIds = matrix.size > 0 ? matrix : projection;
  const hasSelectedIds = selectedIds.size > 0;
  return (inventory && inventory.skills || []).filter((skill) => {
    if (!skill || skill.lifecycle === 'deprecated') return false;
    if (hasSelectedIds) return selectedIds.has(skill.id) || selectedIds.has(skill.name);
    return explicit.has(skill.id) || explicit.has(skill.name);
  }).sort((left, right) => String(left.name || left.id).localeCompare(String(right.name || right.id)));
}

function skillMatrixEntries(inventory) {
  const entries = inventory && inventory.platform_matrix && Array.isArray(inventory.platform_matrix.entries)
    ? inventory.platform_matrix.entries.filter((entry) => entry && entry.surface === 'cursor-plugin')
    : [];
  return entries.filter((entry) => {
    const sourcePaths = Array.isArray(entry.source_paths) ? entry.source_paths : [];
    return sourcePaths.some((source) => source === 'skills/' || String(source).startsWith('skills/'))
      || /skills/i.test(`${entry.public_name || ''} ${entry.destination || ''} ${entry.transform || ''}`);
  });
}

function matrixEntryIds(entry) {
  const values = [];
  for (const key of ['stable_ids', 'stableIds', 'source_id', 'sourceId', 'source_ids', 'sourceIds', 'skill_id', 'skillId', 'skill_ids', 'skillIds', 'selected_id', 'selectedId', 'selected_ids', 'selectedIds', 'ids']) {
    if (Array.isArray(entry && entry[key])) values.push(...entry[key]);
    else if (typeof (entry && entry[key]) === 'string') values.push(entry[key]);
  }
  return values.filter((value) => typeof value === 'string');
}

function cursorSkillProjection(inventory, selectedStableIds = null) {
  const rows = skillMatrixEntries(inventory);
  const projectionMode = (entry) => entry.projection_mode || (entry.shared_surface ? 'shared' : 'overlay');
  const sharedRows = rows.filter((entry) => projectionMode(entry) === 'shared');
  const overlayRows = rows.filter((entry) => projectionMode(entry) === 'overlay');
  const byId = new Map((inventory && inventory.skills || []).map((skill) => [skill && skill.id, skill]));
  const agentSkills = selectPortableSkills(inventory, 'agent-plugin', selectedStableIds);
  const sharedIds = new Set(sharedRows.flatMap(matrixEntryIds));
  if (sharedRows.length > 0 && sharedIds.size === 0) agentSkills.forEach((skill) => sharedIds.add(skill.id));
  if (Array.isArray(selectedStableIds)) {
    const boundIds = new Set(agentSkills.map((skill) => skill.id));
    for (const id of sharedIds) if (!boundIds.has(id)) sharedIds.delete(id);
  }
  const overlayIds = new Set(overlayRows.flatMap(matrixEntryIds));
  const hasExplicitRows = rows.length > 0;
  const profileOverlaySkills = hasExplicitRows && overlayIds.size > 0
    ? (inventory.skills || []).filter((skill) => overlayIds.has(skill.id) || overlayIds.has(skill.name))
    : (hasExplicitRows && overlayRows.length === 0 ? [] : selectCursorSkills(inventory, selectedStableIds));
  const runtimeSupport = runtimeSupportSkillIds(inventory, 'cursor-plugin').map((id) => byId.get(id));
  const overlaySkills = [...profileOverlaySkills, ...runtimeSupport]
    .filter((skill, index, all) => skill && all.findIndex((candidate) => candidate.id === skill.id) === index)
    .sort((left, right) => String(left.name || left.id).localeCompare(String(right.name || right.id)));
  const sharedSurface = sharedRows.length > 0 ? sharedRows[0].shared_surface : null;
  return {
    mode: sharedRows.length > 0 && overlaySkills.length === 0 ? 'shared' : (overlaySkills.length > 0 ? 'overlay' : null),
    sharedSurface,
    sharedSkills: [...sharedIds].map((id) => byId.get(id)).filter(Boolean).sort((left, right) => String(left.name || left.id).localeCompare(String(right.name || right.id))),
    overlaySkills,
  };
}

function safeVariables(variables) {
  if (!variables) return { type: 'object', properties: {} };
  if (typeof variables !== 'object' || Array.isArray(variables)) throw new Error('Cursor variables must be a JSON Schema object');
  const copy = JSON.parse(JSON.stringify(variables));
  if (!copy.type) copy.type = 'object';
  if (!copy.properties) copy.properties = {};
  return copy;
}

function buildManifest({ name, version, variables, componentDirs, hasHooks }) {
  const manifest = {
    name,
    version,
    description: 'dhpk Cursor Plugin projection (generated from canonical sources).',
    author: { name: 'hmj1026' },
    homepage: 'https://github.com/hmj1026/dhpk',
    repository: 'https://github.com/hmj1026/dhpk',
    license: 'MIT',
    keywords: ['dhpk', 'agent', 'cursor'],
  };
  if (componentDirs.skills) manifest.skills = './skills/';
  if (componentDirs.rules) manifest.rules = './rules/';
  if (componentDirs.agents) manifest.agents = './agents/';
  if (componentDirs.commands) manifest.commands = './commands/';
  if (hasHooks) manifest.hooks = './hooks/hooks.json';
  manifest.variables = variables;
  return manifest;
}


function collectCursorPhysicalTree(source, destination = '', { sourceRoot, filter = () => true, budget = null, depth = 0 } = {}) {
  const traversalBudget = budget || createTraversalBudget();
  const sourceStat = lstatOrNull(source);
  if (!sourceStat) throw new Error(`Cursor source path does not exist: ${source}`);
  if (sourceStat.isSymbolicLink()) {
    let target;
    try { target = fs.realpathSync(source); } catch (_) { throw new Error(`broken Cursor source symlink: ${source}`); }
    if (!isInside(sourceRoot, target)) throw new Error(`Cursor source symlink target escapes source root: ${source}`);
    return collectCursorPhysicalTree(target, destination, { sourceRoot, filter, budget: traversalBudget, depth: depth + 1 });
  }
  if (sourceStat.isDirectory()) {
    const files = [];
    const realDirectory = traversalBudget.enterDirectory(source, depth);
    try {
      for (const entry of readDirectoryEntries(source, { budget: traversalBudget, sort: true, localeSort: true })) {
        const child = path.join(source, entry.name);
        const relative = path.relative(sourceRoot, child).split(path.sep).join('/');
        if (entry.name === '__pycache__' || relative.endsWith('.pyc') || !filter(relative, child, entry)) continue;
        files.push(...collectCursorPhysicalTree(child, path.posix.join(destination, entry.name), { sourceRoot, filter, budget: traversalBudget, depth: depth + 1 }));
      }
    } finally {
      traversalBudget.leaveDirectory(realDirectory);
    }
    return files;
  }
  if (!sourceStat.isFile()) throw new Error(`unsupported Cursor source filesystem entry: ${source}`);
  const real = fs.realpathSync(source);
  if (!isInside(sourceRoot, real)) throw new Error(`Cursor source symlink target escapes source root: ${source}`);
  const sourceRelative = path.relative(sourceRoot, source).split(path.sep).join('/');
  const contentBuffer = traversalBudget.readFile(source, fs.statSync(source));
  const content = path.extname(source).toLowerCase() === '.md'
    ? Buffer.from(sanitizeMarkdownLinks(contentBuffer.toString('utf8'), source, sourceRoot))
    : contentBuffer;
  return [{
    source: sourceRelative,
    destination,
    content,
    mode: fs.statSync(source).mode & 0o777,
  }];
}

function collectAdaptedCursorDocuments(sourceDir, destinationDir, kind, transformations, canonicalRoot, traversalBudget) {
  if (!fs.existsSync(sourceDir)) return { files: [], names: [] };
  const files = [];
  const names = [];
  for (const source of listComponentFiles(sourceDir, COMPONENT_EXTENSIONS[kind])) {
    const name = path.basename(source);
    if (kind === 'rules' && isMaintainerOnlyRule(name)) continue;
    const sourceStat = fs.statSync(source);
    const adapted = adaptNativeDocument(
      traversalBudget.readFile(source, sourceStat).toString('utf8'),
      kind,
      name,
      source,
      canonicalRoot,
      kind === 'agents' ? 'native' : 'project-sync',
    );
    if (!adapted.ok) {
      transformations.push({ source: path.relative(sourceDir, source).split(path.sep).join('/'), destination: null, transform: `SKIP_INCOMPATIBLE: ${adapted.reason}` });
      continue;
    }
    const destName = cursorDocumentDestinationName(kind, name);
    const output = {
      source: path.relative(sourceDir, source).split(path.sep).join('/'),
      destination: path.posix.join(destinationDir, destName),
      content: Buffer.from(adapted.content),
      mode: 0o644,
    };
    traversalBudget.accountBytes(output.content.byteLength, output.destination);
    files.push(output);
    names.push(destName);
    transformations.push({ source: path.relative(sourceDir, source).split(path.sep).join('/'), destination: path.posix.join(destinationDir, destName), transform: adapted.transform });
  }
  return { files, names };
}

function collectAdaptedCursorHooks(root, transformations, traversalBudget) {
  const sourcePath = path.join(root, 'hooks', 'hooks.json');
  const adapted = { version: 1, hooks: {} };
  const files = [];
  if (fs.existsSync(sourcePath)) {
    let source;
    try { source = JSON.parse(traversalBudget.readFile(sourcePath, fs.statSync(sourcePath)).toString('utf8')); } catch (error) {
      transformations.push({ source: 'hooks/hooks.json', destination: 'hooks/hooks.json', transform: `SKIP_INCOMPATIBLE: invalid JSON (${error.message})` });
      const output = { source: 'hooks/hooks.json', destination: 'hooks/hooks.json', content: Buffer.from(`${JSON.stringify(adapted, null, 2)}\n`), mode: 0o644 };
      traversalBudget.accountBytes(output.content.byteLength, output.destination);
      files.push(output);
      return { adapted, files };
    }
    for (const event of Object.keys(source && source.hooks || {}).sort()) {
      if (!CURSOR_HOOK_EVENTS.has(event) || !Array.isArray(source.hooks[event])) {
        transformations.push({ source: `hooks/hooks.json#${event}`, destination: null, transform: 'SKIP_INCOMPATIBLE: unsupported Cursor hook event or shape' });
        continue;
      }
      for (const [index, hook] of source.hooks[event].entries()) {
        if (!hook || typeof hook !== 'object' || Array.isArray(hook) || Object.keys(hook).some((key) => !['command', 'matcher'].includes(key))) {
          transformations.push({ source: `hooks/hooks.json#${event}[${index}]`, destination: null, transform: 'SKIP_INCOMPATIBLE: unknown hook field' });
          continue;
        }
        const command = hook && typeof hook.command === 'string' ? hook.command : null;
        if (!command || !isSafeRelativePath(command) || !SAFE_COMMAND_PATH.test(stripLeadingDotSlash(command))) {
          transformations.push({ source: `hooks/hooks.json#${event}[${index}]`, destination: null, transform: 'SKIP_INCOMPATIBLE: command is not a package-relative path' });
          continue;
        }
        const sourceCommand = resolveContained(root, command);
        if (!sourceCommand || !fs.existsSync(sourceCommand) || !fs.statSync(sourceCommand).isFile()) {
          transformations.push({ source: `hooks/hooks.json#${event}[${index}]`, destination: null, transform: 'SKIP_INCOMPATIBLE: command file is missing' });
          continue;
        }
        const destinationName = `${event}-${index}-${path.basename(sourceCommand)}`;
        const destination = `hooks/commands/${destinationName}`;
        files.push(...collectCursorPhysicalTree(sourceCommand, destination, { sourceRoot: root, budget: traversalBudget }));
        const entry = { command: `./${destination}` };
        if (hook.matcher) entry.matcher = String(hook.matcher);
        adapted.hooks[event] = adapted.hooks[event] || [];
        adapted.hooks[event].push(entry);
        transformations.push({ source: `hooks/hooks.json#${event}[${index}]`, destination, transform: 'cursor-hook-contained-command' });
      }
    }
  } else {
    transformations.push({ source: null, destination: 'hooks/hooks.json', transform: 'no-canonical-hooks' });
  }
  const output = { source: 'hooks/hooks.json', destination: 'hooks/hooks.json', content: Buffer.from(`${JSON.stringify(adapted, null, 2)}\n`), mode: 0o644 };
  traversalBudget.accountBytes(output.content.byteLength, output.destination);
  files.push(output);
  return { adapted, files };
}

// One node tree for all prefixes; Map prefix -> digest ('' when absent).
function cursorVirtualFingerprints(files, prefixes) {
  return treeNodeFingerprints(
    files.map((file) => ({ path: file.destination, type: 'file', content: file.content })),
    prefixes,
  );
}

function cursorReadmeContents() {
  return {
    'README.md': [
      '# dhpk Cursor Plugin package',
      '',
      'This physical Cursor-native projection is generated from the canonical inventory.',
      'Agent support files live in this package under `agent-traps/`.',
      'Portable skills are owned by the standard Agent Plugin package at',
      '`plugins/dhpk-agent/skills/` and are not duplicated here unless an explicit',
      'inventory overlay is selected.',
      'Follow the [platform installation guide](https://github.com/hmj1026/dhpk/blob/main/docs/platform-installation.md)',
      'for coordinated installation, verification, and Cursor-only rollback.',
      'The marketplace/local plugin route is this package. The project-local sync is',
      'retired (ADR-0045). The native Cursor step from a dhpk checkout is',
      '`mkdir -p ~/.cursor/plugins/local && cp -R dist/plugin ~/.cursor/plugins/local/dhpk`,',
      'then reload Cursor.',
      '',
    ].join('\n'),
    'README.zh-TW.md': [
      '# dhpk Cursor Plugin 套件',
      '',
      '此 physical Cursor-native projection 由 canonical inventory 產生。agent support 檔在此 package 的 `agent-traps/`。portable skills 由 standard Agent Plugin 的 `plugins/dhpk-agent/skills/` 單獨擁有，除非明確選擇 environment overlay，不在此重複複製。協同安裝、驗證與 Cursor-only rollback 請依照[平台安裝指南](https://github.com/hmj1026/dhpk/blob/main/docs/platform-installation.zh-TW.md)。marketplace／local plugin 路徑是此套件。project-local sync 已退役（ADR-0045）；在 dhpk checkout 中的 Cursor native 步驟是 `mkdir -p ~/.cursor/plugins/local && cp -R dist/plugin ~/.cursor/plugins/local/dhpk`，再重新載入 Cursor。',
      '',
    ].join('\n'),
  };
}

function buildCursorProjection({ inventory, root, name, version, sourceCommit, generatorVersion, variables, traversalOptions = {}, selectionMode = 'compiler', profileSelection = null, publication = null }) {
  if (profileSelection) {
    const bound = bindSurfaceSelection({ selection: profileSelection, surface: 'cursor-plugin' });
    if (!bound.ok) throw new Error(bound.error.message);
    profileSelection = bound.value;
  }
  const resolvedRoot = path.resolve(root);
  const inventoryRevision = resolveInventoryRevision(inventory);
  const ownershipFingerprint = Object.prototype.hasOwnProperty.call(inventory, 'external_skill_packages')
    ? externalSkillPackagesFingerprint(inventory.external_skill_packages)
    : undefined;
  const transformations = [];
  const skippedSkills = [];
  const files = [];
  const traversalBudget = createTraversalBudget(traversalOptions);
  const hostPublication = selectionMode !== 'legacy'
    ? loadMarketplaceHostPublication({ root: resolvedRoot, inventory, hostSurface: 'cursor-plugin', profileSelection })
    : null;
  const selection = selectionMode === 'legacy' || (hostPublication && !profileSelection)
    ? null
    : compileDistribution({ inventory, surface: 'cursor-plugin', profileSelection });
  if (selection && !selection.ok) throw new Error(selection.error.message);
  const skillProjection = hostPublication
    ? {
      mode: hostPublication.hostOnly.length > 0 ? 'overlay' : 'shared',
      sharedSurface: 'agent-plugin',
      sharedSkills: hostPublication.publicEntries,
      overlaySkills: hostPublication.hostOnly,
    }
    : cursorSkillProjection(
      inventory,
      selection && selection.value.selectionPolicy ? selection.value.selectedStableIds : null,
    );
  const catalogContent = hostPublication
    ? compileMarketplaceSkillContent({ root: resolvedRoot, inventory, publicationView: hostPublication })
    : null;
  if (catalogContent && !catalogContent.ok) {
    throw new Error(`Cursor marketplace content is invalid: ${catalogContent.errors.join('; ')}`);
  }
  const selectedIds = [];
  const selectedNames = [];
  if (skillProjection.sharedSkills.length > 0) {
    transformations.push({ source: 'plugins/dhpk-agent/skills/', destination: null, transform: 'shared-surface:agent-plugin', stableIds: skillProjection.sharedSkills.map((skill) => skill.id).sort() });
  }
  for (const skill of skillProjection.overlaySkills) {
    const publicName = skill.name || skill.id;
    if (catalogContent) {
      const skillFiles = catalogContent.files.filter((file) => file.ownerId === skill.id)
        .filter((file) => !/(?:^|\/)agents\/openai\.yaml$/.test(file.path));
      const skillEntrypoint = skillFiles.find((file) => file.path === `skills/${publicName}/SKILL.md`);
      if (!skillEntrypoint) throw new Error(`Cursor source skill is missing SKILL.md: ${skill.path}`);
      const adapted = adaptSkill(skillEntrypoint.bytes.toString('utf8'), publicName);
      if (!adapted.ok) throw new Error(`Cursor marketplace skill '${publicName}' is invalid: ${adapted.reason}`);
      const metadata = skillProjectionMetadata(skill, {
        transform: { id: 'cursor-native-skill', version: generatorVersion },
        owner: SURFACE_OWNERS['cursor-plugin'],
        inventoryRevision,
        ...(ownershipFingerprint !== undefined ? { externalSkillPackagesFingerprint: ownershipFingerprint } : {}),
      });
      for (const file of skillFiles) {
        const isEntrypoint = file.path === `skills/${publicName}/SKILL.md`;
        let content = isEntrypoint ? Buffer.from(adapted.content) : file.bytes;
        if (!isEntrypoint && file.path.endsWith('/SKILL.md')) {
          const portable = serializePortableSkillMetadata(content.toString('utf8'));
          if (!portable.ok) throw new Error(`Cursor bundled ${file.path} has invalid metadata: ${portable.errors.join('; ')}`);
          content = Buffer.from(portable.output);
        }
        traversalBudget.accountBytes(content.byteLength, file.path);
        files.push({
          source: file.sourcePath,
          destination: file.path,
          content,
          mode: file.mode,
          ...metadata,
          ownerId: file.ownerId,
          sourcePath: file.sourcePath,
          contentKind: file.kind,
        });
      }
      selectedIds.push(skill.id);
      selectedNames.push(publicName);
      transformations.push({ source: skill.path, destination: `skills/${publicName}`, transform: adapted.transform });
      continue;
    }
    const sourceDir = resolveContained(resolvedRoot, skill.path);
    const sourceSkill = sourceDir && path.join(sourceDir, 'SKILL.md');
    if (!sourceDir || !sourceSkill || !fs.existsSync(sourceSkill)) {
      skippedSkills.push({ id: skill.id, name: publicName, reason: 'source SKILL.md is missing' });
      continue;
    }
    const adapted = adaptSkill(traversalBudget.readFile(sourceSkill, fs.statSync(sourceSkill)).toString('utf8'), publicName);
    if (!adapted.ok) {
      skippedSkills.push({ id: skill.id, name: publicName, reason: adapted.reason });
      continue;
    }
    const skillFiles = collectCursorPhysicalTree(sourceDir, `skills/${publicName}`, {
      sourceRoot: resolvedRoot,
      budget: traversalBudget,
      filter: (relative) => !/(?:^|\/)agents\/openai\.yaml$/.test(relative),
    });
    const skillFile = skillFiles.find((file) => file.destination === `skills/${publicName}/SKILL.md`);
    if (!skillFile) throw new Error(`Cursor source skill is missing SKILL.md: ${skill.path}`);
    skillFile.content = Buffer.from(adapted.content);
    for (const file of skillFiles) {
      if (file === skillFile || !file.destination.endsWith('/SKILL.md')) continue;
      const portable = serializePortableSkillMetadata(file.content.toString('utf8'));
      if (!portable.ok) throw new Error(`Cursor bundled ${file.destination} has invalid metadata: ${portable.errors.join('; ')}`);
      file.content = Buffer.from(portable.output);
    }
    traversalBudget.accountBytes(skillFile.content.byteLength, skillFile.destination);
    selectedIds.push(skill.id);
    selectedNames.push(publicName);
    const skillMetadata = skillProjectionMetadata(skill, {
      transform: { id: 'cursor-native-skill', version: generatorVersion },
      owner: SURFACE_OWNERS['cursor-plugin'],
      inventoryRevision,
      ...(ownershipFingerprint !== undefined ? { externalSkillPackagesFingerprint: ownershipFingerprint } : {}),
    });
    files.push(...skillFiles.map((file) => ({ ...file, ...skillMetadata })));
    transformations.push({ source: skill.path, destination: `skills/${publicName}`, transform: adapted.transform });
  }

  const componentDirs = {};
  for (const kind of ['rules', 'agents', 'commands']) {
    const result = collectAdaptedCursorDocuments(path.join(resolvedRoot, kind), kind, kind, transformations, resolvedRoot, traversalBudget);
    if (result.files.length > 0) componentDirs[kind] = true;
    files.push(...result.files);
  }
  const hooks = collectAdaptedCursorHooks(resolvedRoot, transformations, traversalBudget);
  files.push(...hooks.files);
  const standaloneAssets = [
    ...collectStandalonePackageAssets({ root: resolvedRoot, inventory, profileSelection }),
    ...collectNativeAgentTrapAssets({ root: resolvedRoot }),
  ];
  const existingDestinations = new Set(files.map((file) => file.destination));
  for (const asset of standaloneAssets) {
    if (existingDestinations.has(asset.destination)) continue;
    existingDestinations.add(asset.destination);
    const isTrapSupport = String(asset.stableId || '').startsWith('native-agent-trap:');
    const content = isTrapSupport && asset.destination.endsWith('.md')
      ? Buffer.from(rewriteCursorNativeSupportBody(asset.content.toString('utf8')))
      : asset.content;
    traversalBudget.accountBytes(content.byteLength, asset.destination);
    files.push({
      source: asset.source,
      destination: asset.destination,
      content,
      mode: asset.mode,
      transform: {
        id: String(asset.stableId || '').startsWith('native-agent-trap:')
          ? 'cursor-native-agent-support'
          : 'cursor-standalone-dependency',
        version: generatorVersion,
      },
    });
  }
  const cursorVariables = safeVariables(variables || inventory.cursor_variables || inventory.cursorVariables || inventory.variables);
  const manifest = buildManifest({ name, version, variables: cursorVariables, componentDirs: { ...componentDirs, skills: selectedNames.length > 0 }, hasHooks: true });
  const marketplace = {
    name: 'dhpk',
    owner: { name: 'hmj1026' },
    metadata: { description: 'Local Cursor Plugin marketplace fixture for dhpk.', version, pluginRoot: '.' },
    plugins: [{ name, source: '.', description: 'dhpk Cursor Plugin projection', version, license: 'MIT' }],
  };
  const manifestOutput = { source: 'generated/.cursor-plugin/plugin.json', destination: '.cursor-plugin/plugin.json', content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), mode: 0o644 };
  const marketplaceOutput = { source: 'generated/.cursor-plugin/marketplace.json', destination: '.cursor-plugin/marketplace.json', content: Buffer.from(`${JSON.stringify(marketplace, null, 2)}\n`), mode: 0o644 };
  traversalBudget.accountBytes(manifestOutput.content.byteLength, manifestOutput.destination);
  traversalBudget.accountBytes(marketplaceOutput.content.byteLength, marketplaceOutput.destination);
  files.push(manifestOutput);
  files.push(marketplaceOutput);
  const fingerprints = {};
  const virtualDigests = cursorVirtualFingerprints(files, ['skills', 'rules', 'agents', 'commands', 'hooks/hooks.json', 'agent-traps']);
  for (const [relative, value] of virtualDigests) {
    if (value) fingerprints[relative] = value;
  }
  const generatedFromTree = resolveGeneratedFromTree(resolvedRoot, sourceCommit);
  const installationSelectedIds = [...new Set([
    ...selectedIds,
    ...skillProjection.sharedSkills.map((skill) => skill.id),
  ])].sort();
  const provenance = {
    schema: RECEIPT_SCHEMA,
    surface: 'cursor-plugin',
    selectionMode,
    owner: SURFACE_OWNERS['cursor-plugin'],
    packageRoot: 'plugins/dhpk-cursor',
    sourceVersion: version,
    sourceCommit,
    generatedFromCommit: sourceCommit,
    ...(generatedFromTree ? { generatedFromTree } : {}),
    inventoryDigest: packageInventoryDigest('cursor-plugin', inventory),
    inventoryRevision,
    generatorVersion,
    fingerprintAlgorithm: TREE_FINGERPRINT_ALGORITHM,
    selectedSkillIds: [...selectedIds].sort(),
    selectedSkillNames: [...selectedNames].sort(),
    runtimeSupportStableIds: runtimeSupportSkillIds(inventory, 'cursor-plugin').slice().sort(),
    ...(publication || {}),
    ...(hostPublication ? {
      marketplacePublication: {
        selectionDigest: hostPublication.selectionDigest,
        publicEntryIds: hostPublication.publicEntries.map((entry) => entry.id).sort(),
        hostOnlyIds: hostPublication.hostOnly.map((entry) => entry.id).sort(),
      },
      bundledContentProvenance: {
        ...catalogContent.bundleProvenance,
        files: catalogContent.files.map((file) => ({
          ownerId: file.ownerId,
          skillId: file.skillId,
          sourcePath: file.sourcePath,
          destination: file.path,
          kind: file.kind,
        })),
      },
    } : {}),
    skillProjectionMode: skillProjection.mode,
    sharedSkillSurface: skillProjection.sharedSurface,
    sharedSkillSource: skillProjection.sharedSkills.length > 0 ? 'plugins/dhpk-agent/skills/' : null,
    sharedSkillIds: skillProjection.sharedSkills.map((skill) => skill.id).sort(),
    sharedSkillNames: skillProjection.sharedSkills.map((skill) => skill.name || skill.id).sort(),
    skippedSkills: skippedSkills.slice().sort((a, b) => String(a.id).localeCompare(String(b.id))),
    transformations: transformations.slice().sort((a, b) => `${a.source || ''}:${a.destination || ''}`.localeCompare(`${b.source || ''}:${b.destination || ''}`)),
    fingerprints,
    ...(installationSelectedIds.length > 0 ? { installation: createInstallationReceiptIdentity({
      surface: 'cursor-plugin', scope: 'project', sourceVersion: version,
      inventoryDigest: packageInventoryDigest('cursor-plugin', inventory),
      profileId: profileSelection && (profileSelection.profileId || profileSelection.id) || 'surface-default',
      selectedStableIds: profileSelection && profileSelection.selectedStableIds || installationSelectedIds,
      supportClosure: profileSelection && profileSelection.dependencyClosure,
      ownedRoots: ['plugins/dhpk-cursor'],
    }) } : {}),
    ...(skillProjection.sharedSkills.concat(skillProjection.overlaySkills).some((skill) => skill.usage) ? {
      usageSchema: 'dhpk.skill-usage.v1',
      usage: Object.fromEntries(skillProjection.sharedSkills.concat(skillProjection.overlaySkills)
        .filter((skill) => skill.usage).map((skill) => [skill.id, skill.usage])),
      usageFingerprints: Object.fromEntries(skillProjection.sharedSkills.concat(skillProjection.overlaySkills)
        .filter((skill) => skill.usage).map((skill) => [skill.id, skillProjectionMetadata(skill, { inventoryRevision }).usageFingerprint])),
    } : {}),
    ...(ownershipFingerprint !== undefined ? { externalSkillPackagesFingerprint: ownershipFingerprint } : {}),
    consumer: { status: 'NOT_RUN', reason: 'Cursor client consumer probe is separate from structural generation.' },
    ...(profileSelection ? {
      profileId: profileSelection.profileId || profileSelection.id,
      selectedStableIds: profileSelection.selectedStableIds,
      canonicalSelectedStableIds: profileSelection.selectedStableIds,
      emittedStableIds: profileSelection.emittedStableIds || profileSelection.selectedStableIds,
      compatibilityMode: profileSelection.compatibilityMode || profileSelection.mode || null,
      selectionPolicyVersion: profileSelection.selectionPolicyVersion || null,
      selectionFingerprint: profileSelection.selectionFingerprint || null,
      surfaceSelectionFingerprint: profileSelection.surfaceSelectionFingerprint || null,
    } : {}),
    ...(profileSelection && profileSelection.selectionMode === 'standalone' ? {
      selectionMode: 'standalone',
      requestedStableIds: profileSelection.requestedStableIds || [],
      dependencyClosure: profileSelection.dependencyClosure || null,
      unavailableCapabilities: profileSelection.unavailableCapabilities || [],
    } : {}),
  };
  const receiptText = serializePackageReceipt('cursor-plugin', { provenance, fingerprints });
  const fingerprintsOutput = { source: 'generated/fingerprints.json', destination: 'fingerprints.json', content: Buffer.from(receiptText.fingerprints), mode: 0o644 };
  const provenanceOutput = { source: 'generated/provenance.json', destination: 'provenance.json', content: Buffer.from(receiptText.provenance), mode: 0o644 };
  traversalBudget.accountBytes(fingerprintsOutput.content.byteLength, fingerprintsOutput.destination);
  traversalBudget.accountBytes(provenanceOutput.content.byteLength, provenanceOutput.destination);
  files.push(fingerprintsOutput);
  files.push(provenanceOutput);
  for (const [destination, content] of Object.entries(cursorReadmeContents())) {
    const output = { source: `generated/${destination}`, destination, content: Buffer.from(content), mode: 0o644 };
    traversalBudget.accountBytes(output.content.byteLength, output.destination);
    files.push(output);
  }
  return {
    files,
    manifest,
    marketplace,
    selectedSkillIds: [...selectedIds].sort(),
    selectedSkillNames: [...selectedNames].sort(),
    skippedSkills: provenance.skippedSkills,
    fingerprints,
    provenance,
    traversalBudget,
    selection: selection && selection.ok ? selection.value : null,
  };
}

function compileCursorPackage({
  inventory,
  root,
  outDir,
  name = 'dhpk-cursor',
  version = '0.0.0',
  sourceCommit = 'unknown',
  generatorVersion = GENERATOR_VERSION,
  variables = null,
  traversalOptions = {},
  selectionMode = 'compiler',
  profileSelection = null,
  publication = null,
} = {}) {
  if (!inventory || typeof inventory !== 'object') throw new Error('Cursor package inventory is required');
  if (!root || !outDir) throw new Error('Cursor package root and outDir are required');
  const resolvedRoot = path.resolve(root);
  const resolvedOut = path.resolve(outDir);
  ensurePhysicalDirectory(resolvedRoot, 'canonical root');
  assertProjectionDestination(resolvedRoot, resolvedOut, 'Cursor Plugin');
  const inventoryRevision = resolveInventoryRevision(inventory);
  const ownershipFingerprint = Object.prototype.hasOwnProperty.call(inventory, 'external_skill_packages')
    ? externalSkillPackagesFingerprint(inventory.external_skill_packages)
    : undefined;
  const projection = buildCursorProjection({ inventory, root: resolvedRoot, name, version, sourceCommit, generatorVersion, variables, traversalOptions, selectionMode, profileSelection, publication });
  const entries = projection.files.map((file) => ({
      stableId: `cursor:${file.destination}`,
      source: file.source,
      destination: file.destination,
      owner: SURFACE_OWNERS['cursor-plugin'],
      transform: { id: 'cursor-native-render', version: generatorVersion },
      // The receipt carries the compiled plan identity.  Exclude only that
      // receipt's own bytes from the plan input to avoid a self-referential
      // fingerprint; the store still validates its destination, mode, and
      // staged physical output.
      expectedFingerprint: file.destination === 'provenance.json'
        ? null
        : sha256Hex(file.content),
      mode: file.mode,
      symlinkPolicy: 'forbid',
      ...skillEntryFields(file),
  }));
  // First inventory skill whose id equals either identifier (same pick as a
  // linear find), via a first-wins index built once.
  const skillIndexById = new Map();
  (inventory.skills || []).forEach((candidate, index) => {
    if (!skillIndexById.has(candidate.id)) skillIndexById.set(candidate.id, index);
  });
  const inventorySkillAt = (stableId, skillId) => {
    const indexes = [skillIndexById.get(stableId), skillIndexById.get(skillId)].filter((index) => index !== undefined);
    return indexes.length > 0 ? inventory.skills[Math.min(...indexes)] : undefined;
  };
  const compiled = compileDistribution({
      internalCharacterization: Boolean(projection.provenance.marketplacePublication)
        || (selectionMode !== 'legacy' && (!projection.selection || !projection.selection.selectionPolicy)),
      surface: 'cursor-plugin',
      compilerVersion: `cursor-${generatorVersion}`,
      inventoryFingerprint: packageInventoryDigest('cursor-plugin', inventory),
      inventoryRevision,
      ...(ownershipFingerprint !== undefined ? { externalSkillPackagesFingerprint: ownershipFingerprint } : {}),
      // Plan identity is a contract identity, not a host-specific temp path.
      ownershipRoot: 'plugins/dhpk-cursor',
      entries,
      selectedStableIds: !projection.provenance.marketplacePublication && projection.selection && projection.selection.selectionPolicy
        ? projection.selection.selectedStableIds
        : undefined,
      selectionPolicy: !projection.provenance.marketplacePublication && projection.selection && projection.selection.selectionPolicy
        ? projection.selection.selectionPolicy
        : undefined,
      selectionEntries: projection.selection && projection.selection.selectionPolicy
        ? (projection.selection.selectionEntries || projection.selection.entries).map((entry) => {
          const skill = inventorySkillAt(entry.stableId, entry.skillId);
          return skill ? {
            ...entry,
            ...skillProjectionMetadata(skill, {
              transform: entry.transform,
              owner: SURFACE_OWNERS['cursor-plugin'],
              inventoryRevision,
              ...(ownershipFingerprint !== undefined ? { externalSkillPackagesFingerprint: ownershipFingerprint } : {}),
            }),
          } : entry;
        })
        : undefined,
      profileSelection,
      selectionFingerprint: profileSelection && profileSelection.selectionFingerprint,
      surfaceSelectionFingerprint: profileSelection && profileSelection.surfaceSelectionFingerprint,
  });
  if (!compiled.ok) throw new Error(compiled.error.message);
  projection.provenance.planFingerprint = compiled.value.planFingerprint;
  const provenanceOutput = projection.files.find((file) => file.destination === 'provenance.json');
  if (provenanceOutput) {
    const nextContent = Buffer.from(serializePackageReceipt('cursor-plugin', { provenance: projection.provenance, fingerprints: projection.fingerprints }).provenance);
    if (nextContent.byteLength > provenanceOutput.content.byteLength) {
      // The initial receipt was budgeted during projection. Charge only the
      // additional bytes introduced by the compiler-bound plan fingerprint.
      projection.traversalBudget?.accountBytes(nextContent.byteLength - provenanceOutput.content.byteLength, provenanceOutput.destination);
    }
    provenanceOutput.content = nextContent;
  }
  const adapter = hostPackageAdapter({
    surface: 'cursor-plugin',
    version: generatorVersion,
    renderOutputs: () => projection.files.slice().sort((left, right) => left.destination.localeCompare(right.destination)).map((file) => ({
      ...file,
      stableId: `cursor:${file.destination}`,
    })),
    metadata: {
      manifest: projection.manifest,
      marketplace: projection.marketplace,
      skillIds: projection.selectedSkillIds,
      skillNames: projection.selectedSkillNames,
      skippedSkills: projection.skippedSkills,
      fingerprints: projection.fingerprints,
      provenance: projection.provenance,
    },
    validateStage: (stageRoot, rendered) => {
      const validation = validateCursorPackage({
        packageRoot: stageRoot,
        expectedManifestName: rendered.metadata.manifest.name,
        inventory,
      });
      if (!validation.ok) throw new Error(`generated Cursor Plugin failed validation: ${validation.errors.join('; ')}`);
    },
  });
  return {
    plan: compiled.value,
    adapter,
    manifest: projection.manifest,
    marketplace: projection.marketplace,
    selectedSkillIds: projection.selectedSkillIds,
    selectedSkillNames: projection.selectedSkillNames,
    skillIds: projection.selectedSkillIds,
    skillNames: projection.selectedSkillNames,
    sharedSkillIds: projection.provenance.sharedSkillIds,
    sharedSkillNames: projection.provenance.sharedSkillNames,
    sharedSkillSurface: projection.provenance.sharedSkillSurface,
    skippedSkills: projection.skippedSkills,
    fingerprints: projection.fingerprints,
    provenance: projection.provenance,
  };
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

function verifiedSandboxExecutable(name, pathValue = process.env.PATH) {
  const directories = [...new Set([
    ...String(pathValue || '').split(path.delimiter),
  ].filter(Boolean))];
  for (const directoryValue of directories) {
    try {
      const directory = fs.realpathSync(path.resolve(directoryValue));
      if (!fs.statSync(directory).isDirectory()) continue;
      const lexical = path.join(directory, name);
      const lexicalStat = fs.lstatSync(lexical);
      // A PATH entry is not a trust boundary: reject symlinks and regular
      // files owned by a user-writable directory before executing them.
      if (lexicalStat.isSymbolicLink() || !lexicalStat.isFile() || !(lexicalStat.mode & 0o111)) continue;
      const resolved = fs.realpathSync(lexical);
      if (resolved !== lexical) continue;
      const resolvedStat = fs.statSync(resolved);
      if (!resolvedStat.isFile() || !(resolvedStat.mode & 0o111)) continue;
      if (process.platform === 'linux') {
        if (resolvedStat.uid !== 0) continue;
        let parent = path.dirname(resolved);
        let trustedParents = true;
        while (true) {
          const parentStat = fs.statSync(parent);
          if (parentStat.uid !== 0 || (parentStat.mode & 0o022)) {
            trustedParents = false;
            break;
          }
          if (parent === '/') break;
          parent = path.dirname(parent);
        }
        if (!trustedParents) continue;
      }
      return resolved;
    } catch (_) {
      // The candidate may be absent, inaccessible, or invalid; continue to
      // the next trusted PATH entry.
    }
  }
  return null;
}

function bubblewrapPrefix(networkMode) {
  const prefix = [
    '--ro-bind', '/', '/',
    ...MASKED_SANDBOX_ROOTS
      .filter((root) => fs.existsSync(root))
      .flatMap((root) => ['--tmpfs', root]),
    '--dev', '/dev',
    '--proc', '/proc',
  ];
  if (networkMode === 'shared') {
    prefix.push('--unshare-user', '--unshare-all', '--share-net', '--die-with-parent');
  } else {
    prefix.push('--unshare-net', '--die-with-parent');
  }
  return prefix;
}

function sandboxPreflight(command, args, pathValue) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    env: { PATH: pathValue || '/usr/local/bin:/usr/bin:/bin' },
    timeout: SANDBOX_PREFLIGHT_TIMEOUT_MS,
    maxBuffer: 4096,
    killSignal: 'SIGKILL',
  });
}

function networkSandboxProbe(pathValue = process.env.PATH, networkMode = 'disabled', _requireFilesystemIsolation = false) {
  if (process.platform !== 'linux') return false;
  if (!['disabled', 'shared'].includes(networkMode)) return null;
  // Bubblewrap is required for every consumer route because unshare(2) only
  // changes the network namespace and cannot apply the masked read-only
  // filesystem/private-path contract. Keep the root read-only and preflight
  // the exact requested network shape before accepting this backend.
  const bwrap = verifiedSandboxExecutable('bwrap', pathValue);
  if (!bwrap) return null;
  const prefix = bubblewrapPrefix(networkMode);
  const result = sandboxPreflight(bwrap, [...prefix, '--', 'true'], pathValue);
  if (!result.error && result.status === 0) {
    return {
      command: bwrap,
      prefix,
    };
  }
  return null;
}

function existingAbsolutePaths(values) {
  return [...new Set(values.filter((value) => (
    typeof value === 'string' && path.isAbsolute(value) && fs.existsSync(value)
  )))];
}

function safeWritablePaths(values, privateRoot = null) {
  const paths = existingAbsolutePaths(values);
  if (!privateRoot) return paths;
  // privateRoot is commonly os.tmpdir(), which on macOS returns the /var
  // alias rather than its /private/var realpath. Canonicalize it here so a
  // genuinely-contained writable path (already realpath'd below) is not
  // misclassified as outside the boundary (issue #436).
  let root;
  try {
    root = fs.realpathSync(path.resolve(privateRoot));
  } catch (_) {
    return null;
  }
  const rootPrefix = `${root}${path.sep}`;
  for (const value of paths) {
    try {
      const lexical = path.resolve(value);
      const lexicalStat = fs.lstatSync(lexical);
      if (lexicalStat.isSymbolicLink() || !lexicalStat.isDirectory() || (lexicalStat.mode & 0o022)) return null;
      const resolved = fs.realpathSync(lexical);
      if (resolved !== lexical || !resolved.startsWith(rootPrefix)) return null;
    } catch (_) {
      return null;
    }
  }
  return paths;
}

function sandboxClientBindArguments(command) {
  let resolved;
  try { resolved = fs.realpathSync(command); } catch (_) { return null; }
  const homeRoots = ['/home', '/root'];
  for (const root of homeRoots) {
    if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) continue;
    const relative = path.relative(root, resolved);
    const owner = relative.split(path.sep)[0];
    if (!owner || owner === '..') return null;
    const ownerHome = path.join(root, owner);
    const brewRoot = path.join(ownerHome, '.linuxbrew');
    if (!resolved.startsWith(`${ownerHome}${path.sep}`)) return null;
    // The home tree is masked before this bind is applied. Rebinding the
    // entire ~/.local root would reopen unrelated user data (for example
    // ~/.local/share/opencode), so bind only the physical directory containing
    // the resolved executable. Homebrew's self-contained prefix is a runtime
    // tree whose binaries use absolute sibling libraries, so it remains the
    // narrowest usable prefix for that layout.
    const executableDirectory = path.dirname(resolved);
    const relativeDirectory = path.relative(ownerHome, executableDirectory);
    if (!relativeDirectory || relativeDirectory === '.local') return null;
    const sensitiveHomeRoots = ['.config', '.ssh', '.gnupg', '.aws', '.azure', '.kube'];
    if (sensitiveHomeRoots.some((name) => relativeDirectory === name || relativeDirectory.startsWith(`${name}${path.sep}`))) return null;
    const bindRoot = resolved.startsWith(`${brewRoot}${path.sep}`) ? brewRoot : executableDirectory;
    try {
      const directoryStat = fs.lstatSync(bindRoot);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return null;
      if (fs.realpathSync(bindRoot) !== bindRoot) return null;
      if (bindRoot !== brewRoot) {
        const symlinks = findSymlinks(bindRoot, { maxEntries: 20_000 });
        if (symlinks.some((link) => {
          // A broken link is just as unsafe as an escaping link: the bind
          // tree must be a complete, physical runtime tree before it enters
          // the namespace.
          try { return !fs.realpathSync(link).startsWith(`${bindRoot}${path.sep}`); } catch (_) { return true; }
        })) return null;
      }
    } catch (_) { return null; }
    return ['--ro-bind', bindRoot, bindRoot];
  }
  return [];
}

function sandboxInvocation(sandbox, command, args, writablePaths = [], privateRoot = null) {
  const safePaths = safeWritablePaths(writablePaths, privateRoot);
  if (!safePaths) return null;
  if (path.basename(sandbox.command).replace(/\.exe$/i, '') === 'unshare') {
    return [sandbox.command, [...sandbox.prefix, command, ...args]];
  }
  const clientBinds = sandboxClientBindArguments(command);
  if (!clientBinds || !safePaths) return null;
  const bindArgs = safePaths.flatMap((directory) => ['--bind', directory, directory]);
  let commandForNamespace = command;
  try {
    const resolved = fs.realpathSync(command);
    if (resolved !== command && /^\/(?:home|root)\//.test(resolved)) commandForNamespace = resolved;
  } catch (_) {
    return null;
  }
  return [sandbox.command, [...sandbox.prefix, ...clientBinds, ...bindArgs, '--', commandForNamespace, ...args]];
}

module.exports = {
  CURSOR_SECRET_PATTERNS: SECRET_PATTERNS,
  GENERATOR_VERSION,
  cursorSkillProjection,
  compileCursorPackage,
  validateCursorPackage,
  assertPhysicalPackageRoot,
  fingerprintDir,
  fingerprintPath,
  networkSandboxProbe,
  sandboxInvocation,
};
