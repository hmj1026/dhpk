#!/usr/bin/env node
'use strict';

// Regenerate both physical projections in disposable roots and compare their
// complete byte fingerprints with the committed artifacts (or, for the
// on-demand Agent, Cursor and AGY packages, with a fresh on-demand build).  This is a package
// gate, not a consumer proof: the latter remains NOT_RUN/UNAVAILABLE unless a
// real client is explicitly invoked.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  materializeAgentPluginPackage,
  validateAgentPluginPackage,
  fingerprintDir: fingerprintDirectory,
} = require('../lib/agent-plugin-package');
const {
  materializeCursorPackage,
  validateCursorPackage,
  fingerprintDir: fingerprintCursor,
  sanitizeMarkdownLinks: sanitizeCursorLinks,
} = require('../lib/cursor-plugin-package');
const {
  materializeAgyPluginPackage,
  validateAgyPluginPackage,
  sanitizeMarkdownLinks: sanitizeAgyLinks,
  projectAgyRuleContent,
} = require('../lib/agy-plugin-package');
const {
  SURFACE_OWNERS,
  validateSurfaceReceipt,
  resolveGeneratedFromTree,
  assertCleanSourceCheckout,
} = require('../lib/platform-provenance');
const { sha256Hex } = require('../lib/content-fingerprint');
const { readSourceVersion } = require('../lib/host-manifests');
const { readTree } = require('../lib/file-tree');
const { resolveStacksSharedHookPythonLibs } = require('./gen-claude-marketplace-package');
const {
  checkDirectoryPlugin, checkCursorPlugin, checkAgyPlugin, runClaudeValidate,
} = require('../lib/publication-conformance');
const { DIRECTORY_FILE_LIMIT, fileBudgetHeadroomWarning } = require('../lib/directory-plugin-conformance');
const { validateDirectoryPlugin } = require('./validate-directory-plugin');
const { resolveCapabilitySelection, bindSurfaceSelection, resolveCapabilitySurfaceSelection } = require('../lib/capability-bundle-selection');
const {
  isOnDemandSurface,
  onDemandPackageDir,
  onDemandRelativeDir,
  withOnDemandLocks,
} = require('../lib/on-demand-packages');
const { execute: executeDistribution } = require('../lib/dhpk-distribution');
const { rewriteCursorHarnessBody, cursorDocumentDestinationName } = require('../lib/cursor-harness-adapt');

const ROOT = path.join(__dirname, '..', '..');
const SURFACES = Object.freeze(['agent-plugin', 'cursor-plugin', 'agy-plugin', 'directory-plugin']);
const SURFACE_DEPENDENCIES = Object.freeze({
  'agent-plugin': Object.freeze([]),
  'cursor-plugin': Object.freeze(['agent-plugin']),
  'agy-plugin': Object.freeze([]),
  'directory-plugin': Object.freeze([]),
});

// Physical package directory relative to the checkout: committed packages live
// at their owner path, on-demand packages in the gitignored build directory.
function physicalPackageRelative(surface) {
  return isOnDemandSurface(surface) ? onDemandRelativeDir(surface) : SURFACE_OWNERS[surface];
}

// On-demand packages have no committed tree: build one, then verify the build
// (structure, receipt, and that a second generation is byte-identical).
function buildOnDemandPackage(root, surface) {
  const built = executeDistribution(['build', surface], root);
  if (!built.ok) {
    const detail = built.error || JSON.stringify((built.payload && built.payload.errors) || built.payload);
    throw new Error(`${surface} on-demand build failed: ${detail}`);
  }
  return onDemandPackageDir(root, surface);
}

function resolveSurfaceSelection(requested = null, dependencyMap = SURFACE_DEPENDENCIES) {
  const values = requested === null || requested.length === 0 ? SURFACES : requested;
  if (!Array.isArray(values) || values.length === 0) return { ok: false, error: 'at least one package surface is required' };
  const unique = [...new Set(values)];
  const unknown = unique.filter((surface) => !SURFACES.includes(surface));
  if (unknown.length > 0) return { ok: false, error: `unknown package surface '${unknown[0]}'` };
  const resolved = new Set(unique);
  const pending = [...resolved];
  while (pending.length > 0) {
    const surface = pending.shift();
    const dependencies = dependencyMap && dependencyMap[surface];
    if (!Array.isArray(dependencies)) return { ok: false, error: `missing dependency metadata for package surface '${surface}'` };
    for (const dependency of dependencies) {
      if (!SURFACES.includes(dependency)) return { ok: false, error: `unknown dependency '${dependency}' for package surface '${surface}'` };
      if (!resolved.has(dependency)) {
        resolved.add(dependency);
        pending.push(dependency);
      }
    }
  }
  return {
    ok: true,
    requested: SURFACES.filter((surface) => unique.includes(surface)),
    resolved: SURFACES.filter((surface) => resolved.has(surface)),
  };
}

