'use strict';

// One adapter per Host: client identity, login file, native install route and
// the checks on the names that a read-only session lists.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const names = require('./names');
const { Stop } = require('./session');

const LOGIN_FAILURE = /not logged in|authentication required|unauthorized|please (log|sign) ?in/i;

// The native install route of each Host: the arguments of each client step, and
// for Cursor the package directory below the home. The reachability benchmark
// reads the same table.
const INSTALL_ROUTES = {
  codex: (marketplace) => [['plugin', 'marketplace', 'add', marketplace], ['plugin', 'add', 'dhpk@dhpk']],
  cursor: path.join('.cursor', 'plugins', 'local', 'dhpk'),
  agy: (plugin) => [['plugin', 'install', plugin]],
};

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

function cursorHome(ctx, label, { withPackage }) {
  const home = ctx.workspace.directory(label);
  ctx.workspace.linkLogin(ctx.login, path.join(home, '.config', 'cursor', 'auth.json'));
  if (withPackage) fs.cpSync(ctx.plugin, path.join(home, INSTALL_ROUTES.cursor), { recursive: true });
  return homeEnv(ctx.env, home);
}

// A project that declares the package agent names a second time.
async function duplicateProject(ctx, agents) {
  const project = await ctx.newProject('duplicates');
  const dir = path.join(project, '.claude', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of agents) {
    fs.writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\ndescription: probe copy of ${name}\n---\nProbe copy.\n`);
  }
  return project;
}

async function cursorSessions(ctx, agents) {
  const project = await duplicateProject(ctx, agents);
  const args = ['-p', '--mode', 'ask', '--trust', names.PROMPT];
  const settled = await Promise.allSettled([
    listSession(ctx, args, cursorHome(ctx, 'baseline', { withPackage: false })),
    listSession(ctx, args, cursorHome(ctx, 'package', { withPackage: true })),
    listSession(ctx, args, cursorHome(ctx, 'project', { withPackage: true }), project),
  ]);
  const failed = settled.find((item) => item.status === 'rejected');
  if (failed) throw failed.reason;
  return settled.map((item) => (item.status === 'fulfilled' ? item.value : null));
}

// runs: the names of the baseline, the package and the duplicate-project session.
function cursorChecks(expected, agents, runs) {
  const [base, pkg, dup] = runs.map((list) => list.map(names.bare));
  const listed = present('names-listed', expected, pkg);
  const gained = expected.filter((name) => pkg.includes(name) && !base.includes(name));
  if (listed.result === 'PASS' && !gained.length) throw new Stop('NOT_RUN', 'BASELINE_COVERS_PACKAGE');
  const wrong = agents.filter((name) => dup.filter((item) => item === name).length !== 1);
  return [
    listed,
    { ...result('added-by-package', gained.length > 0), added: gained.length },
    result('listed-once', !wrong.length, wrong),
    invented([...base, ...pkg, ...dup]),
  ];
}

async function runCursor(ctx) {
  const agents = names.markdownNames(path.join(ctx.plugin, 'com.cursor', 'agents'));
  const skills = implicitSkillNames(ctx.plugin);
  const runs = await cursorSessions(ctx, agents);
  const installed = result('install', true);
  if (runs.some((list) => !list)) return [installed, result('session', false)];
  return [installed, ...cursorChecks([...skills, ...agents], agents, runs)];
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
  codex: {
    cli: 'codex',
    version: /^codex-cli (\d+\.\d+\.\d+\S*)/m,
    foreign: 'NOT_CODEX_CLI',
    login: (env) => path.join(env.CODEX_HOME || path.join(realHome(env), '.codex'), 'auth.json'),
    run: runCodex,
  },
  cursor: {
    cli: 'cursor-agent',
    version: /^(\d{4}\.\d{2}\.\d{2}(?:-[0-9a-f]+)?)\s*$/m,
    foreign: 'NOT_CURSOR_CLI',
    login: (env) => path.join(env.XDG_CONFIG_HOME || path.join(realHome(env), '.config'), 'cursor', 'auth.json'),
    run: runCursor,
  },
  agy: {
    cli: 'agy',
    version: /^(?:agy )?v?(\d+\.\d+\.\d+)\s*$/m,
    foreign: 'NOT_AGY_CLI',
    login: (env) => path.join(realHome(env), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    run: runAgy,
  },
};

module.exports = { ADAPTERS, INSTALL_ROUTES };
