'use strict';

// Relocatable project projection publisher. The compiler owns selection and
// this module owns only the filesystem adapter: it stages a complete candidate
// through ProjectionArtifactStore, then reconciles receipt-owned paths into an
// external consumer project without replacing foreign content.

const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { parseFrontmatter } = require('./agent-frontmatter');
const {
  TREE_FINGERPRINT_ALGORITHM,
  requireTreeMerkle,
  sha256Hex,
  treeFingerprint,
  canonicalJson: stableStringify,
} = require('./content-fingerprint');
const {
  compileProjectAgentProjection,
  materializeDistribution,
} = require('./distribution-compiler');
const {
  createDistributionPlan,
  fingerprint,
} = require('./distribution-projection-contract');
const { ProjectionArtifactStore, safeRelative, safeLinkTarget, inside } = require('./projection-artifact-store');
const { containsSecret } = require('./secret-patterns');
const {
  serializePortableSkillMetadata,
  validatePortableSkillMetadata,
} = require('./portable-skill-metadata');
const {
  createTraversalBudget, readDirectoryEntries, lstatOrNull, classifyClaudeSkillsLink,
} = require('./bounded-filesystem');
const skillsAlias = require('./claude-skills-alias');
const journalCore = require('./projection-journal');
const { LEGACY_JOURNAL_RECOVERY_RELEASE } = journalCore;

const {
  ProjectionJournal,
  SimulatedCrash,
  isSimulatedCrash,
  recordTransientDirectory,
  recordRemoveEmptyDirectories,
  validateJournalRecords,
  recoverJournal,
} = journalCore;
const { resolveStandaloneSkillDependencies } = require('./standalone-skill-dependencies');
const {
  createProjectAgentProviderAdapters,
  CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT,
  CURSOR_PROJECT_DISCOVERY_DESTINATION_ROOT,
  CODEX_PROJECT_DISCOVERY_DESTINATION_ROOT,
  renderAgyDirectFile,
} = require('./shared-projection-bindings');
const {
  DIRECT_SHAPE,
  NATIVE_LINK_SHAPE,
  applyHostSelections,
  restorePreservedHostBindings,
  selectedAdapterEntries,
  planClaudePluginWithdrawals,
  validateClaudePluginProvision,
  stampDiscoveryHost,
  validateLegacyUnboundFlag,
  validateReceiptBindingState,
  validateReceiptBindings: validateHostReceiptBindings,
} = require('./shared-projection-bindings');
const PROJECT_RECEIPT_SCHEMA = 'dhpk.project-agent-projection-receipt.v3';
const PREVIOUS_PROJECT_RECEIPT_SCHEMA = 'dhpk.project-agent-projection-receipt.v2';
const LEGACY_PROJECT_RECEIPT_SCHEMA = 'dhpk.project-agent-projection-receipt.v1';
const PROJECT_ROLLBACK_SCHEMA = 'dhpk.project-agent-projection-rollback.v2';
const LEGACY_PROJECT_ROLLBACK_SCHEMA = 'dhpk.project-agent-projection-rollback.v1';
const PROJECT_TRANSACTION_SCHEMA = 'dhpk.project-agent-projection-transaction.v3';
// v1/v2 journals tracked progress with flags. dhpk 0.71.0 is the last release
// that recovers them (projection-journal REQ-9); this release fails closed.
const FLAG_TRANSACTION_SCHEMAS = Object.freeze([
  'dhpk.project-agent-projection-transaction.v1',
  'dhpk.project-agent-projection-transaction.v2',
]);
const FLAG_TRANSACTION_RECOVERY_RELEASE = '0.71.0';
const GENERATOR_VERSION = '2.1.0';
// Only the current generator's receipts are read (OpenSpec
// remove-legacy-tree-fingerprints, design D3/Q17).
const ACCEPTED_GENERATOR_VERSIONS = Object.freeze([GENERATOR_VERSION]);
const LEGACY_MANIFEST_NAME = '.dhpk-projection.json';
// Receipt-less project manifests written by these generators can be adopted.
const PROJECT_PROJECTION_MANIFEST_GENERATORS = Object.freeze(['2.0.0', GENERATOR_VERSION]);
const CLAUDE_ARTIFACT_ROOT = '.dhpk-claude-sibling';
const CLAUDE_MANAGED_ROOT_NAME = 'claude-skills';
const SAFE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, clone(value[key])]));
  }
  return value;
}

function fail(code, message, details = {}) {
  const error = new Error(message);
  error.projectionCode = code;
  error.projectionDetails = details;
  return error;
}

function portableSkillContent(content, label) {
  const result = serializePortableSkillMetadata(content);
  if (!result || result.ok !== true || typeof result.output !== 'string') {
    const details = result && Array.isArray(result.errors) ? result.errors.join('; ') : 'metadata transform failed';
    throw fail('INVALID_PORTABLE_METADATA', `${label}: ${details}`);
  }
  return result.output;
}

// Path-safety predicates are shared with the build-time artifact store; this
// module keeps its own error codes and messages around them.
function isInside(parent, candidate) {
  return inside(path.resolve(parent), path.resolve(candidate));
}

function assertSafeRelative(relative, label) {
  if (!safeRelative(relative)) {
    throw fail('UNSAFE_PATH', `${label} must be a normalized relative path`, { paths: [relative] });
  }
  return relative;
}

function assertPhysicalAncestors(candidate, label, boundary = null) {
  const resolvedCandidate = path.resolve(candidate);
  let current = resolvedCandidate;
  const stop = boundary ? path.resolve(boundary) : null;
  while (true) {
    const stat = lstatOrNull(current);
    if (stat && stat.isSymbolicLink()) {
      const recovery = 'preserve the symlink and its target; do not remove a conflicting skill symlink as a standalone recovery step for receipt-owned content; restore physical files matching the current receipt fingerprints before retrying; see docs/platform-installation.md#recover-receipt-owned-shared-skills';
      const message = current === resolvedCandidate
        ? `${label} is a symlink at candidate path: ${current}; ${recovery}`
        : `${label} has a symlinked ancestor: ${current}; ${recovery}`;
      throw fail('UNSAFE_PATH', message, { paths: [current] });
    }
    if (stop && current === stop) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function ensureDirectory(directory, label, boundary = null) {
  const resolved = path.resolve(directory);
  const existing = lstatOrNull(resolved);
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
    throw fail('UNSAFE_PATH', `${label} must be a physical directory: ${resolved}`, { paths: [resolved] });
  }
  if (!existing) fs.mkdirSync(resolved, { recursive: true });
  assertPhysicalAncestors(resolved, label, boundary);
  return resolved;
}

function pathIn(root, relative, label = 'projection path') {
  assertSafeRelative(relative, label);
  const candidate = path.resolve(root, relative);
  if (!isInside(root, candidate)) throw fail('PATH_ESCAPE', `${label} escapes its root: ${relative}`, { paths: [relative] });
  assertPhysicalAncestors(candidate, label, root);
  return candidate;
}

function assertSafeLinkTarget(target, label) {
  if (!safeLinkTarget(target)) {
    throw fail('UNSAFE_PATH', `${label} must be a normalized relative symlink target`, { paths: [target] });
  }
  return target;
}

// Any resolution failure falls through to assertPhysicalAncestors, which
// still refuses the symlink with the generic UNSAFE_PATH error.
function realpathOrNull(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

// A consumer may alias a whole Host skill directory (for example
// `.claude/skills -> ../.agents/skills`). Per-skill bindings written through
// that alias would land inside the managed artifact, so the alias stays
// refused; this only replaces the generic symlink error with remediation.
function assertNotManagedRootAlias(roots, directory, label) {
  const stat = lstatOrNull(directory);
  if (!stat || !stat.isSymbolicLink()) return;
  const aliasTarget = realpathOrNull(directory);
  const managedTargets = [roots.managedRoot, roots.claudeManagedRoot]
    .map((root) => realpathOrNull(root))
    .filter(Boolean);
  if (!aliasTarget || !managedTargets.includes(aliasTarget)) return;
  const relativeDirectory = path.relative(roots.projectRoot, directory).split(path.sep).join('/');
  const host = /^\.([a-z]+)\/skills$/.exec(relativeDirectory);
  const omit = host ? `omit --host ${host[1]}` : 'omit the Host that binds this directory';
  throw fail('MANAGED_ROOT_ALIAS', `${label} parent ${relativeDirectory} is a directory symlink to a managed skill root `
    + `${roots.config.managed_root}; the alias already exposes every projected skill, so ${omit}, or replace the symlink `
    + 'with a physical directory so dhpk can own per-skill bindings', { paths: [directory] });
}

function bindingDestinationIn(roots, relative, label = 'projection binding path') {
  assertSafeRelative(relative, label);
  const candidate = path.resolve(roots.projectRoot, relative);
  if (!isInside(roots.projectRoot, candidate)) throw fail('PATH_ESCAPE', `${label} escapes the project root: ${relative}`, { paths: [relative] });
  // The final component may intentionally be a symlink. Only its ancestors
  // must remain physical so the binding cannot redirect a project path.
  assertNotManagedRootAlias(roots, path.dirname(candidate), label);
  assertPhysicalAncestors(path.dirname(candidate), label, roots.projectRoot);
  return candidate;
}

function bindingTargetIn(roots, binding, label = 'projection binding', { allowClaudeRoot = false } = {}) {
  const destination = bindingDestinationIn(roots, binding.path, `${label} path`);
  const target = assertSafeLinkTarget(binding.target, `${label} target`);
  const resolvedTarget = path.resolve(path.dirname(destination), target);
  const allowedRoot = isInside(roots.managedRoot, resolvedTarget)
    || (allowClaudeRoot && binding.hostId === 'claude' && isInside(roots.claudeManagedRoot, resolvedTarget));
  if (!isInside(roots.projectRoot, resolvedTarget) || !allowedRoot) {
    throw fail('PATH_ESCAPE', `${label} target must resolve inside a receipt-owned project artifact: ${binding.target}`, {
      paths: [binding.path, binding.target],
    });
  }
  assertPhysicalAncestors(resolvedTarget, `${label} target`, roots.projectRoot);
  return { destination, target, resolvedTarget };
}

function allBindingsInScope() {
  return true;
}

function normalizeBindingPaths(bindingPaths, roots, label = 'project projection binding paths', { allowClaudeRoot = false, bindingScope = allBindingsInScope } = {}) {
  if (bindingPaths === undefined || bindingPaths === null) return {};
  if (!bindingPaths || typeof bindingPaths !== 'object' || Array.isArray(bindingPaths)) {
    throw fail('INVALID_RECEIPT', `${label} must be an object`);
  }
  const normalized = {};
  const seen = new Set();
  for (const hostId of Object.keys(bindingPaths).sort()) {
    const entries = bindingPaths[hostId];
    if (!Array.isArray(entries)) throw fail('INVALID_RECEIPT', `${label} for '${hostId}' must be an array`);
    normalized[hostId] = entries.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || typeof entry.path !== 'string' || typeof entry.target !== 'string') {
        throw fail('INVALID_RECEIPT', `${label} for '${hostId}' contains an invalid entry`);
      }
      const value = { path: entry.path, target: entry.target };
      if (!bindingScope(value.path)) {
        assertSafeRelative(value.path, `${label} '${hostId}'`);
        assertSafeLinkTarget(value.target, `${label} '${hostId}' target`);
      } else {
        bindingTargetIn(roots, { ...value, hostId }, `${label} '${hostId}'`, { allowClaudeRoot });
      }
      if (seen.has(value.path)) throw fail('INVALID_RECEIPT', `${label} contains a duplicate path: ${value.path}`, { paths: [value.path] });
      seen.add(value.path);
      return value;
    }).sort((left, right) => left.path.localeCompare(right.path));
  }
  return normalized;
}

function flattenBindingPaths(bindingPaths) {
  return Object.keys(bindingPaths || {}).sort().flatMap((hostId) => (bindingPaths[hostId] || []).map((entry) => ({
    hostId,
    path: entry.path,
    target: entry.target,
  })));
}

function validateReceiptBindings(receipt, roots, { allowLegacyClaudeDiscovery = false, bindingScope = allBindingsInScope } = {}) {
  try {
    validateLegacyUnboundFlag(receipt);
  } catch (error) {
    throw fail('INVALID_RECEIPT', error.message);
  }
  const bindingPaths = normalizeBindingPaths(receipt.bindingPaths || {}, roots, 'project projection binding paths', {
    allowClaudeRoot: receipt.schema === PROJECT_RECEIPT_SCHEMA,
    bindingScope,
  });
  let legacyUnbound;
  try {
    legacyUnbound = validateReceiptBindingState(receipt, bindingPaths);
  } catch (error) {
    throw fail('INVALID_RECEIPT', error.message);
  }
  if (legacyUnbound) return bindingPaths;

  try {
    // 舊版跨 Host 更新曾留下 v3 receipt 卻仍指向 portable root；只在生命週期
    // 讀取時驗證這個精確舊形狀，保留原始所有權與 fingerprint 供安全重綁。
    const legacyClaudeDiscovery = allowLegacyClaudeDiscovery
      && receipt.schema === PROJECT_RECEIPT_SCHEMA
      && receipt.hostBindings.claude
      && receipt.hostBindings.claude.discovery
      && receipt.hostBindings.claude.discovery.sourceRoot === roots.config.managed_root;
    validateClaudePluginProvision(receipt);
    const providers = createProjectAgentProviderAdapters(receipt.hostBindings, {
      entries: receipt.entries.map((entry) => ({ stableId: entry.stableId, name: entry.name, discoveryVisible: entry.discoveryVisible, claudePluginProvided: entry.claudePluginProvided })),
      claudeSourceRoot: receipt.schema === PROJECT_RECEIPT_SCHEMA && !legacyClaudeDiscovery
        ? roots.claudeManagedRootRelative
        : roots.config.managed_root,
      portableSourceRoot: roots.config.managed_root,
    });
    validateHostReceiptBindings(receipt, providers, bindingPaths);
  } catch (error) {
    throw fail('INVALID_RECEIPT', error.message);
  }
  return bindingPaths;
}

function safeName(value, label) {
  if (typeof value !== 'string' || !SAFE_NAME.test(value)) throw fail('INVALID_PROJECT_ENTRY', `${label} must be a kebab-case public name: ${value}`);
  return value;
}

function readPhysicalFile(filePath, label, budget = createTraversalBudget()) {
  const stat = lstatOrNull(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw fail('UNSAFE_SOURCE', `${label} must be a regular non-symlink file: ${filePath}`);
  return budget.readFile(filePath, stat, label);
}

function collectFiles(directory, relative = '', budget = createTraversalBudget()) {
  const depth = relative ? relative.split('/').length : 0;
  const realDirectory = budget.enterDirectory(directory, depth);
  try {
    const files = [];
    for (const entry of readDirectoryEntries(directory, { budget, sort: true, localeSort: true })) {
      if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
      const child = path.join(directory, entry.name);
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw fail('UNSAFE_SOURCE', `canonical source contains a symlink: ${child}`, { paths: [childRelative] });
      if (entry.isDirectory()) files.push(...collectFiles(child, childRelative, budget));
      else if (entry.isFile()) files.push({ absolute: child, relative: childRelative });
      else throw fail('UNSAFE_SOURCE', `canonical source contains an unsupported entry: ${child}`, { paths: [childRelative] });
    }
    return files;
  } finally {
    budget.leaveDirectory(realDirectory);
  }
}

function validateLogicalFiles(sourceFiles, label) {
  const files = [...sourceFiles];
  const seen = new Set();
  for (const file of files) {
    assertSafeRelative(file.relative, `${label} file`);
    if (seen.has(file.relative)) {
      throw fail('DUPLICATE_OUTPUT', `${label} has a duplicate logical file: ${file.relative}`, { paths: [file.relative] });
    }
    seen.add(file.relative);
  }
  const sorted = files.sort((left, right) => left.relative.localeCompare(right.relative));
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1].relative;
    const current = sorted[index].relative;
    if (current.startsWith(`${previous}/`)) {
      throw fail('DUPLICATE_OUTPUT', `${label} has a file-prefix collision: ${previous} and ${current}`, { paths: [previous, current] });
    }
  }
  return sorted;
}

function sourceManifest(sourceDirectory, dependencies = []) {
  const files = validateLogicalFiles([
    ...collectFiles(sourceDirectory),
    ...dependencies.map((dependency) => ({
      relative: dependency.relative,
      absolute: dependency.absolute,
      sourcePath: dependency.source,
    })),
  ], `skill '${path.basename(sourceDirectory)}'`);
  const manifest = [];
  const hashed = [];
  for (const file of files) {
    const content = readPhysicalFile(file.absolute, `canonical source file '${file.relative}'`);
    const fileDigest = sha256Hex(content);
    manifest.push({ path: file.relative, digest: fileDigest });
    hashed.push({ path: file.relative, content });
    if (containsSecret(content.toString('utf8'))) {
      throw fail('SECRET_DETECTED', `possible secret in canonical source: ${file.relative}`, { paths: [file.relative] });
    }
  }
  return {
    files,
    sourceFiles: manifest,
    sourceFingerprint: treeFingerprint(hashed.map((file) => ({ ...file, type: 'file' }))),
  };
}

function inventoryEntries(inventory) {
  return ['skill', 'module'].flatMap((entityKind) =>
    (Array.isArray(inventory && inventory[`${entityKind}s`]) ? inventory[`${entityKind}s`] : [])
      .filter((entry) => entry && typeof entry === 'object').map((entry) => ({ ...entry, entityKind, identityKey: `${entityKind}:${entry.id}` })));
}

function projectionConfig(inventory) {
  const config = inventory && (inventory.project_agent_projection || inventory.projectAgentProjection);
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw fail('INVALID_PROJECT_PROJECTION', 'inventory must declare project_agent_projection');
  }
  return config;
}

function resolveRoots({ sourceRoot = null, projectRoot, outDir, inventory, allowMissingSource = false }) {
  const config = projectionConfig(inventory);
  assertSafeRelative(config.managed_root, 'project projection managed_root');
  assertSafeRelative(config.receipt, 'project projection receipt');
  const source = sourceRoot ? path.resolve(sourceRoot) : null;
  if (!projectRoot && !outDir) throw fail('INVALID_PROJECT_ROOT', 'projectRoot or outDir is required for a relocatable projection');
  const project = path.resolve(projectRoot || path.resolve(outDir, '..', '..'));
  const managed = path.resolve(project, config.managed_root);
  if (outDir && path.resolve(outDir) !== managed) {
    throw fail('INVALID_PROJECT_ROOT', `outDir must match the inventory managed root: ${managed}`, { paths: [outDir, managed] });
  }
  const receipt = path.resolve(project, config.receipt);
  if (isInside(managed, receipt)) {
    throw fail('INVALID_PROJECT_ROOT', 'project projection receipt must be outside the managed root', { paths: [config.receipt, config.managed_root] });
  }
  if (source && (isInside(source, project) || isInside(project, source))) {
    throw fail('PROJECT_ROOT_OVERLAP', 'relocatable projectRoot must not overlap the canonical source checkout');
  }
  const projectStat = lstatOrNull(project);
  if (projectStat && (projectStat.isSymbolicLink() || !projectStat.isDirectory())) {
    throw fail('UNSAFE_PATH', `project root must be a physical directory: ${project}`, { paths: [project] });
  }
  if (projectStat) assertPhysicalAncestors(project, 'project root', project);
  if (source) {
    const sourceStat = lstatOrNull(source);
    if (!sourceStat && !allowMissingSource) {
      throw fail('UNSAFE_SOURCE', `canonical source root is missing: ${source}`, { paths: [source] });
    }
    if (sourceStat && (sourceStat.isSymbolicLink() || !sourceStat.isDirectory())) {
      throw fail('UNSAFE_SOURCE', `canonical source root must be a physical directory: ${source}`, { paths: [source] });
    }
    if (sourceStat) assertPhysicalAncestors(source, 'canonical source root', source);
  }
  const resolvedProjectRoot = project;
  const agentsRoot = path.dirname(managed);
  const claudeManagedRoot = path.join(agentsRoot, CLAUDE_MANAGED_ROOT_NAME);
  const claudeManagedRootRelative = path.relative(project, claudeManagedRoot).split(path.sep).join('/');
  assertSafeRelative(claudeManagedRootRelative, 'project Claude managed root');
  if (claudeManagedRoot === managed || isInside(managed, claudeManagedRoot) || isInside(claudeManagedRoot, managed)) {
    throw fail('INVALID_PROJECT_ROOT', 'project Claude and portable managed roots must be disjoint siblings');
  }
  const agentsStat = lstatOrNull(agentsRoot);
  if (agentsStat && (agentsStat.isSymbolicLink() || !agentsStat.isDirectory())) {
    throw fail('UNSAFE_PATH', `project agents root must be a physical directory: ${agentsRoot}`, { paths: [agentsRoot] });
  }
  assertPhysicalAncestors(agentsRoot, 'project agents root', resolvedProjectRoot);
  const claudeRootStat = lstatOrNull(claudeManagedRoot);
  if (claudeRootStat && (claudeRootStat.isSymbolicLink() || !claudeRootStat.isDirectory())) {
    throw fail('UNSAFE_PATH', `project Claude managed root must be a physical directory: ${claudeManagedRoot}`, { paths: [claudeManagedRoot] });
  }
  assertPhysicalAncestors(claudeManagedRoot, 'project Claude managed root', resolvedProjectRoot);
  const receiptParent = path.dirname(receipt);
  const receiptParentStat = lstatOrNull(receiptParent);
  if (receiptParentStat && (receiptParentStat.isSymbolicLink() || !receiptParentStat.isDirectory())) {
    throw fail('UNSAFE_PATH', `project receipt parent must be a physical directory: ${receiptParent}`, { paths: [receiptParent] });
  }
  assertPhysicalAncestors(receiptParent, 'project receipt parent', resolvedProjectRoot);
  return {
    sourceRoot: source,
    projectRoot: resolvedProjectRoot,
    agentsRoot,
    managedRoot: managed,
    claudeManagedRoot,
    claudeManagedRootRelative,
    receiptPath: receipt,
    config,
    inventory,
  };
}

