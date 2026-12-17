'use strict';

// Codex / Cursor project-local installer (js-projection-journal stage 3).
//
// A one-for-one port of the Python program that scripts/hooks/
// install-codex-skills.sh embedded until js-projection-journal stage 5. Function
// names mirror the Python ones in camelCase and keep its control flow, messages,
// file formats, and exit codes. Python globals are closure state of one installer run.
//
// Differences from the Python, by design (ADR-0036):
// - Node has no openat/dir_fd. Where the Python pinned a directory
//   descriptor, the port re-validates the parent chain for symlinks right
//   before acting, opens leaves with O_NOFOLLOW, and re-checks with lstat; the
//   project install lock keeps other installers out. The remaining
//   check-to-use window is an accepted residual risk.
// - Transaction bookkeeping is one Projection Journal (projection-journal.js)
//   instead of the retired Python Host journal and pending-rollback lists.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const compat = require('./python-compat');
const { createInstallerFilesystem } = require('./codex-filesystem');
const { createInstallerReconciliation } = require('./codex-reconciliation');
const {
  versionBoundaryMessage: nodeVersionBoundaryMessage,
  TREE_FINGERPRINT_ALGORITHM,
  isBytecodeName,
} = require('../content-fingerprint');
const { runSafeProbe: runHostCliProbe, resolveCodexProbeTimeoutMs, projectOverlapsSource } = require('../host-observation');

const {
  ValueError,
  OSError,
  ProviderReceiptTooLarge,
  InstallerExit,
  isExit,
  isOSError,
  isValueError,
  isOSOrValueError,
  rethrowExit,
  errnoIs,
  errorText,
  pyRepr,
  pyJsonDumps,
  pyJsonLoads,
  pySorted,
  isDict,
  isStr,
  lstatOrNull,
  lexists,
  pathExists,
  isLink,
  isDirFollow,
  isFileFollow,
  realpath,
  sha256,
  utcStamp,
} = compat;
const { addCursorCacheDriftWarnings } = require('./project-sync');
const { nativeReceiptFingerprintIssue } = require('./project-sync-receipts');

// The installer's own code. These are static requires on purpose: they resolve
// against this file, so a checkout runs the checkout's modules and
// scripts/lib/installer-modules.js can see every module the packaged Skill must ship.
// None is ever looked up under the artifact being installed (DHPK_PLUGIN_ROOT /
// DHPK_INSTALLER_ROOT), which is data and may be user supplied.
const journalCore = require('../projection-journal');
const publisherModule = require('../project-agent-projection-publisher');
const sharedBindings = require('../shared-projection-bindings');
const portableSkillMetadata = require('../portable-skill-metadata');
const planBoundary = require('../plan-boundary-envelope');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;

// One row per Host: the shell entry's DHPK_* shape (read by codex-cli.js) and
// the Host-specific names the installer itself needs.
const HOSTS = Object.freeze({
  codex: Object.freeze({
    srcRel: 'codex',
    destRel: '.codex',
    sourceKinds: 'skills,agents',
    installerName: 'install-codex-skills',
    surfaceLabel: 'Codex',
    sharedProjectionHost: 'codex',
    declaredProjectionHostKey: 'codex-sync',
    consumerEvidenceEnvKey: 'DHPK_CODEX_CONSUMER_EVIDENCE',
  }),
  cursor: Object.freeze({
    srcRel: 'cursor',
    destRel: '.cursor',
    sourceKinds: 'skills,agents,rules,commands',
    installerName: 'install-cursor-harness',
    surfaceLabel: 'Cursor',
    sharedProjectionHost: 'cursor',
    declaredProjectionHostKey: 'cursor',
    consumerEvidenceEnvKey: 'DHPK_CURSOR_CONSUMER_EVIDENCE',
  }),
});

const SCHEMA_VERSION = 3;
const BACKUP_DIR = '.dhpk-backups';
const RESERVED_NAMESPACE = 'dhpk';
const CODEX_NATIVE_PLUGIN_ID = 'dhpk@dhpk';
const PROVIDER_QUERY_OUTPUT_LIMIT = 1024 * 1024;
const PROVIDER_RECEIPT_BYTES_LIMIT = 1024 * 1024;
const PROVIDER_RECEIPT_ENTRY_LIMIT = 512;
const PROVIDER_RECEIPT_PATH_LIMIT = 64;
const PROVIDER_RECEIPT_VERSION_LIMIT = 128;
const ENTRY_LEGACY_MARKER = 'legacy';
const DEPENDENCY_GATED_KINDS = Object.freeze(['commands', 'agents']);
const SKILL_REF_RE = /skills\/([A-Za-z0-9._-]+)\//g;
const HEX64 = /^[0-9a-fA-F]{64}$/;

// Python truthiness: None, False, 0, '', and empty containers are false.
function pyTruthy(value) {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof compat.PyFloat) return value.value !== 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

