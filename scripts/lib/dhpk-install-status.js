'use strict';

// Read-only cross-scope and cross-Host installation inspection (#1586).
// Performs zero filesystem writes; reuses plan-boundary-envelope (#1584),
// duplicate-discovery (#1583), host-cli-probe (#1581), project-sync,
// agy-plugin-install, and project-agent-projection-publisher.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readBoundedJson, isInside } = require('./bounded-filesystem');
const { hostCliProbeEvidence } = require('./host-cli-probe');
const { redactSensitiveText } = require('./redaction');
const {
  createDuplicateDiscoveryReport, runProbe, parseClaudeTextPluginList, classifyProbeOutcome,
  probeClaudePluginState, probeCodexPluginState, CODEX_PLUGIN_LIST_COMMAND, parseCodexInstalledPlugins, readClaudePluginCatalog,
  resolveCodexProbeTimeoutMs, projectIsSource,
} = require('./host-observation');
const {
  isObject, recordAppliesToProject, resolveApplicableClaudePluginRecords, readClaudePluginSettingsChain, attributeClaudeTextEntries, evaluateVersionPins,
} = require('./host-registry-state');
const planBoundary = require('./plan-boundary-envelope');
const { ALL_SURFACES } = require('./dhpk-install-consumer-verify');
const {
  AGY_BLOCKED_CLASSIFICATIONS, CACHE_OWNER_BY_SURFACE, CURSOR_LOCAL_PACKAGES, completeSurfaceRemediation,
} = require('./dhpk-install-status-remediation');
const { retiredRoute, retirementRemediation } = require('./retired-install-routes');
const {
  addCursorCacheDriftWarnings, inspectProjectSyncPlan, inspectClaudeSkillsAliasTracking,
} = require('./install-adapters/project-sync');
const { agyPathMatchers, loadAgyPathContract, resolveAgyInstallPaths } = require('./agy-path-contract');
const {
  resolveAgyInstallCandidates,
  observeAgyInstallCandidate,
  inspectAgyInstallTargets,
} = require('./agy-plugin-install');

const STATUS_SCHEMA = 'dhpk.install-status.v1';
const MAX_READ_BYTES = 4 * 1024 * 1024;
const LEGACY_GENERATED_RE = /(?:^|[\\/])generated(?:[\\/]|$)/;
// Retired in-checkout package roots (release 0.79.0 moved them to dist/).
const LEGACY_PLUGINS_RE = /(?<!(?:^|[\\/])\.agents)(?:^|[\\/])plugins[\\/]dhpk-(?:agent|agy|cursor)(?:[\\/]|$)/;
// ADR-0045 retires the checkout's Codex package in favor of dist/plugin.
// AGY install-path matchers are derived from the path contract on first use.
const RETIRED_CODEX_PACKAGE_REASON = 'retired-codex-package-target';
let cachedAgyPathMatchers = null;

function loadAgyPathMatchers() {
  if (!cachedAgyPathMatchers) cachedAgyPathMatchers = agyPathMatchers(loadAgyPathContract());
  return cachedAgyPathMatchers;
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (_) {
    return null;
  }
}

function readBoundedJsonFollow(filePath, maxBytes = MAX_READ_BYTES) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    return { present: false, valid: false, data: null, error: null };
  }
  if (!stat.isFile() || stat.size > maxBytes) {
    return { present: true, valid: false, data: null, error: 'not a readable file within size limit' };
  }
  try {
    return { present: true, valid: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')), error: null };
  } catch (error) {
    return { present: true, valid: false, data: null, error: error.message };
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function readGitHeadSha(root) {
  try {
    const dotGit = path.join(root, '.git');
    const stat = lstatOrNull(dotGit);
    if (!stat) return null;
    let gitDir = dotGit;
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/.exec(content);
      if (!match) return null;
      gitDir = path.resolve(root, match[1].trim());
    }
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[a-f0-9]{40}$/i.test(headRaw)) return headRaw.toLowerCase();
    const refMatch = /^ref:\s*(\S+)$/.exec(headRaw);
    if (!refMatch) return null;
    const refName = refMatch[1];
    const dirsToCheck = [gitDir];
    const commonDirFile = path.join(gitDir, 'commondir');
    if (fs.existsSync(commonDirFile)) {
      const relCommon = fs.readFileSync(commonDirFile, 'utf8').trim();
      if (relCommon) dirsToCheck.push(path.resolve(gitDir, relCommon));
    }
    for (const dir of dirsToCheck) {
      const refPath = path.join(dir, refName);
      if (fs.existsSync(refPath)) {
        const sha = fs.readFileSync(refPath, 'utf8').trim();
        if (/^[a-f0-9]{40}$/i.test(sha)) return sha.toLowerCase();
      }
      const packed = path.join(dir, 'packed-refs');
      if (fs.existsSync(packed)) {
        for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue;
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[1] === refName && /^[a-f0-9]{40}$/i.test(parts[0])) {
            return parts[0].toLowerCase();
          }
        }
      }
    }
  } catch (_) {
    return null;
  }
  return null;
}

function classifyLegacyLinkTarget(target) {
  if (typeof target !== 'string' || !target) return null;
  const matchers = loadAgyPathMatchers();
  if (matchers.legacyAgyConfig.test(target)) return 'legacy-agy-config-target';
  if (LEGACY_GENERATED_RE.test(target)) return 'legacy-generated-target';
  if (LEGACY_PLUGINS_RE.test(target)) return 'legacy-plugins-target';
  if (matchers.retiredCodexPackage.test(target)) return RETIRED_CODEX_PACKAGE_REASON;
  return null;
}

function inspectLink(targetPath, { label = null, scope = null } = {}) {
  const stat = lstatOrNull(targetPath);
  if (!stat) {
    return {
      label,
      scope,
      path: targetPath,
      exists: false,
      isSymlink: false,
      broken: false,
      legacyLink: false,
      legacyReason: null,
      linkTarget: null,
      resolvedPath: null,
    };
  }
  if (!stat.isSymbolicLink()) {
    let resolvedPath = null;
    try { resolvedPath = fs.realpathSync(targetPath); } catch (_) { resolvedPath = path.resolve(targetPath); }
    return {
      label,
      scope,
      path: targetPath,
      exists: true,
      isSymlink: false,
      broken: false,
      legacyLink: false,
      legacyReason: null,
      linkTarget: null,
      resolvedPath,
    };
  }
  let linkTarget = null;
  try { linkTarget = fs.readlinkSync(targetPath); } catch (_) { linkTarget = null; }
  let resolvedPath = null;
  let broken = false;
  try {
    resolvedPath = fs.realpathSync(targetPath);
    fs.statSync(resolvedPath);
  } catch (_) {
    broken = true;
  }
  const legacyReason = classifyLegacyLinkTarget(linkTarget)
    || (resolvedPath ? classifyLegacyLinkTarget(resolvedPath) : null);
  return {
    label,
    scope,
    path: targetPath,
    exists: true,
    isSymlink: true,
    broken,
    legacyLink: Boolean(legacyReason),
    legacyReason,
    linkTarget,
    resolvedPath,
  };
}

function scanDirectoryLinks(dirPath, { label, scope, maxEntries = 256 } = {}) {
  const results = [];
  const rootLink = inspectLink(dirPath, { label, scope });
  if (!rootLink.exists) return results;
  if (rootLink.isSymlink) results.push(rootLink);
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (_) {
    return results;
  }
  for (const entry of entries.slice(0, maxEntries)) {
    const childPath = path.join(dirPath, entry.name);
    const childLink = inspectLink(childPath, { label: `${label}:${entry.name}`, scope });
    if (childLink.broken || childLink.legacyLink || childLink.isSymlink) {
      results.push(childLink);
    }
  }
  return results;
}

function collectLinkDiagnostics(linkEntries, surface) {
  const diagnostics = [];
  const seen = new Set();
  for (const entry of linkEntries) {
    if (!entry || !entry.exists) continue;
    if (entry.broken && !seen.has(`broken:${entry.path}`)) {
      seen.add(`broken:${entry.path}`);
      diagnostics.push({
        surface,
        scope: entry.scope || 'project',
        code: 'BROKEN_LINK',
        severity: 'drift',
        message: `Broken symlink at ${entry.path}${entry.linkTarget ? ` -> ${entry.linkTarget}` : ''}`,
        affectedPaths: [entry.path],
      });
    }
    if (entry.legacyLink && !seen.has(`legacy:${entry.path}`)) {
      seen.add(`legacy:${entry.path}`);
      diagnostics.push({
        surface,
        scope: entry.scope || 'project',
        code: 'LEGACY_MIGRATED_LINK',
        severity: 'drift',
        message: entry.isSymlink
          ? `Legacy migrated symlink at ${entry.path} -> ${entry.linkTarget || entry.resolvedPath} (${entry.legacyReason})`
          : `Legacy plugin binding at ${entry.path} (${entry.legacyReason})`,
        affectedPaths: [entry.path],
      });
    }
  }
  return diagnostics;
}

function isDhpkPluginId(id) {
  return id === 'dhpk@dhpk'
    || id === 'dhpk-stacks@dhpk'
    || id === 'dhpk-lite'
    || (typeof id === 'string' && id.startsWith('dhpk-lite@'));
}

function normalizePathSafe(candidate) {
  if (typeof candidate !== 'string' || !candidate) return null;
  try {
    return fs.realpathSync(candidate);
  } catch (_) {
    return path.resolve(candidate);
  }
}

function compareStableVersions(left, right) {
  const parse = (version) => {
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) return null;
    return version.split('.').map(Number);
  };
  const leftParts = parse(left);
  const rightParts = parse(right);
  if (!leftParts || !rightParts) return null;
  for (let index = 0; index < leftParts.length; index += 1) {
    if (leftParts[index] < rightParts[index]) return -1;
    if (leftParts[index] > rightParts[index]) return 1;
  }
  return 0;
}

function checkVersionPins(projectRoot, versionsToCheck) {
  const pinPath = path.join(projectRoot, '.claude', 'dhpk-versions.json');
  const linkHealth = inspectLink(pinPath, { label: 'version-pin-file', scope: 'project' });
  if (!linkHealth.exists) {
    return { present: false, valid: true, state: 'unpinned', path: pinPath, linkHealth, verifiedRanges: [], incompatibleRanges: [], flagged: [] };
  }
  if (linkHealth.broken) {
    return {
      present: true, valid: false, state: 'broken-link', path: pinPath, linkHealth,
      verifiedRanges: [], incompatibleRanges: [], flagged: [{ version: null, status: 'broken-link' }],
    };
  }
  const parsed = readBoundedJsonFollow(pinPath);
  if (!parsed.valid || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    return {
      present: true, valid: false, state: 'invalid', path: pinPath, linkHealth,
      error: parsed.error || 'invalid dhpk-versions.json', verifiedRanges: [], incompatibleRanges: [], flagged: [],
    };
  }
  return { present: true, valid: true, path: pinPath, linkHealth, ...evaluateVersionPins(parsed.data, versionsToCheck) };
}