function parseArgs(argv) {
  const selected = [];
  let root = ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--surface' || arg === '--surfaces') {
      const value = argv[++index];
      if (!value) return { ok: false, status: 2, error: `${arg} requires a value` };
      selected.push(...value.split(',').map((surface) => surface.trim()).filter(Boolean));
    } else if (arg.startsWith('--surface=') || arg.startsWith('--surfaces=')) {
      selected.push(...arg.slice(arg.indexOf('=') + 1).split(',').map((surface) => surface.trim()).filter(Boolean));
    } else if (arg === '--repo-root') {
      root = argv[++index];
      if (!root) return { ok: false, status: 2, error: '--repo-root requires a value' };
    } else if (arg.startsWith('--repo-root=')) {
      root = arg.slice('--repo-root='.length);
      if (!root) return { ok: false, status: 2, error: '--repo-root requires a value' };
    } else {
      return { ok: false, status: 2, error: `unknown argument '${arg}'` };
    }
  }
  const selection = resolveSurfaceSelection(selected.length > 0 ? selected : null);
  if (!selection.ok) return { ok: false, status: 2, error: selection.error };
  return { ok: true, root: path.resolve(root), explicit: selected.length > 0, ...selection };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sourceCommit(root, fallback) {
  const result = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : fallback;
}

function profileSelectionFromReceipt({ root, receipt, surface, inventory, profiles, moduleCatalog }) {
  if (!receipt) return null;
  const standalone = receipt && (receipt.selectionMode === 'standalone' || receipt.profileId === 'standalone');
  if (!receipt.profileId && !standalone) return null;
  const required = ['selectedStableIds', 'selectionFingerprint', 'selectionPolicyVersion'];
  for (const field of required) {
    if (receipt[field] === undefined || receipt[field] === null) {
      throw new Error(`${surface} provenance is missing profile selection field '${field}'`);
    }
  }
  // A receipt intentionally contains only the public selection identity.  The
  // compiler plan includes its normalized profile definition and source
  // fingerprints too, so reconstruct the same complete selection used by the
  // distribution command instead of fabricating a partial authority object.
  const resolved = resolveCapabilitySurfaceSelection({
    inventory,
    profiles,
    moduleCatalog,
    profileId: standalone ? null : receipt.profileId,
    skillIds: [],
    standaloneSkillIds: standalone ? receipt.requestedStableIds : undefined,
    surface,
    sourceInputs: { profileId: standalone ? null : receipt.profileId, skillIds: [], standaloneSkillIds: standalone ? receipt.requestedStableIds : [] },
    policyVersion: inventory.profile_policy && inventory.profile_policy.version,
  });
  if (!resolved.ok) {
    const action = resolved.stage === 'bind' ? 'bound' : 'resolved';
    throw new Error(`${surface} profile selection cannot be ${action}: ${resolved.error.message}`);
  }
  const expected = resolved.value;
  const receiptEmitted = receipt.emittedStableIds || receipt.selectedStableIds;
  if (JSON.stringify(receipt.selectedStableIds) !== JSON.stringify(expected.selectedStableIds)
    || JSON.stringify(receiptEmitted) !== JSON.stringify(expected.emittedStableIds)
    || receipt.compatibilityMode !== expected.compatibilityMode
    || (standalone && expected.selectionMode !== 'standalone')
    || receipt.selectionPolicyVersion !== expected.selectionPolicyVersion
    || receipt.selectionFingerprint !== expected.selectionFingerprint
    || (receipt.surfaceSelectionFingerprint && receipt.surfaceSelectionFingerprint !== expected.surfaceSelectionFingerprint)) {
    throw new Error(`${surface} provenance profile selection does not match canonical inputs`);
  }
  return expected;
}

