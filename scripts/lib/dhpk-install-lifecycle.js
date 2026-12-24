'use strict';

// Lifecycle orchestration deliberately reuses the projection contracts. It is
// read-only until a surface adapter is characterized for ArtifactStore writes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { sha256Hex } = require('./content-fingerprint');
const { compileDistribution } = require('./distribution-compiler');
const { createEvidenceResult, VERDICTS } = require('./distribution-projection-contract');
const { resolveCapabilitySelection } = require('./capability-bundle-selection');
const { CODEX_PLUGIN_LIST_ARGS } = require('./host-observation');
const { withProjectCopy } = require('./project-sync-copy');
const { projectSyncCommand, shellWord } = require('./project-sync-command');
const {
  KEPT_ACTIONS, retiredRoute, retirementRemediation, nativeRemediation, agyUninstallRemediation,
} = require('./retired-install-routes');
const planBoundary = require('./plan-boundary-envelope');
const { customAgyRoots, resolveAgyInstallRoot } = require('./agy-plugin-install');
const { retiredProjectSync } = require('./install-adapters/project-sync');
const { inspectStatus, listSurfaceResetCaches } = require('./dhpk-install-status');
const { consumerVerifyReport, PROJECT_SURFACES, ALL_SURFACES } = require('./dhpk-install-consumer-verify');
const { runConsumerProbes } = require('./dhpk-install-consumer-probe');
const {
  AGY_BLOCKED_CLASSIFICATIONS,CACHE_OWNER_BY_SURFACE, cursorCachePurgeNote, cursorPackageAction,
} = require('./dhpk-install-status-remediation');
const { inspectProjectSyncReceipts } = require('./install-adapters/project-sync-receipts');
const { readPackageSourceVersion } = require('./install-history');
const { onDemandPackageDir } = require('./on-demand-packages');
const {
  commandFailureReason, updateClaudeSurface, staleCopyBlocker,
} = require('./dhpk-install-claude-update');

const SURFACES = Object.freeze(['claude', 'codex-sync', 'codex-native', 'agent-plugin', 'cursor', 'agy-plugin']);
const { installation_contract: contract } = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', '..', 'manifests', 'distribution-inventory.json'), 'utf8',
));
const ACTIONS = Object.freeze(contract.operations);
const SCOPES = Object.freeze(['project', 'user', 'local']);
const MODES = Object.freeze(['auto', 'copy', 'symlink', 'client-managed']);
const AGENT_PROFILES = Object.freeze(['core', 'extended', 'full']);
const LIFECYCLE_VERDICTS = Object.freeze(['INSTALL_PASS', 'CONSUMER_BLOCKED', 'NOT_RUN', 'BLOCKED']);
const VALUE_OPTIONS = new Set(['--scope', '--mode', '--source', '--agent-profile', '--agent', '--project-root']);
const INSTALL_OPTIONS_HELP = [
  'options: --scope <project|user|local> --mode <auto|copy|symlink|client-managed> --project-root <dir> --source <source>',
  '         --skill <id> --standalone <id> --agent-profile <core|extended|full> --agent <id> --offline --strict --dry-run --yes --reset --purge --json --help',
].join('\n');
// A retired surface lists only its kept actions and the native route (ADR-0045).
function retiredHelp(surface) {
  const { hostName, steps } = retiredRoute(surface, 'install');
  if (!PROJECT_SYNC_HOSTS[surface]) return retiredPackageHelp(surface, hostName, steps);
  return [
    `usage: dhpk install ${surface} <uninstall|status> [--project-root <dir>] [--json]`,
    '       dhpk install --recover [--project-root <dir>] [--json]',
    `actions: ${KEPT_ACTIONS.join(' | ')}`,
    `The project sync of this surface is retired (ADR-0045). Use the native route of ${hostName}:`,
    ...steps.map((item) => `  ${item.command || item.summary}`),
    'options: --project-root <dir> --offline --strict --dry-run --yes --json --help',
    '',
  ].join('\n');
}

function retiredPackageHelp(surface, hostName, steps) {
  return [
    `usage: dhpk install ${surface} status [--project-root <dir>] [--offline] [--strict] [--json]`,
    'actions: status',
    `This surface is retired (ADR-0045). Use the native route of ${hostName}:`,
    ...steps.map((item) => `  ${item.command || item.summary}`),
    'options: --project-root <dir> --offline --strict --json --help',
    '',
  ].join('\n');
}
const CONSUMER_VERIFY_USAGE = 'dhpk install verify [--project-root <dir>] [--offline] [--strict] [--json] [--upgrade-plan] [--consumer-probe] [--expect-project-surfaces <list>]';
const CONSUMER_PROBE_HELP = '--consumer-probe runs one model canary per configured Host using the current login. '
  + 'Host CLIs run inside the project root and honour its hooks and MCP configuration, so use this flag only on trusted checkouts.';
const HELP = [
  'usage: dhpk install <surface> <action> [options]',
  '       dhpk install status --all [--project-root <dir>] [--offline] [--strict] [--json]',
  '       dhpk install update --all [--project-root <dir>] [--dry-run] [--yes] [--reset] [--purge] [--json]',
  '       update --all previews changes unless you pass --yes.',
  '       dhpk install <surface> update --reset [--purge] [--dry-run] [--yes] [--json]',
  `       ${CONSUMER_VERIFY_USAGE}`,
  '       dhpk install --recover [--project-root <dir>] [--json]',
  `surfaces: ${SURFACES.join(' | ')}`,
  `actions: ${ACTIONS.join(' | ')}`,
  'verify: <surface> verify is the plan and distribution check; dhpk-install verify is the consumer structural acceptance check',
  `        ${CONSUMER_PROBE_HELP}`,
  INSTALL_OPTIONS_HELP,
  '',
].join('\n');

function helpFor({ surface = null, action = null, recover = false, all = false } = {}) {
  if (recover) {
    return 'usage: dhpk install --recover [--project-root <dir>] [--json]\n'
      + 'options: --project-root <dir> --json --help\n';
  }
  if (!surface && action === 'verify') {
    return `usage: ${CONSUMER_VERIFY_USAGE}\n`
      + `options: --project-root <dir> --offline --strict --json --upgrade-plan --consumer-probe --expect-project-surfaces <${PROJECT_SURFACES.join(',')}> --help\n`
      + 'note: dhpk-install verify is the consumer structural acceptance check (<surface> verify is the plan and distribution check)\n'
      + '      --upgrade-plan previews upgrade steps from status without applying them.\n'
      + `      ${CONSUMER_PROBE_HELP}\n`
      + '      --strict is accepted for parity with status; verify fails on findings with or without it.\n';
  }
  if (!surface && action === 'update') {
    return 'usage: dhpk install update --all [--project-root <dir>] [--dry-run] [--yes] [--reset] [--purge] [--json]\n'
      + 'update --all previews changes unless you pass --yes.\n'
      + 'options: --all --project-root <dir> --dry-run --yes --reset --purge --json --help\n';
  }
  if (all || (!surface && action === 'status')) {
    return 'usage: dhpk install status --all [--project-root <dir>] [--offline] [--strict] [--json]\n'
      + 'options: --all --project-root <dir> --offline --strict --json --help\n';
  }
  if (!surface) return HELP;
  if (retiredRoute(surface, 'install')) return retiredHelp(surface);
  const { operations } = contract.surfaces[surface];
  const actions = Object.keys(operations).filter((name) => operations[name] === 'READ_ONLY');
  if (!action) {
    return `usage: dhpk install ${surface} <action> [options]\n`
      + `actions: ${actions.join(' | ')}\n`
      + (['claude', 'codex-native', 'agy-plugin'].includes(surface)
        ? `reset: dhpk install ${surface} update --reset [--purge] [--dry-run] [--yes]\n` : '')
      + `${INSTALL_OPTIONS_HELP}\n`;
  }
  return `usage: dhpk install ${surface} ${action} [options]\n`
    + `${INSTALL_OPTIONS_HELP}\n`;
}

function rejectLeadingOption(token, nextToken) {
  if (token === '--profile' || token.startsWith('--profile=')) {
    throw failure('--profile is no longer supported; the common collection is selected automatically');
  }
  const optionName = token.split('=')[0];
  if ((VALUE_OPTIONS.has(optionName) || optionName === '--skill' || optionName === '--standalone')
    && !token.includes('=')
    && (!nextToken || nextToken.startsWith('--') || nextToken === '-h')) {
    throw failure(`${optionName} requires a value`);
  }
  throw failure(`unknown option '${token}'`);
}

function validateTrailingHelpArgs(args) {
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') continue;
    if (arg.startsWith('-')) throw failure(`unknown option '${arg}'`);
    throw failure(`unexpected argument '${arg}'`);
  }
}

function failure(message, code = 'INVALID_ARGUMENT') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sourceSurface(surface) {
  return surface === 'claude' ? 'claude-core' : surface === 'cursor' ? 'cursor-plugin' : surface;
}

function defaultScope(surface) {
  if (surface === 'cursor' || surface === 'codex-sync') return 'project';
  if (surface === 'agy-plugin') return 'user';
  return null;
}

function validateResetFlags(request, { requireUpdateAction = false } = {}) {
  if (requireUpdateAction && (request.reset || request.purge) && request.action !== 'update') {
    throw failure('--reset and --purge are only valid with update');
  }
  if (request.purge && !request.reset) throw failure('--purge requires --reset');
  if (request.purge && !request.yes && !request.dryRun) throw failure('--purge requires --reset and --yes');
}

function parseAllUpdateRequest(rest) {
  let help = false;
  const request = {
    surface: null,
    all: true,
    action: 'update',
    scope: null,
    mode: 'auto',
    source: 'local',
    offline: false,
    strict: false,
    dryRun: false,
    yes: false,
    json: false,
    reset: false,
    purge: false,
  };
  let seenAll = false;
  for (let index = 0; index < rest.length; index += 1) {
    const option = rest[index];
    if (option === '--help' || option === '-h') help = true;
    else if (option === '--all') seenAll = true;
    else if (option === '--dry-run') request.dryRun = true;
    else if (option === '--yes') request.yes = true;
    else if (option === '--reset') request.reset = true;
    else if (option === '--purge') request.purge = true;
    else if (option === '--json') request.json = true;
    else if (option === '--project-root') {
      const value = rest[index + 1];
      if (!value || value.startsWith('--') || value === '-h') throw failure('--project-root requires a value');
      index += 1;
      request.projectRoot = value;
    } else if (option.startsWith('--project-root=')) {
      const value = option.slice('--project-root='.length);
      if (!value) throw failure('--project-root requires a value');
      request.projectRoot = value;
    } else throw failure(`unknown option '${option}'`);
  }
  if (help) return Object.freeze({ help: true, surface: null, action: 'update', all: true });
  if (!seenAll) throw failure('update without a surface requires --all (or specify a surface: dhpk-install <surface> update)');
  validateResetFlags(request);
  if (!request.yes && !request.reset) request.dryRun = true;
  return Object.freeze(request);
}