function planValue(input) {
  if (input && input.ok === true && input.value) return input.value;
  return input;
}

function compilePlan({
  inventory,
  plan,
  profileId = 'portable-core',
  requestedHosts,
  selectedStableIds,
  declaredSelection,
}) {
  const supplied = planValue(plan);
  if (supplied && typeof supplied === 'object' && typeof supplied.planFingerprint === 'string') return supplied;
  const compiled = compileProjectAgentProjection({
    inventory,
    profileId,
    requestedHosts,
    selectedStableIds,
    declaredSelection,
  });
  if (!compiled.ok) throw fail(compiled.error.code, compiled.error.message, compiled.error.details || {});
  return compiled.value;
}

function planEntryMetadata(entry) {
  const metadata = {};
  for (const field of ['skillId', 'publicName', 'invocationClass', 'lifecycle', 'usageSchema', 'usage', 'usageFingerprint', 'provenance']) {
    if (entry[field] !== undefined) metadata[field] = clone(entry[field]);
  }
  return metadata;
}

function outputStableId(stableId, kind, relative) {
  return `${stableId}:${kind}:${relative}`;
}

function sourceEntryFor(planEntry, byId) {
  const source = byId.get(`${planEntry.entityKind || 'skill'}:${planEntry.stableId}`);
  if (!source) throw fail('PROJECT_ENTRY_MISSING', `compiled project entry is absent from inventory: ${planEntry.stableId}`, { stableIds: [planEntry.stableId] });
  return source;
}

// The descriptor is written only while an identity is withdrawn; a stale value
// brought in by a preserved binding is dropped so the receipt never claims more
// than the entries flag.
function stampClaudePluginProvision(hostBindings, descriptor) {
  if (!hostBindings.claude) return hostBindings;
  const { pluginProvision: _stale, ...claude } = hostBindings.claude;
  return { ...hostBindings, claude: descriptor ? { ...claude, pluginProvision: clone(descriptor) } : claude };
}

function nativeLinkShapeFrom(binding) {
  return binding && binding.bindingShape === DIRECT_SHAPE ? DIRECT_SHAPE : NATIVE_LINK_SHAPE;
}

function buildArtifactInputs({
  sourceRoot,
  inventory,
  plan,
  roots,
  cursorBinding = null,
  codexBinding = null,
  hostSelections = null,
  preserveHostBindings = null,
  preserveBindingPaths = null,
  claudeWithdrawal = null,
} = {}) {
  const byId = new Map(inventoryEntries(inventory).map((entry) => [entry.identityKey, entry]));
  const withdrawnIds = new Set(claudeWithdrawal ? claudeWithdrawal.withdrawnStableIds : []);
  const isWithdrawn = (planEntry) => planEntry.entityKind !== 'module' && withdrawnIds.has(planEntry.stableId);
  const adapterEntries = (plan.entries || []).map((planEntry) => {
    const sourceEntry = sourceEntryFor(planEntry, byId);
    const name = safeName(sourceEntry.name || sourceEntry.publicName || path.basename(sourceEntry.path), `inventory entry '${planEntry.stableId}' name`);
    return {
      stableId: planEntry.stableId,
      name,
      discoveryVisible: sourceEntry.discoveryVisible,
      ...(isWithdrawn(planEntry) ? { claudePluginProvided: true } : {}),
    };
  });
  const cursorShape = nativeLinkShapeFrom(cursorBinding);
  const codexShape = nativeLinkShapeFrom(codexBinding);
  let hostBindings = applyHostSelections(clone(plan.hostBindings || {}), hostSelections);
  hostBindings = restorePreservedHostBindings(hostBindings, preserveHostBindings);
  const providers = createProjectAgentProviderAdapters(hostBindings, {
    entries: adapterEntries,
    claudeSourceRoot: roots.claudeManagedRootRelative,
    portableSourceRoot: roots.config.managed_root,
    cursorBindingShape: cursorShape,
    codexBindingShape: codexShape,
  });
  const records = [];
  const receiptEntries = [];
  const sourceFingerprints = {};
  const usedDestinations = new Set();
  const usedPrefixes = new Set();
  const hasPortableDirectoryOutput = providers.directory.hosts.length > 0;
  const hasClaudeDirectoryOutput = providers.directory.hosts.includes('claude');

  const addRecord = ({ stableId, source, destination, content, transform, metadata = {}, sourceStableId = null, sourceFingerprint = null, mode = null, publicationRoot = 'managed' }) => {
    assertSafeRelative(destination, 'generated destination');
    if (!['managed', 'claude'].includes(publicationRoot)) throw fail('INVALID_OUTPUT_ROOT', `generated destination has an unsupported root: ${publicationRoot}`);
    const stagedDestination = publicationRoot === 'claude' ? `${CLAUDE_ARTIFACT_ROOT}/${destination}` : destination;
    const collisionKey = `${publicationRoot}:${destination}`;
    if (usedDestinations.has(collisionKey)) throw fail('DUPLICATE_OUTPUT', `generated destination is duplicated: ${destination}`, { paths: [destination] });
    if (usedPrefixes.has(collisionKey)) throw fail('DUPLICATE_OUTPUT', `generated destination has a file-prefix collision: ${destination}`, { paths: [destination] });
    const segments = destination.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const prefix = `${publicationRoot}:${segments.slice(0, index).join('/')}`;
      if (usedDestinations.has(prefix)) {
        throw fail('DUPLICATE_OUTPUT', `generated destination has a file-prefix collision: ${prefix} and ${destination}`, { paths: [prefix, destination] });
      }
    }
    usedDestinations.add(collisionKey);
    for (let index = 1; index < segments.length; index += 1) usedPrefixes.add(`${publicationRoot}:${segments.slice(0, index).join('/')}`);
    const value = {
      stableId,
      source,
      destination: stagedDestination,
      owner: plan.projectionOwner && plan.projectionOwner.owner || 'dhpk.project-agent-projection',
      transform: transform || { id: 'project-agent-generated', version: GENERATOR_VERSION },
      expectedFingerprint: sha256Hex(content),
      mode,
      symlinkPolicy: 'forbid',
      ...(sourceFingerprint ? { sourceFingerprint } : {}),
      ...metadata,
    };
    records.push({ value, content, sourceStableId, publicationRoot, relative: destination });
  };

  for (const planEntry of (plan.entries || []).slice().sort((left, right) => left.stableId.localeCompare(right.stableId))) {
    const sourceEntry = sourceEntryFor(planEntry, byId);
    const name = safeName(sourceEntry.name || sourceEntry.publicName || path.basename(sourceEntry.path), `inventory entry '${planEntry.stableId}' name`);
    if (typeof sourceEntry.path !== 'string' || !sourceEntry.path.startsWith('skills/')) {
      throw fail('UNSAFE_SOURCE', `project entry '${planEntry.stableId}' must use a canonical skills/ path`, { stableIds: [planEntry.stableId] });
    }
    const sourceDirectory = path.resolve(sourceRoot, sourceEntry.path);
    if (!isInside(path.join(sourceRoot, 'skills'), sourceDirectory) || path.basename(sourceDirectory) !== name) {
      throw fail('UNSAFE_SOURCE', `project entry '${planEntry.stableId}' has an unsafe canonical path`, { stableIds: [planEntry.stableId] });
    }
    assertPhysicalAncestors(sourceDirectory, `canonical skill '${name}'`, sourceRoot);
    // The complete physical Skill directory is the projection unit.
    const standaloneDependencies = resolveStandaloneSkillDependencies(inventory, name, sourceRoot);
    for (const dependency of standaloneDependencies) {
      assertPhysicalAncestors(dependency.absolute, `standalone dependency '${dependency.source}'`, sourceRoot);
    }
    const manifest = sourceManifest(sourceDirectory, standaloneDependencies);
    const skillFile = manifest.files.find((file) => file.relative === 'SKILL.md');
    if (!skillFile) throw fail('MISSING_SKILL', `canonical skill '${name}' is missing SKILL.md`, { stableIds: [planEntry.stableId] });
    const skillContent = readPhysicalFile(skillFile.absolute, `canonical skill '${name}/SKILL.md'`);
    const parsed = parseFrontmatter(skillContent.toString('utf8'));
    if (!parsed.present || parsed.values.name !== name || !parsed.values.description) {
      throw fail('INVALID_SKILL_FRONTMATTER', `canonical skill '${name}' has invalid frontmatter`, { stableIds: [planEntry.stableId] });
    }
    sourceFingerprints[`skill:${planEntry.stableId}`] = manifest.sourceFingerprint;
    const metadata = planEntryMetadata(planEntry);
    if (metadata.provenance && typeof metadata.provenance === 'object' && !Array.isArray(metadata.provenance)) {
      metadata.provenance = {
        ...metadata.provenance,
        sourceFingerprint: manifest.sourceFingerprint,
      };
    }
    const generatedPaths = [];
    const claudeGeneratedPaths = [];
    if (hasPortableDirectoryOutput || hasClaudeDirectoryOutput) {
      for (const file of manifest.files) {
        const sourceContent = readPhysicalFile(file.absolute, `canonical skill '${name}/${file.relative}'`);
        const destination = `${name}/${file.relative}`;
        if (hasPortableDirectoryOutput) {
          const portableContent = path.posix.basename(file.relative) === 'SKILL.md'
            ? Buffer.from(portableSkillContent(sourceContent.toString('utf8'), `${name}/${file.relative}`), 'utf8')
            : sourceContent;
          addRecord({
            stableId: outputStableId(planEntry.stableId, 'directory', file.relative),
            source: file.sourcePath || `${sourceEntry.path}/${file.relative}`,
            destination,
            content: portableContent,
            transform: providers.directory.transform,
            metadata,
            sourceStableId: planEntry.stableId,
            sourceFingerprint: manifest.sourceFingerprint,
            mode: lstatOrNull(file.absolute).mode & 0o7777,
          });
          generatedPaths.push(destination);
        }
        if (hasClaudeDirectoryOutput) {
          addRecord({
            stableId: outputStableId(planEntry.stableId, 'claude-directory', file.relative),
            source: file.sourcePath || `${sourceEntry.path}/${file.relative}`,
            destination,
            content: sourceContent,
            transform: providers.directory.transform,
            metadata,
            sourceStableId: planEntry.stableId,
            sourceFingerprint: manifest.sourceFingerprint,
            mode: lstatOrNull(file.absolute).mode & 0o7777,
            publicationRoot: 'claude',
          });
          claudeGeneratedPaths.push(destination);
        }
      }
    }
    if (providers.directFile.hosts.length > 0) {
      // AGY consumes a direct file. It is intentionally the complete
      // canonical body, not a pointer into the source checkout. The sibling
      // package option is deliberately absent here: only a later, passing
      // AGY consumer probe can authorize that optimization.
      const direct = renderAgyDirectFile({
        name,
        description: parsed.values.description,
        body: Buffer.from(portableSkillContent(skillContent.toString('utf8'), `${name}/SKILL.md`), 'utf8'),
      });
      const destination = `${name}.md`;
      addRecord({
        stableId: outputStableId(planEntry.stableId, 'agy', 'direct'),
        source: `${sourceEntry.path}/SKILL.md`,
        destination,
        content: direct.content,
        transform: providers.directFile.transform,
        metadata,
        sourceStableId: planEntry.stableId,
        sourceFingerprint: manifest.sourceFingerprint,
      });
      generatedPaths.push(destination);
    }
    receiptEntries.push({
      entityKind: 'skill',
      stableId: planEntry.stableId,
      name,
      ...(sourceEntry.discoveryVisible === false ? { discoveryVisible: false } : {}),
      ...(isWithdrawn(planEntry) ? { claudePluginProvided: true } : {}),
      source: sourceEntry.path,
      sourceFingerprint: manifest.sourceFingerprint,
      sourceFiles: manifest.sourceFiles,
      generatedPaths: generatedPaths.sort(),
      claudeGeneratedPaths: claudeGeneratedPaths.sort(),
      ...metadata,
    });
  }

  const dependencies = plan.dependencyClosure && Array.isArray(plan.dependencyClosure.files)
    ? plan.dependencyClosure.files
    : [];
  for (const dependency of dependencies.slice().sort((left, right) => String(left.id).localeCompare(String(right.id)))) {
    if (!dependency || typeof dependency.source !== 'string' || typeof dependency.destination !== 'string') {
      throw fail('INVALID_SUPPORTING_ASSET', `supporting asset '${dependency && dependency.id}' lacks source or destination`);
    }
    const source = path.resolve(sourceRoot, dependency.source);
    if (!isInside(sourceRoot, source)) throw fail('UNSAFE_SOURCE', `supporting asset escapes source root: ${dependency.source}`, { paths: [dependency.source] });
    assertPhysicalAncestors(source, `supporting asset '${dependency.id}'`, sourceRoot);
    const content = readPhysicalFile(source, `supporting asset '${dependency.id}'`);
    if (containsSecret(content.toString('utf8'))) {
      throw fail('SECRET_DETECTED', `possible secret in supporting asset: ${dependency.source}`, { paths: [dependency.source] });
    }
    addRecord({
      stableId: outputStableId(String(dependency.id), 'asset', dependency.destination),
      source: dependency.source,
      destination: dependency.destination,
      content,
      transform: { id: 'project-agent-supporting-asset', version: '1' },
      sourceStableId: String(dependency.id),
    });
  }

  const generatedFingerprints = Object.fromEntries(records
    .filter((record) => record.publicationRoot === 'managed')
    .map((record) => [record.relative, record.value.expectedFingerprint])
    .sort(([left], [right]) => left.localeCompare(right)));
  const claudeGeneratedFingerprints = Object.fromEntries(records
    .filter((record) => record.publicationRoot === 'claude')
    .map((record) => [record.relative, record.value.expectedFingerprint])
    .sort(([left], [right]) => left.localeCompare(right)));
  const manifestValue = {
    schema: 'dhpk.agents-skills-projection.v1',
    generatorVersion: GENERATOR_VERSION,
    fingerprint_algorithm: TREE_FINGERPRINT_ALGORITHM,
    selectionSurface: 'project-agent-projection',
    inventoryRevision: plan.inventoryRevision || null,
    selectedIds: (plan.selectedStableIds || []).slice().sort(),
    emittedIds: (plan.entries || []).map((entry) => entry.stableId).sort(),
    // The Claude plugin withdrawal is receipt state; the portable manifest and
    // therefore the whole portable tree stay identical across plugin states.
    entries: receiptEntries.map(({ claudePluginProvided: _withdrawn, ...entry }) => entry)
      .sort((left, right) => left.name.localeCompare(right.name)),
    managedPaths: Object.keys(generatedFingerprints).sort(),
    generatedFingerprints,
    claudeManagedRoot: roots.claudeManagedRootRelative,
    claudeManagedPaths: Object.keys(claudeGeneratedFingerprints).sort(),
    claudeGeneratedFingerprints,
  };
  const manifestContent = Buffer.from(`${stableStringify(manifestValue)}\n`, 'utf8');
  addRecord({
    stableId: 'project-agent-projection-manifest',
    source: 'project-agent-projection-manifest',
    destination: LEGACY_MANIFEST_NAME,
    content: manifestContent,
    transform: { id: 'project-agent-manifest', version: '1' },
    sourceStableId: null,
  });

  const artifactEntries = records.map((record) => record.value);
  const artifactPlanResult = createDistributionPlan({
    surface: 'project-agent-projection-artifact',
    compilerVersion: `project-agent-projection-${GENERATOR_VERSION}`,
    inventoryFingerprint: plan.inventoryFingerprint || fingerprint(inventory),
    inventoryRevision: plan.inventoryRevision || null,
    inputFingerprint: fingerprint({
      parentPlanFingerprint: plan.planFingerprint,
      generated: artifactEntries.map((entry) => ({ stableId: entry.stableId, destination: entry.destination, expectedFingerprint: entry.expectedFingerprint })),
    }),
    ownershipRoot: roots.config.managed_root,
    selectionPolicy: { source: 'project_agent_projection', version: 'dhpk.project-agent-projection-artifact.v1' },
    selectionFingerprint: plan.selectionFingerprint || null,
    surfaceSelectionFingerprint: plan.surfaceSelectionFingerprint || null,
    externalSkillPackagesFingerprint: plan.externalSkillPackagesFingerprint,
    entries: artifactEntries,
    scope: plan.scope,
    projectionOwner: plan.projectionOwner,
    requestedHosts: plan.requestedHosts,
    profileFingerprint: plan.profileFingerprint,
    dependencyClosure: plan.dependencyClosure,
    capabilityDecisions: plan.capabilityDecisions,
    capabilityEvidenceFingerprint: plan.capabilityEvidenceFingerprint,
    hostBindings: plan.hostBindings,
    selected: plan.selected,
    skipped: plan.skipped,
    incompatible: plan.incompatible,
    writes: artifactEntries.map((entry) => ({ stableId: entry.stableId, destination: entry.destination })),
  });
  if (!artifactPlanResult.ok) throw fail(artifactPlanResult.error.code, artifactPlanResult.error.message, artifactPlanResult.error.details || {});

  let bindingPaths = {};
  if (preserveBindingPaths && typeof preserveBindingPaths === 'object' && !Array.isArray(preserveBindingPaths)) {
    for (const hostId of Object.keys(preserveBindingPaths)) {
      bindingPaths[hostId] = clone(preserveBindingPaths[hostId]);
    }
  }
  const preservedHosts = new Set(Object.keys(preserveHostBindings || {}));
  // 舊 receipt 的 Claude discovery 仍指向 portable root；保留選取集合，
  // 但依目前 schema 重建 discovery，避免升級後留下無法驗證的舊連結。
  ({ hostBindings, bindingPaths } = stampDiscoveryHost(hostBindings, bindingPaths, providers, {
    hostId: 'claude',
  }));
  hostBindings = stampClaudePluginProvision(hostBindings, claudeWithdrawal && claudeWithdrawal.descriptor);
  if (!preservedHosts.has('cursor')) {
    ({ hostBindings, bindingPaths } = stampDiscoveryHost(hostBindings, bindingPaths, providers, {
      hostId: 'cursor',
      bindingShape: cursorShape,
      bindingReason: cursorBinding && cursorBinding.reason ? cursorBinding.reason : null,
    }));
  }
  if (!preservedHosts.has('codex')) {
    ({ hostBindings, bindingPaths } = stampDiscoveryHost(hostBindings, bindingPaths, providers, {
      hostId: 'codex',
      bindingShape: codexShape,
      bindingReason: codexBinding && codexBinding.reason ? codexBinding.reason : null,
    }));
  }

  return {
    plan: artifactPlanResult.value,
    records,
    receiptEntries,
    sourceFingerprints,
    generatedFingerprints: Object.fromEntries(records
      .filter((record) => record.publicationRoot === 'managed')
      .map((record) => [record.relative, record.value.expectedFingerprint])),
    claudeGeneratedFingerprints: Object.fromEntries(records
      .filter((record) => record.publicationRoot === 'claude')
      .map((record) => [record.relative, record.value.expectedFingerprint])),
    hostBindings,
    bindingPaths,
    selectedIds: (plan.selectedStableIds || []).slice().sort(),
    emittedIds: (plan.entries || []).map((entry) => entry.stableId).sort(),
    parentPlan: plan,
  };
}

function receiptPayload(receipt) {
  const payload = { ...receipt };
  delete payload.receiptFingerprint;
  return payload;
}

function sealReceipt(receipt) {
  const payload = receiptPayload(receipt);
  return { ...payload, receiptFingerprint: sha256Hex(stableStringify(payload)) };
}

function receiptFileDigest(receipt) {
  return sha256Hex(`${stableStringify(receipt)}\n`);
}

function readJsonFile(filePath, label) {
  const stat = lstatOrNull(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw fail('INVALID_RECEIPT', `${label} must be a regular file: ${filePath}`);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw fail('INVALID_RECEIPT', `${label} is invalid JSON: ${error.message}`);
  }
}

