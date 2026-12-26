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
const { retiredRoute, removedCommandMessage, nativeRemediation, lastUninstallRemediation } = require('./retired-install-routes');
const planBoundary = require('./plan-boundary-envelope');
const { installedAgyRoots, agyRemovalRemediation, agyNativeSteps } = require('./agy-plugin-install');
const { inspectStatus, listSurfaceResetCaches } = require('./dhpk-install-status');
const { consumerVerifyReport, PROJECT_SURFACES, ALL_SURFACES } = require('./dhpk-install-consumer-verify');
const { runConsumerProbes } = require('./dhpk-install-consumer-probe');
const {
  AGY_BLOCKED_CLASSIFICATIONS, cursorPackageAction,
} = require('./dhpk-install-status-remediation');
const { updateClaudeSurface, staleCopyBlocker } = require('./dhpk-install-claude-update');
const { GROK_REFUSAL } = require('./dhpk-install-status-grok');

const SURFACES = Object.freeze(['claude', 'codex-native', 'agent-plugin', 'cursor', 'agy-plugin', 'grok']);
const { installation_contract: contract } = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', '..', 'manifests', 'distribution-inventory.json'), 'utf8',
));
const ACTIONS = Object.freeze(contract.operations);
const SCOPES = Object.freeze(['project', 'user', 'local']);
const MODES = Object.freeze(['auto', 'copy', 'symlink', 'client-managed']);
const AGENT_PROFILES = Object.freeze(['core', 'extended', 'full']);
const LIFECYCLE_VERDICTS = Object.freeze(['INSTALL_PASS', 'CONSUMER_BLOCKED', 'NOT_RUN', 'BLOCKED']);
const VALUE_OPTIONS = new Set(['--scope', '--mode', '--source', '--agent-profile', '--agent', '--project-root']);
// Only the retired cursor surface reads --source in status.
const STATUS_OPTIONS = new Set(['--scope', '--project-root', '--offline', '--strict', '--json', '--help']);
const INSTALL_OPTIONS_HELP = [
  'options: --scope <project|user|local> --mode <auto|copy|symlink|client-managed> --project-root <dir> --source <source>',
  '         --skill <id> --standalone <id> --offline --strict --dry-run --yes --reset --purge --json --help',
  '--scope is required for plan, verify, install, update without --reset, and uninstall; --strict is only valid with status.',
].join('\n');
// A retired surface lists only its kept actions and the steps of its Host (ADR-0045).
function retiredHelp(surface) {
  const { hostName, nativeRoute, steps } = retiredRoute(surface, 'install');
  return [
    `usage: dhpk install ${surface} status [--project-root <dir>] [--offline] [--strict] [--json]`,
    'actions: status',
    `This surface is retired (ADR-0045).${nativeRoute ? ` Use the native route of ${hostName}:` : ''}`,
    ...steps.map((item) => `  ${item.command || item.summary}`),
    ...(surface === 'agy-plugin'
      ? ['This command replaces an existing directory. Back up its files first: see docs/platform-installation.md#native-agy.'] : []),
    'options: --project-root <dir> --offline --strict --json --help',
    '',
  ].join('\n');
}
function grokHelp() {
  return [
    'usage: dhpk install grok status [--project-root <dir>] [--offline] [--strict] [--json]',
    'actions: status',
    GROK_REFUSAL,
    'options: --project-root <dir> --offline --strict --json --help',
    '',
  ].join('\n');
}
const CONSUMER_VERIFY_USAGE = 'dhpk install verify [--project-root <dir>] [--offline] [--strict] [--json] [--upgrade-plan] [--consumer-probe] [--expect-project-surfaces <list>]';
const CONSUMER_PROBE_HELP = '--consumer-probe runs one model canary per configured Host using the current login. '
  + 'Host CLIs run inside the project root and honour its hooks and MCP configuration, so use this flag only on trusted checkouts.';
const HELP = [
  'usage: dhpk install <surface> <action> [options]',
  '       dhpk install status --all [--project-root <dir>] [--scope <project|user|local>] [--offline] [--strict] [--json]',
  '       dhpk install update --all [--project-root <dir>] [--dry-run] [--yes] [--reset] [--purge] [--json]',
  '       update --all previews changes unless you pass --yes.',
  '       dhpk install <surface> update --reset [--purge] [--dry-run] [--yes] [--json]',
  `       ${CONSUMER_VERIFY_USAGE}`,
  `surfaces: ${SURFACES.join(' | ')}`,
  `actions: ${ACTIONS.join(' | ')}`,
  'verify: <surface> verify is the plan and distribution check; dhpk-install verify is the consumer structural acceptance check',
  `        ${CONSUMER_PROBE_HELP}`,
  INSTALL_OPTIONS_HELP,
  '',
].join('\n');