function parseAllStatusRequest(rest) {
  let help = false;
  const request = {
    surface: null,
    all: true,
    action: 'status',
    scope: null,
    mode: 'auto',
    source: 'local',
    offline: false,
    strict: false,
    dryRun: false,
    yes: false,
    json: false,
  };
  let seenAll = false;
  for (let index = 0; index < rest.length; index += 1) {
    const option = rest[index];
    if (option === '--help' || option === '-h') help = true;
    else if (option === '--all') seenAll = true;
    else if (option === '--offline') request.offline = true;
    else if (option === '--strict') request.strict = true;
    else if (option === '--json') request.json = true;
    else if (option === '--project-root' || option === '--scope') {
      const value = rest[index + 1];
      if (!value || value.startsWith('--') || value === '-h') throw failure(`${option} requires a value`);
      index += 1;
      if (option === '--project-root') request.projectRoot = value;
      else request.scope = value;
    } else if (option.startsWith('--project-root=')) {
      const value = option.slice('--project-root='.length);
      if (!value) throw failure('--project-root requires a value');
      request.projectRoot = value;
    } else throw failure(`unknown option '${option}'`);
  }
  if (request.scope && !SCOPES.includes(request.scope)) throw failure(`unsupported scope '${request.scope}'`);
  if (help) return Object.freeze({ help: true, surface: null, action: 'status', all: true });
  if (!seenAll) throw failure('status without a surface requires --all (or specify a surface: dhpk-install <surface> status)');
  return Object.freeze(request);
}

function parseExpectedProjectSurfaces(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    throw failure(`--expect-project-surfaces requires a non-empty comma-separated list (allowed: ${PROJECT_SURFACES.join(', ')})`);
  }
  const tokens = rawValue.split(',').map((item) => item.trim());
  if (tokens.some((item) => !item)) {
    throw failure(`--expect-project-surfaces must not contain empty surface names (allowed: ${PROJECT_SURFACES.join(', ')})`);
  }
  for (const name of tokens) {
    if (!PROJECT_SURFACES.includes(name)) {
      throw failure(`unknown project surface '${name}' in --expect-project-surfaces; allowed: ${PROJECT_SURFACES.join(', ')}`);
    }
  }
  return Object.freeze([...new Set(tokens)]);
}

function parseConsumerVerifyRequest(rest) {
  let help = false;
  const request = {
    surface: null,
    all: true,
    action: 'verify',
    scope: null,
    mode: 'auto',
    source: 'local',
    offline: false,
    strict: false,
    dryRun: false,
    yes: false,
    json: false,
    expectProjectSurfaces: Object.freeze([]),
  };
  for (let index = 0; index < rest.length; index += 1) {
    const option = rest[index];
    if (option === '--help' || option === '-h') help = true;
    else if (option === '--offline') request.offline = true;
    else if (option === '--strict') request.strict = true;
    else if (option === '--json') request.json = true;
    else if (option === '--upgrade-plan') request.upgradePlan = true;
    else if (option === '--consumer-probe') request.consumerProbe = true;
    else if (option === '--project-root' || option === '--expect-project-surfaces') {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith('--') || value === '-h') {
        throw failure(`${option} requires a value`);
      }
      index += 1;
      if (option === '--project-root') {
        if (!value) throw failure('--project-root requires a value');
        request.projectRoot = value;
      } else {
        request.expectProjectSurfaces = parseExpectedProjectSurfaces(value);
      }
    } else if (option.startsWith('--project-root=')) {
      const value = option.slice('--project-root='.length);
      if (!value) throw failure('--project-root requires a value');
      request.projectRoot = value;
    } else if (option.startsWith('--expect-project-surfaces=')) {
      const value = option.slice('--expect-project-surfaces='.length);
      request.expectProjectSurfaces = parseExpectedProjectSurfaces(value);
    } else {
      throw failure(`unknown option '${option}'`);
    }
  }
  if (help) return Object.freeze({ help: true, surface: null, action: 'verify', all: true });
  return Object.freeze(request);
}

function parseRequest(argv) {
  if (!Array.isArray(argv)) throw failure('usage: dhpk install <surface> <action> [options]');
  if (argv.length === 0) return Object.freeze({ help: true, surface: null, action: null });
  if (argv[0] === '--help' || argv[0] === '-h') {
    validateTrailingHelpArgs(argv.slice(1));
    return Object.freeze({ help: true, surface: null, action: null });
  }
  if (argv.includes('--recover')) {
    const { parseRecoverArgs } = require('./dhpk-install-recover');
    return Object.freeze({ ...parseRecoverArgs(argv), recover: true, action: 'recover', scope: 'project', surface: null });
  }
  if (argv[0] === 'status') return parseAllStatusRequest(argv.slice(1));
  if (argv[0] === 'update') return parseAllUpdateRequest(argv.slice(1));
  if (argv[0] === 'verify') return parseConsumerVerifyRequest(argv.slice(1));
  const [surface, action, ...rest] = argv;
  if (surface.startsWith('-')) rejectLeadingOption(surface, action);
  if (surface === 'codex') {
    throw failure("unknown surface 'codex'; use canonical surface 'codex-sync' or 'codex-native', or run 'dhpk-install status --all'");
  }
  if (!SURFACES.includes(surface)) throw failure(`unknown surface '${surface}'`);
  if (action === '--help' || action === '-h') {
    validateTrailingHelpArgs(rest);
    return Object.freeze({ help: true, surface, action: null });
  }
  if (!action) throw failure('usage: dhpk install <surface> <action> [options]');
  if (action.startsWith('-')) rejectLeadingOption(action, rest[0]);
  if (!Object.hasOwn(contract.surfaces[surface].operations, action) && !(action === 'recover' && PROJECT_SYNC_HOSTS[surface])) {
    throw failure(`unknown action '${action}'`);
  }
  let help = false;
  const request = {
    surface,
    action,
    scope: null,
    mode: 'auto',
    source: 'local',
    offline: false,
    strict: false,
    dryRun: false,
    yes: false,
    json: false,
    agentProfile: null,
    agents: [],
    skillIds: [],
    standaloneSkillIds: [],
    migrate: false,
    reset: false,
    purge: false,
  };
  let seenAll = false;
  for (let index = 0; index < rest.length; index += 1) {
    const option = rest[index];
    if (option === '--help' || option === '-h') help = true;
    else if (option === '--all') seenAll = true;
    else if (option === '--profile' || option.startsWith('--profile=')) {
      throw failure('--profile is no longer supported; the common collection is selected automatically');
    } else if (option === '--offline') request.offline = true;
    else if (option === '--strict') request.strict = true;
    else if (option === '--dry-run') request.dryRun = true;
    else if (option === '--migrate') request.migrate = true;
    else if (option === '--update') request.legacyUpdate = true;
    else if (option === '--yes') request.yes = true;
    else if (option === '--reset') request.reset = true;
    else if (option === '--purge') request.purge = true;
    else if (option === '--json') request.json = true;
    else if (VALUE_OPTIONS.has(option)) {
      const value = rest[index + 1];
      if (!value || value.startsWith('--') || value === '-h') throw failure(`${option} requires a value`);
      index += 1;
      if (option === '--project-root') request.projectRoot = value;
      else if (option === '--scope') request.scope = value;
      else if (option === '--mode') request.mode = value;
      else if (option === '--source') request.source = value;
      else if (option === '--agent-profile') request.agentProfile = value;
      else request.agents.push(value);
    } else if (option === '--skill') {
      const value = rest[index + 1];
      if (!value || value.startsWith('--') || value === '-h') throw failure(`${option} requires a value`);
      index += 1;
      request.skillIds.push(value);
    } else if (option.startsWith('--skill=')) {
      const value = option.slice('--skill='.length);
      if (!value) throw failure('--skill requires a value');
      request.skillIds.push(value);
    } else if (option === '--standalone') {
      const value = rest[index + 1];
      if (!value || value.startsWith('--') || value === '-h') throw failure('--standalone requires a value');
      index += 1;
      if (!request.standaloneSkillIds.includes(value)) request.standaloneSkillIds.push(value);
    } else if (option.startsWith('--standalone=')) {
      const value = option.slice('--standalone='.length);
      if (!value) throw failure('--standalone requires a value');
      if (!request.standaloneSkillIds.includes(value)) request.standaloneSkillIds.push(value);
    } else throw failure(`unknown option '${option}'`);
  }
  if (seenAll) throw failure(action === 'status' || action === 'update' ? '--all cannot be combined with a surface' : '--all is only valid with status or update');
  if (request.strict && action !== 'status') throw failure('--strict is only valid with status');
  if (request.standaloneSkillIds.length > 0 && request.skillIds.length > 0) {
    throw failure('--standalone cannot be combined with --skill');
  }
  if (action !== 'status') {
    request.scope = request.scope || defaultScope(surface);
    if (!request.scope && !help) throw failure(`--scope is required for '${surface}'`);
  }
  if ((request.migrate || request.legacyUpdate) && (!['codex-sync', 'cursor'].includes(surface) || action !== 'update')) {
    throw failure('--migrate and --update are only valid with codex-sync or cursor update');
  }
  validateResetFlags(request, { requireUpdateAction: true });
  if (action === 'recover' && request.dryRun) throw failure('--dry-run is not supported for recover');
  if (PROJECT_SYNC_HOSTS[surface] && ['install', 'update', 'uninstall', 'recover'].includes(action)) {
    if (action !== 'recover' && request.scope !== 'project') throw failure(`${surface} does not support scope '${request.scope}'. Use --scope project.`);
    if (request.skillIds.length && ['uninstall', 'recover'].includes(action)) throw failure(`--skill is not supported for ${surface} ${action}`);
    if (request.standaloneSkillIds.length) throw failure(`--standalone is not supported for ${surface} ${action}`);
    if (request.agents.length) throw failure(`--agent is not supported for ${surface} ${action}`);
    if (request.agentProfile && request.agentProfile !== 'core') throw failure(`--agent-profile is not supported for ${surface} ${action}`);
  }
  if (request.scope && !SCOPES.includes(request.scope)) throw failure(`unsupported scope '${request.scope}'`);
  if (!MODES.includes(request.mode)) throw failure(`unsupported mode '${request.mode}'`);
  if (typeof request.source !== 'string' || request.source.length === 0) throw failure('source must be non-empty');
  if (surface === 'cursor') {
    request.agentProfile = request.agentProfile || 'core';
    if (!AGENT_PROFILES.includes(request.agentProfile)) throw failure(`unsupported Cursor agent profile '${request.agentProfile}'`);
    request.agents = [...new Set(request.agents)].sort();
  } else if (request.agentProfile || request.agents.length > 0) {
    throw failure('--agent-profile and --agent are only valid for cursor');
  }
  if (help) return Object.freeze({ help: true, surface, action });
  // Preserve repeated overlays so the centralized resolver can reject them
  // before planning or mutation instead of silently changing the request.
  request.skillIds = request.skillIds.slice().sort();
  request.standaloneSkillIds = request.standaloneSkillIds.slice().sort();
  const normalized = { ...request };
  if (!normalized.strict) delete normalized.strict;
  if (!normalized.migrate) delete normalized.migrate;
  if (!normalized.legacyUpdate) delete normalized.legacyUpdate;
  if (!normalized.reset) delete normalized.reset;
  if (!normalized.purge) delete normalized.purge;
  if (normalized.skillIds.length === 0) delete normalized.skillIds;
  else normalized.skillIds = Object.freeze(normalized.skillIds);
  if (normalized.standaloneSkillIds.length === 0) delete normalized.standaloneSkillIds;
  else normalized.standaloneSkillIds = Object.freeze(normalized.standaloneSkillIds);
  return Object.freeze(normalized);
}