function verifyAgent({ root, targetCommit, targetTree, inventory, profiles, moduleCatalog, version, tracked, temp }) {
  const trackedProvenance = readJson(path.join(tracked, 'provenance.json'));
  const generated = materializeAgentPluginPackage({
    inventory,
    root,
    outDir: temp,
    version,
    sourceCommit: trackedProvenance.sourceCommit || sourceCommit(root, 'unknown'),
    profileSelection: profileSelectionFromReceipt({ root, receipt: trackedProvenance, surface: 'agent-plugin', inventory, profiles, moduleCatalog }),
  });
  const structural = validateAgentPluginPackage(temp);
  const receipt = validateSurfaceReceipt(readJson(path.join(tracked, 'provenance.json')), 'agent-plugin', { root, targetCommit, targetTree });
  const fingerprintMatches = fingerprintDirectory(temp) === fingerprintDirectory(tracked);
  return {
    structural: structural.ok ? 'PASS' : 'FAIL',
    receipt: receipt.ok ? 'PASS' : 'FAIL',
    deterministic: fingerprintMatches ? 'PASS' : 'FAIL',
    selectedSkills: generated.skillNames.length,
    selectedSkillIds: generated.skillIds,
    errors: [...structural.errors, ...receipt.errors, ...(fingerprintMatches ? [] : ['tracked Agent Plugin fingerprint drifted'])],
  };
}

function verifyCursor({ root, targetCommit, targetTree, inventory, profiles, moduleCatalog, version, tracked, temp }) {
  const trackedProvenance = readJson(path.join(tracked, 'provenance.json'));
  const generated = materializeCursorPackage({
    inventory,
    root,
    outDir: temp,
    version,
    sourceCommit: trackedProvenance.sourceCommit || sourceCommit(root, 'unknown'),
    profileSelection: profileSelectionFromReceipt({ root, receipt: trackedProvenance, surface: 'cursor-plugin', inventory, profiles, moduleCatalog }),
  });
  const structural = validateCursorPackage({ packageRoot: temp, inventory });
  const receipt = validateSurfaceReceipt(readJson(path.join(tracked, 'provenance.json')), 'cursor-plugin', { root, targetCommit, targetTree });
  const fingerprintMatches = fingerprintCursor(temp) === fingerprintCursor(tracked);
  const conformanceErrors = checkCursorPlugin(readDirectoryTree(tracked), { version });
  return {
    structural: structural.ok ? 'PASS' : 'FAIL',
    receipt: receipt.ok ? 'PASS' : 'FAIL',
    deterministic: fingerprintMatches ? 'PASS' : 'FAIL',
    conformance: conformanceErrors.length === 0 ? 'PASS' : 'FAIL',
    selectedSkills: generated.skillNames.length,
    selectedSkillIds: generated.skillIds,
    sharedSkillIds: generated.provenance.sharedSkillIds || [],
    runtimeSupportStableIds: generated.provenance.runtimeSupportStableIds || [],
    sharedSkillSurface: generated.provenance.sharedSkillSurface || null,
    sharedSkillSource: generated.provenance.sharedSkillSource || null,
    errors: [...structural.errors, ...receipt.errors, ...(fingerprintMatches ? [] : ['tracked Cursor Plugin fingerprint drifted']), ...conformanceErrors],
  };
}

function verifyAgy({ root, targetCommit, targetTree, inventory, profiles, moduleCatalog, version, tracked, temp }) {
  const trackedProvenance = readJson(path.join(tracked, 'provenance.json'));
  const profileSelection = profileSelectionFromReceipt({
    root, receipt: trackedProvenance, surface: 'agy-plugin', inventory, profiles, moduleCatalog,
  });
  const generated = materializeAgyPluginPackage({
    inventory,
    root,
    outDir: temp,
    version,
    sourceVersion: version,
    sourceCommit: trackedProvenance.sourceCommit || sourceCommit(root, 'unknown'),
    profileSelection,
  });
  const structural = validateAgyPluginPackage(temp, {
    inventory, sourceRoot: root, profileSelection, expectedVersion: version,
  });
  const receipt = validateSurfaceReceipt(
    { ...trackedProvenance, schema: trackedProvenance.provenanceSchema },
    'agy-plugin',
    { root, targetCommit, targetTree },
  );
  const fingerprintMatches = fingerprintDirectory(temp) === fingerprintDirectory(tracked);
  const conformanceErrors = checkAgyPlugin(readDirectoryTree(tracked), { version });
  return {
    structural: structural.ok ? 'PASS' : 'FAIL',
    receipt: receipt.ok ? 'PASS' : 'FAIL',
    deterministic: fingerprintMatches ? 'PASS' : 'FAIL',
    conformance: conformanceErrors.length === 0 ? 'PASS' : 'FAIL',
    selectedSkills: generated.selected.skills.length,
    selectedSkillIds: generated.selected.skills.map((skill) => skill.id),
    errors: [...structural.errors, ...receipt.errors, ...(fingerprintMatches ? [] : ['tracked AGY package fingerprint drifted']), ...conformanceErrors],
  };
}

