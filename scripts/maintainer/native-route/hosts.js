'use strict';

// One adapter per Host: client identity, login file, native install route and
// the checks on the names that the client lists. An adapter without a login file
// asks a client command and starts no session.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseModelIds } = require('../../ci/discover-models');
const { NATIVE_HOSTS, PACKAGE, REPOSITORY, commandArgs } = require('../../lib/native-hosts');
const names = require('./names');
const { Stop } = require('./session');

const LOGIN_FAILURE = /not logged in|authentication required|unauthorized|please (log|sign) ?in/i;

// The arguments of each install step of a Host, with one placeholder filled.
function installSteps(id, placeholder) {
  return (value) => NATIVE_HOSTS[id].install.map((command) => commandArgs(command, { [placeholder]: value }));
}

// The native install route of each Host: the arguments of each client step. The
// reachability benchmark reads the same table.
const INSTALL_ROUTES = {
  codex: installSteps('codex', REPOSITORY),
  agy: installSteps('agy', PACKAGE),
  grok: installSteps('grok', REPOSITORY),
};

// The registry row gives the client and the version pattern of an adapter.
function adapter(id, rest) {
  const { client, version } = NATIVE_HOSTS[id];
  return { cli: client, version, ...rest };
}

function realHome(env) {
  return env.HOME || os.homedir();
}

function result(name, passed, missing = []) {
  return { name, result: passed ? 'PASS' : 'FAIL', ...(missing.length ? { missing } : {}) };
}

function present(name, expected, listed) {
  const missing = expected.filter((item) => !listed.includes(item));
  return result(name, expected.length > 0 && !missing.length, missing);
}

function invented(listed) {
  return result('invented-name', !listed.map(names.bare).includes(names.CANARY));
}