function inventoryEntries(inventory, surface) {
  const ids = inventory && inventory.surface_membership && inventory.surface_membership[surface];
  const allEntries = [...(inventory && inventory.skills || []), ...(inventory && inventory.modules || [])];
  const byId = new Map(allEntries.map((entry) => [entry.id, entry]));
  let selected;
  if (Array.isArray(ids)) {
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length > 0) throw failure(`surface '${surface}' references unknown inventory IDs: ${missing.sort().join(', ')}`, 'DANGLING_SURFACE_MEMBERSHIP');
    selected = ids.map((id) => byId.get(id));
  } else {
    selected = allEntries.filter((entry) => Array.isArray(entry.surfaces) && entry.surfaces.includes(surface));
  }
  return selected.map((entry) => ({
    stableId: entry.id,
    source: entry.path,
    destination: entry.destination || entry.path,
    owner: surface,
    transform: entry.transform || { id: 'identity', version: '1' },
    symlinkPolicy: inventory.projection_contract && inventory.projection_contract.surfaces[surface]
      ? inventory.projection_contract.surfaces[surface].symlink_policy
      : 'forbid',
  }));
}

function inventoryFingerprint(inventory) {
  return sha256Hex(JSON.stringify(inventory));
}

function installationSurfaceContract(inventory, surface) {
  const contract = inventory && inventory.installation_contract;
  return contract && contract.surfaces && contract.surfaces[surface]
    ? contract.surfaces[surface]
    : {};
}

function compileLifecyclePlan(request, inventory, selectionConfig = {}) {
  const { profiles = null, moduleCatalog = null, sourceVersion = '0.0.0' } = selectionConfig;
  if (request.surface === 'cursor' && request.agents.length > 0) {
    return { ok: false, error: { code: 'UNSUPPORTED_AGENT_SELECTION', message: 'Cursor native agent selection is blocked until the inventory-owned agent profile contract is implemented' } };
  }
  const surface = sourceSurface(request.surface);
  let entries;
  try { entries = inventoryEntries(inventory, surface); } catch (error) {
    return { ok: false, error: { code: error.code || 'INVALID_INVENTORY', message: error.message } };
  }
  let profileSelection = null;
  const standaloneSkillIds = Array.isArray(request.standaloneSkillIds) ? request.standaloneSkillIds : [];
  if (profiles && moduleCatalog && inventory && inventory.profile_policy) {
    const standalone = standaloneSkillIds.length > 0;
    const selectedProfileId = standalone ? null : 'common';
    const skillIds = Array.isArray(request.skillIds) ? request.skillIds : [];
    const resolved = resolveCapabilitySelection({
      inventory,
      profiles,
      moduleCatalog,
      profileId: selectedProfileId,
      skillIds,
      standaloneSkillIds: standalone ? standaloneSkillIds : undefined,
      surface,
      sourceInputs: { request: { profileId: selectedProfileId, skillIds, standaloneSkillIds } },
      policyVersion: inventory.profile_policy.version,
    });
    if (!resolved.ok) return resolved;
    profileSelection = resolved.value;
  }
  let compiled;
  if (profileSelection) {
    compiled = compileDistribution({
      inventory,
      surface,
      profileSelection,
      compilerVersion: 'dhpk-install-lifecycle-v1',
      inventoryFingerprint: inventoryFingerprint(inventory),
      inputFingerprint: sha256Hex(JSON.stringify(request)),
    });
  } else {
    const normalized = compileDistribution({ inventory, surface });
    if (!normalized.ok) return normalized;
    compiled = compileDistribution({
      inventory,
      surface,
      entries,
      selectedStableIds: normalized.value.selectedStableIds,
      selectionPolicy: normalized.value.selectionPolicy,
      selectionEntries: entries,
      compilerVersion: 'dhpk-install-lifecycle-v1',
      inventoryFingerprint: inventoryFingerprint(inventory),
      inputFingerprint: sha256Hex(JSON.stringify(request)),
    });
  }
  if (!compiled.ok) return compiled;
  const surfaceContract = installationSurfaceContract(inventory, request.surface);
  const selectedIds = compiled.value.entries.map((entry) => entry.stableId);
  const inventoryDigest = inventoryFingerprint(inventory);
  const supportClosure = profileSelection && profileSelection.dependencyClosure
    ? profileSelection.dependencyClosure
    : { stableIds: selectedIds };
  const owner = surfaceContract.owner || compiled.value.entries[0] && compiled.value.entries[0].owner || request.surface;
  const planId = sha256Hex(JSON.stringify({
    schema: 'dhpk.installation-plan.v1',
    sourceVersion,
    source: request.source,
    surface: request.surface,
    scope: request.scope,
    mode: request.mode,
    distribution: compiled.value.planFingerprint,
  }));
  const rollbackIdentity = sha256Hex(JSON.stringify({
    surface: request.surface, scope: request.scope, owner, plan: planId,
  }));
  return {
    ok: true,
    value: Object.freeze({
      schema: 'dhpk.installation-plan.v1',
      id: planId,
      distribution: compiled.value,
      source: Object.freeze({ version: sourceVersion, source: request.source }),
      target: Object.freeze({ surface: request.surface, scope: request.scope, mode: request.mode }),
      selection: Object.freeze({
        profileId: profileSelection && profileSelection.profileId || null,
        selectedStableIds: Object.freeze(selectedIds.slice()),
        supportClosure,
      }),
      ownership: Object.freeze({ owner, roots: Object.freeze((surfaceContract.owned_roots || []).slice()) }),
      fingerprints: Object.freeze({ plan: planId, distribution: compiled.value.planFingerprint, inventory: inventoryDigest }),
      preview: Object.freeze({ mutation: false, entryCount: selectedIds.length }),
      backup: Object.freeze({ requiredBeforeWrite: true, strategy: surfaceContract.backup || 'adapter-owned' }),
      transaction: Object.freeze({ writer: surfaceContract.adapter || null, genericLifecycleMayWrite: false }),
      recovery: Object.freeze({ strategy: surfaceContract.recovery || 'adapter-owned', receiptRequired: true }),
      rollback: Object.freeze({ identity: rollbackIdentity, owner }),
      selectedIds,
      selectedNames: selectedIds,
      profileSelection,
      compatibilityState: profileSelection && profileSelection.preservedCompatibility ? 'compat-v1-preserved' : null,
    }),
  };
}

function createLifecycleResult({ lifecycleVerdict, request = null, plan = null, diagnostics = [], remediation = [] } = {}) {
  if (!LIFECYCLE_VERDICTS.includes(lifecycleVerdict)) throw failure(`unsupported lifecycle verdict '${lifecycleVerdict}'`, 'INVALID_LIFECYCLE_VERDICT');
  return Object.freeze({
    request,
    plan,
    lifecycle: Object.freeze({ verdict: lifecycleVerdict }),
    diagnostics: Object.freeze(diagnostics.slice()),
    remediation: Object.freeze(remediation.slice()),
  });
}

function readOnlyResult(request, inventory, selectionConfig) {
  const plan = compileLifecyclePlan(request, inventory, selectionConfig);
  if (!plan.ok) {
    return createLifecycleResult({
      lifecycleVerdict: 'BLOCKED', request,
      diagnostics: [{ code: plan.error.code, message: plan.error.message }],
    });
  }
  const compileEvidence = createEvidenceResult({
    stage: 'structural',
    verdict: 'PASS',
    adapter: { id: sourceSurface(request.surface), version: '1' },
    planFingerprint: plan.value.distribution.planFingerprint,
    claims: ['deterministic-inventory-plan'],
  });
  return Object.freeze({
    ...createLifecycleResult({ lifecycleVerdict: 'NOT_RUN', request, plan: plan.value }),
    stages: Object.freeze({ compile: compileEvidence.value }),
  });
}

function unsupportedWriteResult(request, selectionConfig = {}) {
  const home = (selectionConfig.env || process.env).HOME || os.homedir();
  const agyUninstall = request.surface === 'agy-plugin' && request.action === 'uninstall';
  return createLifecycleResult({
    lifecycleVerdict: 'BLOCKED', request,
    diagnostics: [{ code: 'NOT_IMPLEMENTED', message: `${request.surface} ${request.action} is not enabled` }],
    remediation: agyUninstall
      ? agyUninstallEntries(home)
      : ['This lifecycle action is not enabled until its adapter has receipt and ArtifactStore characterization.'],
  });
}

// The installer command owns the removal; without an install it names the canonical path.
function agyUninstallEntries(home) {
  const roots = customAgyRoots(home);
  return (roots.length ? roots : [resolveAgyInstallRoot(home)]).map(agyUninstallRemediation);
}