// A committed package directory: path -> bytes for its regular files.
const readDirectoryTree = (dir) => readTree(dir, (relative, entry) => entry.isFile());

// Directory Plugin: read the committed Core, Stacks, and Lite Claude packages,
// run the conformance rules, then let the Claude CLI validate it with the
// directory profile.  The reported file count is the core package's.
const DIRECTORY_PACKAGES = Object.freeze([
  { label: 'Directory Plugin', name: 'package' },
  { label: 'dhpk-stacks', name: 'stacks-package' },
]);

const STACKS_COMMAND_GATE_PACKAGES = Object.freeze([
  path.join('dist', 'stacks'),
  path.join('dist', 'claude-marketplace', 'stacks-package'),
]);

function verifyStacksCommandGatePackages({ root }) {
  let helperModules;
  try {
    helperModules = resolveStacksSharedHookPythonLibs(root);
  } catch (error) {
    return [`Stacks command-gate source dependency closure failed: ${error.message}`];
  }

  const errors = [];
  for (const relativePackage of STACKS_COMMAND_GATE_PACKAGES) {
    const packageRoot = path.join(root, relativePackage);
    if (!fs.existsSync(packageRoot)) {
      errors.push(`Stacks command-gate package is missing: ${packageRoot}`);
      continue;
    }

    const libraryDirectory = path.join(packageRoot, 'scripts', 'hooks', '_lib');
    const entrypoint = path.join(libraryDirectory, 'command_gate.py');
    if (!fs.existsSync(entrypoint)) {
      errors.push(`${packageRoot}: missing command-gate Python entrypoint scripts/hooks/_lib/command_gate.py`);
      continue;
    }
    const missingModules = helperModules
      .filter((module) => !fs.existsSync(path.join(libraryDirectory, module)))
      .map((module) => `${packageRoot}: missing required command-gate Python helper module scripts/hooks/_lib/${module}`);
    if (missingModules.length > 0) {
      errors.push(...missingModules);
      continue;
    }

    const smoke = spawnSync('python3', [
      '-I', '-S', '-B', entrypoint,
      '--mode', 'has-commit', '--command-env', 'DHPK_GATE_CMD',
    ], {
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: process.env.PATH || '', DHPK_GATE_CMD: 'echo dhpk-stacks-package-smoke' },
    });
    if (smoke.error) {
      errors.push(`${packageRoot}: isolated command-gate smoke could not start: ${smoke.error.message}`);
    } else if (smoke.status !== 0) {
      const detail = (smoke.stderr || smoke.stdout || '').trim();
      errors.push(`${packageRoot}: isolated command-gate smoke exited with status ${smoke.status}${detail ? `: ${detail}` : ''}`);
    } else if (smoke.stderr.trim()) {
      errors.push(`${packageRoot}: isolated command-gate smoke wrote stderr: ${smoke.stderr.trim()}`);
    } else if (smoke.stdout !== '') {
      errors.push(`${packageRoot}: isolated command-gate smoke wrote unexpected stdout: ${smoke.stdout.trim()}`);
    }
  }
  return errors;
}