function inspectAssetReceipt(projectRoot, sourceVersion) {
  const targetDir = path.join(projectRoot, '.claude', 'dhpk');
  const receiptPath = path.join(targetDir, '.dhpk-asset-receipt.json');
  const linkHealth = inspectLink(receiptPath, { label: 'asset-receipt', scope: 'project' });
  const targetLinkHealth = inspectLink(targetDir, { label: 'asset-target-dir', scope: 'project' });
  const legacyConflicts = ['precommit-runner.js', 'verify-runner.js', 'harness-audit.js']
    .map((name) => path.join(targetDir, 'scripts', name))
    .filter((filePath) => lstatOrNull(filePath) !== null);
  const backupDir = path.join(targetDir, '.dhpk-asset-backups');
  const hasBackups = Boolean(lstatOrNull(backupDir));
  const vendoredRulesDir = path.join(targetDir, 'rules');
  const hasVendoredRules = Boolean(lstatOrNull(vendoredRulesDir));

  if (!linkHealth.exists) {
    return {
      present: false,
      valid: true,
      state: 'ABSENT',
      path: receiptPath,
      targetDir,
      linkHealth,
      targetLinkHealth,
      sourceVersion: null,
      entryCount: 0,
      summary: { unchanged: 0, modified: 0, missing: 0, unsafe: 0 },
      legacyConflicts,
      hasBackups,
      hasVendoredRules,
    };
  }
  const parsed = readBoundedJson(receiptPath);
  if (!parsed.valid || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)
    || parsed.data.schema !== 'dhpk.asset-receipt.v1' || !Array.isArray(parsed.data.entries)) {
    return {
      present: true,
      valid: false,
      state: 'BLOCKED',
      path: receiptPath,
      targetDir,
      linkHealth,
      targetLinkHealth,
      error: parsed.error || 'invalid or unsupported Asset Receipt (.dhpk-asset-receipt.json)',
      sourceVersion: parsed.data && typeof parsed.data.source_version === 'string' ? parsed.data.source_version : null,
      entryCount: 0,
      summary: { unchanged: 0, modified: 0, missing: 0, unsafe: 0 },
      legacyConflicts,
      hasBackups,
      hasVendoredRules,
    };
  }

  const anchors = { target: targetDir, 'target-parent': path.dirname(targetDir) };
  const summary = { unchanged: 0, modified: 0, missing: 0, unsafe: 0 };
  const modifiedPaths = [];
  const missingPaths = [];
  const unsafePaths = [];
  const classifications = [];
  for (const entry of parsed.data.entries) {
    if (!entry || typeof entry !== 'object' || !anchors[entry.anchor] || typeof entry.path !== 'string'
      || typeof entry.sha256 !== 'string') {
      return {
        present: true,
        valid: false,
        state: 'BLOCKED',
        path: receiptPath,
        targetDir,
        linkHealth,
        targetLinkHealth,
        error: 'malformed Asset Receipt entry',
        sourceVersion: typeof parsed.data.source_version === 'string' ? parsed.data.source_version : null,
        entryCount: parsed.data.entries.length,
        summary,
        legacyConflicts,
        hasBackups,
        hasVendoredRules,
      };
    }
    const filePath = path.join(anchors[entry.anchor], ...entry.path.split('/'));
    const stat = lstatOrNull(filePath);
    let classification;
    if (!stat) {
      classification = 'missing';
      summary.missing += 1;
      missingPaths.push(filePath);
    } else if (stat.isSymbolicLink() || !stat.isFile()) {
      classification = 'unsafe';
      summary.unsafe += 1;
      unsafePaths.push(filePath);
    } else if (sha256File(filePath) === entry.sha256) {
      classification = 'unchanged';
      summary.unchanged += 1;
    } else {
      classification = 'user-modified';
      summary.modified += 1;
      modifiedPaths.push(filePath);
    }
    classifications.push({ anchor: entry.anchor, path: entry.path, state: classification });
  }

  const receiptVersion = typeof parsed.data.source_version === 'string' ? parsed.data.source_version : null;
  let state = 'CURRENT';
  if (summary.unsafe > 0 || targetLinkHealth.isSymlink) state = 'BLOCKED';
  else if (summary.modified > 0 || summary.missing > 0 || (receiptVersion && sourceVersion && receiptVersion !== sourceVersion) || legacyConflicts.length > 0) {
    state = 'STALE';
  }
  return {
    present: true,
    valid: true,
    state,
    path: receiptPath,
    targetDir,
    linkHealth,
    targetLinkHealth,
    sourceVersion: receiptVersion,
    entryCount: parsed.data.entries.length,
    summary,
    classifications,
    modifiedPaths,
    missingPaths,
    unsafePaths,
    legacyConflicts,
    hasBackups,
    hasVendoredRules,
  };
}

// The plugin cache is user-wide, so this reads the records of every project.
// Returns the installed versions per cache package; malformed records are skipped.
function claudeRegistryCacheVersions(document, { loaded = [], isReplaced = null } = {}) {
  const versions = { dhpk: new Set(), 'dhpk-stacks': new Set() };
  for (const [pkg, installed] of Object.entries(versions)) {
    const id = `${pkg}@dhpk`;
    const records = document?.plugins?.[id];
    for (const record of [...(Array.isArray(records) ? records : [records]), ...loaded.filter((entry) => entry.id === id)]) {
      if (!isObject(record) || isReplaced?.(id, record)) continue;
      if (typeof record.version === 'string') installed.add(record.version);
      // The directory can hold another version than the record says.
      if (typeof record.installPath === 'string') installed.add(path.basename(record.installPath));
    }
  }
  return versions;
}

