'use strict';

// Host selection, discovery, and lifecycle policy for the Shared Project Projection.
const fs = require('node:fs');
const path = require('node:path');
const { normalizeConsumerEvidence } = require('./release-evidence');
const { lstatOrNull } = require('./bounded-filesystem');
const { LEGACY_JOURNAL_RECOVERY_RELEASE } = require('./projection-journal');
const planBoundary = require('./plan-boundary-envelope');
const { DIRECTORY_SHAPE, DIRECT_FILE_SHAPE, AGY_DIRECT_FILE_TRANSFORM_ID } = require('./project-agent-projection-plan');

const DIRECT_SHAPE = 'direct';
const NATIVE_LINK_SHAPE = 'native-link';
const PROJECT_RECEIPT_V3 = 'dhpk.project-agent-projection-receipt.v3';
const CLAUDE_PLUGIN_ID = 'dhpk@dhpk';
const CLAUDE_PLUGIN_PROVISION_SCHEMA = 'dhpk.claude-plugin-provision.v1';
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, clone(value[key])]));
  }
  return value;
}

function uniqueSorted(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.trim() !== '').map((value) => value.trim()))].sort();
}

function boundStableIds(hostBinding) {
  if (!hostBinding || typeof hostBinding !== 'object' || Array.isArray(hostBinding)) return [];
  if (Array.isArray(hostBinding.emittedStableIds)) return uniqueSorted(hostBinding.emittedStableIds);
  if (Array.isArray(hostBinding.selectedStableIds)) return uniqueSorted(hostBinding.selectedStableIds);
  if (Array.isArray(hostBinding.bindings)) {
    return uniqueSorted(hostBinding.bindings.map((entry) => entry && entry.stableId));
  }
  return [];
}

function selectedAdapterEntries(entries, hostBinding) {
  const selected = hostBinding && Array.isArray(hostBinding.emittedStableIds)
    ? hostBinding.emittedStableIds
    : (hostBinding && Array.isArray(hostBinding.selectedStableIds) ? hostBinding.selectedStableIds : null);
  if (!selected) return entries;
  const allowed = new Set(selected);
  return entries.filter((entry) => allowed.has(entry.stableId));
}

function discoveryVisibleEntries(entries, sourceEntries = entries) {
  const hiddenIds = new Set(sourceEntries
    .filter((entry) => entry.discoveryVisible === false)
    .map((entry) => entry.stableId));
  return entries.filter((entry) => !hiddenIds.has(entry.stableId));
}

// Claude binding set after ADR-0039: identities the enabled official plugin
// already provides are not published a second time as project bindings.
function claudeProjectBindingEntries(entries, sourceEntries = entries) {
  const providedIds = new Set(sourceEntries
    .filter((entry) => entry.claudePluginProvided === true)
    .map((entry) => entry.stableId));
  return entries.filter((entry) => !providedIds.has(entry.stableId));
}

function applyHostSelections(hostBindings, hostSelections) {
  if (!hostSelections || typeof hostSelections !== 'object' || Array.isArray(hostSelections)) {
    return hostBindings;
  }
  const next = clone(hostBindings);
  for (const hostId of Object.keys(hostSelections)) {
    if (!next[hostId]) continue;
    const ids = Array.isArray(hostSelections[hostId])
      ? [...new Set(hostSelections[hostId])].sort()
      : [];
    next[hostId] = {
      ...next[hostId],
      selectedStableIds: ids,
      emittedStableIds: ids,
    };
  }
  return next;
}

function restorePreservedHostBindings(hostBindings, preserveHostBindings) {
  if (!preserveHostBindings || typeof preserveHostBindings !== 'object' || Array.isArray(preserveHostBindings)) {
    return hostBindings;
  }
  const next = clone(hostBindings);
  for (const hostId of Object.keys(preserveHostBindings)) {
    next[hostId] = clone(preserveHostBindings[hostId]);
  }
  return next;
}

function stampDiscoveryHost(hostBindings, bindingPaths, providers, {
  hostId,
  bindingShape = null,
  bindingReason = null,
}) {
  const discovery = providers.forHost[hostId] && providers.forHost[hostId].discovery;
  if (!discovery) return { hostBindings, bindingPaths };

  const direct = bindingShape === DIRECT_SHAPE;
  const nextHostBindings = { ...hostBindings };
  const nextBindingPaths = { ...bindingPaths };
  nextBindingPaths[hostId] = direct
    ? []
    : discovery.entries.map(({ path: bindingPath, target }) => ({ path: bindingPath, target }));
  const stamped = {
    ...hostBindings[hostId],
    discovery: {
      adapterId: discovery.id,
      adapterVersion: discovery.version,
      kind: direct ? DIRECT_SHAPE : discovery.kind,
      sourceRoot: discovery.sourceRoot,
      destinationRoot: discovery.destinationRoot,
      paths: nextBindingPaths[hostId].map((entry) => entry.path),
    },
  };
  if (bindingShape) {
    stamped.bindingShape = bindingShape;
    stamped.bindings = discovery.entries.map((entry) => (direct
      ? { stableId: entry.stableId, name: entry.name, shape: DIRECT_SHAPE }
      : { stableId: entry.stableId, name: entry.name, path: entry.path, target: entry.target, shape: bindingShape }));
  }
  if (bindingReason) stamped.bindingReason = bindingReason;
  nextHostBindings[hostId] = stamped;
  return { hostBindings: nextHostBindings, bindingPaths: nextBindingPaths };
}

function policyError(message) {
  return new Error(message);
}

function validateLegacyUnboundFlag(receipt) {
  const legacyUnbound = receipt.legacyUnbound === true;
  if (receipt.legacyUnbound !== undefined && typeof receipt.legacyUnbound !== 'boolean') {
    throw policyError('project projection receipt legacyUnbound flag is invalid');
  }
  return legacyUnbound;
}

function validateReceiptBindingState(receipt, bindingPaths) {
  const legacyUnbound = validateLegacyUnboundFlag(receipt);
  const allowedBindingHosts = new Set(['claude', 'codex', 'cursor']);
  for (const hostId of Object.keys(bindingPaths)) {
    if (!allowedBindingHosts.has(hostId)) {
      throw policyError(`project projection receipt has unsupported Host binding paths: ${hostId}`);
    }
  }
  if (legacyUnbound && Object.keys(receipt.hostBindings || {}).length > 0) {
    throw policyError('legacy-unbound project projection receipt cannot claim active Host bindings');
  }
  return legacyUnbound;
}

function assertDiscoveryBindingSet(receipt, providers, bindingPaths, {
  hostId,
  label,
  bindingShape = null,
  required = true,
}) {
  const discovery = providers.forHost[hostId] && providers.forHost[hostId].discovery;
  if (!required) {
    if (bindingPaths[hostId] && bindingPaths[hostId].length > 0) {
      throw policyError(`project projection receipt has ${label} paths without a ${label} Host binding`);
    }
    return;
  }
  if (bindingShape === DIRECT_SHAPE) {
    if ((bindingPaths[hostId] || []).length > 0) {
      throw policyError(`project projection receipt ${label} direct bindings must not publish native-link paths`);
    }
    const descriptor = receipt.hostBindings[hostId] && receipt.hostBindings[hostId].discovery;
    if (!descriptor || descriptor.adapterId !== (discovery && discovery.id)
      || descriptor.adapterVersion !== (discovery && discovery.version)) {
      throw policyError(`project projection receipt ${label} discovery adapter identity is invalid`);
    }
    if (receipt.hostBindings[hostId].bindingShape !== DIRECT_SHAPE) {
      throw policyError(`project projection receipt ${label} bindingShape must be ${DIRECT_SHAPE}`);
    }
    const expectedNames = (discovery && discovery.entries ? discovery.entries : [])
      .map((entry) => entry.name)
      .sort();
    const bindings = Array.isArray(receipt.hostBindings[hostId].bindings) ? receipt.hostBindings[hostId].bindings : [];
    const actualNames = bindings.map((entry) => entry && entry.name).sort();
    if (bindings.some((entry) => !entry || entry.shape !== DIRECT_SHAPE || entry.path || entry.target)
      || actualNames.join('\0') !== expectedNames.join('\0')) {
      throw policyError(`project projection receipt ${label} direct bindings do not match the selected artifact`);
    }
    return;
  }
  if (discovery) {
    const expected = discovery.entries.map((entry) => ({ path: entry.path, target: entry.target }));
    const actual = bindingPaths[hostId] || [];
    if (actual.length !== expected.length || actual.some((entry, index) => entry.path !== expected[index].path || entry.target !== expected[index].target)) {
      throw policyError(`project projection receipt ${label} discovery bindings do not match the selected artifact`);
    }
    const descriptor = receipt.hostBindings[hostId] && receipt.hostBindings[hostId].discovery;
    if (!descriptor || descriptor.adapterId !== discovery.id || descriptor.adapterVersion !== discovery.version) {
      throw policyError(`project projection receipt ${label} discovery adapter identity is invalid`);
    }
    if (bindingShape && receipt.hostBindings[hostId].bindingShape !== bindingShape) {
      throw policyError(`project projection receipt ${label} bindingShape must be ${bindingShape}`);
    }
  } else if (bindingPaths[hostId] && bindingPaths[hostId].length > 0) {
    throw policyError(`project projection receipt has ${label} paths without a ${label} Host binding`);
  }
}

