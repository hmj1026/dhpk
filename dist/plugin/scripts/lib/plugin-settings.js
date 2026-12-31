'use strict';

// The plugin options a user set in the Claude settings files, and nothing else:
// environment variables and manifest defaults are not read here.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REMOVED_KEYS } = require('./dispatch-config');

const PLUGIN_ID = 'dhpk@dhpk';
// The options a dispatch takes from the settings. Removed keys are included so
// that the dispatch diagnoses them instead of dropping them.
const DISPATCH_SETTING_KEYS = Object.freeze([
  'worker_target',
  'reasoner_target',
  'planner_target',
  'reviewer_target',
  'codex_timeout_secs',
  'codex_worker_timeout_secs',
  'codex_reasoner_timeout_secs',
  'codex_reviewer_timeout_secs',
  'grok_timeout_secs',
  'grok_worker_timeout_secs',
  'grok_reasoner_timeout_secs',
  'grok_reviewer_timeout_secs',
  ...Object.keys(REMOVED_KEYS),
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function classifyPath(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { status: 'unreadable', reason: 'invalid-structure' };
    return { status: 'present' };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'absent' };
    if (error && (error.code === 'EACCES' || error.code === 'EPERM')) return { status: 'unreadable', reason: 'permission' };
    return { status: 'unreadable', reason: 'unreadable' };
  }
}

function parsePluginOptions(filePath) {
  const located = classifyPath(filePath);
  if (located.status !== 'present') return located;
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && (error.code === 'EACCES' || error.code === 'EPERM')) return { status: 'unreadable', reason: 'permission' };
    return { status: 'unreadable', reason: 'unreadable' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: 'unreadable', reason: 'invalid-json' };
  }
  if (!isRecord(parsed)) return { status: 'unreadable', reason: 'invalid-structure' };
  if (!Object.prototype.hasOwnProperty.call(parsed, 'pluginConfigs')) return { status: 'read', options: {} };
  const pluginConfigs = parsed.pluginConfigs;
  if (!isRecord(pluginConfigs)) return { status: 'unreadable', reason: 'invalid-structure' };
  if (!Object.prototype.hasOwnProperty.call(pluginConfigs, PLUGIN_ID)) return { status: 'read', options: {} };
  const plugin = pluginConfigs[PLUGIN_ID];
  if (!isRecord(plugin)) return { status: 'unreadable', reason: 'invalid-structure' };
  if (!Object.prototype.hasOwnProperty.call(plugin, 'options')) return { status: 'read', options: {} };
  if (!isRecord(plugin.options)) return { status: 'unreadable', reason: 'invalid-structure' };
  return { status: 'read', options: plugin.options };
}

const withPath = (result, filePath) => (result.status === 'unreadable' ? { ...result, path: filePath } : result);

function readPluginOptions(filePath) {
  return withPath(parsePluginOptions(filePath), filePath);
}

// settings.local.json, when it exists, is read instead of settings.json.
function readProjectLayer(projectRoot) {
  const localPath = path.join(projectRoot, '.claude', 'settings.local.json');
  const local = classifyPath(localPath);
  if (local.status === 'unreadable') return withPath(local, localPath);
  if (local.status === 'present') return readPluginOptions(localPath);
  return readPluginOptions(path.join(projectRoot, '.claude', 'settings.json'));
}

function resolveRoots(environment, options) {
  const source = isRecord(environment) ? environment : {};
  const settings = isRecord(options) ? options : {};
  return {
    projectRoot: settings.projectRoot || source.CLAUDE_PROJECT_DIR || process.cwd(),
    globalSettingsPath: settings.globalSettingsPath
      || source.DHPK_DISPATCH_GLOBAL_SETTINGS
      || path.join(source.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json'),
  };
}

// The main checkout that a linked worktree belongs to, read from its `.git` file.
function mainCheckout(gitFile) {
  try {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(gitFile, 'utf8'));
    if (!match) return null;
    const gitDir = path.resolve(path.dirname(gitFile), match[1]);
    const common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
    return path.basename(common) === '.git' ? path.dirname(common) : null;
  } catch {
    return null;
  }
}

// The project of a work directory when the session does not name one: the main
// checkout of its repository, or the directory itself outside a repository. No
// program is run.
function findProjectRoot(workdir) {
  let directory = path.resolve(workdir);
  for (;;) {
    const marker = path.join(directory, '.git');
    const stat = fs.statSync(marker, { throwIfNoEntry: false });
    if (stat) return (stat.isFile() && mainCheckout(marker)) || directory;
    const parent = path.dirname(directory);
    if (parent === directory) return path.resolve(workdir);
    directory = parent;
  }
}

// A named project must be there: otherwise both of its settings files would
// count as absent. A dispatch blocks; the config report does not call this.
function assertSessionProject(value) {
  if (!value) return;
  let usable = false;
  try {
    usable = path.isAbsolute(value) && fs.statSync(value).isDirectory();
  } catch {
    // Absent or not inspectable: not usable either.
  }
  if (!usable) {
    throw new Error('CLAUDE_PROJECT_DIR is not the absolute path of a directory that can be inspected; give the project root or leave the variable out');
  }
}

const dispatchOptions = (read) => Object.freeze(Object.fromEntries(DISPATCH_SETTING_KEYS
  .filter((key) => read.status === 'read' && Object.prototype.hasOwnProperty.call(read.options, key))
  .map((key) => [key, read.options[key]])));

// The global and then the project config layer of a dispatch. `unreadable` names
// the first settings file that exists and cannot be used.
/**
 * @param {{ environment?: NodeJS.ProcessEnv, workdir?: string }} [options]
 * @returns {{ unreadable?: { reason?: string, path?: string }, scopes?: readonly string[], layers?: readonly object[] }}
 */
function readDispatchSettings({ environment = process.env, workdir } = {}) {
  assertSessionProject(environment.CLAUDE_PROJECT_DIR);
  const roots = resolveRoots(environment, { projectRoot: environment.CLAUDE_PROJECT_DIR || findProjectRoot(workdir) });
  const reads = [readPluginOptions(roots.globalSettingsPath), readProjectLayer(roots.projectRoot)];
  const unreadable = reads.find((read) => read.status === 'unreadable');
  if (unreadable) return Object.freeze({ unreadable });
  return Object.freeze({ scopes: Object.freeze(['global', 'project']), layers: Object.freeze(reads.map(dispatchOptions)) });
}

module.exports = Object.freeze({
  findProjectRoot, readDispatchSettings, readPluginOptions, readProjectLayer, resolveRoots,
});
