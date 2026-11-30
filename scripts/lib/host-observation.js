'use strict';

// Host I/O for ADR-0039: the one place that decides whether the official Claude
// plugin dhpk@dhpk is effectively enabled for a consumer project and which Skill
// Identities its verified package catalog provides. Everything here is read-only;
// the project publisher consumes the resulting provision object and never spawns
// a process itself.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { terminateProcessGroup } = require('./bounded-child-process');
const { isInside } = require('./bounded-filesystem');
const { isObject, isNonEmptyString, failure, readVerifiedClaudePluginCatalog, extractReceiptSkillNames, resolveApplicableClaudePluginRecords, recordAppliesToProject } = require('./host-registry-state');
const { hostCliProbeEvidence, refusedHostCliProbe, runHostCliProbe } = require('./host-cli-probe');
const { redactSensitiveText } = require('./redaction');

const CLAUDE_PLUGIN_ID = 'dhpk@dhpk';
const CLAUDE_PLUGIN_PROVISION_SCHEMA = 'dhpk.claude-plugin-provision.v1';
const CLAUDE_PLUGIN_CATALOG_SCHEMA = 'dhpk.claude-marketplace-catalog.v1';
const CLAUDE_PLUGIN_STATUSES = Object.freeze([
  'ENABLED', 'DISABLED', 'NOT_APPLICABLE', 'ABSENT', 'INACTIVE', 'CLI_NOT_INSTALLED', 'UNKNOWN',
]);
const PROBE_SOURCE = 'claude-plugin-list';
const QUERY_TIMEOUT_MS = 30000;
const QUERY_OUTPUT_LIMIT_BYTES = 1024 * 1024;
const APPLICABLE_SCOPES = Object.freeze(['user', 'managed', 'project', 'local']);
const PROJECT_SCOPES = Object.freeze(['project', 'local']);

function unknown(reason) {
  return { status: 'UNKNOWN', records: [], reason };
}

function recordApplies(record, projectRoot) {
  if (record.scope === 'user' || record.scope === 'managed') return true;
  return recordAppliesToProject(record, projectRoot);
}

// Pure classification of `claude plugin list --json`. `enabled` is the value the
// Host computed for the current working directory, so settings files are never read.
function classifyClaudePluginRecords(payload, { projectRoot } = {}) {
  if (!Array.isArray(payload)) return unknown('PLUGIN_LIST_MALFORMED');
  const matches = payload.filter((entry) => isObject(entry) && entry.id === CLAUDE_PLUGIN_ID);
  if (matches.length === 0) return { status: 'ABSENT', records: [] };
  for (const entry of matches) {
    if (typeof entry.enabled !== 'boolean') return unknown('PLUGIN_RECORD_MALFORMED');
    if (!APPLICABLE_SCOPES.includes(entry.scope)) return unknown('PLUGIN_SCOPE_UNKNOWN');
    if (PROJECT_SCOPES.includes(entry.scope) && !isNonEmptyString(entry.projectPath)) {
      return unknown('PLUGIN_RECORD_MALFORMED');
    }
  }
  const applicable = matches.filter((entry) => recordApplies(entry, projectRoot));
  if (applicable.length === 0) return { status: 'NOT_APPLICABLE', records: [] };
  const enabled = applicable.filter((entry) => entry.enabled);
  if (enabled.length === 0) return { status: 'DISABLED', records: [] };
  if (enabled.length !== applicable.length) return unknown('PLUGIN_ENABLED_CONFLICT');
  if (enabled.some((entry) => Array.isArray(entry.errors) ? entry.errors.length > 0 : entry.errors !== undefined && entry.errors !== null)) {
    return unknown('PLUGIN_LOAD_ERRORS');
  }
  return { status: 'ENABLED', records: enabled.map((entry) => ({ ...entry })) };
}

function resolveProbeTimeoutMs(env = {}) {
  const fromMs = Number(env.DHPK_CLAUDE_PROBE_TIMEOUT_MS);
  if (Number.isSafeInteger(fromMs) && fromMs > 0) return fromMs;
  return QUERY_TIMEOUT_MS;
}

function provisionOf(status, extra = {}) {
  return {
    schema: CLAUDE_PLUGIN_PROVISION_SCHEMA,
    status,
    source: PROBE_SOURCE,
    pluginId: CLAUDE_PLUGIN_ID,
    ...extra,
  };
}

function unknownProvision(reason, extra = {}) {
  return provisionOf('UNKNOWN', { reason, ...extra });
}

function windowsExecutableNames(binaryName, env) {
  const extensions = String(env.PATHEXT || '.COM;.EXE').split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => extension === '.exe' || extension === '.com');
  return extensions.map((extension) => `${binaryName}${extension}`);
}

function isExecutableFile(candidate, platform) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

// Resolves `claude` from PATH alone: empty and relative entries are skipped, the
// result is a physical executable file, and nothing inside the project root
// qualifies, so a planted binary there can never run with the project as cwd.
// A CLI that exists only inside the project root is reported as `insideProject`,
// which is not the same as not installed. On Windows only PATHEXT names that spawn without a shell (.exe, .com) count.
function resolveSafeHostExecutable(binaryName, { env = process.env, projectRoot = process.cwd(), platform = process.platform } = {}) {
  if (binaryName !== 'claude' && binaryName !== 'codex') return { executable: null, insideProject: false };
  let physicalProject;
  try {
    physicalProject = fs.realpathSync(projectRoot);
  } catch (_) {
    return { executable: null, insideProject: false };
  }
  let insideProject = false;
  const names = platform === 'win32' ? windowsExecutableNames(binaryName, env) : [binaryName];
  for (const directory of String(env.PATH || env.Path || '').split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) {
      // Never used, but a CLI the spawn would find relative to the project root
      // is still the "inside the project" case, not "not installed".
      for (const name of names) {
        if (isExecutableFile(path.resolve(physicalProject, directory || '.', name), platform)) insideProject = true;
      }
      continue;
    }
    for (const name of names) {
      let physical;
      try {
        physical = fs.realpathSync(path.join(directory, name));
      } catch (_) {
        continue;
      }
      if (!isExecutableFile(physical, platform)) continue;
      if (isInside(physicalProject, physical)) {
        insideProject = true;
        continue;
      }
      return { executable: physical, insideProject: false };
    }
  }
  return { executable: null, insideProject };
}