function validateReceiptBindings(receipt, providers, bindingPaths) {
  if (!providers) throw policyError('project projection receipt Host binding descriptors are unavailable');
  for (const hostId of Object.keys(bindingPaths)) {
    if (!providers.forHost[hostId]) {
      throw policyError(`project projection receipt has an unbound Host path set: ${hostId}`);
    }
  }

  assertDiscoveryBindingSet(receipt, providers, bindingPaths, {
    hostId: 'claude',
    label: 'Claude',
  });
  for (const [hostId, label] of [['cursor', 'Cursor'], ['codex', 'Codex']]) {
    const binding = receipt.hostBindings && receipt.hostBindings[hostId];
    const shape = binding && (
      binding.bindingShape === DIRECT_SHAPE || binding.bindingShape === NATIVE_LINK_SHAPE
    ) ? binding.bindingShape : null;
    const discoveryRecorded = Boolean(
      binding && (
        binding.discovery
        || shape
        || (bindingPaths[hostId] && bindingPaths[hostId].length > 0)
      )
    );
    assertDiscoveryBindingSet(receipt, providers, bindingPaths, {
      hostId,
      label,
      bindingShape: discoveryRecorded ? (shape || NATIVE_LINK_SHAPE) : null,
      required: discoveryRecorded,
    });
  }
  return bindingPaths;
}

function previousProvidedIds(previousReceipt) {
  if (!previousReceipt || !Array.isArray(previousReceipt.entries)) return [];
  return uniqueSorted(previousReceipt.entries
    .filter((entry) => entry && entry.claudePluginProvided === true)
    .map((entry) => entry.stableId));
}

function previousDescriptor(previousReceipt) {
  const claude = previousReceipt && previousReceipt.hostBindings && previousReceipt.hostBindings.claude;
  return claude && claude.pluginProvision ? claude.pluginProvision : null;
}

function skillSelection(claudeSelectedEntries) {
  return (Array.isArray(claudeSelectedEntries) ? claudeSelectedEntries : [])
    .filter((entry) => entry && entry.entityKind !== 'module');
}

function descriptorFor(provision, ids) {
  if (ids.length === 0) return null;
  return {
    schema: provision.schema || CLAUDE_PLUGIN_PROVISION_SCHEMA,
    status: 'ENABLED',
    pluginId: provision.pluginId || CLAUDE_PLUGIN_ID,
    pluginVersion: provision.pluginVersion,
    catalogDigest: provision.catalogDigest,
    pluginProvidedStableIds: ids,
  };
}

function carryForwardPlan(previousReceipt, selection, { guardNewActivation, reason = null }) {
  const selectedIds = new Set(selection.map((entry) => entry.stableId));
  const withdrawnStableIds = previousProvidedIds(previousReceipt).filter((id) => selectedIds.has(id));
  const prior = previousDescriptor(previousReceipt);
  const descriptor = withdrawnStableIds.length > 0 && prior
    ? { ...clone(prior), pluginProvidedStableIds: withdrawnStableIds }
    : null;
  return {
    mode: 'carry-forward',
    withdrawnStableIds,
    descriptor,
    guardNewActivation,
    conflicts: [],
    ...(reason ? { reason } : {}),
  };
}

function observedPlan(withdrawnStableIds, descriptor, conflicts = []) {
  return { mode: 'observed', withdrawnStableIds, descriptor, guardNewActivation: false, conflicts };
}

function pluginConflicts(selection, provided) {
  const conflicts = [];
  for (const entry of selection) {
    const sameId = provided.find((identity) => identity.stableId === entry.stableId);
    const sameName = provided.find((identity) => identity.name === entry.name);
    if (sameId && sameId.name !== entry.name) {
      conflicts.push({ reason: 'PLUGIN_NAME_DIFFERS', stableId: entry.stableId, name: entry.name, pluginName: sameId.name });
    } else if (!sameId && sameName) {
      conflicts.push({
        reason: 'SAME_NAME_DIFFERENT_IDENTITY',
        stableId: entry.stableId,
        name: entry.name,
        pluginStableId: sameName.stableId,
      });
    }
  }
  return conflicts;
}

// Pure decision table of ADR-0039. `provision` is the probe result (undefined
// when the caller did not probe); the result says which selected Skill
// Identities the official plugin provides so the project must not bind them.
function planClaudePluginWithdrawals({ provision, previousReceipt = null, claudeSelectedEntries = [] } = {}) {
  const selection = skillSelection(claudeSelectedEntries);
  if (!provision) return carryForwardPlan(previousReceipt, selection, { guardNewActivation: false });
  if (provision.status === 'ENABLED') {
    const provided = Array.isArray(provision.providedIdentities) ? provision.providedIdentities : [];
    const providedIds = new Set(provided.map((identity) => identity.stableId));
    const withdrawn = uniqueSorted(selection.filter((entry) => providedIds.has(entry.stableId)).map((entry) => entry.stableId));
    return observedPlan(withdrawn, descriptorFor(provision, withdrawn), pluginConflicts(selection, provided));
  }
  if (['DISABLED', 'NOT_APPLICABLE', 'ABSENT', 'INACTIVE'].includes(provision.status)) return observedPlan([], null);
  if (provision.status === 'CLI_NOT_INSTALLED' && previousProvidedIds(previousReceipt).length === 0) {
    return observedPlan([], null);
  }
  return carryForwardPlan(previousReceipt, selection, {
    guardNewActivation: true,
    reason: provision.reason || provision.status,
  });
}

function provisionError(message) {
  return policyError(`project projection receipt Claude plugin provision ${message}`);
}

function validateProvisionDescriptor(descriptor, flaggedIds, receipt) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)
    || descriptor.schema !== CLAUDE_PLUGIN_PROVISION_SCHEMA
    || descriptor.status !== 'ENABLED'
    || descriptor.pluginId !== CLAUDE_PLUGIN_ID
    || typeof descriptor.pluginVersion !== 'string' || descriptor.pluginVersion.trim() === ''
    || !DIGEST_PATTERN.test(descriptor.catalogDigest || '')
    || !Array.isArray(descriptor.pluginProvidedStableIds)) {
    throw provisionError('descriptor is invalid');
  }
  const recorded = uniqueSorted(descriptor.pluginProvidedStableIds);
  if (recorded.length !== descriptor.pluginProvidedStableIds.length
    || recorded.join('\0') !== flaggedIds.join('\0')) {
    throw provisionError('descriptor does not match the flagged entries');
  }
  const bound = new Set(boundStableIds(receipt.hostBindings && receipt.hostBindings.claude));
  if (flaggedIds.some((id) => !bound.has(id))) {
    throw provisionError('flags entries outside the Claude binding selection');
  }
}

function validateClaudePluginProvision(receipt) {
  const entries = Array.isArray(receipt.entries) ? receipt.entries : [];
  for (const entry of entries) {
    if (entry && entry.claudePluginProvided !== undefined && entry.claudePluginProvided !== true) {
      throw provisionError('entry flag must be absent or true');
    }
  }
  const flaggedIds = uniqueSorted(entries.filter((entry) => entry && entry.claudePluginProvided === true).map((entry) => entry.stableId));
  const claude = receipt.hostBindings && receipt.hostBindings.claude;
  const descriptor = claude && claude.pluginProvision;
  if (flaggedIds.length === 0) {
    if (descriptor !== undefined) throw provisionError('descriptor requires flagged entries');
    return;
  }
  if (receipt.schema !== PROJECT_RECEIPT_V3) throw provisionError('flags require a v3 receipt');
  validateProvisionDescriptor(descriptor, flaggedIds, receipt);
}