function helpFor({ surface = null, action = null, all = false } = {}) {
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
    return 'usage: dhpk install status --all [--project-root <dir>] [--scope <project|user|local>] [--offline] [--strict] [--json]\n'
      + 'options: --all --project-root <dir> --scope <project|user|local> --offline --strict --json --help\n';
  }
  if (!surface) return HELP;
  if (surface === 'grok') return grokHelp();
  if (retiredRoute(surface, 'install')) return retiredHelp(surface);
  const { operations } = contract.surfaces[surface];
  const actions = Object.keys(operations).filter((name) => operations[name] === 'READ_ONLY');
  if (!action) {
    return `usage: dhpk install ${surface} <action> [options]\n`
      + `actions: ${actions.join(' | ')}\n`
      + (['claude', 'codex-native'].includes(surface)
        ? `reset: dhpk install ${surface} update --reset [--purge] [--dry-run] [--yes]\n` : '')
      + `${INSTALL_OPTIONS_HELP}\n`;
  }
  if (action === 'status') return `usage: dhpk install ${surface} status [options]\noptions: ${[...STATUS_OPTIONS].join(' ')}\n`;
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
  if (surface === 'cursor') return 'project';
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
  if (argv[0] === 'codex-sync' || argv.includes('--recover') || (SURFACES.includes(argv[0]) && argv[1] === 'recover')) {
    throw failure(removedCommandMessage(), 'RETIRED_ROUTE');
  }
  if (argv[0] === 'status') return parseAllStatusRequest(argv.slice(1));
  if (argv[0] === 'update') return parseAllUpdateRequest(argv.slice(1));
  if (argv[0] === 'verify') return parseConsumerVerifyRequest(argv.slice(1));
  const [surface, action, ...rest] = argv;
  if (surface.startsWith('-')) rejectLeadingOption(surface, action);
  if (surface === 'codex') {
    throw failure("unknown surface 'codex'; use canonical surface 'codex-native', or run 'dhpk-install status --all'");
  }
  if (!SURFACES.includes(surface)) throw failure(`unknown surface '${surface}'`);
  if (action === '--help' || action === '-h') {
    validateTrailingHelpArgs(rest);
    return Object.freeze({ help: true, surface, action: null });
  }
  if (!action) throw failure('usage: dhpk install <surface> <action> [options]');
  if (action.startsWith('-')) rejectLeadingOption(action, rest[0]);
  // Before the action and option checks: no other command line of grok is valid.
  if (surface === 'grok' && action !== 'status') throw failure(GROK_REFUSAL, 'UNSUPPORTED_ACTION');
  if (!Object.hasOwn(contract.surfaces[surface].operations, action)) {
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
  const unread = action === 'status' && rest.find((option) => option.startsWith('--') && !STATUS_OPTIONS.has(option)
    && !(surface === 'cursor' && option === '--source'));
  if (unread) throw failure(`${unread.split('=')[0]} has no effect with status; status accepts ${[...STATUS_OPTIONS].join(' ')}`);
  if (request.standaloneSkillIds.length > 0 && request.skillIds.length > 0) {
    throw failure('--standalone cannot be combined with --skill');
  }
  if (action !== 'status') {
    request.scope = request.scope || defaultScope(surface);
    // A reset covers every scope that status finds, and a retired action is refused in any scope.
    const needsScope = !request.reset && !retiredRoute(surface, action);
    if (!request.scope && needsScope && !help) throw failure(`--scope is required for '${surface}'`);
  }
  // Accepted so that an old cursor command line ends with RETIRED_ROUTE.
  if ((request.migrate || request.legacyUpdate) && (surface !== 'cursor' || action !== 'update')) {
    throw failure('--migrate and --update are only valid with cursor update');
  }
  validateResetFlags(request, { requireUpdateAction: true });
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
      ? agyRemovalRemediation(installedAgyRoots(home))
      : ['This lifecycle action is not enabled until its adapter has receipt and ArtifactStore characterization.'],
  });
}