function resolveClaudeExecutable(options) {
  return resolveSafeHostExecutable('claude', options);
}

function runSafeProbe(command, args, options = {}) {
  const { cwd, env } = options;
  const binaryName = path.basename(command).replace(/\.(?:exe|com)$/i, '');
  const { executable, insideProject } = resolveSafeHostExecutable(binaryName, { env, projectRoot: cwd });
  if (executable) return runHostCliProbe(executable, args, options);
  const error = Object.assign(new Error('Host executable unavailable'), { code: insideProject ? 'EACCES' : 'ENOENT' });
  return { ...refusedHostCliProbe(error, null), command: binaryName };
}

function runPluginList({ cwd, env, spawn, timeoutMs, terminate }) {
  // The child runs detached; reap its whole group on every path, not only on error.
  const result = runSafeProbe('claude', ['plugin', 'list', '--json'], {
    cwd,
    env,
    timeoutMs,
    maxBuffer: QUERY_OUTPUT_LIMIT_BYTES,
    reapGroup: 'always',
    spawn,
    terminate,
  });
  if (result.error && result.error.code === 'ENOENT') return { notInstalled: true };
  if (result.command === 'claude' && result.error?.code === 'EACCES') {
    return { failed: true, reason: 'CLAUDE_CLI_INSIDE_PROJECT' };
  }
  const failed = { failed: true, probe: hostCliProbeEvidence(result, redactSensitiveText) };
  if (result.reapFailed || result.error || result.exitCode !== 0) return failed;
  try {
    return { payload: JSON.parse(result.stdout) };
  } catch (_) {
    return failed;
  }
}

// Every verified root of every enabled record must agree on the plugin version
// and the provided identities. The digest may differ between roots (a cache
// snapshot and a directory source differ in generated bytes); the catalog the
// Host reads (`readFromFolder` when present, else `installPath`) supplies it.
function readEnabledCatalogs(records) {
  const hostRead = [];
  const all = [];
  for (const record of records) {
    if (!isNonEmptyString(record.installPath) || !path.isAbsolute(record.installPath)
      || !isNonEmptyString(record.version)) {
      return failure('PLUGIN_RECORD_MALFORMED');
    }
    const roots = [{ root: record.installPath, version: record.version }];
    if (record.readFromFolder !== undefined && record.readFromFolder !== null) {
      if (!isNonEmptyString(record.readFromFolder) || !path.isAbsolute(record.readFromFolder)
        || !isNonEmptyString(record.folderVersion)) {
        return failure('PLUGIN_RECORD_MALFORMED');
      }
      roots.push({ root: record.readFromFolder, version: record.folderVersion });
    }
    const catalogs = [];
    for (const entry of roots) {
      const catalog = readVerifiedClaudePluginCatalog(entry.root, { expectedVersion: entry.version });
      if (!catalog.ok) return catalog;
      catalogs.push(catalog);
    }
    all.push(...catalogs);
    hostRead.push(catalogs[catalogs.length - 1]);
  }
  const signature = (catalog) => JSON.stringify([catalog.pluginVersion, catalog.providedIdentities]);
  if (all.some((catalog) => signature(catalog) !== signature(all[0]))) return failure('PLUGIN_ROOTS_DISAGREE');
  return hostRead[0];
}

function enabledProvision(records) {
  const catalog = readEnabledCatalogs(records);
  if (!catalog.ok) return unknownProvision(catalog.reason);
  return provisionOf('ENABLED', {
    pluginVersion: catalog.pluginVersion,
    catalogDigest: catalog.catalogDigest,
    providedIdentities: catalog.providedIdentities,
  });
}

function probeClaudePluginProvision({
  projectRoot,
  env = process.env,
  spawn = spawnSync,
  terminate = terminateProcessGroup,
  timeoutMs = resolveProbeTimeoutMs(env),
} = {}) {
  let cwd;
  try {
    cwd = fs.realpathSync(projectRoot);
    if (!fs.statSync(cwd).isDirectory()) return unknownProvision('PROJECT_ROOT_MISSING');
  } catch (_) {
    return unknownProvision('PROJECT_ROOT_MISSING');
  }
  const listed = runPluginList({ cwd, env, spawn, timeoutMs, terminate });
  if (listed.notInstalled) return provisionOf('CLI_NOT_INSTALLED');
  if (listed.failed) return unknownProvision(listed.reason || 'CLAUDE_CLI_FAILED', listed.probe ? { probe: listed.probe } : {});
  const classified = classifyClaudePluginRecords(listed.payload, { projectRoot: cwd });
  if (classified.status === 'UNKNOWN') return unknownProvision(classified.reason);
  if (classified.status !== 'ENABLED') return provisionOf(classified.status);
  return enabledProvision(classified.records);
}

// INACTIVE is override-only: the live probe never reports it.
function normalizeClaudePluginStateOverride(value) {
  if (value === 'auto' || value === 'inactive') return value;
  throw new Error(`invalid --claude-plugin-state '${value}' (expected auto|inactive)`);
}

function resolveClaudePluginProvision({ projectRoot, override = 'auto', env = process.env, spawn = spawnSync } = {}) {
  if (normalizeClaudePluginStateOverride(override) === 'inactive') {
    return { schema: CLAUDE_PLUGIN_PROVISION_SCHEMA, status: 'INACTIVE', source: 'override', pluginId: CLAUDE_PLUGIN_ID };
  }
  return probeClaudePluginProvision({ projectRoot, env, spawn });
}