function homeEnv(env, home) {
  return { ...env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') };
}

// Returns the listed names, or null when the client ended with an error.
async function listSession(ctx, args, env, cwd = ctx.project) {
  const done = await ctx.client(args, { env, cwd });
  if (done.status === 0) return names.listedNames(done.output);
  if (LOGIN_FAILURE.test(done.output)) throw new Stop('UNAVAILABLE', 'NOT_LOGGED_IN');
  return null;
}

async function install(ctx, commands, env) {
  for (const args of commands) {
    const done = await ctx.client(args, { env, cwd: ctx.project });
    if (done.status !== 0) return result('install', false);
  }
  return result('install', true);
}

// The skills that a model may select; explicit-only ones are not listed.
function implicitSkillNames(plugin) {
  return names.packageSkills(plugin).filter((skill) => !skill.explicit).map((skill) => skill.name);
}

async function runCodex(ctx) {
  const codexHome = ctx.workspace.directory('codex-home');
  const env = { ...homeEnv(ctx.env, codexHome), CODEX_HOME: codexHome };
  const installed = await install(ctx, INSTALL_ROUTES.codex(ctx.root), env);
  if (installed.result !== 'PASS') return [installed];
  ctx.workspace.linkLogin(ctx.login, path.join(codexHome, 'auth.json'));
  const script = path.join(ctx.plugin, 'skills', 'dhpk-setup', 'scripts', 'codex-agents.js');
  const setup = await ctx.run(process.execPath, [script, 'install', '--yes'], { env, cwd: ctx.project });
  const listed = await listSession(ctx, ['exec', '--skip-git-repo-check', '-s', 'read-only', '-c', 'model_reasoning_effort=low', names.PROMPT], env);
  const checks = [installed, result('setup', setup.status === 0)];
  if (!listed) return [...checks, result('session', false)];
  const skills = names.packageSkills(ctx.plugin).map((skill) => `dhpk:${skill.name}`);
  return [...checks, present('skills-listed', skills, listed), present('roles-listed', names.codexRoles(ctx.plugin), listed), invented(listed)];
}

// Every catalog model of agy must be in the list of its logged-in client.
async function catalogModelsListed(ctx, env) {
  const done = await ctx.client(['models'], { env, cwd: ctx.project });
  if (done.status !== 0) return result('catalog-models', false);
  return present('catalog-models', names.catalogModels(ctx.root, 'agy'), parseModelIds(done.stdout));
}

async function runAgy(ctx) {
  const home = ctx.workspace.directory('home');
  const env = homeEnv(ctx.env, home);
  const installed = await install(ctx, INSTALL_ROUTES.agy(ctx.plugin), env);
  if (installed.result !== 'PASS') return [installed];
  ctx.workspace.linkLogin(ctx.login, path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  const listed = await listSession(ctx, ['--mode', 'plan', '--no-server', '--print', names.PROMPT], env);
  if (!listed) return [installed, result('session', false)];
  const skills = implicitSkillNames(ctx.plugin);
  const agents = names.markdownNames(path.join(ctx.plugin, 'agents'));
  const bareListed = listed.map(names.bare);
  const models = await catalogModelsListed(ctx, env);
  return [installed, present('skills-listed', skills, bareListed), present('agents-listed', agents, bareListed), invented(listed), models];
}

// A path from the client counts only when it is absolute and stays inside `dir`.
function inside(dir, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const relative = path.relative(dir, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function readJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The answer of `grok inspect --json`, or null when it is not the expected object.
function inspectAnswer(done) {
  const data = done.status === 0 ? readJson(done.stdout) : null;
  return ['plugins', 'skills', 'agents'].every((key) => Array.isArray(data?.[key])) ? data : null;
}

// The dhpk entry that Grok Build installed into the disposable home.
function installedPlugin(plugins, home) {
  const disposable = fs.realpathSync(home);
  return plugins.find((item) => item?.name === 'dhpk' && typeof item.path === 'string'
    && fs.existsSync(item.path) && inside(disposable, fs.realpathSync(item.path)));
}

function installedVersion(plugin) {
  const file = path.join(plugin.path, '.grok-plugin', 'plugin.json');
  return fs.existsSync(file) && fs.statSync(file).isFile() ? readJson(fs.readFileSync(file, 'utf8'))?.version : null;
}

// The names that Grok Build registered from the files of that plugin.
function registeredNames(items, plugin) {
  if (!plugin) return [];
  return items
    .filter((item) => item?.source?.plugin_name === 'dhpk' && inside(plugin.path, item.source.path))
    .map((item) => item.name);
}

// `inspect` lists the explicit-only skills too, so every skill is compared.
function grokChecks(ctx, answer, home) {
  const plugin = installedPlugin(answer.plugins, home);
  const skills = names.packageSkills(ctx.plugin).map((skill) => skill.name);
  const agents = names.markdownNames(path.join(ctx.plugin, 'agents')).map((name) => `dhpk:${name}`);
  return [
    result('plugin-enabled', plugin?.enabled === true && plugin.trusted === true),
    result('package-version', Boolean(plugin) && installedVersion(plugin) === names.packageVersion(ctx.plugin)),
    present('skills-listed', skills, registeredNames(answer.skills, plugin)),
    present('agents-listed', agents, registeredNames(answer.agents, plugin)),
  ];
}

// No session and no login: `inspect` says what Grok Build loaded.
async function runGrok(ctx) {
  const home = ctx.workspace.directory('home');
  const env = { ...homeEnv(ctx.env, home), GROK_HOME: path.join(home, '.grok') };
  const installed = await install(ctx, INSTALL_ROUTES.grok(ctx.root), env);
  if (installed.result !== 'PASS') return [installed];
  const answer = inspectAnswer(await ctx.client(['inspect', '--json'], { env, cwd: ctx.project }));
  if (!answer) return [installed, result('inspect', false)];
  return [installed, result('inspect', true), ...grokChecks(ctx, answer, home)];
}

const ADAPTERS = {
  codex: adapter('codex', {
    foreign: 'NOT_CODEX_CLI',
    login: (env) => path.join(env.CODEX_HOME || path.join(realHome(env), '.codex'), 'auth.json'),
    run: runCodex,
  }),
  agy: adapter('agy', {
    foreign: 'NOT_AGY_CLI',
    login: (env) => path.join(realHome(env), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    run: runAgy,
  }),
  grok: adapter('grok', {
    foreign: 'NOT_GROK_BUILD',
    run: runGrok,
  }),
};

module.exports = { ADAPTERS, INSTALL_ROUTES };