// The refusal of a write or plan on a retired package surface. Uninstall and
// recover stay NOT_IMPLEMENTED.
function retiredPackageSurface(request) {
  if (PROJECT_SYNC_HOSTS[request.surface] || !['plan', 'verify', 'install', 'update'].includes(request.action)) return null;
  const refusal = retiredRoute(request.surface, request.action);
  if (!refusal) return null;
  const remediation = nativeRemediation(request.surface);
  const blocker = planBoundary.blocker({ reasonCode: refusal.reasonCode, message: refusal.message, remediation });
  return { ...refusal, remediation, envelope: planBoundary.blockedEnvelope([blocker]) };
}

function resolveSourceRoot(request, selectionConfig) {
  const localRoot = selectionConfig.root || path.resolve(__dirname, '..', '..');
  if (!['codex-sync', 'cursor'].includes(request.surface) || !request.source || request.source === 'local') return { root: localRoot };
  const root = path.resolve(request.source);
  const hostDirectory = request.surface === 'cursor' ? 'cursor' : 'codex';
  try {
    if (fs.statSync(root).isDirectory()
      && fs.statSync(path.join(root, hostDirectory)).isDirectory()
      && fs.statSync(path.join(root, 'manifests', 'distribution-inventory.json')).isFile()
      && JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name === 'dhpk') return { root };
  } catch (_) {
    // Missing or inaccessible explicit sources are rejected below.
  }
  return { root, error: `Invalid ${request.surface} source root: ${root}` };
}

function statusResult(request, inventory, selectionConfig = {}) {
  const { root, error } = resolveSourceRoot(request, selectionConfig);
  if (error) {
    const diagnostic = { surface: request.surface, scope: request.scope || 'project', code: 'INVALID_SOURCE', severity: 'blocked', message: error };
    const surface = { surface: request.surface, state: 'BLOCKED', installed: null, enabled: null, scopes: {}, diagnostics: [diagnostic] };
    return {
      schema: 'dhpk.install-status.v1', mode: 'single', strict: request.strict, offline: request.offline,
      projectRoot: request.projectRoot || null, requestedSurface: request.surface, requestedScope: request.scope,
      source: { version: selectionConfig.sourceVersion || '0.0.0', commitSha: null, root }, request, plan: null,
      lifecycle: { verdict: 'BLOCKED' }, summary: { verdict: 'BLOCKED', counts: { surfaces: 1, installed: 0, current: 0, stale: 0, absent: 0, blocked: 1, drift: 0, duplicates: 0 }, blockedReasons: ['INVALID_SOURCE'], driftReasons: [] },
      surfaces: { [request.surface]: surface }, surfaceReport: surface, diagnostics: [diagnostic], remediation: [], mutation: { performed: false }, exitCode: 2,
    };
  }
  let plan = null;
  if (!request.all && request.surface) {
    const planRequest = request.scope ? request : { ...request, scope: defaultScope(request.surface) || 'project' };
    const compiled = compileLifecyclePlan(planRequest, inventory, selectionConfig);
    if (compiled.ok) plan = compiled.value;
  }
  const env = selectionConfig.env || process.env;
  // Status starts no Host CLI: the run gets an empty PATH and the default spawn.
  const { spawnSync: _hostSpawn, ...installerHooks } = selectionConfig.installerHooks || {};
  const previewConfig = { ...selectionConfig, root, installerHooks, env: { ...env, PATH: '' } };
  return inspectStatus({
    request,
    root,
    inventory,
    profiles: selectionConfig.profiles || null,
    sourceVersion: selectionConfig.sourceVersion || '0.0.0',
    plan,
    env,
    spawn: selectionConfig.spawn,
    previewProjectSync: (surface, projectRoot, { mode, skillIds }) => previewProjectSyncStatus({
      surface, projectRoot, scope: 'project', source: 'local', skillIds, yes: true, migrate: true,
      mode: recordedMode(mode),
    }, PROJECT_SYNC_HOSTS[surface], previewConfig),
  });
}

// What status runs on a project copy: the update, or the uninstall of a retired surface.
function previewProjectSyncStatus(request, host, selectionConfig) {
  const options = { planStep: false };
  if (!retiredRoute(request.surface, 'update')) return previewProjectSyncUpdate(request, host, selectionConfig, options);
  return projectSyncResult({ ...request, action: 'uninstall', dryRun: true }, host, selectionConfig, options);
}

// The update of a project sync, run on a project copy. `plan`, `status`,
// `update --dry-run` and `update --all` take their outcome from this run.
function previewProjectSyncUpdate(request, host, selectionConfig, options) {
  return projectSyncResult({ ...request, action: 'update', dryRun: true }, host, selectionConfig, options);
}

const PROJECT_SYNC_HOSTS = Object.freeze({ 'codex-sync': 'codex', cursor: 'cursor' });
const DRY_RUN_NOTICE = '[dhpk-install] dry-run: ran on a temporary copy; the project is unchanged';

function copyHooks(baseHooks, realProjectRoot, copyRoot, alias) {
  const baseSpawn = (baseHooks && baseHooks.spawnSync) || spawnSync;
  return {
    ...baseHooks,
    ...(alias !== undefined ? { claudeSkillsDirectoryAlias: alias } : {}),
    realProjectRoot,
    spawnSync: (command, args, options = {}, hostName) => baseSpawn(
      command,
      args,
      { ...options, cwd: !options.cwd || options.cwd === copyRoot ? realProjectRoot : options.cwd },
      hostName,
    ),
  };
}

// `status` and `plan` list the adopt texts, so they pass `planStep: false`.
function projectSyncResult(request, host, selectionConfig, { planStep = true } = {}) {
  const {
    planProjectSync, applyProjectSync, looksLikeProjectRoot,
    inspectClaudeSkillsDirectoryAlias,
  } = require('./install-adapters/project-sync');
  const boundary = require('./plan-boundary-envelope');
  const planning = request.action === 'plan';
  const blocked = (reasonCode, message, guidance) => {
    const remediation = guidance ? boundary.manualRemediation(guidance) : [];
    const blocker = boundary.blocker({ reasonCode, message, remediation });
    return {
      ...createLifecycleResult({ lifecycleVerdict: 'BLOCKED', request, diagnostics: [{ code: reasonCode, message }], remediation }),
      ...boundary.blockedEnvelope([blocker]),
      ok: false,
      exitCode: 2,
      reasonCodes: [reasonCode],
    };
  };
  if (!request.projectRoot) return blocked('PROJECT_ROOT_REQUIRED', `${request.surface} ${request.action} requires --project-root <dir>`);
  const projectRoot = path.resolve(request.projectRoot);
  if (request.mode === 'client-managed') {
    return blocked('UNSUPPORTED_MODE', `${request.surface} supports --mode copy, symlink, or auto`, 'Re-run with --mode copy, symlink, or auto.');
  }
  if (request.action !== 'uninstall' && !request.yes && !looksLikeProjectRoot(projectRoot)) {
    return blocked('NOT_A_PROJECT_ROOT', `'${projectRoot}' does not look like a project root`, 'Re-run with --yes to bypass this check.');
  }
  const { root, error } = resolveSourceRoot(request, selectionConfig);
  if (error) return blocked('INVALID_SOURCE', error, 'Provide an existing dhpk source checkout for this surface.');
  const env = selectionConfig.env || process.env;
  const baseHooks = selectionConfig.installerHooks || {};
  const inspectAlias = host === 'codex' && ['plan', 'install', 'update'].includes(request.action);
  const aliasProjectRoot = baseHooks.realProjectRoot || projectRoot;
  const alias = inspectAlias ? inspectClaudeSkillsDirectoryAlias({ projectRoot: aliasProjectRoot, env, root }) : null;
  const runOptions = {
    host, pluginRoot: root, projectRoot,
    mode: request.mode === 'copy' ? 'copy' : 'symlink', modeExplicit: request.mode !== 'auto',
    update: planning || request.action === 'update', migrate: request.migrate,
    uninstall: request.action === 'uninstall', plan: false, skillIds: request.skillIds || [], baseEnv: env,
  };
  const directHooks = inspectAlias ? { ...baseHooks, claudeSkillsDirectoryAlias: alias } : baseHooks;
  let outcome;
  if (planning) {
    // The plan gives the details; the update on a project copy gives the outcome.
    const details = planProjectSync(runOptions, directHooks);
    const evidence = inspectProjectSyncReceipts({ projectRoot, host, hostDir: `.${host}`, sourceRoot: null });
    // An interrupted first install is not run on a copy; its details decide.
    const copy = evidence.installed || (!evidence.interrupted && details.verdict === 'BLOCKED');
    const run = copy ? previewProjectSyncUpdate(request, host, selectionConfig, { planStep: false }) : null;
    outcome = planOutcome(details, run, projectRoot);
  } else if (!request.dryRun) {
    outcome = applyProjectSync(runOptions, directHooks);
  } else {
    try {
      outcome = withProjectCopy(projectRoot, (copyRoot) => applyProjectSync(
        { ...runOptions, projectRoot: copyRoot },
        copyHooks(baseHooks, projectRoot, copyRoot, inspectAlias ? alias : undefined),
      ));
    } catch (copyErr) {
      if (copyErr.code !== 'DRY_RUN_COPY_FAILED') throw copyErr;
      return blocked(copyErr.code, copyErr.message,
        `Make the path readable, or set TMPDIR to a writable directory outside the project, then re-run. ${copyErr.message}`);
    }
  }
  return formatProjectSyncResult({ request, planning, alias, outcome, boundary, projectRoot: aliasProjectRoot, planStep });
}

// The plan outcome: the details of the plan with the verdict, exit status,
// reason codes and remediation of the run. Without a run, the plan decides.
function planOutcome(details, run, projectRoot) {
  if (!run) return details.verdict === 'BLOCKED' ? { ...details, exitCode: 2 } : details;
  const refused = run.exitCode === 2;
  const pending = !refused && run.reasonCodes.includes('RECONCILIATION_PENDING');
  const { refusalBlockers } = require('./install-adapters/project-sync');
  const blockers = refused ? refusalBlockers(details.blockers, run, projectRoot) : [];
  const reasonCodes = [...new Set([...run.reasonCodes, ...blockers.map((item) => item.reasonCode)])];
  return {
    ...details,
    ok: !refused,
    verdict: refused ? 'BLOCKED' : (pending ? 'CHANGES_PENDING' : 'READY'),
    exitCode: refused ? 2 : (pending ? 1 : 0),
    reasonCodes,
    blockers,
    remediation: [...run.remediation, ...blockers.flatMap((item) => item.remediation)],
  };
}