// The refusal of a write or plan on a retired surface. `cursor` keeps only
// status; the uninstall of the other surfaces stays NOT_IMPLEMENTED.
function retiredPackageSurface(request, env) {
  if (!request.surface) return null;
  if (request.surface !== 'cursor' && !['plan', 'verify', 'install', 'update'].includes(request.action)) return null;
  const refusal = retiredRoute(request.surface, request.action);
  if (!refusal) return null;
  const remediation = request.surface === 'agy-plugin'
    ? agyNativeSteps(installedAgyRoots(env.HOME || os.homedir()))
    : [
      ...(request.action === 'uninstall' ? [lastUninstallRemediation('This release cannot uninstall a project sync.')] : []),
      ...nativeRemediation(request.surface),
    ];
  const blocker = planBoundary.blocker({ reasonCode: refusal.reasonCode, message: refusal.message, remediation });
  return { ...refusal, remediation, envelope: planBoundary.blockedEnvelope([blocker]) };
}

function resolveSourceRoot(request, selectionConfig) {
  const localRoot = selectionConfig.root || path.resolve(__dirname, '..', '..');
  if (request.surface !== 'cursor' || !request.source || request.source === 'local') return { root: localRoot };
  const root = path.resolve(request.source);
  try {
    if (fs.statSync(root).isDirectory()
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
  // Grok Build has no dhpk plan: its plugins are not installed by dhpk.
  if (!request.all && request.surface && request.surface !== 'grok') {
    const planRequest = request.scope ? request : { ...request, scope: defaultScope(request.surface) || 'project' };
    const compiled = compileLifecyclePlan(planRequest, inventory, selectionConfig);
    if (compiled.ok) plan = compiled.value;
  }
  return inspectStatus({
    request,
    root,
    inventory,
    sourceVersion: selectionConfig.sourceVersion || '0.0.0',
    plan,
    env: selectionConfig.env || process.env,
    spawn: selectionConfig.spawn,
  });
}

const UPDATE_ALL_STOP_CODES = Object.freeze([
  'AMBIGUOUS_TARGETS',
  ...AGY_BLOCKED_CLASSIFICATIONS,
]);
const HOST_OWNED_SURFACES = Object.freeze(['codex-native', 'agent-plugin']);
const CURSOR_CACHE_ACTION = 'Update or uninstall the dhpk marketplace plugin in Cursor\'s Plugins/Marketplace UI, then reload or restart Cursor.';

function surfaceInstalledVersion(surfaceReport) {
  if (!surfaceReport || !surfaceReport.scopes) return null;
  for (const scope of Object.values(surfaceReport.scopes)) {
    if (scope && typeof scope.installedVersion === 'string' && scope.installedVersion) return scope.installedVersion;
  }
  return null;
}

function surfaceStopDiagnostic(surfaceReport) {
  const diagnostics = surfaceReport && Array.isArray(surfaceReport.diagnostics) ? surfaceReport.diagnostics : [];
  const blockers = diagnostics.filter((item) => item && item.severity === 'blocked');
  const stops = blockers.filter((item) => item.stopsUpdate !== false);
  const known = stops.find((item) => UPDATE_ALL_STOP_CODES.includes(item.code));
  if (known) return known;
  if (surfaceReport && surfaceReport.state === 'BLOCKED' && (stops.length || !blockers.length)) {
    return stops.find((item) => item.code) || { code: 'BLOCKED', message: 'BLOCKED' };
  }
  return null;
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
      // A caller can supply the project via its control environment. Use that
      // cwd on cache misses too, so the key describes the actual query.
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

// The row of a retired AGY install, Cursor package or leftover receipt; status
// names the steps.
function retiredPackageOutcome(surfaceReport) {
  const found = (surfaceReport?.diagnostics || []).filter((item) => item.code === 'RETIRED_ROUTE');
  if (!found.length) return null;
  return {
    result: 'RETIRED',
    reasonCode: found[0].code,
    reason: found[0].message,
    remediation: planBoundary.uniqueRemediation(found.flatMap((item) => item.remediation || [])),
  };
}

// The native AGY package is updated by its own client.
function nativeAgyOutcome(surfaceReport) {
  if (surfaceReport?.classification !== 'NATIVE_PACKAGE') return null;
  const drift = (surfaceReport.diagnostics || []).find((item) => item.code === 'VERSION_DRIFT');
  if (!drift) return { result: 'CURRENT', reasonCode: null, reason: null };
  return { result: 'HOST_OWNED', reasonCode: drift.code, reason: drift.message, remediation: drift.remediation };
}

function hostOwnedOutcome(surface, surfaceReport, hostActions) {
  if (surface === 'cursor') {
    const actions = (surfaceReport.diagnostics || [])
      .filter((item) => item && item.packageName)
      .map(() => cursorPackageAction());
    hostActions.push(...actions.map((action) => ({ surface: 'cursor', action })));
    return retiredPackageOutcome(surfaceReport) || {
      result: 'HOST_OWNED',
      reasonCode: actions.length > 0 ? 'VERSION_DRIFT' : null,
      reason: actions.join(' ') || 'Cursor user-scope packages are host-owned',
    };
  }
  if (HOST_OWNED_SURFACES.includes(surface)) {
    const action = surface === 'codex-native'
      ? 'Update dhpk@dhpk with the Codex client marketplace commands.'
      : 'Update the managed Agent Plugin through the client-owned route.';
    const retired = retiredPackageOutcome(surfaceReport);
    // A leftover receipt does not take the update of an installed plugin away.
    if (!retired || (surface === 'codex-native' && surfaceReport.installed)) hostActions.push({ surface, action });
    return retired || { result: 'HOST_OWNED', reasonCode: null, reason: action };
  }
  return null;
}

// Grok Build manages its own plugins: dhpk changes nothing and names the step.
// A client that could not be asked is not reported as absent. A copy of Claude
// Code with no finding after its update in this run needs no step.
function grokOutcome(surfaceReport, hostActions, { claudeChanged }) {
  if (surfaceReport.state === 'ABSENT') return { result: 'ABSENT', reasonCode: 'ABSENT', reason: 'grok has no install' };
  if (!surfaceReport.installed) {
    return { result: 'HOST_OWNED', reasonCode: 'GROK_UNAVAILABLE', reason: surfaceReport.reason };
  }
  const found = surfaceReport.diagnostics.find((item) => item.severity === 'drift');
  if (claudeChanged && !found && surfaceReport.loadsClaudeCopy) {
    return { result: 'CURRENT', reasonCode: null, reason: null };
  }
  const { summary, command } = found?.remediation[0] || surfaceReport.nextStep;
  const action = command ? `${summary} \`${command}\`` : summary;
  hostActions.push({ surface: 'grok', action });
  return { result: 'HOST_OWNED', reasonCode: found?.code || null, reason: action };
}

// The reset removes nothing for Grok Build.
function grokResetRow(before, after, claudeChanged) {
  const base = { surface: 'grok', kept: [], refused: [], invalid: [], hostActions: [] };
  return resetRow(base, {
    ...grokOutcome(after, base.hostActions, { claudeChanged }),
    oldVersion: surfaceInstalledVersion(before),
    newVersion: surfaceInstalledVersion(after),
  });
}

// The reset of a retired surface removes nothing, not even a cache.
function retiredResetRow(surface, surfaceReport) {
  if (!retiredRoute(surface, 'update')) return null;
  const base = { surface, kept: [], refused: [], invalid: [], hostActions: [] };
  const stop = surface === 'cursor' ? null : stopOutcome(surfaceReport);
  const retired = stop || nativeAgyOutcome(surfaceReport) || retiredPackageOutcome(surfaceReport);
  if (!retired) {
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
  };
  const before = statusSnapshot(request, inventory, cachedSelection, { strict: false });
  const rows = [];
  const skipped = [];
  const hostActions = [];
  // Per-row facts that are not part of the output rows.
  const outcomes = new Map();

  for (const surface of ALL_SURFACES) {
    const surfaceReport = before.surfaces[surface];
    // A stale Cursor cache is information: it gives no row, result or reason.
    if (surface === 'cursor' && surfaceReport?.diagnostics.some((item) => item.code === 'CACHE_DRIFT')) {
      hostActions.push({ surface, action: CURSOR_CACHE_ACTION });
    }
    if (!surfaceReport?.installed && !retiredPackageOutcome(surfaceReport)) {
      skipped.push(surface);
      continue;
    }
    const oldVersion = surfaceInstalledVersion(surfaceReport);
    const stop = surface === 'cursor' ? null : surfaceStopDiagnostic(surfaceReport);
    let outcome;
    if (stop) {
      outcome = { result: 'BLOCKED', reasonCode: stop.code, reason: stop.message || stop.code };
    } else if (surface === 'grok') {
      // A Claude update of this run can change the copy that Grok Build loads.
      const claudeChanged = Boolean(outcomes.get('claude')?.changed);
      const current = claudeChanged
        ? statusSnapshot(request, inventory, cachedSelection, { strict: false }).surfaces.grok
        : surfaceReport;
      outcome = grokOutcome(current, hostActions, { claudeChanged });
    } else if (surface === 'claude') {
      if (!request.dryRun) hostQueryCache.clear();
      outcome = updateClaudeSurface(request, env, { sourceVersion: selectionConfig.sourceVersion, report: surfaceReport });
      if (!request.dryRun) hostQueryCache.clear();
    } else {
      // A retired route is never updated; its row says how to leave it.
      outcome = hostOwnedOutcome(surface, surfaceReport, hostActions)
        || nativeAgyOutcome(surfaceReport)
        || retiredPackageOutcome(surfaceReport)
        || { result: 'CURRENT', reasonCode: null, reason: null };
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
  const exitCode = failed ? 2 : (request.dryRun ? 0 : after.exitCode);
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
  };
}

function stopOutcome(surfaceReport) {
  const stop = surfaceStopDiagnostic(surfaceReport);
  return stop && { result: 'BLOCKED', reasonCode: stop.code, reason: stop.message || stop.code };
}

// The outcome of the update that a reset of `claude` starts with.
function updateForReset(request, surfaceReport, selectionConfig, env) {
  if (!surfaceReport?.installed) {
    return { result: 'CURRENT', reason: 'No plugin installed. Cache cleanup only.' };
  }
  return updateClaudeSurface(request, env, { sourceVersion: selectionConfig.sourceVersion, report: surfaceReport });
}

// `claude` and `codex-native` are reset; the other surfaces are retired.
// `run.changedByHost` collects the surfaces that a Host update changed.
function resetSurface(request, surface, surfaceReport, selectionConfig, env, targetVersion, run) {
  const home = env.HOME || os.homedir();
  const installed = Boolean(surfaceReport?.installed);
  const preview = resetPreview(request);
  const oldVersion = surfaceInstalledVersion(surfaceReport);
  const hostReset = surface === 'claude';
  let update = hostReset
    ? stopOutcome(surfaceReport) || updateForReset({ ...request, dryRun: preview }, surfaceReport, selectionConfig, env)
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
  const wouldRemove = removable.map((entry) => entry.path);
  const base = { surface, kept, refused, invalid, hostActions: [] };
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
  if (!hostReset && !wouldRemove.length) {
    return resetRow(base, { result: 'CURRENT', oldVersion, newVersion: oldVersion });
  }
  if (preview) return resetRow(base, { result: 'PLANNED', oldVersion, newVersion: targetVersion, wouldRemove });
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
  return resetRow(base, { result: 'RESET', oldVersion, newVersion: targetVersion, removed, wouldRemove: removed });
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
    changedByHost: new Set(),
    readReport: (surface) => reportFor(readStatus(false), surface),
  };
  for (const surface of surfaces) {
    const report = reportFor(before, surface);
    const claudeChanged = run.changedByHost.has('claude');
    let row = (surface === 'grok'
      ? grokResetRow(report, claudeChanged ? run.readReport(surface) : report, claudeChanged)
      : retiredResetRow(surface, report))
      || resetSurface(request, surface, report, cfg, env, targetVersion, run);
    // A leftover receipt of a surface that stays is named when the reset has nothing to do.
    const leftover = ['ABSENT', 'CURRENT'].includes(row.result) && retiredPackageOutcome(report);
    if (leftover) row = { ...row, ...leftover };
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
  const verdict = failed ? 'BLOCKED' : (preview ? 'NOT_RUN' : 'INSTALL_PASS');
  const exitCode = failed ? 2 : (after ? after.exitCode : 0);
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
    restoreCommand: null,
    remediation: rows.flatMap((row) => row.remediation || []),
    status: after,
    lifecycle: { verdict },
    verdict,
    mutation: {
      performed: !preview && (
        removed.length > 0 || run.changedByHost.size > 0 || rows.some((row) => row.result === 'RESET')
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
  const refusal = retiredPackageSurface(request, selectionConfig.env || process.env);
  if (refusal) return retiredResult(request, refusal);
  if (request.action === 'update' && request.reset) return resetResult(request, inventory, selectionConfig);
  if (request.action === 'update' && request.all) return updateAllResult(request, inventory, selectionConfig);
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
  LIFECYCLE_VERDICTS,
  VERDICTS,
  parseRequest,
  helpFor,
  createLifecycleResult,
  execute,
};
