#!/usr/bin/env node
'use strict';

// Runs the update, removal and installer commands of the user guides with the
// real Host clients (#2614). Each journey prepares the state that a user has,
// such as an old version, in a disposable home, runs the commands as the guide
// prints them, and asks the client for the result. Only that result is judged, not
// the exit status of a command. It needs the network and no
// login. CI does not run it.

const fs = require('node:fs');
const path = require('node:path');
const { CODEX_PLUGIN_ADD, REPOSITORY } = require('../lib/native-hosts');
const { Stop, createWorkspace, runClient } = require('./native-route/session');

const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;
const DEFAULT_FROM = 'v0.107.0';
const TIMEOUT_MS = 180000;
const EXIT = { PASS: 0, FAIL: 1, UNAVAILABLE: 2 };
const EXIT_USAGE = 64;
const README = 'README.md';
const INSTALL_GUIDE = 'docs/platform-installation.md';
const BASIC_GUIDE = 'docs/basic-operations.md';

// The commands of each fence, without comments and with continued lines joined.
function commandBlocks(markdown) {
  return [...markdown.matchAll(/^```(?:bash|text)\n([\s\S]*?)^```/gm)].map(([, body]) => body
    .replace(/\\\n\s*/g, '')
    .split('\n')
    .map((line) => line.replace(/(^|\s+)#.*$/, '').trim())
    .filter(Boolean));
}

const linesWith = (pattern) => (markdown) => commandBlocks(markdown).flat().filter((line) => pattern.test(line));
// Every command of the first block that has a matching line, without previews.
const blockWith = (pattern) => (markdown) => (commandBlocks(markdown).find((lines) => lines.some((line) => pattern.test(line))) || [])
  .filter((line) => !line.includes('--dry-run'));

// The terminal route of the two Claude Code rows of the surface matrix.
function claudeUpdateCommands(markdown) {
  return markdown.split('\n').filter((line) => /^\| Claude Code (?:Full Plugin|stack modules)/.test(line))
    .flatMap((row) => [...row.matchAll(/`(claude plugin [^`]*update[^`]*)`/g)].map((match) => match[1]));
}

// The entries of `claude plugin list` that Claude Code loads, by plugin id.
function loadedPlugins(output) {
  return Object.fromEntries(output.split('❯ ').slice(1).filter((entry) => /Status: \S+ enabled/.test(entry))
    .map((entry) => [entry.split(/\s/)[0], /Version: (\S+)/.exec(entry)?.[1]]));
}

const loadsDhpk = (output) => Object.hasOwn(loadedPlugins(output), 'dhpk@dhpk');
const listsGrokDhpk = (output) => /: dhpk /.test(output);

function storedModules(settings) {
  try {
    return JSON.parse(settings).pluginConfigs['dhpk-stacks@dhpk'].options.modules ?? '';
  } catch {
    return '';
  }
}

async function claudeInstall(ctx, plugins) {
  await ctx.prepare(`claude plugin marketplace add ${REPOSITORY}`);
  if (plugins.includes('dhpk-stacks')) await ctx.prepare(resetTo(ctx, '"$HOME/.claude/plugins/marketplaces/dhpk"'));
  for (const plugin of plugins) await ctx.prepare(`claude plugin install ${plugin}@dhpk`);
}

// Moves a clone back to the old release, as it was before the update.
function resetTo(ctx, dir) {
  return `git -C ${dir} fetch -q --depth 1 origin tag ${ctx.from} && git -C ${dir} reset -q --hard ${ctx.from}`;
}

const JOURNEYS = {
  'agy-update': async (ctx) => {
    await ctx.prepare(`git clone -q ${REPOSITORY_URL} checkout && git -C checkout reset -q --hard ${ctx.from}`);
    ctx.cwd = path.join(ctx.cwd, 'checkout');
    await ctx.prepare('agy plugin install dist/plugin');
    await ctx.expect('agy plugin list', (output) => output.includes(ctx.old));
    await ctx.guide(README, linesWith(/agy plugin uninstall dhpk && agy plugin install/));
    await ctx.check('AGY loads a new version after the update', 'agy plugin list',
      (output) => /- dhpk \(enabled/.test(output) && !output.includes(ctx.old));
  },
  'codex-update': async (ctx) => {
    const list = 'codex plugin list --marketplace dhpk';
    await ctx.prepare(`codex plugin marketplace add ${REPOSITORY}`);
    await ctx.prepare(resetTo(ctx, '"$CODEX_HOME/.tmp/marketplaces/dhpk"'));
    await ctx.prepare(CODEX_PLUGIN_ADD);
    await ctx.expect(list, (output) => output.includes(ctx.old));
    await ctx.guide(README, (markdown) => linesWith(/&&/)(markdown).filter((line) => line.includes(CODEX_PLUGIN_ADD)));
    await ctx.check('Codex loads a new version after the update', list,
      (output) => /dhpk@dhpk\s+installed, enabled/.test(output) && !output.includes(ctx.old));
  },
  'claude-update': async (ctx) => {
    await claudeInstall(ctx, ['dhpk', 'dhpk-stacks']);
    const versions = (output) => ['dhpk@dhpk', 'dhpk-stacks@dhpk'].map((id) => loadedPlugins(output)[id]);
    await ctx.expect('claude plugin list', (output) => versions(output).every((version) => version === ctx.old));
    await ctx.guide(INSTALL_GUIDE, claudeUpdateCommands);
    await ctx.check('Claude Code updates dhpk and dhpk-stacks', 'claude plugin list',
      (output) => versions(output).every((version) => version && version !== ctx.old));
  },
  'grok-beside-claude': async (ctx) => {
    await ctx.prepare('grok --version');
    await claudeInstall(ctx, ['dhpk']);
    await ctx.expect('claude plugin list', loadsDhpk);
    await ctx.guide(README, linesWith(/^grok plugin (?:marketplace add|install)/));
    await ctx.check('Grok Build installs dhpk beside Claude Code', 'grok plugin list', listsGrokDhpk);
    // The removal needs an install also when the documented one failed.
    await ctx.prepare('grok plugin list | grep -q ": dhpk " || grok plugin install dhpk --trust');
    await ctx.guide(README, linesWith(/^grok plugin (?:uninstall|marketplace remove)/));
    await ctx.check('Grok Build removes dhpk and Claude Code still loads it', 'grok plugin list && claude plugin list',
      (output) => !listsGrokDhpk(output) && loadsDhpk(output));
  },
  'checkout-install': async (ctx) => {
    await ctx.prepare('claude --version');
    await ctx.prepare('git clone -q "$DHPK_JOURNEY_ROOT" checkout');
    ctx.cwd = path.join(ctx.cwd, 'checkout');
    await ctx.guide(README, blockWith(/install\.sh --non-interactive --yes/));
    await ctx.check('install.sh installs dhpk from a checkout', 'claude plugin list', loadsDhpk);
  },
  'stack-modules': async (ctx) => {
    await ctx.prepare(`claude plugin marketplace add ${REPOSITORY}`);
    await ctx.guide(BASIC_GUIDE, linesWith(/^claude plugin install .*--config/));
    await ctx.check('the documented modules setting is stored', 'cat "$HOME/.claude/settings.json"',
      (output) => storedModules(output).includes('php-8.x'));
  },
};

const USAGE = `usage: doc-journeys.js [--journey <${Object.keys(JOURNEYS).join('|')}>] [--guides <dir>] [--from <tag>]`;

class UsageError extends Error {}

function parseArgs(argv) {
  const root = path.resolve(__dirname, '..', '..');
  const options = { root, guides: root, from: DEFAULT_FROM, journeys: Object.keys(JOURNEYS) };
  for (let index = 0; index < argv.length; index += 2) {
    const [name, value] = argv.slice(index, index + 2);
    if (!value) throw new UsageError(`unknown or incomplete argument: ${name}`);
    if (name === '--guides') options.guides = path.resolve(value);
    else if (name === '--from' && /^v\d+\.\d+\.\d+$/.test(value)) options.from = value;
    else if (name === '--journey' && Object.hasOwn(JOURNEYS, value)) options.journeys = [value];
    else throw new UsageError(`unknown or invalid argument: ${name} ${value}`);
  }
  return options;
}

// Only these variables of the caller reach a client: no token and no real home.
function clientEnv(home, root) {
  const { PATH, LANG = 'C.UTF-8', TERM = 'dumb' } = process.env;
  return {
    PATH, LANG, TERM, HOME: home, CODEX_HOME: path.join(home, '.codex'), GROK_HOME: path.join(home, '.grok'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), XDG_CONFIG_HOME: path.join(home, '.config'), DHPK_JOURNEY_ROOT: root,
  };
}

function createContext(options, workspace, id) {
  const home = workspace.directory(id);
  workspace.directory(id, '.codex');
  const env = clientEnv(home, options.root);
  const results = [];
  let printed = [];
  const context = {
    from: options.from,
    old: options.from.slice(1),
    cwd: workspace.directory(id, 'project'),
    results,
    run: (command) => runClient(workspace, 'bash', ['-c', command], { env, cwd: context.cwd, timeoutMs: TIMEOUT_MS }),
    async prepare(command) {
      const done = await context.run(command);
      if (done.status !== 0) throw new Stop('UNAVAILABLE', `preparation failed: ${command}: ${done.output.trim().split('\n').at(-1)}`);
    },
    async expect(command, holds) {
      const done = await context.run(command);
      if (!holds(done.output)) throw new Stop('UNAVAILABLE', `the prepared state is missing: ${command}`);
    },
    // Runs each command also when an earlier one failed, as a user who pastes the block does.
    async guide(rel, select) {
      const file = path.join(options.guides, rel);
      printed = (fs.existsSync(file) ? select(fs.readFileSync(file, 'utf8')) : []).map((command) => ({ rel, command }));
      if (!printed.length) printed = [{ rel, command: null }];
      for (const item of printed) if (item.command) item.done = await context.run(item.command);
    },
    async check(name, command, holds) {
      const done = await context.run(command);
      const documented = printed.every((item) => item.command);
      results.push({ name, result: documented && holds(done.output) ? 'PASS' : 'FAIL', printed });
    },
  };
  return context;
}

async function runJourney(options, workspace, id) {
  const context = createContext(options, workspace, id);
  try {
    await JOURNEYS[id](context);
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    context.results.push({ name: id, result: 'UNAVAILABLE', reason: error.reason, printed: [] });
  }
  return context.results;
}

// A time-out of the network looks like a wrong command without the words of the client.
const lastLines = (output) => output.trim().split('\n').slice(-3).join('\n    ');

function report(results) {
  return results.map((item) => {
    const line = `${item.result}: ${item.name}${item.reason ? ` (${item.reason})` : ''}`;
    if (item.result !== 'FAIL') return line;
    return [line, ...item.printed.map(({ rel, command, done }) => (command
      ? `  ${rel}: ${command}\n    exit status ${done.status}: ${lastLines(done.output)}`
      : `  ${rel}: the guide gives no such command`))].join('\n');
  }).join('\n');
}

// A journey that did not run is no proof: it outranks PASS, and FAIL outranks it.
function exitCode(results) {
  if (results.some((item) => item.result === 'FAIL')) return EXIT.FAIL;
  return results.some((item) => item.result === 'UNAVAILABLE') ? EXIT.UNAVAILABLE : EXIT.PASS;
}

async function main(argv) {
  if (argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const workspace = createWorkspace();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      workspace.remove();
      process.exit(130);
    });
  }
  try {
    const results = (await Promise.all(options.journeys.map((id) => runJourney(options, workspace, id)))).flat();
    process.stdout.write(`${report(results)}\n`);
    return exitCode(results);
  } finally {
    workspace.remove();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
