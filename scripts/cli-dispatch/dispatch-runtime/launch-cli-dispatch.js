#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { outermostRepository } = require('../../lib/host-executable');
const { buildContext } = require('./build-cli-dispatch-context');
const { createSessionDiagnostics } = require('./cli-role-resolver');
const { writePhysicalImmutable } = require('./physical-file');
const { readDispatchSettings } = require('../../lib/plugin-settings');
const { CLIS } = require('../../lib/cli-registry');
const { detectHost } = require('../../lib/host-detection');

/** @type {NodeJS.Signals[]} */
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT'];

const SESSION_DIAGNOSTICS = createSessionDiagnostics((message) => {
  process.stderr.write(`launch-cli-dispatch: WARNING: ${message}\n`);
});

const VALUE_OPTIONS = Object.freeze(new Set([
  'dispatching-agent', 'execution-provider', 'requested-role', 'mode',
  'task-id', 'attempt-id', 'workdir', 'prompt', 'scope', 'config-layer',
]));
const REQUIRED_OPTIONS = Object.freeze([
  'dispatching-agent', 'execution-provider', 'requested-role', 'mode',
  'task-id', 'attempt-id', 'workdir', 'prompt', 'scope',
]);
const SCOPE_KEYS = Object.freeze([
  'artifact_root', 'receipt_path', 'context_path', 'assigned_files', 'report_only', 'runtime_path',
]);
const ADAPTERS = Object.freeze({
  codex: Object.freeze({
    path: path.join(__dirname, '..', 'adapters', 'run-codex.sh'),
    args(context) {
      const required = [context.mode, context.workdir, context.prompt_file];
      if (context.requested_effort !== null) return [...required, context.requested_model || '', context.requested_effort];
      if (context.requested_model !== null) return [...required, context.requested_model];
      return required;
    },
  }),
  agy: Object.freeze({
    path: path.join(__dirname, '..', 'adapters', 'run-agy.sh'),
    args(context) { return [context.workdir, context.prompt_file, context.requested_model]; },
  }),
  grok: Object.freeze({
    path: path.join(__dirname, '..', 'adapters', 'run-grok.sh'),
    args(context) {
      const effort = context.requested_effort === null ? [] : [context.requested_effort];
      return [context.mode, context.workdir, context.prompt_file, context.requested_model, ...effort];
    },
  }),
});

class CliError extends Error {
  constructor(message, exitCode = 65) {
    super(message);
    this.exitCode = exitCode;
  }
}

function usage() {
  return [
    'Usage: launch-cli-dispatch.js',
    '  --dispatching-agent <id> --execution-provider <codex|agy|grok>',
    '  --requested-role <role> --mode <read-only|workspace-write>',
    '  --task-id <id> --attempt-id <id> --workdir <absolute-path>',
    '  --prompt <absolute-path> --scope <absolute-json-path>',
    '  [--config-layer <absolute-json-path>]...',
  ].join('\n');
}

function parseArgs(argv) {
  let parsed = Object.freeze({ 'config-layer': Object.freeze([]) });
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help') return { help: true };
    if (!token.startsWith('--') || !VALUE_OPTIONS.has(token.slice(2))) throw new CliError(`unknown option: ${token}`, 2);
    const name = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new CliError(`missing value for --${name}`, 2);
    index += 1;
    if (name === 'config-layer') {
      parsed = Object.freeze({ ...parsed, [name]: Object.freeze([...parsed[name], value]) });
    } else {
      if (parsed[name] !== undefined) throw new CliError(`duplicate option: --${name}`, 2);
      parsed = Object.freeze({ ...parsed, [name]: value });
    }
  }
  const missing = REQUIRED_OPTIONS.filter((name) => parsed[name] === undefined);
  if (missing.length > 0) throw new CliError(`missing required options: ${missing.map((name) => `--${name}`).join(', ')}`, 2);
  return parsed;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isContained(parent, child, { direct = false } = {}) {
  const parentPath = path.resolve(parent);
  const childPath = path.resolve(child);
  if (direct) return path.dirname(childPath) === parentPath;
  const relative = path.relative(parentPath, childPath);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function requireAbsolutePath(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !path.isAbsolute(value)) {
    throw new CliError(`${label} must be an explicit absolute path`, 2);
  }
}

function validateOptionPaths(options) {
  requireAbsolutePath(options.workdir, 'workdir');
  requireAbsolutePath(options.prompt, 'prompt');
  requireAbsolutePath(options.scope, 'scope');
  for (const filePath of options['config-layer']) requireAbsolutePath(filePath, 'config layer');
  if (!isContained(options.workdir, options.prompt)) throw new CliError('prompt must be lexically contained by workdir');
}

