'use strict';

// Deterministic Cursor Plugin projection.
//
// The canonical Claude tree remains the authoring source.  This module emits a
// physical Cursor package with Cursor-owned frontmatter and paths; it never
// creates symlink projections and it deliberately keeps Codex/Claude policy
// fields out of Cursor documents.  The generated package is an interoperability
// artifact.  cursor-package-validator.js checks its structure.

const fs = require('node:fs');
const path = require('node:path');
const {
  RECEIPT_SCHEMA,
  SURFACE_OWNERS,
  resolveGeneratedFromTree,
  createInstallationReceiptIdentity,
  packageInventoryDigest,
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
const { serializePortableSkillMetadata } = require('./portable-skill-metadata');
const { compileDistribution } = require('./distribution-compiler');
const { hostPackageAdapter, skillEntryFields } = require('./host-package-pipeline');
const { sanitizeMarkdownLinks } = require('./markdown-link-sanitizer');
const { bindSurfaceSelection } = require('./capability-bundle-selection');
const { runtimeSupportSkillIds } = require('./internal-runtime-skills');
const { RULE_ACTIVATION_MAP, canonicalRulePath, isMaintainerOnlyRule } = require('./rule-activation-map');
const { collectStandalonePackageAssets, collectNativeAgentTrapAssets } = require('./standalone-package-assets');
const { rewriteCursorNativeSupportBody } = require('./native-agent-support');
const {
  CURSOR_HOOK_EVENTS,
  COMPONENT_EXTENSIONS,
  NAME_PATTERN,
  SAFE_COMMAND_PATH,
  isSafeRelativePath,
  listComponentFiles,
  parseFrontmatter,
  resolveContained,
  stripLeadingDotSlash,
  validateCursorPackage,
} = require('./cursor-package-validator');
const { compileMarketplaceSkillContent } = require('./marketplace-skill-content');
const { loadMarketplaceHostPublication } = require('./marketplace-host-publication');
const {
  createTraversalBudget,
  readDirectoryEntries,
  lstatOrNull,
  isInside,
  assertProjectionDestination,
  ensurePhysicalDirectory,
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

module.exports = {
  GENERATOR_VERSION,
  cursorSkillProjection,
  compileCursorPackage, // dhpk:unused-export-ok test fixture until the compilers are deleted (approved by paul, expires 2027-02-28)
  fingerprintDir,
  fingerprintPath,
};