function verifyDirectoryPlugin({ root }) {
  const errors = [];
  let coreCount = 0;
  for (const { label, name } of DIRECTORY_PACKAGES) {
    const directory = path.join(root, 'dist', 'claude-marketplace', name);
    if (!fs.existsSync(directory)) {
      errors.push(`${label} is missing: ${directory}`);
      continue;
    }
    const files = readDirectoryTree(directory);
    if (name === 'package') coreCount = files.size;
    const found = [...checkDirectoryPlugin(files, { version: readSourceVersion(root) }), ...runClaudeValidate(directory)];
    errors.push(...found.map((error) => (label === 'Directory Plugin' ? error : `${label}: ${error}`)));
  }
  errors.push(...verifyStacksCommandGatePackages({ root }));
  const directoryPluginDir = path.join(root, 'dist', 'claude-directory', 'package');
  if (!fs.existsSync(directoryPluginDir)) {
    errors.push(`dhpk-lite is missing: ${directoryPluginDir}`);
  } else {
    const gate = validateDirectoryPlugin(directoryPluginDir, { root, version: readSourceVersion(root) });
    for (const err of gate.errors) errors.push(`dhpk-lite: ${err.file} (${err.rule}): ${err.message}`);
    for (const error of runClaudeValidate(directoryPluginDir)) errors.push(`dhpk-lite: ${error}`);
  }
  return publicPluginResult(errors, coreCount, coreFileBudgetWarnings(coreCount));
}

// Warnings for the core package file budget; they never affect the verdict.
function coreFileBudgetWarnings(fileCount) {
  const warning = fileBudgetHeadroomWarning(fileCount);
  return warning ? [warning] : [];
}

function publicPluginResult(errors, fileCount = 0, warnings = []) {
  return {
    structural: errors.length === 0 ? 'PASS' : 'FAIL',
    conformance: errors.length === 0 ? 'PASS' : 'FAIL',
    fileCount,
    fileLimit: DIRECTORY_FILE_LIMIT,
    warnings,
    selectedSkillIds: [],
    errors,
  };
}

function stripFrontmatter(content) {
  const match = String(content).match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  return match ? String(content).slice(match[0].length) : String(content);
}

function policyProjectionPaths(inventory) {
  const contractSurfaces = inventory.projection_contract && inventory.projection_contract.surfaces || {};
  const codex = (inventory.supporting_assets || []).find((entry) => entry.id === 'codex-supporting-policies-execution-policy-md');
  const agyRule = inventory.agy_plugin && (inventory.agy_plugin.rules || []).find((entry) => path.basename(entry) === 'execution-policy.md');
  const agyContract = contractSurfaces['agy-plugin'];
  const cursorContract = contractSurfaces['cursor-plugin'];
  if (!codex || !codex.canonical_source) return null;
  return {
    claude: codex.canonical_source,
    agy: agyRule && agyContract && agyContract.owner === 'agy-plugin'
      ? path.posix.join(physicalPackageRelative('agy-plugin'), agyRule) : null,
    cursor: cursorContract && cursorContract.owner === 'cursor-plugin'
      ? path.posix.join(physicalPackageRelative('cursor-plugin'), 'rules', cursorDocumentDestinationName('rules', path.basename(codex.canonical_source))) : null,
  };
}

function verifySharedSkillParity(root, inventory, errors, selectedSurfaces = SURFACES) {
  const flowGuide = (inventory.skills || []).find((entry) => entry && entry.id === 'flow-guide');
  if (!flowGuide || typeof flowGuide.path !== 'string') {
    errors.push('inventory is missing the canonical flow-guide skill for fallback parity');
    return [];
  }
  const reference = path.posix.join(flowGuide.path, 'references', 'implementation-dispatch.md');
  const canonical = path.join(root, reference);
  if (!fs.existsSync(canonical)) {
    errors.push(`canonical fallback reference is missing: ${reference}`);
    return [];
  }
  const canonicalContent = fs.readFileSync(canonical);
  const selected = new Set(selectedSurfaces);
  const roots = {};
  if (selected.has('agent-plugin')) roots['agent-plugin'] = physicalPackageRelative('agent-plugin');
  if (selected.has('agy-plugin')) roots['agy-plugin'] = physicalPackageRelative('agy-plugin');
  // Cursor intentionally consumes the Agent Plugin-owned shared skill tree.
  if (selected.has('cursor-plugin')) roots['cursor-plugin'] = physicalPackageRelative('agent-plugin');
  const checked = [];
  for (const [surface, owner] of Object.entries(roots)) {
    const target = path.join(root, owner, reference);
    if (!fs.existsSync(target)) {
      errors.push(`${surface} fallback reference is missing: ${path.relative(root, target)}`);
      continue;
    }
    const targetContent = fs.readFileSync(target);
    if (!targetContent.equals(canonicalContent)) errors.push(`${surface} fallback reference drifted from the canonical skill`);
    checked.push({ surface, source: path.relative(root, target), canonicalSource: reference, digest: sha256Hex(targetContent) });
  }
  return checked;
}