function validateReceipt(receipt, roots, bindingOptions = {}) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw fail('INVALID_RECEIPT', 'project projection receipt must be an object');
  if (![PROJECT_RECEIPT_SCHEMA, PREVIOUS_PROJECT_RECEIPT_SCHEMA, LEGACY_PROJECT_RECEIPT_SCHEMA].includes(receipt.schema)) {
    throw fail('INVALID_RECEIPT', `project projection receipt must use ${PROJECT_RECEIPT_SCHEMA}, ${PREVIOUS_PROJECT_RECEIPT_SCHEMA}, or ${LEGACY_PROJECT_RECEIPT_SCHEMA}`);
  }
  const typedReceipt = receipt.schema === PROJECT_RECEIPT_SCHEMA || receipt.schema === PREVIOUS_PROJECT_RECEIPT_SCHEMA;
  // The marker gate runs before the version check so a 2.0.0 receipt (written
  // without the marker) gets the version-boundary diagnostic.
  // 舊版雜湊配方已移除；僅解除安裝可讀取完整驗證的舊收據，不能以其宣稱刪除內容。
  const releaseLegacy = bindingOptions.releaseLegacy === true
    && !Object.prototype.hasOwnProperty.call(receipt, 'fingerprint_algorithm')
    && receipt.generatorVersion === '2.0.0';
  if (!releaseLegacy) {
    try { requireTreeMerkle(receipt.fingerprint_algorithm, 'fingerprint_algorithm'); } catch (error) {
      throw fail('INVALID_RECEIPT', `project projection receipt ${error.message}`);
    }
    if (!ACCEPTED_GENERATOR_VERSIONS.includes(receipt.generatorVersion)) throw fail('INVALID_RECEIPT', `project projection receipt must use generator ${GENERATOR_VERSION}`);
  }
  if (receipt.scope !== 'project' || receipt.managedRoot !== roots.config.managed_root || receipt.receiptPath !== roots.config.receipt) {
    throw fail('INVALID_RECEIPT', 'project projection receipt has an invalid ownership root');
  }
  if (!receipt.projectionOwner || receipt.projectionOwner.owner !== roots.config.owner) {
    throw fail('INVALID_RECEIPT', 'project projection receipt has an invalid projection owner');
  }
  if (releaseLegacy && (receipt.projectionOwner.scope !== roots.config.scope
    || receipt.projectionOwner.managedRoot !== roots.config.managed_root
    || receipt.projectionOwner.receipt !== roots.config.receipt)) {
    throw fail('INVALID_RECEIPT', 'legacy project projection receipt has an invalid projection ownership boundary');
  }
  if (!DIGEST_PATTERN.test(receipt.receiptFingerprint || '')
    || sha256Hex(stableStringify(receiptPayload(receipt))) !== receipt.receiptFingerprint) {
    throw fail('INVALID_RECEIPT', 'project projection receipt fingerprint is invalid');
  }
  const legacyUnbound = receipt.legacyUnbound === true;
  for (const field of ['planFingerprint', 'artifactFingerprint']) {
    if (legacyUnbound ? receipt[field] !== null : !DIGEST_PATTERN.test(receipt[field] || '')) {
      throw fail('INVALID_RECEIPT', `project projection receipt field '${field}' is invalid`);
    }
  }
  for (const field of ['profileFingerprint', 'selectionFingerprint', 'surfaceSelectionFingerprint', 'capabilityEvidenceFingerprint']) {
    if (legacyUnbound ? receipt[field] !== null : (receipt[field] !== null && receipt[field] !== undefined && !DIGEST_PATTERN.test(receipt[field]))) {
      throw fail('INVALID_RECEIPT', `project projection receipt field '${field}' is invalid`);
    }
  }
  for (const field of ['selectedIds', 'emittedIds', 'managedPaths']) {
    if (!Array.isArray(receipt[field]) || receipt[field].some((value) => typeof value !== 'string')) {
      throw fail('INVALID_RECEIPT', `project projection receipt field '${field}' must be a string array`);
    }
  }
  if (new Set(receipt.managedPaths).size !== receipt.managedPaths.length) throw fail('INVALID_RECEIPT', 'project projection receipt has duplicate managed paths');
  if (!receipt.generatedFingerprints || typeof receipt.generatedFingerprints !== 'object' || Array.isArray(receipt.generatedFingerprints)) {
    throw fail('INVALID_RECEIPT', 'project projection receipt is missing generated fingerprints');
  }
  const paths = receipt.managedPaths.slice().sort();
  for (const relative of paths) {
    assertSafeRelative(relative, 'receipt managed path');
    if (!DIGEST_PATTERN.test(receipt.generatedFingerprints[relative] || '')) {
      throw fail('INVALID_RECEIPT', `project projection receipt has an invalid fingerprint for '${relative}'`, { paths: [relative] });
    }
  }
  for (const key of Object.keys(receipt.generatedFingerprints)) {
    if (!receipt.managedPaths.includes(key)) throw fail('INVALID_RECEIPT', `project projection receipt has an unlisted fingerprint: ${key}`, { paths: [key] });
  }
  if (receipt.schema === PROJECT_RECEIPT_SCHEMA) {
    if (receipt.claudeManagedRoot !== roots.claudeManagedRootRelative) {
      throw fail('INVALID_RECEIPT', 'project projection receipt has an invalid Claude ownership root');
    }
    for (const field of ['claudeManagedPaths']) {
      if (!Array.isArray(receipt[field]) || receipt[field].some((value) => typeof value !== 'string')) {
        throw fail('INVALID_RECEIPT', `project projection receipt field '${field}' must be a string array`);
      }
    }
    if (new Set(receipt.claudeManagedPaths).size !== receipt.claudeManagedPaths.length) {
      throw fail('INVALID_RECEIPT', 'project projection receipt has duplicate Claude managed paths');
    }
    if (!receipt.claudeGeneratedFingerprints || typeof receipt.claudeGeneratedFingerprints !== 'object' || Array.isArray(receipt.claudeGeneratedFingerprints)) {
      throw fail('INVALID_RECEIPT', 'project projection receipt is missing Claude generated fingerprints');
    }
    for (const relative of receipt.claudeManagedPaths.slice().sort()) {
      assertSafeRelative(relative, 'receipt Claude managed path');
      if (!DIGEST_PATTERN.test(receipt.claudeGeneratedFingerprints[relative] || '')) {
        throw fail('INVALID_RECEIPT', `project projection receipt has an invalid Claude fingerprint for '${relative}'`, { paths: [relative] });
      }
    }
    for (const key of Object.keys(receipt.claudeGeneratedFingerprints)) {
      if (!receipt.claudeManagedPaths.includes(key)) throw fail('INVALID_RECEIPT', `project projection receipt has an unlisted Claude fingerprint: ${key}`, { paths: [key] });
    }
  }
  if (!Array.isArray(receipt.entries)) throw fail('INVALID_RECEIPT', 'project projection receipt is missing entries');
  if (!receipt.sourceFingerprints || typeof receipt.sourceFingerprints !== 'object' || Array.isArray(receipt.sourceFingerprints)) {
    throw fail('INVALID_RECEIPT', 'project projection receipt is missing source fingerprints');
  }
  const ids = new Set();
  const names = new Set();
  for (const entry of receipt.entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.stableId !== 'string' || typeof entry.name !== 'string') throw fail('INVALID_RECEIPT', 'project projection receipt has an invalid entry');
    if (ids.has(entry.stableId) || names.has(entry.name)) throw fail('INVALID_RECEIPT', 'project projection receipt has duplicate entries');
    if (typedReceipt && entry.entityKind !== 'skill') throw fail('INVALID_RECEIPT', 'emitted receipt identity must be a skill');
    ids.add(entry.stableId);
    names.add(safeName(entry.name, 'receipt entry name'));
    if (typeof entry.source !== 'string' || !/^skills\/[^/]+(?:\/[^/]+)*$/.test(entry.source)) throw fail('INVALID_RECEIPT', `receipt source is invalid for '${entry.name}'`);
    assertSafeRelative(entry.source, 'receipt source');
    if (!DIGEST_PATTERN.test(entry.sourceFingerprint || '')) throw fail('INVALID_RECEIPT', `receipt source fingerprint is invalid for '${entry.name}'`);
    if (!legacyUnbound && receipt.sourceFingerprints[typedReceipt ? `skill:${entry.stableId}` : entry.stableId] !== entry.sourceFingerprint) {
      throw fail('INVALID_RECEIPT', `receipt source fingerprint map does not match '${entry.name}'`);
    }
    if (!Array.isArray(entry.sourceFiles)) throw fail('INVALID_RECEIPT', `receipt source manifest is missing for '${entry.name}'`);
    for (const sourceFile of entry.sourceFiles) {
      assertSafeRelative(sourceFile.path, 'receipt source path');
      if (!DIGEST_PATTERN.test(sourceFile.digest || '')) throw fail('INVALID_RECEIPT', `receipt source manifest is invalid for '${entry.name}'`);
    }
    if (!Array.isArray(entry.generatedPaths)
      || (receipt.schema !== PROJECT_RECEIPT_SCHEMA && entry.generatedPaths.length === 0)) {
      throw fail('INVALID_RECEIPT', `receipt generated paths are missing for '${entry.name}'`);
    }
    for (const generatedPath of entry.generatedPaths) {
      assertSafeRelative(generatedPath, 'receipt generated path');
      if (!receipt.managedPaths.includes(generatedPath)) throw fail('INVALID_RECEIPT', `receipt entry claims an unlisted path: ${generatedPath}`, { paths: [generatedPath] });
    }
    if (receipt.schema === PROJECT_RECEIPT_SCHEMA) {
      if (!Array.isArray(entry.claudeGeneratedPaths)
        || (entry.generatedPaths.length + entry.claudeGeneratedPaths.length === 0)) {
        throw fail('INVALID_RECEIPT', `receipt Claude generated paths are missing for '${entry.name}'`);
      }
      for (const generatedPath of entry.claudeGeneratedPaths) {
        assertSafeRelative(generatedPath, 'receipt Claude generated path');
        if (!receipt.claudeManagedPaths.includes(generatedPath)) {
          throw fail('INVALID_RECEIPT', `receipt entry claims an unlisted Claude path: ${generatedPath}`, { paths: [generatedPath] });
        }
      }
    }
  }
  for (const stableId of Object.keys(receipt.sourceFingerprints)) {
    if ((typedReceipt && !stableId.startsWith('skill:'))
      || !ids.has(typedReceipt ? stableId.slice(6) : stableId) || !DIGEST_PATTERN.test(receipt.sourceFingerprints[stableId] || '')) {
      throw fail('INVALID_RECEIPT', `project projection receipt has an invalid source fingerprint entry: ${stableId}`);
    }
  }
  if (!receipt.hostBindings || typeof receipt.hostBindings !== 'object' || Array.isArray(receipt.hostBindings)
    || !receipt.bindings || typeof receipt.bindings !== 'object' || Array.isArray(receipt.bindings)) {
    throw fail('INVALID_RECEIPT', 'project projection receipt is missing Host bindings');
  }
  if (stableStringify(receipt.hostBindings) !== stableStringify(receipt.bindings)) {
    throw fail('INVALID_RECEIPT', 'project projection receipt Host binding aliases disagree');
  }
  if (typedReceipt) {
    for (const [field, idsField] of [['selectedIdentities', 'selectedIds'], ['emittedIdentities', 'emittedIds']]) {
      const identities = receipt[field];
      if (!Array.isArray(identities) || identities.some((entry) => !entry || !['skill', 'module'].includes(entry.entityKind)
        || typeof entry.stableId !== 'string' || entry.stableId.length === 0)
        || new Set(identities.map((entry) => `${entry.entityKind}:${entry.stableId}`)).size !== identities.length
        || stableStringify(identities.map((entry) => entry.stableId).sort()) !== stableStringify(receipt[idsField].slice().sort())) {
        throw fail('INVALID_RECEIPT', `receipt ${field} must contain complete, unique typed identities`);
      }
    }
    if (stableStringify(receipt.emittedIdentities.map((entry) => `${entry.entityKind}:${entry.stableId}`).sort())
      !== stableStringify(receipt.entries.map((entry) => `skill:${entry.stableId}`).sort())) {
      throw fail('INVALID_RECEIPT', 'receipt emitted identities disagree with source entries');
    }
  } else {
    // Only validated emitted skills prove historical kind. A requested selection
    // cannot establish ownership for selected-only legacy identities. Retired
    // selected-only IDs need no kind because they will not enter the new plan.
    const sourceProofIds = new Set(receipt.entries.map((entry) => entry.stableId));
    if (receipt.emittedIds.some((id) => !sourceProofIds.has(id))) {
      throw fail('INVALID_RECEIPT', 'legacy receipt emitted identity is missing source proof');
    }
    let inventoryRows = null;
    for (const id of receipt.selectedIds) {
      if (sourceProofIds.has(id)) continue;
      if (inventoryRows === null) inventoryRows = inventoryEntries(roots.inventory);
      const matches = inventoryRows.filter((entry) => entry.id === id);
      if (matches.length > 1) {
        throw fail('AMBIGUOUS_LEGACY_IDENTITY', `legacy receipt identity '${id}' cannot be resolved uniquely; skill:${id} and module:${id} require historical evidence`);
      }
    }
  }
  validateReceiptBindings(receipt, roots, bindingOptions);
  if (receipt.rollback !== null && receipt.rollback !== undefined) {
    const expectedRollbackSchema = receipt.schema === PROJECT_RECEIPT_SCHEMA ? PROJECT_ROLLBACK_SCHEMA : LEGACY_PROJECT_ROLLBACK_SCHEMA;
    if (!receipt.rollback || receipt.rollback.schema !== expectedRollbackSchema
      || receipt.rollback.root !== '.agents/.dhpk-projection-rollback'
      || receipt.rollback.receipt !== 'receipt.json' || receipt.rollback.files !== 'files'
      || (receipt.rollback.layout !== undefined
        && (expectedRollbackSchema !== LEGACY_PROJECT_ROLLBACK_SCHEMA || receipt.rollback.layout !== 'grouped'))
      || !DIGEST_PATTERN.test(receipt.rollback.fingerprint || '')) {
      throw fail('INVALID_RECEIPT', 'project projection receipt rollback metadata is invalid');
    }
    if (receipt.rollback.adoptedBindingPaths !== undefined) {
      normalizeBindingPaths(receipt.rollback.adoptedBindingPaths, roots, 'project projection rollback adopted binding paths', { allowClaudeRoot: true });
    }
  }
  return receipt;
}

function readProjectionReceipt(roots, bindingOptions = {}) {
  const stat = lstatOrNull(roots.receiptPath);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) throw fail('INVALID_RECEIPT', `project projection receipt is not a regular file: ${roots.receiptPath}`);
  return validateReceipt(readJsonFile(roots.receiptPath, 'project projection receipt'), roots, bindingOptions);
}

function readProjectProjectionReceipt(roots) {
  return readProjectionReceipt(roots);
}

function legacyManifestPath(roots) {
  return path.join(roots.managedRoot, LEGACY_MANIFEST_NAME);
}

function inferLegacyBindingPaths(roots, entries) {
  const hosts = [
    { hostId: 'claude', destinationRoot: CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT },
    { hostId: 'cursor', destinationRoot: CURSOR_PROJECT_DISCOVERY_DESTINATION_ROOT },
  ];
  const bindingPaths = {};
  for (const { hostId, destinationRoot } of hosts) {
    const host = roots.config.hosts && roots.config.hosts[hostId];
    if (!host || host.shape !== 'project-skill-directory') continue;
    const found = [];
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string' || !SAFE_NAME.test(entry.name)) continue;
      const relativePath = `${destinationRoot}/${entry.name}`;
      const expectedTarget = path.posix.relative(destinationRoot, `${roots.config.managed_root}/${entry.name}`);
      const target = bindingDestinationIn(roots, relativePath, `legacy ${hostId} binding path`);
      const stat = lstatOrNull(target);
      if (!stat || !stat.isSymbolicLink()) continue;
      if (fs.readlinkSync(target) === expectedTarget) found.push({ path: relativePath, target: expectedTarget });
    }
    if (found.length > 0) {
      bindingPaths[hostId] = found.sort((left, right) => left.path.localeCompare(right.path));
    }
  }
  return bindingPaths;
}

function isProjectProjectionManifest(manifest) {
  return Boolean(manifest)
    && manifest.schema === 'dhpk.agents-skills-projection.v1'
    && PROJECT_PROJECTION_MANIFEST_GENERATORS.includes(manifest.generatorVersion)
    && manifest.selectionSurface === 'project-agent-projection';
}

function verifyManifestFiles(root, paths, fingerprints, label) {
  if (!Array.isArray(paths) || new Set(paths).size !== paths.length
    || !fingerprints || typeof fingerprints !== 'object' || Array.isArray(fingerprints)
    || Object.keys(fingerprints).length !== paths.length) {
    throw fail('LEGACY_UNBOUND', `${label} manifest shape is invalid`);
  }
  for (const relative of paths) {
    assertSafeRelative(relative, `${label} path`);
    if (relative === LEGACY_MANIFEST_NAME || !DIGEST_PATTERN.test(fingerprints[relative] || '')) {
      throw fail('LEGACY_UNBOUND', `${label} path is invalid: ${relative}`, { paths: [relative] });
    }
    const target = pathIn(root, relative, `${label} path`);
    const stat = lstatOrNull(target);
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || sha256Hex(fs.readFileSync(target)) !== fingerprints[relative]) {
      throw fail('LEGACY_UNBOUND', `${label} path cannot prove ownership: ${relative}`, { paths: [relative] });
    }
  }
  return paths.slice().sort();
}

// 2.x 專案投影 manifest 沒有 receipt seal；只以現場指紋證明所有權，發布時改走觀察式採用。
function adoptProjectProjectionManifest(roots, legacyPath, manifest) {
  if (manifest.claudeManagedRoot !== undefined && manifest.claudeManagedRoot !== roots.claudeManagedRootRelative) {
    throw fail('LEGACY_UNBOUND', 'project projection manifest Claude root does not match this project');
  }
  const managedPaths = verifyManifestFiles(roots.managedRoot, manifest.managedPaths, manifest.generatedFingerprints, 'project projection manifest');
  const claudeManagedPaths = verifyManifestFiles(roots.claudeManagedRoot, manifest.claudeManagedPaths || [], manifest.claudeGeneratedFingerprints || {}, 'project projection manifest Claude');
  const observed = readPhysicalFile(legacyPath, 'project projection manifest');
  if (stableStringify(JSON.parse(observed)) !== stableStringify(manifest)) throw fail('MANAGED_CONTENT_CHANGED', 'project projection manifest changed during validation');
  return {
    legacyProjectionManifest: true,
    manifestDigest: sha256Hex(observed),
    managedPaths: [...managedPaths, LEGACY_MANIFEST_NAME].sort(),
    claudeManagedPaths,
    manifestFingerprints: { ...manifest.generatedFingerprints, [LEGACY_MANIFEST_NAME]: sha256Hex(observed) },
    manifestClaudeFingerprints: { ...(manifest.claudeGeneratedFingerprints || {}) },
    bindingPaths: {},
  };
}

// 觀察式採用會替換所有與候選重疊的檔案；2.x manifest 必須逐一證明這些檔案的所有權。
function assertManifestOwnsObserved(previous, observed) {
  const pairs = [
    [observed.generatedFingerprints, previous.manifestFingerprints, 'project projection manifest'],
    [observed.claudeGeneratedFingerprints, previous.manifestClaudeFingerprints, 'project projection manifest Claude'],
  ];
  for (const [observedFingerprints, owned, label] of pairs) {
    for (const [relative, digest] of Object.entries(observedFingerprints)) {
      if (owned[relative] !== digest) throw fail('LEGACY_UNBOUND', `${label} path cannot prove ownership: ${relative}`, { paths: [relative] });
    }
  }
}

function adoptLegacyManifest(roots) {
  const legacyPath = legacyManifestPath(roots);
  const manifest = readJsonFile(legacyPath, 'legacy project projection manifest');
  if (isProjectProjectionManifest(manifest)) return adoptProjectProjectionManifest(roots, legacyPath, manifest);
  if (!manifest || manifest.schema !== 'dhpk.agents-skills-projection.v1' || manifest.generatorVersion !== '1.1.0') throw fail('LEGACY_UNBOUND', 'legacy project projection manifest has an unsupported schema or generator');
  if (manifest && manifest.schema === 'dhpk.agents-skills-projection.v1'
    && manifest.generatorVersion === '1.1.0' && !Object.prototype.hasOwnProperty.call(manifest, 'fingerprint_algorithm')) {
    // 舊版 standalone 不具 receipt seal；限制每個路徑必須由其 entry 對應，且不以舊雜湊宣稱所有權。
    if ((manifest.selectionSurface !== undefined && manifest.selectionSurface !== 'agent-plugin')
      || !Array.isArray(manifest.selectedIds) || manifest.selectedIds.some((id) => typeof id !== 'string' || !id)
      || new Set(manifest.selectedIds).size !== manifest.selectedIds.length || !Array.isArray(manifest.entries)
      || !Array.isArray(manifest.managedPaths) || new Set(manifest.managedPaths).size !== manifest.managedPaths.length
      || !manifest.generatedFingerprints || typeof manifest.generatedFingerprints !== 'object' || Array.isArray(manifest.generatedFingerprints)) throw fail('LEGACY_UNBOUND', 'legacy manifest shape is invalid');
    const ids = new Set();
    const names = new Set();
    const allowed = new Set();
    for (const entry of manifest.entries) {
      if (!entry || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id) || names.has(entry.name)
        || typeof entry.name !== 'string' || !SAFE_NAME.test(entry.name) || entry.source !== `skills/${entry.name}`
        || entry.cursorPath !== `${entry.name}/SKILL.md` || entry.agyPath !== `${entry.name}.md`
        || !DIGEST_PATTERN.test(entry.sourceFingerprint || '')) throw fail('LEGACY_UNBOUND', 'legacy manifest entry is invalid');
      ids.add(entry.id); names.add(entry.name);
      allowed.add(entry.agyPath); allowed.add(entry.cursorPath);
      if (entry.sourceFiles !== undefined) {
        if (!Array.isArray(entry.sourceFiles)) throw fail('LEGACY_UNBOUND', 'legacy manifest source files are invalid');
        const seen = new Set();
        for (const file of entry.sourceFiles) {
          if (!file || typeof file.path !== 'string' || seen.has(file.path) || !DIGEST_PATTERN.test(file.digest || '')) throw fail('LEGACY_UNBOUND', 'legacy manifest source file is invalid');
          assertSafeRelative(file.path, 'legacy manifest source path'); seen.add(file.path); allowed.add(`${entry.name}/${file.path}`);
        }
      }
    }
    if (Object.keys(manifest.generatedFingerprints).length !== manifest.managedPaths.length) throw fail('LEGACY_UNBOUND', 'legacy manifest fingerprints are invalid');
    for (const relative of manifest.managedPaths) {
      assertSafeRelative(relative, 'legacy manifest path');
      if (!allowed.has(relative) || !DIGEST_PATTERN.test(manifest.generatedFingerprints[relative] || '')) throw fail('LEGACY_UNBOUND', `legacy manifest path is invalid: ${relative}`);
    }
    const observed = readPhysicalFile(legacyPath, 'legacy manifest');
    if (stableStringify(JSON.parse(observed)) !== stableStringify(manifest)) throw fail('MANAGED_CONTENT_CHANGED', 'legacy manifest changed during validation');
    return { legacyUnmarkedManifest: true, manifestDigest: sha256Hex(observed), managedPaths: manifest.managedPaths };
  }
  if (!Array.isArray(manifest.managedPaths) || !manifest.generatedFingerprints || typeof manifest.generatedFingerprints !== 'object') {
    throw fail('LEGACY_UNBOUND', 'legacy project projection manifest cannot establish ownership');
  }
  const legacyManifestDigest = sha256Hex(fs.readFileSync(legacyPath));
  const managedPaths = [...new Set([...manifest.managedPaths, LEGACY_MANIFEST_NAME])].sort();
  const generatedFingerprints = {
    ...manifest.generatedFingerprints,
    [LEGACY_MANIFEST_NAME]: manifest.generatedFingerprints[LEGACY_MANIFEST_NAME] || legacyManifestDigest,
  };
  for (const relative of managedPaths) {
    assertSafeRelative(relative, 'legacy managed path');
    const target = pathIn(roots.managedRoot, relative, 'legacy managed path');
    const stat = lstatOrNull(target);
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || !DIGEST_PATTERN.test(generatedFingerprints[relative] || '')
      || sha256Hex(fs.readFileSync(target)) !== generatedFingerprints[relative]) {
      throw fail('LEGACY_UNBOUND', `legacy managed path cannot prove ownership: ${relative}`, { paths: [relative] });
    }
  }
  try { requireTreeMerkle(manifest.fingerprint_algorithm, 'fingerprint_algorithm'); } catch (error) {
    throw fail('LEGACY_UNBOUND', `legacy project projection manifest ${error.message}`);
  }
  const entries = Array.isArray(manifest.entries)
    ? manifest.entries.map((entry) => ({
      stableId: entry.stableId || entry.id,
      name: entry.name,
      source: entry.source,
      sourceFingerprint: entry.sourceFingerprint,
      sourceFiles: entry.sourceFiles || [],
      generatedPaths: entry.generatedPaths || [entry.cursorPath, entry.agyPath].filter(Boolean),
    }))
    : [];
  const bindingPaths = inferLegacyBindingPaths(roots, entries);
  const adopted = sealReceipt({
    schema: LEGACY_PROJECT_RECEIPT_SCHEMA,
    generatorVersion: GENERATOR_VERSION,
    fingerprint_algorithm: TREE_FINGERPRINT_ALGORITHM,
    scope: 'project',
    managedRoot: roots.config.managed_root,
    receiptPath: roots.config.receipt,
    projectionOwner: {
      scope: roots.config.scope,
      owner: roots.config.owner,
      managedRoot: roots.config.managed_root,
      receipt: roots.config.receipt,
    },
    profileId: null,
    profile: null,
    profileFingerprint: null,
    selectionFingerprint: null,
    capabilityEvidenceFingerprint: null,
    planFingerprint: null,
    artifactFingerprint: null,
    selectedIds: Array.isArray(manifest.selectedIds) ? manifest.selectedIds.slice().sort() : [],
    emittedIds: Array.isArray(manifest.emittedIds) ? manifest.emittedIds.slice().sort() : [],
    dependencyClosure: null,
    hostBindings: {},
    bindings: {},
    entries,
    managedPaths,
    generatedFingerprints,
    sourceFingerprints: {},
    bindingPaths,
    rollback: null,
    legacyUnbound: true,
  });
  return adopted;
}