// The path itself when it cannot be resolved: then nothing is below it.
function physicalPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch (_) {
    return path.resolve(filePath);
  }
}

function validateScopePaths(workdir, scope) {
  for (const key of ['artifact_root', 'receipt_path', 'context_path']) requireAbsolutePath(scope[key], key);
  if (typeof scope.runtime_path !== 'string' || scope.runtime_path.length === 0 || scope.runtime_path.includes('\0')) {
    throw new CliError('runtime_path must be an explicit restricted PATH');
  }
  const runtimeEntries = scope.runtime_path.split(path.delimiter);
  if (runtimeEntries.some((entry) => entry.length === 0 || !path.isAbsolute(entry))) {
    throw new CliError('runtime_path must contain only absolute directory entries');
  }
  // A link above the workdir must not hide the repository around it, so the
  // workdir and each entry are compared as written and by their physical path.
  const spellings = (directory) => [path.resolve(directory), physicalPath(directory)];
  const projects = spellings(workdir).flatMap((directory) => {
    const repository = outermostRepository(directory, process.env.HOME || os.homedir());
    return repository === null ? [directory] : [directory, repository];
  });
  if (runtimeEntries.some((entry) => spellings(entry).some(
    (spelling) => projects.some((project) => spelling === project || isContained(project, spelling))))) {
    throw new CliError('runtime_path must not name a directory inside workdir or the project');
  }
  if (!isContained(workdir, scope.artifact_root)) throw new CliError('artifact_root must be lexically contained by workdir');
  if (!isContained(scope.artifact_root, scope.receipt_path, { direct: true })) {
    throw new CliError('receipt_path must be directly contained by artifact_root');
  }
  if (!isContained(scope.artifact_root, scope.context_path, { direct: true })) {
    throw new CliError('context_path must be directly contained by artifact_root');
  }
  // The receipt gate reads the context of a run only under this name.
  if (path.basename(scope.context_path) !== 'context.json') throw new CliError('context_path must be named context.json');
}

function lstat(filePath, label) {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    throw new CliError(`${label} is unavailable: ${error.message}`);
  }
}

function requireDirectory(filePath, label) {
  const stat = lstat(filePath, label);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CliError(`${label} must be a regular non-symlink directory`);
  return stat;
}

function requireFile(filePath, label) {
  const stat = lstat(filePath, label);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new CliError(`${label} must be a regular non-symlink file`);
  return stat;
}

function requireFileParent(filePath, label) {
  return requireDirectory(path.dirname(filePath), `${label} parent`);
}

function requireContainedPhysicalPath(workdir, workdirRealPath, filePath, label, expectedType) {
  const relative = path.relative(path.resolve(workdir), path.resolve(filePath));
  const parts = relative.split(path.sep).filter((part) => part.length > 0);
  let cursor = path.resolve(workdir);
  for (let index = 0; index < parts.length; index += 1) {
    cursor = path.join(cursor, parts[index]);
    const stat = lstat(cursor, label);
    if (stat.isSymbolicLink()) throw new CliError(`${label} must not traverse a symlink`);
    const isLast = index === parts.length - 1;
    if (!isLast && !stat.isDirectory()) throw new CliError(`${label} parent must be a regular non-symlink directory`);
    if (isLast && expectedType === 'directory' && !stat.isDirectory()) {
      throw new CliError(`${label} must be a regular non-symlink directory`);
    }
    if (isLast && expectedType === 'file' && !stat.isFile()) {
      throw new CliError(`${label} must be a regular non-symlink file`);
    }
  }
  let realPath;
  try {
    realPath = fs.realpathSync(filePath);
  } catch (error) {
    throw new CliError(`${label} is unavailable: ${error.message}`);
  }
  if (!isContained(workdirRealPath, realPath)) throw new CliError(`${label} must be contained by the physical workdir`);
  return { path: path.resolve(filePath), realPath, stat: lstat(filePath, label) };
}

function validatePhysicalPaths(options, scope) {
  requireFileParent(options.prompt, 'prompt');
  const workdir = requireDirectory(options.workdir, 'workdir');
  let workdirRealPath;
  try {
    workdirRealPath = fs.realpathSync(options.workdir);
  } catch (error) {
    throw new CliError(`workdir is unavailable: ${error.message}`);
  }
  const prompt = requireContainedPhysicalPath(options.workdir, workdirRealPath, options.prompt, 'prompt', 'file');
  const artifactRoot = requireContainedPhysicalPath(options.workdir, workdirRealPath, scope.artifact_root, 'artifact_root', 'directory');
  const contextParent = requireContainedPhysicalPath(options.workdir, workdirRealPath, path.dirname(scope.context_path), 'context parent', 'directory');
  try {
    const context = fs.lstatSync(scope.context_path);
    if (context.isSymbolicLink()) throw new CliError('context_path must not be a symlink');
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error.code !== 'ENOENT') throw new CliError(`context_path is unavailable: ${error.message}`);
  }
  return Object.freeze({ workdir: Object.freeze({ path: path.resolve(options.workdir), realPath: workdirRealPath, stat: workdir }), prompt, artifactRoot, contextParent });
}