// The AGY and Cursor generators rewrite repository-relative links (targets
// such as docs/ that are not shipped) to canonical repository URLs, so parity
// compares against the same transform rather than the raw canonical bytes.
function expectedAgyPolicy(canonical, canonicalPath, root) {
  return projectAgyRuleContent(sanitizeAgyLinks(canonical, canonicalPath, root), 'rules/execution-policy.md');
}

function expectedCursorPolicyBody(canonical, canonicalPath, root) {
  return sanitizeCursorLinks(rewriteCursorHarnessBody(canonical), canonicalPath, root).trim();
}

function verifyPolicyParity(root, inventory, selectedSurfaces = SURFACES) {
  const paths = policyProjectionPaths(inventory);
  const errors = [];
  if (!paths) return { verdict: 'FAIL', errors: ['inventory is missing canonical policy projection metadata'] };
  const canonicalPath = path.join(root, paths.claude);
  const canonical = fs.existsSync(canonicalPath) ? fs.readFileSync(canonicalPath, 'utf8') : '';
  if (!canonical) errors.push(`canonical policy is missing: ${paths.claude}`);
  const projections = {};
  const selected = new Set(selectedSurfaces);
  const policyPaths = {};
  if (selected.has('agent-plugin')) policyPaths.claude = paths.claude;
  if (selected.has('agy-plugin')) policyPaths.agy = paths.agy;
  if (selected.has('cursor-plugin')) policyPaths.cursor = paths.cursor;
  const sharedSkillProjections = verifySharedSkillParity(root, inventory, errors, selectedSurfaces);
  for (const [platform, relative] of Object.entries(policyPaths)) {
    if (!relative) {
      errors.push(`${platform} policy projection metadata is missing`);
      continue;
    }
    const file = path.join(root, relative);
    const projectionBytes = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
    const content = projectionBytes.toString('utf8');
    if (!content) errors.push(`${platform} policy projection is missing: ${relative}`);
    const canonicalDigest = sha256Hex(canonical);
    const projectionDigest = sha256Hex(projectionBytes);
    if (platform === 'agy' && content !== expectedAgyPolicy(canonical, canonicalPath, root)) {
      errors.push('AGY policy projection drifted from the canonical policy');
    } else if (platform === 'cursor') {
      const expectedBody = expectedCursorPolicyBody(canonical, canonicalPath, root);
      if (stripFrontmatter(content).trim() !== expectedBody) errors.push('Cursor policy projection drifted from the canonical transform');
    }
    projections[platform] = {
      source: relative,
      canonicalSource: paths.claude,
      platformSurface: platform,
      canonicalDigest,
      projectionDigest,
    };
  }
  return {
    verdict: errors.length === 0 ? 'PASS' : 'FAIL',
    canonicalSource: paths.claude,
    projections,
    sharedSkillProjections,
    errors,
  };
}

function reportFromSurfaces(surfaces, policyParity = null, selection = null) {
  const errors = Object.values(surfaces).flatMap((surface) => surface.errors);
  if (policyParity) errors.push(...policyParity.errors);
  const agent = surfaces['agent-plugin'];
  const cursor = surfaces['cursor-plugin'];
  if (agent && cursor && cursor.sharedSkillSurface === 'agent-plugin') {
    const agentIds = agent.selectedSkillIds || [];
    const ownerIds = new Set(agentIds);
    const sharedIds = cursor.sharedSkillIds || [];
    const missingFromOwner = sharedIds.filter((id) => !ownerIds.has(id));
    if (missingFromOwner.length > 0) {
      errors.push(`Cursor shared skill IDs are not owned by Agent Plugin: ${missingFromOwner.sort().join(', ')}`);
    }
    if (cursor.sharedSkillSource !== 'plugins/dhpk-agent/skills/') {
      errors.push('Cursor shared skills do not identify plugins/dhpk-agent/skills/ as their physical source');
    }
    const allowedRuntimeSupportIds = new Set(cursor.runtimeSupportStableIds || []);
    const overlap = (cursor.selectedSkillIds || []).filter((id) => sharedIds.includes(id) && !allowedRuntimeSupportIds.has(id));
    if (overlap.length > 0) {
      errors.push(`Cursor overlay repeats shared skill IDs without a declared runtime-support exception: ${overlap.sort().join(', ')}`);
    }
  }
  return {
    verdict: errors.length === 0 ? 'PASS' : 'FAIL',
    surfaces,
    ...(selection ? { selection } : {}),
    ...(policyParity ? { policyParity } : {}),
    errors,
  };
}