function probeClaudePluginState({ projectRoot, env, timeoutMs, spawn, format = 'json', includeProbe = false } = {}) {
  if (!includeProbe) return probeClaudePluginProvision({ projectRoot, env, timeoutMs, spawn });
  const args = format === 'text' ? ['plugin', 'list'] : ['plugin', 'list', '--json'];
  return runProbe('claude', args, { cwd: projectRoot, env, timeoutMs, spawn });
}

const CODEX_NATIVE_PLUGIN_ID = 'dhpk@dhpk';

function unavailable(probe = null) {
  const result = { status: 'UNAVAILABLE', source: 'codex-plugin-list' };
  if (probe) result.probe = hostCliProbeEvidence(probe, redactSensitiveText);
  return result;
}

function resolveCodexProbeTimeoutMs(env = {}) {
  const fromMs = Number(env.DHPK_CODEX_PROBE_TIMEOUT_MS);
  if (Number.isSafeInteger(fromMs) && fromMs > 0) return fromMs;
  const fromSeconds = Number(env.DHPK_CODEX_PROBE_TIMEOUT_SECONDS);
  if (Number.isSafeInteger(fromSeconds) && fromSeconds > 0) return fromSeconds * 1000;
  return QUERY_TIMEOUT_MS;
}

function parseCodexInstalledPlugins(stdout) {
  const payload = JSON.parse(String(stdout || ''));
  if (!isObject(payload) || !Array.isArray(payload.installed)) throw new Error('expected object with installed array');
  return payload.installed;
}

function probeCodexPluginState({
  projectRoot = process.cwd(), env = process.env, spawn = spawnSync,
  timeoutMs = resolveCodexProbeTimeoutMs(env), includeProbe = false,
} = {}) {
  if (includeProbe) return runProbe('codex', ['plugin', 'list', '--json'], { cwd: projectRoot, env, spawn, timeoutMs });
  const result = runSafeProbe('codex', ['plugin', 'list', '--json'], {
    cwd: projectRoot,
    env,
    timeoutMs,
    maxBuffer: QUERY_OUTPUT_LIMIT_BYTES,
    spawn,
  });
  if (result.error && result.error.code === 'ENOENT') return { status: 'NOT_INSTALLED', source: 'codex-plugin-list' };
  if (result.error || result.exitCode !== 0) return unavailable(result);
  let installed;
  try {
    installed = parseCodexInstalledPlugins(result.stdout);
  } catch (_) {
    return unavailable(_ instanceof SyntaxError ? result : null);
  }

  let disabledMatch = null;
  let malformedMatch = false;
  for (const entry of installed) {
    if (!entry || typeof entry !== 'object' || entry.pluginId !== CODEX_NATIVE_PLUGIN_ID) continue;
    if (typeof entry.enabled !== 'boolean') {
      malformedMatch = true;
      continue;
    }
    if (entry.enabled) {
      const enabled = { status: 'ENABLED', pluginId: CODEX_NATIVE_PLUGIN_ID, source: 'codex-plugin-list' };
      if (typeof entry.version === 'string' && entry.version) enabled.version = entry.version;
      return enabled;
    }
    disabledMatch = entry;
  }
  // A malformed entry outranks a disabled match found elsewhere in the same
  // payload (e.g. a duplicate pluginId with a non-boolean `enabled`): this is
  // the conservative direction, since UNAVAILABLE only ever downgrades to a
  // non-blocking WARN, never a silent PASS.
  if (malformedMatch) return unavailable();
  if (!disabledMatch) return { status: 'AVAILABLE', source: 'codex-plugin-list' };
  const disabled = { status: 'DISABLED', pluginId: CODEX_NATIVE_PLUGIN_ID, source: 'codex-plugin-list' };
  if (typeof disabledMatch.version === 'string' && disabledMatch.version) disabled.version = disabledMatch.version;
  return disabled;
}

// INACTIVE is override-only: it never comes from probeCodexNativeActivation
// (the live probe), only from `--native-activation inactive` in the CLI.
function normalizeActivationOverride(value) {
  if (value === 'auto' || value === 'enabled' || value === 'inactive') return value;
  throw new Error(`invalid --native-activation '${value}' (expected auto|enabled|inactive)`);
}

const SCHEMA = 'dhpk.duplicate-discovery.v1';
const RECEIPT_LIMIT_BYTES = 1024 * 1024;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROBE_ARGS = Object.freeze({
  codex: Object.freeze(['debug', 'prompt-input']),
  claude: Object.freeze(['plugin', 'list', '--json']),
});

function familyOf(id) {
  if (id === 'dhpk@dhpk') return 'full';
  if (id === 'dhpk-lite' || (typeof id === 'string' && id.startsWith('dhpk-lite@'))) return 'lite';
  return null;
}