// The top-level envelope of a plan, from the outcome and not from the details.
function planEnvelope(boundary, verdict, plan, blockers, reasonCodes, remediation) {
  if (verdict !== 'BLOCKED' || !blockers.length) {
    const reasonCode = verdict === 'READY' ? null : reasonCodes[0] || null;
    return boundary.envelope(verdict, { ...plan, reasonCode, affectedPaths: [], remediation });
  }
  const { blockers: _listed, ...blocked } = boundary.blockedEnvelope(blockers);
  return { ...blocked, remediation };
}

function unownedSummary(skipped) {
  return `${skipped} unowned ${skipped === 1 ? 'entry was' : 'entries were'} left unchanged`;
}

function unownedPlanCommand(surface, projectRoot) {
  return `dhpk-install ${surface} plan --project-root ${shellWord(projectRoot)}`;
}

function formatProjectSyncResult({ request, planning, alias, outcome, boundary, projectRoot, planStep }) {
  const { plan, exitCode, verdict, blockers, counts, stdout, stderr, consumerGitignoreLines } = outcome;
  let reasonCodes = alias && !outcome.reasonCodes.includes(alias.code)
    ? [...outcome.reasonCodes, alias.code]
    : [...outcome.reasonCodes];
  if (request.dryRun && !planning && outcome.ok && outcome.changed && !reasonCodes.includes('RECONCILIATION_PENDING')) {
    reasonCodes.push('RECONCILIATION_PENDING');
  }
  // An install or update that skips unowned files is refused and names them as
  // the reason, in place of the adapter's exit-status fallback code.
  // Only a run that finished counts: one that failed for another reason keeps its own report.
  const finished = exitCode === 0 || (exitCode === 1
    && outcome.reasonCodes.every((code) => code === 'RECONCILIATION_INCOMPLETE' || code === alias?.code));
  const skipped = finished && ['install', 'update'].includes(request.action) ? Number(counts?.skipped_collision || 0) : 0;
  if (skipped > 0) {
    reasonCodes = ['UNOWNED_COLLISION', ...reasonCodes.filter((code) => code !== 'UNOWNED_COLLISION' && code !== 'RECONCILIATION_INCOMPLETE')];
  }
  const ok = outcome.ok && skipped === 0;
  const lifecycleVerdict = planning && exitCode !== 2 ? 'NOT_RUN'
    : !ok ? 'BLOCKED'
      : request.dryRun ? 'NOT_RUN' : 'INSTALL_PASS';
  const diagnostics = reasonCodes.map((code) => ({
    code,
    message: alias && code === alias.code
      ? alias.message
      : (blockers.find((item) => item.reasonCode === code)?.message || code),
  }));
  const nextStep = skipped > 0 && planStep
    ? [boundary.remediation('manual-inspection', `${unownedSummary(skipped)}; run the plan to list them with their adopt commands.`,
      { command: unownedPlanCommand(request.surface, projectRoot) })]
    : [];
  const remediation = boundary.uniqueRemediation([
    ...nextStep,
    ...(outcome.remediation || []),
    ...(alias && alias.code === 'CLAUDE_SKILLS_DIRECTORY_ALIAS' ? (alias.remediation || []) : []),
  ]);
  const installer = { exitCode, stderr: stderr.split('\n').filter(Boolean) };
  if (!planning) {
    const lines = stdout.split('\n').filter(Boolean);
    installer.stdout = request.dryRun ? [DRY_RUN_NOTICE, ...lines] : lines;
  }
  return {
    ...createLifecycleResult({ lifecycleVerdict, request, plan: planning ? plan : null, diagnostics, remediation }),
    ...(planning && plan ? planEnvelope(boundary, verdict, plan, blockers, reasonCodes, remediation) : { verdict: lifecycleVerdict }),
    ok,
    exitCode: planning ? exitCode : lifecycleVerdict === 'BLOCKED' ? 2 : 0,
    reasonCodes,
    blockers,
    counts,
    ...(Array.isArray(consumerGitignoreLines) && (planning || request.action === 'install') ? { consumerGitignoreLines } : {}),
    installer,
  };
}

function recoveryResult(request, selectionConfig) {
  const { recoverProject } = require('./dhpk-install-recover');
  const installerRoot = selectionConfig.root || path.resolve(__dirname, '..', '..');
  if (!request.projectRoot) {
    return {
      ...createLifecycleResult({
        lifecycleVerdict: 'BLOCKED', request,
        diagnostics: [{ code: 'PROJECT_ROOT_REQUIRED', message: 'Recovery requires --project-root <dir>.' }],
      }),
      ok: false, exitCode: 2, verdict: 'BLOCKED', reasonCodes: ['PROJECT_ROOT_REQUIRED'],
    };
  }
  const projectRoot = path.resolve(request.projectRoot);
  let report;
  try {
    report = recoverProject({ projectRoot, installerRoot, historyDelegated: true });
  } catch (error) {
    report = { ok: false, projectRoot, sharedProjection: { state: 'BLOCKED', code: 'RECOVERY_FAILED', message: error.message }, installerJournals: [] };
  }
  const reasonCodes = report.ok ? [] : [...new Set([
    report.projectionJournal?.code, report.sharedProjection?.code,
    ...report.installerJournals.map((item) => item.code || 'UNREADABLE_TRANSACTION_JOURNAL'),
  ].filter(Boolean))];
  const verdict = report.ok ? 'INSTALL_PASS' : 'BLOCKED';
  return { ...report, request, lifecycle: { verdict }, verdict, reasonCodes, exitCode: report.ok ? 0 : 2 };
}

const UPDATE_ALL_STOP_CODES = Object.freeze([
  'AMBIGUOUS_TARGETS',
  ...AGY_BLOCKED_CLASSIFICATIONS,
]);
const HOST_OWNED_SURFACES = Object.freeze(['codex-native', 'agent-plugin']);
const CURSOR_CACHE_ACTION = 'Update or uninstall the dhpk marketplace plugin in Cursor\'s Plugins/Marketplace UI, then reload or restart Cursor.';

function cursorCacheAction(projectRoot) {
  return `${CURSOR_CACHE_ACTION} ${cursorCachePurgeNote(projectRoot)}`.trim();
}

function surfaceInstalledVersion(surfaceReport) {
  if (!surfaceReport || !surfaceReport.scopes) return null;
  for (const scope of Object.values(surfaceReport.scopes)) {
    if (scope && typeof scope.installedVersion === 'string' && scope.installedVersion) return scope.installedVersion;
  }
  return null;
}

function surfaceStopDiagnostic(surfaceReport) {
  const diagnostics = surfaceReport && Array.isArray(surfaceReport.diagnostics) ? surfaceReport.diagnostics : [];
  const blocked = diagnostics.find((item) => item && item.severity === 'blocked' && UPDATE_ALL_STOP_CODES.includes(item.code));
  if (blocked) return blocked;
  if (surfaceReport && surfaceReport.state === 'BLOCKED') {
    return diagnostics.find((item) => item && item.severity === 'blocked' && item.code)
      || { code: 'BLOCKED', message: 'BLOCKED' };
  }
  return null;
}

// The exit status after a write. The write does not depend on the project copy,
// so a status that could not make one does not fail it.
function appliedExitCode(status) {
  const blocked = (status.diagnostics || []).filter((item) => item.severity === 'blocked');
  if (!blocked.length || blocked.some((item) => item.code !== 'DRY_RUN_COPY_FAILED')) return status.exitCode;
  return status.summary?.driftReasons?.length ? 1 : 0;
}

function statusSnapshot(request, inventory, selectionConfig, { strict }) {
  return statusResult({
    surface: null,
    all: true,
    action: 'status',
    scope: request.scope || null,
    mode: 'auto',
    source: 'local',
    offline: Boolean(request.offline),
    strict,
    dryRun: false,
    yes: false,
    json: true,
    projectRoot: request.projectRoot,
  }, inventory, selectionConfig);
}

function createHostQueryCache(spawn) {
  const results = new Map();
  return {
    spawn(command, args, options = {}, host) {
      const env = options.env || process.env;
      const codexList = host === 'codex' && isDeepStrictEqual(args, CODEX_PLUGIN_LIST_ARGS);
      // The installer supplies the project via its control environment. Use
      // that cwd on cache misses too, so the key describes the actual query.
      const cwd = options.cwd || (codexList && env.DHPK_PROJECT_ROOT) || process.cwd();
      const queryEnv = codexList && !env.CODEX_HOME && env.HOME
        ? { ...env, CODEX_HOME: path.join(env.HOME, '.codex') } : env;
      const identity = JSON.stringify([
        host,
        command,
        args,
        path.resolve(cwd),
        Object.keys(queryEnv).filter((key) => !codexList || !key.startsWith('DHPK_'))
          .sort().map((key) => [key, queryEnv[key]]),
      ]);
      if (results.has(identity)) return results.get(identity);
      const startedAt = process.hrtime.bigint();
      const result = spawn(command, args, codexList ? { ...options, cwd } : options);
      if (!result || typeof result !== 'object') {
        results.set(identity, result);
        return result;
      }
      const probeDurationMs = Number.isSafeInteger(result.probeDurationMs) && result.probeDurationMs >= 0
        ? result.probeDurationMs
        : Number((process.hrtime.bigint() - startedAt) / 1000000n);
      // Only the original probe owns the process group. Never replay its pid.
      const { pid, ...replay } = result;
      results.set(identity, { ...replay, probeDurationMs });
      return { ...replay, pid, probeDurationMs };
    },
    clear() {
      results.clear();
    },
  };
}

function recordedMode(mode) {
  return mode === 'copy' || mode === 'symlink' ? mode : 'auto';
}

// The mode and skill overlays that the receipt of a project-sync surface records.
// An overlay this source cannot install would fail the plan, and a reset only
// after its uninstall, so it is left out.
function recordedProjectSync(request, surface, selectionConfig) {
  const host = PROJECT_SYNC_HOSTS[surface];
  const sourceRoot = resolveSourceRoot({ ...request, surface }, selectionConfig).root;
  const evidence = inspectProjectSyncReceipts({
    projectRoot: path.resolve(request.projectRoot || process.cwd()),
    host,
    hostDir: `.${host}`,
    profiles: selectionConfig.profiles || null,
    sourceRoot,
  });
  return {
    mode: recordedMode(evidence.mode),
    skillIds: evidence.skillIds,
  };
}