function cleanCheckoutReport(root) {
  try {
    assertCleanSourceCheckout(root);
    return null;
  } catch (error) {
    return { verdict: 'FAIL', surfaces: {}, errors: [error.message] };
  }
}

function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.error(`verify-platform-packages: ${parsed.error}`);
    process.exit(parsed.status);
  }
  const root = parsed.root;
  const selectedSurfaces = parsed.resolved;
  const dirty = cleanCheckoutReport(root);
  if (dirty) {
    console.log(JSON.stringify(dirty, null, 2));
    process.exit(1);
  }
  const inventory = readJson(path.join(root, 'manifests', 'distribution-inventory.json'));
  const profiles = readJson(path.join(root, 'manifests', 'install-profiles.json'));
  const moduleCatalog = readJson(path.join(root, 'manifests', 'module-catalog.json'));
  const version = readJson(path.join(root, '.claude-plugin', 'plugin.json')).version;
  const targetCommit = sourceCommit(root, 'unknown');
  const targetTree = resolveGeneratedFromTree(root, targetCommit);
  const tempRoot = fs.realpathSync(os.tmpdir());
  const tempAgent = fs.mkdtempSync(path.join(tempRoot, 'dhpk-agent-package-verify-'));
  const tempCursor = fs.mkdtempSync(path.join(tempRoot, 'dhpk-cursor-package-verify-'));
  const tempAgy = fs.mkdtempSync(path.join(tempRoot, 'dhpk-agy-package-verify-'));
  // AGY's atomic publisher accepts a missing destination or an owned package,
  // not an empty pre-created directory.
  fs.rmSync(tempAgy, { recursive: true, force: true });
  let report;
  try {
    const onDemandDirs = selectedSurfaces
      .filter(isOnDemandSurface)
      .map((surface) => onDemandPackageDir(root, surface));
    const { surfaces, policyParity } = withOnDemandLocks(onDemandDirs, () => {
      const verified = {
        ...(selectedSurfaces.includes('agent-plugin') ? { 'agent-plugin': verifyAgent({ root, targetCommit, targetTree, inventory, profiles, moduleCatalog, version, tracked: buildOnDemandPackage(root, 'agent-plugin'), temp: tempAgent }) } : {}),
        ...(selectedSurfaces.includes('cursor-plugin') ? { 'cursor-plugin': verifyCursor({ root, targetCommit, targetTree, inventory, profiles, moduleCatalog, version, tracked: buildOnDemandPackage(root, 'cursor-plugin'), temp: tempCursor }) } : {}),
        ...(selectedSurfaces.includes('agy-plugin') ? { 'agy-plugin': verifyAgy({ root, targetCommit, targetTree, inventory, profiles, moduleCatalog, version, tracked: buildOnDemandPackage(root, 'agy-plugin'), temp: tempAgy }) } : {}),
        ...(selectedSurfaces.includes('directory-plugin') ? { 'directory-plugin': verifyDirectoryPlugin({ root }) } : {}),
      };
      return { surfaces: verified, policyParity: verifyPolicyParity(root, inventory, selectedSurfaces) };
    });
    const selection = parsed.explicit ? { requested: parsed.requested, resolved: parsed.resolved } : null;
    report = reportFromSurfaces(surfaces, policyParity, selection);
  } catch (error) {
    report = { verdict: 'FAIL', surfaces: {}, errors: [error.message] };
  } finally {
    fs.rmSync(tempAgent, { recursive: true, force: true });
    fs.rmSync(tempCursor, { recursive: true, force: true });
    fs.rmSync(tempAgy, { recursive: true, force: true });
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.verdict === 'PASS' ? 0 : 1);
}

if (require.main === module) main();

module.exports = {
  parseArgs,
  resolveSurfaceSelection,
  profileSelectionFromReceipt,
  reportFromSurfaces,
  expectedAgyPolicy,
  expectedCursorPolicyBody,
  cleanCheckoutReport,
  verifyDirectoryPlugin,
  coreFileBudgetWarnings,
  verifyStacksCommandGatePackages,
};