const PROJECT_AGENT_PROVIDER_ADAPTER_SCHEMA = 'dhpk.project-agent-provider-adapters.v1';
const PROJECT_AGENT_PROVIDER_ADAPTER_VERSION = '1.0.0';
const DIRECTORY_KIND = 'directory';
const DIRECT_FILE_KIND = 'direct-file';
const DIRECTORY_OUTPUT_TRANSFORM = Object.freeze({ id: 'project-agent-directory-skill', version: '1' });
const AGY_PROJECT_PROBE_PRODUCER = 'consumer-platform-probe';
const AGY_PROJECT_PROBE_ADAPTER = Object.freeze({ id: AGY_DIRECT_FILE_TRANSFORM_ID, version: '1.0.0' });
const AGY_PROJECT_PROBE_CLAIMS = Object.freeze(['project-artifact-structure', 'project-agent-direct-file']);

const HOST_IDS = Object.freeze(['agy', 'claude', 'codex', 'cursor']);
const CLAUDE_PROJECT_DISCOVERY_ADAPTER_ID = 'claude-project-discovery';
const CLAUDE_PROJECT_DISCOVERY_ADAPTER_VERSION = '1.0.0';
const CLAUDE_PROJECT_DISCOVERY_SOURCE_ROOT = '.agents/skills';
const CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT = '.claude/skills';
const CURSOR_PROJECT_DISCOVERY_ADAPTER_ID = 'cursor-project-discovery';
const CURSOR_PROJECT_DISCOVERY_ADAPTER_VERSION = '1.0.0';
const CURSOR_PROJECT_DISCOVERY_DESTINATION_ROOT = '.cursor/skills';
const CODEX_PROJECT_DISCOVERY_ADAPTER_ID = 'codex-project-discovery';
const CODEX_PROJECT_DISCOVERY_ADAPTER_VERSION = '1.0.0';
const CODEX_PROJECT_DISCOVERY_DESTINATION_ROOT = '.codex/skills';
const CURSOR_PROJECT_PROBE_PRODUCER = 'consumer-platform-probe';
const CURSOR_PROJECT_PROBE_ADAPTER = Object.freeze({ id: CURSOR_PROJECT_DISCOVERY_ADAPTER_ID, version: CURSOR_PROJECT_DISCOVERY_ADAPTER_VERSION });
const CURSOR_PROJECT_PROBE_CLAIMS = Object.freeze(['project-artifact-structure', 'cursor-project-discovery', 'consumer-route']);
const CURSOR_PROJECT_PROBE_SURFACE = 'cursor-project';
const CODEX_PROJECT_PROBE_PRODUCER = 'consumer-platform-probe';
const CODEX_PROJECT_PROBE_ADAPTER = Object.freeze({ id: CODEX_PROJECT_DISCOVERY_ADAPTER_ID, version: CODEX_PROJECT_DISCOVERY_ADAPTER_VERSION });
const CODEX_PROJECT_PROBE_CLAIMS = Object.freeze(['project-artifact-structure', 'codex-project-discovery', 'consumer-route']);
const CODEX_PROJECT_PROBE_SURFACE = 'codex-project';

function adapterError(code, message, details = {}) {
  return Object.assign(new Error(message), {
    providerAdapterCode: code,
    projectionCode: code,
    projectionDetails: details,
  });
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function validateTransform(transform, hostId) {
  if (!isObject(transform) || !isNonEmptyString(transform.id) || !isNonEmptyString(transform.version)) {
    throw adapterError('INVALID_PROVIDER_TRANSFORM', `project Host '${hostId}' requires a transform id and version`, {
      details: { host: hostId, transform },
    });
  }
  if (hostId === 'agy' && transform.id !== AGY_DIRECT_FILE_TRANSFORM_ID) {
    throw adapterError(
      'INVALID_PROVIDER_TRANSFORM',
      `AGY project skill adapter must use transform '${AGY_DIRECT_FILE_TRANSFORM_ID}'`,
      { details: { host: hostId, transform } },
    );
  }
  return clone(transform);
}

function bindingValue(binding, hostId) {
  if (!isObject(binding)) {
    throw adapterError('INVALID_PROVIDER_BINDING', `project Host '${hostId}' binding must be an object`, {
      details: { host: hostId },
    });
  }
  const shape = binding.shape;
  const expectedShape = hostId === 'agy' ? DIRECT_FILE_SHAPE : DIRECTORY_SHAPE;
  if (shape !== expectedShape) {
    throw adapterError(
      'INCOMPATIBLE_PROVIDER_SHAPE',
      `${hostId === 'agy' ? 'AGY' : hostId} project skill adapter requires shape '${expectedShape}'`,
      { details: { host: hostId, expectedShape, actualShape: shape } },
    );
  }
  if (!isNonEmptyString(binding.surface)) {
    throw adapterError('INVALID_PROVIDER_BINDING', `project Host '${hostId}' binding is missing its surface`, {
      details: { host: hostId },
    });
  }
  const transform = validateTransform(binding.transform, hostId);
  return {
    host: hostId,
    surface: binding.surface,
    evidenceSource: binding.evidenceSource || binding.evidence_source || null,
    shape,
    kind: hostId === 'agy' ? DIRECT_FILE_KIND : DIRECTORY_KIND,
    transform,
  };
}

function safeProjectRelative(value, label) {
  if (!isNonEmptyString(value)
    || value.startsWith('/')
    || value.includes('\\')
    || value.includes('\0')
    || value.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    throw adapterError('UNSAFE_PROVIDER_REFERENCE', `${label} must be a normalized project-relative path`, {
      details: { path: value },
    });
  }
  return value;
}

function createProjectDiscoveryAdapter({
  id,
  version,
  entries = [],
  sourceRoot,
  destinationRoot,
  hostLabel,
  bindingShape = null,
} = {}) {
  safeProjectRelative(sourceRoot, `${hostLabel} shared source root`);
  safeProjectRelative(destinationRoot, `${hostLabel} discovery destination root`);
  if (sourceRoot === destinationRoot || sourceRoot.startsWith(`${destinationRoot}/`)) {
    throw adapterError('UNSAFE_PROVIDER_REFERENCE', `${hostLabel} discovery source and destination roots must be distinct`);
  }
  if (!Array.isArray(entries)) throw adapterError('INVALID_PROVIDER_OUTPUT', `${hostLabel} discovery entries must be an array`);
  const seenIds = new Set();
  const seenNames = new Set();
  const normalizedEntries = entries.map((entry) => {
    if (!isObject(entry) || !isNonEmptyString(entry.stableId) || !isNonEmptyString(entry.name)) {
      throw adapterError('INVALID_PROVIDER_OUTPUT', `${hostLabel} discovery entries require stableId and name`);
    }
    const stableId = entry.stableId.trim();
    const name = entry.name.trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      throw adapterError('UNSAFE_PROVIDER_REFERENCE', `${hostLabel} discovery skill name is unsafe: ${name}`);
    }
    if (seenIds.has(stableId) || seenNames.has(name)) {
      throw adapterError('DUPLICATE_PROVIDER_OUTPUT', `${hostLabel} discovery entry is duplicated: ${name}`);
    }
    seenIds.add(stableId);
    seenNames.add(name);
    const pathName = `${destinationRoot}/${name}`;
    const target = path.posix.relative(destinationRoot, `${sourceRoot}/${name}`);
    if (!target || path.posix.isAbsolute(target)
      || path.posix.normalize(path.posix.join(destinationRoot, target)) !== `${sourceRoot}/${name}`) {
      throw adapterError('UNSAFE_PROVIDER_REFERENCE', `${hostLabel} discovery target is unsafe: ${name}`);
    }
    return { stableId, name, path: pathName, target };
  }).sort((left, right) => left.name.localeCompare(right.name));
  const adapter = {
    id,
    version,
    kind: 'symlink',
    sourceRoot,
    destinationRoot,
    owner: 'dhpk.project-agent-projection',
    entries: normalizedEntries,
  };
  if (bindingShape) adapter.bindingShape = bindingShape;
  return adapter;
}