// A reset reinstalls what was recorded.
function resetRequest(request, surface, selectionConfig) {
  if (!PROJECT_SYNC_HOSTS[surface] || !request.projectRoot) return request;
  const recorded = recordedProjectSync(request, surface, selectionConfig);
  return {
    ...request,
    mode: request.mode && request.mode !== 'auto' ? request.mode : recorded.mode,
    skillIds: [...new Set([...(request.skillIds || []), ...recorded.skillIds])].sort(),
  };
}

function updateProjectSyncSurface(request, surface, selectionConfig) {
  const projectRoot = request.projectRoot || process.cwd();
  const host = PROJECT_SYNC_HOSTS[surface];
  const update = {
    ...request,
    surface,
    action: 'update',
    scope: 'project',
    projectRoot,
    ...recordedProjectSync(request, surface, selectionConfig),
  };
  // Both modes plan first: a real run of a current surface would rewrite its receipt.
  let outcome = previewProjectSyncUpdate(update, host, selectionConfig);
  // A real run does not depend on the copy: without one, the installer decides.
  const undecided = !request.dryRun && outcome.reasonCodes.includes('DRY_RUN_COPY_FAILED');
  const pending = undecided || (outcome.ok && outcome.lifecycle.verdict !== 'BLOCKED'
    && outcome.reasonCodes.includes('RECONCILIATION_PENDING'));
  if (pending && !request.dryRun) outcome = projectSyncResult(update, host, selectionConfig);
  const applied = pending ? (request.dryRun ? 'PLANNED' : 'UPDATED') : 'CURRENT';
  return projectSyncResetOutcome(outcome, 'UPDATE_FAILED', `${surface} update failed`, applied);
}

function agyPackageVersion(root) {
  return readPackageSourceVersion(onDemandPackageDir(root, 'agy-plugin'));
}

function rebuildAgyPackage(root, env) {
  return spawnSync('bash', [path.join(root, 'bin', 'dhpk'), 'distribution', 'build', 'agy-plugin', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env,
    timeout: 120000,
  });
}

function runAgyInstaller(root, action, env) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'ci', 'install-agy-plugin.js'), action, '--json'], {
    cwd: root,
    encoding: 'utf8',
    env,
    timeout: 120000,
  });
}

function parseAgyJson(result) {
  try {
    return JSON.parse(result.stdout);
  } catch (_) {
    return null;
  }
}

function updateAgySurface(request, selectionConfig, env) {
  const root = selectionConfig.root || path.resolve(__dirname, '..', '..');
  const checkoutVersion = selectionConfig.sourceVersion || readPackageSourceVersion(root);
  const packageVersion = agyPackageVersion(root);
  const needsRebuild = !packageVersion || (checkoutVersion && packageVersion !== checkoutVersion);
  if (needsRebuild && request.dryRun) {
    return { result: 'PLANNED', reasonCode: 'PACKAGE_REBUILD_REQUIRED', reason: 'on-demand AGY package version differs from the checkout' };
  }
  if (needsRebuild) {
    const built = rebuildAgyPackage(root, env);
    if (built.status !== 0) {
      return { result: 'BLOCKED', reasonCode: 'PACKAGE_REBUILD_FAILED', reason: commandFailureReason(built) };
    }
  }
  const plan = runAgyInstaller(root, 'plan', env);
  const planReport = parseAgyJson(plan);
  if (!planReport) {
    return { result: 'BLOCKED', reasonCode: 'AGY_PLAN_FAILED', reason: commandFailureReason(plan) };
  }
  if (planReport.verdict === 'BLOCKED' || plan.status === 2) {
    return {
      result: 'BLOCKED',
      reasonCode: planReport.reasonCode || planReport.classification || 'BLOCKED',
      reason: planReport.next_action || commandFailureReason(plan),
    };
  }
  const legacy = planReport.classification === 'LEGACY_OWNED' || planReport.state === 'LEGACY' || planReport.target_role === 'legacy';
  if (!legacy && planReport.verdict === 'READY' && plan.status !== 1) {
    return { result: 'CURRENT', reasonCode: null, reason: null };
  }
  if (request.dryRun) return { result: 'PLANNED', reasonCode: null, reason: null };
  const action = legacy ? 'migrate' : 'update';
  const applied = runAgyInstaller(root, action, env);
  if (applied.status !== 0) {
    const appliedReport = parseAgyJson(applied);
    return {
      result: 'BLOCKED',
      reasonCode: (appliedReport && (appliedReport.reasonCode || appliedReport.classification)) || 'AGY_UPDATE_FAILED',
      reason: commandFailureReason(applied),
    };
  }
  return { result: 'UPDATED', reasonCode: null, reason: null };
}

function hostOwnedOutcome(surface, surfaceReport, hostActions, request) {
  if (surface === 'cursor') {
    const cacheDrift = CACHE_OWNER_BY_SURFACE[surface] === 'host-ui'
      && (surfaceReport.diagnostics || []).some((item) => item && item.code === 'CACHE_DRIFT');
    const actions = cacheDrift ? [cursorCacheAction(request.projectRoot)] : [];
    const packageActions = (surfaceReport.diagnostics || [])
      .filter((item) => item && item.packageName)
      .map((item) => cursorPackageAction(item.packageName));
    actions.push(...packageActions);
    hostActions.push(...actions.map((action) => ({ surface: 'cursor', action })));
    const projectInstalled = projectScopeInstalled(surfaceReport);
    if (!projectInstalled) {
      return {
        result: 'HOST_OWNED',
        reasonCode: cacheDrift ? 'CACHE_DRIFT' : (packageActions.length > 0 ? 'VERSION_DRIFT' : null),
        reason: actions.join(' ') || 'Cursor user-scope packages are host-owned',
      };
    }
    return null;
  }
  if (HOST_OWNED_SURFACES.includes(surface)) {
    const action = surface === 'codex-native'
      ? 'Update dhpk@dhpk with the Codex client marketplace commands.'
      : 'Update the managed Agent Plugin through the client-owned route.';
    hostActions.push({ surface, action });
    return { result: 'HOST_OWNED', reasonCode: null, reason: action };
  }
  return null;
}

// A retired project sync is never updated or reset; its row says how to leave it.
function retiredRowOutcome(surface, request) {
  const refusal = retiredRoute(surface, 'update');
  if (!refusal) return null;
  const projectRoot = path.resolve(request.projectRoot || process.cwd());
  return {
    result: 'RETIRED',
    reasonCode: refusal.reasonCode,
    reason: refusal.message,
    remediation: retirementRemediation(surface, { projectRoot, installed: true }),
  };
}

// The reset of a retired surface removes nothing, not even a cache.
function retiredResetRow(request, surface, surfaceReport) {
  const retired = retiredRowOutcome(surface, request);
  if (!retired) return null;
  const base = { surface, kept: [], refused: [], invalid: [], hostActions: [] };
  if (!surfaceHasInstall(surface, surfaceReport)) {
    return resetRow(base, {
      result: 'ABSENT', oldVersion: null, newVersion: null, reasonCode: 'ABSENT', reason: `${surface} has no install`,
    });
  }
  const oldVersion = surfaceInstalledVersion(surfaceReport);
  return resetRow(base, { ...retired, oldVersion, newVersion: oldVersion });
}

function plannedAction(outcome, plannedVersion) {
  if (outcome.result === 'PLANNED') return `Update to ${plannedVersion}`;
  if (outcome.result === 'HOST_OWNED') return outcome.reason || 'Host-owned action';
  if (outcome.result === 'CURRENT') return 'No action (already current)';
  const reason = outcome.reasonCode ? ` (${outcome.reasonCode})` : '';
  return `No action${reason}`;
}

function updateAllResult(request, inventory, selectionConfig = {}) {
  const env = { ...(selectionConfig.env || process.env) };
  if (!env.HOME) env.HOME = os.homedir();
  const plannedVersion = selectionConfig.sourceVersion || '-';
  const hostQueryCache = createHostQueryCache(selectionConfig.spawn || spawnSync);
  const cachedSelection = {
    ...selectionConfig,
    env,
    spawn: hostQueryCache.spawn,
    installerHooks: { ...(selectionConfig.installerHooks || {}), spawnSync: hostQueryCache.spawn },
  };
  const before = statusSnapshot(request, inventory, cachedSelection, { strict: false });
  const rows = [];
  const skipped = [];
  const hostActions = [];
  // Per-row facts that are not part of the output rows.
  const outcomes = new Map();

  for (const surface of ALL_SURFACES) {
    const surfaceReport = before.surfaces[surface];
    if (!surfaceHasInstall(surface, surfaceReport) && !(surface === 'cursor' && surfaceReport?.installed)) {
      skipped.push(surface);
      continue;
    }
    const oldVersion = surfaceInstalledVersion(surfaceReport);
    // A project sync is decided by its own run, not by the status snapshot.
    const stop = PROJECT_SYNC_HOSTS[surface] ? null : surfaceStopDiagnostic(surfaceReport);
    let outcome;
    if (stop) {
      outcome = { result: 'BLOCKED', reasonCode: stop.code, reason: stop.message || stop.code };
    } else {
      outcome = hostOwnedOutcome(surface, surfaceReport, hostActions, request) || retiredRowOutcome(surface, request);
      if (!outcome) {
        if (!request.dryRun) hostQueryCache.clear();
        if (surface === 'claude') outcome = updateClaudeSurface(request, env, { sourceVersion: selectionConfig.sourceVersion, report: surfaceReport });
        else if (surface === 'codex-sync' || surface === 'cursor') outcome = updateProjectSyncSurface(request, surface, cachedSelection);
        else outcome = updateAgySurface(request, cachedSelection, env);
        if (!request.dryRun) hostQueryCache.clear();
      }
    }
    const startVersion = outcome.oldVersion || oldVersion;
    const row = {
      surface,
      oldVersion: startVersion,
      newVersion: startVersion,
      result: outcome.result,
      reasonCode: outcome.reasonCode,
      reason: outcome.reason,
      ...(outcome.remediation?.length ? { remediation: outcome.remediation } : {}),
    };
    if (request.dryRun) row.action = plannedAction(outcome, plannedVersion);
    rows.push(row);
    outcomes.set(surface, outcome);
  }

  const after = statusSnapshot(request, inventory, cachedSelection, { strict: true });
  for (const row of rows) {
    row.newVersion = request.dryRun && row.result === 'PLANNED'
      ? plannedVersion
      : (outcomes.get(row.surface).newVersion || surfaceInstalledVersion(after.surfaces[row.surface]) || row.oldVersion);
    if (row.surface === 'claude') Object.assign(row, staleCopyBlocker(outcomes.get('claude'), after.surfaces.claude));
  }
  const failed = rows.some((row) => ['BLOCKED', 'UNAVAILABLE', 'FAILED'].includes(row.result));
  const exitCode = failed ? 2 : (request.dryRun ? 0 : appliedExitCode(after));
  return {
    schema: 'dhpk.install-update-all.v1',
    dryRun: Boolean(request.dryRun),
    projectRoot: request.projectRoot || before.projectRoot,
    rows,
    skipped,
    hostActions,
    status: after,
    lifecycle: { verdict: failed ? 'BLOCKED' : 'INSTALL_PASS' },
    verdict: failed ? 'BLOCKED' : (request.dryRun ? 'NOT_RUN' : 'INSTALL_PASS'),
    mutation: { performed: !request.dryRun && rows.some((row) => row.result === 'UPDATED' || outcomes.get(row.surface).changed) },
    exitCode,
    reasonCodes: [...new Set(rows.map((row) => row.reasonCode).filter(Boolean))],
  };
}

