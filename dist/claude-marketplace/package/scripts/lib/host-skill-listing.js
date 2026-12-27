'use strict';

// The live layer of Duplicate Discovery: parses what a Host CLI itself lists (Codex prompt-input
// skills, Claude plugin list) and groups entries by Skill Identity. Pure parsing and grouping over
// probe output; the probe itself runs elsewhere. It also owns the ownership split shared by both
// layers (#1619): a same-name group is dhpk drift only when it involves a dhpk capability.

const fs = require('node:fs');
const path = require('node:path');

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

// Ownership classes that tie an entry to dhpk. 'unmanaged' is a copy of a dhpk inventory skill that
// no receipt owns, so it is dhpk-relevant too; 'third-party' and 'host-system' are not.
const DHPK_OWNERSHIP = new Set(['plugin', 'receipt-owned', 'unmanaged']);
const FOREIGN_GUIDANCE = 'dhpk does not manage these entries. Keep one copy and remove or rename the others yourself; dhpk never edits or deletes them.';

function isDhpkRelevantGroup(group, inventoryNames) {
  if (inventoryNames && inventoryNames.has(group.skillIdentity)) return true;
  return group.entries.some((entry) => DHPK_OWNERSHIP.has(entry.ownershipClass));
}

// `duplicates` keeps the dhpk-relevant groups (drift). Third-party-only groups move to
// `foreignCollisions`, which never changes a verdict, diagnostic or exit code.
function splitDuplicateGroups(groups, inventoryNames) {
  const duplicates = [];
  const foreignCollisions = [];
  for (const group of groups) {
    if (isDhpkRelevantGroup(group, inventoryNames)) duplicates.push(group);
    else foreignCollisions.push({ ...group, managedByDhpk: false, guidance: FOREIGN_GUIDANCE });
  }
  return { duplicates, foreignCollisions };
}

function physicalPath(entryPath) {
  try {
    return fs.realpathSync(entryPath);
  } catch (_) {
    return entryPath;
  }
}

function isWithin(child, root) {
  const relative = path.relative(root, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// Live entries only carry a path. Ownership comes from the baseline scan of the same host: an
// entry whose path (or physical path) matches a baseline entry takes that entry's class, scope and
// plugin; an entry under a Host system root is 'host-system'; anything else stays unclassified.
function baselineOwners(baselineEntries) {
  const owners = new Map();
  for (const entry of baselineEntries) {
    for (const key of new Set([entry.path, physicalPath(entry.path)])) {
      const current = owners.get(key);
      if (!current || (!DHPK_OWNERSHIP.has(current.ownershipClass) && DHPK_OWNERSHIP.has(entry.ownershipClass))) owners.set(key, entry);
    }
  }
  return owners;
}

function classifyLiveGroups(groups, { baselineEntries = [], systemRoots = [] } = {}) {
  const owners = baselineOwners(baselineEntries);
  const roots = systemRoots.flatMap((root) => [root, physicalPath(root)]);
  return groups.map((group) => ({
    ...group,
    entries: group.entries.map((entry) => {
      const owner = owners.get(entry.path) || owners.get(physicalPath(entry.path));
      if (owner) return { ...entry, scope: owner.scope, ownershipClass: owner.ownershipClass, pluginId: owner.pluginId };
      if (roots.some((root) => isWithin(entry.path, root) || isWithin(physicalPath(entry.path), root))) {
        return { ...entry, scope: 'system', ownershipClass: 'host-system' };
      }
      return entry;
    }),
  }));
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

function liveResult(verdict, reason, probe, groups = {}) {
  return { verdict, reason, duplicates: [], foreignCollisions: [], ...groups, probe };
}

function liveLayer(host, { offline, probes, baselineEntries = [], inventoryNames = null, systemRoots = [] }) {
  if (offline) return liveResult('NOT_RUN', 'offline', null);
  const probe = probes && probes[host];
  if (!probe) return liveResult('UNAVAILABLE', 'host-cli-missing', null);
  const view = probeView({ ...probe, host });
  if (probe.errorCode === 'ENOENT') return liveResult('UNAVAILABLE', 'host-cli-missing', view);
  if (probe.errorCode === 'CLI_VERSION_MANAGER_SHIM') {
    return liveResult('UNAVAILABLE', 'host-cli-version-manager-shim', view);
  }
  if (probe.timedOut) return liveResult('UNAVAILABLE', 'host-cli-timeout', view);
  if (probe.outputLimited || probe.errorCode || probe.exitCode !== 0) {
    return liveResult('UNAVAILABLE', 'host-cli-failed', view);
  }
  const parsed = host === 'codex' ? parseCodexSkillListing(probe.stdout) : parseClaudePluginListing(probe.stdout);
  if (!parsed.ok) return liveResult('UNAVAILABLE', parsed.reason, view);
  const groups = host === 'codex'
    ? classifyLiveGroups(codexLiveDuplicates(parsed.skills), { baselineEntries, systemRoots })
    : claudeLiveDuplicates(parsed.enabled);
  const { duplicates, foreignCollisions } = splitDuplicateGroups(groups, inventoryNames);
  return liveResult(duplicates.length > 0 ? 'DUPLICATE' : 'PASS', null, view, { duplicates, foreignCollisions });
}

module.exports = {
  SKILL_NAME, familyOf, parseCodexSkillListing, parseClaudePluginListing,
  codexLiveDuplicates, liveLayer, splitDuplicateGroups,
};