function createClaudeProjectDiscoveryAdapter({
  entries = [],
  sourceRoot = CLAUDE_PROJECT_DISCOVERY_SOURCE_ROOT,
  destinationRoot = CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT,
} = {}) {
  const adapter = createProjectDiscoveryAdapter({
    id: CLAUDE_PROJECT_DISCOVERY_ADAPTER_ID,
    version: CLAUDE_PROJECT_DISCOVERY_ADAPTER_VERSION,
    entries,
    sourceRoot,
    destinationRoot,
    hostLabel: 'Claude',
  });
  adapter.entries = claudeProjectBindingEntries(adapter.entries, entries);
  return adapter;
}

function nativeLinkBindingShape(requested, recorded) {
  return requested === DIRECT_SHAPE || recorded === DIRECT_SHAPE ? DIRECT_SHAPE : NATIVE_LINK_SHAPE;
}

function createNativeLinkDiscoveryAdapter({
  id,
  version,
  hostLabel,
  destinationRoot,
  entries = [],
  sourceRoot = CLAUDE_PROJECT_DISCOVERY_SOURCE_ROOT,
  bindingShape = NATIVE_LINK_SHAPE,
} = {}) {
  if (bindingShape !== NATIVE_LINK_SHAPE && bindingShape !== DIRECT_SHAPE) {
    throw adapterError(
      'INCOMPATIBLE_PROVIDER_SHAPE',
      `${hostLabel} project skill adapter requires bindingShape '${NATIVE_LINK_SHAPE}' or '${DIRECT_SHAPE}'`,
      { details: { bindingShape } },
    );
  }
  const adapter = createProjectDiscoveryAdapter({
    id,
    version,
    entries,
    sourceRoot,
    destinationRoot,
    hostLabel,
    bindingShape,
  });
  if (bindingShape === DIRECT_SHAPE) {
    adapter.kind = 'direct';
    adapter.entries = adapter.entries.map(({ stableId, name }) => ({ stableId, name }));
  }
  return adapter;
}

function createCursorProjectDiscoveryAdapter({
  entries = [],
  sourceRoot = CLAUDE_PROJECT_DISCOVERY_SOURCE_ROOT,
  destinationRoot = CURSOR_PROJECT_DISCOVERY_DESTINATION_ROOT,
  bindingShape = NATIVE_LINK_SHAPE,
} = {}) {
  return createNativeLinkDiscoveryAdapter({
    id: CURSOR_PROJECT_DISCOVERY_ADAPTER_ID,
    version: CURSOR_PROJECT_DISCOVERY_ADAPTER_VERSION,
    hostLabel: 'Cursor',
    destinationRoot,
    entries,
    sourceRoot,
    bindingShape,
  });
}

function createCodexProjectDiscoveryAdapter({
  entries = [],
  sourceRoot = CLAUDE_PROJECT_DISCOVERY_SOURCE_ROOT,
  destinationRoot = CODEX_PROJECT_DISCOVERY_DESTINATION_ROOT,
  bindingShape = NATIVE_LINK_SHAPE,
} = {}) {
  const adapter = createNativeLinkDiscoveryAdapter({
    id: CODEX_PROJECT_DISCOVERY_ADAPTER_ID,
    version: CODEX_PROJECT_DISCOVERY_ADAPTER_VERSION,
    hostLabel: 'Codex',
    destinationRoot,
    entries,
    sourceRoot,
    bindingShape,
  });
  adapter.entries = discoveryVisibleEntries(adapter.entries, entries);
  return adapter;
}

function createProjectAgentProviderAdapters(hostBindings = {}, {
  entries = [],
  claudeSourceRoot = CLAUDE_PROJECT_DISCOVERY_SOURCE_ROOT,
  portableSourceRoot = claudeSourceRoot,
  claudeDestinationRoot = CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT,
  cursorBindingShape = null,
  codexBindingShape = null,
} = {}) {
  if (!isObject(hostBindings)) {
    throw adapterError('INVALID_PROVIDER_BINDING', 'project Host bindings must be an object');
  }
  const hostIds = Object.keys(hostBindings).sort();
  if (hostIds.length === 0) {
    throw adapterError('INVALID_PROVIDER_BINDING', 'project projection requires at least one Host binding');
  }
  const unknown = hostIds.filter((hostId) => !HOST_IDS.includes(hostId));
  if (unknown.length > 0) {
    throw adapterError('INVALID_PROVIDER_BINDING', `project projection contains unsupported Host bindings: ${unknown.join(', ')}`, {
      details: { hosts: unknown },
    });
  }

  const normalized = Object.fromEntries(hostIds.map((hostId) => [hostId, bindingValue(hostBindings[hostId], hostId)]));
  if (normalized.claude) {
    normalized.claude.discovery = createClaudeProjectDiscoveryAdapter({
      entries: selectedAdapterEntries(entries, hostBindings.claude),
      sourceRoot: claudeSourceRoot,
      destinationRoot: claudeDestinationRoot,
    });
  }
  if (normalized.cursor) {
    const shape = nativeLinkBindingShape(
      cursorBindingShape,
      hostBindings.cursor && hostBindings.cursor.bindingShape,
    );
    normalized.cursor.discovery = createCursorProjectDiscoveryAdapter({
      entries: selectedAdapterEntries(entries, hostBindings.cursor),
      sourceRoot: portableSourceRoot,
      bindingShape: shape,
    });
  }
  if (normalized.codex) {
    const shape = nativeLinkBindingShape(
      codexBindingShape,
      hostBindings.codex && hostBindings.codex.bindingShape,
    );
    normalized.codex.discovery = createCodexProjectDiscoveryAdapter({
      entries: selectedAdapterEntries(entries, hostBindings.codex),
      sourceRoot: portableSourceRoot,
      bindingShape: shape,
    });
  }
  const directoryHosts = hostIds.filter((hostId) => normalized[hostId].kind === DIRECTORY_KIND);
  const directFileHosts = hostIds.filter((hostId) => normalized[hostId].kind === DIRECT_FILE_KIND);
  return {
    schema: PROJECT_AGENT_PROVIDER_ADAPTER_SCHEMA,
    version: PROJECT_AGENT_PROVIDER_ADAPTER_VERSION,
    forHost: normalized,
    directory: {
      kind: DIRECTORY_KIND,
      shape: DIRECTORY_SHAPE,
      hosts: directoryHosts,
      // Directory output is shared by Codex, Cursor, and any future Host
      // using the same Agent Skills contract. Host-specific binding transforms
      // remain in the receipt; this is the physical artifact transform.
      transform: clone(DIRECTORY_OUTPUT_TRANSFORM),
    },
    directFile: {
      kind: DIRECT_FILE_KIND,
      shape: DIRECT_FILE_SHAPE,
      hosts: directFileHosts,
      transform: directFileHosts.length > 0
        ? clone(normalized[directFileHosts[0]].transform)
        : null,
    },
  };
}