function projectScopeInstalled(surfaceReport) {
  return Boolean(surfaceReport && surfaceReport.scopes && surfaceReport.scopes.project && surfaceReport.scopes.project.installed);
}

function surfaceHasInstall(surface, surfaceReport) {
  if (!surfaceReport) return false;
  if (surface === 'cursor' || surface === 'codex-sync') return projectScopeInstalled(surfaceReport);
  return Boolean(surfaceReport.installed);
}

function resetPreview(request) {
  return Boolean(request.dryRun || !request.yes);
}

function removeCacheDir(entryPath) {
  const stat = fs.lstatSync(entryPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    const error = new Error(`refused untrusted cache path ${entryPath}`);
    error.code = 'UNTRUSTED_PATH';
    throw error;
  }
  fs.rmSync(entryPath, { recursive: true, force: false });
}

function projectSyncResetOutcome(outcome, fallbackCode, fallbackReason, successResult) {
  if (!outcome.ok || outcome.lifecycle.verdict === 'BLOCKED') {
    return {
      result: 'BLOCKED',
      reasonCode: (outcome.reasonCodes && outcome.reasonCodes[0]) || fallbackCode,
      remediation: outcome.remediation,
      reason: (outcome.diagnostics && outcome.diagnostics[0] && outcome.diagnostics[0].message) || fallbackReason,
      // The installer itself succeeded: the run is refused for unowned files only.
      ...(outcome.installer?.exitCode === 0 ? { counts: outcome.counts } : {}),
    };
  }
  return { result: successResult, reasonCode: null, reason: null, counts: outcome.counts || null };
}

function uninstallSurfaceForReset(request, surface, selectionConfig, env) {
  if (surface === 'codex-sync' || surface === 'cursor') {
    if (!request.projectRoot) {
      return { result: 'BLOCKED', reasonCode: 'PROJECT_ROOT_REQUIRED', reason: `${surface} reset requires --project-root <dir>` };
    }
    return projectSyncResetOutcome(projectSyncResult({
      ...request,
      surface,
      action: 'uninstall',
      scope: 'project',
      projectRoot: request.projectRoot,
    }, PROJECT_SYNC_HOSTS[surface], selectionConfig), 'UNINSTALL_FAILED', `${surface} uninstall failed`, 'UNINSTALLED');
  }
  return { result: 'HOST_OWNED', reasonCode: null, reason: `${surface} uninstall is host-owned` };
}

function installSurfaceForReset(request, surface, selectionConfig, env) {
  if (surface === 'codex-sync' || surface === 'cursor') {
    return projectSyncResetOutcome(projectSyncResult({
      ...request,
      surface,
      action: 'install',
      scope: 'project',
      mode: request.mode || 'auto',
      projectRoot: request.projectRoot,
      yes: true,
    }, PROJECT_SYNC_HOSTS[surface], selectionConfig), 'INSTALL_FAILED', `${surface} install failed`, 'INSTALLED');
  }
  return { result: 'HOST_OWNED', reasonCode: null, reason: `${surface} install is host-owned` };
}

function resetRow(base, overrides) {
  return {
    surface: base.surface,
    result: overrides.result,
    oldVersion: overrides.oldVersion,
    newVersion: overrides.newVersion,
    removed: overrides.removed || [],
    wouldRemove: overrides.wouldRemove || [],
    kept: base.kept,
    refused: overrides.refused || base.refused,
    invalid: base.invalid,
    hostActions: base.hostActions,
    reasonCode: overrides.reasonCode || null,
    reason: overrides.reason || null,
    ...(overrides.remediation?.length ? { remediation: overrides.remediation } : {}),
    ...(overrides.restoreCommand ? { restoreCommand: overrides.restoreCommand } : {}),
  };
}

function resetCollisionReason(surface, projectRoot, skipped) {
  return `${unownedSummary(skipped)}; run \`${unownedPlanCommand(surface, projectRoot)}\` to list them with their adopt commands`;
}

function finishResetRow({
  base, request, surface, oldVersion, targetVersion,
  uninstall, install, removed = [], wouldRemove = [], refused = base.refused, preview = false,
}) {
  if (uninstall && (uninstall.result === 'BLOCKED' || uninstall.result === 'UNAVAILABLE')) {
    return resetRow(base, {
      result: uninstall.result,
      oldVersion,
      newVersion: oldVersion,
      wouldRemove,
      reasonCode: uninstall.reasonCode,
      reason: uninstall.reason,
      remediation: uninstall.remediation,
    });
  }
  const skipped = Number(install?.counts?.skipped_collision || 0);
  if (skipped > 0) {
    const projectRoot = path.resolve(request.projectRoot || process.cwd());
    return resetRow(base, {
      result: 'BLOCKED',
      oldVersion,
      newVersion: targetVersion,
      removed,
      wouldRemove,
      refused,
      reasonCode: 'UNOWNED_COLLISION',
      reason: resetCollisionReason(surface, projectRoot, skipped),
      remediation: install.remediation,
    });
  }
  if (install && (install.result === 'BLOCKED' || install.result === 'UNAVAILABLE')) {
    return resetRow(base, {
      result: 'BLOCKED',
      oldVersion,
      newVersion: null,
      removed,
      wouldRemove,
      refused,
      reasonCode: install.reasonCode || 'REINSTALL_FAILED',
      reason: install.reason,
      remediation: install.remediation,
      restoreCommand: projectSyncCommand({
        surface, action: 'install', projectRoot: request.projectRoot,
        mode: request.mode === 'auto' ? 'recorded' : request.mode,
        skillIds: request.skillIds, yes: true,
      }),
    });
  }
  return resetRow(base, {
    result: preview ? 'PLANNED' : 'RESET',
    oldVersion,
    newVersion: targetVersion,
    removed,
    wouldRemove,
    refused,
  });
}

function previewProjectSyncReset(request, reinstallRequest, surface, selectionConfig, env, { base, oldVersion, targetVersion, wouldRemove }) {
  if (!request.projectRoot) {
    return finishResetRow({
      base, request, surface, oldVersion, targetVersion, wouldRemove, preview: true,
      uninstall: { result: 'BLOCKED', reasonCode: 'PROJECT_ROOT_REQUIRED', reason: `${surface} reset requires --project-root <dir>` },
      install: null,
    });
  }
  const realProject = path.resolve(request.projectRoot);
  let previewRun;
  try {
    previewRun = withProjectCopy(realProject, (copyRoot) => {
      const copyCfg = {
        ...selectionConfig,
        installerHooks: copyHooks(selectionConfig.installerHooks, realProject, copyRoot),
      };
      const uninstall = uninstallSurfaceForReset({ ...request, dryRun: false, projectRoot: copyRoot }, surface, copyCfg, env);
      if (uninstall.result === 'BLOCKED' || uninstall.result === 'UNAVAILABLE') return { uninstall, install: null };
      const install = installSurfaceForReset({ ...reinstallRequest, dryRun: false, projectRoot: copyRoot }, surface, copyCfg, env);
      return { uninstall, install };
    });
  } catch (copyErr) {
    if (copyErr.code !== 'DRY_RUN_COPY_FAILED') throw copyErr;
    return finishResetRow({
      base, request, surface, oldVersion, targetVersion, wouldRemove, preview: true,
      uninstall: { result: 'BLOCKED', reasonCode: copyErr.code, reason: copyErr.message },
      install: null,
    });
  }
  return finishResetRow({
    base, request: reinstallRequest, surface, oldVersion, targetVersion, wouldRemove, preview: true,
    uninstall: previewRun.uninstall, install: previewRun.install,
  });
}

function stopOutcome(surfaceReport) {
  const stop = surfaceStopDiagnostic(surfaceReport);
  return stop && { result: 'BLOCKED', reasonCode: stop.code, reason: stop.message || stop.code };
}

// The outcome of the update that a reset of `claude` or `agy-plugin` starts with.
function updateForReset(request, surface, surfaceReport, selectionConfig, env) {
  if (!surfaceHasInstall(surface, surfaceReport)) {
    return { result: 'CURRENT', reason: 'No plugin installed. Cache cleanup only.' };
  }
  if (surface === 'agy-plugin') return updateAgySurface(request, selectionConfig, env);
  return updateClaudeSurface(request, env, { sourceVersion: selectionConfig.sourceVersion, report: surfaceReport });
}