function managedContentSets(receipt) {
  const sets = [{
    root: 'managedRoot',
    paths: receipt.managedPaths,
    fingerprints: receipt.generatedFingerprints,
    label: 'managed',
  }];
  if (receipt.schema === PROJECT_RECEIPT_SCHEMA) {
    sets.push({
      root: 'claudeManagedRoot',
      paths: receipt.claudeManagedPaths,
      fingerprints: receipt.claudeGeneratedFingerprints,
      label: 'Claude managed',
    });
  }
  return sets;
}

function assertManagedContentShape(managed) {
  if (!Array.isArray(managed.paths) || !managed.fingerprints || typeof managed.fingerprints !== 'object' || Array.isArray(managed.fingerprints)) {
    throw fail('INVALID_RECEIPT', `project projection receipt is missing ${managed.label} paths or fingerprints`);
  }
}

function eachManagedFile(receipt, visit) {
  for (const managed of managedContentSets(receipt)) {
    assertManagedContentShape(managed);
    for (const relative of managed.paths.slice().sort()) visit(managed, relative);
  }
}

function displayManagedPath(roots, managed, relative) {
  const root = managed.root === 'claudeManagedRoot' ? roots.claudeManagedRootRelative : roots.config.managed_root;
  return `${root}/${relative}`;
}

function managedFileError(code, label, relative, expected) {
  if (code === 'MANAGED_CONTENT_CHANGED') {
    return fail(code, `receipt-owned ${label} file was modified or fingerprint drifted: ${relative}; expected SHA-256: ${expected}; preserve the modified content and obtain a physical backup matching the current receipt fingerprints; see docs/platform-installation.md#recover-receipt-owned-shared-skills`, { paths: [relative] });
  }
  return fail(code, `receipt-owned ${label} file is missing or unsafe: ${relative}; expected SHA-256: ${expected}; restore a physical backup matching the current receipt fingerprints before retrying; --repair and --rollback do not restore missing current-receipt content; see docs/platform-installation.md#recover-receipt-owned-shared-skills`, { paths: [relative] });
}

// A regular file only. O_NOFOLLOW refuses a symlink that appears at the final
// component, so receipt inspection never reads the symlink target.
function readManagedFileBytes(target) {
  const stat = lstatOrNull(target);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  try {
    return createTraversalBudget().readFile(target, stat, target);
  } catch (error) {
    if (error && ['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR', 'EISDIR'].includes(error.code)) return null;
    throw error;
  }
}

function checkOneManagedFile(roots, receipt, managed, relative) {
  const target = pathIn(roots[managed.root], relative, `receipt-owned ${managed.label} path`);
  const bytes = readManagedFileBytes(target);
  const expected = managed.fingerprints[relative];
  if (bytes === null) throw managedFileError('MANAGED_CONTENT_MISSING', managed.label, relative, expected);
  if (sha256Hex(bytes) !== expected) throw managedFileError('MANAGED_CONTENT_CHANGED', managed.label, relative, expected);
  if (receipt.schema === PROJECT_RECEIPT_SCHEMA
    && managed.label === 'managed'
    && path.posix.basename(relative) === 'SKILL.md') {
    const metadata = validatePortableSkillMetadata(bytes.toString('utf8'));
    if (!metadata.ok) {
      throw fail('INVALID_PORTABLE_METADATA', `${relative} has invalid portable metadata: ${metadata.errors.join('; ')}`, { paths: [relative] });
    }
  }
}

function withCollectedPaths(first, errors) {
  const paths = [];
  for (const error of errors) {
    if (!error || error.projectionCode !== first.projectionCode) continue;
    const listed = Array.isArray(error.projectionDetails?.paths) ? error.projectionDetails.paths : [];
    for (const item of listed) if (typeof item === 'string' && !paths.includes(item)) paths.push(item);
  }
  if (paths.length > 0) {
    first.projectionDetails = { ...(first.projectionDetails || {}), paths };
  }
  return first;
}

function managedContentKind(code) {
  if (code === 'MANAGED_CONTENT_MISSING') return 'managed-content-missing';
  if (code === 'MANAGED_CONTENT_CHANGED') return 'managed-content-changed';
  return 'managed-content-other';
}

function collectManagedContentFindings(roots, receipt, receiptPath) {
  const groups = new Map();
  const remember = (code, affected, message) => {
    let group = groups.get(code);
    if (!group) {
      group = { code, paths: [], message };
      groups.set(code, group);
    }
    if (!group.paths.includes(affected)) group.paths.push(affected);
  };
  try {
    eachManagedFile(receipt, (managed, relative) => {
      const affected = displayManagedPath(roots, managed, relative);
      try {
        checkOneManagedFile(roots, receipt, managed, relative);
      } catch (error) {
        const code = error && error.projectionCode;
        const reported = code === 'UNSAFE_PATH' || code === 'PATH_ESCAPE' || !code
          ? 'MANAGED_CONTENT_MISSING'
          : code;
        remember(reported, affected, error && error.message ? error.message : 'receipt-owned file could not be read');
      }
    });
  } catch (error) {
    return [{
      kind: 'receipt-unreadable',
      code: error.projectionCode || 'INVALID_RECEIPT',
      path: receiptPath,
      message: error.message,
    }];
  }
  return [...groups.values()].map((group) => ({
    kind: managedContentKind(group.code),
    code: group.code,
    path: group.paths[0],
    paths: group.paths,
    message: group.message,
  }));
}

function validateManagedFiles(roots, receipt, { requireBindings = true, bindingScope = allBindingsInScope } = {}) {
  const errors = [];
  eachManagedFile(receipt, (managed, relative) => {
    try {
      checkOneManagedFile(roots, receipt, managed, relative);
    } catch (error) {
      errors.push(error);
    }
  });
  if (errors.length > 0) throw withCollectedPaths(errors[0], errors);
  for (const binding of flattenBindingPaths(normalizeBindingPaths(receipt.bindingPaths || {}, roots, 'project projection binding paths', {
    allowClaudeRoot: receipt.schema === PROJECT_RECEIPT_SCHEMA,
    bindingScope,
  }))) {
    if (!bindingScope(binding.path)) continue;
    const resolved = bindingTargetIn(roots, binding, `receipt-owned ${binding.hostId} binding`, {
      allowClaudeRoot: receipt.schema === PROJECT_RECEIPT_SCHEMA,
    });
    const stat = lstatOrNull(resolved.destination);
    if (!stat) {
      if (!requireBindings) continue;
      throw fail('MANAGED_CONTENT_MISSING', `receipt-owned Host binding is missing: ${binding.path}`, { paths: [binding.path] });
    }
    if (!stat.isSymbolicLink()) throw fail('MANAGED_CONTENT_CHANGED', `receipt-owned Host binding was replaced: ${binding.path}`, { paths: [binding.path] });
    let actualTarget;
    try {
      actualTarget = fs.readlinkSync(resolved.destination);
    } catch (error) {
      throw fail('MANAGED_CONTENT_CHANGED', `receipt-owned Host binding cannot be read: ${binding.path}`, { paths: [binding.path] });
    }
    if (actualTarget !== binding.target) {
      throw fail('MANAGED_CONTENT_CHANGED', `receipt-owned Host binding target changed: ${binding.path}`, { paths: [binding.path] });
    }
  }
  return true;
}

function approvedRenameIds(previous, inventory, plan) {
  const entriesById = new Map(inventoryEntries(inventory).map((entry) => [entry.identityKey, entry]));
  const rowsById = new Map();
  for (const row of (Array.isArray(inventory && inventory.renamed_skill_names) ? inventory.renamed_skill_names : [])) {
    if (!row || typeof row.id !== 'string') continue;
    if (rowsById.has(row.id)) throw fail('SOURCE_DRIFT', `renamed skill ledger has duplicate stable ID: ${row.id}`);
    rowsById.set(row.id, row);
  }
  const selectedIds = new Set((plan.entries || []).map((entry) => entry.stableId));
  const approved = new Set();
  for (const entry of previous.entries || []) {
    if (!selectedIds.has(entry.stableId)) continue;
    const current = entriesById.get(`skill:${entry.stableId}`);
    if (!current || current.name === entry.name) continue;
    const row = rowsById.get(entry.stableId);
    if (!row
      || row.oldName !== entry.name
      || row.oldPath !== entry.source
      || row.newName !== current.name
      || row.newPath !== current.path) {
      throw fail('SOURCE_DRIFT', `canonical source changed for receipt-owned entry '${entry.name}' without an approved rename ledger row`, { stableIds: [entry.stableId] });
    }
    approved.add(entry.stableId);
  }
  return approved;
}

function sourceDrift(previous, inputs, allowCanonicalChanges, approvedRenames = new Set()) {
  if (allowCanonicalChanges) return;
  for (const entry of previous.entries || []) {
    if (approvedRenames.has(entry.stableId)) continue;
    const key = `skill:${entry.stableId}`;
    const current = inputs.sourceFingerprints[key];
    if (current && current !== entry.sourceFingerprint) {
      throw fail('SOURCE_DRIFT', `canonical source changed for receipt-owned entry '${entry.name}'; explicit update authority is required`, { stableIds: [entry.stableId] });
    }
  }
}

function writeAtomicJson(filePath, value, boundary = null) {
  const parent = path.dirname(filePath);
  ensureDirectory(parent, 'atomic JSON parent', boundary);
  const temporary = path.join(parent, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(temporary, `${stableStringify(value)}\n`, { mode: 0o600 });
    const descriptor = fs.openSync(temporary, 'r');
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    fs.renameSync(temporary, filePath);
  } finally {
    if (lstatOrNull(temporary)) fs.rmSync(temporary, { force: true });
  }
}

function removeEmptyDirectories(root) {
  const walk = (directory) => {
    const stat = lstatOrNull(directory);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(path.join(directory, entry.name));
    }
    if (directory !== root && fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
  };
  walk(root);
}

// A caller written for 0.72/0.73 may still ask for a held publication. It is
// refused up front, so nothing is written and it never silently gets an unheld one.
function refuseHold(options) {
  if (options.hold !== undefined && options.hold !== null) {
    throw fail('INVALID_HOLD', 'a held project projection publication is no longer produced; the installer records into its Projection Journal instead');
  }
}

function transactionPath(roots) {
  return path.join(roots.agentsRoot, '.dhpk-installed.transaction.json');
}

// ---------------------------------------------------------------------------
// Effect journal (transaction schema v3, #1240). The record store, executors,
// inverses, and recovery live in ./projection-journal; this module owns the
// journal header, the paths a record may touch, and when to publish.

function effectRelative(roots, absolute) {
  return journalCore.effectRelative(roots.projectRoot, absolute);
}

function journalOptions(roots, afterStep) {
  return {
    projectRoot: roots.projectRoot,
    journalPath: transactionPath(roots),
    afterStep,
    // The managed roots keep no empty directories once a rollback completes.
    onRolledBack: () => {
      removeEmptyDirectories(roots.managedRoot);
      removeEmptyDirectories(roots.claudeManagedRoot);
    },
  };
}

function beginTransaction(roots, fields, afterStep = null) {
  const transaction = ProjectionJournal.begin({
    ...journalOptions(roots, afterStep),
    journal: {
      schema: PROJECT_TRANSACTION_SCHEMA,
      managedName: path.basename(roots.managedRoot),
      claudeManagedName: path.basename(roots.claudeManagedRoot),
      receiptName: path.basename(roots.receiptPath),
      backupName: '.none',
      rollbackStageName: '.none',
      stageName: '.none',
      ...fields,
    },
  });
  transaction.roots = roots;
  return transaction;
}

// A publication recorded into a caller's Projection Journal (ADR-0036): the
// caller owns the commit point and the rollback. This view keeps the
// publisher header in `journal.projection`, adds the publisher's cleanup
// records to `projection.cleanups` for the caller to publish, and never
// rolls back on its own: a failure leaves the whole journal to the caller.
function externalTransaction(roots, journal) {
  const document = journal.journal;
  if (!document.projection || typeof document.projection !== 'object') {
    document.projection = {
      managedName: path.basename(roots.managedRoot),
      claudeManagedName: path.basename(roots.claudeManagedRoot),
      receiptName: path.basename(roots.receiptPath),
      backupName: '.none',
      rollbackStageName: '.none',
      stageName: '.none',
      cleanups: [],
    };
  }
  const header = document.projection;
  return {
    roots,
    external: true,
    finished: false,
    committed: false,
    journal: header,
    get projectRoot() {
      return journal.projectRoot;
    },
    effect: (...args) => journal.effect(...args),
    effectBatch: (...args) => journal.effectBatch(...args),
    flush: () => journal.flush(),
    setPhase(phase) {
      header.phase = phase;
      journal.flush();
    },
    publish(cleanups) {
      header.cleanups = [...(header.cleanups || []), ...cleanups];
      journal.flush();
      this.committed = true;
    },
    finish() {
      this.finished = true;
    },
    rollBack() {
      this.finished = true;
      return header.phase;
    },
  };
}

// What a caller needs to validate and recover a journal that carries a
// publication: the paths its records may touch and the post-rollback tidy-up.
function projectionJournalParticipant(projectRoot) {
  const roots = operationRoots({ projectRoot });
  return {
    roots,
    validateHeader(header) {
      validateEffectHeader(roots, header);
      if (!Array.isArray(header.cleanups) || header.cleanups.some((cleanup) => !cleanup || cleanup.kind !== 'remove' || !cleanup.args || cleanup.args.mode !== 'tree')) {
        throw fail('UNSAFE_TRANSACTION', 'project projection publication cleanups are invalid');
      }
      return effectScope(roots, header);
    },
    onRolledBack() {
      removeEmptyDirectories(roots.managedRoot);
      removeEmptyDirectories(roots.claudeManagedRoot);
    },
  };
}

// Opens a staging transaction whose first record is the stage directory. With
// a caller journal, the stage is recorded there instead.
function openStage(roots, kind, afterStep = null, journal = null) {
  const stageName = `.dhpk-projection-${kind}-${transactionToken()}`;
  let transaction;
  if (journal) {
    transaction = externalTransaction(roots, journal);
    if (transaction.journal.stageName !== '.none') throw fail('TRANSACTION_EXISTS', 'the caller journal already records a project projection stage');
    transaction.journal.phase = 'staging';
    transaction.journal.stageName = stageName;
  } else {
    transaction = beginTransaction(roots, { phase: 'staging', stageName }, afterStep);
  }
  const stage = path.join(roots.agentsRoot, stageName);
  try {
    recordTransientDirectory(transaction, stage);
  } catch (error) {
    releaseStage(transaction, error);
    throw error;
  }
  return { transaction, stage };
}

// Undoes a transaction that no publication took over. A finished or committed
// transaction is left alone; a simulated crash leaves the journal as it is.
function releaseStage(transaction, error = null) {
  if (!transaction || transaction.finished || transaction.committed || isSimulatedCrash(error)) return;
  try {
    transaction.rollBack();
  } catch (cleanupError) {
    if (!error || isSimulatedCrash(cleanupError)) throw cleanupError;
    error.message = `${error.message}; transaction recovery failed: ${cleanupError.message}`;
  }
}

function cleanupEffects(roots, journal) {
  const trees = [journal.stageName, journal.rollbackStageName, journal.adoption === true ? '.none' : journal.backupName]
    .filter((name) => name && name !== '.none')
    .map((name) => effectRelative(roots, path.join(roots.agentsRoot, name)));
  return trees.length > 0 ? [{ kind: 'remove', args: { paths: trees, mode: 'tree' } }] : [];
}

const DIRECTORY_ALIAS_BACKUP_PREFIX = '.dhpk-duplicate-remediation-directory-';
const OWNED_PATH_ALLOWLIST = Object.freeze([CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT]);
const SKILL_WALK_MAX_DEPTH = 8;
const SKILL_WALK_MAX_ENTRIES = 500;

const TRANSIENT_NAME_PATTERNS = Object.freeze({
  backupName: /^\.dhpk-(?:projection-backup|duplicate-remediation)-[a-z0-9-]+$/i,
  stageName: /^\.dhpk-projection-(?:artifact|rollback-candidate)-[a-z0-9-]+$/i,
  rollbackStageName: /^\.dhpk-projection-rollback-stage-[a-z0-9-]+$/i,
});

// One reader for the additive ownedPaths header: a present field is an
// allowlisted exact-path list; a missing field on an alias-prefixed backup
// still derives ['.claude/skills'] so journals already on disk keep recovering.
function readOwnedPaths(journal) {
  if (!Object.prototype.hasOwnProperty.call(journal, 'ownedPaths')) {
    if (typeof journal.backupName === 'string' && journal.backupName.startsWith(DIRECTORY_ALIAS_BACKUP_PREFIX)) {
      return OWNED_PATH_ALLOWLIST.slice();
    }
    return [];
  }
  const value = journal.ownedPaths;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !OWNED_PATH_ALLOWLIST.includes(entry))) {
    throw fail('UNSAFE_TRANSACTION', 'project projection transaction has an unsafe ownedPaths');
  }
  return value.slice();
}

// The paths a recorded effect may touch (see validateJournalRecords): the
// transient directories named in the header, the managed roots, the receipt,
// and the rollback snapshot root.
function effectScope(roots, journal) {
  const transient = ['backupName', 'stageName', 'rollbackStageName']
    .map((field) => journal[field])
    .filter((name) => typeof name === 'string' && name !== '.none')
    .map((name) => path.join(roots.agentsRoot, name));
  // Entries below a managed root, but never the root itself; the rollback
  // snapshot root and the transient directories including themselves.
  const managedRoots = [roots.managedRoot, roots.claudeManagedRoot];
  const wholeRoots = [path.join(roots.agentsRoot, '.dhpk-projection-rollback'), ...transient];
  // Directory-alias conversion swaps the `.claude/skills` symlink itself.
  // Owning that exact path (never its children) lets the two renames move a
  // directory. Per-binding withdrawal keeps moving only child symlinks.
  const ownedExact = new Set(readOwnedPaths(journal).map((relative) => path.resolve(roots.projectRoot, relative)));
  return {
    transient: new Set(transient),
    isOwned: (absolute) => absolute === roots.receiptPath
      || ownedExact.has(path.resolve(absolute))
      || managedRoots.some((root) => absolute !== root && isInside(root, absolute))
      || wholeRoots.some((root) => isInside(root, absolute)),
  };
}

function validateEffectHeader(roots, journal) {
  for (const [field, pattern] of Object.entries(TRANSIENT_NAME_PATTERNS)) {
    if (typeof journal[field] !== 'string' || (journal[field] !== '.none' && !pattern.test(journal[field]))) {
      throw fail('UNSAFE_TRANSACTION', `project projection transaction has an unsafe ${field}`);
    }
  }
  if (journal.receiptName !== path.basename(roots.receiptPath) || journal.managedName !== path.basename(roots.managedRoot)
    || journal.claudeManagedName !== path.basename(roots.claudeManagedRoot)) {
    throw fail('UNSAFE_TRANSACTION', 'project projection transaction identity does not match the target');
  }
  if (journal.hold !== undefined) throw heldTransactionError();
  if (journal.adoption !== undefined && journal.adoption !== true) throw fail('UNSAFE_TRANSACTION', 'project projection transaction adoption flag is invalid');
  readOwnedPaths(journal);
}