function isPassingAgyConsumerProbe(evidence, expected = null) {
  if (!isObject(evidence) || !isObject(expected)) return false;

  const layers = [evidence];
  if (isObject(evidence.surfaceEvidence)) layers.push(evidence.surfaceEvidence);
  if (Array.isArray(evidence.surfaceResults) && evidence.surfaceResults.length === 1 && isObject(evidence.surfaceResults[0])) {
    layers.push(evidence.surfaceResults[0]);
  }
  const readConsistent = (key, normalize = (value) => value) => {
    let found = false;
    let value;
    for (const layer of layers) {
      if (!Object.prototype.hasOwnProperty.call(layer, key)) continue;
      const candidate = normalize(layer[key]);
      if (!found) {
        found = true;
        value = candidate;
      } else if (candidate !== value) {
        return { found: true, consistent: false, value: null };
      }
    }
    return { found, consistent: true, value };
  };
  const normalizeFingerprint = (value) => {
    if (typeof value !== 'string') return value;
    return /^[a-f0-9]{64}$/i.test(value) ? `sha256:${value}` : value;
  };
  const sameSortedList = (left, right) => Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && new Set(left).size === left.length
    && left.slice().sort().every((value, index) => value === right.slice().sort()[index]);
  const expectedPlan = normalizeFingerprint(expected.planFingerprint);
  const expectedArtifact = normalizeFingerprint(expected.artifactFingerprint);
  const fingerprint = (value) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
  if (!fingerprint(expectedPlan) || !fingerprint(expectedArtifact)) return false;
  if (expected.producer !== AGY_PROJECT_PROBE_PRODUCER) return false;
  if (!isObject(expected.adapter)
    || expected.adapter.id !== AGY_PROJECT_PROBE_ADAPTER.id
    || expected.adapter.version !== AGY_PROJECT_PROBE_ADAPTER.version) return false;
  if (!sameSortedList(expected.checkedClaims, AGY_PROJECT_PROBE_CLAIMS)) return false;

  const stage = readConsistent('stage');
  const surface = readConsistent('surface');
  const status = readConsistent('status');
  const producer = readConsistent('producer');
  const plan = readConsistent('planFingerprint', normalizeFingerprint);
  const artifact = readConsistent('artifactFingerprint', normalizeFingerprint);
  const claims = readConsistent('checkedClaims', (value) => Array.isArray(value) ? value.slice().sort().join('\u0000') : value);
  const adapters = layers
    .filter((layer) => Object.prototype.hasOwnProperty.call(layer, 'adapter'))
    .map((layer) => layer.adapter);
  const adapterMatches = adapters.length > 0 && adapters.every((adapter) => isObject(adapter)
    && adapter.id === AGY_PROJECT_PROBE_ADAPTER.id
    && adapter.version === AGY_PROJECT_PROBE_ADAPTER.version);
  return stage.found && stage.consistent && stage.value === 'CONSUMER'
    && surface.found && surface.consistent && surface.value === 'agy-plugin'
    && status.found && status.consistent && status.value === 'PASS'
    && producer.found && producer.consistent && producer.value === expected.producer
    && plan.found && plan.consistent && fingerprint(plan.value) && plan.value === expectedPlan
    && artifact.found && artifact.consistent && fingerprint(artifact.value) && artifact.value === expectedArtifact
    && claims.found && claims.consistent && claims.value === AGY_PROJECT_PROBE_CLAIMS.slice().sort().join('\u0000')
    && adapterMatches;
}

function renderAgyDirectFile({ name, description, body, siblingPackage = null, consumerEvidence = null, consumerExpectation = null } = {}) {
  if (!isNonEmptyString(name) || !(typeof body === 'string' || Buffer.isBuffer(body)) || body.length === 0) {
    throw adapterError('INVALID_PROVIDER_OUTPUT', 'AGY direct-file rendering requires a name and body');
  }
  if (!siblingPackage) return { resolution: 'self-contained', content: body };
  if (!isNonEmptyString(siblingPackage) || siblingPackage.includes('\\') || siblingPackage.startsWith('/') || siblingPackage.includes('..')) {
    throw adapterError('UNSAFE_PROVIDER_REFERENCE', 'AGY sibling package reference must be a safe relative path');
  }
  if (!isPassingAgyConsumerProbe(consumerEvidence, consumerExpectation)) {
    throw adapterError(
      'AGY_SIBLING_UNVERIFIED',
      'AGY sibling package resolution requires a passing bounded consumer probe',
      { details: { siblingPackage } },
    );
  }
  const frontmatterDescription = isNonEmptyString(description) ? description : name;
  return {
    resolution: 'verified-sibling-package',
    content: [
      '---',
      `name: ${name}`,
      `description: ${JSON.stringify(frontmatterDescription)}`,
      '---',
      '',
      '# Generated Antigravity project adapter',
      '',
      `Read and follow the verified sibling package at \`${siblingPackage}\` from this project artifact.`,
      '',
    ].join('\n'),
  };
}

const HOST_PROBES = Object.freeze({
  cursor: Object.freeze({
    label: 'Cursor',
    envKey: 'DHPK_CURSOR_CONSUMER_EVIDENCE',
    producer: CURSOR_PROJECT_PROBE_PRODUCER,
    adapter: CURSOR_PROJECT_PROBE_ADAPTER,
    claims: CURSOR_PROJECT_PROBE_CLAIMS,
    surface: CURSOR_PROJECT_PROBE_SURFACE,
  }),
  codex: Object.freeze({
    label: 'Codex',
    envKey: 'DHPK_CODEX_CONSUMER_EVIDENCE',
    producer: CODEX_PROJECT_PROBE_PRODUCER,
    adapter: CODEX_PROJECT_PROBE_ADAPTER,
    claims: CODEX_PROJECT_PROBE_CLAIMS,
    surface: CODEX_PROJECT_PROBE_SURFACE,
  }),
});

function sameSortedList(left, right) {
  if (!(Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && new Set(left).size === left.length)) return false;
  const sortedRight = right.slice().sort();
  return left.slice().sort().every((value, index) => value === sortedRight[index]);
}

function probeSpec(host) {
  const spec = HOST_PROBES[host];
  if (!spec) throw new Error(`unsupported discovery Host: ${host}`);
  return spec;
}

function adapterMatches(adapter, spec) {
  return isObject(adapter)
    && adapter.id === spec.adapter.id
    && adapter.version === spec.adapter.version;
}

function normalizeHostConsumerEvidence(host, raw) {
  const spec = probeSpec(host);
  if (!isObject(raw)) throw new Error(`${spec.label} discovery consumer probe record is missing`);
  if (raw.stage !== 'CONSUMER') {
    throw new Error(`${spec.label} discovery consumer probe record is not a PASS record`);
  }
  return normalizeConsumerEvidence(raw);
}

function isPassingHostConsumerProbe(host, evidence) {
  const spec = probeSpec(host);
  if (!isObject(evidence) || evidence.stage !== 'CONSUMER') return false;
  if (evidence.producer !== spec.producer) return false;
  if (!adapterMatches(evidence.adapter, spec)) return false;
  if (!Array.isArray(evidence.surfaceResults) || evidence.surfaceResults.length !== 1) return false;
  const row = evidence.surfaceResults[0];
  if (!isObject(row) || row.surface !== spec.surface || row.status !== 'PASS') return false;
  if (row.producer && row.producer !== spec.producer) return false;
  if (!adapterMatches(row.adapter || evidence.adapter, spec)) return false;
  return sameSortedList(row.checkedClaims, spec.claims);
}

function classifyHostConsumerEvidence(host, raw) {
  const spec = probeSpec(host);
  if (raw == null) {
    if (host === 'codex') {
      return {
        bindingShape: DIRECT_SHAPE,
        reason: 'Codex discovers the Shared Project Projection directly (ADR-0042)',
      };
    }
    return {
      bindingShape: NATIVE_LINK_SHAPE,
      reason: `${spec.label} discovery consumer probe record is missing`,
    };
  }
  let evidence;
  try {
    evidence = normalizeHostConsumerEvidence(host, raw);
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    if (/stale/i.test(message)) {
      return {
        bindingShape: NATIVE_LINK_SHAPE,
        reason: `${spec.label} discovery consumer probe record is stale`,
      };
    }
    if (/not a PASS record/i.test(message)) {
      return {
        bindingShape: NATIVE_LINK_SHAPE,
        reason: `${spec.label} discovery consumer probe is not a PASS record`,
      };
    }
    return {
      bindingShape: NATIVE_LINK_SHAPE,
      reason: `${spec.label} discovery consumer probe record is unreadable`,
    };
  }
  if (isPassingHostConsumerProbe(host, evidence)) {
    return {
      bindingShape: DIRECT_SHAPE,
      reason: `${spec.label} discovery consumer probe PASS`,
    };
  }
  const status = evidence.surfaceResults && evidence.surfaceResults[0] && evidence.surfaceResults[0].status;
  if (status === 'FAIL') {
    return {
      bindingShape: NATIVE_LINK_SHAPE,
      reason: `${spec.label} discovery consumer probe failed`,
    };
  }
  return {
    bindingShape: NATIVE_LINK_SHAPE,
    reason: `${spec.label} discovery consumer probe is not a PASS record`,
  };
}