// str(value) for the scalar values a receipt can hold.
function pyStr(value) {
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (value instanceof compat.PyFloat) return compat.pyJsonDumps(value);
  if (typeof value === 'object') return compat.pyJsonDumps(value).replace(/"/g, "'");
  return String(value);
}

// shutil.which: the first executable regular file named `name` on PATH.
function which(name, env) {
  for (const directory of String(env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch (_) {
      // not here
    }
  }
  return null;
}

// Path-based stand-ins for the Python's directory descriptors. A "directory
// handle" is an absolute path whose every component below the root has been
// checked to be a physical directory.
function createInstaller(env, io = {}) {
  const PLUGIN_ROOT = env.DHPK_PLUGIN_ROOT;
  // Data only: a second tree the source symlinks of PLUGIN_ROOT may point into.
  // Nothing is ever loaded or executed from it.
  const INSTALLER_ROOT = env.DHPK_INSTALLER_ROOT || PLUGIN_ROOT;
  const PROJECT_ROOT = env.DHPK_PROJECT_ROOT;
  const HARNESS_KIND = env.DHPK_HARNESS_KIND || 'codex';
  // An unknown kind has no row: Codex wording, and no shared projection.
  const HOST = Object.prototype.hasOwnProperty.call(HOSTS, HARNESS_KIND) ? HOSTS[HARNESS_KIND] : null;
  const SURFACE_LABEL = HOST ? HOST.surfaceLabel : 'Codex';
  const SRC_REL = env.DHPK_SRC_REL || 'codex';
  const DEST_REL = env.DHPK_DEST_REL || '.codex';
  const SOURCE_KINDS = Object.freeze(String(env.DHPK_SOURCE_KINDS || 'skills,agents').split(',').map((kind) => kind.trim()).filter(Boolean));
  const MANAGED_KINDS = Object.freeze([...SOURCE_KINDS, 'supporting_assets']);
  const INSTALLER_NAME = env.DHPK_INSTALLER_NAME || 'install-codex-skills';
  const INSTALLER_SCRIPT = `scripts/hooks/${INSTALLER_NAME}.sh`;
  const CODEX_SRC = path.join(PLUGIN_ROOT, SRC_REL);
  const CODEX_ROOT = path.join(PROJECT_ROOT, DEST_REL);
  const MANIFEST = path.join(CODEX_ROOT, '.dhpk-installed.json');
  let MODE = env.DHPK_MODE || 'symlink';
  const MODE_EXPLICIT = env.DHPK_MODE_EXPLICIT === '1';
  const UPDATE = env.DHPK_UPDATE === '1';
  const MIGRATE = env.DHPK_MIGRATE === '1';
  const UNINSTALL = env.DHPK_UNINSTALL === '1';
  const PLAN = env.DHPK_PLAN === '1';
  const RECOVER = env.DHPK_RECOVER === '1';
  const JSON_OUTPUT = env.DHPK_JSON_OUTPUT === '1';
  const ADOPT_PATHS = String(env.DHPK_ADOPT_PATHS || '').split(/\r?\n/).filter(Boolean);
  const REQUESTED_SKILL_IDS = String(env.DHPK_SKILL_IDS || '').split(/\r?\n/).filter(Boolean);
  let BACKUP_RUN = `${utcStamp()}-${process.pid}`;
  const PROVIDER_QUERY_TIMEOUT_MS = resolveCodexProbeTimeoutMs(env);

  // print(): stdout, with the installer name substituted into the tag.
  const stdout = [];
  const errors = [];
  let resultPlan = null;
  let runConsumerGitignoreLines = null;
  let counts = null;
  let outcomeBoundary = null;
  const reasonCodes = new Set();
  const print = (text = '', { stderr = false } = {}) => {
    const line = String(text).replace('[install-codex-skills]', `[${INSTALLER_NAME}]`);
    (stderr ? errors : stdout).push(`${line}\n`);
  };
  const printErr = (text) => print(text, { stderr: true });
  const exit = (code, reasonCode) => {
    if (reasonCode) reasonCodes.add(reasonCode);
    throw new InstallerExit(code);
  };

  // Remediation commands a `--plan --json` envelope names (#1584).
  const PROJECT_ARG = `--project-root ${planBoundary.shellWord(PROJECT_ROOT)}`;
  const lifecycleCommand = (action) => (HOST
    ? `dhpk-install ${HOST.declaredProjectionHostKey} ${action} ${PROJECT_ARG}`
    : `${INSTALLER_SCRIPT}${action === 'install' ? '' : ` --${action}`}`);
  const RECOVER_COMMAND = `dhpk-install --recover ${PROJECT_ARG}`;
  const isCopy = (record) => isDict(record) && record.mode === 'copy';
  const manifestCopy = () => { try { return isCopy(readManifestDocument()); } catch { return false; } };
  const transitionRemediation = (copy) => planBoundary.versionBoundaryRemediation({
    surface: declaredProjectionHostKey(), projectRoot: PROJECT_ROOT, copy: copy === true,
    uninstallCommand: lifecycleCommand('uninstall'),
  });
  const reportStaleReceipt = () => {
    outcomeBoundary = planBoundary.staleReceiptBoundary({
      surface: declaredProjectionHostKey(), projectRoot: PROJECT_ROOT, copy: MODE === 'copy',
      affectedPath: lexists(MANIFEST) ? projectRelative(MANIFEST) : null,
    });
  };
  const projectRelative = (absolute) => path.relative(PROJECT_ROOT, absolute).split(path.sep).join('/');

  // Evidence collections persisted in the receipt; paths are relative to the
  // project or the destination root.
  const evidencePaths = {
    created: [],
    updated: [],
    adopted: [],
    migrated: [],
    retired: [],
    collisions: [],
    deferred: [],
    orphaned: [],
  };
  const evidenceOwnership = {};
  const backupRecords = [];

  // Selection is resolved before source discovery and carried into receipts.
  let SELECTION_PROFILE_ID = null;
  let SELECTION_COMPATIBILITY = null;
  let SELECTION_POLICY_VERSION = null;
  let SELECTION_CANONICAL_IDS = null;
  let SELECTION_EMITTED_IDS = null;
  let SELECTION_RUNTIME_IDS = null;
  let SELECTION_FINGERPRINT = null;
  let SELECTION_SURFACE_FINGERPRINT = null;
  const EXCLUDED_SOURCE_ENTRIES = [];

  function recordPath(kind, relative) {
    if (!isStr(relative) || !relative) return;
    if (!evidencePaths[kind]) evidencePaths[kind] = [];
    const bucket = evidencePaths[kind];
    if (!bucket.includes(relative)) bucket.push(relative);
  }

  function recordOwnership(relative, classification) {
    if (isStr(relative) && relative) evidenceOwnership[relative] = classification;
  }

  function isWithin(candidate, root) {
    const resolved = realpath(candidate);
    const base = realpath(root);
    return resolved === base || resolved.startsWith(base + path.sep);
  }

  // ---------------------------------------------------------------------
  // Provider check

  function runBoundedProviderQuery(codex) {
    const result = runHostCliProbe(codex, ['plugin', 'list', '--json'], {
      env,
      timeoutMs: PROVIDER_QUERY_TIMEOUT_MS,
      maxBuffer: PROVIDER_QUERY_OUTPUT_LIMIT,
      encoding: 'buffer',
      reapGroup: 'always',
      spawn: (...args) => childProcess.spawnSync(...args),
    });
    const probe = { exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, durationMs: result.durationMs };
    if (result.error || result.exitCode !== 0) return { output: null, probe };
    if (result.stdout.length + result.stderr.length > PROVIDER_QUERY_OUTPUT_LIMIT) return { output: null, probe };
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return { output: [decoder.decode(result.stdout), decoder.decode(result.stderr)], probe };
  }

  // Best-effort evidence about the native dhpk Codex plugin; an enabled native
  // plugin is a hard preflight blocker handled by the caller.
  function probeCodexNativePlugin() {
    if (UNINSTALL) return { status: 'NOT_APPLICABLE' };
    if (HARNESS_KIND !== 'codex') return { status: 'NOT_APPLICABLE' };
    const codex = which('codex', env);
    if (!codex) return { status: 'UNAVAILABLE' };
    let query;
    try {
      query = runBoundedProviderQuery(codex);
    } catch (_) {
      return { status: 'UNAVAILABLE' };
    }
    if (query.output === null) return { status: 'UNAVAILABLE', probe: query.probe };
    let payload;
    try {
      payload = JSON.parse(query.output[0]);
    } catch (_) {
      return { status: 'UNAVAILABLE', probe: query.probe };
    }
    if (!isDict(payload) || !Array.isArray(payload.installed)) return { status: 'UNAVAILABLE' };
    let disabledMatch = null;
    let malformedMatch = false;
    for (const entry of payload.installed) {
      if (!isDict(entry) || entry.pluginId !== CODEX_NATIVE_PLUGIN_ID) continue;
      if (typeof entry.enabled !== 'boolean') {
        malformedMatch = true;
        continue;
      }
      if (entry.enabled) {
        const result = { status: 'ENABLED', pluginId: CODEX_NATIVE_PLUGIN_ID, enabled: true };
        if (isStr(entry.version) && entry.version) result.version = entry.version;
        return result;
      }
      disabledMatch = entry;
    }
    if (malformedMatch) return { status: 'UNAVAILABLE' };
    if (disabledMatch === null) return { status: 'AVAILABLE' };
    const result = { status: 'DISABLED', pluginId: CODEX_NATIVE_PLUGIN_ID, enabled: false };
    if (isStr(disabledMatch.version) && disabledMatch.version) result.version = disabledMatch.version;
    return result;
  }

  // Bounded, read-only receipt evidence for a provider conflict.
  function inspectReceiptForProviderBlock() {
    const evidence = { status: 'MISSING', pluginVersion: null, brokenSymlinkPaths: [] };
    if (lexists(CODEX_ROOT) && isLink(CODEX_ROOT)) {
      evidence.status = 'UNAVAILABLE';
      return evidence;
    }
    if (!lexists(MANIFEST)) return evidence;
    let receiptStat;
    try {
      receiptStat = fs.lstatSync(MANIFEST);
    } catch (_) {
      evidence.status = 'UNAVAILABLE';
      return evidence;
    }
    if (!receiptStat.isFile()) {
      evidence.status = 'UNAVAILABLE';
      return evidence;
    }
    let receipt;
    try {
      receipt = readBoundedProviderReceipt();
    } catch (error) {
      rethrowExit(error);
      evidence.status = error instanceof ProviderReceiptTooLarge ? 'UNAVAILABLE' : 'MALFORMED';
      return evidence;
    }
    if (!isDict(receipt)) {
      evidence.status = 'MALFORMED';
      return evidence;
    }
    evidence.status = 'FOUND';
    const pluginVersion = receipt.plugin_version;
    if (isStr(pluginVersion) && pluginVersion) evidence.pluginVersion = Array.from(pluginVersion).slice(0, PROVIDER_RECEIPT_VERSION_LIMIT).join('');
    const managed = receipt.managed_entries;
    if (!isDict(managed)) return evidence;
    let scannedEntries = 0;
    let truncated = false;
    for (const kind of MANAGED_KINDS) {
      const entries = managed[kind];
      if (!isDict(entries)) continue;
      for (const name of pySorted(Object.keys(entries))) {
        scannedEntries += 1;
        if (scannedEntries > PROVIDER_RECEIPT_ENTRY_LIMIT) {
          truncated = true;
          break;
        }
        const entry = entries[name];
        if (!isDict(entry) || entry.mode !== 'symlink') continue;
        const relative = entry.destination || entry.source;
        if (!isStr(relative) || relative.length > 4096) continue;
        const recordedSource = entry.source || entry.destination;
        if (!isStr(recordedSource)) continue;
        let destination;
        try {
          destination = safeDestination(relative);
        } catch (error) {
          if (isOSOrValueError(error)) continue;
          throw error;
        }
        if (!isLink(destination) || pathExists(destination)) continue;
        let owned;
        try {
          owned = isOwned(entry, destination);
        } catch (error) {
          rethrowExit(error);
          owned = false;
        }
        if (!owned) continue;
        if (evidence.brokenSymlinkPaths.length >= PROVIDER_RECEIPT_PATH_LIMIT) {
          truncated = true;
          continue;
        }
        evidence.brokenSymlinkPaths.push(relative);
      }
      if (truncated && scannedEntries > PROVIDER_RECEIPT_ENTRY_LIMIT) break;
    }
    evidence.brokenSymlinkPaths = pySorted(evidence.brokenSymlinkPaths);
    if (truncated) evidence.brokenSymlinkPathsTruncated = true;
    return evidence;
  }

  function readBoundedProviderReceipt() {
    const root = openRelativeDirectory('', { create: false });
    const target = path.join(root, path.basename(MANIFEST));
    const descriptor = fs.openSync(target, fs.constants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    try {
      if (!fs.fstatSync(descriptor).isFile()) throw new ValueError('provider diagnostic receipt is not a regular file');
      const chunks = [];
      let total = 0;
      const buffer = Buffer.alloc(65536);
      while (total <= PROVIDER_RECEIPT_BYTES_LIMIT) {
        const count = fs.readSync(descriptor, buffer, 0, Math.min(65536, PROVIDER_RECEIPT_BYTES_LIMIT + 1 - total), null);
        if (count === 0) break;
        chunks.push(Buffer.from(buffer.subarray(0, count)));
        total += count;
      }
      if (total > PROVIDER_RECEIPT_BYTES_LIMIT) throw new ProviderReceiptTooLarge('provider diagnostic receipt exceeds the read limit');
      return pyJsonLoads(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } finally {
      fs.closeSync(descriptor);
    }
  }

  // ---------------------------------------------------------------------
  // Source and destination path safety

  // Reject unsafe source links; rollback may retain broken links.
  const {
    validateSourceTree, ensureCodexRootSafe, ensureManifestSafe, normpath, safeDestination, validateFdName,
    openRelativeDirectory, fdEntryExists, fsyncFdEntry, removeFdEntry, copyFdEntry, treeFingerprintFdEntry,
    treeFingerprintFdDirectory, treeFingerprintPath,
  } = createInstallerFilesystem({
    CODEX_ROOT, DEST_REL, MANIFEST, PLUGIN_ROOT, isWithin,
  });


  function versionBoundaryMessage(field, ...observed) {
    return observed.length === 0 ? nodeVersionBoundaryMessage(field) : nodeVersionBoundaryMessage(field, observed[0]);
  }

  // tree-merkle-v1 for a record that names it; anything else fails closed.
  function recordFingerprintAlgorithm(record) {
    const issue = nativeReceiptFingerprintIssue(record);
    if (issue) {
      const observed = issue === 'MISSING_FINGERPRINT_ALGORITHM' ? undefined : record.fingerprint_algorithm;
      throw withReasonCode(new ValueError(versionBoundaryMessage('fingerprint_algorithm', observed)), issue);
    }
    return TREE_FINGERPRINT_ALGORITHM;
  }

  // A stable plan reasonCode on a fail-closed error (#1584).
  function withReasonCode(error, reasonCode) {
    error.reasonCode = reasonCode;
    return error;
  }

  function safeInventoryRelative(relative, label) {
    if (!isStr(relative) || !relative || relative.includes('\x00') || relative.includes('\\')) throw new ValueError(`${label} is not a valid relative path`);
    const normalized = normpath(relative);
    if (path.isAbsolute(relative) || (relative.length > 1 && relative[1] === ':') || normalized !== relative || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
      throw new ValueError(`${label} escapes the plugin root: ${relative}`);
    }
    return normalized;
  }


  // ---------------------------------------------------------------------
  // Inventory, profiles, and selection

  function inventoryPath() {
    return path.join(PLUGIN_ROOT, 'manifests', 'distribution-inventory.json');
  }

  // json.load(): a parse failure surfaces as ValueError text.
  function loadJsonFile(file) {
    return pyJsonLoads(fs.readFileSync(file, 'utf8'));
  }

  // One run's view of the distribution inventory. A run (a plan, or an apply)
  // creates it once and passes it down as a parameter, so the file is read and
  // parsed once per run. Nothing is cached across runs, so a fixture that
  // rewrites the inventory between two runs in one process sees the new value.
  // `document()` returns the shared parsed document (never mutate it) or throws
  // the parse failure each caller words in its own message.
  function createInventoryContext() {
    const file = inventoryPath();
    let loaded = null;
    const load = () => {
      if (loaded !== null) return loaded;
      if (!isFileFollow(file)) {
        loaded = { exists: false, document: null, error: null };
        return loaded;
      }
      try {
        loaded = { exists: true, document: loadJsonFile(file), error: null };
      } catch (error) {
        rethrowExit(error);
        loaded = { exists: true, document: null, error };
      }
      return loaded;
    };
    return {
      exists: () => load().exists,
      document: () => {
        const state = load();
        if (state.error !== null) throw state.error;
        return state.document;
      },
      skillMetadata: null,
    };
  }

  // Current public skill names with stable identity metadata; a missing or
  // malformed inventory is an empty map, validated before materialization.
  // The map and its records are shared for the run and frozen: a caller that
  // needs to change one takes a copy.
  function inventorySkillMetadata(context) {
    if (context.skillMetadata === null) context.skillMetadata = buildInventorySkillMetadata(context);
    return context.skillMetadata;
  }

  function buildInventorySkillMetadata(context) {
    if (!context.exists()) return Object.freeze({});
    let inventory;
    try {
      inventory = context.document();
    } catch (error) {
      return Object.freeze({});
    }
    const result = {};
    const skills = isDict(inventory) ? inventory.skills : null;
    for (const skill of Array.isArray(skills) ? skills : []) {
      if (!isDict(skill)) continue;
      const name = skill.name;
      if (!isStr(name) || !name) continue;
      const strings = (values) => (Array.isArray(values) ? values : []).filter((value) => isStr(value));
      result[name] = Object.freeze({
        id: skill.id === undefined ? null : skill.id,
        name,
        path: skill.path === undefined ? null : skill.path,
        legacy_names: Object.freeze((Array.isArray(skill.legacy_names) ? skill.legacy_names : []).filter((legacy) => isStr(legacy) && legacy)),
        lifecycle: skill.lifecycle === undefined ? null : skill.lifecycle,
        tier: skill.tier === undefined ? null : skill.tier,
        invokable: skill.invokable === undefined ? null : skill.invokable,
        profiles: Object.freeze(strings(skill.profiles)),
        surfaces: Object.freeze(strings(skill.surfaces)),
      });
    }
    return Object.freeze(result);
  }

  function readInventoryDocument(context) {
    if (!context.exists()) return null;
    let inventory;
    try {
      inventory = context.document();
    } catch (error) {
      throw new ValueError(`cannot read distribution inventory for capability selection: ${errorText(error)}`);
    }
    if (!isDict(inventory)) throw new ValueError('distribution inventory must be an object for capability selection');
    return inventory;
  }

  function readInstallProfiles() {
    const file = path.join(PLUGIN_ROOT, 'manifests', 'install-profiles.json');
    if (!isFileFollow(file)) return [null, null];
    let document;
    try {
      document = loadJsonFile(file);
    } catch (error) {
      rethrowExit(error);
      throw new ValueError(`cannot read install profiles for capability selection: ${errorText(error)}`);
    }
    const table = isDict(document) ? document.profiles : null;
    if (!isDict(table)) throw new ValueError('install profiles must declare a profiles object');
    return [document, table];
  }

  // Block writes when a receipt belongs to a retired or unknown collection.
  function receiptProfileUpdateBlock(receipt) {
    if (PLAN || UNINSTALL) return null;
    return receiptProfileBlock(receipt);
  }

  // A plan reports the same block the update would stop at.
  function receiptProfileBlock(receipt) {
    if (!isDict(receipt) || Object.keys(receipt).length === 0) return null;
    const profileId = receipt.profileId;
    if (!isStr(profileId) || !profileId) return null;
    if (profileId === 'common') return null;
    const [profilesDocument] = readInstallProfiles();
    const historical = isDict(profilesDocument) ? profilesDocument.legacy_profiles : null;
    const retiredProfile = isDict(historical) && Object.prototype.hasOwnProperty.call(historical, profileId);
    if (retiredProfile && isRetiredOrphanOnlyReceipt(receipt)) return null;
    return {
      schema_version: SCHEMA_VERSION,
      state: 'blocked',
      reasonCode: retiredProfile ? 'LEGACY_PROFILE_UPDATE_UNSUPPORTED' : 'UNSUPPORTED_RECEIPT_PROFILE',
      receipt_state: retiredProfile ? 'legacy_profile' : 'unsupported_profile',
      receipt_profile_id: profileId,
      next_action: 'run this installer with --uninstall, then perform a fresh install without --profile',
    };
  }

  function receiptProfileBlocker(receipt, block) {
    return planBoundary.blocker({
      reasonCode: block.reasonCode,
      message: `receipt profile ${block.receipt_profile_id} is ${block.receipt_state === 'legacy_profile' ? 'a retired named profile' : 'not a supported profile'}; ${block.next_action}`,
      receiptVersion: isStr(receipt.plugin_version) ? receipt.plugin_version : null,
      affectedPaths: [projectRelative(MANIFEST)],
      remediation: planBoundary.retiredProfileRemediation({ uninstallCommand: lifecycleCommand('uninstall'), installCommand: lifecycleCommand('install') }),
    });
  }

  // The `--json` report of a run. A Cursor plan also carries the marketplace
  // hash-cache drift warnings the Python shell entry used to add afterwards.
  function printJsonReport(report) {
    outcomeBoundary = report;
    if (PLAN) resultPlan = HARNESS_KIND === 'cursor' ? addCursorCacheDriftWarnings(report, env) : report;
    if (JSON_OUTPUT) print(pyJsonDumps(resultPlan || report, { indent: 2, sortKeys: true }));
  }

  function printReceiptProfileUpdateBlock(blocked) {
    printJsonReport(blocked);
    if (!JSON_OUTPUT) {
      print('[install-codex-skills] BLOCKED: this receipt belongs to a retired or unsupported collection');
      print(`[install-codex-skills] ACTION REQUIRED: ${blocked.next_action}`);
    }
  }

  function selectionDigest(value) {
    return sha256(Buffer.from(pyJsonDumps(value, { ensureAscii: false, sortKeys: true, separators: [',', ':'] }), 'utf8'));
  }

  // Expose a historical receipt's own selection while reading it for uninstall.
  function assignReceiptSelection(receipt) {
    if (!isDict(receipt)) return false;
    const profileId = receipt.profileId;
    if (!isStr(profileId) || !profileId) return false;
    const stringList = (key) => {
      const values = receipt[key];
      return Array.isArray(values) && values.every((value) => isStr(value) && value) ? values.slice() : null;
    };
    SELECTION_PROFILE_ID = profileId;
    SELECTION_COMPATIBILITY = isStr(receipt.compatibilityMode) ? receipt.compatibilityMode : null;
    SELECTION_POLICY_VERSION = isStr(receipt.selectionPolicyVersion) ? receipt.selectionPolicyVersion : null;
    SELECTION_CANONICAL_IDS = stringList('selectedStableIds');
    SELECTION_EMITTED_IDS = stringList('emittedStableIds');
    SELECTION_RUNTIME_IDS = stringList('runtimeSupportStableIds');
    SELECTION_FINGERPRINT = isStr(receipt.selectionFingerprint) ? receipt.selectionFingerprint : null;
    SELECTION_SURFACE_FINGERPRINT = isStr(receipt.surfaceSelectionFingerprint) ? receipt.surfaceSelectionFingerprint : null;
    return true;
  }

  // Resolve the common collection and additive overlays before mutation.
  function resolveInstallerSelection(context, receipt, metadata) {
    if (UNINSTALL && isDict(receipt) && receipt.profileId !== 'common') {
      // Uninstall acts only on receipt-owned destinations.
      assignReceiptSelection(receipt);
      return;
    }
    const inventory = readInventoryDocument(context);
    const [profilesDocument, profiles] = readInstallProfiles();
    if (inventory === null || profiles === null) {
      if (REQUESTED_SKILL_IDS.length) throw new ValueError('skill selection requires distribution inventory and install profiles');
      return;
    }
    const policy = isDict(inventory.profile_policy) ? inventory.profile_policy : {};
    if (Object.keys(policy).length === 0 && REQUESTED_SKILL_IDS.length === 0) return;
    const policyVersion = policy.version || profilesDocument.selectionPolicyVersion || 'dhpk.capability-bundle-selection.v1';
    const byId = {};
    for (const value of Object.values(metadata)) {
      if (isDict(value) && isStr(value.id) && value.id) byId[value.id] = value;
    }
    const retired = {};
    for (const row of Array.isArray(inventory.retired_skills) ? inventory.retired_skills : []) {
      if (isDict(row) && isStr(row.id)) retired[row.id] = row;
    }
    const has = (table, key) => Object.prototype.hasOwnProperty.call(table, key);
    const profileId = 'common';
    const profilePolicy = isDict(policy.profiles) ? policy.profiles : {};
    if (!isDict(profilePolicy[profileId])) throw new ValueError('distribution inventory must declare the common profile policy');
    const profile = profiles[profileId];
    if (!isDict(profile)) throw new ValueError('install profiles must declare the common collection');
    const declared = profile.skillIds;
    if (!Array.isArray(declared) || declared.length === 0) throw new ValueError('the common collection must declare skillIds');
    const selected = declared.slice();
    const required = policy.required_core_ids;
    if (!Array.isArray(required) || required.length === 0 || required.some((stableId) => !selected.includes(stableId))) {
      throw new ValueError('the common collection must retain every required core stable ID');
    }
    if (new Set(selected).size !== selected.length) throw new ValueError('the common collection declares duplicate stable IDs');
    const overlays = REQUESTED_SKILL_IDS.slice();
    if (new Set(overlays).size !== overlays.length) throw new ValueError('skill overlay contains duplicate stable IDs');
    const surfaceName = HARNESS_KIND === 'cursor' ? 'cursor-sync' : 'codex-native';
    const allowed = new Set(Object.keys(byId).filter((key) => (byId[key].surfaces || []).includes(surfaceName)));
    const runtimeMapping = inventory.internal_runtime_skills;
    if (!isDict(runtimeMapping)) throw new ValueError('internal_runtime_skills must be an object for runtime support selection');
    const runtimeIds = Array.isArray(runtimeMapping[surfaceName]) ? runtimeMapping[surfaceName].slice() : [];
    if (HARNESS_KIND === 'codex' && !has(runtimeMapping, surfaceName)) throw new ValueError(`internal_runtime_skills must declare '${surfaceName}' runtime support`);
    if (new Set(runtimeIds).size !== runtimeIds.length) throw new ValueError(`internal_runtime_skills.${surfaceName} declares duplicate stable IDs`);
    for (const stableId of runtimeIds) {
      if (!isStr(stableId) || !stableId) throw new ValueError(`internal_runtime_skills.${surfaceName} contains an invalid stable ID`);
      if (has(retired, stableId) || !has(byId, stableId) || byId[stableId].lifecycle === 'deprecated') throw new ValueError(`internal runtime stable ID '${stableId}' is unavailable`);
      if (!allowed.has(stableId)) throw new ValueError(`internal runtime stable ID '${stableId}' is not available on surface '${surfaceName}'`);
    }
    for (const stableId of selected) {
      if (has(retired, stableId)) throw new ValueError(`stable ID '${stableId}' is retired`);
      if (!has(byId, stableId)) throw new ValueError(`unknown stable ID '${stableId}'`);
      if (byId[stableId].lifecycle === 'deprecated') throw new ValueError(`stable ID '${stableId}' is deprecated`);
      if (byId[stableId].invokable === false) throw new ValueError(`stable ID '${stableId}' is internal runtime support and cannot be selected`);
    }
    for (const stableId of overlays) {
      if (has(retired, stableId)) throw new ValueError(`stable ID '${stableId}' is retired`);
      if (!has(byId, stableId)) throw new ValueError(`unknown stable ID '${stableId}'`);
      if (byId[stableId].lifecycle === 'deprecated') throw new ValueError(`stable ID '${stableId}' is deprecated`);
      if (byId[stableId].invokable === false) throw new ValueError(`stable ID '${stableId}' is internal runtime support and cannot be selected`);
      if (!allowed.has(stableId)) throw new ValueError(`stable ID '${stableId}' is not available on surface '${surfaceName}'`);
      const excludes = new Set(Object.keys(isDict(profile.excludes) ? profile.excludes : {}));
      if (excludes.has(stableId) || (byId[stableId].profiles || []).some((value) => excludes.has(value))) {
        throw new ValueError(`stable ID '${stableId}' is excluded by the common collection`);
      }
      selected.push(stableId);
    }
    const canonical = [];
    for (const stableId of selected) if (!canonical.includes(stableId)) canonical.push(stableId);
    const emitted = canonical.filter((stableId) => allowed.has(stableId));
    const identity = {
      schema: policyVersion,
      profileId,
      selectedStableIds: canonical,
      compatibilityMode: has(profile, 'compatibilityMode') ? profile.compatibilityMode : 'profile',
      selectionPolicyVersion: policyVersion,
      sourceFingerprint: selectionDigest({ profileId, skillIds: overlays }),
      profileFingerprint: selectionDigest(profile),
      inventoryFingerprint: selectionDigest({
        skills: Object.values(metadata),
        retired_skills: inventory.retired_skills || [],
      }),
    };
    const selectionFingerprint = selectionDigest(identity);
    const surfaceFingerprint = selectionDigest({
      selectionFingerprint,
      surface: surfaceName,
      emittedStableIds: emitted,
      runtimeSupportStableIds: runtimeIds,
      transform: { id: 'identity', version: '1' },
    });
    SELECTION_PROFILE_ID = profileId;
    SELECTION_COMPATIBILITY = identity.compatibilityMode;
    SELECTION_POLICY_VERSION = policyVersion;
    SELECTION_CANONICAL_IDS = canonical;
    SELECTION_EMITTED_IDS = emitted;
    SELECTION_RUNTIME_IDS = runtimeIds;
    SELECTION_FINGERPRINT = selectionFingerprint;
    SELECTION_SURFACE_FINGERPRINT = surfaceFingerprint;
  }

  function skipNativeSkillKind(kind) {
    return sharedProjectionRelocatable() && kind === 'skills';
  }

  function nativeRuntimeSkillIds() {
    return new Set(SELECTION_RUNTIME_IDS || []);
  }

  function sharedProjectionHost() {
    return HOST ? HOST.sharedProjectionHost : null;
  }

  function declaredProjectionHostKey() {
    return HOST ? HOST.declaredProjectionHostKey : null;
  }

  function consumerEvidenceEnvKey() {
    return HOST ? HOST.consumerEvidenceEnvKey : null;
  }

  function readProfileProjectionSets() {
    const file = path.join(PLUGIN_ROOT, 'manifests', 'profile-projection-sets.json');
    if (!isFileFollow(file)) return null;
    let document;
    try {
      document = loadJsonFile(file);
    } catch (error) {
      rethrowExit(error);
      throw new ValueError(`cannot read profile projection sets: ${errorText(error)}`);
    }
    if (!isDict(document)) throw new ValueError('profile-projection-sets.json must be an object');
    return document;
  }

  function sharedProjectionAvailable() {
    if (!sharedProjectionHost()) return false;
    if (readProfileProjectionSets() === null) return false;
    return isDirFollow(path.join(PLUGIN_ROOT, 'skills'));
  }

  function relocatableProjectOverlapsSource() {
    return projectOverlapsSource(PROJECT_ROOT, PLUGIN_ROOT);
  }

  function sharedProjectionRelocatable() {
    return sharedProjectionAvailable() && !relocatableProjectOverlapsSource();
  }

  function noteSharedProjectionSkip(action) {
    print(`[install-codex-skills] note: Shared Project Projection ${action} skipped: project root overlaps the canonical source checkout`);
  }

  function declaredSkillIds() {
    const hostKey = declaredProjectionHostKey();
    if (!hostKey) throw new ValueError('declared projection selection requires a cursor or codex-sync Host');
    const document = readProfileProjectionSets();
    if (document === null) throw new ValueError('native-link install requires manifests/profile-projection-sets.json');
    const profiles = document.profiles;
    if (!isDict(profiles)) throw new ValueError('profile-projection-sets.json must declare profiles');
    const profileId = SELECTION_PROFILE_ID || 'common';
    const hostSets = profiles[profileId];
    if (!isDict(hostSets)) throw new ValueError(`profile '${profileId}' is not declared in profile-projection-sets.json`);
    const declared = hostSets[hostKey];
    if (!Array.isArray(declared) || declared.length === 0 || declared.some((item) => !isStr(item) || !item)) {
      throw new ValueError(`profile '${profileId}' has no declared ${hostKey} projection set`);
    }
    if (new Set(declared).size !== declared.length) throw new ValueError(`profile '${profileId}' declares duplicate ${hostKey} projection ids`);
    const selected = declared.slice();
    for (const stableId of REQUESTED_SKILL_IDS) if (!selected.includes(stableId)) selected.push(stableId);
    return selected;
  }

  function applyDeclaredProjectionSelection() {
    const selected = declaredSkillIds();
    if (SELECTION_PROFILE_ID === null) SELECTION_PROFILE_ID = 'common';
    if (SELECTION_CANONICAL_IDS === null) SELECTION_CANONICAL_IDS = selected.slice();
    SELECTION_EMITTED_IDS = selected.slice();
    return selected;
  }


  // ---------------------------------------------------------------------
  // Receipt shape helpers

  // Read the receipt through a checked destination root and a no-follow leaf.
  function readManifestDocument() {
    const root = openRelativeDirectory('', { create: false });
    const target = path.join(root, path.basename(MANIFEST));
    const descriptor = fs.openSync(target, fs.constants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    try {
      if (!fs.fstatSync(descriptor).isFile()) throw new ValueError(`project ${DEST_REL} receipt is not a regular file`);
      return pyJsonLoads(fs.readFileSync(descriptor, 'utf8'));
    } finally {
      fs.closeSync(descriptor);
    }
  }

  function receiptDestination(kind, name, old) {
    const expected = kind === 'supporting_assets' ? name : `${kind}/${name}`;
    if (!isDict(old)) throw new ValueError(`receipt entry ${kind}/${name} is malformed`);
    const relative = old.destination || old.source;
    if (relative !== expected || ![undefined, null, expected].includes(old.source)) throw new ValueError(`receipt entry ${kind}/${name} has an unexpected destination`);
    return safeDestination(expected);
  }

  // Prove absence without following links or suppressing filesystem errors.
  function receiptPathMissing(relative) {
    safeDestination(relative);
    const index = relative.lastIndexOf('/');
    const parentRelative = index < 0 ? '' : relative.slice(0, index);
    const name = relative.slice(index + 1);
    let parent;
    try {
      parent = openRelativeDirectory(parentRelative);
    } catch (error) {
      if (errnoIs(error, 'ENOENT')) return true;
      throw error;
    }
    return !fdEntryExists(parent, name);
  }

  function receiptRecordMatchesRelative(record, relative) {
    if (!isDict(record)) return false;
    const { source, destination } = record;
    return [undefined, null, relative].includes(source) && [undefined, null, relative].includes(destination) && (source === relative || destination === relative);
  }

  // A receipt projection containing only safely recorded orphans.
  function isOrphanOnlyProjection(entries, orphaned) {
    if (!isDict(entries) || !isDict(orphaned) || Object.keys(orphaned).length === 0) return false;
    if (MANAGED_KINDS.some((kind) => !isDict(entries[kind]))) return false;
    if (Object.entries(entries).some(([kind, values]) => !MANAGED_KINDS.includes(kind) && pyTruthy(values))) return false;
    for (const [relative, record] of Object.entries(orphaned)) {
      if (!isStr(relative) || !receiptRecordMatchesRelative(record, relative)) return false;
      try {
        safeDestination(relative);
        receiptPathMissing(relative);
      } catch (error) {
        if (isOSOrValueError(error)) return false;
        throw error;
      }
    }
    for (const kind of MANAGED_KINDS) {
      for (const [name, entry] of Object.entries(entries[kind])) {
        if (!isStr(name) || !name || !isDict(entry) || entry.orphaned !== true) return false;
        const relative = kind === 'supporting_assets' ? name : `${kind}/${name}`;
        if (!receiptRecordMatchesRelative(entry, relative)) return false;
        try {
          receiptDestination(kind, name, entry);
        } catch (error) {
          if (isOSOrValueError(error)) return false;
          throw error;
        }
        if (!Object.prototype.hasOwnProperty.call(orphaned, relative)) return false;
      }
    }
    return true;
  }

  // Only complete partial receipts for known retired profiles.
  function isRetiredOrphanOnlyReceipt(receipt) {
    if (!isDict(receipt) || receipt.schema_version !== SCHEMA_VERSION || receipt.state !== 'partial' || !['copy', 'symlink'].includes(receipt.mode)) return false;
    const profileId = receipt.profileId;
    if (!isStr(profileId) || !profileId) return false;
    if (Object.prototype.hasOwnProperty.call(receipt, 'legacy_pending') && receipt.legacy_pending !== false) return false;
    if (Object.prototype.hasOwnProperty.call(receipt, 'transaction_id') || Object.prototype.hasOwnProperty.call(receipt, 'transaction_final')) {
      const transactionId = receipt.transaction_id;
      if (!isStr(transactionId) || !transactionId.trim() || receipt.transaction_final !== true) return false;
    }
    if (!receiptHasRetiredProfile(receipt)) return false;
    return isOrphanOnlyProjection(receipt.managed_entries, receipt.orphaned_entries);
  }

  function receiptHasRetiredProfile(receipt) {
    if (!isDict(receipt)) return false;
    const profileId = receipt.profileId;
    if (!isStr(profileId) || !profileId) return false;
    let profilesDocument;
    try {
      [profilesDocument] = readInstallProfiles();
    } catch (error) {
      if (isValueError(error)) return false;
      throw error;
    }
    const historical = isDict(profilesDocument) ? profilesDocument.legacy_profiles : null;
    return isDict(historical) && Object.prototype.hasOwnProperty.call(historical, profileId);
  }

  // ---------------------------------------------------------------------
  // Sources and fingerprints

  function inventorySupportingSources(context) {
    let assets = null;
    if (context.exists()) {
      try {
        const document = context.document();
        assets = isDict(document) ? document.supporting_assets : undefined;
        if (!isDict(document)) throw new ValueError(`'${Array.isArray(document) ? 'list' : typeof document}' object has no attribute 'get'`);
      } catch (error) {
        rethrowExit(error);
        throw new ValueError(`cannot read distribution inventory: ${errorText(error)}`);
      }
    }
    if (!Array.isArray(assets) || assets.length === 0) {
      const fallback = path.join(CODEX_SRC, 'config.toml.example');
      return isFileFollow(fallback) ? { 'config.toml.example': [fallback, 'config.toml.example'] } : {};
    }
    const result = {};
    for (const asset of assets) {
      if (!isDict(asset)) throw new ValueError('distribution inventory supporting asset is malformed');
      const sourceRel = safeInventoryRelative(asset.source, 'supporting asset source');
      const destination = safeInventoryRelative(asset.destination, 'supporting asset destination');
      if (Object.prototype.hasOwnProperty.call(result, destination)) throw new ValueError(`duplicate supporting asset destination: ${destination}`);
      if (HARNESS_KIND === 'cursor' && destination !== RESERVED_NAMESPACE && !destination.startsWith(`${RESERVED_NAMESPACE}/`)) continue;
      let source = path.join(PLUGIN_ROOT, ...sourceRel.split('/'));
      if (HARNESS_KIND === 'cursor') {
        const projected = path.join(PLUGIN_ROOT, SRC_REL, ...destination.split('/'));
        if (isFileFollow(projected) && isWithin(projected, PLUGIN_ROOT)) source = projected;
      }
      if (!isWithin(source, PLUGIN_ROOT) || !lexists(source)) throw new ValueError(`supporting asset source is missing or escapes the plugin root: ${sourceRel}`);
      result[destination] = [source, destination];
    }
    return result;
  }

  function stableIdOf(metadata, name) {
    const record = Object.prototype.hasOwnProperty.call(metadata, name) ? metadata[name] : undefined;
    return isDict(record) ? (record.id === undefined ? null : record.id) : null;
  }

  function sourceFingerprint(context) {
    const digest = crypto.createHash('sha256');
    const update = (text) => digest.update(Buffer.from(text, 'utf8'));
    const metadata = inventorySkillMetadata(context);
    const available = new Set([...(SELECTION_EMITTED_IDS || []), ...(SELECTION_RUNTIME_IDS || [])]);
    const runtimeIds = nativeRuntimeSkillIds();
    for (const rootName of SOURCE_KINDS) {
      if (skipNativeSkillKind(rootName) && runtimeIds.size === 0) continue;
      const root = path.join(CODEX_SRC, rootName);
      if (!isDirFollow(root)) continue;
      for (const name of pySorted(fs.readdirSync(root))) {
        if (isBytecodeName(name)) continue;
        if (rootName === 'skills' && skipNativeSkillKind(rootName)) {
          if (!runtimeIds.has(stableIdOf(metadata, name))) continue;
        } else if (rootName === 'skills' && SELECTION_EMITTED_IDS !== null) {
          if (!available.has(stableIdOf(metadata, name))) continue;
        }
        const child = path.join(root, name);
        if (unmetSkillDependencyIds(rootName, child, metadata).length) continue;
        validateSourceTree(child, `${rootName} source`, [PLUGIN_ROOT, INSTALLER_ROOT]);
        update(`${rootName}/${name}`);
        update('\0');
        update(fingerprintSource(child));
        update('\0');
      }
    }
    const supporting = inventorySupportingSources(context);
    for (const relative of pySorted(Object.keys(supporting))) {
      const [source, destination] = supporting[relative];
      validateSourceTree(source, 'supporting asset source');
      update(destination);
      update('\0');
      update(fingerprintSource(source));
      update('\0');
    }
    if (sharedProjectionRelocatable()) {
      const byId = {};
      for (const value of Object.values(metadata)) if (isDict(value) && isStr(value.id) && value.id) byId[value.id] = value;
      for (const stableId of pySorted(SELECTION_EMITTED_IDS || [])) {
        const record = byId[stableId];
        if (!isDict(record)) continue;
        let skillPath = record.path;
        if (!isStr(skillPath) || !skillPath) {
          const name = record.name;
          if (!isStr(name) || !name) continue;
          skillPath = `skills/${name}`;
        }
        const source = path.join(PLUGIN_ROOT, ...skillPath.split('/'));
        if (!isWithin(source, PLUGIN_ROOT) || !lexists(source)) continue;
        update(`shared-skill:${stableId}`);
        update('\0');
        update(fingerprintSource(source));
        update('\0');
      }
    }
    return digest.digest('hex');
  }

  function readPluginVersion() {
    try {
      const document = loadJsonFile(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'));
      if (!isDict(document)) return 'unknown';
      return Object.prototype.hasOwnProperty.call(document, 'version') ? document.version : 'unknown';
    } catch (error) {
      rethrowExit(error);
      return 'unknown';
    }
  }

  // Inventory-owned retirement rows keyed by every stable identity. Evidence
  // only: they annotate reconciliation reports, never materializable sources.
  function inventoryRetirementMetadata(context, activeMetadata = null) {
    if (!context.exists()) return {};
    let inventory;
    try {
      inventory = context.document();
    } catch (error) {
      throw new ValueError(`cannot read distribution inventory for retirement metadata: ${errorText(error)}`);
    }
    if (!isDict(inventory) || !Object.prototype.hasOwnProperty.call(inventory, 'retired_skills')) return {};
    const rows = inventory.retired_skills;
    if (!Array.isArray(rows)) throw new ValueError('distribution inventory retired_skills must be an array');
    const active = isDict(activeMetadata) ? activeMetadata : {};
    const activeIds = new Set(Object.values(active).filter((record) => isDict(record) && isStr(record.id)).map((record) => record.id));
    const activeNames = new Set(Object.values(active).filter((record) => isDict(record) && isStr(record.name)).map((record) => record.name));
    const rawAgentRoster = inventory.agent_roster;
    const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
    if (rawAgentRoster !== undefined && rawAgentRoster !== null && (
      !Array.isArray(rawAgentRoster)
      || rawAgentRoster.some((agentId) => !isStr(agentId) || !identifier.test(agentId))
      || new Set(rawAgentRoster).size !== rawAgentRoster.length)) {
      throw new ValueError('distribution inventory agent_roster is malformed');
    }
    const agentRoster = new Set(rawAgentRoster || []);
    const rowFields = ['id', 'name', 'canonicalPath', 'priorSurfaces', 'retiredIn', 'reasonCode', 'replacements', 'rollback'];
    const publicName = /^(?:dhpk-)?[a-z0-9]+(?:-[a-z0-9]+)*$/;
    const semver = /^\d+\.\d+\.\d+$/;
    const reasonCode = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
    const allowedSurfaces = new Set(['claude-core', 'claude-module', 'codex-sync', 'codex-native', 'agent-plugin', 'cursor-plugin', 'cursor-sync', 'agy-plugin']);
    const seenIds = new Set();
    const seenNames = new Set();
    const declaredRetiredIds = new Set(rows.filter((row) => isDict(row) && isStr(row.id)).map((row) => row.id));
    const result = {};
    const retiredById = {};
    rows.forEach((row, index) => {
      const prefix = `retired_skills[${index}]`;
      if (!isDict(row)) throw new ValueError(`${prefix} must be an object`);
      const unknown = pySorted(Object.keys(row).filter((key) => !rowFields.includes(key)));
      if (unknown.length) throw new ValueError(`${prefix} contains unknown fields: ${unknown.join(', ')}`);
      const missing = pySorted(rowFields.filter((key) => !Object.prototype.hasOwnProperty.call(row, key)));
      if (missing.length) throw new ValueError(`${prefix} is missing required fields: ${missing.join(', ')}`);
      const stableId = row.id;
      const name = row.name;
      const canonical = row.canonicalPath;
      if (!isStr(stableId) || !identifier.test(stableId)) throw new ValueError(`${prefix}.id is not a safe identifier`);
      if (seenIds.has(stableId) || activeIds.has(stableId)) throw new ValueError(`${prefix}.id overlaps an existing identity: ${stableId}`);
      seenIds.add(stableId);
      if (!isStr(name) || Array.from(name).length > 63 || !publicName.test(name)) throw new ValueError(`${prefix}.name is not a valid public skill name`);
      if (seenNames.has(name) || activeNames.has(name)) throw new ValueError(`${prefix}.name overlaps an existing identity: ${name}`);
      seenNames.add(name);
      if (canonical !== `skills/${name}`) throw new ValueError(`${prefix}.canonicalPath must match skills/${name}`);
      const surfaces = row.priorSurfaces;
      if (!Array.isArray(surfaces) || surfaces.length === 0 || surfaces.some((surface) => !isStr(surface) || !allowedSurfaces.has(surface)) || new Set(surfaces).size !== surfaces.length) {
        throw new ValueError(`${prefix}.priorSurfaces contains an unsupported or duplicate surface`);
      }
      const retiredIn = row.retiredIn;
      if (!isStr(retiredIn) || !semver.test(retiredIn)) throw new ValueError(`${prefix}.retiredIn is malformed`);
      const reason = row.reasonCode;
      if (!isStr(reason) || !reasonCode.test(reason)) throw new ValueError(`${prefix}.reasonCode is malformed`);
      const rawReplacements = row.replacements;
      if (!Array.isArray(rawReplacements) || rawReplacements.length === 0) throw new ValueError(`${prefix}.replacements must be a non-empty array`);
      const replacements = [];
      rawReplacements.forEach((replacement, replacementIndex) => {
        const replacementPrefix = `${prefix}.replacements[${replacementIndex}]`;
        if (!isDict(replacement)) throw new ValueError(`${replacementPrefix} must be an object`);
        const kind = replacement.kind;
        if (!['skill', 'agent', 'model-default', 'external-skill', 'operator-action'].includes(kind)) throw new ValueError(`${replacementPrefix}.kind is unsupported`);
        const allowedFields = kind === 'model-default' ? ['kind'] : ['kind', 'id', 'mode'];
        const unknownFields = pySorted(Object.keys(replacement).filter((key) => !allowedFields.includes(key)));
        if (unknownFields.length) throw new ValueError(`${replacementPrefix} contains unknown fields: ${unknownFields.join(', ')}`);
        if (kind === 'model-default') {
          if (Object.keys(replacement).length !== 1) throw new ValueError(`${replacementPrefix} model-default must not contain id or mode`);
          replacements.push({ kind });
          return;
        }
        const replacementId = replacement.id;
        if (!isStr(replacementId) || !identifier.test(replacementId)) throw new ValueError(`${replacementPrefix}.id is not a safe identifier`);
        if (kind === 'skill' && !activeIds.has(replacementId) && !declaredRetiredIds.has(replacementId)) throw new ValueError(`${replacementPrefix}.id is not an active or retired skill: ${replacementId}`);
        if (kind === 'agent' && !agentRoster.has(replacementId)) throw new ValueError(`${replacementPrefix}.id is not an inventory-owned active agent: ${replacementId}`);
        const normalized = { kind, id: replacementId };
        if (Object.prototype.hasOwnProperty.call(replacement, 'mode')) {
          const mode = replacement.mode;
          if (!isStr(mode) || !identifier.test(mode)) throw new ValueError(`${replacementPrefix}.mode is not a safe identifier`);
          normalized.mode = mode;
        }
        replacements.push(normalized);
      });
      const rollback = row.rollback;
      if (!isDict(rollback) || Object.keys(rollback).length !== 1 || !Object.prototype.hasOwnProperty.call(rollback, 'release') || !isStr(rollback.release) || !semver.test(rollback.release)) {
        throw new ValueError(`${prefix}.rollback is malformed`);
      }
      const identity = { id: stableId, name, canonicalPath: canonical };
      const evidence = {
        id: stableId,
        name,
        canonicalPath: canonical,
        canonical_identity: { ...identity },
        retiredIn,
        reasonCode: reason,
        replacements,
        rollback: { release: rollback.release },
      };
      retiredById[stableId] = evidence;
      for (const key of [stableId, name, canonical, canonical.split('/').pop()]) result[key] = evidence;
    });
    const maxDepth = 64;
    const validateSuccessorChain = (row, ancestors, depth, expanded) => {
      for (const replacement of row.replacements) {
        if (replacement.kind !== 'skill' || activeIds.has(replacement.id)) continue;
        const successorId = replacement.id;
        const successor = retiredById[successorId];
        if (successor === undefined) throw new ValueError(`dangling retirement successor: ${successorId}`);
        if (ancestors.has(successorId)) throw new ValueError(`retirement successor cycle at ${successorId}`);
        if (depth >= maxDepth) throw new ValueError(`retirement successor depth exceeds limit ${maxDepth} at ${successorId}`);
        const key = `${successorId}\0${depth}`;
        if (expanded.has(key)) continue;
        validateSuccessorChain(successor, new Set([...ancestors, successorId]), depth + 1, expanded);
        expanded.add(key);
      }
    };
    for (const [stableId, row] of Object.entries(retiredById)) validateSuccessorChain(row, new Set([stableId]), 0, new Set());
    return result;
  }

  // Resolve a receipt entry to its ledger row without trusting its name.
  function retirementForEntry(retirements, kind, name, old, relative) {
    if (kind !== 'skills' || !isDict(retirements)) return null;
    const candidates = [name, relative];
    if (isDict(old)) candidates.push(old.id, old.name, old.source, old.destination);
    for (const candidate of candidates) {
      if (isStr(candidate) && Object.prototype.hasOwnProperty.call(retirements, candidate)) return retirements[candidate];
    }
    return null;
  }

  // Each ledger row once, in deterministic path order.
  function uniqueRetirementRows(retirements) {
    const seen = new Set();
    const rows = [];
    for (const row of Object.values(retirements || {})) {
      if (!isDict(row)) continue;
      const key = row.canonicalPath || row.id || row.name;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
    return rows.map((row, index) => [String(row.canonicalPath || row.name || ''), index, row])
      .sort((left, right) => compat.pyStringCompare(left[0], right[0]) || left[1] - right[1])
      .map(([, , row]) => row);
  }

  // Fail closed when skill sources lack schema-v3 identity fields.
  function validateSkillMetadata(sources, metadata) {
    const skillNames = pySorted(Object.keys(sources.skills || {}));
    if (skillNames.length === 0) return;
    const incomplete = skillNames.filter((name) => {
      const record = isDict(metadata) ? metadata[name] : null;
      return !isDict(record) || !isStr(record.id) || !record.id.trim() || record.name !== name;
    });
    if (incomplete.length) {
      throw new ValueError(`distribution inventory skill metadata is missing or incomplete for ${SURFACE_LABEL} skill sources: ${incomplete.join(', ')} (schema-v3 receipts require id and name)`);
    }
  }

  // Returns [receipt, malformed]. With allowUnmarked (uninstall only), a
  // readable receipt without the tree-merkle-v1 marker is returned as-is.
  function readReceipt(allowUnmarked = false) {
    ensureManifestSafe();
    if (!lexists(MANIFEST)) return [{}, false];
    let receipt;
    try {
      receipt = readManifestDocument();
    } catch (error) {
      rethrowExit(error);
      return [{}, true];
    }
    try {
      recordFingerprintAlgorithm(receipt);
    } catch (error) {
      if (!isValueError(error) || !(allowUnmarked && isDict(receipt))) throw error;
      return [receipt, false];
    }
    return [receipt, !isDict(receipt.managed_entries)];
  }

  function receiptHasTreeMarker(receipt) {
    return !(isDict(receipt) && Object.keys(receipt).length > 0 && receipt.fingerprint_algorithm !== TREE_FINGERPRINT_ALGORITHM);
  }

  function entryMap(receipt) {
    const managedRaw = isDict(receipt) ? receipt.managed_entries : null;
    const managed = isDict(managedRaw) ? managedRaw : {};
    const result = {};
    for (const kind of SOURCE_KINDS) result[kind] = { ...(isDict(managed[kind]) ? managed[kind] : {}) };
    result.supporting_assets = { ...(isDict(managed.supporting_assets) ? managed.supporting_assets : {}) };
    return result;
  }

  // Classify receipt/projection state before any destination mutation.
  function classifyReceipt(receipt, malformed, sources, metadata, pluginVersion, fingerprint) {
    if (!malformed && (!pyTruthy(receipt) || isRetiredOrphanOnlyReceipt(receipt))) {
      return { state: 'new', requires_migration: false, requires_structural_migration: false, reasons: [], legacy_names: [], retired_names: [] };
    }
    const reasons = [];
    const legacyNames = [];
    const retiredNames = [];
    let requiresMigration = Boolean(malformed);
    if (malformed) reasons.push('receipt is missing valid managed_entries or contains invalid JSON');
    const schema = isDict(receipt) ? receipt.schema_version : undefined;
    if (schema !== SCHEMA_VERSION) {
      requiresMigration = true;
      reasons.push(`receipt schema ${schema !== undefined && schema !== null ? pyStr(schema) : '<missing>'} requires schema-${SCHEMA_VERSION} migration`);
    }
    const legacyToPublic = {};
    for (const [publicName, skill] of Object.entries(metadata || {})) {
      for (const legacyName of skill.legacy_names || []) legacyToPublic[legacyName] = publicName;
    }
    const managed = entryMap(receipt);
    const canonicalNames = new Set(Object.keys(sources.skills || {}));
    for (const [key, entry] of Object.entries(managed.skills)) {
      const relative = isDict(entry) ? (entry.source || entry.destination) : '';
      const basename = isStr(relative) ? relative.split('/').pop() : '';
      if (canonicalNames.has(key) && ['', key].includes(basename)) continue;
      const has = (name) => Object.prototype.hasOwnProperty.call(legacyToPublic, name);
      if (has(key) || has(basename)) {
        legacyNames.push(key);
        requiresMigration = true;
        reasons.push(`legacy ${SURFACE_LABEL} skill name ${key} shadows canonical ${legacyToPublic[key] || legacyToPublic[basename]}`);
      } else {
        retiredNames.push(key);
      }
    }
    if (isDict(receipt) && pyTruthy(receipt.legacy_pending)) {
      requiresMigration = true;
      reasons.push('receipt has a pending legacy migration');
    }
    let requiresStructuralMigration = requiresMigration;
    if (isDict(receipt) && receipt.plugin_version !== pluginVersion) {
      requiresMigration = true;
      reasons.push('receipt plugin version differs from source');
    }
    if (isDict(receipt) && receipt.source_fingerprint !== fingerprint) {
      requiresMigration = true;
      reasons.push(`receipt source fingerprint differs from the current ${SURFACE_LABEL} source`);
    }
    if (isDict(receipt) && receipt.profileId !== undefined && receipt.profileId !== null) {
      if (receipt.profileId !== SELECTION_PROFILE_ID) {
        requiresMigration = true;
        requiresStructuralMigration = true;
        reasons.push('receipt capability profile differs from the requested profile');
      }
      if (receipt.selectionFingerprint !== SELECTION_FINGERPRINT) {
        requiresMigration = true;
        requiresStructuralMigration = true;
        reasons.push('receipt capability selection fingerprint differs from the current selection');
      }
    } else if (isDict(receipt) && Object.keys(receipt).length > 0 && SELECTION_PROFILE_ID) {
      requiresMigration = true;
      requiresStructuralMigration = true;
      reasons.push('receipt has no current collection selection metadata');
    }
    return {
      state: reasons.length ? 'stale' : 'current',
      requires_migration: requiresMigration,
      requires_structural_migration: requiresStructuralMigration,
      reasons,
      legacy_names: pySorted(new Set(legacyNames)),
      retired_names: pySorted(new Set(retiredNames)),
    };
  }

  // Inventory id, public name, and path basename mapped to a stable skill id.
  function inventorySkillTokenMap(metadata) {
    const tokens = {};
    for (const [name, record] of Object.entries(metadata || {})) {
      if (!isDict(record)) continue;
      const stableId = record.id;
      if (!isStr(stableId) || !stableId) continue;
      tokens[stableId] = stableId;
      if (isStr(name) && name) tokens[name] = stableId;
      const skillPath = record.path;
      if (isStr(skillPath) && skillPath) tokens[path.posix.basename(skillPath.replace(/\/+$/, ''))] = stableId;
    }
    return tokens;
  }

  // UTF-8 text from a projected file or directory tree.
  function sourceTexts(source) {
    const texts = [];
    let real = source;
    try {
      if (isLink(source)) real = realpath(source);
    } catch (error) {
      if (isOSError(error)) return texts;
      throw error;
    }
    const read = (file) => {
      try {
        texts.push(fs.readFileSync(file).toString('utf8').replace(/�/g, ''));
      } catch (error) {
        if (!isOSError(error)) throw error;
      }
    };
    if (isFileFollow(real)) {
      read(real);
      return texts;
    }
    if (!isDirFollow(real)) return texts;
    const walk = (directory) => {
      let names;
      try {
        names = fs.readdirSync(directory);
      } catch (_) {
        return;
      }
      const directories = [];
      for (const name of names) {
        const full = path.join(directory, name);
        const stat = lstatOrNull(full);
        if (stat && stat.isDirectory()) {
          if (!isBytecodeName(name)) directories.push(full);
        } else if (stat && stat.isSymbolicLink() && isDirFollow(full)) {
          // os.walk lists a directory symlink as a directory and does not descend.
        } else {
          if (isBytecodeName(name)) continue;
          if (isFileFollow(full)) read(full);
        }
      }
      for (const child of directories) walk(child);
    };
    walk(real);
    return texts;
  }

  // Inventory skill ids referenced by a command/agent but not selected.
  function unmetSkillDependencyIds(kind, source, metadata, availableIds = null, tokenMap = null) {
    if (!DEPENDENCY_GATED_KINDS.includes(kind) || SELECTION_EMITTED_IDS === null) return [];
    const available = availableIds || new Set([...(SELECTION_EMITTED_IDS || []), ...(SELECTION_RUNTIME_IDS || [])]);
    const tokens = tokenMap || inventorySkillTokenMap(metadata);
    const missing = new Set();
    for (const text of sourceTexts(source)) {
      for (const match of text.matchAll(SKILL_REF_RE)) {
        const stableId = Object.prototype.hasOwnProperty.call(tokens, match[1]) ? tokens[match[1]] : null;
        if (stableId && !available.has(stableId)) missing.add(stableId);
      }
    }
    return pySorted(missing);
  }

  function recordUnmetSkillExclusion(kind, name, missing) {
    EXCLUDED_SOURCE_ENTRIES.push({ kind, name, reason: 'unmet-skill-dependency', missing: missing.slice() });
  }

  function currentSources(context) {
    EXCLUDED_SOURCE_ENTRIES.length = 0;
    const result = {};
    for (const kind of MANAGED_KINDS) result[kind] = {};
    const metadata = inventorySkillMetadata(context);
    const available = new Set([...(SELECTION_EMITTED_IDS || []), ...(SELECTION_RUNTIME_IDS || [])]);
    const tokens = inventorySkillTokenMap(metadata);
    const runtimeIds = nativeRuntimeSkillIds();
    for (const kind of SOURCE_KINDS) {
      if (skipNativeSkillKind(kind) && runtimeIds.size === 0) continue;
      const root = path.join(CODEX_SRC, kind);
      if (!isDirFollow(root)) continue;
      for (const name of pySorted(fs.readdirSync(root))) {
        if (isBytecodeName(name)) continue;
        if (kind === 'skills' && skipNativeSkillKind(kind)) {
          if (!runtimeIds.has(stableIdOf(metadata, name))) continue;
        } else if (kind === 'skills' && SELECTION_EMITTED_IDS !== null) {
          if (!available.has(stableIdOf(metadata, name))) continue;
        }
        const source = path.join(root, name);
        if (!lexists(source)) continue;
        const missing = unmetSkillDependencyIds(kind, source, metadata, available, tokens);
        if (missing.length) {
          recordUnmetSkillExclusion(kind, name, missing);
          continue;
        }
        result[kind][name] = [source, `${kind}/${name}`];
      }
    }
    Object.assign(result.supporting_assets, inventorySupportingSources(context));
    return result;
  }

  function targetFor(relative) {
    return safeDestination(relative);
  }

  // The runtime-safe materialization mode for one managed entry.
  function effectiveMaterializationMode(relative) {
    const topLevel = relative.split('/', 1)[0];
    if (topLevel === 'skills') return 'copy';
    if (HARNESS_KIND === 'codex' && topLevel === 'agents') return 'copy';
    return MODE;
  }

  function makeEntry(source, relative, destination, metadata = null) {
    const sourceFp = fingerprintSource(source);
    const mode = effectiveMaterializationMode(relative);
    const destinationFp = mode === 'symlink' ? followedDestinationFingerprint(destination) : fingerprintDestination(destination);
    const entry = {
      destination: relative,
      source: relative,
      mode,
      source_fingerprint: sourceFp,
      destination_fingerprint: destinationFp,
      // `fingerprint` is the ownership fingerprint in schema v3.
      fingerprint: destinationFp,
      ownership_marker: `${mode}:${relative}`,
    };
    if (isDict(metadata)) {
      if (pyTruthy(metadata.id)) entry.id = metadata.id;
      if (pyTruthy(metadata.name)) entry.name = metadata.name;
    }
    if (relative.startsWith('skills/')) entry.metadata_projection = 'portable-skill-metadata.v1';
    if (mode === 'symlink') entry.destination_target = fs.readlinkSync(destination);
    return entry;
  }

  // True when a destination tree contains any symlink (copy-mode ownership
  // must not follow a link to prove content equality).
  function containsSymlink(target) {
    if (isLink(target)) return true;
    if (!isDirFollow(target)) return false;
    try {
      for (const child of fs.readdirSync(target, { withFileTypes: true })) {
        if (child.isSymbolicLink()) return true;
        if (child.isDirectory() && containsSymlink(path.join(target, child.name))) return true;
      }
    } catch (error) {
      if (isOSError(error)) return true;
      throw error;
    }
    return false;
  }

  // Legacy adoption must match the mode the new receipt will claim.
  function matchesEffectiveMaterialization(relative, destination) {
    if (effectiveMaterializationMode(relative) === 'symlink') return isLink(destination);
    return !isLink(destination) && (isFileFollow(destination) || isDirFollow(destination)) && !containsSymlink(destination);
  }

  // `knownFingerprint`: the complete-view fingerprint of `destination`. The
  // caller must compute it in the same step, immediately before this call; never
  // pass a value carried across steps or taken from a plan object. Omit it to re-hash.
  function isOwned(entry, destination, knownFingerprint = null) {
    if (!isDict(entry) || pyTruthy(entry.orphaned) || !lexists(destination)) return false;
    const mode = entry.mode;
    const relative = entry.source || entry.destination;
    if (!pyTruthy(mode) || !pyTruthy(relative) || entry.ownership_marker !== `${mode}:${relative}`) return false;
    if (!isStr(relative)) return false;
    const normalized = normpath(relative);
    if (path.isAbsolute(relative) || normalized !== relative || normalized === '..' || normalized.startsWith('../')) return false;
    if (mode === 'symlink') {
      const recordedTarget = entry.destination_target;
      return isLink(destination) && isStr(recordedTarget) && fs.readlinkSync(destination) === recordedTarget;
    }
    if (containsSymlink(destination)) return false;
    const recorded = entry.destination_fingerprint || entry.fingerprint;
    if (!isStr(recorded) || !recorded) return false;
    // Ownership always uses complete integrity, so an ignored bytecode edit
    // cannot pass as an owned, unchanged target.
    return (knownFingerprint === null ? fingerprintDestination(destination) : knownFingerprint) === recorded;
  }

  // The receipt fingerprint that guards copy-mode deletion.
  function recordedCopyFingerprint(entry) {
    if (!isDict(entry) || entry.mode === 'symlink') return null;
    const value = entry.destination_fingerprint || entry.fingerprint;
    return isStr(value) && value.length === 64 ? value : null;
  }

  // `known`: { source, destination } fingerprints of this pair. The caller must
  // compute them in the same step, immediately before this call; never pass
  // values carried across steps or taken from a plan object. Omit it to re-hash.
  function exactSourceMatch(source, destination, relative, oldEntry = null, known = null) {
    if (!lexists(destination)) return false;
    if (isLink(destination)) return realpath(destination) === realpath(source);
    const currentSource = () => (known === null ? fingerprintSource(source) : known.source);
    const currentDestination = () => (known === null ? fingerprintDestination(destination) : known.destination);
    if (relative.startsWith('skills/') && isDict(oldEntry) && oldEntry.metadata_projection === 'portable-skill-metadata.v1') {
      const sourceFp = oldEntry.source_fingerprint;
      const destinationFp = oldEntry.destination_fingerprint || oldEntry.fingerprint;
      return sourceFp === currentSource() && destinationFp === currentDestination();
    }
    return currentSource() === currentDestination();
  }

  // An installer source: distributable view, links followed.
  function fingerprintSource(target) {
    return treeFingerprintPath(target, { symlinks: 'follow', skipBytecode: true });
  }

  // One entry beneath a checked parent: destination view, links recorded.
  function fingerprintFdEntry(parent, name, includeIgnored = true) {
    return treeFingerprintFdEntry(parent, name, { recordLinks: true, skipBytecode: !includeIgnored });
  }

  // A destination path; '' when it does not exist.
  function fingerprintDestination(destination, includeIgnored = true) {
    try {
      return safeDestinationFingerprint(destination, includeIgnored);
    } catch (error) {
      if (errnoIs(error, 'ENOENT') || errnoIs(error, 'ENOTDIR')) return '';
      throw error;
    }
  }

  // What a symlink-mode destination resolves to (complete view).
  function followedDestinationFingerprint(destination) {
    return treeFingerprintPath(destination, { symlinks: 'follow', skipBytecode: false });
  }

  // Hash a destination through checked, no-follow parents.
  function safeDestinationFingerprint(destination, includeIgnored = true) {
    const destinationAbs = path.resolve(destination);
    const rootAbs = path.resolve(CODEX_ROOT);
    if (destinationAbs !== rootAbs && !destinationAbs.startsWith(rootAbs + path.sep)) throw new ValueError(`destination fingerprint escapes project ${DEST_REL}: ${destination}`);
    const relative = path.relative(rootAbs, destinationAbs).split(path.sep).join('/') || '.';
    if (relative === '.') {
      const root = openRelativeDirectory('', { create: false });
      return treeFingerprintFdDirectory(root, { recordLinks: true, skipBytecode: !includeIgnored });
    }
    const index = relative.lastIndexOf('/');
    const parent = openRelativeDirectory(index < 0 ? '' : relative.slice(0, index), { create: false });
    try {
      return fingerprintFdEntry(parent, relative.slice(index + 1), includeIgnored);
    } catch (error) {
      if (errnoIs(error, 'ENOENT')) return '';
      throw error;
    }
  }

  // ---------------------------------------------------------------------
  // Materialization helpers

  // Physical SKILL.md files in a staged portable skill tree.
  function portableSkillMarkdownPaths(directory) {
    const result = [];
    const walk = (current) => {
      const names = fs.readdirSync(current);
      const directories = [];
      for (const name of names) {
        const full = path.join(current, name);
        const stat = lstatOrNull(full);
        if (stat && stat.isDirectory() && !isBytecodeName(name)) directories.push(name);
      }
      if (names.includes('SKILL.md')) {
        const candidate = path.join(current, 'SKILL.md');
        if (!isLink(candidate) && isFileFollow(candidate)) result.push(candidate);
      }
      for (const name of pySorted(directories)) walk(path.join(current, name));
    };
    walk(directory);
    return pySorted(result);
  }

  // Serialize metadata in staged skill frontmatter without editing the source.
  function transformPortableSkillMetadata(directory, relative) {
    if (!relative.startsWith('skills/')) return;
    const serialize = portableSkillMetadata.serializePortableSkillMetadata;
    for (const markdownPath of portableSkillMarkdownPaths(directory)) {
      const result = serialize(fs.readFileSync(markdownPath).toString('utf8'));
      if (!result || result.ok !== true || !isStr(result.output)) {
        const detail = result && Array.isArray(result.errors) ? result.errors.join('\n').trim() : '';
        throw new ValueError(detail || `portable metadata transform failed for ${path.relative(directory, markdownPath)}`);
      }
      fs.writeFileSync(markdownPath, Buffer.from(result.output, 'utf8'));
    }
  }

  // shutil.copytree(symlinks=False, ignore=bytecode) followed by copystat:
  // links are dereferenced, modes are kept.
  function copyTreeFollow(source, destination) {
    const stat = fs.statSync(source);
    fs.mkdirSync(destination, { mode: 0o777 });
    for (const name of fs.readdirSync(source)) {
      if (isBytecodeName(name)) continue;
      const from = path.join(source, name);
      const to = path.join(destination, name);
      if (isDirFollow(from)) copyTreeFollow(from, to);
      else copyFileFollow(from, to);
    }
    fs.chmodSync(destination, stat.mode & 0o7777);
  }

  // shutil.copy2: content and mode of what `source` resolves to.
  function copyFileFollow(source, destination) {
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, fs.statSync(source).mode & 0o7777);
  }

  // Copy one physical source entry and apply only the portable metadata transform.
  function copySourceIntoStage(source, stagedName, stageDirectory, relative = null) {
    validateFdName(stagedName);
    const staged = path.join(stageDirectory, stagedName);
    if (isDirFollow(source)) {
      copyTreeFollow(source, staged);
      transformPortableSkillMetadata(staged, relative || '');
    } else {
      copyFileFollow(source, staged);
    }
  }

  // Verify the staged entry through its checked stage directory and source.
  function verifyStagedMaterialization(source, relative, stageDirectory, stagedName, expectedSource, expectedDestination = null) {
    validateFdName(stagedName);
    const staged = path.join(stageDirectory, stagedName);
    if (effectiveMaterializationMode(relative) === 'symlink') {
      const stat = lstatOrNull(staged);
      if (!stat || !stat.isSymbolicLink()) return false;
      if (fs.readlinkSync(staged) !== source) return false;
      return fingerprintSource(source) === expectedSource;
    }
    try {
      const expected = expectedDestination === null ? expectedSource : expectedDestination;
      return fingerprintFdEntry(stageDirectory, stagedName, false) === expected;
    } catch (error) {
      if (errnoIs(error, 'ENOENT')) return false;
      throw error;
    }
  }


  // ---------------------------------------------------------------------
  // Shared projection: read-side classification

  let PROVIDER_CHECK = { status: 'NOT_APPLICABLE' };

  function classifyHostBindings() {
    return sharedBindings.classifyHostBinding(sharedProjectionHost() || 'cursor', { env });
  }

  function declaredSkillPublicNames(context) {
    const metadata = inventorySkillMetadata(context);
    const byId = {};
    for (const [name, record] of Object.entries(metadata)) {
      if (!isDict(record)) continue;
      const stableId = record.id;
      if (!isStr(stableId) || !stableId) continue;
      byId[stableId] = isStr(record.name) && record.name ? record.name : name;
    }
    const names = [];
    const seen = new Set();
    for (const stableId of SELECTION_EMITTED_IDS || []) {
      const publicName = byId[stableId];
      if (isStr(publicName) && publicName && !seen.has(publicName)) {
        seen.add(publicName);
        names.push(publicName);
      }
    }
    return names;
  }

  function pluginSkillSourcePath(context, name) {
    const record = inventorySkillMetadata(context)[name] || {};
    let relative = record.path;
    if (!isStr(relative) || !relative) relative = `skills/${name}`;
    return path.join(PLUGIN_ROOT, ...relative.split('/'));
  }

  // The run's receipt entry for a native skill: the live entry map once the
  // reconciliation started, otherwise the receipt read at startup.
  let RUN_ENTRIES = null;
  let RUN_RECEIPT = null;
  let RUN_ORPHANED = null;
  // A source checkout may already expose Codex skills through the
  // compatibility projection under .agents/skills (ADR-0042).  A skill whose
  // projected copy is independently proved gets no second physical Codex
  // copy; a projected skill that fails verification is reported as stale.
  const COMPATIBILITY_PROJECTION_STALE = 'COMPATIBILITY_PROJECTION_STALE';
  const COMPATIBILITY_REFRESH_ACTION = 'run npm run sync:local-skills in the source checkout, then re-run with --update';
  const COMPATIBILITY_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  let COMPATIBILITY_COVERAGE = null;

  function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }

  // Physical files beneath a directory as [relative, sha256]; null on a
  // symlink or special entry.
  function physicalFileDigests(root, prefix) {
    const observed = [];
    const visit = (current, relative) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const child = path.join(current, entry.name);
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!visit(child, childRelative)) return false;
        } else if (entry.isFile()) observed.push([childRelative, sha256File(child)]);
        else return false;
      }
      return true;
    };
    return visit(root, prefix) ? observed : null;
  }

  // Why one projected skill cannot be proved, or null when it is proved.
  function compatibilitySkillMismatch(projection, row) {
    const name = row.name;
    const projected = path.join(PROJECT_ROOT, '.agents', 'skills', name);
    if (!lexists(projected) || isLink(projected) || !isDirFollow(projected)) return 'the projected skill directory is missing';
    let sourceRelative;
    try {
      sourceRelative = safeInventoryRelative(row.source, `compatibility projection source for ${name}`);
    } catch (error) {
      if (isValueError(error)) return 'the projection records an unsafe canonical source';
      throw error;
    }
    const source = path.join(PLUGIN_ROOT, ...sourceRelative.split('/'));
    if (!isDirFollow(source) || !Array.isArray(row.sourceFiles)) return 'the canonical source is missing';
    // The projection ledger names the canonical files it was built from; a
    // file outside the skill directory is an inventory-declared dependency.
    const recorded = new Map(row.sourceFiles.filter((file) => isDict(file) && isStr(file.path) && isStr(file.digest))
      .map((file) => [file.path, file.digest]));
    const canonical = physicalFileDigests(source, '');
    if (canonical === null || canonical.some(([relative, digest]) => recorded.get(relative) !== digest)) {
      return 'the canonical source changed after the projection was generated';
    }
    const managed = new Set(projection.managedPaths.filter((relative) => isStr(relative)));
    const generated = isDict(projection.generatedFingerprints) ? projection.generatedFingerprints : {};
    const expected = new Map(Object.entries(generated).filter(([relative]) => relative.startsWith(`${name}/`) && managed.has(relative)));
    if (!expected.has(`${name}/SKILL.md`)) return 'the projection does not record the skill SKILL.md';
    const observed = physicalFileDigests(projected, name);
    if (observed === null || observed.length !== expected.size || observed.some(([relative, digest]) => expected.get(relative) !== digest)) {
      return 'the projected files do not match the projection receipt';
    }
    return null;
  }

  function readCompatibilityCoverage() {
    const coverage = { proved: new Set(), stale: new Map() };
    if (!relocatableProjectOverlapsSource() || UNINSTALL || sharedProjectionHost() !== 'codex' || ADOPT_PATHS.length) return coverage;
    for (const relative of ['.agents', '.agents/skills']) {
      const stat = lstatOrNull(path.join(PROJECT_ROOT, relative));
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return coverage;
    }
    const projectionPath = path.join(PROJECT_ROOT, '.agents', 'skills', '.dhpk-projection.json');
    if (!lexists(projectionPath)) return coverage;
    let projection = null;
    try {
      if (isFileFollow(projectionPath) && !isLink(projectionPath)) projection = loadJsonFile(projectionPath);
    } catch (_) {
      projection = null;
    }
    if (!isDict(projection) || projection.schema !== 'dhpk.agents-skills-projection.v1'
      || projection.fingerprint_algorithm !== TREE_FINGERPRINT_ALGORITHM
      || !Array.isArray(projection.managedPaths) || !Array.isArray(projection.entries) || !Array.isArray(projection.selectedIds)) {
      coverage.stale.set(null, 'the compatibility projection receipt is unreadable or uses an unsupported schema');
      return coverage;
    }
    for (const row of projection.entries) {
      if (!isDict(row) || !isStr(row.name) || !COMPATIBILITY_SKILL_NAME.test(row.name) || !projection.selectedIds.includes(row.id)) continue;
      const reason = compatibilitySkillMismatch(projection, row);
      if (reason === null) coverage.proved.add(row.name);
      else coverage.stale.set(row.name, reason);
    }
    return coverage;
  }

  function compatibilityCoverage() {
    if (COMPATIBILITY_COVERAGE === null) COMPATIBILITY_COVERAGE = readCompatibilityCoverage();
    return COMPATIBILITY_COVERAGE;
  }

  function compatibilityProvesSkill(name) {
    return compatibilityCoverage().proved.has(name);
  }

  // Codex skill names the projection covers: current sources and receipt entries.
  function compatibilityCandidateNames(sources, entries) {
    return pySorted(new Set([...Object.keys(sources.skills || {}), ...Object.keys(entries.skills || {})]));
  }

  // Read-only classification shared by --plan and the reconciliation.
  function classifyCompatibilityOverlaps(sources, entries) {
    const coverage = compatibilityCoverage();
    const rows = [];
    const diagnostics = [];
    if (coverage.stale.has(null)) {
      diagnostics.push({ code: COMPATIBILITY_PROJECTION_STALE, path: '.agents/skills/.dhpk-projection.json', name: null, reason: coverage.stale.get(null), action: COMPATIBILITY_REFRESH_ACTION });
    }
    for (const name of compatibilityCandidateNames(sources, entries)) {
      const relative = `skills/${name}`;
      let destination;
      try {
        destination = targetFor(relative);
      } catch (error) {
        if (isValueError(error)) continue;
        throw error;
      }
      if (coverage.stale.has(name)) {
        diagnostics.push({ code: COMPATIBILITY_PROJECTION_STALE, path: relative, name, reason: coverage.stale.get(name), action: COMPATIBILITY_REFRESH_ACTION });
        continue;
      }
      if (!coverage.proved.has(name) || !lexists(destination)) continue;
      const old = Object.prototype.hasOwnProperty.call(entries.skills, name) ? entries.skills[name] : null;
      const destinationFingerprint = safeDestinationFingerprint(destination);
      const owned = isOwned(old, destination, destinationFingerprint);
      rows.push({
        path: relative,
        kind: 'skills',
        name,
        handling: owned ? 'retire' : (isDict(old) ? 'keep-modified' : 'unowned'),
        reason: owned ? 'unchanged-receipt-owned-duplicate' : (isDict(old) ? 'receipt-owned-copy-diverged' : 'not-in-receipt'),
        destination_fingerprint: destinationFingerprint,
        action: owned ? '--update' : 'preserve',
      });
    }
    return { rows, diagnostics };
  }

  function retireCompatibilityDuplicates(run) {
    const { rows, diagnostics } = classifyCompatibilityOverlaps(run.sources, run.entries);
    for (const item of diagnostics) {
      printErr(`[install-codex-skills] ${item.code}: ${item.path} kept: ${item.reason}; ${item.action}`);
    }
    for (const item of rows) {
      const relative = item.path;
      if (item.handling !== 'retire') {
        if (!run.collisions.includes(relative)) {
          run.collisions.push(relative);
          run.counts.skipped_collision += 1;
          run.counts.preserved += 1;
          recordPath('collisions', relative);
          recordOwnership(relative, 'compatibility-duplicate-conflict');
        }
        continue;
      }
      if (!UPDATE) continue;
      const destination = targetFor(relative);
      if (!backupDestination(relative, destination, 'retire-compatibility-duplicate')) {
        throw new OSError(`cannot create rollback backup for managed destination: ${relative}`);
      }
      run.counts.backed_up += 1;
      removeRelativePath(relative, item.destination_fingerprint);
      delete run.entries.skills[item.name];
      run.counts.retired += 1;
      recordPath('retired', relative);
      recordOwnership(relative, 'retired-compatibility-duplicate');
    }
  }

  function nativeSkillReceiptEntry(name) {
    const skills = isDict(RUN_ENTRIES) ? RUN_ENTRIES.skills : null;
    if (isDict(skills) && Object.prototype.hasOwnProperty.call(skills, name)) return skills[name];
    if (isDict(RUN_RECEIPT)) {
      const managed = RUN_RECEIPT.managed_entries;
      if (isDict(managed) && isDict(managed.skills)) return Object.prototype.hasOwnProperty.call(managed.skills, name) ? managed.skills[name] : null;
    }
    return null;
  }

  // Leftover native declared-skill destinations, classified before Host Bindings.
  function classifyLegacyNativeDeclaredSkills(context) {
    if (!sharedProjectionRelocatable()) return [];
    const runtimeIds = nativeRuntimeSkillIds();
    const metadata = inventorySkillMetadata(context);
    const rows = [];
    for (const name of declaredSkillPublicNames(context)) {
      const record = metadata[name];
      const stableId = isDict(record) ? (record.id === undefined ? null : record.id) : null;
      if (runtimeIds.has(stableId)) continue;
      const destRel = `skills/${name}`;
      let destination;
      try {
        destination = safeDestination(destRel);
      } catch (error) {
        if (isValueError(error)) continue;
        throw error;
      }
      if (!lexists(destination)) continue;
      const expected = `../../.agents/skills/${name}`;
      if (isLink(destination) && fs.readlinkSync(destination) === expected) continue;
      const source = pluginSkillSourcePath(context, name);
      const sourceFp = lexists(source) ? fingerprintSource(source) : '';
      const destFp = safeDestinationFingerprint(destination);
      const old = nativeSkillReceiptEntry(name);
      let handling;
      let reason;
      let action;
      if (isDict(old) && isOwned(old, destination, destFp)) {
        handling = 'migrate';
        reason = 'unchanged-receipt-owned-native-copy';
        action = '--update';
      } else if (isDict(old)) {
        handling = 'keep-modified';
        reason = 'receipt-owned-native-copy-diverged';
        action = `--adopt=${destRel}@${destFp}@${sourceFp}`;
      } else {
        handling = 'unowned';
        reason = 'native-skill-destination-not-in-receipt';
        action = 'preserve';
      }
      rows.push({ path: destRel, kind: 'skills', name, stableId, handling, reason, action, source_fingerprint: sourceFp, destination_fingerprint: destFp });
    }
    return rows;
  }

  function selectedSharedProjectionIds(context, adopted = null) {
    const adoptedPaths = adopted || {};
    const skip = new Set();
    for (const item of classifyLegacyNativeDeclaredSkills(context)) {
      if (!['keep-modified', 'unowned'].includes(item.handling)) continue;
      if (Object.prototype.hasOwnProperty.call(adoptedPaths, item.path)) continue;
      if (isStr(item.stableId) && item.stableId) skip.add(item.stableId);
    }
    return (SELECTION_EMITTED_IDS || []).filter((stableId) => !skip.has(stableId));
  }

  function receiptOwnedNativeDeclaredDestsBlockSharedProjection(context) {
    if (UPDATE || UNINSTALL) return false;
    let skills = {};
    if (isDict(RUN_RECEIPT)) {
      const managed = RUN_RECEIPT.managed_entries;
      if (isDict(managed) && isDict(managed.skills)) skills = managed.skills;
    }
    if (Object.keys(skills).length === 0) return false;
    const runtimeIds = nativeRuntimeSkillIds();
    const metadata = inventorySkillMetadata(context);
    const blocking = new Set(declaredSkillPublicNames(context));
    for (const [name, old] of Object.entries(skills)) {
      if (!blocking.has(name)) continue;
      const record = metadata[name];
      const stableId = isDict(record) ? (record.id === undefined ? null : record.id) : null;
      if (runtimeIds.has(stableId)) continue;
      let destination;
      try {
        destination = receiptDestination('skills', name, old);
      } catch (error) {
        if (isValueError(error)) continue;
        throw error;
      }
      if (!lexists(destination)) continue;
      const expected = `../../.agents/skills/${name}`;
      if (isLink(destination) && fs.readlinkSync(destination) === expected) continue;
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------
  // Plan

  function sortByPath(items) {
    return items.map((item, index) => [item, index])
      .sort((left, right) => compat.pyStringCompare(String(left[0].path === undefined ? '' : left[0].path), String(right[0].path === undefined ? '' : right[0].path)) || left[1] - right[1])
      .map(([item]) => item);
  }

  function recordedDestinationFp(old) {
    return isDict(old) ? (old.destination_fingerprint || (Object.prototype.hasOwnProperty.call(old, 'fingerprint') ? old.fingerprint : '')) : '';
  }

  function buildConsumerGitignoreLines(context, receipt, sources, metadata, plan) {
    const lines = new Set([
      `${DEST_REL}/.dhpk-installed.json`,
      `${DEST_REL}/${BACKUP_DIR}/`,
    ]);
    const collisionPaths = new Set(((plan && plan.collisions) || []).map((item) => item && item.path).filter(isStr));
    const nativeRelatives = new Set();
    for (const kind of MANAGED_KINDS) {
      for (const [name, [source, relative]] of Object.entries((sources && sources[kind]) || {})) {
        if (kind === 'skills' && compatibilityProvesSkill(name)) continue;
        if (collisionPaths.has(relative)) continue;
        nativeRelatives.add(`${relative}${isDirFollow(source) ? '/' : ''}`);
      }
    }
    const entries = entryMap(receipt);
    for (const kind of MANAGED_KINDS) {
      for (const old of Object.values(entries[kind] || {})) {
        if (!isDict(old) || pyTruthy(old.orphaned)) continue;
        const relative = old.destination || old.source;
        if (!isStr(relative) || !relative || collisionPaths.has(relative)) continue;
        let destination;
        try {
          destination = targetFor(relative);
        } catch (error) {
          if (isValueError(error)) continue;
          throw error;
        }
        const suffix = isDirFollow(destination) && !isLink(destination) ? '/' : '';
        nativeRelatives.add(`${relative}${suffix}`);
      }
    }
    const reservedPrefix = `${RESERVED_NAMESPACE}/`;
    const hasReservedCollision = [...collisionPaths].some((rel) => rel === RESERVED_NAMESPACE || rel.startsWith(reservedPrefix));
    const hasReservedOwned = [...nativeRelatives].some((rel) => rel === reservedPrefix || rel.startsWith(reservedPrefix));
    const collapseReserved = hasReservedOwned && !hasReservedCollision;
    if (collapseReserved) lines.add(`${DEST_REL}/${reservedPrefix}`);
    for (const rel of nativeRelatives) {
      if (collapseReserved && (rel === reservedPrefix || rel.startsWith(reservedPrefix))) continue;
      lines.add(`${DEST_REL}/${rel}`);
    }
    if (sharedProjectionRelocatable()) {
      lines.add('.agents/.dhpk-installed.json');
      lines.add('.agents/.dhpk-projection-rollback/');
      lines.add('.agents/skills/.dhpk-projection.json');
      const { receipt: projectionReceipt } = publisherModule.inspectHostBindingReceipt({ projectRoot: PROJECT_ROOT });
      const ownedSharedTop = new Set(
        (projectionReceipt && Array.isArray(projectionReceipt.managedPaths) ? projectionReceipt.managedPaths : [])
          .map((rel) => String(rel).split('/')[0]),
      );
      const hostName = sharedProjectionHost();
      const ownedHostBindings = new Set(
        (projectionReceipt && isDict(projectionReceipt.bindingPaths) && Array.isArray(projectionReceipt.bindingPaths[hostName])
          ? projectionReceipt.bindingPaths[hostName]
          : [])
          .map((entry) => entry && entry.path)
          .filter(isStr),
      );
      const byId = {};
      for (const [name, record] of Object.entries(metadata || {})) {
        if (isDict(record) && isStr(record.id) && record.id) byId[record.id] = name;
      }
      for (const stableId of selectedSharedProjectionIds(context)) {
        const name = byId[stableId];
        if (!isStr(name) || !name) continue;
        const sharedSkillDir = path.join(PROJECT_ROOT, '.agents', 'skills', name);
        const sharedSkillCollides = lexists(sharedSkillDir) && !ownedSharedTop.has(name);
        const hostSkillRel = `${DEST_REL}/skills/${name}`;
        let hostSkillCollides = false;
        try {
          hostSkillCollides = lexists(targetFor(`skills/${name}`)) && !ownedHostBindings.has(hostSkillRel);
        } catch (error) {
          if (!isValueError(error)) throw error;
          hostSkillCollides = true;
        }
        if (ownedSharedTop.has(name) || (!sharedSkillCollides && !hostSkillCollides)) lines.add(`.agents/skills/${name}/`);
        if (ownedHostBindings.has(hostSkillRel) || (!sharedSkillCollides && !hostSkillCollides)) lines.add(hostSkillRel);
      }
    }
    return pySorted(lines);
  }

  // A relative-path-only reconciliation report; writes nothing.
  function buildPlan(context, receipt, classification, sources, metadata, pluginVersion, fingerprint, retirements = null) {
    const entries = entryMap(receipt);
    const classificationReasons = (classification.reasons || []).filter((reason) => isStr(reason));
    const collisions = [];
    const missing = [];
    const updates = [];
    const retired = [];
    const compatibility = classifyCompatibilityOverlaps(sources, entries);
    for (const kind of MANAGED_KINDS) {
      for (const [name, [source, relative]] of Object.entries(sources[kind])) {
        if (kind === 'skills' && compatibilityProvesSkill(name)) continue;
        let destination;
        try {
          destination = targetFor(relative);
        } catch (error) {
          if (!isValueError(error)) throw error;
          collisions.push({ path: relative, kind, name, ownership: 'unsafe-path', error: errorText(error), action: 'repair-source-inventory' });
          continue;
        }
        const old = Object.prototype.hasOwnProperty.call(entries[kind], name) ? entries[kind][name] : null;
        const sourceFp = fingerprintSource(source);
        if (!lexists(destination)) {
          missing.push({ path: relative, kind, name, source_fingerprint: sourceFp });
          continue;
        }
        const destinationFp = safeDestinationFingerprint(destination);
        if (!isOwned(old, destination, destinationFp)) {
          const ownership = isDict(old) && pyTruthy(old.orphaned) ? 'orphaned' : 'unowned-collision';
          collisions.push({ path: relative, kind, name, ownership, source_fingerprint: sourceFp, destination_fingerprint: destinationFp, action: `--adopt=${relative}@${destinationFp}@${sourceFp}` });
          continue;
        }
        if (old.mode !== effectiveMaterializationMode(relative) || !exactSourceMatch(source, destination, relative, old, { source: sourceFp, destination: destinationFp })) {
          updates.push({ path: relative, kind, name, ownership: 'dhpk-managed', source_fingerprint: sourceFp, destination_fingerprint: destinationFp, action: '--update' });
        }
      }
    }
    const withRetirement = (item, retirement) => {
      if (retirement) {
        item.retirement = { ...retirement };
        item.canonical_identity = { ...(retirement.canonical_identity || {}) };
      }
      return item;
    };
    for (const kind of MANAGED_KINDS) {
      for (const [name, old] of Object.entries(entries[kind])) {
        if (Object.prototype.hasOwnProperty.call(sources[kind], name)) continue;
        const relative = isDict(old) ? (old.destination || old.source) : `${kind}/${name}`;
        const retirement = retirementForEntry(retirements, kind, name, old, relative);
        try {
          safeDestination(relative);
        } catch (error) {
          if (!isValueError(error)) throw error;
          const item = {
            path: `<unsafe-receipt-path:${kind}/${name}>`,
            kind,
            name,
            ownership: 'unsafe-receipt-path',
            source: isDict(old) ? (old.source === undefined ? null : old.source) : relative,
            destination: relative,
            source_fingerprint: isDict(old) ? (Object.prototype.hasOwnProperty.call(old, 'source_fingerprint') ? old.source_fingerprint : '') : '',
            destination_fingerprint: recordedDestinationFp(old),
            error: errorText(error),
            action: 'repair-receipt',
          };
          withRetirement(item, retirement);
          item.fingerprints = { source: item.source_fingerprint, destination: item.destination_fingerprint, recorded_destination: item.destination_fingerprint, observed_destination: '' };
          retired.push(item);
          continue;
        }
        const destination = targetFor(relative);
        const sourceFingerprintValue = isDict(old) ? (Object.prototype.hasOwnProperty.call(old, 'source_fingerprint') ? old.source_fingerprint : '') : '';
        const recordedDestination = recordedDestinationFp(old);
        let destinationFingerprint = recordedDestination;
        let observedDestination = '';
        let ownership = 'missing';
        let reason = 'retired-destination-missing';
        if (lexists(destination)) {
          observedDestination = safeDestinationFingerprint(destination);
          destinationFingerprint = observedDestination;
          if (isOwned(old, destination, observedDestination)) {
            ownership = 'receipt-entry';
            reason = 'unchanged-receipt-owned';
          } else if (isDict(old) && pyTruthy(old.orphaned)) {
            ownership = 'orphaned';
            reason = 'already-orphaned';
          } else if (isDict(old) && old.mode === 'symlink') {
            ownership = 'orphaned';
            reason = 'retargeted-or-unsafe';
          } else {
            ownership = 'orphaned';
            reason = 'modified-or-unowned';
          }
        }
        const item = {
          path: relative,
          kind,
          name,
          ownership,
          source: isDict(old) ? (old.source === undefined ? null : old.source) : relative,
          destination: relative,
          source_fingerprint: sourceFingerprintValue,
          destination_fingerprint: destinationFingerprint,
          recorded_destination_fingerprint: recordedDestination,
          observed_destination_fingerprint: observedDestination,
          reason,
          action: ownership === 'receipt-entry' ? 'prune' : 'preserve-orphan',
        };
        item.fingerprints = { source: sourceFingerprintValue, destination: destinationFingerprint, recorded_destination: recordedDestination, observed_destination: observedDestination };
        withRetirement(item, retirement);
        retired.push(item);
      }
    }
    const legacyNativeSkills = classifyLegacyNativeDeclaredSkills(context);
    const collisionPaths = new Set(collisions.map((item) => item.path));
    for (const item of legacyNativeSkills) {
      if (item.handling !== 'keep-modified' || collisionPaths.has(item.path)) continue;
      collisions.push({
        path: item.path,
        kind: item.kind,
        name: item.name,
        ownership: 'modified-legacy-native',
        source_fingerprint: item.source_fingerprint === undefined ? '' : item.source_fingerprint,
        destination_fingerprint: item.destination_fingerprint === undefined ? '' : item.destination_fingerprint,
        action: item.action,
        handling: 'keep-modified',
      });
      collisionPaths.add(item.path);
    }
    // A ledger row can outlive its receipt entry: report a surviving former
    // canonical destination as an unowned collision, never delete it by name.
    const receiptRetiredPaths = new Set();
    for (const item of retired) {
      const retirement = isDict(item) ? item.retirement : null;
      if (isDict(retirement) && isStr(retirement.canonicalPath)) receiptRetiredPaths.add(retirement.canonicalPath);
    }
    for (const retirement of uniqueRetirementRows(retirements)) {
      const relative = retirement.canonicalPath;
      if (!isStr(relative) || receiptRetiredPaths.has(relative)) continue;
      let destination;
      try {
        destination = targetFor(relative);
      } catch (error) {
        if (!isValueError(error)) throw error;
        retired.push({
          path: relative,
          kind: 'skills',
          name: retirement.name === undefined ? null : retirement.name,
          ownership: 'unsafe-retirement-path',
          source: relative,
          destination: relative,
          source_fingerprint: '',
          destination_fingerprint: '',
          fingerprints: { source: '', destination: '', recorded_destination: '', observed_destination: '' },
          error: errorText(error),
          action: 'repair-retirement-ledger',
          retirement: { ...retirement },
          canonical_identity: { ...(retirement.canonical_identity || {}) },
        });
        continue;
      }
      if (!lexists(destination)) continue;
      const destinationFingerprint = safeDestinationFingerprint(destination);
      retired.push({
        path: relative,
        kind: 'skills',
        name: retirement.name === undefined ? null : retirement.name,
        ownership: 'unowned-collision',
        source: relative,
        destination: relative,
        source_fingerprint: '',
        destination_fingerprint: destinationFingerprint,
        fingerprints: { source: '', destination: destinationFingerprint, recorded_destination: '', observed_destination: destinationFingerprint },
        reason: 'retired-destination-unowned',
        action: 'preserve-orphan',
        retirement: { ...retirement },
        canonical_identity: { ...(retirement.canonical_identity || {}) },
      });
    }
    const reconciliation = isDict(receipt) ? receipt.reconciliation : {};
    let reconciliationState = isDict(reconciliation) ? reconciliation.state : null;
    if (!['current', 'partial', 'stale'].includes(reconciliationState)) reconciliationState = isDict(receipt) ? receipt.state : null;
    if (!['current', 'partial', 'stale'].includes(reconciliationState)) reconciliationState = classification.state;
    if (reconciliationState === undefined) reconciliationState = null;
    let state;
    if (collisions.length) state = 'requires_adoption';
    else if (pyTruthy(classification.requires_migration) || classification.state === 'stale' || ['partial', 'stale'].includes(reconciliationState) || missing.length || updates.length || retired.length
      || compatibility.rows.some((item) => item.handling === 'retire')) state = 'stale';
    else state = 'current';
    let nextAction = null;
    if (collisions.length) nextAction = 'review collision evidence, then re-run with --update --adopt=<reported-relative-path>@<destination-fingerprint>@<source-fingerprint>';
    else if (pyTruthy(classification.requires_migration)) nextAction = 're-run with --migrate --update';
    else if (state !== 'current') nextAction = 're-run with --update (and --migrate when the receipt is legacy)';
    const get = (key) => (isDict(receipt) && Object.prototype.hasOwnProperty.call(receipt, key) ? receipt[key] : null);
    const report = {
      schema_version: SCHEMA_VERSION,
      plugin_version: pluginVersion,
      profileId: SELECTION_PROFILE_ID,
      selectedStableIds: (SELECTION_CANONICAL_IDS || []).slice(),
      emittedStableIds: (SELECTION_EMITTED_IDS || []).slice(),
      runtimeSupportStableIds: (SELECTION_RUNTIME_IDS || []).slice(),
      receipt_profile_id: get('profileId'),
      receipt_selected_stable_ids: get('selectedStableIds'),
      compatibilityMode: SELECTION_COMPATIBILITY,
      selectionPolicyVersion: SELECTION_POLICY_VERSION,
      selectionFingerprint: SELECTION_FINGERPRINT,
      surfaceSelectionFingerprint: SELECTION_SURFACE_FINGERPRINT,
      providerCheck: { ...PROVIDER_CHECK },
      receipt_state: reconciliationState,
      reconciliation_state: reconciliationState,
      state,
      receipt_plugin_version: get('plugin_version'),
      receipt_source_fingerprint: get('source_fingerprint'),
      source_fingerprint: fingerprint,
      reasons: classificationReasons,
      requires_structural_migration: classification.requires_structural_migration,
      collisions: sortByPath(collisions),
      missing: sortByPath(missing),
      updates: sortByPath(updates),
      retired: sortByPath(retired),
      released: (classification.released || []).slice(),
      legacyNativeSkills: sortByPath(legacyNativeSkills),
      compatibilityRetirements: sortByPath(compatibility.rows),
      diagnostics: compatibility.diagnostics,
      excluded: EXCLUDED_SOURCE_ENTRIES.map((item, index) => [{ ...item }, index])
        .sort((left, right) => compat.pyStringCompare(String(left[0].kind || ''), String(right[0].kind || '')) || compat.pyStringCompare(String(left[0].name || ''), String(right[0].name || '')) || left[1] - right[1])
        .map(([item]) => item),
      next_action: nextAction,
    };
    if (sharedProjectionHost()) {
      const hostBinding = classifyHostBindings();
      if (HARNESS_KIND === 'cursor') {
        report.cursorBindingShape = hostBinding.bindingShape;
        report.cursorBindingReason = hostBinding.reason;
      } else {
        report.codexBindingShape = hostBinding.bindingShape;
        report.codexBindingReason = hostBinding.reason;
      }
    }
    return report;
  }

  // Collisions are the non-fatal reconciliation the plan exits 1 for; each
  // names the fresh-plan adoption that resolves it.
  function planEnvelope(report) {
    if (report.state === 'current') return planBoundary.envelope('READY');
    const collisions = report.collisions || [];
    if (collisions.length === 0) return planBoundary.envelope('CHANGES_PENDING', { reasonCode: 'RECONCILIATION_PENDING' });
    const destinationPath = (relative) => (isStr(relative) && !relative.startsWith('<') ? `${DEST_REL}/${relative}` : null);
    const blockers = collisions.map((collision) => {
      const adopt = isStr(collision.action) && collision.action.startsWith('--adopt=');
      return planBoundary.blocker({
        reasonCode: adopt ? 'UNOWNED_COLLISION' : 'UNSAFE_COLLISION',
        message: `${collision.path}: ownership=${collision.ownership} action=${collision.action}`,
        affectedPaths: [destinationPath(collision.path)],
        remediation: adopt
          ? [planBoundary.remediation('adopt', 'Adopt the reviewed destination from this fresh plan; adoption backs it up first.', { command: `${INSTALLER_SCRIPT} --update ${collision.action}` })]
          : planBoundary.manualRemediation(`Resolve ${collision.path} (${collision.ownership}): ${collision.action}`),
      });
    });
    return planBoundary.blockedEnvelope(blockers);
  }

  function printPlan(report) {
    printJsonReport({ ...report, ...planEnvelope(report) });
    if (!JSON_OUTPUT) {
      print(`[install-codex-skills] plan: state=${report.state} receipt_state=${pyStr(report.receipt_state)}`);
      for (const item of report.excluded || []) {
        print(`[install-codex-skills] excluded: ${pyStr(item.kind)}/${pyStr(item.name)} reason=${pyStr(item.reason)} missing=${(item.missing || []).join(',')}`);
      }
      for (const collision of report.collisions) {
        print(`[install-codex-skills] collision: ${collision.path} ownership=${collision.ownership} action=${collision.action}`);
      }
      for (const item of report.released || []) {
        print(`[install-codex-skills] released: ${pyStr(item.path)} (an update releases it from the receipt; its files stay in place)`);
      }
      for (const item of report.legacyNativeSkills || []) {
        print(`[install-codex-skills] legacy-native-skill: ${pyStr(item.path)} handling=${pyStr(item.handling)} action=${pyStr(item.action)}`);
      }
      for (const item of report.compatibilityRetirements || []) {
        print(`[install-codex-skills] compatibility-duplicate: ${pyStr(item.path)} handling=${pyStr(item.handling)} action=${pyStr(item.action)}`);
      }
      for (const item of report.diagnostics || []) {
        print(`[install-codex-skills] ${pyStr(item.code)}: ${pyStr(item.path)} kept: ${pyStr(item.reason)}; ${pyStr(item.action)}`);
      }
      if (report.next_action) print(`[install-codex-skills] ACTION REQUIRED: ${report.next_action}`);
    }
    exit(report.state === 'current' ? 0 : 1);
  }

  function validateAdoptions(plan) {
    const rawRequests = pySorted(new Set(ADOPT_PATHS));
    if (rawRequests.length === 0) return {};
    if (!UPDATE) throw new ValueError('--adopt requires --update');
    const byPath = {};
    for (const item of plan.collisions || []) byPath[item.path] = item;
    const requested = {};
    for (const raw of rawRequests) {
      // str.rsplit('@', 2)
      const parts = raw.split('@');
      const split = parts.length > 3 ? [parts.slice(0, parts.length - 2).join('@'), ...parts.slice(-2)] : parts;
      if (split.length !== 3) throw new ValueError('--adopt requires path@destination-fingerprint@source-fingerprint from a fresh plan');
      const [relative, expected, expectedSource] = split;
      for (const [label, value] of [['destination', expected], ['source', expectedSource]]) {
        if (!HEX64.test(value)) throw new ValueError(`adoption ${label} fingerprint is invalid: ${relative}`);
      }
      const destination = targetFor(relative);
      const item = byPath[relative];
      if (item === undefined) throw new ValueError(`adoption path was not reported as a collision: ${relative}`);
      if (isLink(destination) || containsSymlink(destination)) throw new ValueError(`adoption target contains a symlink: ${relative}`);
      const current = safeDestinationFingerprint(destination);
      if (expected !== item.destination_fingerprint || expectedSource !== item.source_fingerprint || current !== expected) {
        throw new ValueError(`adoption preflight changed: ${relative}; run a fresh plan`);
      }
      requested[relative] = expectedSource;
    }
    return requested;
  }


  // ---------------------------------------------------------------------
  // Python Host journals (.<host>/.dhpk-transaction-<run>.json). This release
  // does not write or recover them: a committed or rolled-back journal is
  // validated history; an active or rollback_incomplete one was left by a
  // dhpk 0.72/0.73 installer and fails closed (issue #1321).

  const SHARED_PROJECTION_PHASES = Object.freeze(['requested', 'held', 'committing']);
  const HOST_JOURNAL_NAME = /^\.dhpk-transaction-(\d{8}T\d{6}Z-\d+)\.json$/;

  function readRelativeJson(parent, name) {
    const descriptor = fs.openSync(path.join(parent, name), fs.constants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    try {
      if (!fs.fstatSync(descriptor).isFile()) throw new ValueError(`transaction journal ${name} is not a regular file`);
      return JSON.parse(fs.readFileSync(descriptor, 'utf8'));
    } finally {
      fs.closeSync(descriptor);
    }
  }

  // Validate a journal's path and transaction binding, so a damaged record is
  // never skipped as history.
  function classifyJournalEnvelope(journal, journalName, run) {
    if (!isDict(journal) || journal.relative !== journalName || journal.run !== run || !Number.isInteger(journal.pid)
      || journal.pid <= 0 || journal.started !== true || !isStr(journal.plugin_version)) {
      throw new ValueError(`transaction journal ${run} identity is malformed; manual recovery required`);
    }
    const present = journal.receipt_snapshot_present;
    const snapshot = journal.receipt_snapshot;
    if (typeof present !== 'boolean' || (present && !isDict(snapshot)) || (!present && snapshot !== null && snapshot !== undefined)) {
      throw new ValueError(`transaction journal ${run} receipt snapshot is malformed; manual recovery required`);
    }
    if (Object.prototype.hasOwnProperty.call(journal, 'receipt_archive') && journal.receipt_archive !== `${BACKUP_DIR}/${run}/receipt.json`) {
      throw new ValueError(`transaction journal ${run} receipt archive is not transaction-bound; manual recovery required`);
    }
    if (['prunes', 'mutations', 'adoptions'].some((key) => Object.prototype.hasOwnProperty.call(journal, key) && !Array.isArray(journal[key]))) {
      throw new ValueError(`transaction journal ${run} rollback lists are malformed; manual recovery required`);
    }
    const shared = journal.shared_projection;
    if (shared !== undefined && shared !== null && (!isDict(shared) || shared.transaction !== run
      || !SHARED_PROJECTION_PHASES.includes(shared.phase) || !isStr(shared.host)
      || !['receipt', 'archive'].includes(Object.prototype.hasOwnProperty.call(shared, 'finalize') ? shared.finalize : 'receipt'))) {
      throw new ValueError(`transaction journal ${run} shared projection record is malformed; manual recovery required`);
    }
    const phase = journal.phase;
    if (!['active', 'committed', 'rolled_back', 'rollback_incomplete'].includes(phase)) {
      throw new ValueError(`transaction journal ${run} has unsupported phase ${pyRepr(phase)}; manual recovery required`);
    }
    const source = journal.source_fingerprint;
    // Older receipt releases wrote an empty source; accept only a complete,
    // fully identifiable transaction of that shape.
    const oldRelease = phase === 'committed' && source === ''
      && journal.fingerprint_algorithm === TREE_FINGERPRINT_ALGORITHM
      && present && !receiptHasTreeMarker(snapshot)
      && journal.receipt_archive === `${BACKUP_DIR}/${run}/receipt.json`
      && ['prunes', 'mutations', 'adoptions'].every((key) => Array.isArray(journal[key]) && journal[key].length === 0);
    if (!oldRelease && (!isStr(source) || !HEX64.test(source))) {
      throw new ValueError(`transaction journal ${run} source fingerprint is malformed; manual recovery required`);
    }
    if (phase === 'active' || Object.prototype.hasOwnProperty.call(journal, 'fingerprint_algorithm')) recordFingerprintAlgorithm(journal);
    // Checked last so a damaged or unknown-algorithm record keeps its own, more specific message.
    if (phase === 'active' || phase === 'rollback_incomplete') {
      throw withReasonCode(new ValueError(`transaction journal ${run} was left ${phase} by a dhpk 0.72/0.73 installer; this release no longer recovers it. Run this installer's --recover (or \`dhpk-install --recover\`) with dhpk ${journalCore.LEGACY_JOURNAL_RECOVERY_RELEASE}, the last release line that recovers it, then retry`), 'LEGACY_HOST_JOURNAL');
    }
    return phase;
  }

  function hostJournalNames() {
    if (!lexists(CODEX_ROOT) || isLink(CODEX_ROOT)) return null;
    let root;
    try {
      root = openRelativeDirectory('', { create: false });
    } catch (error) {
      if (errnoIs(error, 'ENOENT')) return null;
      throw error;
    }
    return [root, pySorted(fs.readdirSync(root))];
  }

  // Read-only gate: every readable journal must name tree-merkle-v1. Runs
  // before the lock and before any recovery, so a journal this installer
  // cannot interpret changes nothing.
  function checkTransactionJournalMarkers() {
    const listing = hostJournalNames();
    if (!listing) return;
    const [root, names] = listing;
    for (const journalName of names) {
      const match = HOST_JOURNAL_NAME.exec(journalName);
      if (!match) continue;
      let journal;
      try {
        journal = readRelativeJson(root, journalName);
      } catch (error) {
        if (isOSError(error) || error instanceof SyntaxError) throw new ValueError(`transaction journal ${journalName} is unreadable: ${errorText(error)}`);
        throw error;
      }
      classifyJournalEnvelope(journal, journalName, match[1]);
    }
  }

  // A plan blocker for a Host journal; `message` is its blocking_recovery line.
  function hostJournalBlocker(journalName, journal, message, reasonCode) {
    const legacy = reasonCode === 'LEGACY_HOST_JOURNAL';
    const fingerprint = ['MISSING_FINGERPRINT_ALGORITHM', 'UNSUPPORTED_FINGERPRINT_ALGORITHM'].includes(reasonCode);
    let remediation;
    if (legacy) remediation = planBoundary.transitionRecoverRemediation({ transitionVersion: journalCore.LEGACY_JOURNAL_RECOVERY_RELEASE, recoverCommand: RECOVER_COMMAND });
    else if (fingerprint) remediation = transitionRemediation(MODE === 'copy' || manifestCopy());
    else remediation = planBoundary.manualRemediation(`Inspect ${DEST_REL}/${journalName} and the backups it names; this release does not recover it.`);
    return planBoundary.blocker({
      reasonCode,
      message,
      journalVersion: isDict(journal) && isStr(journal.plugin_version) ? journal.plugin_version : null,
      affectedPaths: [`${DEST_REL}/${journalName}`],
      remediation,
    });
  }

  // Inspect journals without mutating state; plans fail closed.
  function inspectStaleTransactionsForPlan() {
    const listing = hostJournalNames();
    const blocked = [];
    if (listing) {
      const [root, names] = listing;
      for (const journalName of names) {
        const match = HOST_JOURNAL_NAME.exec(journalName);
        if (!match) continue;
        let journal;
        try {
          journal = readRelativeJson(root, journalName);
        } catch (error) {
          if (isOSOrValueError(error) || error instanceof SyntaxError) {
            blocked.push(hostJournalBlocker(journalName, null, `${journalName}: unreadable (${errorText(error)})`, 'UNREADABLE_TRANSACTION_JOURNAL'));
            continue;
          }
          throw error;
        }
        let phase;
        try {
          phase = classifyJournalEnvelope(journal, journalName, match[1]);
        } catch (error) {
          if (!isValueError(error)) throw error;
          blocked.push(hostJournalBlocker(journalName, journal, `${journalName}: ${errorText(error)}`, error.reasonCode || 'MALFORMED_TRANSACTION_JOURNAL'));
          continue;
        }
        if (!['committed', 'rolled_back'].includes(phase)) {
          blocked.push(hostJournalBlocker(journalName, journal, `${journalName}: unsupported phase ${pyRepr(phase)}`, 'MALFORMED_TRANSACTION_JOURNAL'));
        }
      }
    }
    return blocked.concat(projectionJournalBlockers());
  }

  // Filled in by the transaction section (one Projection Journal per project).
  let projectionJournalBlockers = () => [];
  let acquireInstallLock = () => {
    throw new Error('install lock is not ported yet');
  };
  let recoverStaleTransactions = () => {
    throw new Error('transaction recovery is not ported yet');
  };
  let releaseInstallLock = () => {};


  // ---------------------------------------------------------------------
  // Receipt content

  function buildEvidence(pluginVersion, fingerprint, entries, counts, state) {
    const destinations = {};
    const ownership = { ...evidenceOwnership };
    for (const kind of MANAGED_KINDS) {
      for (const entry of Object.values(entries[kind] || {})) {
        if (!isDict(entry)) continue;
        const relative = entry.destination || entry.source;
        if (!isStr(relative) || !relative) continue;
        destinations[relative] = {
          source: entry.source === undefined ? null : entry.source,
          destination: relative,
          source_fingerprint: Object.prototype.hasOwnProperty.call(entry, 'source_fingerprint') ? entry.source_fingerprint : '',
          destination_fingerprint: entry.destination_fingerprint || (Object.prototype.hasOwnProperty.call(entry, 'fingerprint') ? entry.fingerprint : ''),
        };
        if (!Object.prototype.hasOwnProperty.call(ownership, relative)) ownership[relative] = pyTruthy(entry.orphaned) ? 'orphaned' : 'dhpk-managed';
      }
    }
    const paths = { source_root: SRC_REL, destination_root: DEST_REL, receipt: `${DEST_REL}/.dhpk-installed.json` };
    for (const [kind, values] of Object.entries(evidencePaths)) paths[kind] = pySorted(new Set(values));
    const evidence = {
      schema_version: SCHEMA_VERSION,
      plugin_version: pluginVersion,
      state,
      complete: state === 'current',
      paths,
      ownership,
      fingerprints: { source: fingerprint, destinations },
      backups: backupRecords.slice(),
    };
    if (SELECTION_PROFILE_ID) evidence.selection = selectionFields();
    return evidence;
  }

  function selectionFields() {
    return {
      profileId: SELECTION_PROFILE_ID,
      selectedStableIds: (SELECTION_CANONICAL_IDS || []).slice(),
      emittedStableIds: (SELECTION_EMITTED_IDS || []).slice(),
      runtimeSupportStableIds: (SELECTION_RUNTIME_IDS || []).slice(),
      compatibilityMode: SELECTION_COMPATIBILITY,
      selectionPolicyVersion: SELECTION_POLICY_VERSION,
      selectionFingerprint: SELECTION_FINGERPRINT,
      surfaceSelectionFingerprint: SELECTION_SURFACE_FINGERPRINT,
    };
  }

  // The receipt document save_receipt wrote; `transactionId` is the run.
  function receiptDocument(pluginVersion, fingerprint, entries, orphaned, counts, { legacyPending = false, state = null, transactionId = null, transactionFinal = true } = {}) {
    let effectiveState = state;
    if (effectiveState === null) {
      if (legacyPending) effectiveState = 'stale';
      else if (pyTruthy(counts.skipped_collision) || pyTruthy(counts.orphaned)) effectiveState = 'partial';
      else effectiveState = 'current';
    }
    const durableCounts = { ...counts };
    durableCounts.collided = Object.prototype.hasOwnProperty.call(durableCounts, 'skipped_collision') ? durableCounts.skipped_collision : 0;
    durableCounts.retired = Object.prototype.hasOwnProperty.call(durableCounts, 'retired') ? durableCounts.retired : (durableCounts.pruned || 0);
    durableCounts.backed_up = Object.prototype.hasOwnProperty.call(durableCounts, 'backed_up') ? durableCounts.backed_up : backupRecords.length;
    durableCounts.state = effectiveState;
    durableCounts.status = effectiveState;
    durableCounts.complete = effectiveState === 'current';
    durableCounts.evidence = buildEvidence(pluginVersion, fingerprint, entries, durableCounts, effectiveState);
    const receipt = {
      schema_version: SCHEMA_VERSION,
      plugin_version: pluginVersion,
      fingerprint_algorithm: TREE_FINGERPRINT_ALGORITHM,
      source_fingerprint: fingerprint,
      mode: MODE,
      installed_at: `${new Date().toISOString().slice(0, 19)}Z`,
      managed_entries: entries,
      orphaned_entries: orphaned,
      reconciliation: durableCounts,
      state: effectiveState,
    };
    if (SELECTION_PROFILE_ID) Object.assign(receipt, selectionFields());
    if (transactionId !== null) {
      receipt.transaction_id = transactionId;
      receipt.transaction_final = transactionFinal;
    }
    if (legacyPending) receipt.legacy_pending = true;
    return receipt;
  }

  function receiptText(receipt) {
    return `${pyJsonDumps(receipt, { indent: 2, sortKeys: true })}\n`;
  }

  // A symlink-mode entry proven by its recorded link, rewritten without the
  // legacy marker; null when the link cannot be proven.
  function proveSymlinkEntry(entry) {
    if (entry.mode !== 'symlink' || pyTruthy(entry.orphaned)) return null;
    let current;
    try {
      const destination = safeDestination(entry.destination || entry.source);
      if (!isOwned(entry, destination)) return null;
      current = followedDestinationFingerprint(destination);
    } catch (error) {
      rethrowExit(error);
      if (isOSOrValueError(error) || error instanceof TypeError) return null;
      throw error;
    }
    const proven = { ...entry, destination_fingerprint: current, fingerprint: current };
    delete proven.fingerprint_algorithm;
    return proven;
  }

  // Split off entries whose ownership the receipt can no longer prove
  // (Released Entries). Neither the input receipt nor any file changes.
  function releaseUnprovableEntries(receipt) {
    const managed = isDict(receipt) ? receipt.managed_entries : null;
    if (!isDict(managed)) return [receipt, []];
    const released = [];
    let rewritten = false;
    const view = {};
    for (const [kind, values] of Object.entries(managed)) {
      if (!isDict(values)) {
        view[kind] = values;
        continue;
      }
      const kept = {};
      for (const [name, entry] of Object.entries(values)) {
        if (!(isDict(entry) && entry.fingerprint_algorithm === ENTRY_LEGACY_MARKER)) {
          kept[name] = entry;
          continue;
        }
        const proven = proveSymlinkEntry(entry);
        if (proven !== null) {
          kept[name] = proven;
          rewritten = true;
          continue;
        }
        released.push({ path: entry.destination || entry.source || `${kind}/${name}`, kind, name });
      }
      view[kind] = kept;
    }
    const [parked, parkedChanged] = releaseParkedLegacyRecords(receipt.orphaned_entries, released);
    if (!released.length && !rewritten && !parkedChanged) return [receipt, []];
    const rebuilt = { ...receipt, managed_entries: view };
    if (parkedChanged) rebuilt.orphaned_entries = parked;
    return [rebuilt, released.map((item, index) => [item, index]).sort((left, right) => compat.pyStringCompare(left[0].path, right[0].path) || left[1] - right[1]).map(([item]) => item)];
  }

  function releaseParkedLegacyRecords(orphanedEntries, released) {
    if (!isDict(orphanedEntries)) return [orphanedEntries, false];
    const releasedPaths = new Set(released.map((item) => item.path));
    const kept = {};
    for (const [relative, record] of Object.entries(orphanedEntries)) {
      if (releasedPaths.has(relative)) continue;
      if (isDict(record) && record.fingerprint_algorithm === ENTRY_LEGACY_MARKER) {
        released.push({ path: relative, kind: 'orphaned_entries', name: relative });
        continue;
      }
      kept[relative] = record;
    }
    return [kept, Object.keys(kept).length !== Object.keys(orphanedEntries).length];
  }

  function printSummary(counts, collisions, orphaned) {
    const keys = ['created', 'updated', 'adopted', 'migrated', 'preserved', 'skipped_collision', 'collided', 'pruned', 'retired', 'backed_up', 'orphaned'];
    print(`[install-codex-skills] reconciliation: ${keys.map((key) => `${key}=${counts[key]}`).join(', ')}`);
    for (const relative of pySorted(collisions)) print(`[install-codex-skills] collision preserved: ${relative}`);
    for (const relative of pySorted(orphaned)) print(`[install-codex-skills] orphaned preserved: ${relative}`);
    for (const item of EXCLUDED_SOURCE_ENTRIES) {
      print(`[install-codex-skills] excluded: ${pyStr(item.kind)}/${pyStr(item.name)} reason=${pyStr(item.reason)} missing=${(item.missing || []).join(',')}`);
    }
  }

  // ---------------------------------------------------------------------
  // One Projection Journal per project (ADR-0036, tasks 3.4-3.5)
  //
  // Native Projection effects and Shared Project Projection effects are
  // records in .agents/.dhpk-projection-journal.json; reaching `published` is
  // the single commit point. One project lock serializes every Host.

  const AGENTS_ROOT = path.join(PROJECT_ROOT, '.agents');
  const JOURNAL_PATH = path.join(AGENTS_ROOT, '.dhpk-projection-journal.json');
  const LOCK_PATH = path.join(AGENTS_ROOT, '.dhpk-install.lock');
  const JOURNAL_SCHEMA = 'dhpk.projection-journal.v1';
  const NATIVE_STAGE = `.dhpk-stage-${BACKUP_RUN}`;
  const NATIVE_TOMBSTONES = `.dhpk-tombstones-${BACKUP_RUN}`;
  let TX = null;
  let LOCK_HELD = false;
  let AGENTS_CREATED = false;

  function participant() {
    return publisherModule.projectionJournalParticipant(PROJECT_ROOT);
  }

  function ensureAgentsRoot() {
    const stat = lstatOrNull(AGENTS_ROOT);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ValueError('project .agents is not a physical directory; refusing to take the install lock');
      return;
    }
    fs.mkdirSync(AGENTS_ROOT);
    AGENTS_CREATED = true;
  }

  function pidIsAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return errnoIs(error, 'EPERM');
    }
  }

  function readLock() {
    try {
      const owner = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
      return isDict(owner) ? owner : {};
    } catch (error) {
      if (errnoIs(error, 'ENOENT')) return null;
      return {};
    }
  }

  function describeLock(owner) {
    const host = isStr(owner.host) ? owner.host : 'unknown';
    const pid = Number.isInteger(owner.pid) ? owner.pid : 'unknown';
    const start = isStr(owner.start) ? owner.start : 'unknown';
    return `.agents/.dhpk-install.lock (held by the ${host} installer, pid ${pid}, since ${start})`;
  }

  // Raw lock text: null when absent, '' when unreadable (never ours mid-creation:
  // the lock is created complete, by linking a finished temp file).
  function readLockRaw() {
    try {
      return fs.readFileSync(LOCK_PATH, 'utf8');
    } catch (error) {
      if (errnoIs(error, 'ENOENT')) return null;
      return '';
    }
  }

  function parseLockOwner(raw) {
    try {
      const owner = JSON.parse(raw);
      return isDict(owner) && Number.isInteger(owner.pid) ? owner : null;
    } catch (_) {
      return null;
    }
  }

  // Removes the lock judged stale (its text was `judgedRaw`) without a window
  // in which a fresh lock could be deleted: move it aside, verify what moved,
  // and put a different (fresh) lock back. Returns when the judged lock is gone.
  function removeJudgedLock(judgedRaw) {
    const stale = `${LOCK_PATH}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(LOCK_PATH, stale);
    } catch (error) {
      if (errnoIs(error, 'ENOENT')) return;
      throw error;
    }
    let moved = null;
    try {
      moved = fs.readFileSync(stale, 'utf8');
    } catch (_) {
      moved = null;
    }
    if (moved === judgedRaw) {
      fs.unlinkSync(stale);
      return;
    }
    // A different lock was swapped in after the check: it is live. Restore it.
    try {
      fs.linkSync(stale, LOCK_PATH);
    } catch (error) {
      if (errnoIs(error, 'EEXIST')) throw new ValueError(`install lock .agents/.dhpk-install.lock changed during removal and a new lock now exists; the lock that was moved aside is kept at ${stale}, the current one is ${LOCK_PATH}; inspect both before rerunning`);
      throw error;
    }
    fs.unlinkSync(stale);
    const owner = parseLockOwner(moved || '');
    throw new ValueError(liveLockMessage(owner));
  }

  const LOCK_WAIT_ENV = 'DHPK_INSTALL_LOCK_WAIT_SECONDS';
  const LOCK_POLL_MS = 50;
  const LOCK_WAIT_DEFAULT_SECONDS = 30;
  const LOCK_WAIT_MAX_SECONDS = 3600;
  let lockDeadline = null;

  // Seconds to wait for a live lock owner; unset or empty defaults to
  // LOCK_WAIT_DEFAULT_SECONDS (0 fails fast).
  function lockWaitSeconds() {
    const text = String(env[LOCK_WAIT_ENV] || '').trim();
    if (text === '') return LOCK_WAIT_DEFAULT_SECONDS;
    const seconds = Number(text);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > LOCK_WAIT_MAX_SECONDS) {
      throw new ValueError(`${LOCK_WAIT_ENV} must be a non-negative number of seconds, at most ${LOCK_WAIT_MAX_SECONDS}, got "${text}"`);
    }
    return seconds;
  }

  // The refusal for a lock held by a live installer; `owner` is null when the
  // lock text could not be read.
  function liveLockMessage(owner) {
    const held = owner ? describeLock(owner) : '.agents/.dhpk-install.lock (unreadable)';
    const who = owner && Number.isInteger(owner.pid) ? `pid ${owner.pid}` : 'that installer';
    return `another installer is already reconciling this project: ${held}; wait for ${who} to finish and re-run this installer (${LOCK_WAIT_ENV}=<seconds> waits for it, now ${lockWaitSeconds()})`;
  }

  const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);

  // Polls until the live owner releases (or replaces) the lock or exits, within
  // one budget shared by the whole acquisition. Returns false when the budget
  // is spent; the lock is never taken from a live owner.
  function waitForLiveOwner(judgedRaw, owner) {
    if (lockDeadline === null) lockDeadline = monotonicMs() + lockWaitSeconds() * 1000;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (monotonicMs() < lockDeadline) {
      Atomics.wait(pause, 0, 0, Math.min(LOCK_POLL_MS, Math.max(1, lockDeadline - monotonicMs())));
      if (readLockRaw() !== judgedRaw || !pidIsAlive(owner.pid)) return true;
    }
    return false;
  }

  // The project install lock: created complete (temp file linked into place),
  // never stolen; a lock whose pid is gone is removed only by an explicit
  // --recover, or when it provably belongs to the journal being recovered.
  acquireInstallLock = () => {
    lockWaitSeconds(); // an invalid setting fails before any state is touched
    ensureCodexRootSafe();
    ensureAgentsRoot();
    // `agentsCreated`: whoever takes this lock over also removes an empty .agents.
    const record = () => `${JSON.stringify({ pid: process.pid, host: HARNESS_KIND, start: new Date().toISOString(), agentsCreated: AGENTS_CREATED })}\n`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const temp = `${LOCK_PATH}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      let linked = false;
      try {
        const descriptor = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
        try {
          fs.writeSync(descriptor, record());
          fs.fsyncSync(descriptor);
        } finally {
          fs.closeSync(descriptor);
        }
        try {
          fs.linkSync(temp, LOCK_PATH);
          linked = true;
        } catch (error) {
          if (!errnoIs(error, 'EEXIST')) throw error;
        }
      } finally {
        try {
          fs.unlinkSync(temp);
        } catch (_) {
          // never created, or already gone
        }
      }
      if (linked) {
        LOCK_HELD = true;
        return;
      }
      const raw = readLockRaw();
      if (raw === null) continue;
      const owner = parseLockOwner(raw);
      if (owner === null) {
        if (!RECOVER || attempt > 0) throw new ValueError('unreadable install lock .agents/.dhpk-install.lock (empty or not valid JSON); rerun with --recover to remove it');
        print('[install-codex-skills] removing unreadable install lock .agents/.dhpk-install.lock');
        removeJudgedLock(raw);
        continue;
      }
      if (pidIsAlive(owner.pid)) {
        if (waitForLiveOwner(raw, owner)) {
          attempt -= 1; // the wait does not use up a takeover attempt
          continue;
        }
        throw new ValueError(liveLockMessage(owner));
      }
      // A dead holder's lock is taken over only when it provably belongs to
      // the interrupted transaction this run is about to recover (REQ-5),
      // or on an explicit --recover; never silently otherwise.
      let journalPid = null;
      try {
        const document = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf8'));
        journalPid = isDict(document) && Number.isInteger(document.pid) ? document.pid : null;
      } catch (_) {
        journalPid = null;
      }
      const ownedByJournal = owner.pid === journalPid;
      if ((!RECOVER && !ownedByJournal) || attempt > 0) {
        throw new ValueError(`stale install lock ${describeLock(owner)}: that process is no longer running; rerun this installer with --recover to remove it`);
      }
      print(ownedByJournal
        ? `[install-codex-skills] taking over the install lock of interrupted transaction ${describeLock(owner)}`
        : `[install-codex-skills] removing stale install lock ${describeLock(owner)}`);
      removeJudgedLock(raw);
      if (owner.agentsCreated === true) AGENTS_CREATED = true;
    }
    throw new ValueError(`cannot take the install lock ${LOCK_PATH}`);
  };

  releaseInstallLock = () => {
    if (LOCK_HELD) {
      const owner = readLock();
      if (owner && owner.pid === process.pid) fs.rmSync(LOCK_PATH, { force: true });
      LOCK_HELD = false;
    }
    if (AGENTS_CREATED) {
      try {
        if (fs.readdirSync(AGENTS_ROOT).length === 0) fs.rmdirSync(AGENTS_ROOT);
      } catch (_) {
        // .agents is in use or already gone
      }
      AGENTS_CREATED = false;
    }
  };

  // The scope of a recorded journal: its own native header plus the
  // publication it carries, if any.
  function journalScope(document) {
    const native = isDict(document.native) ? document.native : {};
    const destRoot = path.join(PROJECT_ROOT, isStr(native.destRel) ? native.destRel : DEST_REL);
    const transient = new Set();
    for (const key of ['stage', 'tombstones', 'backups']) {
      if (isStr(native[key]) && /^\.dhpk-(stage|tombstones)-\d{8}T\d{6}Z-\d+$|^\.dhpk-backups\/\d{8}T\d{6}Z-\d+$/.test(native[key])) transient.add(path.join(destRoot, ...native[key].split('/')));
    }
    let projectionScope = null;
    if (document.projection !== undefined) projectionScope = participant().validateHeader(document.projection);
    return {
      transient: { has: (absolute) => transient.has(absolute) || Boolean(projectionScope && projectionScope.transient.has(absolute)) },
      isOwned: (absolute) => (absolute !== destRoot && absolute.startsWith(destRoot + path.sep)) || Boolean(projectionScope && projectionScope.isOwned(absolute)),
    };
  }

  function readProjectionJournal() {
    const stat = lstatOrNull(JOURNAL_PATH);
    if (!stat) return null;
    if (stat.isSymbolicLink() || !stat.isFile()) throw new ValueError('Projection Journal .agents/.dhpk-projection-journal.json is not a regular file; manual recovery required');
    let document;
    try {
      document = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf8'));
    } catch (error) {
      throw new ValueError(`Projection Journal .agents/.dhpk-projection-journal.json is unreadable: ${errorText(error)}`);
    }
    if (!isDict(document) || document.schema !== JOURNAL_SCHEMA) {
      throw new ValueError(`Projection Journal .agents/.dhpk-projection-journal.json has an unsupported schema (${isDict(document) ? pyStr(document.schema) : 'none'}); run the installer release that wrote it with --recover`);
    }
    return document;
  }

  function remainingPaths(document) {
    const paths = new Set();
    for (const record of document.effects || []) {
      if (record.state === 'undone' || !isDict(record.inverse)) continue;
      const args = record.inverse.args || {};
      for (const value of [...(Array.isArray(args.paths) ? args.paths : []), args.from, args.to, args.path]) if (isStr(value)) paths.add(value);
    }
    return pySorted(paths).join(', ') || 'none recorded';
  }

  projectionJournalBlockers = () => {
    const journalPath = '.agents/.dhpk-projection-journal.json';
    let document;
    try {
      document = readProjectionJournal();
    } catch (error) {
      if (!isValueError(error)) throw error;
      return [planBoundary.blocker({
        reasonCode: 'UNSUPPORTED_PROJECTION_JOURNAL',
        message: `${journalPath}: ${errorText(error)}`,
        affectedPaths: [journalPath],
        remediation: planBoundary.manualRemediation('Run --recover with the installer release that wrote this Projection Journal, or inspect it manually.'),
      })];
    }
    if (!document) return [];
    return [planBoundary.blocker({
      reasonCode: 'INTERRUPTED_PROJECTION_JOURNAL',
      message: `${journalPath}: interrupted ${pyStr(document.host)} transaction ${pyStr(document.run)} requires recovery`,
      journalVersion: JOURNAL_SCHEMA,
      affectedPaths: [journalPath],
      remediation: planBoundary.recoverRemediation({ recoverCommand: RECOVER_COMMAND }),
    })];
  };

  // Finish or undo the project's Projection Journal by its commit point. A
  // rollback that cannot complete keeps blocking ordinary runs (REQ-6).
  function recoverProjectionJournal() {
    const document = readProjectionJournal();
    if (!document) return;
    if (document.phase === 'rolling-back' && pyTruthy(document.rollbackIncomplete) && !RECOVER) {
      throw new ValueError(`transaction ${pyStr(document.run)} did not finish rolling back; paths recorded in its journal: ${remainingPaths(document)}; backups: ${DEST_REL}/${BACKUP_DIR}/${pyStr(document.run)}; fix the cause, then rerun this installer with --recover`);
    }
    journalCore.validateJournalRecords(document, { projectRoot: PROJECT_ROOT, scope: journalScope(document) });
    const options = {
      projectRoot: PROJECT_ROOT,
      journalPath: JOURNAL_PATH,
      onRolledBack: () => {
        if (document.projection !== undefined) participant().onRolledBack();
      },
    };
    const finishes = document.phase === 'published';
    try {
      journalCore.recoverJournal(document, options);
    } catch (error) {
      if (journalCore.isSimulatedCrash(error)) throw error;
      markRollbackIncomplete(document, error);
      throw new ValueError(`interrupted transaction ${pyStr(document.run)} requires manual recovery: ${errorText(error)}`);
    }
    // Hosts share one journal, so this run may have settled another Host's
    // transaction. Say so; a same-Host recovery stays as quiet as before.
    if (isStr(document.host) && document.host !== HARNESS_KIND) {
      const installer = (Object.prototype.hasOwnProperty.call(HOSTS, document.host) && HOSTS[document.host].installerName) || `the ${document.host} installer`;
      print(`[install-codex-skills] recovered interrupted ${document.host} transaction ${pyStr(document.run)}: ${finishes ? `finished; its changes are in place` : `rolled back; re-run ${installer} to apply it`}`);
    }
  }

  function markRollbackIncomplete(document, error) {
    if (!lexists(JOURNAL_PATH) || document.phase === 'published') return;
    try {
      const current = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf8'));
      current.rollbackIncomplete = true;
      current.rollback_errors = [errorText(error)];
      new journalCore.ProjectionJournal({ projectRoot: PROJECT_ROOT, journalPath: JOURNAL_PATH, journal: current }).flush();
    } catch (_) {
      // the journal stays as it was; recovery reports it again
    }
  }

  // A publisher transaction journal no Host journal owns: --recover hands it
  // to the publisher, which finishes a v3 journal and blocks a held or older
  // one (UNSAFE_TRANSACTION), so "recovery complete" is never reported over it.
  function recoverPublisherJournal() {
    if (!RECOVER || !lexists(path.join(AGENTS_ROOT, '.dhpk-installed.transaction.json'))) return;
    const recovery = sharedBindings.recoverSharedProjection({ projectRoot: PROJECT_ROOT });
    if (!recovery.ok) {
      throw withReasonCode(new ValueError(`shared projection transaction recovery failed: ${recovery.message}`), recovery.code);
    }
  }

  recoverStaleTransactions = () => {
    checkTransactionJournalMarkers();
    recoverPublisherJournal();
    recoverProjectionJournal();
  };

  function beginTransaction() {
    TX = journalCore.ProjectionJournal.begin({
      projectRoot: PROJECT_ROOT,
      journalPath: JOURNAL_PATH,
      afterStep: io.afterStep || null,
      onRolledBack: () => {
        if (TX && isDict(TX.journal.projection)) participant().onRolledBack();
      },
      journal: {
        schema: JOURNAL_SCHEMA,
        host: HARNESS_KIND,
        run: BACKUP_RUN,
        pid: process.pid,
        phase: 'publishing',
        native: { destRel: DEST_REL, stage: NATIVE_STAGE, tombstones: NATIVE_TOMBSTONES, backups: null },
      },
    });
  }



  // ---------------------------------------------------------------------
  // Entry point: lines 5114-5781 of the Python, in order.

  // The Shared Projection boundaries a publication would refuse (#1584).
  function sharedProjectionBoundaryBlockers() {
    return sharedProjectionRelocatable()
      ? sharedBindings.inspectSharedProjectionBlockers(PROJECT_ROOT, {
        surface: declaredProjectionHostKey(),
        recoverCommand: RECOVER_COMMAND,
        copy: MODE === 'copy' || manifestCopy(),
      })
      : [];
  }

  // The native receipt's version boundary, read without changing a file.
  function nativeReceiptBoundaryBlockers() {
    try {
      readReceipt();
      return [];
    } catch (error) {
      if (!isValueError(error)) throw error;
      // Other receipt errors stop the plan where they always did.
      if (!error.reasonCode) return [];
      let recorded = null;
      try {
        recorded = readManifestDocument();
      } catch (readError) {
        rethrowExit(readError);
      }
      return [planBoundary.blocker({
        reasonCode: error.reasonCode,
        message: errorText(error),
        receiptVersion: isDict(recorded) && isStr(recorded.plugin_version) ? recorded.plugin_version : null,
        affectedPaths: [projectRelative(MANIFEST)],
        remediation: transitionRemediation(MODE === 'copy' || isCopy(recorded)),
      })];
    }
  }

  function printBlockedPlan(report, blockers) {
    printJsonReport({ ...report, ...planBoundary.blockedEnvelope(blockers) });
    if (!JSON_OUTPUT) {
      print(`[install-codex-skills] BLOCKED: ${blockers.map((item) => item.message).join('; ')}`);
      print(`[install-codex-skills] ACTION REQUIRED: ${report.next_action}`);
    }
    exit(2);
  }

  // Any other fail-closed stop keeps its stderr line; a JSON plan also
  // answers on stdout.
  function failClosed(error, prefix = '') {
    printErr(`[install-codex-skills] ERROR: ${prefix}${errorText(error)}`);
    if (PLAN) {
      printJsonReport({
        schema_version: SCHEMA_VERSION,
        state: 'blocked',
        receipt_state: 'blocked',
        next_action: 'resolve the error above, then re-run the plan',
        ...planBoundary.blockedEnvelope([planBoundary.blocker({
          reasonCode: error.reasonCode || 'INSTALLER_PRECONDITION_FAILED',
          message: `${prefix}${errorText(error)}`,
          remediation: planBoundary.manualRemediation('Resolve the reported error, then re-run the plan.'),
        })]),
      });
    }
    exit(2, error.reasonCode);
  }

  function main() {
    PROVIDER_CHECK = probeCodexNativePlugin();
    if (PROVIDER_CHECK.status === 'ENABLED') {
      const receiptCheck = inspectReceiptForProviderBlock();
      const blockedReport = {
        schema_version: SCHEMA_VERSION,
        state: 'blocked',
        reasonCode: 'CODEX_NATIVE_PLUGIN_ENABLED',
        providerCheck: PROVIDER_CHECK,
        receiptCheck,
        receipt_state: 'blocked',
        next_action: `disable ${SURFACE_LABEL} plugin dhpk@dhpk, then re-run project-local sync`,
      };
      printJsonReport({
          ...blockedReport,
          ...planBoundary.envelope('BLOCKED', {
            reasonCode: 'CODEX_NATIVE_PLUGIN_ENABLED',
            remediation: planBoundary.codexNativeDuplicateRemediation({ projectRoot: PROJECT_ROOT }),
          }),
      });
      if (!JSON_OUTPUT) {
        print(`[install-codex-skills] BLOCKED: native ${SURFACE_LABEL} plugin dhpk@dhpk is enabled`);
        print(`[install-codex-skills] ACTION REQUIRED: ${blockedReport.next_action}`);
      }
      exit(2);
    }
    if (PROVIDER_CHECK.status === 'UNAVAILABLE') {
      printErr(`[install-codex-skills] note: ${SURFACE_LABEL} provider check UNAVAILABLE; project-local sync will continue without native-plugin activation evidence.`);
    }

    // A historical receipt can be rejected before the lock or any recovery;
    // it is checked again after the lock is held.
    if (!PLAN && !UNINSTALL) {
      let earlyProfileBlock;
      try {
        ensureCodexRootSafe();
        const [earlyReceipt] = readReceipt();
        checkTransactionJournalMarkers();
        earlyProfileBlock = receiptProfileUpdateBlock(earlyReceipt);
      } catch (error) {
        if (!isOSOrValueError(error)) throw error;
        printErr(`[install-codex-skills] ERROR: ${errorText(error)}`);
        exit(2, error.reasonCode);
      }
      if (earlyProfileBlock) {
        printReceiptProfileUpdateBlock(earlyProfileBlock);
        exit(2);
      }
    } else if (UNINSTALL) {
      // A receipt naming an unknown fingerprint algorithm blocks before the
      // lock file is created or any recovery runs.
      try {
        ensureCodexRootSafe();
        readReceipt(true);
        checkTransactionJournalMarkers();
      } catch (error) {
        if (!isOSOrValueError(error)) throw error;
        printErr(`[install-codex-skills] ERROR: ${errorText(error)}`);
        exit(2);
      }
    }

    try {
      ensureCodexRootSafe();
      if (PLAN) {
        const planBlockers = [...inspectStaleTransactionsForPlan(), ...sharedProjectionBoundaryBlockers(), ...nativeReceiptBoundaryBlockers()];
        if (planBlockers.length) {
          for (const item of planBlockers) if (item.reasonCode.endsWith('FINGERPRINT_ALGORITHM')) printErr(`[install-codex-skills] ERROR: ${item.message}`);
          printBlockedPlan({
            schema_version: SCHEMA_VERSION,
            state: 'blocked',
            receipt_state: 'blocked',
            next_action: 'resolve the blocking recovery items listed above, then re-run the plan',
            blocking_recovery: planBlockers.map((item) => item.message),
          }, planBlockers);
        }
      } else {
        acquireInstallLock();
        recoverStaleTransactions();
      }
    } catch (error) {
      if (!isOSOrValueError(error)) throw error;
      failClosed(error, 'transaction recovery failed: ');
    }
    if (RECOVER) {
      print('[install-codex-skills] recovery complete; no interrupted or incomplete transaction remains');
      exit(0);
    }

    const pluginVersion = readPluginVersion();
    let originalReceipt;
    let legacy;
    try {
      [originalReceipt, legacy] = readReceipt(UNINSTALL);
    } catch (error) {
      if (!isValueError(error)) throw error;
      failClosed(error);
    }
    if (UNINSTALL && !receiptHasTreeMarker(originalReceipt)) releaseUnmarkedReceiptForUninstall(originalReceipt, pluginVersion);
    const [receipt, releasedEntries] = releaseUnprovableEntries(originalReceipt);
    RUN_RECEIPT = receipt;
    let blockedProfileUpdate;
    try {
      blockedProfileUpdate = receiptProfileUpdateBlock(receipt);
      // A plan stops at a retired named profile; an unknown profile still
      // plans, reporting its drift reasons and next_action.
      if (PLAN) {
        const block = receiptProfileBlock(receipt);
        if (block && block.reasonCode === 'LEGACY_PROFILE_UPDATE_UNSUPPORTED') blockedProfileUpdate = block;
      }
    } catch (error) {
      if (!isValueError(error)) throw error;
      failClosed(error);
    }
    if (blockedProfileUpdate && PLAN) {
      printBlockedPlan({
        ...blockedProfileUpdate,
        receipt_selected_stable_ids: isDict(receipt) && Array.isArray(receipt.selectedStableIds) ? receipt.selectedStableIds : [],
      }, [receiptProfileBlocker(receipt, blockedProfileUpdate)]);
    }
    if (blockedProfileUpdate) {
      printReceiptProfileUpdateBlock(blockedProfileUpdate);
      exit(2);
    }
    // One inventory read for the whole run, handed to every consumer below.
    const inventory = createInventoryContext();
    let skillMetadata;
    let sources;
    let skillRetirements;
    try {
      skillMetadata = inventorySkillMetadata(inventory);
      resolveInstallerSelection(inventory, receipt, skillMetadata);
      if (sharedProjectionAvailable() && !UNINSTALL) applyDeclaredProjectionSelection();
      sources = currentSources(inventory);
      skillRetirements = inventoryRetirementMetadata(inventory, skillMetadata);
      validateSkillMetadata(sources, skillMetadata);
    } catch (error) {
      if (!isValueError(error)) throw error;
      failClosed(error);
    }
    const fingerprint = sourceFingerprint(inventory);

    if (ADOPT_PATHS.length) {
      const recordedMode = isDict(receipt) ? receipt.mode : null;
      if (!['symlink', 'copy'].includes(recordedMode)) {
        printErr('[install-codex-skills] ERROR: --adopt requires a schema-v3 receipt with a recorded projection mode');
        exit(2);
      }
      if (MODE_EXPLICIT && MODE !== recordedMode) {
        printErr(`[install-codex-skills] ERROR: --adopt mode mismatch: receipt uses ${recordedMode}, requested ${MODE}; omit --copy or use the recorded mode`);
        exit(2);
      }
      // A path-scoped adoption must not switch the projection mode of
      // unrelated managed entries.
      if (!MODE_EXPLICIT) MODE = recordedMode;
    }

    const classification = classifyReceipt(receipt, legacy, sources, skillMetadata, pluginVersion, fingerprint);
    if (releasedEntries.length) {
      classification.requires_migration = true;
      classification.released = releasedEntries;
      classification.reasons = [...(classification.reasons || []),
        `receipt entries without a provable tree-merkle-v1 value are released: ${releasedEntries.map((item) => item.path).join(', ')}`];
    }
    const run = {
      receipt,
      originalReceipt,
      legacy,
      classification,
      sources,
      inventory,
      skillMetadata,
      skillRetirements,
      pluginVersion,
      fingerprint,
      releasedEntries,
      legacyPending: Boolean(legacy || classification.requires_structural_migration || (isDict(receipt) && pyTruthy(receipt.legacy_pending))),
      entries: entryMap(receipt),
      orphaned: isDict(receipt) && isDict(receipt.orphaned_entries) ? { ...receipt.orphaned_entries } : {},
      counts: Object.fromEntries(['created', 'updated', 'adopted', 'migrated', 'preserved', 'skipped_collision', 'collided', 'pruned', 'retired', 'backed_up', 'orphaned'].map((key) => [key, 0])),
      collisions: [],
    };
    counts = run.counts;
    RUN_ENTRIES = run.entries;
    RUN_ORPHANED = run.orphaned;

    const plan = buildPlan(inventory, receipt, classification, sources, skillMetadata, pluginVersion, fingerprint, skillRetirements);
    if (!UNINSTALL) {
      runConsumerGitignoreLines = buildConsumerGitignoreLines(inventory, receipt, sources, skillMetadata, plan);
      plan.consumerGitignoreLines = runConsumerGitignoreLines;
    }
    if (PLAN) {
      if (isDict(receipt) && isStr(receipt.profileId) && receipt.profileId !== 'common' && !isRetiredOrphanOnlyReceipt(receipt)) {
        plan.next_action = 'run this installer with --uninstall, then perform a fresh install without --profile';
      }
      printPlan(plan);
    }
    for (const item of releasedEntries) print(`[install-codex-skills] released: ${item.path} (removed from the receipt; its files stay in place)`);
    let adoptPaths;
    try {
      adoptPaths = validateAdoptions(plan);
    } catch (error) {
      if (!isValueError(error)) throw error;
      printErr(`[install-codex-skills] ERROR: ${errorText(error)}`);
      exit(2);
    }
    run.plan = plan;
    run.adoptPaths = adoptPaths;
    reconcile(run);
  }


  function run() {
    let exitCode = 0;
    try {
      main();
    } catch (error) {
      if (isExit(error)) exitCode = error.code;
      else {
        if (io.rethrow && io.rethrow(error)) throw error;
        if (!journalCore.isSimulatedCrash(error) && TX && !TX.committed) rollbackPending();
        printErr(`[install-codex-skills] ERROR: unexpected failure: ${error && error.stack ? error.stack : error}`);
        reasonCodes.add('UNEXPECTED_FAILURE');
        exitCode = 1;
      }
    }
    try {
      releaseInstallLock();
    } catch (error) {
      printErr(`[install-codex-skills] ERROR: could not release the install lock: ${errorText(error)}`);
      reasonCodes.add('LOCK_RELEASE_FAILED');
      if (exitCode === 0) exitCode = 2;
    }

    if (PLAN && !resultPlan && exitCode !== 0) {
      printJsonReport({
        schema_version: SCHEMA_VERSION,
        state: 'blocked',
        ...planBoundary.blockedEnvelope([planBoundary.blocker({
          reasonCode: [...reasonCodes][0] || 'INSTALL_FAILED',
          message: 'The installer could not produce a plan.',
          remediation: planBoundary.manualRemediation('Resolve the reported installer failure and re-run the plan.'),
        })]),
      });
    }
    const boundary = outcomeBoundary || {};
    const blockers = boundary.blockers || [];
    if (boundary.reasonCode) reasonCodes.add(boundary.reasonCode);
    for (const blocker of blockers) reasonCodes.add(blocker.reasonCode);
    if (!reasonCodes.size && exitCode !== 0) {
      const partial = PLAN ? 'CHANGES_PENDING' : 'RECONCILIATION_INCOMPLETE';
      reasonCodes.add(exitCode === 1 ? partial : 'INSTALL_FAILED');
    }
    const verdict = PLAN
      ? boundary.verdict || (exitCode === 0 ? 'READY' : exitCode === 1 ? 'CHANGES_PENDING' : 'BLOCKED')
      : exitCode === 0 ? 'INSTALL_PASS' : exitCode === 1 ? 'PARTIAL' : 'BLOCKED';
    return {
      ok: exitCode === 0, exitCode, verdict, reasonCodes: [...reasonCodes],
      blockers, remediation: boundary.remediation || [], plan: resultPlan, counts,
      ...(runConsumerGitignoreLines ? { consumerGitignoreLines: runConsumerGitignoreLines } : {}),
      stdout: stdout.join(''), stderr: errors.join(''),
    };
  }

  const {
    removeRelativePath, backupDestination, rollbackPending, releaseUnmarkedReceiptForUninstall, reconcile,
  } = createInstallerReconciliation({
    session: {
      get BACKUP_RUN() { return BACKUP_RUN; },
      get MODE() { return MODE; },
      get RUN_ENTRIES() { return RUN_ENTRIES; },
      get RUN_ORPHANED() { return RUN_ORPHANED; },
      get SELECTION_EMITTED_IDS() { return SELECTION_EMITTED_IDS; },
      get TX() { return TX; },
      set TX(value) { TX = value; },
    },
    ADOPT_PATHS, CODEX_ROOT, DEST_REL, INSTALLER_ROOT, INSTALLER_SCRIPT, MANAGED_KINDS, MANIFEST, MIGRATE,
    NATIVE_STAGE, NATIVE_TOMBSTONES, PLUGIN_ROOT, PROJECT_ROOT, SOURCE_KINDS, SRC_REL, SURFACE_LABEL,
    UNINSTALL, UPDATE, backupRecords, beginTransaction, classifyLegacyNativeDeclaredSkills,
    compatibilityProvesSkill, consumerEvidenceEnvKey, copyFdEntry, copySourceIntoStage,
    declaredSkillPublicNames, effectiveMaterializationMode, ensureCodexRootSafe, ensureManifestSafe, env,
    evidencePaths, exactSourceMatch, exit, fdEntryExists, fingerprintFdEntry, fingerprintSource,
    fsyncFdEntry, isOrphanOnlyProjection, isOwned, makeEntry, markRollbackIncomplete,
    matchesEffectiveMaterialization, noteSharedProjectionSkip, openRelativeDirectory, print, printErr,
    printSummary, pyTruthy, receiptDestination, receiptDocument, receiptHasRetiredProfile,
    receiptOwnedNativeDeclaredDestsBlockSharedProjection, receiptPathMissing, receiptText, recordOwnership,
    recordPath, recordedCopyFingerprint, relocatableProjectOverlapsSource, removeFdEntry,
    reportStaleReceipt, retireCompatibilityDuplicates, retirementForEntry, safeDestination, safeDestinationFingerprint,
    selectedSharedProjectionIds, sharedProjectionAvailable, sharedProjectionHost, skipNativeSkillKind,
    targetFor, uniqueRetirementRows, validateSourceTree, verifyStagedMaterialization,
  });

  return run();
}

module.exports = { createInstaller, HOSTS, SCHEMA_VERSION, TREE_FINGERPRINT_ALGORITHM };