function validateEffectJournal(roots, journal) {
  validateEffectHeader(roots, journal);
  validateJournalRecords(journal, { projectRoot: roots.projectRoot, scope: effectScope(roots, journal) });
}

function recoverEffectTransaction(roots, journal, { afterStep = null } = {}) {
  validateEffectJournal(roots, journal);
  const phase = recoverJournal(journal, journalOptions(roots, afterStep));
  return { recovered: true, phase, ...(phase === 'published' && journal.adoption === true ? { backupPath: path.join(roots.agentsRoot, journal.backupName) } : {}) };
}

function readTransactionJournal(roots) {
  const journalPath = transactionPath(roots);
  const journalStat = lstatOrNull(journalPath);
  if (!journalStat) return null;
  if (journalStat.isSymbolicLink() || !journalStat.isFile()) throw fail('UNSAFE_TRANSACTION', 'project projection transaction journal is not a regular file');
  return readJsonFile(journalPath, 'project projection transaction journal');
}

// A v3 journal with a `hold` was written by a 0.72/0.73 installer. The REQ-9
// window for it closed in 0.75.0 (#1321): it blocks without changing files and
// names dhpk 0.74.x, the last release line that resolves it.
function heldTransactionError() {
  return fail('UNSAFE_TRANSACTION', `project projection transaction carries a hold written by a dhpk 0.72/0.73 installer; this release no longer resolves held publications. Run \`dhpk-install --recover\` (or the installer's --recover) with dhpk ${LEGACY_JOURNAL_RECOVERY_RELEASE}, the last release line that recovers it, then retry`, { schema: PROJECT_TRANSACTION_SCHEMA, held: true });
}

// A journal this release cannot read blocks without changing files and names
// the way out: the release that wrote it can still recover it.
function unsupportedTransactionSchema(transaction) {
  const schema = transaction && typeof transaction.schema === 'string' ? transaction.schema : 'missing';
  const release = FLAG_TRANSACTION_SCHEMAS.includes(schema)
    ? `dhpk ${FLAG_TRANSACTION_RECOVERY_RELEASE}, the last release that recovers it`
    : 'the dhpk release that wrote it';
  return fail('UNSAFE_TRANSACTION', `project projection transaction has an unsupported schema (${schema}); this release recovers only ${PROJECT_TRANSACTION_SCHEMA}. Run \`dhpk-install --recover\` (or the installer's --recover) with ${release}, then retry`, { schema });
}

// The version boundaries a publication or recovery would refuse, read without
// changing a file, so a plan can report them (#1584). An unheld v3 journal is
// not one: the next publication recovers it.
function inspectProjectProjectionBoundaries(options = {}) {
  const findings = [];
  let roots;
  try {
    roots = operationRoots(options);
  } catch (error) {
    return [{ kind: 'unsafe-root', code: error.projectionCode || 'UNSAFE_PATH', path: '.agents', message: error.message }];
  }
  const relative = (absolute) => path.relative(roots.projectRoot, absolute).split(path.sep).join('/');
  const journalPath = relative(transactionPath(roots));
  try {
    const transaction = readTransactionJournal(roots);
    if (transaction && transaction.schema !== PROJECT_TRANSACTION_SCHEMA) {
      const schema = transaction && typeof transaction.schema === 'string' ? transaction.schema : null;
      findings.push({
        kind: 'journal-schema',
        code: 'UNSAFE_TRANSACTION',
        path: journalPath,
        schema,
        recoveryRelease: FLAG_TRANSACTION_SCHEMAS.includes(schema) ? FLAG_TRANSACTION_RECOVERY_RELEASE : null,
        message: unsupportedTransactionSchema(transaction).message,
      });
    } else if (transaction && transaction.hold !== undefined) {
      findings.push({
        kind: 'journal-held',
        code: 'UNSAFE_TRANSACTION',
        path: journalPath,
        schema: PROJECT_TRANSACTION_SCHEMA,
        recoveryRelease: LEGACY_JOURNAL_RECOVERY_RELEASE,
        message: heldTransactionError().message,
      });
    }
  } catch (error) {
    findings.push({ kind: 'journal-unreadable', code: error.projectionCode || 'UNSAFE_TRANSACTION', path: journalPath, message: error.message });
  }
  const receiptPath = relative(roots.receiptPath);
  const stat = lstatOrNull(roots.receiptPath);
  if (!stat) return findings;
  let receipt;
  try {
    if (stat.isSymbolicLink() || !stat.isFile()) throw fail('INVALID_RECEIPT', `project projection receipt is not a regular file: ${roots.receiptPath}`);
    receipt = readJsonFile(roots.receiptPath, 'project projection receipt');
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw fail('INVALID_RECEIPT', 'project projection receipt must be an object');
  } catch (error) {
    findings.push({ kind: 'receipt-unreadable', code: 'INVALID_RECEIPT', path: receiptPath, message: error.message });
    return findings;
  }
  const versions = {
    generatorVersion: typeof receipt.generatorVersion === 'string' ? receipt.generatorVersion : null,
    sourceVersion: typeof receipt.sourceVersion === 'string' ? receipt.sourceVersion : null,
  };
  try {
    requireTreeMerkle(receipt.fingerprint_algorithm, 'fingerprint_algorithm');
  } catch (error) {
    findings.push({
      kind: Object.prototype.hasOwnProperty.call(receipt, 'fingerprint_algorithm') ? 'receipt-fingerprint-unsupported' : 'receipt-fingerprint-missing',
      code: 'INVALID_RECEIPT',
      path: receiptPath,
      ...versions,
      message: `project projection receipt ${error.message}`,
    });
    return findings;
  }
  if (!ACCEPTED_GENERATOR_VERSIONS.includes(receipt.generatorVersion)) {
    findings.push({ kind: 'receipt-generator-superseded', code: 'INVALID_RECEIPT', path: receiptPath, ...versions, message: `project projection receipt must use generator ${GENERATOR_VERSION}` });
    return findings;
  }
  findings.push(...collectManagedContentFindings(roots, receipt, receiptPath));
  return findings;
}

// Only v3 is read; any other journal blocks before a file changes.
function supportedTransaction(transaction) {
  if (!transaction || transaction.schema !== PROJECT_TRANSACTION_SCHEMA) throw unsupportedTransactionSchema(transaction);
  return transaction;
}

function recoverProjectProjectionTransaction(roots, { afterStep = null } = {}) {
  const transaction = readTransactionJournal(roots);
  if (!transaction) return { recovered: false };
  return recoverEffectTransaction(roots, supportedTransaction(transaction), { afterStep });
}

function receiptWithoutFingerprint(receipt) {
  const next = clone(receipt);
  delete next.receiptFingerprint;
  return next;
}

// The rollback metadata depends only on the previous receipt, so it is planned
// before the journal is written; the snapshot files are copied afterwards.
function planRollbackStage(stage, previous, receiptSchema, adoptedBindingPaths = {}) {
  if (!previous) return null;
  const schemaForReceipt = receiptSchema || previous.schema;
  const groupedLayout = schemaForReceipt === PROJECT_RECEIPT_SCHEMA;
  const hasClaudeFiles = (previous.claudeManagedPaths || []).length > 0;
  const groupedLegacyLayout = !groupedLayout && hasClaudeFiles;
  const claudeManagedPaths = previous.claudeManagedPaths || [];
  const claudeFingerprints = previous.claudeGeneratedFingerprints || {};
  const managedFiles = previous.managedPaths.map((relative) => ({
    ...(groupedLayout || groupedLegacyLayout ? { root: 'managed' } : {}),
    relative,
    fingerprint: previous.generatedFingerprints[relative],
  }));
  const claudeFiles = claudeManagedPaths.map((relative) => ({
    root: 'claude',
    relative,
    fingerprint: claudeFingerprints[relative],
  }));
  const snapshotFiles = groupedLayout || groupedLegacyLayout
    ? [...managedFiles, ...claudeFiles].sort((left, right) => `${left.root}/${left.relative}`.localeCompare(`${right.root}/${right.relative}`))
    : managedFiles.sort((left, right) => left.relative.localeCompare(right.relative));
  return {
    stage,
    previous,
    groupedManagedRoot: groupedLayout || groupedLegacyLayout,
    metadata: {
      schema: groupedLayout ? PROJECT_ROLLBACK_SCHEMA : LEGACY_PROJECT_ROLLBACK_SCHEMA,
      ...(groupedLegacyLayout ? { layout: 'grouped' } : {}),
      root: '.agents/.dhpk-projection-rollback',
      receipt: 'receipt.json',
      files: 'files',
      fingerprint: fingerprint({ receipt: previous, files: snapshotFiles }),
      ...(flattenBindingPaths(adoptedBindingPaths).length > 0 ? { adoptedBindingPaths: clone(adoptedBindingPaths) } : {}),
    },
  };
}