function readJsonCapped(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (_) {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > RECEIPT_LIMIT_BYTES) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

// Settings files may be symlinks to a shared file, which Claude Code reads through the
// link; receipts and registry files keep the strict reader above.
function readJsonCappedFollowingLinks(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (_) {
    return null;
  }
  if (!stat.isFile() || stat.size > RECEIPT_LIMIT_BYTES) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function receiptNames(file) {
  return extractReceiptSkillNames(readJsonCapped(file));
}

function unionNames(files) {
  const names = new Set();
  for (const file of files) {
    for (const name of receiptNames(file)) names.add(name);
  }
  return names;
}

function ownershipClass(name, { plugin, receiptNames: owned, inventoryNames }) {
  if (plugin) return 'plugin';
  if (owned.has(name)) return 'receipt-owned';
  if (!inventoryNames.has(name)) return 'third-party';
  return 'unmanaged';
}

function skillEntries(rootDir, { scope, discoverySource, plugin, pluginId, owned, inventoryNames }) {
  let names;
  try {
    names = fs.readdirSync(rootDir);
  } catch (_) {
    return [];
  }
  const entries = [];
  for (const name of names) {
    if (!SKILL_NAME.test(name)) continue;
    const skillDir = path.join(rootDir, name);
    let dirStat;
    try {
      dirStat = fs.lstatSync(skillDir);
    } catch (_) {
      continue;
    }
    if (!dirStat.isDirectory() && !dirStat.isSymbolicLink()) continue;
    let fileStat;
    try {
      fileStat = fs.lstatSync(path.join(skillDir, 'SKILL.md'));
    } catch (_) {
      continue;
    }
    if (!fileStat.isFile() && !fileStat.isSymbolicLink()) continue;
    entries.push({
      skillIdentity: name,
      path: skillDir,
      scope,
      discoverySource,
      ownershipClass: ownershipClass(name, { plugin, receiptNames: owned, inventoryNames }),
      pluginId: pluginId || null,
    });
  }
  return entries;
}

function enabledMap(file) {
  const document = readJsonCappedFollowingLinks(file);
  if (!document || !document.enabledPlugins || typeof document.enabledPlugins !== 'object' || Array.isArray(document.enabledPlugins)) {
    return null;
  }
  return document.enabledPlugins;
}

function claudePluginRoots(home, projectRoot) {
  const document = readJsonCapped(path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
  if (!document || !document.plugins || typeof document.plugins !== 'object' || Array.isArray(document.plugins)) return [];
  const maps = [
    enabledMap(path.join(home, '.claude', 'settings.json')),
    enabledMap(path.join(projectRoot, '.claude', 'settings.json')),
    enabledMap(path.join(projectRoot, '.claude', 'settings.local.json')),
  ];
  return resolveApplicableClaudePluginRecords(document, {
    projectRoot,
    pluginIds: (id) => Boolean(familyOf(id)),
    settingsChain: maps,
  }).filter(({ enabled, installPath }) => enabled !== false && installPath && path.isAbsolute(installPath))
    .map(({ id, installPath, scope }) => ({
      pluginId: id,
      installPath: path.resolve(installPath),
      scope: scope === 'project' || scope === 'local' ? 'project' : 'user',
    }));
}

function codexPluginRoots(codexHome) {
  const document = readJsonCapped(path.join(codexHome, 'plugins', 'installed_plugins.json'));
  if (!document || !Array.isArray(document.installed)) return [];
  const roots = [];
  for (const record of document.installed) {
    if (!record || record.pluginId !== 'dhpk@dhpk' || record.enabled === false) continue;
    if (typeof record.installPath !== 'string' || !path.isAbsolute(record.installPath)) continue;
    const scope = record.scope === 'project' || record.scope === 'local' ? 'project' : 'user';
    roots.push({ pluginId: record.pluginId, installPath: path.resolve(record.installPath), scope });
  }
  return roots;
}

function addEntries(entries, seen, batch) {
  for (const entry of batch) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    entries.push(entry);
  }
}

function scanRoots(entries, seen, roots, options) {
  for (const root of roots) addEntries(entries, seen, skillEntries(root.dir, { ...options, ...root }));
}

function scanHost({ host, projectRoot, home, codexHome, inventoryNames }) {
  const entries = [];
  const seen = new Set();
  const projectAgents = unionNames([
    path.join(projectRoot, '.agents', '.dhpk-installed.json'),
    path.join(projectRoot, '.agents', 'skills', '.dhpk-projection.json'),
  ]);
  const userAgents = unionNames([
    path.join(home, '.agents', '.dhpk-installed.json'),
    path.join(home, '.agents', 'skills', '.dhpk-projection.json'),
  ]);
  if (host === 'codex') {
    scanRoots(entries, seen, [
      { dir: path.join(projectRoot, '.agents', 'skills'), scope: 'project', discoverySource: 'shared-projection', owned: projectAgents },
      { dir: path.join(projectRoot, '.codex', 'skills'), scope: 'project', discoverySource: 'codex-project-skills', owned: receiptNames(path.join(projectRoot, '.codex', '.dhpk-installed.json')) },
      { dir: path.join(codexHome, 'skills'), scope: 'user', discoverySource: 'codex-user-skills', owned: receiptNames(path.join(codexHome, '.dhpk-installed.json')) },
      { dir: path.join(home, '.agents', 'skills'), scope: 'user', discoverySource: 'user-agents-skills', owned: userAgents },
    ], { plugin: false, pluginId: null, inventoryNames });
    for (const plugin of codexPluginRoots(codexHome)) {
      addEntries(entries, seen, skillEntries(path.join(plugin.installPath, 'skills'), {
        scope: plugin.scope,
        discoverySource: 'plugin',
        plugin: true,
        pluginId: plugin.pluginId,
        owned: new Set(),
        inventoryNames,
      }));
    }
  } else {
    const claudeProject = new Set([
      ...projectAgents,
      ...receiptNames(path.join(projectRoot, '.claude', '.dhpk-installed.json')),
    ]);
    const claudeUser = new Set([
      ...receiptNames(path.join(home, '.claude', '.dhpk-installed.json')),
      ...userAgents,
    ]);
    scanRoots(entries, seen, [
      { dir: path.join(projectRoot, '.claude', 'skills'), scope: 'project', discoverySource: 'claude-project-skills', owned: claudeProject },
      { dir: path.join(projectRoot, '.agents', 'skills'), scope: 'project', discoverySource: 'shared-projection', owned: projectAgents },
      { dir: path.join(projectRoot, '.agents', 'claude-skills'), scope: 'project', discoverySource: 'claude-managed-skills', owned: claudeProject },
      { dir: path.join(home, '.claude', 'skills'), scope: 'user', discoverySource: 'claude-user-skills', owned: claudeUser },
      { dir: path.join(home, '.agents', 'skills'), scope: 'user', discoverySource: 'user-agents-skills', owned: userAgents },
    ], { plugin: false, pluginId: null, inventoryNames });
    for (const plugin of claudePluginRoots(home, projectRoot)) {
      addEntries(entries, seen, skillEntries(path.join(plugin.installPath, 'skills'), {
        scope: plugin.scope,
        discoverySource: 'plugin',
        plugin: true,
        pluginId: plugin.pluginId,
        owned: new Set(),
        inventoryNames,
      }));
    }
  }
  return baselineFrom(entries);
}

function publicEntry(entry) {
  return {
    path: entry.path,
    scope: entry.scope,
    discoverySource: entry.discoverySource,
    ownershipClass: entry.ownershipClass,
    pluginId: entry.pluginId,
  };
}

function baselineFrom(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const group = groups.get(entry.skillIdentity) || [];
    group.push(entry);
    groups.set(entry.skillIdentity, group);
  }
  const duplicates = [];
  const preserved = [];
  for (const skillIdentity of [...groups.keys()].sort()) {
    const grouped = groups.get(skillIdentity).slice().sort((left, right) => left.path.localeCompare(right.path));
    if (grouped.length > 1) {
      duplicates.push({ skillIdentity, entries: grouped.map(publicEntry) });
    } else if (grouped[0].ownershipClass === 'third-party') {
      preserved.push({ skillIdentity, ...publicEntry(grouped[0]) });
    }
  }
  return {
    verdict: duplicates.length > 0 ? 'DUPLICATE' : 'PASS',
    duplicates,
    preserved,
  };
}

// Real codex prompt-input payloads hold a few hundred strings; the bound exists only to
// stop a pathological payload, so it sits far above anything a normal prompt produces.
const MAX_COLLECTED_STRINGS = 20000;
const MAX_PAYLOAD_DEPTH = 8;

function collectStrings(value, out, depth) {
  if (depth > MAX_PAYLOAD_DEPTH || out.length >= MAX_COLLECTED_STRINGS) return;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
}

// Codex may prefix an entry with a namespace (`<project>:<name>`, `<plugin>:<name>`). The Skill
// Identity is the part after the last colon.
function skillIdentityOf(exposedName) {
  return String(exposedName).slice(String(exposedName).lastIndexOf(':') + 1);
}

// The name is the first whitespace-free token that is followed by ": ", so a colon inside the
// description never ends it.
const CODEX_SKILL_ENTRY = /^- (\S+?): .*\(file: (r\d+)\/(\S+?)\)\s*$/gm;

function parseCodexSkillListing(stdout) {
  let payload;
  try {
    payload = JSON.parse(String(stdout || ''));
  } catch (_) {
    return { ok: false, reason: 'host-cli-unparseable' };
  }
  const texts = [];
  collectStrings(payload, texts, 0);
  const block = texts.find((text) => text.includes('<skills_instructions>') && text.includes('### Skill roots'));
  if (!block) return { ok: false, reason: 'host-cli-unparseable' };
  const roots = new Map();
  for (const match of block.matchAll(/^- `(r\d+)` = `([^`]+)`/gm)) roots.set(match[1], match[2]);
  const skills = [];
  for (const match of block.matchAll(CODEX_SKILL_ENTRY)) {
    const root = roots.get(match[2]);
    if (!root) continue;
    const relative = match[3].replace(/\/SKILL\.md$/, '');
    skills.push({ name: skillIdentityOf(match[1]), exposedName: match[1], path: path.resolve(root, relative) });
  }
  return { ok: true, skills };
}

function listedPluginRecords(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (Array.isArray(payload.plugins)) return payload.plugins;
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.installed)) return payload.installed;
  return null;
}

function parseClaudePluginListing(stdout) {
  let payload;
  try {
    payload = JSON.parse(String(stdout || ''));
  } catch (_) {
    return { ok: false, reason: 'host-cli-unparseable' };
  }
  const records = listedPluginRecords(payload);
  if (!records) return { ok: false, reason: 'host-cli-unparseable' };
  const enabled = [];
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return { ok: false, reason: 'host-cli-unparseable' };
    if (!familyOf(record.id) || record.enabled !== true) continue;
    enabled.push(record);
  }
  return { ok: true, enabled };
}

function codexLiveDuplicates(skills) {
  const pathsByName = new Map();
  for (const skill of skills) {
    const identity = skillIdentityOf(skill.name);
    if (!SKILL_NAME.test(identity)) continue;
    const paths = pathsByName.get(identity) || new Set();
    paths.add(skill.path);
    pathsByName.set(identity, paths);
  }
  const duplicates = [];
  for (const skillIdentity of [...pathsByName.keys()].sort()) {
    const paths = pathsByName.get(skillIdentity);
    if (paths.size < 2) continue;
    duplicates.push({
      skillIdentity,
      entries: [...paths].sort().map((skillPath) => ({
        path: skillPath,
        scope: null,
        discoverySource: 'host-skill-list',
        ownershipClass: null,
        pluginId: null,
      })),
    });
  }
  return duplicates;
}

function claudeLiveDuplicates(records) {
  const families = new Set(records.map((record) => familyOf(record.id)));
  if (!families.has('full') || !families.has('lite')) return [];
  return [{
    skillIdentity: 'dhpk',
    entries: records.map((record) => ({
      path: typeof record.installPath === 'string' ? record.installPath : null,
      scope: record.scope === 'project' || record.scope === 'local' ? 'project' : 'user',
      discoverySource: 'host-plugin-list',
      ownershipClass: 'plugin',
      pluginId: record.id,
    })).sort((left, right) => String(left.pluginId).localeCompare(String(right.pluginId))),
  }];
}

function probeView(probe) {
  return {
    command: probe.command,
    args: PROBE_ARGS[probe.host] || [],
    exitCode: probe.exitCode,
    signal: probe.signal,
    timedOut: Boolean(probe.timedOut),
    durationMs: probe.durationMs,
    stdoutTail: probe.stdoutTail,
    stderrTail: probe.stderrTail,
  };
}

function liveLayer(host, { offline, probes }) {
  if (offline) return { verdict: 'NOT_RUN', reason: 'offline', duplicates: [], probe: null };
  const probe = probes && probes[host];
  if (!probe) return { verdict: 'UNAVAILABLE', reason: 'host-cli-missing', duplicates: [], probe: null };
  const view = probeView({ ...probe, host });
  if (probe.errorCode === 'ENOENT') return { verdict: 'UNAVAILABLE', reason: 'host-cli-missing', duplicates: [], probe: view };
  if (probe.timedOut) return { verdict: 'UNAVAILABLE', reason: 'host-cli-timeout', duplicates: [], probe: view };
  if (probe.outputLimited || probe.errorCode || probe.exitCode !== 0) {
    return { verdict: 'UNAVAILABLE', reason: 'host-cli-failed', duplicates: [], probe: view };
  }
  const parsed = host === 'codex' ? parseCodexSkillListing(probe.stdout) : parseClaudePluginListing(probe.stdout);
  if (!parsed.ok) return { verdict: 'UNAVAILABLE', reason: parsed.reason, duplicates: [], probe: view };
  const duplicates = host === 'codex' ? codexLiveDuplicates(parsed.skills) : claudeLiveDuplicates(parsed.enabled);
  return {
    verdict: duplicates.length > 0 ? 'DUPLICATE' : 'PASS',
    reason: null,
    duplicates,
    probe: view,
  };
}

function createDuplicateDiscoveryReport({
  projectRoot,
  home,
  codexHome,
  hosts,
  offline,
  inventoryNames,
  probes,
}) {
  const reportHosts = {};
  for (const host of hosts) {
    reportHosts[host] = inspectDuplicateDiscovery({
      host, projectRoot, home, codexHome, inventory: inventoryNames, offline,
      probeRunner: (target) => probes && probes[target],
    });
  }
  return {
    schema: SCHEMA,
    projectRoot,
    home,
    codexHome,
    offline: Boolean(offline),
    hosts: reportHosts,
  };
}

function reportExitCode(report) {
  for (const host of Object.values(report.hosts)) {
    if (host.baseline.verdict === 'DUPLICATE' || host.live.verdict === 'DUPLICATE') return 1;
  }
  return 0;
}

const VERDICTS = Object.freeze({ PASS: 'PASS', WARN: 'WARN', BLOCKED: 'BLOCKED' });

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function canonicalProviderPath(provider) {
  const candidate = provider.canonicalPath || provider.sourcePath;
  return typeof candidate === 'string' && candidate.trim() ? candidate : null;
}

function normalizeProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new TypeError('discovery provider must be an object');
  }
  const providedId = typeof provider.id === 'string' ? provider.id.trim() : '';
  const name = typeof provider.name === 'string' && provider.name.trim()
    ? provider.name.trim()
    : providedId;
  const kind = typeof provider.kind === 'string' ? provider.kind.trim() : '';
  if (!name) throw new TypeError('discovery provider is missing a public name/id');
  if (!kind) throw new TypeError(`discovery provider '${name}' is missing kind`);
  if (typeof provider.surface !== 'string' || !provider.surface.trim()) {
    throw new TypeError(`discovery provider '${name}' is missing surface`);
  }
  const fingerprintError = typeof provider.fingerprintError === 'string'
    ? provider.fingerprintError.trim()
    : '';
  if (typeof provider.fingerprint !== 'string'
    || (!provider.fingerprint && !fingerprintError)) {
    throw new TypeError(`discovery provider '${kind}:${name}' is missing fingerprint`);
  }
  const sourcePath = canonicalProviderPath(provider);
  return Object.freeze({
    ...provider,
    id: providedId || name,
    name,
    kind,
    surface: provider.surface.trim(),
    fingerprintError,
    sourcePath: sourcePath || undefined,
    current: provider.current === true,
    owned: provider.owned === true,
    experimental: provider.experimental === true,
    active: provider.active !== false,
  });
}

function providerIdentity(provider) {
  return [
    provider.surface,
    provider.kind,
    provider.name,
    provider.sourcePath || '',
    provider.fingerprint,
  ].join('\0');
}

function sortProviders(providers, precedence) {
  const rank = new Map(asList(precedence).map((surface, index) => [surface, index]));
  return [...providers].sort((left, right) => {
    const leftRank = rank.has(left.surface) ? rank.get(left.surface) : Number.MAX_SAFE_INTEGER;
    const rightRank = rank.has(right.surface) ? rank.get(right.surface) : Number.MAX_SAFE_INTEGER;
    return leftRank - rightRank
      || `${left.surface}:${left.kind}:${left.name}:${left.sourcePath || ''}`
        .localeCompare(`${right.surface}:${right.kind}:${right.name}:${right.sourcePath || ''}`);
  });
}

function choosePrecedenceProvider(providers, precedence) {
  for (const surface of asList(precedence)) {
    const candidate = providers.find((provider) => (
      provider.surface === surface && provider.current === true && provider.owned === true
    ));
    if (candidate) return candidate;
  }
  return null;
}

function compactProvider(provider) {
  const compact = {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    surface: provider.surface,
    version: provider.version,
    fingerprint: provider.fingerprint,
    sourcePath: provider.sourcePath,
    current: provider.current,
    owned: provider.owned,
    experimental: provider.experimental,
    active: provider.active,
  };
  if (provider.fingerprintError) compact.fingerprintError = provider.fingerprintError;
  if (provider.provenance) compact.provenance = { ...provider.provenance };
  return compact;
}

function compactProviders(providers) {
  return providers.map(compactProvider);
}

function inspectCodexDiscovery({ project = [], native = [], precedence = [], receipt = null } = {}) {
  const projectProviders = asList(project)
    .map((provider) => ({ ...provider, surface: provider.surface || 'project-local' }))
    .map(normalizeProvider);
  const nativeProviders = asList(native)
    .map((provider) => ({ ...provider, surface: provider.surface || 'native-experimental' }))
    .map(normalizeProvider);
  const input = [...projectProviders, ...nativeProviders];
  const groups = new Map();
  const seenProviders = new Set();

  for (const provider of input) {
    const identity = providerIdentity(provider);
    if (seenProviders.has(identity)) continue;
    seenProviders.add(identity);
    const key = `${provider.kind}:${provider.name}`;
    const group = groups.get(key) || [];
    group.push(provider);
    groups.set(key, group);
  }

  const effective = [];
  const duplicates = [];
  const conflicts = [];
  const invalidProviders = [];
  let verdict = VERDICTS.PASS;

  for (const [identity, rawProviders] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const providers = sortProviders(rawProviders, precedence);
    const erroredProviders = providers.filter((provider) => provider.fingerprintError);
    if (erroredProviders.length > 0) {
      verdict = VERDICTS.BLOCKED;
      invalidProviders.push(...erroredProviders.map(compactProvider));
      conflicts.push({
        identity,
        name: providers[0].name,
        kind: providers[0].kind,
        providers: compactProviders(providers),
        reason: 'provider fingerprint errors quarantine the entire provider group',
      });
      continue;
    }
    const fingerprints = [...new Set(providers.map((provider) => provider.fingerprint))];
    if (providers.length > 1 && fingerprints.length === 1) {
      if (providers.some((provider) => provider.current !== true || provider.owned !== true)) {
        verdict = VERDICTS.BLOCKED;
        conflicts.push({
          identity,
          name: providers[0].name,
          kind: providers[0].kind,
          providers: compactProviders(providers),
          reason: 'identical fingerprints do not override stale or unowned provider evidence',
        });
        continue;
      }
      duplicates.push({
        identity,
        name: providers[0].name,
        kind: providers[0].kind,
        fingerprint: fingerprints[0],
        providers: compactProviders(providers),
        reason: 'identical fingerprints merged into one effective entry',
      });
      effective.push({
        identity,
        name: providers[0].name,
        kind: providers[0].kind,
        status: 'merged',
        fingerprint: fingerprints[0],
        provider: compactProvider(providers[0]),
        providers: compactProviders(providers),
      });
      continue;
    }

    if (fingerprints.length === 1) {
      effective.push({
        identity,
        name: providers[0].name,
        kind: providers[0].kind,
        status: 'single',
        fingerprint: fingerprints[0],
        provider: compactProvider(providers[0]),
        providers: compactProviders(providers),
      });
      continue;
    }

    const winner = choosePrecedenceProvider(providers, precedence);
    if (!winner) {
      verdict = VERDICTS.BLOCKED;
      conflicts.push({
        identity,
        name: providers[0].name,
        kind: providers[0].kind,
        providers: compactProviders(providers),
        reason: 'different fingerprints require an explicit valid precedence',
      });
      continue;
    }

    const fallbackIsExperimental = providers.some((provider) => (
      provider !== winner && provider.experimental === true && provider.active !== false
    ));
    if (fallbackIsExperimental && verdict === VERDICTS.PASS) verdict = VERDICTS.WARN;
    const conflict = {
      identity,
      name: providers[0].name,
      kind: providers[0].kind,
      providers: compactProviders(providers),
      resolvedBy: winner.surface,
      winner: compactProvider(winner),
      reason: `different fingerprints resolved by explicit precedence '${winner.surface}'`,
    };
    conflicts.push(conflict);
    effective.push({
      identity,
      name: winner.name,
      kind: winner.kind,
      status: 'selected',
      fingerprint: winner.fingerprint,
      provider: compactProvider(winner),
      providers: compactProviders(providers),
    });
  }

  return Object.freeze({
    ok: verdict !== VERDICTS.BLOCKED,
    verdict,
    effective,
    duplicates,
    conflicts,
    invalidProviders,
    reasonCode: invalidProviders.length > 0 ? 'CODEX_PROVIDER_FINGERPRINT_ERROR' : null,
    receipt,
    providers: {
      project: projectProviders.map(compactProvider),
      native: nativeProviders.map(compactProvider),
    },
  });
}

function inspectCodexActivation({
  project = [],
  native = [],
  precedence = [],
  receipt = null,
  nonInvokableSkillNames = [],
} = {}) {
  const integrity = inspectCodexDiscovery({ project, native, precedence, receipt });
  const nonInvokable = new Set(asList(nonInvokableSkillNames).filter(
    (name) => typeof name === 'string' && name.trim(),
  ));
  const projectSkillNames = new Set(
    integrity.providers.project
      .filter((provider) => provider.kind === 'skills' && !provider.fingerprintError)
      .map((provider) => provider.name),
  );
  const overlapping = integrity.providers.native.filter((provider) => (
    provider.kind === 'skills'
    && !provider.fingerprintError
    && projectSkillNames.has(provider.name)
    && !nonInvokable.has(provider.name)
  ));
  // Only an actually-active native provider participates in the runtime
  // duplicate judgment; a source-tree/artifact provider that is not enabled
  // in Codex is package/provenance evidence, not a live conflicting runtime
  // (issue #437).
  const namesWhere = (predicate) => [...new Set(
    overlapping.filter(predicate).map((provider) => provider.name),
  )].sort((left, right) => left.localeCompare(right));
  const duplicateInvokableNames = namesWhere((provider) => provider.active !== false);
  const inactiveDuplicateInvokableNames = namesWhere((provider) => provider.active === false);
  const blockedByDuplicate = duplicateInvokableNames.length > 0;
  return Object.freeze({
    ...integrity,
    ok: !blockedByDuplicate && integrity.ok,
    verdict: blockedByDuplicate ? VERDICTS.BLOCKED : integrity.verdict,
    reasonCode: integrity.reasonCode || (blockedByDuplicate ? 'DUPLICATE_CODEX_PROVIDER' : null),
    duplicateInvokableNames,
    inactiveDuplicateInvokableNames,
    integrityVerdict: integrity.verdict,
  });
}

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\r/g;
function parseClaudeTextPluginList(stdout) {
  const clean = String(stdout || '').replace(ANSI_PATTERN, '');
  const lines = clean.split('\n');
  let section = 'installed';
  const blocks = [];
  let current = null;
  let lastField = null;

  const flush = () => {
    if (!current) return;
    while (current.rawLines.length > 0 && current.rawLines[current.rawLines.length - 1].trim() === '') {
      current.rawLines.pop();
    }
    blocks.push({
      id: current.id,
      section: current.section,
      version: current.version,
      readFromFolder: current.readFromFolder,
      path: current.path,
      scope: current.scope,
      enabled: current.enabled,
      statusText: current.statusText,
      rawBlock: current.rawLines.join('\n'),
    });
    current = null;
    lastField = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^Installed\s+plugins:/i.test(trimmed)) { flush(); section = 'installed'; continue; }
    if (/^Session-only\s+plugins/i.test(trimmed)) { flush(); section = 'session'; continue; }
    if (/^Synced\s+from/i.test(trimmed)) { flush(); section = 'synced'; continue; }
    if (/^Built-in\s+plugins:/i.test(trimmed)) { flush(); section = 'builtin'; continue; }

    const headerMatch = /^\s*(?:[❯•*-]\s*)?([A-Za-z0-9._-]+@[A-Za-z0-9._-]+)\s*$/.exec(line);
    if (headerMatch) {
      flush();
      current = {
        id: headerMatch[1],
        section,
        version: null,
        readFromFolder: null,
        path: null,
        scope: null,
        enabled: null,
        statusText: null,
        rawLines: [line],
      };
      continue;
    }

    if (!current) continue;
    if (trimmed === '') {
      current.rawLines.push(line);
      lastField = null;
      continue;
    }
    current.rawLines.push(line);

    const fieldMatch = /^\s*(Version|Read\s*from|Path|Scope|Status)\s*:\s*(.*)$/i.exec(line);
    if (fieldMatch) {
      const key = fieldMatch[1].toLowerCase().replace(/\s+/g, '');
      const val = fieldMatch[2].trim();
      lastField = key;
      if (key === 'version') current.version = val || null;
      else if (key === 'readfrom') current.readFromFolder = val || null;
      else if (key === 'path') current.path = val || null;
      else if (key === 'scope') current.scope = val ? val.toLowerCase() : null;
      else if (key === 'status') {
        current.statusText = val;
        if (/\b(?:enabled|loaded)\b/i.test(val)) current.enabled = true;
        else if (/\bdisabled\b/i.test(val)) current.enabled = false;
      }
    } else if (lastField === 'path' || lastField === 'readfrom') {
      const fieldName = lastField === 'path' ? 'path' : 'readFromFolder';
      current[fieldName] = `${current[fieldName] || ''}${trimmed}`;
    }
  }
  flush();
  return blocks;
}

function runProbe(command, args, { cwd, env, spawn, timeoutMs = 15000 }) {
  const result = runSafeProbe(command, args, {
    cwd,
    env,
    timeoutMs,
    reapGroup: 'always',
    spawn,
  });
  const evidence = hostCliProbeEvidence(result, redactSensitiveText);
  return {
    command: result.command,
    args,
    exitCode: evidence.exitCode,
    signal: evidence.signal,
    timedOut: evidence.timedOut,
    durationMs: evidence.durationMs,
    stdoutTail: evidence.stdoutTail,
    stderrTail: evidence.stderrTail,
    stdout: result.stdout,
    stderr: result.stderr,
    errorCode: result.error?.code || (result.reapFailed ? 'REAP_FAILED' : null),
    outputLimited: Boolean(result.outputLimited),
  };
}

function classifyProbeOutcome(probe) {
  if (!probe) return { status: 'NOT_RUN', reason: 'offline', failed: false };
  if (probe.errorCode === 'ENOENT') return { status: 'CLI_NOT_INSTALLED', reason: 'host-cli-missing', failed: false };
  if (probe.timedOut) return { status: 'PROBE_FAILED', reason: 'host-cli-timeout', failed: true };
  if (probe.outputLimited || probe.errorCode || probe.exitCode !== 0) {
    return { status: 'PROBE_FAILED', reason: 'host-cli-failed', failed: true };
  }
  return { status: 'OK', reason: null, failed: false };
}


function inspectDuplicateDiscovery({ projectRoot, home, codexHome, host, offline, inventory, probeRunner }) {
  return {
    baseline: scanHost({ host, projectRoot, home, codexHome, inventoryNames: inventory }),
    live: liveLayer(host, { offline, probes: offline || !probeRunner ? {} : { [host]: probeRunner(host) } }),
  };
}

module.exports = {
  CLAUDE_PLUGIN_ID, CLAUDE_PLUGIN_PROVISION_SCHEMA, CLAUDE_PLUGIN_CATALOG_SCHEMA, CLAUDE_PLUGIN_STATUSES,
  CODEX_NATIVE_PLUGIN_ID, SCHEMA, VERDICTS,
  classifyClaudePluginRecords, resolveClaudeExecutable, resolveSafeHostExecutable,
  readClaudePluginCatalog: readVerifiedClaudePluginCatalog,
  probeClaudePluginProvision, probeClaudePluginState,
  normalizeClaudePluginStateOverride, resolveClaudePluginProvision,
  probeCodexNativeActivation: probeCodexPluginState, probeCodexPluginState, normalizeActivationOverride, parseCodexInstalledPlugins,
  inspectCodexActivation, inspectCodexDiscovery, inspectDuplicateDiscovery, createDuplicateDiscoveryReport,
  parseClaudePluginListing, parseClaudeTextPluginList, parseCodexSkillListing, codexLiveDuplicates, classifyProbeOutcome, runProbe,
  reportExitCode, runSafeProbe,
};