function readJsonObject(filePath, label) {
  if (!path.isAbsolute(filePath)) throw new CliError(`${label} path must be absolute`, 2);
  let before;
  let descriptor;
  try {
    before = fs.lstatSync(filePath);
  } catch (error) {
    throw new CliError(`${label} is unavailable: ${error.message}`);
  }
  if (!before.isFile() || before.isSymbolicLink()) throw new CliError(`${label} must be a regular non-symlink file`);
  let value;
  try {
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const pinned = fs.fstatSync(descriptor);
    if (!pinned.isFile() || pinned.dev !== before.dev || pinned.ino !== before.ino) {
      throw new CliError(`${label} changed while opening`);
    }
    value = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`${label} must contain valid JSON: ${error.message}`);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
  if (!isPlainRecord(value)) throw new CliError(`${label} must contain a JSON object`);
  return value;
}

function validateScope(scope) {
  if (!isPlainRecord(scope)) throw new CliError('scope must be a JSON object');
  const keys = Object.keys(scope).sort();
  const expected = [...SCOPE_KEYS].sort();
  if (JSON.stringify(keys) !== JSON.stringify(expected)) {
    throw new CliError(`scope must contain exactly: ${SCOPE_KEYS.join(', ')}`);
  }
  return scope;
}

function loadConfigLayers(filePaths) {
  return Object.freeze(filePaths.map((filePath) => {
    const layer = readJsonObject(filePath, 'config layer');
    for (const key of Object.keys(layer)) {
      if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new CliError(`config layer contains invalid key: ${key}`);
    }
    return Object.freeze(layer);
  }));
}