// Fills a rollback stage that the transaction already recorded and created;
// the stage record covers everything written here.
function writeRollbackStage(roots, rollback) {
  const { stage, previous } = rollback;
  const filesRoot = path.join(stage, 'files');
  fs.mkdirSync(filesRoot, { recursive: true });
  const managedSnapshotRoot = rollback.groupedManagedRoot ? path.join(filesRoot, 'managed') : filesRoot;
  for (const relative of previous.managedPaths) {
    const source = pathIn(roots.managedRoot, relative, 'rollback source');
    const target = path.join(managedSnapshotRoot, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  for (const relative of previous.claudeManagedPaths || []) {
    const source = pathIn(roots.claudeManagedRoot, relative, 'rollback Claude source');
    const target = path.join(filesRoot, 'claude-managed', relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  writeAtomicJson(path.join(stage, 'receipt.json'), previous, roots.projectRoot);
}

function transactionToken() {
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function planParentStep(projectRoot, target, boundary, plannedDirs, mode = null) {
  if (!isInside(boundary, target) || !isInside(projectRoot, boundary)) {
    throw fail('PATH_ESCAPE', `transaction target escapes its root: ${target}`, { paths: [target] });
  }
  const missing = [];
  let current = path.dirname(target);
  while (current !== projectRoot && isInside(projectRoot, current) && !lstatOrNull(current) && !plannedDirs.has(current)) {
    missing.unshift(current);
    current = path.dirname(current);
  }
  if (missing.length === 0) return null;
  for (const directory of missing) plannedDirs.add(directory);
  const relatives = missing.map((directory) => journalCore.effectRelative(projectRoot, directory));
  return {
    kind: 'mkdir',
    args: { paths: relatives, ...(Number.isInteger(mode) ? { mode } : {}) },
    inverse: { kind: 'remove', args: { paths: relatives.slice().reverse(), mode: 'empty' } },
  };
}

function planSymlinkSteps(roots, destination, target, label, plannedDirs, { before = null, after = null } = {}) {
  const steps = [];
  const parentStep = planParentStep(roots.projectRoot, destination, roots.projectRoot, plannedDirs);
  if (parentStep) steps.push(parentStep);
  const relative = effectRelative(roots, destination);
  steps.push({
    kind: 'symlink',
    args: { path: relative, target },
    inverse: { kind: 'remove', args: { paths: [relative], mode: 'link', target } },
    before: () => {
      if (before) before();
      assertPhysicalAncestors(path.dirname(destination), label, roots.projectRoot);
    },
    ...(after ? { after } : {}),
  });
  return steps;
}

// Bindings that a rollback hands back to their pre-adoption, unmanaged state.
// They are journaled as new bindings so an interrupted rollback removes them,
// but no receipt records them. Their target may legitimately be absent.
function planRestoredBindingSteps(roots, restoredBindingPaths, plannedDirs) {
  const steps = [];
  for (const binding of flattenBindingPaths(restoredBindingPaths)) {
    const destination = bindingDestinationIn(roots, binding.path, 'rollback adopted binding');
    if (lstatOrNull(destination)) throw fail('PUBLISH_COLLISION', `rollback adopted binding appeared during publication: ${binding.path}`, { paths: [binding.path] });
    steps.push(...planSymlinkSteps(roots, destination, binding.target, 'rollback adopted binding parent', plannedDirs, {
      before: () => {
        if (lstatOrNull(destination)) throw fail('PUBLISH_COLLISION', `rollback adopted binding appeared during publication: ${binding.path}`, { paths: [binding.path] });
      },
    }));
  }
  return steps;
}

function checkCollisions(roots, previous, candidateFiles, rootId = 'managed') {
  const targetRoot = rootId === 'claude' ? roots.claudeManagedRoot : roots.managedRoot;
  const oldPaths = new Set(previous
    ? (rootId === 'claude' ? previous.claudeManagedPaths || [] : previous.managedPaths)
    : []);
  const oldTop = new Set([...oldPaths].map((relative) => relative.split('/')[0]));
  for (const relative of candidateFiles) {
    const target = pathIn(targetRoot, relative, `candidate ${rootId} path`);
    const stat = lstatOrNull(target);
    if (stat && !oldPaths.has(relative)) throw fail('GENERATED_PATH_COLLISION', `generated path collides with unmanaged content: ${relative}`, { paths: [relative] });
    const top = relative.split('/')[0];
    const topTarget = path.join(targetRoot, top);
    const topStat = lstatOrNull(topTarget);
    if (topStat && !oldTop.has(top) && top !== relative) {
      throw fail('GENERATED_PATH_COLLISION', `generated path collides with an unmanaged entry: ${top}`, { paths: [top] });
    }
  }
}

function checkBindingCollisions(roots, previous, candidateBindingPaths, adoptedBindingPaths = {}) {
  const oldBindings = previous
    ? normalizeBindingPaths(previous.bindingPaths || {}, roots, 'previous project projection binding paths', {
      allowClaudeRoot: previous.schema === PROJECT_RECEIPT_SCHEMA,
    })
    : {};
  const oldByPath = new Map(flattenBindingPaths(mergeBindingPaths(oldBindings, adoptedBindingPaths)).map((entry) => [entry.path, entry]));
  const seen = new Set();
  for (const binding of flattenBindingPaths(normalizeBindingPaths(candidateBindingPaths || {}, roots, 'candidate project projection binding paths', {
    allowClaudeRoot: true,
  }))) {
    if (seen.has(binding.path)) throw fail('DUPLICATE_DISCOVERY', `generated Host binding path is duplicated: ${binding.path}`, { paths: [binding.path] });
    seen.add(binding.path);
    const target = bindingTargetIn(roots, binding, `candidate ${binding.hostId} binding`, { allowClaudeRoot: true });
    const stat = lstatOrNull(target.destination);
    if (stat && !oldByPath.has(binding.path)) {
      throw fail('GENERATED_PATH_COLLISION', `generated Host binding collides with unmanaged content: ${binding.path}`, { paths: [binding.path] });
    }
    if (stat && oldByPath.has(binding.path)) {
      if (!stat.isSymbolicLink() || fs.readlinkSync(target.destination) !== oldByPath.get(binding.path).target) {
        throw fail('MANAGED_CONTENT_CHANGED', `receipt-owned Host binding was modified: ${binding.path}`, { paths: [binding.path] });
      }
    }
  }
  return { oldBindings, oldByPath };
}

// 只有 PATH_ESCAPE / UNSAFE_PATH 代表連結指向管理根外；其他錯誤照常拋出。
function isAdoptableBindingLink(roots, binding) {
  try {
    bindingTargetIn(roots, binding, 'adoption binding', { allowClaudeRoot: true });
    return true;
  } catch (error) {
    if (['PATH_ESCAPE', 'UNSAFE_PATH'].includes(error.projectionCode)) return false;
    throw error;
  }
}

function mergeBindingPaths(base, extra) {
  const merged = Object.fromEntries(Object.entries(base || {}).map(([hostId, entries]) => [hostId, entries.slice()]));
  for (const binding of flattenBindingPaths(extra)) {
    merged[binding.hostId] = [...(merged[binding.hostId] || []), { path: binding.path, target: binding.target }]
      .sort((left, right) => left.path.localeCompare(right.path));
  }
  return merged;
}

// --adopt/--repair 只納管未記錄於收據、且現場目標落在 dhpk 管理根內的 binding symlink；
// 其他現存內容維持 GENERATED_PATH_COLLISION。
function observeUnmanagedBindings(roots, previousBindingPaths, candidateBindingPaths) {
  const owned = new Set(flattenBindingPaths(previousBindingPaths).map((entry) => entry.path));
  const adopted = {};
  for (const binding of flattenBindingPaths(candidateBindingPaths)) {
    if (owned.has(binding.path)) continue;
    const destination = bindingDestinationIn(roots, binding.path, 'adoption binding');
    const stat = lstatOrNull(destination);
    if (!stat || !stat.isSymbolicLink()) continue;
    const observed = { path: binding.path, target: fs.readlinkSync(destination) };
    if (!isAdoptableBindingLink(roots, { ...observed, hostId: binding.hostId })) continue;
    (adopted[binding.hostId] ||= []).push(observed);
  }
  return adopted;
}

// 採用只依本次現場觀察備份與候選輸出重疊的項目，舊雜湊不能證明刪除權限。
function observeAdoption(roots, candidateFiles, claudeCandidateFiles, candidateBindings) {
  const observeFiles = (root, files) => Object.fromEntries(files.flatMap((relative) => {
    const target = pathIn(root, relative, 'adoption candidate');
    const stat = lstatOrNull(target);
    if (!stat) return [];
    if (!stat.isFile() || stat.isSymbolicLink()) throw fail('GENERATED_PATH_COLLISION', `adoption path is not a regular file: ${relative}`, { paths: [relative] });
    return [[relative, sha256Hex(fs.readFileSync(target))]];
  }));
  const generatedFingerprints = observeFiles(roots.managedRoot, candidateFiles);
  const claudeGeneratedFingerprints = observeFiles(roots.claudeManagedRoot, claudeCandidateFiles);
  const bindingPaths = {};
  for (const binding of flattenBindingPaths(candidateBindings)) {
    const destination = bindingDestinationIn(roots, binding.path, 'adoption binding');
    const stat = lstatOrNull(destination);
    if (!stat) continue;
    if (!stat.isSymbolicLink()) throw fail('GENERATED_PATH_COLLISION', `adoption binding is not a symlink: ${binding.path}`, { paths: [binding.path] });
    const observed = { path: binding.path, target: fs.readlinkSync(destination) };
    if (!isAdoptableBindingLink(roots, { ...observed, hostId: binding.hostId })) {
      throw fail('GENERATED_PATH_COLLISION', `adoption binding points outside the managed roots: ${binding.path}`, { paths: [binding.path] });
    }
    (bindingPaths[binding.hostId] ||= []).push(observed);
  }
  return { schema: PROJECT_RECEIPT_SCHEMA, managedPaths: Object.keys(generatedFingerprints), generatedFingerprints, claudeManagedPaths: Object.keys(claudeGeneratedFingerprints), claudeGeneratedFingerprints, bindingPaths };
}

function planBindingPathSteps(roots, bindingPaths, plannedDirs, { allowClaudeRoot = false } = {}) {
  const steps = [];
  for (const binding of flattenBindingPaths(normalizeBindingPaths(bindingPaths || {}, roots, 'publish project projection binding paths', { allowClaudeRoot }))) {
    const resolved = bindingTargetIn(roots, binding, `publish ${binding.hostId} binding`, { allowClaudeRoot });
    const targetStat = lstatOrNull(resolved.resolvedTarget);
    if (!targetStat || !targetStat.isDirectory() || targetStat.isSymbolicLink()) {
      throw fail('PUBLISH_TARGET_MISSING', `Host binding target is missing or unsafe: ${binding.target}`, { paths: [binding.path, binding.target] });
    }
    if (lstatOrNull(resolved.destination)) throw fail('PUBLISH_COLLISION', `publish binding target appeared after collision check: ${binding.path}`, { paths: [binding.path] });
    steps.push(...planSymlinkSteps(roots, resolved.destination, binding.target, 'publish binding parent', plannedDirs, {
      before: () => {
        if (lstatOrNull(resolved.destination)) throw fail('PUBLISH_COLLISION', `publish binding target appeared after collision check: ${binding.path}`, { paths: [binding.path] });
      },
      after: () => {
        if (fs.readlinkSync(resolved.destination) !== binding.target) {
          throw fail('PUBLISH_FINGERPRINT_DRIFT', `published Host binding target drifted: ${binding.path}`, { paths: [binding.path] });
        }
      },
    }));
  }
  return steps;
}

function publishManagedCandidate({
  roots,
  previous,
  candidateRoot,
  candidateFiles,
  candidateFingerprints,
  claudeCandidateFiles = [],
  claudeCandidateFingerprints = {},
  nextReceipt,
  createRollback = true,
  adoption = false,
  oldReceiptDigest = null,
  adoptedBindingPaths = {},
  restoredBindingPaths = {},
  transaction = null,
  afterStep = null,
  journal = null,
}) {
  checkCollisions(roots, previous, candidateFiles);
  checkCollisions(roots, previous, claudeCandidateFiles, 'claude');
  const receiptBindingPaths = previous ? normalizeBindingPaths(previous.bindingPaths || {}, roots, 'previous project projection binding paths', {
    allowClaudeRoot: previous.schema === PROJECT_RECEIPT_SCHEMA,
  }) : {};
  // 納管的 binding 隨交易備份與復原，但不寫入 rollback 收據。
  const previousBindingPaths = mergeBindingPaths(receiptBindingPaths, adoptedBindingPaths);
  const candidateBindingPaths = nextReceipt ? normalizeBindingPaths(nextReceipt.bindingPaths || {}, roots, 'candidate project projection binding paths', {
    allowClaudeRoot: nextReceipt.schema === PROJECT_RECEIPT_SCHEMA,
  }) : {};
  checkBindingCollisions(roots, previous, candidateBindingPaths, adoptedBindingPaths);
  const candidateBindingSet = new Set(flattenBindingPaths(candidateBindingPaths).map((entry) => entry.path));
  const restoredBindings = Object.fromEntries(Object.entries(normalizeBindingPaths(restoredBindingPaths, roots, 'rollback adopted binding paths', { allowClaudeRoot: true }))
    .map(([hostId, entries]) => [hostId, entries.filter((entry) => !candidateBindingSet.has(entry.path))])
    .filter(([, entries]) => entries.length > 0));
  if (candidateRoot && (!transaction || transaction.journal.stageName !== path.basename(path.dirname(candidateRoot)))) {
    throw fail('UNSAFE_TRANSACTION', 'project projection candidate is not staged by the publishing transaction');
  }
  const token = transactionToken();
  const backup = path.join(roots.agentsRoot, `.dhpk-projection-backup-${token}`);
  const rollback = planRollbackStage(
    path.join(roots.agentsRoot, `.dhpk-projection-rollback-stage-${token}`),
    previous && createRollback ? previous : null,
    nextReceipt && nextReceipt.schema,
    adoptedBindingPaths,
  );
  const rollbackRoot = path.join(roots.agentsRoot, '.dhpk-projection-rollback');
  const oldRollback = !adoption && previous && lstatOrNull(rollbackRoot);
  const receipt = nextReceipt ? sealReceipt({
    ...receiptWithoutFingerprint(nextReceipt),
    rollback: rollback ? rollback.metadata : null,
  }) : null;
  const fields = {
    phase: 'prepared',
    backupName: path.basename(backup),
    rollbackStageName: rollback ? path.basename(rollback.stage) : '.none',
    ...(adoption ? { adoption: true } : {}),
  };
  // A staged candidate continues the transaction that recorded its stage.
  const tx = transaction || (journal ? externalTransaction(roots, journal) : beginTransaction(roots, fields, afterStep));
  Object.assign(tx.journal, fields);
  let published = false;
  try {
    // Every transient directory is recorded before it is created, so recovery
    // can remove it after a crash at any point.
    recordTransientDirectory(tx, backup);
    if (rollback) {
      recordTransientDirectory(tx, rollback.stage);
      writeRollbackStage(roots, rollback);
    }
    tx.setPhase('publishing');
    const backupSteps = [];
    const planBackup = (source, target, label, { before = null, after = null } = {}) => {
      const checkBackupAncestors = () => assertPhysicalAncestors(path.dirname(target), label, backup);
      checkBackupAncestors();
      const from = effectRelative(roots, source);
      const to = effectRelative(roots, target);
      backupSteps.push({
        kind: 'rename',
        args: { from, to },
        inverse: { kind: 'rename', args: { from: to, to: from } },
        // Re-check at run time: batching moved planning ahead of earlier renames.
        before: () => {
          checkBackupAncestors();
          if (before) before();
        },
        ...(after ? { after } : {}),
      });
    };
    if (previous) {
      for (const relative of previous.managedPaths.slice().sort()) {
        const source = pathIn(roots.managedRoot, relative, 'transaction backup source');
        const target = path.join(backup, 'managed', relative);
        planBackup(source, target, 'transaction backup target', {
          before: adoption ? () => {
            if (sha256Hex(readPhysicalFile(source, 'adoption source')) !== previous.generatedFingerprints[relative]) throw fail('MANAGED_CONTENT_CHANGED', `adoption source changed: ${relative}`);
          } : null,
          after: adoption ? () => {
            if (sha256Hex(readPhysicalFile(target, 'adoption backup')) !== previous.generatedFingerprints[relative]) throw fail('MANAGED_CONTENT_CHANGED', `adoption backup changed: ${relative}`);
          } : null,
        });
      }
      for (const relative of (previous.claudeManagedPaths || []).slice().sort()) {
        const source = pathIn(roots.claudeManagedRoot, relative, 'transaction Claude backup source');
        const target = path.join(backup, 'claude-managed', relative);
        planBackup(source, target, 'transaction Claude backup target', {
          before: adoption ? () => {
            if (sha256Hex(readPhysicalFile(source, 'adoption Claude source')) !== previous.claudeGeneratedFingerprints[relative]) throw fail('MANAGED_CONTENT_CHANGED', `adoption Claude source changed: ${relative}`);
          } : null,
          after: adoption ? () => {
            if (sha256Hex(readPhysicalFile(target, 'adoption Claude backup')) !== previous.claudeGeneratedFingerprints[relative]) throw fail('MANAGED_CONTENT_CHANGED', `adoption Claude backup changed: ${relative}`);
          } : null,
        });
      }
    }
    if (lstatOrNull(roots.receiptPath)) {
      const target = path.join(backup, 'receipt.json');
      planBackup(roots.receiptPath, target, 'transaction receipt backup', {
        before: adoption ? () => {
          if (sha256Hex(readPhysicalFile(roots.receiptPath, 'adoption receipt')) !== oldReceiptDigest) throw fail('RECEIPT_CHANGED', 'receipt changed during adoption');
        } : null,
        after: adoption ? () => {
          if (sha256Hex(readPhysicalFile(target, 'adoption receipt backup')) !== oldReceiptDigest) throw fail('RECEIPT_CHANGED', 'receipt changed during adoption');
        } : null,
      });
    } else if (adoption && oldReceiptDigest !== null) throw fail('RECEIPT_CHANGED', 'receipt disappeared during adoption');
    for (const binding of flattenBindingPaths(previousBindingPaths)) {
      const source = bindingDestinationIn(roots, binding.path, 'transaction binding backup source');
      if (!lstatOrNull(source)) {
        if (adoption) throw fail('MANAGED_CONTENT_CHANGED', `adoption binding disappeared: ${binding.path}`);
        continue;
      }
      const verifyBinding = adoption || !candidateBindingSet.has(binding.path);
      const target = path.join(backup, 'bindings', binding.path);
      planBackup(source, target, 'transaction binding backup target', {
        before: verifyBinding ? () => {
          const stat = lstatOrNull(source);
          if (adoption && (!stat || !stat.isSymbolicLink() || fs.readlinkSync(source) !== binding.target)) throw fail('MANAGED_CONTENT_CHANGED', `adoption binding changed: ${binding.path}`);
          // A binding that leaves the candidate set (withdrawn or deselected) is
          // renamed away; prove right before the rename that it is still the owned link.
          if (!adoption && !candidateBindingSet.has(binding.path)
            && (!stat || !stat.isSymbolicLink() || fs.readlinkSync(source) !== binding.target)) {
            throw fail('MANAGED_CONTENT_CHANGED', `receipt-owned Host binding changed before removal: ${binding.path}`, { paths: [binding.path] });
          }
        } : null,
        after: verifyBinding ? () => {
          const stat = lstatOrNull(target);
          if (!stat || !stat.isSymbolicLink() || fs.readlinkSync(target) !== binding.target) {
            // Rolling back below puts the moved entry back where it was.
            throw fail('MANAGED_CONTENT_CHANGED', `${adoption ? 'adoption' : 'receipt-owned'} binding backup changed: ${binding.path}`, { paths: [binding.path] });
          }
        } : null,
      });
    }
    if (oldRollback) {
      const from = effectRelative(roots, rollbackRoot);
      const to = effectRelative(roots, path.join(backup, 'rollback'));
      backupSteps.push({
        kind: 'rename',
        args: { from, to },
        inverse: { kind: 'rename', args: { from: to, to: from } },
      });
    }
    tx.effectBatch(backupSteps);
    recordRemoveEmptyDirectories(tx, roots.managedRoot);
    recordRemoveEmptyDirectories(tx, roots.claudeManagedRoot);
    const publishFileSteps = [];
    const plannedFileDirs = new Set();
    const planPublishFiles = (files, sourcePrefix, targetRoot, fingerprints, label) => {
      for (const relative of files.slice().sort()) {
        const source = pathIn(candidateRoot, `${sourcePrefix}${relative}`, `${label} candidate source`);
        const target = pathIn(targetRoot, relative, `${label} publish target`);
        if (lstatOrNull(target)) throw fail('PUBLISH_COLLISION', `${label} publish target appeared after collision check: ${relative}`, { paths: [relative] });
        const parentStep = planParentStep(roots.projectRoot, target, targetRoot, plannedFileDirs);
        if (parentStep) publishFileSteps.push(parentStep);
        const to = effectRelative(roots, target);
        const sourceStat = lstatOrNull(source);
        const hasMode = Boolean(sourceStat && sourceStat.isFile());
        const checkFingerprint = () => {
          if (sha256Hex(fs.readFileSync(target)) !== fingerprints[relative]) throw fail('PUBLISH_FINGERPRINT_DRIFT', `published ${label} file fingerprint drifted: ${relative}`, { paths: [relative] });
        };
        publishFileSteps.push({
          kind: 'copy-tree',
          args: { from: effectRelative(roots, source), to, digest: fingerprints[relative] },
          inverse: { kind: 'remove', args: { paths: [to], mode: 'file', digest: fingerprints[relative] } },
          before: () => {
            if (lstatOrNull(target)) throw fail('PUBLISH_COLLISION', `${label} publish target appeared after collision check: ${relative}`, { paths: [relative] });
            assertPhysicalAncestors(target, `${label} publish target`, targetRoot);
          },
          perform: () => {
            fs.copyFileSync(source, target);
          },
          ...(hasMode ? {} : { after: checkFingerprint }),
        });
        if (hasMode) {
          const mode = sourceStat.mode & 0o7777;
          // The inverse is a digest gate, not a mode restore: the copy-tree
          // inverse removes this file afterwards, so rollback only needs the
          // digest to fail closed on foreign or post-crash edited content.
          publishFileSteps.push({
            kind: 'chmod',
            args: { path: to, mode },
            inverse: { kind: 'chmod', args: { path: to, mode, digest: fingerprints[relative] } },
            after: checkFingerprint,
          });
        }
      }
    };
    planPublishFiles(candidateFiles, '', roots.managedRoot, candidateFingerprints, 'managed');
    planPublishFiles(claudeCandidateFiles, `${CLAUDE_ARTIFACT_ROOT}/`, roots.claudeManagedRoot, claudeCandidateFingerprints, 'Claude');
    tx.effectBatch(publishFileSteps);
    const plannedBindingDirs = new Set();
    const finalSteps = [
      ...planBindingPathSteps(roots, candidateBindingPaths, plannedBindingDirs, { allowClaudeRoot: Boolean(nextReceipt && nextReceipt.schema === PROJECT_RECEIPT_SCHEMA) }),
      ...planRestoredBindingSteps(roots, restoredBindings, plannedBindingDirs),
    ];
    if (rollback) {
      const from = effectRelative(roots, rollback.stage);
      const to = effectRelative(roots, rollbackRoot);
      finalSteps.push({
        kind: 'rename',
        args: { from, to },
        inverse: { kind: 'rename', args: { from: to, to: from } },
      });
    }
    if (receipt) {
      const relative = effectRelative(roots, roots.receiptPath);
      const digest = receiptFileDigest(receipt);
      finalSteps.push({
        kind: 'write-file',
        args: { path: relative, digest },
        inverse: { kind: 'remove', args: { paths: [relative], mode: 'file', digest } },
        perform: () => {
          writeAtomicJson(roots.receiptPath, receipt, roots.projectRoot);
        },
      });
    }
    tx.effectBatch(finalSteps);
    const outcome = {
      receipt,
      managedPaths: candidateFiles.slice().sort(),
      claudeManagedPaths: claudeCandidateFiles.slice().sort(),
      bindingPaths: candidateBindingPaths,
      ...(adoption ? { backupPath: backup } : {}),
    };
    tx.publish(cleanupEffects(roots, tx.journal));
    published = true;
    tx.finish();
    return { ...outcome, published: true };
  } catch (error) {
    if (!published && !isSimulatedCrash(error)) {
      try {
        tx.rollBack();
      } catch (recoveryError) {
        if (isSimulatedCrash(recoveryError)) throw recoveryError;
        error.message = `${error.message}; transaction recovery failed: ${recoveryError.message}`;
      }
    }
    throw error;
  }
}

function stageArtifact({
  roots,
  sourceRoot,
  inventory,
  plan,
  cursorBinding = null,
  codexBinding = null,
  hostSelections = null,
  preserveHostBindings = null,
  preserveBindingPaths = null,
  claudeWithdrawal = null,
  afterStep = null,
  journal = null,
}) {
  // The stage is recorded in a staging transaction before it exists (REQ-7).
  const { transaction, stage: artifactRoot } = openStage(roots, 'artifact', afterStep, journal);
  try {
    const publishedRoot = path.join(artifactRoot, 'published');
    const inputs = buildArtifactInputs({
      sourceRoot,
      inventory,
      plan,
      roots,
      cursorBinding,
      codexBinding,
      hostSelections,
      preserveHostBindings,
      preserveBindingPaths,
      claudeWithdrawal,
    });
    const store = new ProjectionArtifactStore({ root: artifactRoot, sourceRoot, publishRoot: publishedRoot });
    const contentByPath = new Map(inputs.records.map((record) => [record.value.destination, record.content]));
    const adapter = {
      identity: { id: 'project-agent-projection', version: GENERATOR_VERSION },
      render: () => ({
        adapter: { id: 'project-agent-projection', version: GENERATOR_VERSION },
        outputs: inputs.records.map((record) => ({ ...record.value, content: contentByPath.get(record.value.destination) })),
        links: [],
        metadata: {
          parentPlanFingerprint: plan.planFingerprint,
          selectedIds: inputs.selectedIds,
          emittedIds: inputs.emittedIds,
          sourceFingerprints: inputs.sourceFingerprints,
        },
      }),
    };
    const materialized = materializeDistribution(inputs.plan, adapter, store);
    if (!materialized.ok) {
      throw fail(materialized.error.code, materialized.error.message, materialized.error.details || {});
    }
    return {
      artifactRoot,
      candidateRoot: publishedRoot,
      artifact: materialized.value,
      inputs,
      transaction,
    };
  } catch (error) {
    releaseStage(transaction, error);
    throw error;
  }
}

function receiptForArtifact({ roots, plan, staged, declaredSelection = false }) {
  const inputs = staged.inputs;
  return sealReceipt({
    schema: PROJECT_RECEIPT_SCHEMA,
    generatorVersion: GENERATOR_VERSION,
    fingerprint_algorithm: TREE_FINGERPRINT_ALGORITHM,
    scope: 'project',
    managedRoot: roots.config.managed_root,
    receiptPath: roots.config.receipt,
    projectionOwner: clone(plan.projectionOwner),
    profileId: plan.profileId || (plan.profile && plan.profile.profileId) || 'portable-core',
    profile: clone(plan.profile || null),
    profileFingerprint: plan.profileFingerprint || null,
    selectionFingerprint: plan.selectionFingerprint || null,
    surfaceSelectionFingerprint: plan.surfaceSelectionFingerprint || null,
    capabilityEvidenceFingerprint: plan.capabilityEvidenceFingerprint || null,
    planFingerprint: plan.planFingerprint,
    artifactFingerprint: staged.artifact.artifactFingerprint,
    ...(declaredSelection ? { declaredSelection: true } : {}),
    selectedIds: inputs.selectedIds,
    emittedIds: inputs.emittedIds,
    selectedIdentities: clone(plan.selectedIdentities || []),
    emittedIdentities: clone(plan.emittedIdentities || []),
    dependencyClosure: clone(plan.dependencyClosure || null),
    hostBindings: clone(inputs.hostBindings || plan.hostBindings || {}),
    bindings: clone(inputs.hostBindings || plan.hostBindings || {}),
    bindingPaths: clone(inputs.bindingPaths || {}),
    entries: inputs.receiptEntries.slice().sort((left, right) => left.name.localeCompare(right.name)),
    managedPaths: Object.keys(inputs.generatedFingerprints).sort(),
    generatedFingerprints: clone(inputs.generatedFingerprints),
    claudeManagedRoot: roots.claudeManagedRootRelative,
    claudeManagedPaths: Object.keys(inputs.claudeGeneratedFingerprints).sort(),
    claudeGeneratedFingerprints: clone(inputs.claudeGeneratedFingerprints),
    sourceFingerprints: clone(inputs.sourceFingerprints),
    rollback: null,
  });
}

// The Claude selection the next receipt will bind, as named skill entities.
function claudeSelectionEntries({ inventory, plan, hostSelections, preserveHostBindings }) {
  let hostBindings = applyHostSelections(clone(plan.hostBindings || {}), hostSelections);
  hostBindings = restorePreservedHostBindings(hostBindings, preserveHostBindings);
  if (!hostBindings.claude) return [];
  const byId = new Map(inventoryEntries(inventory).map((entry) => [entry.identityKey, entry]));
  const named = (plan.entries || []).map((planEntry) => {
    const sourceEntry = sourceEntryFor(planEntry, byId);
    const name = safeName(sourceEntry.name || sourceEntry.publicName || path.basename(sourceEntry.path), `inventory entry '${planEntry.stableId}' name`);
    return { entityKind: planEntry.entityKind || 'skill', stableId: planEntry.stableId, name };
  });
  return selectedAdapterEntries(named, hostBindings.claude);
}

function claudeBindingPathSet(bindingPaths) {
  return new Set(((bindingPaths && bindingPaths.claude) || []).map((entry) => entry.path));
}

function assertClaudePluginStateKnown({ roots, claudePlan, previous, receipt }) {
  if (!claudePlan.guardNewActivation) return;
  const previousPaths = claudeBindingPathSet(previous && previous.bindingPaths);
  const added = [...claudeBindingPathSet(receipt.bindingPaths)].filter((bindingPath) => !previousPaths.has(bindingPath)).sort();
  if (added.length === 0) return;
  const reason = claudePlan.reason || 'UNKNOWN';
  throw fail('CLAUDE_PLUGIN_STATE_UNKNOWN', `Claude plugin state for ${roots.projectRoot} could not be determined (${reason}); no Claude project binding was changed. Fix one of: (1) make \`claude plugin list --json\` run in this project; (2) if dhpk@dhpk is not enabled here, rerun with --claude-plugin-state inactive; (3) update the dhpk plugin to 0.69.0 or later, which ships the package catalog. See docs/platform-installation.md#claude-plugin-and-project-bindings`, { paths: added, reason });
}

function claudeDiscoveryReport({ roots, provision, claudePlan, previous, receipt }) {
  const previousPaths = claudeBindingPathSet(previous && previous.bindingPaths);
  const candidatePaths = claudeBindingPathSet(receipt.bindingPaths);
  const names = new Map(receipt.entries.map((entry) => [entry.stableId, entry.name]));
  // A restore re-binds an identity the previous receipt had withdrawn; a first
  // install binds new paths but restores nothing.
  const previousWithdrawnPaths = new Set(((previous && previous.schema === PROJECT_RECEIPT_SCHEMA && previous.entries) || [])
    .filter((entry) => entry.claudePluginProvided === true)
    .map((entry) => `${CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT}/${entry.name}`));
  // Only plugin withdrawals count; a deselected identity is not one.
  const pluginWithdrawnPaths = claudePlan.withdrawnStableIds
    .map((stableId) => `${CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT}/${names.get(stableId)}`);
  const unowned = claudePlan.withdrawnStableIds
    .map((stableId) => `${CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT}/${names.get(stableId)}`)
    .filter((bindingPath) => !previousPaths.has(bindingPath) && lstatOrNull(path.join(roots.projectRoot, bindingPath)))
    .map((bindingPath) => ({ path: bindingPath, reason: 'UNOWNED_ENTRY_PRESERVED' }));
  return {
    status: provision ? provision.status : 'NOT_PROBED',
    mode: claudePlan.mode,
    withdrawnPaths: pluginWithdrawnPaths.filter((bindingPath) => previousPaths.has(bindingPath) && !candidatePaths.has(bindingPath)).sort(),
    restoredPaths: [...previousWithdrawnPaths].filter((bindingPath) => candidatePaths.has(bindingPath)).sort(),
    conflicts: [...claudePlan.conflicts, ...unowned],
  };
}

function materializeRelocatableAgentsSkillsProjection(options = {}) {
  refuseHold(options);
  const sourceRoot = options.sourceRoot || options.root;
  if (!sourceRoot || !options.inventory) throw fail('INVALID_INPUT', 'sourceRoot and inventory are required');
  const roots = resolveRoots({ sourceRoot, projectRoot: options.projectRoot, outDir: options.outDir, inventory: options.inventory });
  const lifecycleOptions = { allowLegacyClaudeDiscovery: true, releaseLegacy: options.adopt === true };
  readProjectionReceipt(roots, lifecycleOptions);
  ensureDirectory(roots.projectRoot, 'project root', roots.projectRoot);
  ensureDirectory(roots.agentsRoot, 'project agents root', roots.projectRoot);
  recoverProjectProjectionTransaction(roots);
  let previous = readProjectionReceipt(roots, lifecycleOptions);
  let legacyAdoption = Boolean(previous && previous.generatorVersion === '2.0.0' && !Object.prototype.hasOwnProperty.call(previous, 'fingerprint_algorithm'));
  let oldReceiptDigest = null;
  if (legacyAdoption) {
    const observed = readPhysicalFile(roots.receiptPath, 'adoption receipt');
    const checked = validateReceipt(JSON.parse(observed), roots, lifecycleOptions);
    if (checked.receiptFingerprint !== previous.receiptFingerprint) throw fail('RECEIPT_CHANGED', 'receipt changed before adoption');
    oldReceiptDigest = sha256Hex(observed);
  }
  if (!previous && lstatOrNull(legacyManifestPath(roots))) {
    if (!(options.adopt || options.repair || options.allowLegacyAdoption)) {
      throw fail('LEGACY_UNBOUND', 'legacy project projection is present without the lifecycle receipt; explicit adopt or repair is required');
    }
    previous = adoptLegacyManifest(roots);
    if (previous.legacyUnmarkedManifest || previous.legacyProjectionManifest) {
      if (options.adopt !== true) throw fail('LEGACY_UNBOUND', 'receipt-less legacy projection manifest requires explicit adopt');
      legacyAdoption = true;
    }
  }
  if (previous && !legacyAdoption) validateManagedFiles(roots, previous, { requireBindings: false });
  const plan = compilePlan({
    inventory: options.inventory,
    plan: options.plan,
    profileId: options.profileId || 'portable-core',
    requestedHosts: options.requestedHosts,
    selectedStableIds: options.selectedStableIds,
    declaredSelection: options.declaredSelection,
  });
  const claudePlan = planClaudePluginWithdrawals({
    provision: options.claudePluginProvision,
    previousReceipt: previous && !legacyAdoption && previous.schema === PROJECT_RECEIPT_SCHEMA ? previous : null,
    claudeSelectedEntries: claudeSelectionEntries({
      inventory: options.inventory,
      plan,
      hostSelections: options.hostSelections || null,
      preserveHostBindings: options.preserveHostBindings || null,
    }),
  });
  const staged = stageArtifact({
    roots,
    sourceRoot: roots.sourceRoot,
    inventory: options.inventory,
    plan,
    cursorBinding: options.cursorBinding || null,
    codexBinding: options.codexBinding || null,
    hostSelections: options.hostSelections || null,
    preserveHostBindings: options.preserveHostBindings || null,
    preserveBindingPaths: options.preserveBindingPaths || null,
    claudeWithdrawal: claudePlan,
    afterStep: options.afterStep || null,
    journal: options.journal || null,
  });
  let failure = null;
  try {
    if (previous && !legacyAdoption) {
      const approvedRenames = approvedRenameIds(previous, options.inventory, plan);
      sourceDrift(previous, staged.inputs, Boolean(options.allowCanonicalChanges || options.update), approvedRenames);
    }
    const receipt = receiptForArtifact({
      roots,
      plan,
      staged,
      declaredSelection: options.declaredSelection === true,
    });
    assertClaudePluginStateKnown({ roots, claudePlan, previous, receipt });
    // 舊收據僅供身分驗證；實際可替換項目以本次候選交集重新觀察。
    const adoptedBindingPaths = (options.adopt || options.repair) && previous && !legacyAdoption
      ? observeUnmanagedBindings(roots, previous.bindingPaths || {}, receipt.bindingPaths || {})
      : {};
    const publishPrevious = legacyAdoption ? observeAdoption(roots, Object.keys(staged.inputs.generatedFingerprints), Object.keys(staged.inputs.claudeGeneratedFingerprints), receipt.bindingPaths || {}) : previous;
    if (previous && previous.legacyProjectionManifest) assertManifestOwnsObserved(previous, publishPrevious);
    if (previous && (previous.legacyUnmarkedManifest || previous.legacyProjectionManifest) && publishPrevious.generatedFingerprints[LEGACY_MANIFEST_NAME] !== previous.manifestDigest) throw fail('MANAGED_CONTENT_CHANGED', 'legacy manifest changed before adoption');
    const released = legacyAdoption ? [
      ...previous.managedPaths.filter((entry) => !receipt.managedPaths.includes(entry)).map((entry) => `${roots.config.managed_root}/${entry}`),
      ...(previous.claudeManagedPaths || []).filter((entry) => !receipt.claudeManagedPaths.includes(entry)).map((entry) => `${roots.claudeManagedRootRelative}/${entry}`),
      ...flattenBindingPaths(previous.bindingPaths || {}).filter((entry) => !flattenBindingPaths(receipt.bindingPaths || {}).some((candidate) => candidate.path === entry.path)).map((entry) => entry.path),
    ].map((name) => ({ name })) : [];
    const published = publishManagedCandidate({
      roots,
      previous: publishPrevious,
      candidateRoot: staged.candidateRoot,
      candidateFiles: Object.keys(staged.inputs.generatedFingerprints),
      candidateFingerprints: staged.inputs.generatedFingerprints,
      claudeCandidateFiles: Object.keys(staged.inputs.claudeGeneratedFingerprints),
      claudeCandidateFingerprints: staged.inputs.claudeGeneratedFingerprints,
      nextReceipt: receipt,
      createRollback: !legacyAdoption,
      adoption: legacyAdoption,
      oldReceiptDigest,
      adoptedBindingPaths,
      transaction: staged.transaction,
    });
    return {
      outputRoot: roots.managedRoot,
      projectRoot: roots.projectRoot,
      receiptPath: roots.receiptPath,
      selectedIds: receipt.selectedIds,
      emittedIds: receipt.emittedIds,
      managedPaths: receipt.managedPaths,
      receipt: published.receipt,
      plan,
      artifact: staged.artifact,
      claudeDiscovery: claudeDiscoveryReport({ roots, provision: options.claudePluginProvision, claudePlan, previous, receipt }),
      ...(legacyAdoption ? { released } : {}),
      ...(legacyAdoption ? { backupPath: published.backupPath } : {}),
      state: previous ? 'UPDATED' : 'INSTALLED',
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // The publication owns the stage once it starts; this only undoes a stage
    // that no publication took over.
    releaseStage(staged.transaction, failure);
  }
}

function validateRelocatableAgentsSkillsProjection(options = {}) {
  return inspectRelocatableProjection(options, { recoverJournal: true });
}

// Projection checks without journal recovery when `recoverJournal` is false,
// so a read-only caller never applies a pending journal's effects.
function inspectRelocatableProjection(options, { recoverJournal }) {
  const errors = [];
  let roots;
  try {
    const inventory = options.inventory || {
      project_agent_projection: {
        scope: 'project',
        owner: 'dhpk.project-agent-projection',
        managed_root: '.agents/skills',
        receipt: '.agents/.dhpk-installed.json',
      },
    };
    roots = resolveRoots({
      sourceRoot: options.sourceRoot || options.root || null,
      projectRoot: options.projectRoot,
      outDir: options.outDir,
      inventory,
      allowMissingSource: true,
    });
    if (recoverJournal) recoverProjectProjectionTransaction(roots);
    const managedStat = lstatOrNull(roots.managedRoot);
    if (!managedStat || managedStat.isSymbolicLink() || !managedStat.isDirectory()) throw fail('MISSING_PROJECTION', 'project projection managed root is missing or unsafe');
    const receipt = readProjectProjectionReceipt(roots);
    if (!receipt) {
      if (lstatOrNull(legacyManifestPath(roots))) {
        return {
          ok: false,
          state: 'LEGACY_UNBOUND',
          classification: 'LEGACY_UNBOUND',
          errors: ['legacy-unbound project projection has no lifecycle receipt; review and run an explicit adopt or repair action'],
          selectedIds: [],
          emittedIds: [],
          runtime: 'NOT_RUN',
          projectRoot: roots.projectRoot,
          outputRoot: roots.managedRoot,
        };
      }
      throw fail('MISSING_RECEIPT', `project projection receipt is missing: ${roots.receiptPath}`);
    }
    if (receipt.legacyUnbound) {
      return {
        ok: false,
        state: 'LEGACY_UNBOUND',
        classification: 'LEGACY_UNBOUND',
        errors: ['legacy-unbound project projection requires explicit adopt or repair before lifecycle ownership can change'],
        selectedIds: receipt.selectedIds,
        emittedIds: receipt.emittedIds,
        runtime: 'NOT_RUN',
        receipt,
        projectRoot: roots.projectRoot,
        outputRoot: roots.managedRoot,
      };
    }
    validateManagedFiles(roots, receipt);
    let providers = null;
    try {
      providers = createProjectAgentProviderAdapters(receipt.hostBindings, {
        entries: receipt.entries.map((entry) => ({ stableId: entry.stableId, name: entry.name, discoveryVisible: entry.discoveryVisible, claudePluginProvided: entry.claudePluginProvided })),
        claudeSourceRoot: receipt.schema === PROJECT_RECEIPT_SCHEMA
          ? roots.claudeManagedRootRelative
          : roots.config.managed_root,
        portableSourceRoot: roots.config.managed_root,
      });
    } catch (error) {
      errors.push(error.message);
    }
    for (const entry of receipt.entries) {
      const portablePaths = [];
      const claudePaths = [];
      if (providers && providers.directory.hosts.length > 0) {
        portablePaths.push(...(entry.sourceFiles || []).map((sourceFile) => `${entry.name}/${sourceFile.path}`));
      }
      if (providers && providers.directory.hosts.includes('claude')) {
        claudePaths.push(...(entry.sourceFiles || []).map((sourceFile) => `${entry.name}/${sourceFile.path}`));
      }
      if (providers && providers.directFile.hosts.length > 0) portablePaths.push(`${entry.name}.md`);
      for (const required of [...new Set(portablePaths)].sort()) {
        if (!receipt.managedPaths.includes(required)) errors.push(`receipt entry is missing generated path: ${required}`);
        else {
          const target = pathIn(roots.managedRoot, required, 'generated projection path');
          const content = fs.readFileSync(target, 'utf8');
          if (containsSecret(content)) errors.push(`possible secret in generated projection: ${required}`);
          if (!required.includes('/') && content.includes(`skills/${entry.name}/SKILL.md`)) {
            errors.push(`AGY direct-file entry contains a source-checkout pointer: ${required}`);
          }
          if (!required.includes('/')) {
            const parsed = parseFrontmatter(content);
            if (!parsed.present || parsed.values.name !== entry.name || !parsed.values.description) {
              errors.push(`AGY direct-file entry has invalid portable frontmatter: ${required}`);
            }
          }
        }
      }
      for (const required of [...new Set(claudePaths)].sort()) {
        if (!receipt.claudeManagedPaths || !receipt.claudeManagedPaths.includes(required)) {
          errors.push(`receipt entry is missing Claude generated path: ${required}`);
          continue;
        }
        const target = pathIn(roots.claudeManagedRoot, required, 'Claude generated projection path');
        const content = fs.readFileSync(target, 'utf8');
        if (containsSecret(content)) errors.push(`possible secret in Claude projection: ${required}`);
      }
      if (providers && providers.directory.hosts.some((hostId) => hostId !== 'claude') && providers.directFile.hosts.length > 0) {
        const directoryPath = pathIn(roots.managedRoot, `${entry.name}/SKILL.md`, 'directory skill path');
        const directPath = pathIn(roots.managedRoot, `${entry.name}.md`, 'AGY direct-file path');
        const directoryStat = lstatOrNull(directoryPath);
        const directStat = lstatOrNull(directPath);
        if (directoryStat && directStat && !fs.readFileSync(directoryPath).equals(fs.readFileSync(directPath))) {
          errors.push(`provider-shaped outputs do not share the same skill body: ${entry.name}`);
        }
      }
    }
    if (options.inventory && (options.sourceRoot || options.root)) {
      const requestedHosts = options.requestedHosts || Object.keys(receipt.hostBindings || {}).sort();
      const plan = compilePlan({
        inventory: options.inventory,
        plan: options.plan,
        profileId: options.profileId || receipt.profileId || 'portable-core',
        requestedHosts,
        selectedStableIds: receipt.declaredSelection === true ? (receipt.selectedIdentities
          ? receipt.selectedIdentities.map((entry) => `${entry.entityKind}:${entry.stableId}`)
          : receipt.selectedIds.map((id) => receipt.entries.some((entry) => entry.stableId === id) ? `skill:${id}` : id)) : options.selectedStableIds,
        declaredSelection: receipt.declaredSelection === true || options.declaredSelection,
      });
      if (plan.planFingerprint !== receipt.planFingerprint) errors.push('receipt plan fingerprint does not match the compiler-owned plan');
      const byId = new Map(inventoryEntries(options.inventory).map((entry) => [entry.identityKey, entry]));
      for (const entry of receipt.entries) {
        const sourceEntry = byId.get(`skill:${entry.stableId}`);
        if (!sourceEntry) continue;
        const sourceDirectory = path.resolve(roots.sourceRoot, sourceEntry.path);
        if (!lstatOrNull(sourceDirectory)) continue;
        const dependencies = resolveStandaloneSkillDependencies(options.inventory, entry.name, roots.sourceRoot);
        for (const dependency of dependencies) {
          assertPhysicalAncestors(dependency.absolute, `standalone dependency '${dependency.source}'`, roots.sourceRoot);
        }
        const currentManifest = sourceManifest(sourceDirectory, dependencies);
        const current = currentManifest.sourceFingerprint;
        if (current !== entry.sourceFingerprint) errors.push(`source fingerprint drifted: ${entry.name}`);
      }
    }
    return {
      ok: errors.length === 0,
      state: errors.length === 0 ? 'VALID' : 'INVALID',
      classification: errors.length === 0 ? 'VALID_RECEIPT_OWNED' : 'MODIFIED_MANAGED',
      errors,
      selectedIds: receipt.selectedIds,
      emittedIds: receipt.emittedIds,
      runtime: 'NOT_RUN',
      receipt,
      projectRoot: roots.projectRoot,
      outputRoot: roots.managedRoot,
    };
  } catch (error) {
    errors.push(error.message);
    return { ok: false, errors, selectedIds: [], emittedIds: [], runtime: 'NOT_RUN' };
  }
}

function operationRoots(options = {}) {
  const projectRoot = options.projectRoot;
  if (!projectRoot) throw fail('INVALID_PROJECT_ROOT', 'projectRoot is required for project projection lifecycle operations');
  const inventory = options.inventory || {
    project_agent_projection: {
      scope: 'project',
      owner: 'dhpk.project-agent-projection',
      managed_root: '.agents/skills',
      receipt: '.agents/.dhpk-installed.json',
    },
  };
  return resolveRoots({ sourceRoot: options.sourceRoot || null, projectRoot, outDir: options.outDir, inventory, allowMissingSource: true });
}

// Read a planning snapshot. The publisher validates ownership again at
// the mutation boundary.
function inspectHostBindingReceipt(options = {}) {
  const roots = operationRoots(options);
  const stat = lstatOrNull(roots.receiptPath);
  if (!stat) return { present: false, receipt: null };
  try {
    const receipt = readJsonFile(roots.receiptPath, 'project projection receipt');
    return { present: true, receipt: receipt && typeof receipt === 'object' && !Array.isArray(receipt) ? receipt : null };
  } catch (_) {
    return { present: true, receipt: null };
  }
}

function isSkillDirectory(directory) {
  const stat = lstatOrNull(directory);
  if (!stat) return false;
  if (stat.isSymbolicLink()) {
    let followed;
    try {
      followed = fs.statSync(directory);
    } catch (_) {
      return false;
    }
    if (!followed.isDirectory()) return false;
  } else if (!stat.isDirectory()) return false;
  const skill = lstatOrNull(path.join(directory, 'SKILL.md'));
  return Boolean(skill && (skill.isFile() || skill.isSymbolicLink()));
}

function rethrowSkillsDirectoryRead(error, directory, unreadableMessage, invalidMessage) {
  if (error && error.projectionCode) throw error;
  if (error && (error.code === 'EACCES' || error.code === 'EPERM')) {
    throw fail('SKILLS_LINK_UNREADABLE', unreadableMessage, { paths: [directory] });
  }
  if (!error || !error.code) throw error;
  throw fail('INVALID_SKILLS_LINK', invalidMessage, { paths: [directory] });
}

// enterDirectory rewraps realpath failures without error.code. Restore that
// cause so EACCES/EPERM still become SKILLS_LINK_UNREADABLE. Budget errors
// keep their missing code because realpath still succeeds.
function directoryReadCause(error, current) {
  if (!error || error.projectionCode || error.code) return error;
  try {
    fs.realpathSync(current);
  } catch (cause) {
    return cause || error;
  }
  return error;
}

function listSkillLeaves(directory) {
  const leaves = [];
  const budget = createTraversalBudget({
    maxDepth: SKILL_WALK_MAX_DEPTH,
    maxEntries: SKILL_WALK_MAX_ENTRIES,
  });
  const walk = (current, relative, depth) => {
    let realDirectory;
    try {
      let entries;
      try {
        realDirectory = budget.enterDirectory(current, depth);
        entries = readDirectoryEntries(current, { budget });
      } catch (error) {
        const cause = directoryReadCause(error, current);
        rethrowSkillsDirectoryRead(
          cause,
          directory,
          `skill directory cannot be read: ${relative || directory}`,
          `skill directory cannot be read: ${cause.message}`,
        );
      }
      for (const entry of entries) {
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          leaves.push(childRelative);
          continue;
        }
        if (entry.isDirectory()) walk(path.join(current, entry.name), childRelative, depth + 1);
        else leaves.push(childRelative);
      }
    } finally {
      if (realDirectory) budget.leaveDirectory(realDirectory);
    }
  };
  walk(directory, '', 0);
  return leaves;
}

function directoryAliasBindingScope(bindingPath) {
  return bindingPath !== CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT
    && !bindingPath.startsWith(`${CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT}/`);
}

function directoryAliasReceipt(roots) {
  if (readTransactionJournal(roots)) {
    throw fail('PENDING_PROJECTION_JOURNAL', 'project projection has a pending journal; run `node scripts/ci/install-native-shared-skills.js recover --project-root <dir>` from a dhpk checkout before Claude duplicate remediation');
  }
  if (!lstatOrNull(roots.receiptPath)) throw fail('MISSING_RECEIPT', 'project projection receipt is missing');
  let receiptBytes;
  try {
    receiptBytes = readPhysicalFile(roots.receiptPath, 'project projection receipt');
  } catch (error) {
    throw error.projectionCode ? error : fail('INVALID_RECEIPT', `project projection receipt is invalid: ${error.message}`);
  }
  let receipt;
  try {
    receipt = validateReceipt(JSON.parse(receiptBytes.toString('utf8')), roots, {
      bindingScope: directoryAliasBindingScope,
    });
  } catch (error) {
    throw error.projectionCode ? error : fail('INVALID_RECEIPT', `project projection receipt is invalid: ${error.message}`);
  }
  if (!receipt) throw fail('MISSING_RECEIPT', 'project projection receipt is missing');
  validateManagedFiles(roots, receipt, { bindingScope: directoryAliasBindingScope });
  return receipt;
}

function classifyDirectorySkill(skill, receipt, providedIds) {
  const entry = (receipt.entries || []).find((candidate) => candidate && candidate.name === skill.name);
  const base = { name: skill.name, path: `${CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT}/${skill.name}` };
  if (!entry) return { retain: true, ...base, stableId: null, reason: 'project-owned' };
  if (!providedIds.has(entry.stableId)) return { retain: true, ...base, stableId: entry.stableId, reason: 'receipt-owned' };
  const known = new Set(entry.generatedPaths || []);
  const leaves = listSkillLeaves(skill.dir);
  const unknown = leaves.some((relative) => !known.has(`${skill.name}/${relative}`));
  if (unknown) return { retain: true, ...base, stableId: entry.stableId, reason: 'unknown-files' };
  return { retain: false, ...base, stableId: entry.stableId };
}

function planClaudeSkillsDirectoryConversion({ projectRoot, pluginProvision = null, env = process.env } = {}) {
  const link = classifyClaudeSkillsLink(projectRoot);
  if (link.kind === 'broken') throw fail('INVALID_SKILLS_LINK', '.claude/skills is a broken symlink');
  if (link.kind === 'outside') throw fail('PATH_ESCAPE', '.claude/skills resolves outside the project', { paths: [link.path] });
  if (link.kind === 'unreadable') throw fail('SKILLS_LINK_UNREADABLE', '.claude/skills cannot be read', { paths: [link.path] });
  if (link.kind !== 'alias') return { mode: 'not-alias', link };
  if (!pluginProvision || pluginProvision.status !== 'ENABLED' || !Array.isArray(pluginProvision.providedIdentities)) {
    throw fail('CLAUDE_PLUGIN_STATE_UNKNOWN', 'Claude plugin state is not an enabled dhpk@dhpk catalog');
  }
  const roots = operationRoots({ projectRoot });
  const receipt = directoryAliasReceipt(roots);
  const providedIds = new Set(pluginProvision.providedIdentities
    .filter((identity) => identity && typeof identity.stableId === 'string')
    .map((identity) => identity.stableId));
  let names;
  try {
    names = fs.readdirSync(link.real, { withFileTypes: true });
  } catch (error) {
    rethrowSkillsDirectoryRead(
      error,
      link.real,
      '.agents/skills cannot be read',
      `.agents/skills cannot be read: ${error.message}`,
    );
  }
  const excluded = [];
  const retained = [];
  for (const entry of names.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith('.') || !SAFE_NAME.test(entry.name)) continue;
    const dir = path.join(link.real, entry.name);
    if (!isSkillDirectory(dir)) continue;
    const decision = classifyDirectorySkill({ name: entry.name, dir }, receipt, providedIds);
    if (decision.retain) retained.push({ stableId: decision.stableId, name: decision.name, path: decision.path, reason: decision.reason });
    else excluded.push({ stableId: decision.stableId, name: decision.name, path: decision.path });
  }
  const tracking = skillsAlias.gitTrackingOfSkillsLink(roots.projectRoot, env);
  return {
    mode: 'alias', roots, receipt, link, tracking, excluded, retained, projectRoot: roots.projectRoot,
  };
}

function directoryConversionReport(plan, state) {
  return {
    ok: true,
    state,
    mode: 'directory-symlink',
    tracked: plan.tracking.state === 'tracked',
    requiresOptIn: state !== 'UPDATED' && plan.tracking.state === 'tracked',
    tracking: plan.tracking.state,
    excluded: plan.excluded,
    retained: plan.retained,
    projectRoot: plan.projectRoot,
  };
}

function previewClaudeSkillsDirectoryConversion(options = {}) {
  const plan = planClaudeSkillsDirectoryConversion(options);
  if (plan.mode !== 'alias') return { ok: true, mode: 'not-alias', link: plan.link, projectRoot: options.projectRoot || null };
  return directoryConversionReport(plan, 'PREVIEW');
}

// Build the replacement inside this transaction's backup, then swap it in
// with two separate renames. One effectBatch plans both renames before either
// runs, and recovery then reports RECOVERY_CONFLICT. Recording the new links
// under `.claude/skills` while that path is still a symlink is refused because
// an ancestor is a symlink.
function applyClaudeSkillsDirectoryConversion({
  projectRoot, pluginProvision = null, replaceTrackedSymlink = false, afterStep = null, env = process.env,
} = {}) {
  const plan = planClaudeSkillsDirectoryConversion({ projectRoot, pluginProvision, env });
  if (plan.mode !== 'alias') return { ok: true, state: 'UNCHANGED', mode: 'not-alias', projectRoot };
  if (plan.tracking.state === 'unknown') {
    throw fail('GIT_TRACKING_UNKNOWN', 'git could not tell whether .claude/skills is tracked; the symlink was not changed');
  }
  if (plan.tracking.state === 'tracked' && replaceTrackedSymlink !== true) {
    throw fail('TRACKED_SYMLINK_REQUIRES_OPT_IN', '.claude/skills is tracked by git; pass --replace-tracked-symlink to replace it');
  }
  const { roots, link, retained } = plan;
  const token = transactionToken();
  const backupName = `${DIRECTORY_ALIAS_BACKUP_PREFIX}${token}`;
  const backup = path.join(roots.agentsRoot, backupName);
  const replacement = path.join(backup, 'replacement');
  const original = path.join(backup, 'original-link');
  const skillsPath = path.join(roots.projectRoot, '.claude', 'skills');
  const tx = beginTransaction(roots, {
    phase: 'prepared', backupName, rollbackStageName: '.none', stageName: '.none',
    ownedPaths: OWNED_PATH_ALLOWLIST.slice(),
  }, afterStep);
  let published = false;
  const renameEffect = (fromAbs, toAbs, check) => {
    const from = effectRelative(roots, fromAbs);
    const to = effectRelative(roots, toAbs);
    tx.effect('rename', { from, to }, { kind: 'rename', args: { from: to, to: from } }, () => {
      check();
      journalCore.applyEffect(roots.projectRoot, { kind: 'rename', args: { from, to } }, { forward: true });
    });
  };
  try {
    recordTransientDirectory(tx, backup);
    fs.mkdirSync(replacement);
    for (const skill of retained) {
      const target = path.posix.relative('.claude/skills', `.agents/skills/${skill.name}`);
      if (!safeLinkTarget(target)) throw fail('UNSAFE_PATH', `unsafe skill link target: ${target}`, { paths: [skill.path] });
      fs.symlinkSync(target, path.join(replacement, skill.name));
    }
    tx.setPhase('publishing');
    renameEffect(skillsPath, original, () => {
      const stat = lstatOrNull(skillsPath);
      if (!stat || !stat.isSymbolicLink() || fs.readlinkSync(skillsPath) !== link.readlink) {
        throw fail('MANAGED_CONTENT_CHANGED', '.claude/skills changed before conversion', { paths: ['.claude/skills'] });
      }
    });
    renameEffect(replacement, skillsPath, () => {
      const stat = lstatOrNull(replacement);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        throw fail('MANAGED_CONTENT_CHANGED', 'staged skill directory changed before conversion');
      }
    });
    tx.publish(cleanupEffects(roots, tx.journal));
    published = true;
    tx.finish();
    return directoryConversionReport(plan, 'UPDATED');
  } catch (error) {
    if (!published && !isSimulatedCrash(error)) tx.rollBack();
    throw error;
  }
}

// Withdraw only already-published Claude links whose stable identities are
// supplied by an enabled package plugin.  This is intentionally narrower than
// a projection update: the duplicate-remediation command must not rebuild
// shared content or touch another Host's bindings.  The receipt and selected
// links move through the same crash-safe journal used by projection writes.
function planClaudePluginBindings({ projectRoot, stableIds = [] } = {}) {
  const roots = operationRoots({ projectRoot });
  if (!Array.isArray(stableIds) || stableIds.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw fail('INVALID_INPUT', 'stableIds must be a non-empty string array');
  }
  const requested = new Set(stableIds);
  if (readTransactionJournal(roots)) {
    throw fail('PENDING_PROJECTION_JOURNAL', 'project projection has a pending journal; run `node scripts/ci/install-native-shared-skills.js recover --project-root <dir>` from a dhpk checkout before Claude duplicate remediation');
  }
  const receiptBytes = readPhysicalFile(roots.receiptPath, 'project projection receipt');
  let receipt;
  try {
    receipt = validateReceipt(JSON.parse(receiptBytes.toString('utf8')), roots);
  } catch (error) {
    throw error.projectionCode ? error : fail('INVALID_RECEIPT', `project projection receipt is invalid: ${error.message}`);
  }
  if (!receipt) throw fail('MISSING_RECEIPT', 'project projection receipt is missing');
  validateManagedFiles(roots, receipt);
  const bindingPaths = normalizeBindingPaths(receipt.bindingPaths || {}, roots, 'project projection binding paths', {
    allowClaudeRoot: receipt.schema === PROJECT_RECEIPT_SCHEMA,
  });
  const claudeBindings = bindingPaths.claude || [];
  const candidates = claudeBindings.filter((binding) => {
    const entry = (receipt.entries || []).find((candidate) => `${CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT}/${candidate.name}` === binding.path);
    return entry && requested.has(entry.stableId) && entry.claudePluginProvided !== true;
  });
  return { roots, receipt, receiptDigest: sha256Hex(receiptBytes), bindingPaths, candidates, projectRoot: roots.projectRoot };
}

// Preview of a Claude Host Binding withdrawal; it only reads. The plan
// refuses a pending journal, and the projection check skips journal recovery.
function previewClaudePluginBindingWithdrawal({ projectRoot, stableIds = [] } = {}) {
  const plan = planClaudePluginBindings({ projectRoot, stableIds });
  const validation = inspectRelocatableProjection({ projectRoot }, { recoverJournal: false });
  if (!validation.ok) {
    return { ok: false, classification: validation.classification || 'INVALID_RECEIPT', errors: validation.errors, candidates: [], plan };
  }
  const candidates = plan.candidates.map((binding) => {
    const entry = plan.receipt.entries.find((candidate) => `${CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT}/${candidate.name}` === binding.path);
    return { stableId: entry.stableId, path: binding.path };
  }).sort((left, right) => left.stableId.localeCompare(right.stableId));
  return { ok: true, classification: validation.classification, errors: [], candidates, plan };
}

// Withdrawal requires a fully valid projection: any validation error, even
// one unrelated to Claude bindings, refuses the change.
function withdrawClaudePluginBindings({ projectRoot, stableIds = [], pluginProvision = null, afterStep = null } = {}) {
  const preview = previewClaudePluginBindingWithdrawal({ projectRoot, stableIds });
  if (!preview.ok) {
    throw fail(preview.classification, `Claude binding withdrawal refused: ${preview.errors.join('; ')}`, { errors: preview.errors });
  }
  const { roots, receipt, receiptDigest, bindingPaths, candidates } = preview.plan;
  if (candidates.length === 0) return { ok: true, state: 'UNCHANGED', withdrawnPaths: [], receipt };

  if (!pluginProvision) throw fail('INVALID_INPUT', 'pluginProvision is required to withdraw Claude bindings');
  const candidatePaths = new Set(candidates.map((binding) => binding.path));
  const nextBindingPaths = Object.fromEntries(Object.entries(bindingPaths)
    .map(([host, bindings]) => [host, bindings.filter((binding) => !candidatePaths.has(binding.path))]));
  const nextEntries = (receipt.entries || []).map((entry) => candidatePaths.has(`${CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT}/${entry.name}`)
    ? { ...entry, claudePluginProvided: true }
    : entry);
  // The descriptor must list every flagged entry, including identities an
  // earlier projection run already withdrew, or the receipt fails validation.
  const pluginProvidedStableIds = [...new Set(nextEntries
    .filter((entry) => entry.claudePluginProvided === true).map((entry) => entry.stableId))].sort();
  const nextHostBindings = {
    ...receipt.hostBindings,
    claude: { ...receipt.hostBindings.claude, pluginProvision: {
      schema: pluginProvision.schema,
      status: 'ENABLED',
      pluginId: pluginProvision.pluginId,
      pluginVersion: pluginProvision.pluginVersion,
      catalogDigest: pluginProvision.catalogDigest,
      pluginProvidedStableIds,
    } },
  };
  const nextReceipt = {
    ...receipt,
    bindingPaths: nextBindingPaths,
    hostBindings: nextHostBindings,
    bindings: nextHostBindings,
    entries: nextEntries,
  };
  const sealedNextReceipt = sealReceipt(nextReceipt);
  validateReceipt(sealedNextReceipt, roots);
  const token = transactionToken();
  const backup = path.join(roots.agentsRoot, `.dhpk-duplicate-remediation-${token}`);
  const receiptDigestBefore = receiptDigest;
  const tx = beginTransaction(roots, { phase: 'prepared', backupName: path.basename(backup), rollbackStageName: '.none', stageName: '.none' }, afterStep);
  let published = false;
  try {
    recordTransientDirectory(tx, backup);
    const backupSteps = candidates.map((binding) => {
      const source = bindingDestinationIn(roots, binding.path, 'Claude duplicate binding');
      const target = path.join(backup, 'bindings', binding.path);
      return {
        kind: 'rename',
        args: { from: effectRelative(roots, source), to: effectRelative(roots, target) },
        inverse: { kind: 'rename', args: { from: effectRelative(roots, target), to: effectRelative(roots, source) } },
        before: () => {
          const stat = lstatOrNull(source);
          if (!stat || !stat.isSymbolicLink() || fs.readlinkSync(source) !== binding.target) {
            throw fail('MANAGED_CONTENT_CHANGED', `receipt-owned Claude binding changed before removal: ${binding.path}`, { paths: [binding.path] });
          }
        },
      };
    });
    tx.setPhase('publishing');
    const receiptBackup = path.join(backup, 'receipt.json');
    backupSteps.push({
      kind: 'rename',
      args: { from: effectRelative(roots, roots.receiptPath), to: effectRelative(roots, receiptBackup) },
      inverse: { kind: 'rename', args: { from: effectRelative(roots, receiptBackup), to: effectRelative(roots, roots.receiptPath) } },
      before: () => {
        if (!lstatOrNull(roots.receiptPath) || sha256Hex(fs.readFileSync(roots.receiptPath)) !== receiptDigestBefore) {
          throw fail('RECEIPT_CHANGED', 'project projection receipt changed before remediation');
        }
      },
    });
    tx.effectBatch(backupSteps);
    const receiptRelative = effectRelative(roots, roots.receiptPath);
    const receiptDigest = receiptFileDigest(sealedNextReceipt);
    tx.effect('write-file', { path: receiptRelative, digest: receiptDigest }, {
      kind: 'remove', args: { paths: [receiptRelative], mode: 'file', digest: receiptDigest },
    }, () => writeAtomicJson(roots.receiptPath, sealedNextReceipt, roots.projectRoot));
    tx.publish(cleanupEffects(roots, tx.journal));
    published = true;
    tx.finish();
    return { ok: true, state: 'UPDATED', withdrawnPaths: candidates.map((binding) => binding.path).sort(), receipt: sealedNextReceipt };
  } catch (error) {
    if (!published && !isSimulatedCrash(error)) tx.rollBack();
    throw error;
  }
}

function uninstallAgentsSkillsProjection(options = {}) {
  try {
    refuseHold(options);
    const roots = operationRoots(options);
    // 先驗證原始收據，再隔離並比對原始位元組，避免以過期所有權刪除使用者內容。
    readProjectionReceipt(roots, { allowLegacyClaudeDiscovery: true, releaseLegacy: true });
    ensureDirectory(roots.projectRoot, 'project root', roots.projectRoot);
    ensureDirectory(roots.agentsRoot, 'project agents root', roots.projectRoot);
    recoverProjectProjectionTransaction(roots);
    const receipt = readProjectionReceipt(roots, { allowLegacyClaudeDiscovery: true, releaseLegacy: true });
    if (!receipt) {
      if (lstatOrNull(legacyManifestPath(roots))) throw fail('LEGACY_UNBOUND', 'legacy project projection has no lifecycle receipt and cannot be removed automatically');
      return { ok: true, state: 'ABSENT', removedPaths: [], preservedPaths: [], projectRoot: roots.projectRoot };
    }
    if (receipt.generatorVersion === '2.0.0' && !Object.prototype.hasOwnProperty.call(receipt, 'fingerprint_algorithm')) {
      const observed = fs.readFileSync(roots.receiptPath);
      const observedReceipt = validateReceipt(JSON.parse(observed), roots, { allowLegacyClaudeDiscovery: true, releaseLegacy: true });
      if (observedReceipt.receiptFingerprint !== receipt.receiptFingerprint) {
        throw fail('RECEIPT_CHANGED', 'project projection receipt changed before release');
      }
      const quarantine = path.join(roots.agentsRoot, `.dhpk-released-receipt-${crypto.randomBytes(12).toString('hex')}`);
      fs.renameSync(roots.receiptPath, quarantine);
      const quarantined = lstatOrNull(quarantine);
      if (!quarantined || quarantined.isSymbolicLink() || !quarantined.isFile() || !fs.readFileSync(quarantine).equals(observed)) {
        if (!lstatOrNull(roots.receiptPath)) fs.renameSync(quarantine, roots.receiptPath);
        throw fail('RECEIPT_CHANGED', 'project projection receipt changed during release');
      }
      fs.unlinkSync(quarantine);
      const preservedPaths = [...receipt.managedPaths.map((entry) => `${roots.config.managed_root}/${entry}`), ...(receipt.claudeManagedPaths || []).map((entry) => `${roots.claudeManagedRootRelative}/${entry}`), ...flattenBindingPaths(receipt.bindingPaths || {}).map((entry) => entry.path)];
      return { ok: true, state: 'REMOVED', removedPaths: [], preservedPaths, released: preservedPaths.map((entry) => ({ name: entry })), projectRoot: roots.projectRoot };
    }
    // A link that was deleted by hand needs no proof before its removal.
    validateManagedFiles(roots, receipt, { requireBindings: false });
    const published = publishManagedCandidate({
      roots,
      previous: receipt,
      candidateRoot: null,
      candidateFiles: [],
      candidateFingerprints: {},
      nextReceipt: null,
      createRollback: false,
      afterStep: options.afterStep || null,
      journal: options.journal || null,
    });
    return { ok: true, state: 'REMOVED', removedPaths: receipt.managedPaths, preservedPaths: [], projectRoot: roots.projectRoot, published };
  } catch (error) {
    if (isSimulatedCrash(error)) throw error;
    return {
      ok: false,
      state: error.projectionCode === 'MANAGED_CONTENT_CHANGED' ? 'MODIFIED_MANAGED' : 'BLOCKED',
      code: error.projectionCode || 'UNINSTALL_FAILED',
      error: { code: error.projectionCode || 'UNINSTALL_FAILED', message: error.message },
      preservedPaths: error.projectionDetails && error.projectionDetails.paths || [],
    };
  }
}

function snapshotReceipt(roots, receipt) {
  if (!receipt || !receipt.rollback
    || ![PROJECT_ROLLBACK_SCHEMA, LEGACY_PROJECT_ROLLBACK_SCHEMA].includes(receipt.rollback.schema)) {
    throw fail('NO_ROLLBACK', 'project projection has no valid rollback snapshot');
  }
  const rollbackRoot = path.resolve(roots.projectRoot, receipt.rollback.root);
  if (!isInside(roots.projectRoot, rollbackRoot) || rollbackRoot !== path.join(roots.agentsRoot, '.dhpk-projection-rollback')) throw fail('INVALID_ROLLBACK', 'rollback snapshot root is unsafe');
  const snapshotReceipt = readJsonFile(path.join(rollbackRoot, receipt.rollback.receipt), 'rollback receipt');
  validateReceipt(snapshotReceipt, roots);
  const filesRoot = path.join(rollbackRoot, receipt.rollback.files);
  const groupedLayout = receipt.rollback.schema === PROJECT_ROLLBACK_SCHEMA || receipt.rollback.layout === 'grouped';
  const managedSnapshotRoot = groupedLayout
    ? path.join(filesRoot, 'managed')
    : filesRoot;
  const claudeSnapshotRoot = path.join(filesRoot, 'claude-managed');
  for (const relative of snapshotReceipt.managedPaths) {
    const source = pathIn(managedSnapshotRoot, relative, 'rollback snapshot file');
    const stat = lstatOrNull(source);
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || sha256Hex(fs.readFileSync(source)) !== snapshotReceipt.generatedFingerprints[relative]) {
      throw fail('INVALID_ROLLBACK', `rollback snapshot is incomplete or drifted: ${relative}`, { paths: [relative] });
    }
  }
  for (const relative of snapshotReceipt.claudeManagedPaths || []) {
    const source = pathIn(claudeSnapshotRoot, relative, 'Claude rollback snapshot file');
    const stat = lstatOrNull(source);
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || sha256Hex(fs.readFileSync(source)) !== snapshotReceipt.claudeGeneratedFingerprints[relative]) {
      throw fail('INVALID_ROLLBACK', `Claude rollback snapshot is incomplete or drifted: ${relative}`, { paths: [relative] });
    }
  }
  const expected = fingerprint({
    receipt: snapshotReceipt,
    files: groupedLayout
      ? [
        ...snapshotReceipt.managedPaths.map((relative) => ({ root: 'managed', relative, fingerprint: snapshotReceipt.generatedFingerprints[relative] })),
        ...(snapshotReceipt.claudeManagedPaths || []).map((relative) => ({ root: 'claude', relative, fingerprint: snapshotReceipt.claudeGeneratedFingerprints[relative] })),
      ].sort((left, right) => `${left.root}/${left.relative}`.localeCompare(`${right.root}/${right.relative}`))
      : snapshotReceipt.managedPaths.map((relative) => ({ relative, fingerprint: snapshotReceipt.generatedFingerprints[relative] })).sort((left, right) => left.relative.localeCompare(right.relative)),
  });
  if (expected !== receipt.rollback.fingerprint) throw fail('INVALID_ROLLBACK', 'rollback snapshot fingerprint is invalid');
  return { receipt: snapshotReceipt, filesRoot: managedSnapshotRoot, claudeFilesRoot: claudeSnapshotRoot };
}

function rollbackAgentsSkillsProjection(options = {}) {
  try {
    const roots = operationRoots(options);
    readProjectProjectionReceipt(roots);
    ensureDirectory(roots.projectRoot, 'project root', roots.projectRoot);
    ensureDirectory(roots.agentsRoot, 'project agents root', roots.projectRoot);
    ensureDirectory(roots.managedRoot, 'project managed root', roots.projectRoot);
    recoverProjectProjectionTransaction(roots);
    const current = readProjectProjectionReceipt(roots);
    if (!current) return { ok: false, state: 'BLOCKED', code: 'MISSING_RECEIPT', error: { code: 'MISSING_RECEIPT', message: 'project projection receipt is missing' } };
    validateManagedFiles(roots, current);
    const snapshot = snapshotReceipt(roots, current);
    const candidateFiles = snapshot.receipt.managedPaths.slice().sort();
    const candidateFingerprints = snapshot.receipt.generatedFingerprints;
    const { transaction, stage: candidateStage } = openStage(roots, 'rollback-candidate', options.afterStep || null);
    let failure = null;
    try {
      // The candidate stage is recorded; copies into it are covered by that record.
      const candidateRoot = path.join(candidateStage, 'published');
      fs.mkdirSync(candidateRoot, { recursive: true });
      for (const relative of candidateFiles) {
        const source = pathIn(snapshot.filesRoot, relative, 'rollback candidate source');
        const target = path.join(candidateRoot, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
      }
      const claudeCandidateFiles = (snapshot.receipt.claudeManagedPaths || []).slice().sort();
      for (const relative of claudeCandidateFiles) {
        const source = pathIn(snapshot.claudeFilesRoot, relative, 'Claude rollback candidate source');
        const target = path.join(candidateRoot, CLAUDE_ARTIFACT_ROOT, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
      }
      const published = publishManagedCandidate({
        roots,
        previous: current,
        candidateRoot,
        candidateFiles,
        candidateFingerprints,
        claudeCandidateFiles,
        claudeCandidateFingerprints: snapshot.receipt.claudeGeneratedFingerprints || {},
        nextReceipt: snapshot.receipt,
        // rollback 回到納管前的狀態：被 --adopt/--repair 接管的連結在同一交易內恢復為未納管的原連結。
        restoredBindingPaths: current.rollback.adoptedBindingPaths || {},
        transaction,
      });
      return { ok: true, state: 'ROLLED_BACK', receipt: published.receipt, removedPaths: [], preservedPaths: [], projectRoot: roots.projectRoot };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      releaseStage(transaction, failure);
    }
  } catch (error) {
    if (isSimulatedCrash(error)) throw error;
    return {
      ok: false,
      state: error.projectionCode === 'MANAGED_CONTENT_CHANGED' ? 'MODIFIED_MANAGED' : 'BLOCKED',
      code: error.projectionCode || 'ROLLBACK_FAILED',
      error: { code: error.projectionCode || 'ROLLBACK_FAILED', message: error.message },
      preservedPaths: error.projectionDetails && error.projectionDetails.paths || [],
    };
  }
}

module.exports = {
  PROJECT_RECEIPT_SCHEMA,
  PROJECT_ROLLBACK_SCHEMA,
  PROJECT_TRANSACTION_SCHEMA,
  GENERATOR_VERSION,
  materializeRelocatableAgentsSkillsProjection,
  validateRelocatableAgentsSkillsProjection,
  uninstallAgentsSkillsProjection,
  removeAgentsSkillsProjection: uninstallAgentsSkillsProjection,
  rollbackAgentsSkillsProjection,
  projectionJournalParticipant,
  recoverAgentsSkillsProjection: (options = {}) => recoverProjectProjectionTransaction(operationRoots(options), { afterStep: options.afterStep || null }),
  readProjectProjectionReceipt,
  inspectHostBindingReceipt,
  planClaudePluginBindings,
  previewClaudePluginBindingWithdrawal,
  withdrawClaudePluginBindings,
  previewClaudeSkillsDirectoryConversion,
  applyClaudeSkillsDirectoryConversion,
  inspectProjectProjectionBoundaries,
  // Test seams for the effect journal; not part of the installer contract.
  __testing: { SimulatedCrash },
};