function loadHostConsumerEvidence(host, {
  consumerEvidence = null,
  consumerEvidencePath = null,
  env = process.env,
} = {}) {
  const spec = probeSpec(host);
  if (consumerEvidence != null) return consumerEvidence;
  const file = consumerEvidencePath || (env && env[spec.envKey]) || '';
  if (!file || typeof file !== 'string') return null;
  const resolved = path.resolve(file);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    throw new Error(`${spec.label} discovery consumer probe record is unreadable: ${error.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${spec.label} discovery consumer probe record must be a regular file`);
  }
  try {
    return JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new Error(`${spec.label} discovery consumer probe record is unreadable: ${error.message}`);
  }
}

function classifyHostBinding(host, options = {}) {
  try {
    return classifyHostConsumerEvidence(host, loadHostConsumerEvidence(host, options));
  } catch (error) {
    return {
      bindingShape: NATIVE_LINK_SHAPE,
      reason: String(error && error.message ? error.message : error),
    };
  }
}

function isPassingCursorConsumerProbe(evidence) {
  return isPassingHostConsumerProbe('cursor', evidence);
}

function classifyCursorConsumerEvidence(raw) {
  return classifyHostConsumerEvidence('cursor', raw);
}

function loadCursorConsumerEvidence(options = {}) {
  return loadHostConsumerEvidence('cursor', options);
}

function classifyCursorHostBinding(options = {}) {
  return classifyHostBinding('cursor', options);
}

function classifyCodexConsumerEvidence(raw) {
  return classifyHostConsumerEvidence('codex', raw);
}

function loadCodexConsumerEvidence(options = {}) {
  return loadHostConsumerEvidence('codex', options);
}

function classifyCodexHostBinding(options = {}) {
  return classifyHostBinding('codex', options);
}

const NATIVE_SHARED_SKILL_HOSTS = Object.freeze(['codex', 'cursor']);

function readInventory(sourceRoot) {
  const inventoryPath = path.join(sourceRoot, 'manifests', 'distribution-inventory.json');
  if (!fs.existsSync(inventoryPath)) {
    throw new Error(`distribution inventory not found: ${inventoryPath}`);
  }
  return JSON.parse(fs.readFileSync(inventoryPath, 'utf8'));
}

function uniqueIds(values) {
  if (!Array.isArray(values) || values.length === 0
    || values.some((id) => typeof id !== 'string' || id.trim() === '')) {
    throw new Error('selectedStableIds must be a unique non-empty string array');
  }
  const selected = [...new Set(values.map((id) => id.trim()))];
  if (selected.length !== values.length) {
    throw new Error('selectedStableIds must be a unique non-empty string array');
  }
  return selected;
}

function qualifySkillIds(ids, inventory) {
  const skillIds = new Set((inventory.skills || []).map((entry) => entry.id));
  const moduleIds = new Set((inventory.modules || []).map((entry) => entry.id));
  return uniqueSorted(ids).map((id) => skillIds.has(id) && moduleIds.has(id) ? `skill:${id}` : id);
}

function syncHostSkillBindings({
  sourceRoot,
  projectRoot,
  inventory,
  host = 'cursor',
  selectedStableIds,
  declaredSelection = true,
  update = false,
  consumerEvidence = null,
  consumerEvidencePath = null,
  claudeProvision,
  env = process.env,
  hold = null,
  journal = null,
} = {}) {
  refuseHold(hold);
  if (!sourceRoot || !projectRoot) throw new Error('sourceRoot and projectRoot are required');
  if (!NATIVE_SHARED_SKILL_HOSTS.includes(host)) {
    throw new Error(`unsupported native shared-skill Host: ${host}`);
  }
  const thisIds = uniqueIds(selectedStableIds);
  const { inspectHostBindingReceipt, materializeRelocatableAgentsSkillsProjection } = require('./project-agent-projection-publisher');
  const { receipt: previous } = inspectHostBindingReceipt({ projectRoot });
  const preserveHostBindings = {};
  const preserveBindingPaths = {};
  const otherIds = [];
  const previousBindings = previous && previous.hostBindings && typeof previous.hostBindings === 'object'
    && !Array.isArray(previous.hostBindings)
    ? previous.hostBindings
    : {};
  const resolvedInventory = inventory || readInventory(sourceRoot);
  const { retiredIds, retiredNames } = retiredState(previous, previousBindings, resolvedInventory);
  for (const other of Object.keys(previousBindings)) {
    if (other === host) continue;
    const pruned = pruneRetiredHostBinding(previousBindings[other], retiredIds, retiredNames);
    preserveHostBindings[other] = pruned.binding;
    otherIds.push(...boundStableIds(pruned.binding));
    if (previous.bindingPaths && Array.isArray(previous.bindingPaths[other])) {
      preserveBindingPaths[other] = previous.bindingPaths[other]
        .filter((entry) => !entry || !pruned.retiredPaths.has(entry.path));
    }
  }
  const unionIds = qualifySkillIds([...thisIds, ...otherIds], resolvedInventory);
  const requestedHosts = uniqueSorted([host, ...Object.keys(preserveHostBindings)]);
  const hostSelections = { [host]: thisIds };
  for (const other of Object.keys(preserveHostBindings)) {
    hostSelections[other] = boundStableIds(preserveHostBindings[other]);
  }
  const classified = classifyHostBinding(host, {
    consumerEvidence,
    consumerEvidencePath,
    env,
  });
  const cursorBinding = host === 'cursor' ? classified : null;
  const codexBinding = host === 'codex' ? classified : null;
  return materializeRelocatableAgentsSkillsProjection({
    sourceRoot,
    projectRoot,
    inventory: resolvedInventory,
    profileId: 'portable-core',
    requestedHosts,
    selectedStableIds: unionIds,
    declaredSelection,
    allowCanonicalChanges: update,
    cursorBinding,
    codexBinding,
    claudePluginProvision: claudeProvision,
    hostSelections,
    preserveHostBindings,
    preserveBindingPaths,
    journal,
  });
}

// A caller written for 0.72/0.73 may still ask for a held publication. It is refused
// before anything is read or written, as the Publisher refuses it.
function refuseHold(hold) {
  if (hold === null || hold === undefined) return;
  const error = new Error('a held project projection publication is no longer produced; the installer records into its Projection Journal instead');
  error.projectionCode = 'INVALID_HOLD';
  throw error;
}

function throwIfUninstallFailed(result) {
  if (result && result.ok === false) {
    const detail = result.error && result.error.message
      ? result.error.message
      : 'shared projection uninstall failed';
    throw Object.assign(new Error(detail), {
      projectionCode: result.error?.code,
      projectionDetails: { paths: result.preservedPaths || [] },
    });
  }
  return result;
}

function retiredState(previous, previousBindings, resolvedInventory) {
  const currentIds = new Set([
    ...(Array.isArray(resolvedInventory.skills) ? resolvedInventory.skills : []),
    ...(Array.isArray(resolvedInventory.modules) ? resolvedInventory.modules : []),
  ].map((entry) => entry && entry.id).filter((id) => typeof id === 'string'));
  const originalEntries = previous && Array.isArray(previous.entries) ? previous.entries : [];
  const originalIds = [
    ...(previous && Array.isArray(previous.selectedIds) ? previous.selectedIds : []),
    ...(previous && Array.isArray(previous.emittedIds) ? previous.emittedIds : []),
    ...originalEntries.map((entry) => entry && entry.stableId),
    ...Object.values(previousBindings).flatMap((binding) => [
      ...(binding && Array.isArray(binding.selectedStableIds) ? binding.selectedStableIds : []),
      ...(binding && Array.isArray(binding.emittedStableIds) ? binding.emittedStableIds : []),
      ...(binding && Array.isArray(binding.bindings) ? binding.bindings.map((entry) => entry && entry.stableId) : []),
    ]),
  ];
  const retiredIds = new Set(originalIds.filter((id) => typeof id === 'string' && !currentIds.has(id)));
  const retiredNames = originalEntries.filter((entry) => entry && retiredIds.has(entry.stableId))
    .map((entry) => entry.name).filter((name) => typeof name === 'string');
  return { retiredIds, retiredNames };
}