// `run.blockedBeforeChange` collects the rows that a preview blocked before the real project changed,
// `run.changedByHost` the surfaces that a Host update changed.
function resetSurface(request, surface, surfaceReport, selectionConfig, env, targetVersion, run) {
  const home = env.HOME || os.homedir();
  const installed = surfaceHasInstall(surface, surfaceReport);
  const preview = resetPreview(request);
  const oldVersion = surfaceInstalledVersion(surfaceReport);
  const hostReset = surface === 'claude' || surface === 'agy-plugin';
  let update = hostReset
    ? stopOutcome(surfaceReport) || updateForReset({ ...request, dryRun: preview }, surface, surfaceReport, selectionConfig, env)
    : null;
  let report = surfaceReport;
  if (surface === 'claude' && update.result === 'UPDATED') {
    // The Host can report success and still load the old copy.
    report = run.readReport(surface);
    update = { ...update, ...(stopOutcome(report) || staleCopyBlocker(update, report)) };
  }
  if (update?.changed) run.changedByHost.add(surface);
  const caches = listSurfaceResetCaches({
    home, surface, targetVersion, loaded: report?.cli?.json?.raw, isReplaced: update?.isReplaced,
  });
  const removable = caches.entries.filter((entry) => entry.action === 'remove');
  const kept = caches.entries.filter((entry) => entry.action === 'keep' || entry.action === 'invalid');
  const refused = caches.entries.filter((entry) => entry.action === 'refuse');
  const invalid = caches.entries.filter((entry) => entry.action === 'invalid');
  const hasCache = caches.entries.length > 0;
  const hostActions = [];
  const protectHostCache = caches.hostOwned && !request.purge;
  if (protectHostCache && removable.length > 0) {
    hostActions.push({
      surface: 'cursor',
      action: cursorCacheAction(request.projectRoot),
    });
  }
  const wouldRemove = protectHostCache ? [] : removable.map((entry) => entry.path);
  const base = { surface, kept, refused, invalid, hostActions };
  if (update && (update.result === 'BLOCKED' || update.result === 'UNAVAILABLE')) {
    return resetRow(base, { ...update, oldVersion, newVersion: oldVersion });
  }
  if (!installed && !hasCache) {
    return resetRow(base, {
      result: 'ABSENT',
      oldVersion: null,
      newVersion: null,
      reasonCode: 'ABSENT',
      reason: `${surface} has no install and no cache`,
    });
  }
  const updatedVersion = ['PLANNED', 'UPDATED'].includes(update?.result) ? targetVersion : oldVersion;
  if (update && preview) {
    const result = wouldRemove.length ? 'PLANNED' : update.result;
    return resetRow(base, { ...update, result, oldVersion, newVersion: updatedVersion, wouldRemove });
  }
  const reinstall = !hostReset && installed && !HOST_OWNED_SURFACES.includes(surface);
  if (!hostReset && !reinstall && !wouldRemove.length) {
    return resetRow(base, { result: 'CURRENT', oldVersion, newVersion: oldVersion });
  }
  const reinstallRequest = reinstall ? resetRequest(request, surface, selectionConfig) : request;
  const projectSync = reinstall && PROJECT_SYNC_HOSTS[surface];
  if (preview && !projectSync) {
    return resetRow(base, { result: 'PLANNED', oldVersion, newVersion: targetVersion, wouldRemove });
  }
  const missingLedger = projectSync && !fs.existsSync(path.join(request.projectRoot || process.cwd(), '.agents/.dhpk-installed.json'));
  if (projectSync && (preview || missingLedger)) {
    const row = previewProjectSyncReset(request, reinstallRequest, surface, selectionConfig, env, {
      base, oldVersion, targetVersion, wouldRemove,
    });
    if (missingLedger && row.result === 'BLOCKED') {
      const { restoreCommand: _nothingToRestore, ...unchanged } = row;
      const blocked = { ...unchanged, newVersion: oldVersion };
      run.blockedBeforeChange.add(blocked);
      return blocked;
    }
    if (preview || row.result === 'BLOCKED') return row;
  }
  let uninstalled = null;
  if (reinstall) {
    uninstalled = uninstallSurfaceForReset(request, surface, selectionConfig, env);
    if (uninstalled.result === 'BLOCKED' || uninstalled.result === 'UNAVAILABLE') {
      return finishResetRow({
        base, request, surface, oldVersion, targetVersion, wouldRemove,
        uninstall: uninstalled, install: null,
      });
    }
  }
  const removed = [];
  for (const cachePath of wouldRemove) {
    try {
      removeCacheDir(cachePath);
      removed.push(cachePath);
    } catch (error) {
      refused.push({ path: cachePath, action: 'refuse', reason: error.code || 'UNTRUSTED_PATH' });
    }
  }
  if (update) {
    const result = update.result === 'UPDATED' || removed.length ? 'RESET' : update.result;
    return resetRow(base, { ...update, result, oldVersion, newVersion: updatedVersion, removed, wouldRemove: removed });
  }
  let installedOutcome = { result: 'SKIPPED', reasonCode: null, reason: null };
  if (reinstall) {
    installedOutcome = installSurfaceForReset(reinstallRequest, surface, selectionConfig, env);
  }
  return finishResetRow({
    base, request: reinstallRequest, surface, oldVersion, targetVersion,
    uninstall: uninstalled, install: installedOutcome,
    removed, wouldRemove: removed, refused,
  });
}

function resetResult(request, inventory, selectionConfig = {}) {
  const env = { ...(selectionConfig.env || process.env) };
  if (!env.HOME) env.HOME = os.homedir();
  const cfg = { ...selectionConfig, env };
  const targetVersion = selectionConfig.sourceVersion || '0.0.0';
  const surfaces = request.all ? ALL_SURFACES : [request.surface];
  const readStatus = (strict) => (request.all
    ? statusSnapshot(request, inventory, cfg, { strict })
    : statusResult({
      ...request,
      action: 'status',
      json: true,
      strict,
      scope: request.scope || defaultScope(request.surface) || null,
    }, inventory, cfg));
  const reportFor = (snapshot, surface) => (request.all
    ? snapshot.surfaces[surface]
    : (snapshot.surfaceReport || snapshot.surfaces[surface]));
  const before = readStatus(false);
  const rows = [];
  const removed = [];
  const wouldRemove = [];
  const hostActions = [];
  const refused = [];
  const invalid = [];
  const run = {
    blockedBeforeChange: new Set(),
    changedByHost: new Set(),
    readReport: (surface) => reportFor(readStatus(false), surface),
  };
  for (const surface of surfaces) {
    const report = reportFor(before, surface);
    const row = retiredResetRow(request, surface, report)
      || resetSurface(request, surface, report, cfg, env, targetVersion, run);
    rows.push(row);
    removed.push(...row.removed);
    wouldRemove.push(...row.wouldRemove);
    hostActions.push(...row.hostActions);
    refused.push(...row.refused);
    invalid.push(...row.invalid);
  }
  const preview = resetPreview(request);
  const failed = rows.find((row) => row.result === 'BLOCKED' || row.result === 'UNAVAILABLE');
  const after = preview || failed ? null : readStatus(true);
  if (after) {
    for (const row of rows) {
      row.newVersion = surfaceInstalledVersion(reportFor(after, row.surface)) || row.newVersion;
    }
  }
  const restore = rows.map((row) => row.restoreCommand).find(Boolean) || null;
  const verdict = failed ? 'BLOCKED' : (preview ? 'NOT_RUN' : 'INSTALL_PASS');
  const exitCode = failed ? 2 : (after ? appliedExitCode(after) : 0);
  return {
    schema: 'dhpk.install-update-reset.v1',
    reset: true,
    purge: Boolean(request.purge),
    dryRun: Boolean(request.dryRun),
    preview,
    projectRoot: request.projectRoot || null,
    targetVersion,
    rows,
    removed: preview ? [] : removed,
    wouldRemove,
    refused,
    invalid,
    hostActions,
    restoreCommand: restore,
    remediation: rows.flatMap((row) => row.remediation || []),
    status: after,
    lifecycle: { verdict },
    verdict,
    mutation: {
      performed: !preview && (
        removed.length > 0 || run.changedByHost.size > 0
        || rows.some((row) => row.result === 'RESET'
          || (row.result === 'BLOCKED' && row.reasonCode === 'UNOWNED_COLLISION' && !run.blockedBeforeChange.has(row)))
      ),
    },
    exitCode,
    reasonCodes: [...new Set(rows.map((row) => row.reasonCode).filter(Boolean))],
  };
}

function retiredResult(request, refusal) {
  // A named input: the inferred parameter type of createLifecycleResult omits lifecycleVerdict.
  const blocked = {
    lifecycleVerdict: 'BLOCKED', request,
    diagnostics: [{ code: refusal.reasonCode, message: refusal.message }],
    remediation: refusal.remediation,
  };
  return {
    ...createLifecycleResult(blocked),
    ...refusal.envelope,
    ok: false,
    exitCode: 2,
    reasonCodes: [refusal.reasonCode],
  };
}

function executeAction(request, inventory, selectionConfig = {}) {
  // Before any project copy, Host CLI or write.
  const refusal = retiredPackageSurface(request)
    || (PROJECT_SYNC_HOSTS[request.surface] && retiredProjectSync(request.surface, request.action,
      request.projectRoot ? path.resolve(request.projectRoot) : null));
  if (refusal) return retiredResult(request, refusal);
  const host = request.scope === 'project' && PROJECT_SYNC_HOSTS[request.surface];
  if (request.action === 'recover') return request.recover || host ? recoveryResult(request, selectionConfig) : unsupportedWriteResult(request, selectionConfig);
  if (request.action === 'update' && request.reset) return resetResult(request, inventory, selectionConfig);
  if (request.action === 'update' && request.all) return updateAllResult(request, inventory, selectionConfig);
  if (host && (['install', 'update', 'uninstall'].includes(request.action) || (request.action === 'plan' && request.projectRoot))) {
    return projectSyncResult(request, host, selectionConfig);
  }
  if (request.action === 'status') return statusResult(request, inventory, selectionConfig);
  if (request.action === 'verify' && !request.surface) {
    const statusReport = statusResult(request, inventory, selectionConfig);
    const report = consumerVerifyReport(statusReport, {
      expectProjectSurfaces: request.expectProjectSurfaces,
      upgradePlan: request.upgradePlan,
    });
    if (!request.consumerProbe) return report;
    const probes = runConsumerProbes({
      statusReport: { ...statusReport, summary: report.structural },
      env: selectionConfig.env,
    });
    const probeExitCode = ['FAIL', 'BLOCKED'].includes(probes.consumerProbe) ? 1 : 0;
    return { ...report, ...probes, exitCode: Math.max(report.exitCode, probeExitCode) };
  }
  if (request.action === 'plan' || request.action === 'verify') return readOnlyResult(request, inventory, selectionConfig);
  return unsupportedWriteResult(request, selectionConfig);
}

function execute(request, inventory, selectionConfig = {}) {
  const result = executeAction(request, inventory, selectionConfig);
  if (result.reasonCodes) return result;
  return { ...result, reasonCodes: (result.diagnostics || []).map((diagnostic) => diagnostic.code).filter(Boolean) };
}

module.exports = {
  createHostQueryCache,
  SURFACES,
  ACTIONS,
  SCOPES,
  MODES,
  AGENT_PROFILES,
  LIFECYCLE_VERDICTS,
  VERDICTS,
  parseRequest,
  helpFor,
  compileLifecyclePlan,
  createLifecycleResult,
  execute,
};