function inspectClaudeCaches(home, activeVersions, sourceVersion, registryVersions) {
  const caches = [];
  for (const pkg of ['dhpk', 'dhpk-stacks']) {
    const pkgCacheRoot = path.join(home, '.claude', 'plugins', 'cache', 'dhpk', pkg);
    let entries;
    try {
      entries = fs.readdirSync(pkgCacheRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const cacheDir = path.join(pkgCacheRoot, entry.name);
      const manifest = readBoundedJsonFollow(path.join(cacheDir, '.claude-plugin', 'plugin.json'));
      const cachedVersion = (manifest.valid && manifest.data && typeof manifest.data.version === 'string')
        ? manifest.data.version
        : entry.name;
      const orphaned = Boolean(lstatOrNull(path.join(cacheDir, '.orphaned_at')));
      const linkHealth = inspectLink(cacheDir, { label: `claude-cache:${pkg}:${entry.name}`, scope: 'user' });
      const matchesActive = activeVersions.has(cachedVersion) || cachedVersion === sourceVersion
        || registryVersions[pkg].has(cachedVersion) || registryVersions[pkg].has(entry.name);
      caches.push({
        package: pkg,
        path: cacheDir,
        version: cachedVersion,
        orphaned,
        stale: !matchesActive,
        linkHealth,
      });
    }
  }
  return caches;
}

function scopeMatchesRequest(requestedScope, scope) {
  if (!requestedScope) return true;
  return requestedScope === scope;
}

// Groups a Claude duplicate report (baseline or live) by what the user can do
// about it (#1608). One receipt-owned project binding beside a plugin entry is
// the ADR-0039 case the project update withdraws; any other pairing is left to
// the user, because status never offers to delete content it does not own.
function classifyClaudeDuplicateGroups(duplicates) {
  const groups = { binding: [], overlappingPlugins: [], manual: [] };
  for (const group of duplicates || []) {
    const plugins = group.entries.filter((entry) => entry.ownershipClass === 'plugin');
    const others = group.entries.filter((entry) => entry.ownershipClass !== 'plugin');
    const [only] = others;
    if (others.length === 0 && plugins.length > 1) groups.overlappingPlugins.push(group);
    else if (others.length === 1 && plugins.length > 0 && only.ownershipClass === 'receipt-owned'
      && only.scope === 'project' && only.discoverySource === 'claude-project-skills') groups.binding.push(group);
    else groups.manual.push(group);
  }
  return groups;
}

function claudeDuplicateSummary(groups) {
  const names = (list) => list.map((group) => group.skillIdentity).join(', ');
  const parts = [
    groups.binding.length > 0 ? `project binding and plugin: ${names(groups.binding)}` : null,
    groups.manual.length > 0 ? `entries dhpk does not own: ${names(groups.manual)}` : null,
    groups.overlappingPlugins.length > 0 ? `overlapping plugins: ${names(groups.overlappingPlugins)}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join('; ')})` : '';
}

// The reason the project update would stop with CLAUDE_PLUGIN_STATE_UNKNOWN
// because a plugin root has no readable catalog (a plugin older than 0.69.0).
function claudePluginCatalogProblem(groups) {
  const roots = new Set(groups.flatMap((group) => group.entries
    .filter((entry) => entry.ownershipClass === 'plugin')
    .map((entry) => path.dirname(path.dirname(entry.path)))));
  for (const root of [...roots].sort()) {
    const manifest = readBoundedJsonFollow(path.join(root, '.claude-plugin', 'plugin.json'));
    const version = manifest.valid && manifest.data && typeof manifest.data.version === 'string' ? manifest.data.version : null;
    const catalog = version ? readClaudePluginCatalog(root, { expectedVersion: version }) : { ok: false, reason: 'PLUGIN_MANIFEST_INVALID' };
    if (!catalog.ok) return catalog.reason;
  }
  return null;
}

function claudeBindingUpdateRemediation(groups, { root, projectRoot }) {
  const script = path.join(root, 'scripts', 'claude-duplicate-remediation.js');
  const command = ['node', script, '--project-root', projectRoot, '--apply']
    .map(planBoundary.shellWord).join(' ');
  const problem = claudePluginCatalogProblem(groups);
  const recovery = problem
    ? ` The update stops with CLAUDE_PLUGIN_STATE_UNKNOWN until the plugin catalog is readable (${problem}): follow "If a run stops with CLAUDE_PLUGIN_STATE_UNKNOWN" in docs/platform-installation.md (make \`claude plugin list --json\` run in the project, or update dhpk@dhpk to 0.69.0 or later).`
    : '';
  return planBoundary.remediation('update',
    `Run the package-local Claude duplicate remediation with automatic plugin detection (preview first with --preview): the dhpk@dhpk plugin entry stays and only receipt-owned Claude bindings are withdrawn; shared content plus Codex, Cursor and AGY bindings are kept.${recovery}`,
    { command });
}

function claudeBindingPreviewRemediation({ root, projectRoot }) {
  const script = path.join(root, 'scripts', 'claude-duplicate-remediation.js');
  const command = ['node', script, '--project-root', projectRoot, '--preview', '--json']
    .map(planBoundary.shellWord).join(' ');
  return planBoundary.remediation('manual-inspection',
    'Preview the exact receipt-owned Claude bindings that would be withdrawn; preview does not write files.',
    { command });
}

function claudeManualDuplicateRemediation(groups) {
  const entries = [];
  for (const group of groups.manual) {
    const paths = group.entries.map((entry) => entry.path).filter(Boolean);
    entries.push(...planBoundary.manualRemediation(
      `Claude loads ${group.skillIdentity} more than once (${paths.join(', ')}); dhpk does not own every entry, so keep one and remove or rename the other yourself. Status never deletes it.`));
  }
  const overlaps = new Map();
  for (const group of groups.overlappingPlugins) {
    const ids = [...new Set(group.entries.map((entry) => entry.pluginId).filter(Boolean))].sort().join(', ');
    overlaps.set(ids, [...(overlaps.get(ids) || []), group.skillIdentity]);
  }
  for (const [ids, identities] of overlaps) {
    entries.push(...planBoundary.manualRemediation(
      `Disable one of the overlapping plugins (${ids}) in Claude Code (\`/plugin\`); they overlap on ${identities.join(', ')}.`));
  }
  return entries;
}

function claudeDuplicateRemediation(duplicates, context) {
  const groups = classifyClaudeDuplicateGroups(duplicates);
  const alias = inspectClaudeSkillsAliasTracking({
    projectRoot: context.projectRoot,
    root: context.root,
  });
  if (alias) {
    return [
      ...(alias.remediation || []),
      ...claudeManualDuplicateRemediation({ binding: [], manual: groups.manual, overlappingPlugins: groups.overlappingPlugins }),
    ];
  }
  return [
    ...(groups.binding.length > 0 ? [claudeBindingPreviewRemediation(context), claudeBindingUpdateRemediation(groups.binding, context)] : []),
    ...claudeManualDuplicateRemediation(groups),
  ];
}

function inspectClaudeSurface({
  projectRoot,
  root,
  home,
  sourceVersion,
  sourceCommitSha,
  requestedScope,
  offline,
  env,
  spawn,
  discoveryReport,
  preJsonProbe = null,
}) {
  const diagnostics = [];
  const remediation = [];
  const effectivePaths = [];

  const installedFile = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  const marketplacesFile = path.join(home, '.claude', 'plugins', 'known_marketplaces.json');
  const chain = readClaudePluginSettingsChain({ home, projectRoot, maxBytes: MAX_READ_BYTES });
  const installedRead = chain.registry;
  const marketplacesRead = readBoundedJson(marketplacesFile);

  if (installedRead.present && !installedRead.valid) {
    diagnostics.push({
      surface: 'claude',
      scope: 'user',
      code: 'INVALID_CLAUDE_REGISTRY',
      severity: 'blocked',
      message: `Invalid Claude installed_plugins.json: ${installedRead.error}`,
      affectedPaths: [installedFile],
    });
  }

  const settingsLayers = chain.layers;
  for (const layer of settingsLayers) {
    const { label, path: layerPath } = layer;
    if (layer.present && !layer.valid) {
      diagnostics.push({
        surface: 'claude',
        scope: label,
        code: 'INVALID_CLAUDE_SETTINGS',
        severity: 'blocked',
        message: `Invalid ${label} settings.json: ${layer.error}`,
        affectedPaths: [layerPath],
      });
    }
  }

  const registryEntries = resolveApplicableClaudePluginRecords(installedRead.valid ? installedRead.data : null, {
    projectRoot,
    pluginIds: isDhpkPluginId,
    settingsChain: settingsLayers,
  }).map(({ id, scope, enabled, raw }) => {
    if (raw.installPath) effectivePaths.push(inspectLink(raw.installPath, { label: `registry:${id}`, scope }));
    return {
      id, scope, enabled, raw,
      version: typeof raw.version === 'string' ? raw.version : null,
      installPath: typeof raw.installPath === 'string' ? raw.installPath : null,
      gitCommitSha: typeof raw.gitCommitSha === 'string' ? raw.gitCommitSha : null,
      projectPath: typeof raw.projectPath === 'string' ? raw.projectPath : null,
    };
  });

  let marketplaceInfo = null;
  if (marketplacesRead.valid && marketplacesRead.data && marketplacesRead.data.dhpk && typeof marketplacesRead.data.dhpk === 'object') {
    const mk = marketplacesRead.data.dhpk;
    marketplaceInfo = {
      source: mk.source || null,
      installLocation: typeof mk.installLocation === 'string' ? mk.installLocation : null,
      lastUpdated: mk.lastUpdated || null,
      autoUpdate: typeof mk.autoUpdate === 'boolean' ? mk.autoUpdate : null,
    };
    if (marketplaceInfo.installLocation) {
      effectivePaths.push(inspectLink(marketplaceInfo.installLocation, { label: 'marketplace:dhpk', scope: 'user' }));
    }
  }

  // Live CLI probes (both plain-text `claude plugin list` and JSON `claude plugin list --json`)
  const probeEnv = { ...env, HOME: home };
  let textProbe = null;
  let jsonProbe = null;
  let textOutcome = { status: 'NOT_RUN', reason: 'offline', failed: false };
  let jsonOutcome = { status: 'NOT_RUN', reason: 'offline', failed: false };
  let textEntries = [];
  let jsonEntries = [];

  if (!offline) {
    textProbe = probeClaudePluginState({ projectRoot, env: probeEnv, spawn, format: 'text', includeProbe: true });
    textOutcome = classifyProbeOutcome(textProbe);
    jsonProbe = preJsonProbe || probeClaudePluginState({ projectRoot, env: probeEnv, spawn, includeProbe: true });
    jsonOutcome = classifyProbeOutcome(jsonProbe);

    if (textOutcome.failed) {
      diagnostics.push({
        surface: 'claude',
        scope: requestedScope || 'all',
        code: 'CLAUDE_TEXT_PROBE_FAILED',
        severity: 'blocked',
        message: `claude plugin list probe failed (${textOutcome.reason})`,
        probe: {
          command: textProbe.command,
          args: textProbe.args,
          exitCode: textProbe.exitCode,
          timedOut: textProbe.timedOut,
          stderrTail: textProbe.stderrTail,
        },
      });
    } else if (textOutcome.status === 'OK') {
      textEntries = parseClaudeTextPluginList(textProbe.stdout).filter((entry) => isDhpkPluginId(entry.id));
    }

    if (jsonOutcome.failed) {
      diagnostics.push({
        surface: 'claude',
        scope: requestedScope || 'all',
        code: 'CLAUDE_JSON_PROBE_FAILED',
        severity: 'blocked',
        message: `claude plugin list --json probe failed (${jsonOutcome.reason})`,
        probe: {
          command: jsonProbe.command,
          args: jsonProbe.args,
          exitCode: jsonProbe.exitCode,
          timedOut: jsonProbe.timedOut,
          stderrTail: jsonProbe.stderrTail,
        },
      });
    } else if (jsonOutcome.status === 'OK') {
      try {
        const parsed = JSON.parse(String(jsonProbe.stdout || ''));
        const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.plugins) ? parsed.plugins : null);
        if (!Array.isArray(list)) throw new Error('expected JSON array of plugin records');
        jsonEntries = list.filter((entry) => entry && typeof entry === 'object' && isDhpkPluginId(entry.id) && recordAppliesToProject(entry, projectRoot));
      } catch (error) {
        jsonOutcome = { status: 'PROBE_FAILED', reason: 'host-cli-unparseable', failed: true };
        diagnostics.push({
          surface: 'claude',
          scope: requestedScope || 'all',
          code: 'CLAUDE_JSON_PROBE_UNPARSEABLE',
          severity: 'blocked',
          message: `claude plugin list --json returned unparseable output: ${error.message}`,
          probe: {
            command: jsonProbe.command,
            args: jsonProbe.args,
            exitCode: jsonProbe.exitCode,
            stdoutTail: jsonProbe.stdoutTail,
          },
        });
      }
    }
  }

  const textObservedScopes = new Set(textEntries.map((entry) => entry.scope));
  textEntries = attributeClaudeTextEntries(textEntries, [...registryEntries, ...jsonEntries]);

  for (const entry of jsonEntries) {
    if (entry.readFromFolder) effectivePaths.push(inspectLink(entry.readFromFolder, { label: `cli-json-readFromFolder:${entry.id}`, scope: entry.scope || 'user' }));
    if (entry.installPath) effectivePaths.push(inspectLink(entry.installPath, { label: `cli-json-installPath:${entry.id}`, scope: entry.scope || 'user' }));
  }

  // Side-by-side dual evidence comparison: plain text vs JSON vs installed_plugins.json
  const disagreements = [];
  const keySet = new Set();
  const keyOf = (id, scope) => `${id}::${scope || 'user'}`;
  for (const entry of textEntries) keySet.add(keyOf(entry.id, entry.scope || 'user'));
  for (const entry of jsonEntries) keySet.add(keyOf(entry.id, entry.scope || 'user'));
  for (const entry of registryEntries) keySet.add(keyOf(entry.id, entry.scope || 'user'));

  for (const key of [...keySet].sort()) {
    const [pluginId, scope] = key.split('::');
    const textMatch = textEntries.find((entry) => entry.id === pluginId && (entry.scope || 'user') === scope) || null;
    const jsonMatch = jsonEntries.find((entry) => entry.id === pluginId && (entry.scope || 'user') === scope) || null;
    const regMatch = registryEntries.find((entry) => entry.id === pluginId && (entry.scope || 'user') === scope) || null;

    const evidence = {
      text: textMatch ? { raw: textMatch.rawBlock, parsed: textMatch } : null,
      json: jsonMatch ? { raw: jsonMatch } : null,
      registry: regMatch ? { raw: regMatch.raw } : null,
    };

    const versions = new Set([
      textMatch && textMatch.version,
      jsonMatch && jsonMatch.version,
      jsonMatch && jsonMatch.folderVersion,
      regMatch && regMatch.version,
    ].filter((version) => typeof version === 'string' && version.length > 0));
    const versionSources = [
      { source: 'registry', version: regMatch ? regMatch.version : null, path: regMatch ? regMatch.installPath : null },
      {
        source: 'CLI install path',
        version: jsonMatch && typeof jsonMatch.version === 'string' ? jsonMatch.version : null,
        path: jsonMatch && typeof jsonMatch.installPath === 'string' ? jsonMatch.installPath : null,
      },
      {
        source: 'folder',
        version: jsonMatch && typeof jsonMatch.folderVersion === 'string' ? jsonMatch.folderVersion : null,
        path: jsonMatch && typeof jsonMatch.readFromFolder === 'string' ? jsonMatch.readFromFolder : null,
      },
    ].filter(({ version, path: sourcePath }) => typeof version === 'string' || typeof sourcePath === 'string');
    const sourceVersionDrift = typeof sourceVersion === 'string'
      && [...versions].some((version) => version !== sourceVersion);

    if (versions.size > 1 || sourceVersionDrift) {
      const readsFolder = typeof jsonMatch?.readFromFolder === 'string' && jsonMatch.readFromFolder.length > 0;
      const loadedVersion = readsFolder ? jsonMatch.folderVersion
        : jsonMatch?.version ?? regMatch?.version ?? textMatch?.version;
      const folderIsCurrent = readsFolder && typeof loadedVersion === 'string' && loadedVersion === sourceVersion;
      const newer = compareStableVersions(loadedVersion, sourceVersion) === 1;
      const registryBehind = folderIsCurrent
        && [regMatch?.raw?.version, jsonMatch?.version].every(version => version == null || typeof version === 'string')
        && versionSources.some(({ source, version }) => source !== 'folder' && compareStableVersions(version, sourceVersion) === -1)
        && [...versions].every(version => [-1, 0].includes(compareStableVersions(version, sourceVersion)));
      const driftKind = newer ? 'NEWER_THAN_SOURCE' : (registryBehind ? 'REGISTRY_BEHIND_FOLDER' : 'STALE_CACHE');
      const nextStep = newer ? 'Update the dhpk source checkout.'
        : 'The documented manual /plugin marketplace update dhpk step clears this drift.';
      const versionSummary = versionSources
        .filter(({ version }) => typeof version === 'string')
        .map(({ source, version, path: sourcePath }) => `${source} ${version}${sourcePath ? ` at ${sourcePath}` : ''}`);
      const diag = {
        surface: 'claude',
        scope,
        pluginId,
        code: 'VERSION_DRIFT',
        severity: 'drift',
        message: `${pluginId} (${scope}) source ${sourceVersion || 'unknown'}; ${versionSummary.join('; ') || `loaded ${loadedVersion}`}. ${nextStep}`,
        driftKind,
        versionSources,
        evidence,
      };
      disagreements.push(diag);
      diagnostics.push(diag);
    }

    const textSource = textMatch ? (textMatch.readFromFolder || textMatch.path || null) : null;
    const jsonSource = jsonMatch ? (jsonMatch.readFromFolder || jsonMatch.installPath || null) : null;
    const regSource = regMatch ? (regMatch.installPath || null) : null;
    const resolvedText = textSource ? normalizePathSafe(textSource) : null;
    const resolvedJson = jsonSource ? normalizePathSafe(jsonSource) : null;
    const resolvedJsonInstall = jsonMatch && jsonMatch.installPath ? normalizePathSafe(jsonMatch.installPath) : null;
    const resolvedReg = regSource ? normalizePathSafe(regSource) : null;

    const textVsJsonMismatch = Boolean(resolvedText && resolvedJson && resolvedText !== resolvedJson)
      || Boolean(textMatch && jsonMatch && Boolean(textSource) !== Boolean(jsonMatch.readFromFolder || jsonMatch.path)
        && resolvedText !== resolvedJson);
    const jsonVsRegInstallMismatch = Boolean(resolvedJsonInstall && resolvedReg && resolvedJsonInstall !== resolvedReg);
    const folderVsCacheMismatch = Boolean(
      jsonMatch && jsonMatch.readFromFolder && jsonMatch.installPath
      && !textMatch && normalizePathSafe(jsonMatch.readFromFolder) !== normalizePathSafe(jsonMatch.installPath),
    );

    if (textVsJsonMismatch || jsonVsRegInstallMismatch || folderVsCacheMismatch) {
      const diag = {
        surface: 'claude',
        scope,
        pluginId,
        code: 'SOURCE_MISMATCH',
        severity: 'drift',
        message: `${pluginId} (${scope}) effective source path disagrees (${[textSource, jsonSource, regSource].filter(Boolean).join(' vs ')})`,
        evidence,
      };
      disagreements.push(diag);
      diagnostics.push(diag);
    }

    if (textMatch && jsonMatch && textMatch.enabled !== null && typeof jsonMatch.enabled === 'boolean' && textMatch.enabled !== jsonMatch.enabled) {
      diagnostics.push({
        surface: 'claude',
        scope,
        pluginId,
        code: 'ENABLED_STATE_MISMATCH',
        severity: 'drift',
        message: `${pluginId} (${scope}) enabled state disagrees between text (${textMatch.enabled}) and JSON (${jsonMatch.enabled})`,
        evidence,
      });
    }
  }

  // Project-local .claude/skills bindings, version pins, Asset Receipt (#1585), shared caches
  effectivePaths.push(...scanDirectoryLinks(path.join(projectRoot, '.claude', 'skills'), { label: 'claude-project-skills', scope: 'project' }));
  effectivePaths.push(...scanDirectoryLinks(path.join(home, '.claude', 'skills'), { label: 'claude-user-skills', scope: 'user' }));

  const activeVersions = new Set();
  for (const r of [...registryEntries, ...jsonEntries, ...textEntries]) {
    if (r && r.version) activeVersions.add(r.version);
    if (r && r.folderVersion) activeVersions.add(r.folderVersion);
  }

  const registryVersions = claudeRegistryCacheVersions(installedRead.valid ? installedRead.data : null);
  const caches = inspectClaudeCaches(home, activeVersions, sourceVersion, registryVersions);
  for (const cache of caches) {
    effectivePaths.push(cache.linkHealth);
    if (cache.stale && !cache.orphaned) {
      diagnostics.push({
        surface: 'claude',
        scope: 'user',
        code: 'CACHE_DRIFT',
        severity: 'drift',
        message: `Stale Claude plugin cache ${cache.package}@${cache.version} at ${cache.path}`,
        affectedPaths: [cache.path],
      });
    }
  }

  const assetReceipt = inspectAssetReceipt(projectRoot, sourceVersion);
  const pinCheckVersions = activeVersions.size > 0
    ? [...activeVersions]
    : [
      ...(assetReceipt.sourceVersion ? [assetReceipt.sourceVersion] : []),
      ...(sourceVersion ? [sourceVersion] : []),
    ];
  const versionPins = checkVersionPins(projectRoot, pinCheckVersions);
  effectivePaths.push(versionPins.linkHealth);
  if (!versionPins.valid) {
    diagnostics.push({
      surface: 'claude',
      scope: 'project',
      code: versionPins.state === 'broken-link' ? 'BROKEN_LINK' : 'INVALID_VERSION_PIN',
      severity: versionPins.state === 'broken-link' ? 'drift' : 'blocked',
      message: `Invalid version pin file at ${versionPins.path}: ${versionPins.error || versionPins.state}`,
      affectedPaths: [versionPins.path],
    });
  } else if (versionPins.flagged.length > 0) {
    diagnostics.push({
      surface: 'claude',
      scope: 'project',
      code: 'VERSION_PIN_MISMATCH',
      severity: 'drift',
      message: `Version pin ${versionPins.path} flagged: ${versionPins.flagged.map((f) => `${f.version}(${f.status})`).join(', ')}`,
      affectedPaths: [versionPins.path],
    });
  }

  if (assetReceipt.present) {
    if (!assetReceipt.valid || assetReceipt.state === 'BLOCKED') {
      diagnostics.push({
        surface: 'claude',
        scope: 'project',
        code: 'INVALID_ASSET_RECEIPT',
        severity: 'blocked',
        message: assetReceipt.error || `Asset Receipt at ${assetReceipt.path} is blocked`,
        affectedPaths: [assetReceipt.path, ...(assetReceipt.unsafePaths || [])],
      });
    } else if (assetReceipt.state === 'STALE') {
      diagnostics.push({
        surface: 'claude',
        scope: 'project',
        code: 'ASSET_RECEIPT_STALE',
        severity: 'drift',
        message: `Asset Receipt at ${assetReceipt.path} reports drift (sourceVersion=${assetReceipt.sourceVersion || 'unknown'}, modified=${assetReceipt.summary.modified}, missing=${assetReceipt.summary.missing}, legacyConflicts=${assetReceipt.legacyConflicts.length})`,
        affectedPaths: [assetReceipt.path, ...assetReceipt.modifiedPaths, ...assetReceipt.missingPaths, ...assetReceipt.legacyConflicts],
      });
    }
  }

  diagnostics.push(...collectLinkDiagnostics(effectivePaths, 'claude'));

  // Per-scope rollup
  const scopes = {};
  for (const scope of ['user', 'project', 'local', 'managed']) {
    if (!scopeMatchesRequest(requestedScope, scope)) continue;
    const reg = registryEntries.filter((entry) => entry.scope === scope);
    const json = jsonEntries.filter((entry) => (entry.scope || 'user') === scope);
    const txt = textEntries.filter((entry) => (entry.scope || 'user') === scope);
    const primary = reg[0] || json[0] || txt[0] || null;
    if (!primary && scope === 'managed') continue;
    const installed = Boolean(primary);
    if (!installed && (scope === 'project' || scope === 'local') && textObservedScopes.has(scope)) {
      diagnostics.push({
        surface: 'claude',
        scope,
        code: 'CLAUDE_SCOPE_UNATTRIBUTED',
        severity: 'info',
        message: `The plain-text Claude listing includes a ${scope} entry that could not be attributed to this project. Run claude plugin list --json from the inspected project and check for a matching projectPath, or check the installed plugin registry.`,
      });
    }
    const installedVersion = (primary && (primary.version || primary.folderVersion)) || null;
    const enabled = json[0] && typeof json[0].enabled === 'boolean'
      ? json[0].enabled
      : (reg[0] && typeof reg[0].enabled === 'boolean' ? reg[0].enabled : (txt[0] ? txt[0].enabled : null));
    const resolvedPath = (json[0] && (json[0].readFromFolder || json[0].installPath))
      || (txt[0] && (txt[0].readFromFolder || txt[0].path))
      || (reg[0] && reg[0].installPath)
      || null;
    if (installed && installedVersion && sourceVersion && installedVersion !== sourceVersion
      && !diagnostics.some((d) => d.code === 'VERSION_DRIFT' && d.scope === scope)) {
      diagnostics.push({
        surface: 'claude',
        scope,
        pluginId: primary.id,
        code: 'VERSION_DRIFT',
        severity: 'drift',
        message: `${primary.id} (${scope}) installed version ${installedVersion} differs from source version ${sourceVersion}`,
      });
    }
    scopes[scope] = {
      installed,
      enabled,
      installedVersion,
      sourceVersion,
      sourceSha: (reg[0] && reg[0].gitCommitSha) || sourceCommitSha || null,
      resolvedPath: resolvedPath ? normalizePathSafe(resolvedPath) : null,
      rawPath: resolvedPath,
      linkHealth: resolvedPath ? inspectLink(resolvedPath, { label: `claude:${scope}`, scope }) : null,
    };
  }

  // Dual-layer duplicate discovery (#1583)
  const claudeDiscovery = discoveryReport && discoveryReport.hosts ? discoveryReport.hosts.claude : null;
  if (claudeDiscovery) {
    if (claudeDiscovery.baseline && claudeDiscovery.baseline.verdict === 'DUPLICATE') {
      diagnostics.push({
        surface: 'claude',
        scope: 'all',
        code: 'DUPLICATE_DISCOVERY',
        severity: 'drift',
        message: `Claude baseline duplicate discovery detected ${claudeDiscovery.baseline.duplicates.length} duplicate skill(s)${claudeDuplicateSummary(classifyClaudeDuplicateGroups(claudeDiscovery.baseline.duplicates))}`,
        affectedPaths: claudeDiscovery.baseline.duplicates.flatMap((d) => d.entries.map((e) => e.path)),
      });
      remediation.push(...claudeDuplicateRemediation(claudeDiscovery.baseline.duplicates, { root, projectRoot }));
    }
    if (claudeDiscovery.live && claudeDiscovery.live.verdict === 'DUPLICATE') {
      diagnostics.push({
        surface: 'claude',
        scope: 'all',
        code: 'DUPLICATE_DISCOVERY',
        severity: 'drift',
        message: 'Claude live plugin listing has overlapping dhpk and dhpk-lite plugins enabled',
        affectedPaths: claudeDiscovery.live.duplicates.flatMap((d) => d.entries.map((e) => e.path).filter(Boolean)),
      });
      remediation.push(...claudeDuplicateRemediation(claudeDiscovery.live.duplicates, { root, projectRoot }));
    }
  }

  const hasBlocked = diagnostics.some((d) => d.severity === 'blocked');
  const hasDrift = diagnostics.some((d) => d.severity === 'drift');
  const anyInstalled = Object.values(scopes).some((s) => s.installed) || assetReceipt.present;
  const state = hasBlocked ? 'BLOCKED' : (hasDrift ? 'DRIFT' : (anyInstalled ? 'CURRENT' : 'ABSENT'));

  return {
    surface: 'claude',
    state,
    installed: anyInstalled,
    enabled: Object.values(scopes).some((s) => s.enabled === true) ? true : (anyInstalled ? false : null),
    source: { version: sourceVersion, commitSha: sourceCommitSha },
    marketplace: marketplaceInfo,
    scopes,
    effectivePaths: effectivePaths.filter((item) => item && item.exists),
    caches,
    versionPins,
    assetReceipt,
    boundaryBlockers: [],
    collisions: [],
    discovery: claudeDiscovery,
    cli: {
      text: {
        status: textOutcome.status,
        reason: textOutcome.reason,
        probe: textProbe ? hostCliProbeEvidence(textProbe, redactSensitiveText) : null,
        raw: textProbe ? textProbe.stdout : null,
        entries: textEntries,
      },
      json: {
        status: jsonOutcome.status,
        reason: jsonOutcome.reason,
        probe: jsonProbe ? hostCliProbeEvidence(jsonProbe, redactSensitiveText) : null,
        raw: jsonEntries,
      },
      registry: {
        path: installedFile,
        present: installedRead.present,
        valid: installedRead.valid,
        entries: registryEntries,
      },
      disagreements,
    },
    diagnostics,
    remediation,
  };
}