function pruneRetiredHostBinding(binding, retiredIds, retiredNames) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
    return { binding, retiredPaths: new Set() };
  }
  const next = { ...binding };
  for (const field of ['selectedStableIds', 'emittedStableIds']) {
    if (Array.isArray(binding[field])) {
      next[field] = binding[field].filter((id) => !retiredIds.has(id));
    }
  }
  const retiredPaths = new Set();
  const destinationRoot = binding.discovery && binding.discovery.destinationRoot;
  if (typeof destinationRoot === 'string') {
    for (const name of retiredNames) {
      retiredPaths.add(`${destinationRoot}/${name}`);
      retiredPaths.add(`${destinationRoot}/${name}.md`);
    }
  }
  if (Array.isArray(binding.bindings)) {
    for (const entry of binding.bindings) {
      if (entry && retiredIds.has(entry.stableId) && typeof entry.path === 'string') {
        retiredPaths.add(entry.path);
      }
    }
    next.bindings = binding.bindings.filter((entry) => !entry || !retiredIds.has(entry.stableId));
  }
  if (binding.discovery && typeof binding.discovery === 'object' && !Array.isArray(binding.discovery)) {
    next.discovery = { ...binding.discovery };
    if (Array.isArray(binding.discovery.paths)) {
      next.discovery.paths = binding.discovery.paths.filter((entryPath) => !retiredPaths.has(entryPath));
    }
  }
  return { binding: next, retiredPaths };
}

function compileRetirementGuard(inventory, profileId, requestedHosts) {
  const { compileProjectAgentProjection } = require('./project-agent-projection-plan');
  const result = compileProjectAgentProjection({
    inventory,
    profileId,
    requestedHosts,
    declaredSelection: true,
  });
  if (result.ok) return;
  const error = new Error(result.error.message);
  error.projectionCode = result.error.code;
  error.projectionDetails = result.error.details || {};
  throw error;
}

function unbindHostSkills({
  sourceRoot,
  projectRoot,
  inventory,
  host = 'cursor',
  hold = null,
  journal = null,
} = {}) {
  refuseHold(hold);
  if (!sourceRoot || !projectRoot) throw new Error('sourceRoot and projectRoot are required');
  if (!NATIVE_SHARED_SKILL_HOSTS.includes(host)) {
    throw new Error(`unsupported native shared-skill Host: ${host}`);
  }
  const { inspectHostBindingReceipt, materializeRelocatableAgentsSkillsProjection, uninstallAgentsSkillsProjection } = require('./project-agent-projection-publisher');
  const { receipt: previous, present } = inspectHostBindingReceipt({ projectRoot });
  if (!previous) {
    if (!present) {
      return { ok: true, state: 'ABSENT', removedPaths: [], preservedPaths: [], projectRoot };
    }
    // A present receipt that this lenient reader cannot use is not absence.
    // The strict projection uninstaller reports INVALID_RECEIPT and keeps files.
    return uninstallAgentsSkillsProjection({
      sourceRoot,
      projectRoot,
      inventory: inventory || readInventory(sourceRoot),
      journal,
    });
  }
  const previousBindings = previous.hostBindings && typeof previous.hostBindings === 'object'
    && !Array.isArray(previous.hostBindings)
    ? previous.hostBindings
    : {};
  const remainingHosts = uniqueSorted(Object.keys(previousBindings).filter((other) => other !== host));
  const resolvedInventory = inventory || readInventory(sourceRoot);
  if (remainingHosts.length === 0) {
    return throwIfUninstallFailed(uninstallAgentsSkillsProjection({
      sourceRoot,
      projectRoot,
      inventory: resolvedInventory,
      journal,
    }));
  }
  const profileId = previous.profileId || 'portable-core';
  compileRetirementGuard(resolvedInventory, profileId, remainingHosts);
  const { retiredIds, retiredNames } = retiredState(previous, previousBindings, resolvedInventory);
  const preserveHostBindings = {};
  const preserveBindingPaths = {};
  const remainingIds = [];
  const hostSelections = {};
  for (const other of remainingHosts) {
    const pruned = pruneRetiredHostBinding(previousBindings[other], retiredIds, retiredNames);
    preserveHostBindings[other] = pruned.binding;
    const ids = boundStableIds(preserveHostBindings[other]);
    remainingIds.push(...ids);
    hostSelections[other] = ids;
    if (previous.bindingPaths && Array.isArray(previous.bindingPaths[other])) {
      preserveBindingPaths[other] = previous.bindingPaths[other]
        .filter((entry) => !entry || !pruned.retiredPaths.has(entry.path));
    }
  }
  const unionIds = qualifySkillIds(remainingIds, resolvedInventory);
  if (unionIds.length === 0) {
    return throwIfUninstallFailed(uninstallAgentsSkillsProjection({
      sourceRoot,
      projectRoot,
      inventory: resolvedInventory,
      journal,
    }));
  }
  const published = materializeRelocatableAgentsSkillsProjection({
    sourceRoot,
    projectRoot,
    inventory: resolvedInventory,
    profileId,
    requestedHosts: remainingHosts,
    selectedStableIds: unionIds,
    declaredSelection: true,
    allowCanonicalChanges: true,
    hostSelections,
    preserveHostBindings,
    preserveBindingPaths,
    journal,
  });
  return { ok: true, ...published };
}

// Explicit recovery (ADR-0033). A journal a 0.72/0.73 installer left held, or
// any other format this release does not read, blocks without changing files
// and names the release line that can recover it.
function recoverSharedProjection({ projectRoot } = {}) {
  const { recoverAgentsSkillsProjection } = require('./project-agent-projection-publisher');
  if (!projectRoot) throw new Error('projectRoot is required');
  try {
    const recovered = recoverAgentsSkillsProjection({ projectRoot });
    return { ok: true, state: recovered.recovered ? 'RECOVERED' : 'ABSENT' };
  } catch (error) {
    const code = error.projectionCode || 'RECOVERY_FAILED';
    return { ok: false, state: 'BLOCKED', code, message: error.message };
  }
}

const INSTALLER_HOSTS = Object.freeze(['.codex', '.cursor']);
const HOST_JOURNAL_PHASES = Object.freeze(['committed', 'rolled_back', 'active', 'rollback_incomplete']);
const JOURNAL_NAME = /^\.dhpk-transaction-(\d{8}T\d{6}Z-\d+)\.json$/;

function inspectLegacyHostJournals(projectRoot, installerHosts = INSTALLER_HOSTS) {
  const found = [];
  for (const hostRoot of installerHosts) {
    const directory = path.join(projectRoot, hostRoot);
    const stat = lstatOrNull(directory);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
    let names;
    try {
      names = fs.readdirSync(directory);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names.sort()) {
      const match = JOURNAL_NAME.exec(name);
      if (!match) continue;
      const journalPath = path.join(directory, name);
      let phase;
      let journalVersion = null;
      let error = null;
      try {
        const fd = fs.openSync(journalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          if (!fs.fstatSync(fd).isFile()) throw new Error('journal is not a regular file');
          const document = JSON.parse(fs.readFileSync(fd, 'utf8'));
          phase = document.phase;
          journalVersion = typeof document.plugin_version === 'string' ? document.plugin_version : null;
        } finally {
          fs.closeSync(fd);
        }
        // A phase this release cannot classify is not a finished journal: block, never all-clear.
        if (!HOST_JOURNAL_PHASES.includes(phase)) {
          error = `unsupported phase: ${JSON.stringify(phase === undefined ? null : phase)}`;
          phase = 'unreadable';
        }
      } catch (readError) {
        phase = 'unreadable';
        error = readError.message;
      }
      if (phase === 'active' || phase === 'rollback_incomplete') {
        found.push({ host: hostRoot, run: match[1], phase, journalPath, journalVersion, code: 'LEGACY_HOST_JOURNAL', action: `recover it with dhpk ${LEGACY_JOURNAL_RECOVERY_RELEASE} --recover` });
      } else if (phase === 'unreadable') {
        // No release can replay a journal it cannot read; say so instead of suggesting it.
        found.push({ host: hostRoot, run: match[1], phase, journalPath, journalVersion, error, action: 'inspect or restore this journal by hand; the installer cannot replay it' });
      }
    }
  }
  return found;
}

/**
 * @param {string} projectRoot
 * @param {{ surface?: string, recoverCommand?: string, mode?: string, skillIds?: string[] }} [options]
 */