function promptEvidence(promptPath) {
  if (!path.isAbsolute(promptPath)) throw new CliError('prompt path must be absolute', 2);
  let before;
  let descriptor;
  try {
    before = fs.lstatSync(promptPath);
    if (!before.isFile() || before.isSymbolicLink()) throw new CliError('prompt must be a regular non-symlink file');
    descriptor = fs.openSync(promptPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const pinned = fs.fstatSync(descriptor);
    if (pinned.dev !== before.dev || pinned.ino !== before.ino) throw new CliError('prompt changed while opening');
    const payload = fs.readFileSync(descriptor);
    return { path: promptPath, dev: pinned.dev, ino: pinned.ino, sha256: crypto.createHash('sha256').update(payload).digest('hex') };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`prompt is unavailable: ${error.message}`);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function trustedWriter(filePath, payload, options, expectedParent) {
  if (!options || options.mode !== 0o600 || options.atomic !== true || options.noFollow !== true) {
    throw new Error('writer contract must require mode 0600, atomic create, and no-follow');
  }
  const parent = path.dirname(filePath);
  if (!expectedParent || path.resolve(parent) !== expectedParent.path) throw new Error('context parent does not match validated scope');
  const parentStat = fs.lstatSync(parent);
  const parentRealPath = fs.realpathSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()
      || parentStat.dev !== expectedParent.stat.dev || parentStat.ino !== expectedParent.stat.ino
      || parentRealPath !== expectedParent.realPath) {
    throw new Error('context parent changed after validation');
  }
  const directoryFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | (fs.constants.O_NOFOLLOW || 0);
  const parentDescriptor = fs.openSync(parent, directoryFlags);
  const pinnedParent = fs.fstatSync(parentDescriptor);
  if (!pinnedParent.isDirectory() || pinnedParent.dev !== expectedParent.stat.dev || pinnedParent.ino !== expectedParent.stat.ino) {
    fs.closeSync(parentDescriptor);
    throw new Error('context parent changed while opening');
  }
  try {
    // The writer receives the already-validated directory descriptor and
    // performs every create/link/unlink operation relative to that descriptor.
    // Darwin therefore does not depend on a traversable /proc/self/fd or
    // /dev/fd path.
    writePhysicalImmutable(parentDescriptor, path.basename(filePath), payload);
  } finally {
    fs.closeSync(parentDescriptor);
  }
}

function launch(options) {
  validateOptionPaths(options);
  requireFileParent(options.scope, 'scope');
  requireFile(options.scope, 'scope');
  const scope = validateScope(readJsonObject(options.scope, 'scope'));
  // The user's settings come first, so every layer file wins over them.
  const settings = readDispatchSettings({ workdir: options.workdir });
  if (settings.unreadable) {
    throw new CliError(`settings file cannot be used (${settings.unreadable.reason}): ${settings.unreadable.path}`);
  }
  const config = [...settings.layers, ...loadConfigLayers(options['config-layer'])];
  return launchWithInputs(options, scope, config, undefined, settings.scopes);
}

// The caller supplies resolved records; the same physical-path and immutable
// context checks apply to CLI and parent-session dispatch alike.
function launchWithInputs(options, suppliedScope, config, expectedPromptEvidence, configScopes) {
  requireAbsolutePath(options.workdir, 'workdir');
  requireAbsolutePath(options.prompt, 'prompt');
  if (!isContained(options.workdir, options.prompt)) throw new CliError('prompt must be lexically contained by workdir');
  const scope = validateScope(suppliedScope);
  if (![config].flat().every(isPlainRecord)) throw new CliError('config must be a JSON object or a list of them');
  validateScopePaths(options.workdir, scope);
  const physicalPaths = validatePhysicalPaths(options, scope);
  const evidence = promptEvidence(options.prompt);
  if (expectedPromptEvidence !== undefined
      && (!isPlainRecord(expectedPromptEvidence)
        || ['path', 'dev', 'ino', 'sha256'].some((key) => expectedPromptEvidence[key] !== evidence[key]))) {
    throw new CliError('prompt changed after dispatch preparation');
  }
  // Grok Build as the Host uses its own subagents; a run of itself would nest without a limit.
  if (options['execution-provider'] === 'grok' && detectHost(process.env).host === CLIS.grok.target_agent) {
    throw new CliError('Grok Build is the Host of this session; use its native subagent instead of the CLI grok');
  }
  const result = buildContext({
    dispatching_agent: options['dispatching-agent'],
    execution_provider: options['execution-provider'],
    requested_role: options['requested-role'],
    mode: options.mode,
    task_id: options['task-id'],
    attempt_id: options['attempt-id'],
    workdir: options.workdir,
    prompt_file: options.prompt,
    prompt_evidence: evidence,
    config,
    config_scopes: configScopes,
    ...scope,
  }, {
    diagnostics: SESSION_DIAGNOSTICS,
    writeFile: (filePath, payload, writerOptions) => trustedWriter(filePath, payload, writerOptions, physicalPaths.contextParent),
  });
  if (result.status !== 'READY') throw new CliError(result.reason);
  const adapter = ADAPTERS[result.context.execution_provider];
  if (!adapter) throw new CliError('execution provider has no adapter');
  const adapterStat = fs.lstatSync(adapter.path);
  if (!adapterStat.isFile() || adapterStat.isSymbolicLink() || (adapterStat.mode & 0o111) === 0) {
    throw new CliError('provider adapter must be an executable regular non-symlink file');
  }
  const { execution_provider: executionProvider } = result.context;
  if (CLIS[executionProvider].model_required && !result.context.requested_model) {
    throw new CliError(`${executionProvider.toUpperCase()} model must resolve explicitly before adapter execution`);
  }
  return runAdapter(adapter.path, adapter.args(result.context), {
    cwd: result.context.workdir,
    env: { ...process.env, PATH: result.context.runtime_path, DHPK_CLI_TRANSPORT_CONTEXT: result.contextPath },
    stdio: 'inherit',
  });
}

// A signal that ends only this process would leave the runner and its CLI at
// work, so each one goes on to the adapter, and the exit waits for its end.
function runAdapter(file, args, spawnOptions) {
  return new Promise((resolve, reject) => {
    let child;
    /** @param {NodeJS.Signals} signal */
    const forward = (signal) => { child.kill(signal); };
    const settle = (finish, value) => {
      for (const signal of FORWARDED_SIGNALS) process.removeListener(signal, forward);
      finish(value);
    };
    // Before the start: a signal in between would end this process only.
    for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
    child = spawn(file, args, spawnOptions);
    child.once('error', (error) => settle(reject, new CliError(`provider adapter failed to start: ${error.message}`)));
    child.once('close', (code, signal) => settle(resolve, signal ? 128 + os.constants.signals[signal] : code));
  });
}

async function main(argv = process.argv.slice(2)) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      process.stdout.write(`${usage()}\n`);
      return 0;
    }
    return await launch(options);
  } catch (error) {
    const exitCode = error instanceof CliError ? error.exitCode : 65;
    process.stderr.write(`launch-cli-dispatch: BLOCKED: ${error.message}\n`);
    if (exitCode === 2) process.stderr.write(`${usage()}\n`);
    return exitCode;
  }
}

if (require.main === module) main().then((exitCode) => { process.exitCode = exitCode; });

module.exports = Object.freeze({ main, launchWithInputs, parseArgs, readJsonObject, promptEvidence });