/**
 * @param {string} directory
 * @returns {number}
 */
function countLeftoverEntries(directory, hostRoot = true) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  if (hostRoot) {
    const files = entries.filter(({ name }) => name !== '.dhpk-backups' && name !== '.dhpk-installed.json');
    if (files.length === entries.length) return 0;
    entries = files;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) count += countLeftoverEntries(path.join(directory, entry.name), false);
    else if (entry.isFile() || entry.isSymbolicLink()) count += 1;
  }
  return count;
}

function inspectProjectHostSyncSurface({
  surface,
  hostKind,
  hostDir,
  projectRoot,
  home,
  codexHome,
  root,
  profiles,
  sourceVersion,
  sourceCommitSha,
  env,
  discoveryReport,
  legacyVerify,
  previewProjectSync,
}) {
  const diagnostics = [];
  const effectivePaths = [];
  const retired = retiredRoute(surface, 'update');
  const {
    plan: planReport, collisions, blockers: boundaryBlockers, pending, project, skillIds,
  } = inspectProjectSyncPlan({
    host: hostKind, hostDir, surface, projectRoot, sourceRoot: root, profiles, env, retired: Boolean(retired),
    previewUpdate: (recorded) => previewProjectSync(surface, projectRoot, recorded),
  });
  const { installed: projectInstalled, installedVersion } = project;

  if (!projectInstalled) {
    const directory = path.join(projectRoot, hostDir);
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      diagnostics.push({
        surface, scope: 'project', code: 'UNSAFE_PATH', severity: 'blocked',
        message: `${hostDir} is a symbolic link`, affectedPaths: [hostDir],
      });
    } else if (stat?.isDirectory()) {
      const count = countLeftoverEntries(directory);
      const advice = retired ? `; dhpk removes none of these files, so clear ${directory} by hand before you use the native route` : '';
      if (count) diagnostics.push({
        surface, scope: 'project', code: 'LEFTOVER_ENTRIES', severity: 'notice',
        message: `${hostDir} holds ${count} files or links that no dhpk install manages${advice}`,
        affectedPaths: [hostDir],
      });
    }
  }

  for (const blocker of boundaryBlockers) {
    diagnostics.push({
      surface,
      scope: 'project',
      code: blocker.reasonCode,
      severity: 'blocked',
      message: blocker.message,
      affectedPaths: blocker.affectedPaths || [],
      remediation: blocker.remediation || [],
    });
  }

  for (const collision of collisions) {
    diagnostics.push({
      surface,
      scope: 'project',
      code: 'COLLISION',
      severity: 'drift',
      message: `Collision at ${hostDir}/${collision.path} (ownership=${collision.ownership})`,
      affectedPaths: [`${hostDir}/${collision.path}`],
    });
  }

  if (hostKind === 'cursor' && planReport && Array.isArray(planReport.excluded)) {
    for (const excluded of planReport.excluded) {
      if (!excluded || excluded.reason !== 'unmet-skill-dependency') continue;
      const missing = Array.isArray(excluded.missing) ? excluded.missing : [];
      diagnostics.push({
        surface,
        scope: 'project',
        code: 'UNMET_SKILL_DEPENDENCY',
        severity: 'notice',
        message: `Cursor excluded ${excluded.kind || 'entry'}/${excluded.name || 'unknown'} because required skill(s) are not selected: ${missing.join(', ') || 'unknown'}; to opt in while preserving existing overlays, add ${missing.map((id) => `--skill ${id}`).join(' ') || '--skill harness-setup'} to the next Cursor install/update`,
        affectedPaths: excluded.name ? [`${excluded.kind || 'entry'}/${excluded.name}`] : [],
        missingSkills: missing,
      });
    }
  }

  // Symlink / legacy migrated link inspection
  if (hostKind === 'codex') {
    effectivePaths.push(...scanDirectoryLinks(path.join(projectRoot, '.codex', 'skills'), { label: 'codex-project-skills', scope: 'project' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(projectRoot, '.codex', 'agents'), { label: 'codex-project-agents', scope: 'project' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(projectRoot, '.agents', 'skills'), { label: 'shared-projection-skills', scope: 'project' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(codexHome, 'skills'), { label: 'codex-user-skills', scope: 'user' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(home, '.agents', 'skills'), { label: 'user-agents-skills', scope: 'user' }));
  } else {
    effectivePaths.push(...scanDirectoryLinks(path.join(projectRoot, '.cursor', 'skills'), { label: 'cursor-project-skills', scope: 'project' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(projectRoot, '.cursor', 'agents'), { label: 'cursor-project-agents', scope: 'project' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(projectRoot, '.cursor', 'rules'), { label: 'cursor-project-rules', scope: 'project' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(projectRoot, '.cursor', 'commands'), { label: 'cursor-project-commands', scope: 'project' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(home, '.cursor', 'plugins', 'local', 'dhpk-agent'), { label: 'cursor-local-agent-plugin', scope: 'user' }));
    effectivePaths.push(...scanDirectoryLinks(path.join(home, '.cursor', 'plugins', 'local', 'dhpk-cursor'), { label: 'cursor-local-cursor-plugin', scope: 'user' }));
  }
  for (const diagnostic of collectLinkDiagnostics(effectivePaths, surface)) {
    diagnostics.push(!projectInstalled && diagnostic.scope === 'project'
      ? { ...diagnostic, severity: 'notice' } : diagnostic);
  }

  const caches = [];
  if (hostKind === 'cursor') {
    const cacheCheck = addCursorCacheDriftWarnings({ plugin_version: sourceVersion, warnings: [] }, { ...env, HOME: home });
    for (const warning of cacheCheck.warnings || []) {
      caches.push(warning);
      diagnostics.push({
        surface,
        scope: 'user',
        code: 'CACHE_DRIFT',
        severity: 'drift',
        message: `Cursor marketplace hash cache drift at ${warning.path} (cache=${warning.cache_version}, expected=${(warning.ssot_versions || []).join(',')}). Cursor loads this stale cached marketplace copy alongside project skills, which can cause duplicate skills with mismatched content.`,
        affectedPaths: [warning.path],
      });
    }
  }

  const receiptProfileId = project.receipt && project.receipt.profileId;
  const hasReceiptProfileId = receiptProfileId !== null && receiptProfileId !== undefined;
  if (retired) {
    if (projectInstalled && boundaryBlockers.length === 0) {
      diagnostics.push({
        surface,
        scope: 'project',
        code: retired.reasonCode,
        severity: 'drift',
        message: retired.message,
        remediation: retirementRemediation(surface, { projectRoot, installed: true, env }),
      });
    }
  } else if (projectInstalled && hasReceiptProfileId && !knownProjectProfile(receiptProfileId, profiles)) {
    diagnostics.push({
      surface,
      scope: 'project',
      code: 'UNKNOWN_RECEIPT_PROFILE',
      severity: 'drift',
      message: `${surface} project receipt names unknown profile ${safeReceiptProfileLabel(receiptProfileId)}`,
      affectedPaths: [`${hostDir}/.dhpk-installed.json`],
    });
  } else if (projectInstalled && pending) {
    const missingPaths = projectSyncPlanPaths(planReport, ['missing']);
    const affectedPaths = projectSyncPlanPaths(planReport, ['missing', 'updates', 'retired']);
    const missingSummary = missingPaths.length > 0 ? `; missing paths=${missingPaths.join(', ')}` : '';
    const reasons = staleReasons(planReport.reasons, installedVersion, sourceVersion);
    const reasonSummary = reasons.length > 0 ? `; reasons: ${reasons.join('; ')}` : '';
    diagnostics.push({
      surface,
      scope: 'project',
      code: 'SURFACE_STALE',
      severity: 'drift',
      message: `${surface} project installation is stale (updates=${(planReport.updates || []).length}, missing=${(planReport.missing || []).length}, retired=${(planReport.retired || []).length}${missingSummary})${reasonSummary}`,
      affectedPaths,
      ...(reasons.length > 0 ? { reasons } : {}),
    });
  } else if (projectInstalled && installedVersion && sourceVersion && installedVersion !== sourceVersion
    && !diagnostics.some((d) => d.code === 'VERSION_DRIFT' || d.code === 'SURFACE_STALE')) {
    diagnostics.push({
      surface,
      scope: 'project',
      code: 'VERSION_DRIFT',
      severity: 'drift',
      message: `${surface} installed version ${installedVersion} differs from source version ${sourceVersion}`,
    });
  }

  let userInstalled = false;
  let userVersion = null;
  if (hostKind === 'codex') {
    const userCodexReceipt = readBoundedJson(path.join(codexHome, '.dhpk-installed.json'));
    const userAgentsReceipt = readBoundedJson(path.join(home, '.agents', '.dhpk-installed.json'));
    userInstalled = userCodexReceipt.present || userAgentsReceipt.present;
    userVersion = (userCodexReceipt.valid && userCodexReceipt.data && userCodexReceipt.data.plugin_version) || null;
  } else {
    for (const { name, manifest } of CURSOR_LOCAL_PACKAGES) {
      const packageDir = path.join(home, '.cursor', 'plugins', 'local', name);
      const manifestPath = path.join(packageDir, ...manifest);
      const read = readBoundedJsonFollow(manifestPath);
      if (!read.present) continue;
      userInstalled = true;
      const declared = read.valid && read.data && read.data.version;
      const version = typeof declared === 'string' && declared ? declared : null;
      userVersion = userVersion || version;
      if (!sourceVersion || version === sourceVersion) continue;
      diagnostics.push({
        surface,
        scope: 'user',
        code: 'VERSION_DRIFT',
        severity: 'drift',
        message: `${surface} user package ${name} version ${version || 'unknown'} differs from source version ${sourceVersion} (${packageDir})`,
        affectedPaths: [packageDir],
        packageName: name,
      });
    }
  }

  const codexOverlap = hostKind === 'codex' && projectIsSource(projectRoot, root);
  if (codexOverlap) {
    diagnostics.push({
      surface,
      scope: 'project',
      code: 'CANONICAL_CHECKOUT_OVERLAP',
      severity: 'notice',
      message: `Project root is the canonical dhpk source checkout (${root}); duplicates confined to the checkout's own skill trees are not reported`,
    });
  }

  const codexDiscovery = hostKind === 'codex' && discoveryReport && discoveryReport.hosts ? discoveryReport.hosts.codex : null;
  if (codexDiscovery) {
    if (codexDiscovery.baseline && codexDiscovery.baseline.verdict === 'DUPLICATE') {
      diagnostics.push({
        surface,
        scope: 'all',
        code: 'DUPLICATE_DISCOVERY',
        severity: 'drift',
        message: `Codex baseline duplicate discovery detected ${codexDiscovery.baseline.duplicates.length} duplicate skill(s)`,
        affectedPaths: codexDiscovery.baseline.duplicates.flatMap((d) => d.entries.map((e) => e.path)),
      });
    }
    if (codexDiscovery.live && codexDiscovery.live.verdict === 'DUPLICATE') {
      diagnostics.push({
        surface,
        scope: 'all',
        code: 'DUPLICATE_DISCOVERY',
        severity: 'drift',
        message: `Codex live skill listing detected ${codexDiscovery.live.duplicates.length} duplicate skill(s)`,
        affectedPaths: codexDiscovery.live.duplicates.flatMap((d) => d.entries.map((e) => e.path)),
      });
    } else if (
      codexDiscovery.live
      && codexDiscovery.live.verdict === 'UNAVAILABLE'
      && codexDiscovery.live.reason !== 'host-cli-missing'
    ) {
      diagnostics.push({
        surface,
        scope: 'all',
        code: 'CODEX_PROBE_FAILED',
        severity: 'blocked',
        message: `codex debug prompt-input probe failed (${codexDiscovery.live.reason})`,
        probe: codexDiscovery.live.probe,
      });
    }
  }

  const hasBlocked = diagnostics.some((d) => d.severity === 'blocked');
  const driftDiagnostics = diagnostics.filter((d) => d.severity === 'drift');
  const hasDrift = driftDiagnostics.length > 0;
  const anyInstalled = projectInstalled || userInstalled || caches.length > 0;
  // A current Cursor project whose only drift is host-owned (marketplace cache
  // or a user-level package) is not a stale project sync: `update` cannot
  // refresh either. Package drift needs no project install; cache drift alone does.
  const projectCurrent = Boolean(projectInstalled && project.receipt && project.receipt.valid && project.receipt.state === 'current');
  const packageDrift = driftDiagnostics.some((d) => 'packageName' in d);
  const onlyHostOwnedDrift = CACHE_OWNER_BY_SURFACE[surface] === 'host-ui'
    && (projectCurrent || (!projectInstalled && packageDrift))
    && hasDrift
    && driftDiagnostics.every((d) => d.scope === 'user' && (d.code === 'CACHE_DRIFT' || 'packageName' in d));
  const state = hasBlocked
    ? 'BLOCKED'
    : (onlyHostOwnedDrift ? 'DRIFT' : (hasDrift ? 'STALE' : (anyInstalled ? 'CURRENT' : 'ABSENT')));

  const remediation = [...boundaryBlockers, ...diagnostics.filter((d) => d.code === retired?.reasonCode)]
    .flatMap((b) => b.remediation || []);

  return completeSurfaceRemediation({
    surface,
    state,
    installed: anyInstalled,
    enabled: anyInstalled ? true : null,
    source: { version: sourceVersion, commitSha: sourceCommitSha },
    scopes: {
      project: {
        installed: projectInstalled,
        installedVersion,
        sourceVersion,
        sourceSha: sourceCommitSha,
        mode: project.mode,
        resolvedPath: projectInstalled ? normalizePathSafe(path.join(projectRoot, hostDir)) : null,
        receipt: project.receipt,
        sharedProjectionReceipt: project.sharedProjectionReceipt,
      },
      user: {
        installed: userInstalled,
        installedVersion: userVersion,
        sourceVersion,
        resolvedPath: hostKind === 'codex'
          ? (userInstalled ? normalizePathSafe(codexHome) : null)
          : (userInstalled ? normalizePathSafe(path.join(home, '.cursor', 'plugins', 'local')) : null),
      },
    },
    effectivePaths: effectivePaths.filter((item) => item && item.exists),
    caches,
    boundaryBlockers,
    boundaryEnvelope: boundaryBlockers.length > 0 ? planBoundary.blockedEnvelope(boundaryBlockers) : null,
    collisions,
    discovery: codexDiscovery,
    diagnostics,
    remediation,
  }, { projectRoot, root, plan: legacyVerify ? null : planReport, skillIds });
}

function inspectCodexBinding(installPath, label, scope) {
  const entry = inspectLink(installPath, { label, scope: scope || 'user' });
  const retiredCodexPackage = loadAgyPathMatchers().retiredCodexPackage;
  const retired = [entry.path, entry.linkTarget, entry.resolvedPath]
    .some((target) => target && retiredCodexPackage.test(target));
  return retired ? { ...entry, legacyLink: true, legacyReason: RETIRED_CODEX_PACKAGE_REASON } : entry;
}

const ABSENT_PROBE_DIAGNOSTICS = Object.freeze({
  CLI_NOT_INSTALLED: {
    code: 'CODEX_CLI_NOT_FOUND',
    message: () => 'codex CLI not found on PATH, so the CLI view is unavailable and dhpk@dhpk is reported ABSENT; install the Codex CLI or put it on PATH, then re-run status',
  },
  AVAILABLE: {
    code: 'CODEX_CLI_LISTED_NO_DHPK',
    message: (cwd, hasSyncReceipt) => hasSyncReceipt
      ? 'codex-sync is installed for this project. The absence of the native plugin is expected and nothing is needed.'
      : `${CODEX_PLUGIN_LIST_COMMAND} (cwd ${cwd}) listed no dhpk@dhpk; run \`codex plugin add dhpk@dhpk\`, or re-run with --project-root set to the directory where Codex trusts the plugin`,
  },
  NOT_RUN: {
    code: 'CODEX_PROBE_NOT_RUN',
    message: () => 'codex plugin list probe not run (offline), so dhpk@dhpk is reported ABSENT from the registry alone; re-run without --offline to query the CLI',
  },
});

// The redacted CLI error as one bounded line, from its last `Error:` line on.
function codexCliErrorText(stderrTail) {
  const lines = String(stderrTail || '').split(/\r?\n/);
  const start = lines.reduce((found, line, index) => (line.startsWith('Error:') ? index : found), 0);
  const message = lines.slice(start).join(' ').replace(/\s+/g, ' ').trim();
  return message ? safeReceiptText(message, { limit: 300, quoted: false }) : '';
}

// codex-cli stops when the dhpk marketplace snapshot lost its manifest (openai/codex#58095).
function isBrokenDhpkSnapshot(stderr) {
  const lines = String(stderr || '').split(/\r?\n/).map((line) => line.trimEnd());
  return lines.some((line) => line.includes('failed to load configured marketplace snapshot(s)'))
    && lines.some((line) => line.startsWith('- `dhpk` at ') && line.endsWith('marketplace root does not contain a supported manifest'));
}

// A text match, with no TOML parser: any doubt counts as a configured plugin.
function codexConfigMayNameDhpk(configPath) {
  try {
    // The repository controls this path: do not read a device, a FIFO or a huge file.
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) return true;
    return fs.readFileSync(configPath, 'utf8').includes('dhpk@dhpk');
  } catch (error) {
    return error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
  }
}

function inspectCodexNativeSurface({
  projectRoot,
  home,
  codexHome,
  root,
  sourceVersion,
  sourceCommitSha,
  offline,
  env,
  spawn,
}) {
  const diagnostics = [];
  const effectivePaths = [];
  const packageRoot = path.join(root, 'plugins', 'dhpk');
  const pkgManifest = readBoundedJsonFollow(path.join(packageRoot, '.codex-plugin', 'plugin.json'));
  const pkgProvenance = readBoundedJsonFollow(path.join(packageRoot, 'provenance.json'));
  const packageVersion = (pkgManifest.valid && pkgManifest.data && pkgManifest.data.version)
    || (pkgProvenance.valid && pkgProvenance.data && pkgProvenance.data.sourceVersion)
    || null;

  const installedPluginsPath = path.join(codexHome, 'plugins', 'installed_plugins.json');
  const installedRead = readBoundedJson(installedPluginsPath);
  if (installedRead.present && !installedRead.valid) {
    diagnostics.push({
      surface: 'codex-native',
      scope: 'user',
      code: 'INVALID_CODEX_PLUGIN_REGISTRY',
      severity: 'blocked',
      message: `Invalid Codex installed_plugins.json: ${installedRead.error}`,
      affectedPaths: [installedPluginsPath],
    });
  }
  const registryRecords = installedRead.valid && installedRead.data && Array.isArray(installedRead.data.installed)
    ? installedRead.data.installed.filter((r) => r && r.pluginId === 'dhpk@dhpk')
    : [];
  for (const record of registryRecords) {
    if (record.installPath) effectivePaths.push(inspectCodexBinding(record.installPath, 'codex-native-installPath', record.scope));
  }

  let cliStatus = offline ? 'NOT_RUN' : 'CLI_NOT_INSTALLED';
  let cliProbe = null;
  let cliRecord = null;
  let snapshotWarning = false;
  const remediation = [];
  if (!offline) {
    const probeEnv = { ...env, HOME: home, CODEX_HOME: codexHome };
    const timeoutMs = resolveCodexProbeTimeoutMs(probeEnv);
    const probe = probeCodexPluginState({ projectRoot, env: probeEnv, spawn, timeoutMs, includeProbe: true });
    cliProbe = hostCliProbeEvidence(probe, redactSensitiveText);
    const outcome = classifyProbeOutcome(probe);
    if (outcome.timedOut) {
      cliStatus = 'PROBE_TIMEOUT';
      diagnostics.push({
        surface: 'codex-native',
        scope: 'user',
        code: 'CODEX_PROBE_TIMEOUT',
        severity: 'warning',
        message: `${CODEX_PLUGIN_LIST_COMMAND} probe timed out after ${probe.durationMs} ms (budget ${timeoutMs} ms); the CLI view is unavailable. Raise the budget with DHPK_CODEX_PROBE_TIMEOUT_MS or DHPK_CODEX_PROBE_TIMEOUT_SECONDS`,
        probe: cliProbe,
      });
      remediation.push(...planBoundary.manualRemediation(
        'Re-run with a larger budget, for example DHPK_CODEX_PROBE_TIMEOUT_MS=120000 or DHPK_CODEX_PROBE_TIMEOUT_SECONDS=120 (default 30 s; milliseconds win when both are set).',
      ));
    } else if (outcome.failed) {
      cliStatus = 'PROBE_FAILED';
      const cliError = codexCliErrorText(cliProbe.stderrTail);
      if (isBrokenDhpkSnapshot(probe.stderr)) {
        snapshotWarning = registryRecords.length === 0
          && !(installedRead.present && !installedRead.valid)
          && ![codexHome, path.join(projectRoot, '.codex')].some((dir) => codexConfigMayNameDhpk(path.join(dir, 'config.toml')));
        const note = snapshotWarning ? ' No dhpk@dhpk plugin is configured, so this does not block.' : '';
        diagnostics.push({
          surface: 'codex-native',
          scope: 'user',
          code: 'CODEX_MARKETPLACE_SNAPSHOT_INVALID',
          severity: snapshotWarning ? 'warning' : 'blocked',
          message: `${CODEX_PLUGIN_LIST_COMMAND} probe failed: the dhpk marketplace snapshot has no manifest.${note} Run \`codex plugin marketplace upgrade dhpk\`. CLI error: ${cliError}`,
          probe: cliProbe,
        });
        // A blocked diagnostic gets its entry from REMEDIATION_BY_CODE.
        if (snapshotWarning) {
          remediation.push(planBoundary.remediation('manual-inspection',
            'Refresh the dhpk marketplace snapshot. If you do not want the native plugin, `codex plugin marketplace remove dhpk` removes the leftover marketplace.',
            { command: 'codex plugin marketplace upgrade dhpk' }));
        }
      } else {
        diagnostics.push({
          surface: 'codex-native',
          scope: 'user',
          code: 'CODEX_PROBE_FAILED',
          severity: 'blocked',
          message: `${CODEX_PLUGIN_LIST_COMMAND} probe failed (${outcome.reason})${cliError ? `: ${cliError}` : ''}`,
          probe: cliProbe,
        });
      }
    } else if (outcome.status === 'OK') {
      try {
        const match = parseCodexInstalledPlugins(probe.stdout).find((entry) => entry && entry.pluginId === 'dhpk@dhpk');
        if (!match) cliStatus = 'AVAILABLE';
        else {
          cliRecord = match;
          cliStatus = match.enabled === true ? 'ENABLED' : 'DISABLED';
          if (match.installPath) effectivePaths.push(inspectCodexBinding(match.installPath, 'codex-cli-installPath', match.scope));
        }
      } catch (error) {
        cliStatus = 'PROBE_FAILED';
        diagnostics.push({
          surface: 'codex-native',
          scope: 'user',
          code: 'CODEX_PROBE_UNPARSEABLE',
          severity: 'blocked',
          message: `${CODEX_PLUGIN_LIST_COMMAND} returned unparseable output: ${error.message}`,
          probe: cliProbe,
        });
      }
    }
  }

  const syncReceiptPath = path.join(projectRoot, '.codex', '.dhpk-installed.json');
  const hasSyncReceipt = Boolean(lstatOrNull(syncReceiptPath));
  const absentProbeDiagnostic = ABSENT_PROBE_DIAGNOSTICS[cliStatus];
  if (absentProbeDiagnostic && registryRecords.length === 0) {
    diagnostics.push({
      surface: 'codex-native',
      scope: 'user',
      code: absentProbeDiagnostic.code,
      severity: 'notice',
      message: absentProbeDiagnostic.message(projectRoot, hasSyncReceipt),
      ...(cliProbe ? { probe: cliProbe } : {}),
    });
  }

  diagnostics.push(...collectLinkDiagnostics(effectivePaths, 'codex-native'));
  if (effectivePaths.some((entry) => entry.exists && entry.legacyReason === RETIRED_CODEX_PACKAGE_REASON)) {
    remediation.push(...planBoundary.manualRemediation(
      'Reinstall dhpk from dist/plugin by running `codex plugin add dhpk@dhpk` from the repository marketplace.',
    ));
  }

  const installedVersion = (cliRecord && typeof cliRecord.version === 'string' && cliRecord.version)
    || (registryRecords[0] && typeof registryRecords[0].version === 'string' && registryRecords[0].version)
    || null;
  const installed = registryRecords.length > 0 || cliStatus === 'ENABLED' || cliStatus === 'DISABLED';
  if (installed && installedVersion && sourceVersion && installedVersion !== sourceVersion) {
    diagnostics.push({
      surface: 'codex-native',
      scope: 'user',
      code: 'VERSION_DRIFT',
      severity: 'drift',
      message: `codex-native installed version ${installedVersion} differs from source version ${sourceVersion}`,
    });
  }
  if (cliStatus === 'ENABLED' && hasSyncReceipt) {
    diagnostics.push({
      surface: 'codex-native',
      scope: 'project',
      code: 'DUPLICATE_DISCOVERY',
      severity: 'drift',
      message: 'codex-native dhpk@dhpk is ENABLED alongside a project-local codex-sync receipt (.codex/.dhpk-installed.json)',
      affectedPaths: [syncReceiptPath],
    });
  }

  const hasBlocked = diagnostics.some((d) => d.severity === 'blocked');
  const hasDrift = diagnostics.some((d) => d.severity === 'drift');
  const uninstalledState = cliStatus === 'PROBE_TIMEOUT' || snapshotWarning ? 'UNAVAILABLE' : 'ABSENT';
  const state = hasBlocked ? 'BLOCKED' : (hasDrift ? 'DRIFT' : (installed ? 'CURRENT' : uninstalledState));

  return {
    surface: 'codex-native',
    state,
    installed,
    enabled: cliStatus === 'ENABLED' ? true : (cliStatus === 'DISABLED' ? false : null),
    source: { version: sourceVersion, commitSha: sourceCommitSha, packageVersion },
    scopes: {
      user: {
        installed,
        enabled: cliStatus === 'ENABLED' ? true : (cliStatus === 'DISABLED' ? false : null),
        installedVersion,
        sourceVersion,
        resolvedPath: (cliRecord && cliRecord.installPath) || (registryRecords[0] && registryRecords[0].installPath) || null,
      },
    },
    effectivePaths: effectivePaths.filter((item) => item && item.exists),
    caches: [],
    boundaryBlockers: [],
    collisions: [],
    cli: { status: cliStatus, cwd: offline ? null : projectRoot, probe: cliProbe, record: cliRecord },
    diagnostics,
    remediation,
  };
}

function inspectAgentPluginSurface({ home, root, sourceVersion, sourceCommitSha }) {
  const diagnostics = [];
  const effectivePaths = [];

  const onDemandDir = path.join(root, 'dist', 'on-demand', 'dhpk-agent');
  const localAgentDir = path.join(home, '.cursor', 'plugins', 'local', 'dhpk-agent');
  const homeAgentsPluginDir = path.join(home, '.agents', 'plugins', 'dhpk-agent');

  const localManifestPath = path.join(localAgentDir, 'plugin.json');
  const homeManifestPath = path.join(homeAgentsPluginDir, 'plugin.json');
  const localManifest = readBoundedJsonFollow(localManifestPath);
  const homeManifest = readBoundedJsonFollow(homeManifestPath);
  const onDemandManifest = readBoundedJsonFollow(path.join(onDemandDir, 'plugin.json'));
  effectivePaths.push(
    inspectLink(localAgentDir, { label: 'agent-plugin-cursor-local', scope: 'user' }),
    inspectLink(homeAgentsPluginDir, { label: 'agent-plugin-home-agents', scope: 'user' }),
  );
  diagnostics.push(...collectLinkDiagnostics(effectivePaths, 'agent-plugin'));

  const installed = localManifest.present || homeManifest.present;
  const localVersion = localManifest.valid && localManifest.data && localManifest.data.version;
  const homeVersion = homeManifest.valid && homeManifest.data && homeManifest.data.version;
  const userVersion = localVersion || homeVersion || null;
  const versionSource = userVersion ? {
    manifestPath: normalizePathSafe(localVersion ? localManifestPath : homeManifestPath),
    fallback: !localVersion,
  } : null;
  if (installed && userVersion && sourceVersion && userVersion !== sourceVersion) {
    diagnostics.push({
      surface: 'agent-plugin',
      scope: 'user',
      code: 'VERSION_DRIFT',
      severity: 'drift',
      message: `agent-plugin user version ${userVersion} differs from source version ${sourceVersion}`,
    });
  }
  const hasBlocked = diagnostics.some((d) => d.severity === 'blocked');
  const hasDrift = diagnostics.some((d) => d.severity === 'drift');
  const state = hasBlocked ? 'BLOCKED' : (hasDrift ? 'DRIFT' : (installed ? 'CURRENT' : 'ABSENT'));

  return {
    surface: 'agent-plugin',
    state,
    installed,
    enabled: installed ? true : null,
    source: {
      version: sourceVersion,
      commitSha: sourceCommitSha,
      onDemandBuilt: onDemandManifest.present,
      onDemandVersion: onDemandManifest.valid && onDemandManifest.data ? onDemandManifest.data.version || null : null,
    },
    scopes: {
      project: {
        installed: false,
        installedVersion: null,
        resolvedPath: null,
      },
      user: {
        installed,
        installedVersion: userVersion,
        versionSource,
        resolvedPath: localManifest.present ? normalizePathSafe(localAgentDir) : (homeManifest.present ? normalizePathSafe(homeAgentsPluginDir) : null),
      },
    },
    effectivePaths: effectivePaths.filter((item) => item && item.exists),
    caches: [],
    boundaryBlockers: [],
    collisions: [],
    diagnostics,
    remediation: [],
  };
}

function inspectAgySurface({ home, root, sourceVersion, sourceCommitSha }) {
  const diagnostics = [];
  const effectivePaths = [];
  const contract = loadAgyPathContract(root);
  const paths = resolveAgyInstallPaths(home, contract);
  const candidates = resolveAgyInstallCandidates(home, contract);
  const observations = [
    { role: 'canonical', root: candidates.canonical },
    ...candidates.legacy.map((legacyRoot, index) => ({ role: `legacy-${index + 1}`, root: legacyRoot })),
  ].map((candidate) => ({
    ...observeAgyInstallCandidate(candidate),
    linkHealth: inspectLink(candidate.root, { label: `agy:${candidate.role}`, scope: 'user' }),
  }));

  for (const obs of observations) {
    if (obs.linkHealth && obs.linkHealth.exists) effectivePaths.push(obs.linkHealth);
  }
  diagnostics.push(...collectLinkDiagnostics(effectivePaths, 'agy-plugin'));

  const existing = observations.filter((candidate) => candidate.installed);
  const onDemandAgy = path.join(root, 'dist', 'on-demand', 'dhpk-agy');
  const onDemandPackage = inspectOnDemandAgyPackage(onDemandAgy, sourceVersion);
  let targetInspection = null;
  if (fs.existsSync(path.join(onDemandAgy, 'provenance.json'))) {
    try {
      targetInspection = inspectAgyInstallTargets({ sourceRoot: onDemandAgy, homeDirectory: home, contract });
    } catch (_) {
      targetInspection = null;
    }
  }

  let installedVersion = null;
  let classification = 'ABSENT';
  if (existing.length > 1) {
    classification = 'AMBIGUOUS_TARGETS';
    diagnostics.push({
      surface: 'agy-plugin',
      scope: 'user',
      code: 'AMBIGUOUS_TARGETS',
      severity: 'blocked',
      message: `AGY has multiple competing targets: ${existing.map((c) => c.root).join(', ')}`,
      affectedPaths: existing.map((c) => c.root),
    });
  } else if (existing.length === 1) {
    const selected = existing[0];
    classification = selected.classification;
    const prov = readBoundedJsonFollow(path.join(selected.root, 'provenance.json'));
    const manifest = readBoundedJsonFollow(path.join(selected.root, 'plugin.json'));
    installedVersion = (prov.valid && prov.data && prov.data.sourceVersion)
      || (manifest.valid && manifest.data && manifest.data.version)
      || null;
    if (AGY_BLOCKED_CLASSIFICATIONS.includes(classification)) {
      diagnostics.push({
        surface: 'agy-plugin',
        scope: 'user',
        code: classification,
        severity: 'blocked',
        message: selected.reason || `AGY target at ${selected.root} is blocked (${classification})`,
        affectedPaths: [selected.root],
      });
    } else if (selected.role !== 'canonical') {
      diagnostics.push({
        surface: 'agy-plugin',
        scope: 'user',
        code: 'LEGACY_MIGRATED_LINK',
        severity: 'drift',
        message: `AGY installation is at legacy path ${selected.root} instead of ${paths.canonical}`,
        affectedPaths: [selected.root],
      });
    } else if (targetInspection && targetInspection.state === 'STALE') {
      diagnostics.push({
        surface: 'agy-plugin',
        scope: 'user',
        code: 'SURFACE_STALE',
        severity: 'drift',
        message: `AGY installation at ${selected.root} is stale compared to ${onDemandAgy} (installed ${installedVersion || 'unknown'}, on-demand ${onDemandPackage.version || 'unknown'}, source ${sourceVersion || 'unknown'})`,
        affectedPaths: [selected.root],
      });
    } else if (installedVersion && sourceVersion && installedVersion !== sourceVersion) {
      diagnostics.push({
        surface: 'agy-plugin',
        scope: 'user',
        code: 'VERSION_DRIFT',
        severity: 'drift',
        message: `AGY installed version ${installedVersion} differs from source version ${sourceVersion} (on-demand ${onDemandPackage.version || 'unknown'})`,
        affectedPaths: [selected.root],
      });
    }
  }

  const hasBlocked = diagnostics.some((d) => d.severity === 'blocked');
  const hasDrift = diagnostics.some((d) => d.severity === 'drift');
  const installed = existing.length > 0;
  const state = hasBlocked ? 'BLOCKED' : (hasDrift ? 'DRIFT' : (installed ? 'CURRENT' : 'ABSENT'));

  return {
    surface: 'agy-plugin',
    state,
    classification,
    installed,
    enabled: installed ? true : null,
    source: { version: sourceVersion, commitSha: sourceCommitSha },
    scopes: {
      user: {
        installed,
        installedVersion,
        sourceVersion,
        resolvedPath: existing[0] ? normalizePathSafe(existing[0].root) : null,
        canonicalPath: paths.canonical,
        legacyPaths: paths.legacy,
        onDemandPackage,
      },
    },
    candidates: observations,
    effectivePaths: effectivePaths.filter((item) => item && item.exists),
    caches: [],
    boundaryBlockers: [],
    collisions: [],
    diagnostics,
    remediation: [],
  };
}

function inspectOnDemandAgyPackage(packagePath, sourceVersion) {
  let packageStat;
  try {
    packageStat = fs.statSync(packagePath);
  } catch (error) {
    const state = error && ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'ABSENT' : 'UNAVAILABLE';
    return { path: normalizePathSafe(packagePath), state, version: null };
  }
  if (!packageStat.isDirectory()) return { path: normalizePathSafe(packagePath), state: 'UNAVAILABLE', version: null };

  const manifest = readBoundedJsonFollow(path.join(packagePath, 'plugin.json'));
  const version = manifest.valid
    && manifest.data
    && typeof manifest.data.version === 'string'
    && manifest.data.version.length > 0
    ? manifest.data.version
    : null;
  if (!version) return { path: normalizePathSafe(packagePath), state: 'UNAVAILABLE', version: null };
  return {
    path: normalizePathSafe(packagePath),
    state: typeof sourceVersion === 'string' && sourceVersion
      ? (version === sourceVersion ? 'CURRENT' : 'STALE')
      : 'UNAVAILABLE',
    version,
  };
}

function inventorySkillNames(inventory) {
  const names = new Set();
  for (const skill of (inventory && Array.isArray(inventory.skills) ? inventory.skills : [])) {
    if (!skill || typeof skill !== 'object') continue;
    if (typeof skill.name === 'string') names.add(skill.name);
    if (typeof skill.id === 'string') names.add(skill.id);
  }
  return names;
}

function projectSyncPlanPaths(planReport, keys) {
  const paths = [];
  for (const key of keys) {
    for (const entry of Array.isArray(planReport?.[key]) ? planReport[key] : []) {
      const relative = typeof entry === 'string' ? entry : entry && entry.path;
      if (typeof relative === 'string' && relative.length > 0) paths.push(relative);
    }
  }
  return [...new Set(paths)].sort();
}

function knownProjectProfile(profileId, profiles) {
  if (typeof profileId !== 'string') return false;
  return [profiles?.profiles, profiles?.legacy_profiles].some((group) => (
    group && typeof group === 'object' && Object.hasOwn(group, profileId)
  ));
}

function safeReceiptText(text, { limit = 100, quoted = true } = {}) {
  const json = JSON.stringify(text.slice(0, limit)).replace(/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (character) => (
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  ));
  const escaped = quoted ? json : json.slice(1, -1);
  return text.length > limit ? `${escaped} (truncated)` : escaped;
}

function safeReceiptProfileLabel(profileId) {
  if (typeof profileId !== 'string') return `<invalid ${typeof profileId}>`;
  return safeReceiptText(profileId);
}

// Plan reasons explain a stale state that the entry counts cannot; anything but a string array is ignored.
function staleReasons(reasons, installedVersion, sourceVersion) {
  if (!Array.isArray(reasons) || reasons.length === 0) return [];
  if (!reasons.every((reason) => typeof reason === 'string')) return [];
  const limit = 10;
  const versions = installedVersion && sourceVersion && installedVersion !== sourceVersion
    ? [`installed version ${safeReceiptText(installedVersion)} differs from source version ${safeReceiptText(sourceVersion)}`]
    : [];
  const omitted = reasons.length > limit ? [`${reasons.length - limit} more reason(s) omitted`] : [];
  const shown = reasons.slice(0, limit).map((reason) => safeReceiptText(reason, { limit: 200, quoted: false }));
  return [...versions, ...shown, ...omitted];
}

function inspectStatus({
  request,
  root,
  inventory,
  profiles,
  sourceVersion,
  plan = null,
  env = process.env,
  spawn = spawnSync,
  previewProjectSync = undefined,
} = {}) {
  const projectRoot = path.resolve(request.projectRoot || process.cwd());
  const home = path.resolve(env.HOME || os.homedir());
  const codexHome = path.resolve(env.CODEX_HOME || path.join(home, '.codex'));
  const offline = Boolean(request.offline);
  const strict = Boolean(request.strict);
  const requestedSurface = request.all ? null : request.surface;
  const requestedScope = request.scope || null;
  const sourceCommitSha = readGitHeadSha(root);

  const selectedSurfaces = request.all ? [...ALL_SURFACES] : [requestedSurface];
  const needClaudeDiscovery = selectedSurfaces.includes('claude');
  const needCodexDiscovery = selectedSurfaces.includes('codex-sync') || selectedSurfaces.includes('codex-native');
  const discoveryHosts = [
    ...(needClaudeDiscovery ? ['claude'] : []),
    ...(needCodexDiscovery ? ['codex'] : []),
  ];

  // Reuse the same observation for surface diagnostics and the top-level report.
  const probes = {};
  if (!offline && needCodexDiscovery) {
    probes.codex = runProbe('codex', ['debug', 'prompt-input'], {
      cwd: projectRoot,
      env: { ...env, HOME: home, CODEX_HOME: codexHome },
      spawn,
    });
  }
  if (!offline && needClaudeDiscovery) {
    probes.claude = probeClaudePluginState({ projectRoot, env: { ...env, HOME: home }, spawn, includeProbe: true });
  }

  const discoveryReport = discoveryHosts.length > 0
    ? createDuplicateDiscoveryReport({
      projectRoot,
      home,
      codexHome,
      hosts: discoveryHosts,
      offline,
      inventoryNames: inventorySkillNames(inventory),
      probes,
      sourceRoot: root,
    })
    : null;

  const surfaces = {};
  // Keep the original remediation text in the legacy consumer verify report.
  const legacyVerify = request.action === 'verify' && !request.upgradePlan;
  for (const surface of selectedSurfaces) {
    if (surface === 'codex-sync' || surface === 'cursor') {
      const hostKind = surface === 'codex-sync' ? 'codex' : 'cursor';
      surfaces[surface] = inspectProjectHostSyncSurface({
        surface,
        hostKind,
        hostDir: `.${hostKind}`,
        projectRoot,
        home,
        codexHome,
        root,
        profiles,
        sourceVersion,
        sourceCommitSha,
        env,
        discoveryReport,
        legacyVerify,
        previewProjectSync,
      });
      continue;
    }
    if (surface === 'claude') {
      surfaces.claude = inspectClaudeSurface({
        projectRoot,
        root,
        home,
        sourceVersion,
        sourceCommitSha,
        requestedScope,
        offline,
        env,
        spawn,
        discoveryReport,
        preJsonProbe: probes.claude,
      });
    } else if (surface === 'codex-native') {
      surfaces['codex-native'] = inspectCodexNativeSurface({
        projectRoot,
        home,
        codexHome,
        root,
        sourceVersion,
        sourceCommitSha,
        offline,
        env,
        spawn,
      });
    } else if (surface === 'agent-plugin') {
      surfaces['agent-plugin'] = inspectAgentPluginSurface({
        home,
        root,
        sourceVersion,
        sourceCommitSha,
      });
    } else if (surface === 'agy-plugin') {
      surfaces['agy-plugin'] = inspectAgySurface({
        home,
        root,
        sourceVersion,
        sourceCommitSha,
      });
    } else {
      continue;
    }
    // Every drift or blocked diagnostic leaves its surface with a next step (#1620).
    surfaces[surface] = completeSurfaceRemediation(surfaces[surface], { projectRoot, root });
  }

  const diagnostics = [];
  const remediationEntries = [];
  for (const surfaceReport of Object.values(surfaces)) {
    diagnostics.push(...(surfaceReport.diagnostics || []));
    remediationEntries.push(...(surfaceReport.remediation || []));
  }
  const remediation = planBoundary.uniqueRemediation(remediationEntries);

  const assetReceipt = surfaces.claude
    ? surfaces.claude.assetReceipt
    : inspectAssetReceipt(projectRoot, sourceVersion);
  const versionPins = surfaces.claude
    ? surfaces.claude.versionPins
    : checkVersionPins(projectRoot, []);

  // When running status --all without claude selected? (claude IS selected in --all, so covered above)
  const blockedDiagnostics = diagnostics.filter((d) => d.severity === 'blocked');
  const driftDiagnostics = diagnostics.filter((d) => d.severity === 'drift');
  const duplicateDiagnostics = diagnostics.filter((d) => d.code === 'DUPLICATE_DISCOVERY');

  const surfaceReports = Object.values(surfaces);
  const counts = {
    surfaces: selectedSurfaces.length,
    installed: surfaceReports.filter((s) => s.installed).length,
    current: surfaceReports.filter((s) => s.state === 'CURRENT').length,
    stale: surfaceReports.filter((s) => s.state === 'STALE' || s.state === 'DRIFT').length,
    absent: surfaceReports.filter((s) => s.state === 'ABSENT').length,
    unavailable: surfaceReports.filter((s) => s.state === 'UNAVAILABLE').length,
    blocked: surfaceReports.filter((s) => s.state === 'BLOCKED').length,
    drift: driftDiagnostics.length,
    duplicates: duplicateDiagnostics.length,
  };

  const summaryVerdict = blockedDiagnostics.length > 0
    ? 'BLOCKED'
    : (driftDiagnostics.length > 0 ? 'DRIFT' : (counts.installed > 0 ? 'CURRENT' : 'ABSENT'));
  const lifecycleVerdict = blockedDiagnostics.length > 0 ? 'BLOCKED' : 'INSTALL_PASS';

  let exitCode = 0;
  if (strict) {
    if (blockedDiagnostics.length > 0) exitCode = 2;
    else if (driftDiagnostics.length > 0) exitCode = 1;
  }

  return Object.freeze({
    schema: STATUS_SCHEMA,
    mode: request.all ? 'all' : 'single',
    strict,
    offline,
    projectRoot,
    requestedSurface,
    requestedScope,
    source: {
      version: sourceVersion,
      commitSha: sourceCommitSha,
      root,
    },
    request,
    plan,
    lifecycle: Object.freeze({ verdict: lifecycleVerdict }),
    summary: Object.freeze({
      verdict: summaryVerdict,
      counts,
      blockedReasons: [...new Set(blockedDiagnostics.map((d) => d.code))],
      driftReasons: [...new Set(driftDiagnostics.map((d) => d.code))],
    }),
    surfaces,
    ...(requestedSurface ? { surfaceReport: surfaces[requestedSurface] } : {}),
    assetReceipt,
    versionPins,
    discovery: discoveryReport,
    diagnostics,
    remediation,
    mutation: Object.freeze({ performed: false }),
    exitCode,
  });
}

function formatStatusReport(report) {
  const lines = [];
  const label = report.mode === 'all' ? 'all' : report.requestedSurface;
  const sha = report.source.commitSha ? report.source.commitSha.slice(0, 12) : 'unknown';
  lines.push(`dhpk-install status (${label}) verdict=${report.summary.verdict} source=${report.source.version} (${sha}) project=${report.projectRoot}${report.offline ? ' [offline]' : ''}${report.strict ? ' [strict]' : ''}`);
  for (const [name, surface] of Object.entries(report.surfaces)) {
    lines.push(`- ${name}: state=${surface.state} installed=${surface.installed} enabled=${surface.enabled === null ? 'n/a' : surface.enabled}`);
    for (const [scopeName, scope] of Object.entries(surface.scopes || {})) {
      const parts = [`    scope=${scopeName}`, `installed=${scope.installed}`];
      if (scope.installedVersion) parts.push(`version=${scope.installedVersion}`);
      if (scope.versionSource) parts.push(`version-manifest=${scope.versionSource.manifestPath}`);
      if (scope.versionSource?.fallback) parts.push('(fallback: Cursor-local manifest supplied no version)');
      if (scope.sourceSha) parts.push(`sha=${scope.sourceSha.slice(0, 12)}`);
      if (scope.enabled !== undefined && scope.enabled !== null) parts.push(`enabled=${scope.enabled}`);
      if (scope.resolvedPath) parts.push(`path=${scope.resolvedPath}`);
      lines.push(parts.join(' '));
    }
    if (name === 'codex-native' && surface.cli) {
      lines.push(`    cli-probe: status=${surface.cli.status} cwd=${surface.cli.cwd || 'n/a'}`);
    }
    if (surface.cli && Array.isArray(surface.cli.disagreements) && surface.cli.disagreements.length > 0) {
      for (const item of surface.cli.disagreements) {
        lines.push(`    [${item.code}] ${item.message}`);
        if (item.evidence && item.evidence.text) {
          lines.push('    --- raw text evidence ---');
          lines.push(item.evidence.text.raw);
        }
        if (item.evidence && item.evidence.json) {
          lines.push('    --- raw json evidence ---');
          lines.push(JSON.stringify(item.evidence.json.raw, null, 2));
        }
      }
    }
    for (const diag of surface.diagnostics || []) {
      if (diag.code === 'VERSION_DRIFT' || diag.code === 'SOURCE_MISMATCH') {
        if (!surface.cli || !surface.cli.disagreements || !surface.cli.disagreements.includes(diag)) {
          lines.push(`    [${diag.code}] ${diag.message}`);
        }
      } else {
        lines.push(`    [${diag.code}] (${diag.severity}) ${diag.message}`);
      }
    }
  }
  if (report.assetReceipt && report.assetReceipt.present) {
    lines.push(`- asset-receipt: state=${report.assetReceipt.state} valid=${report.assetReceipt.valid} version=${report.assetReceipt.sourceVersion || 'n/a'} entries=${report.assetReceipt.entryCount}`);
  }
  if (report.versionPins && report.versionPins.present) {
    lines.push(`- version-pins: state=${report.versionPins.state} path=${report.versionPins.path}`);
  }
  return `${lines.join('\n')}\n`;
}

const RESET_CACHE_PACKAGES = Object.freeze({
  claude: Object.freeze(['dhpk', 'dhpk-stacks']),
  cursor: Object.freeze(['dhpk']),
});
const DHPK_CACHE_NAMES = Object.freeze(['dhpk', 'dhpk-stacks', 'dhpk-agent', 'dhpk-cursor']);

function hostCacheRoot(home, surface) {
  if (surface === 'claude') return path.join(home, '.claude', 'plugins', 'cache');
  if (surface === 'cursor') return path.join(home, '.cursor', 'plugins', 'cache');
  return null;
}

function readCacheManifest(dir) {
  for (const relative of [path.join('.claude-plugin', 'plugin.json'), path.join('.cursor-plugin', 'plugin.json'), 'plugin.json']) {
    const manifestPath = path.join(dir, relative);
    const stat = lstatOrNull(manifestPath);
    if (!stat) continue;
    if (stat.isSymbolicLink()) return { present: true, valid: false, data: null, untrusted: true, path: manifestPath };
    const parsed = readBoundedJsonFollow(manifestPath);
    return { ...parsed, untrusted: false, path: manifestPath };
  }
  return { present: false, valid: false, data: null, untrusted: false, path: null };
}

function classifyResetCacheEntry({ resolvedRoot, entryPath, targetVersion }) {
  const listed = { path: entryPath, version: null, name: null };
  let stat;
  try {
    stat = fs.lstatSync(entryPath);
  } catch (_) {
    return { ...listed, action: 'absent', reason: 'ABSENT' };
  }
  if (stat.isSymbolicLink()) {
    return { ...listed, action: 'refuse', reason: 'UNTRUSTED_SYMLINK' };
  }
  if (!stat.isDirectory()) {
    return { ...listed, action: 'invalid', reason: 'NOT_A_DIRECTORY' };
  }
  if (!resolvedRoot) {
    return { ...listed, action: 'refuse', reason: 'UNTRUSTED_PATH' };
  }
  let resolvedEntry;
  try {
    resolvedEntry = fs.realpathSync(entryPath);
  } catch (_) {
    return { ...listed, action: 'refuse', reason: 'UNTRUSTED_PATH' };
  }
  if (!isInside(resolvedRoot, resolvedEntry)) {
    return { ...listed, action: 'refuse', reason: 'OUTSIDE_CACHE_ROOT' };
  }
  const manifest = readCacheManifest(entryPath);
  if (manifest.untrusted) {
    return { ...listed, action: 'refuse', reason: 'UNTRUSTED_MANIFEST' };
  }
  const name = manifest.valid && manifest.data && typeof manifest.data.name === 'string' ? manifest.data.name : null;
  const version = manifest.valid && manifest.data && typeof manifest.data.version === 'string' && manifest.data.version
    ? manifest.data.version
    : path.basename(entryPath);
  listed.name = name;
  listed.version = version;
  if (!name || !DHPK_CACHE_NAMES.includes(name)) {
    return { ...listed, action: 'invalid', reason: 'MANIFEST_NOT_DHPK' };
  }
  if (version === targetVersion) {
    return { ...listed, action: 'keep', reason: 'TARGET_VERSION' };
  }
  return { ...listed, action: 'remove', reason: 'STALE_DHPK_CACHE' };
}

// Keeps a removable Claude cache version that an installation still uses. `loaded` has the plugins
// that the Host reports. In a preview `isReplaced` tells the records that the planned update replaces.
function claudeCacheUseGuard(home, { loaded, isReplaced }) {
  const registry = readBoundedJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), MAX_READ_BYTES);
  const inUse = claudeRegistryCacheVersions(registry.data, { loaded, isReplaced });
  const unreadable = registry.present && !isObject(registry.data?.plugins);
  return (pkg, entry) => {
    if (entry.action !== 'remove') return entry;
    if (unreadable) return { ...entry, action: 'refuse', reason: 'INVALID_CLAUDE_REGISTRY' };
    if (inUse[pkg].has(entry.version) || inUse[pkg].has(path.basename(entry.path))) {
      return { ...entry, action: 'keep', reason: 'IN_USE_BY_OTHER_INSTALL' };
    }
    return entry;
  };
}

function listSurfaceResetCaches({ home, surface, targetVersion, loaded = [], isReplaced = null }) {
  const cacheRoot = hostCacheRoot(home, surface);
  const packages = RESET_CACHE_PACKAGES[surface];
  const hostOwned = surface === 'cursor';
  if (!packages) {
    return { cacheRoot: null, entries: [], hostOwned: false };
  }
  const rootStat = lstatOrNull(cacheRoot);
  if (!rootStat) return { cacheRoot, entries: [], hostOwned };
  if (rootStat.isSymbolicLink()) {
    return {
      cacheRoot,
      entries: [{ path: cacheRoot, action: 'refuse', reason: 'UNTRUSTED_SYMLINK', version: null, name: null }],
      hostOwned,
    };
  }
  let resolvedRoot = null;
  try {
    resolvedRoot = fs.realpathSync(cacheRoot);
  } catch (_) {
    resolvedRoot = null;
  }
  const entries = [];
  const guard = surface === 'claude' ? claudeCacheUseGuard(home, { loaded, isReplaced }) : (_pkg, entry) => entry;
  for (const pkg of packages) {
    const pkgRoot = path.join(cacheRoot, 'dhpk', pkg);
    const pkgStat = lstatOrNull(pkgRoot);
    if (!pkgStat) continue;
    if (pkgStat.isSymbolicLink()) {
      entries.push({ path: pkgRoot, action: 'refuse', reason: 'UNTRUSTED_SYMLINK', version: null, name: null });
      continue;
    }
    let names;
    try {
      names = fs.readdirSync(pkgRoot).sort();
    } catch (_) {
      continue;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      entries.push(guard(pkg, classifyResetCacheEntry({
        resolvedRoot,
        entryPath: path.join(pkgRoot, name),
        targetVersion,
      })));
    }
  }
  return { cacheRoot, entries, hostOwned };
}

module.exports = {
  STATUS_SCHEMA,
  ALL_SURFACES,
  parseClaudeTextPluginList,
  inspectStatus,
  formatStatusReport,
  listSurfaceResetCaches,
  staleReasons,
  compareStableVersions,
};