function inspectSharedProjectionBlockers(projectRoot, { surface = 'codex-sync', recoverCommand = 'dhpk-install --recover', mode, skillIds } = {}) {
  const { inspectProjectProjectionBoundaries } = require('./project-agent-projection-publisher');
  const projectArg = `--project-root ${planBoundary.shellWord(projectRoot)}`;
  const versionBoundary = () => planBoundary.versionBoundaryRemediation({
    surface,
    projectRoot,
    mode,
    skillIds,
    uninstallCommand: `dhpk-install ${surface} uninstall ${projectArg}`,
  });
  return inspectProjectProjectionBoundaries({ projectRoot }).map((finding) => {
    const base = { message: `${finding.path}: ${finding.message}`, affectedPaths: [finding.path] };
    const receiptVersion = finding.generatorVersion || finding.sourceVersion || null;
    switch (finding.kind) {
      case 'journal-held':
        return planBoundary.blocker({ ...base, reasonCode: 'HELD_PROJECTION_JOURNAL', journalVersion: finding.schema,
          remediation: planBoundary.transitionRecoverRemediation({ transitionVersion: finding.recoveryRelease, recoverCommand }) });
      case 'journal-schema':
        return planBoundary.blocker({ ...base, reasonCode: 'UNSUPPORTED_PROJECTION_TRANSACTION', journalVersion: finding.schema,
          remediation: finding.recoveryRelease
            ? planBoundary.transitionRecoverRemediation({ transitionVersion: finding.recoveryRelease, recoverCommand })
            : planBoundary.manualRemediation(`Inspect ${finding.path}; no release recovers this schema.`) });
      case 'receipt-fingerprint-missing':
        return planBoundary.blocker({ ...base, reasonCode: 'MISSING_FINGERPRINT_ALGORITHM', receiptVersion, remediation: versionBoundary() });
      case 'receipt-fingerprint-unsupported':
        return planBoundary.blocker({ ...base, reasonCode: 'UNSUPPORTED_FINGERPRINT_ALGORITHM', receiptVersion, remediation: versionBoundary() });
      case 'receipt-generator-superseded':
        return planBoundary.blocker({ ...base, reasonCode: 'SUPERSEDED_GENERATOR_VERSION', receiptVersion, remediation: versionBoundary() });
      case 'managed-content-missing':
      case 'managed-content-changed':
        return planBoundary.blocker({
          ...base,
          reasonCode: finding.code,
          affectedPaths: Array.isArray(finding.paths) && finding.paths.length > 0 ? finding.paths : base.affectedPaths,
          remediation: planBoundary.managedContentRemediation(finding.code),
        });
      default:
        return planBoundary.blocker({ ...base, reasonCode: finding.kind === 'receipt-unreadable' ? 'INVALID_SHARED_PROJECTION_RECEIPT' : 'UNSAFE_SHARED_PROJECTION',
          remediation: planBoundary.manualRemediation(`Inspect ${finding.path}; this release cannot read it.`) });
    }
  });
}

/**
 * @param {{ projectRoot?: string, installerHosts?: readonly string[], surface?: string, mode?: string, skillIds?: string[] }} [options]
 */
function inspectProjectionBlockers({ projectRoot, installerHosts = INSTALLER_HOSTS, surface, mode, skillIds } = {}) {
  const legacyHostJournals = inspectLegacyHostJournals(projectRoot, installerHosts);
  const legacyBlockers = legacyHostJournals.map((journal) => {
    const relative = path.relative(projectRoot, journal.journalPath).split(path.sep).join('/');
    return planBoundary.blocker({
      reasonCode: 'LEGACY_HOST_JOURNAL',
      journalVersion: journal.journalVersion,
      message: `${relative}: ${surface || journal.host} transaction ${journal.run} is ${journal.phase}`,
      affectedPaths: [relative],
      remediation: journal.phase === 'unreadable'
        ? planBoundary.manualRemediation(journal.action)
        : planBoundary.transitionRecoverRemediation({
          transitionVersion: LEGACY_JOURNAL_RECOVERY_RELEASE,
          recoverCommand: 'dhpk-install --recover',
        }),
    });
  });
  const sharedOptions = { mode, skillIds };
  if (typeof surface === 'string' && surface.length > 0) sharedOptions.surface = surface;
  return { blockers: [...legacyBlockers, ...inspectSharedProjectionBlockers(projectRoot, sharedOptions)], legacyHostJournals };
}

function ownedNativeBindingLinks({ projectRoot, host, destinationRoot }) {
  const { inspectHostBindingReceipt } = require('./project-agent-projection-publisher');
  const { receipt } = inspectHostBindingReceipt({ projectRoot });
  const bindings = receipt && receipt.bindingPaths && receipt.bindingPaths[host];
  if (!Array.isArray(bindings)) return [];
  return bindings.flatMap((entry) => {
    if (!entry || typeof entry.path !== 'string') return [];
    const name = entry.path.split('/').pop();
    const relative = `skills/${name}`;
    const target = `../../.agents/skills/${name}`;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
      || entry.path !== `${destinationRoot}/${relative}` || entry.target !== target) return [];
    return [{ relative, target }];
  });
}

module.exports = {
  inspectLegacyHostJournals,
  DIRECT_SHAPE,
  NATIVE_LINK_SHAPE,
  uniqueSorted,
  boundStableIds,
  selectedAdapterEntries,
  discoveryVisibleEntries,
  claudeProjectBindingEntries,
  planClaudePluginWithdrawals,
  validateClaudePluginProvision,
  applyHostSelections,
  restorePreservedHostBindings,
  stampDiscoveryHost,
  validateReceiptBindingState,
  validateReceiptBindings,
  validateLegacyUnboundFlag,
  PROJECT_AGENT_PROVIDER_ADAPTER_SCHEMA,
  PROJECT_AGENT_PROVIDER_ADAPTER_VERSION,
  DIRECTORY_SHAPE,
  DIRECT_FILE_SHAPE,
  DIRECTORY_KIND,
  DIRECT_FILE_KIND,
  AGY_DIRECT_FILE_TRANSFORM_ID,
  DIRECTORY_OUTPUT_TRANSFORM,
  AGY_PROJECT_PROBE_PRODUCER,
  AGY_PROJECT_PROBE_ADAPTER,
  AGY_PROJECT_PROBE_CLAIMS,
  CLAUDE_PROJECT_DISCOVERY_ADAPTER_ID,
  CLAUDE_PROJECT_DISCOVERY_ADAPTER_VERSION,
  CLAUDE_PROJECT_DISCOVERY_SOURCE_ROOT,
  CLAUDE_PROJECT_DISCOVERY_DESTINATION_ROOT,
  CURSOR_PROJECT_DISCOVERY_ADAPTER_ID,
  CURSOR_PROJECT_DISCOVERY_ADAPTER_VERSION,
  CURSOR_PROJECT_DISCOVERY_DESTINATION_ROOT,
  CODEX_PROJECT_DISCOVERY_ADAPTER_ID,
  CODEX_PROJECT_DISCOVERY_ADAPTER_VERSION,
  CODEX_PROJECT_DISCOVERY_DESTINATION_ROOT,
  CURSOR_PROJECT_PROBE_PRODUCER,
  CURSOR_PROJECT_PROBE_ADAPTER,
  CURSOR_PROJECT_PROBE_CLAIMS,
  CURSOR_PROJECT_PROBE_SURFACE,
  CODEX_PROJECT_PROBE_PRODUCER,
  CODEX_PROJECT_PROBE_ADAPTER,
  CODEX_PROJECT_PROBE_CLAIMS,
  CODEX_PROJECT_PROBE_SURFACE,
  createClaudeProjectDiscoveryAdapter,
  createCursorProjectDiscoveryAdapter,
  createCodexProjectDiscoveryAdapter,
  createProjectAgentProviderAdapters,
  isPassingAgyConsumerProbe,
  renderAgyDirectFile,
  isPassingCursorConsumerProbe,
  classifyCursorConsumerEvidence,
  classifyCursorHostBinding,
  loadCursorConsumerEvidence,
  classifyCodexConsumerEvidence,
  classifyCodexHostBinding,
  loadCodexConsumerEvidence,
  classifyHostBinding,
  recoverSharedProjection,
  NATIVE_SHARED_SKILL_HOSTS,
  syncHostSkillBindings,
  unbindHostSkills,
  inspectProjectionBlockers,
  inspectSharedProjectionBlockers,
  ownedNativeBindingLinks,
};
