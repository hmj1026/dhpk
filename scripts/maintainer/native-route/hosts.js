'use strict';

// One adapter per Host: client identity, login file, native install route and
// the checks on the names that a read-only session lists.

const os = require('node:os');
const path = require('node:path');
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
  return [installed, present('skills-listed', skills, bareListed), present('agents-listed', agents, bareListed), invented(listed)];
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
};

module.exports = { ADAPTERS, INSTALL_ROUTES };
