#!/usr/bin/env node
'use strict';

// Installs, reports and removes the dhpk Codex subagents. Uses Node built-ins
// and files of this skill directory only.

const os = require('node:os');
const path = require('node:path');
const { applyInstall, applyUninstall, buildPlan, installedState } = require('./lib/actions');
const { lstatIfPresent, refuseLink } = require('./lib/files');
const { desiredFiles, loadPayload } = require('./lib/payload');
const { readReceipt } = require('./lib/receipt');
const { Refusal } = require('./lib/refusal');

const EXIT_REFUSED = 2;
const EXIT_USAGE = 64;
const ACTIONS = ['plan', 'install', 'status', 'uninstall'];
const SCOPES = ['user', 'project'];
const USAGE = [
  'usage: codex-agents.js [plan|install|status|uninstall] [--yes]',
  '       [--scope user|project] [--project-root <dir>] [--json]',
  'plan is the default. install and uninstall write only with --yes.',
].join('\n');
const NOT_WRITABLE = ['EACCES', 'EPERM', 'EROFS'];
const LISTS = ['create', 'update', 'remove', 'kept'];

class UsageError extends Error {}

function optionValue(argv, index) {
  const value = argv[index + 1];
  if (value === undefined || value === '' || value.startsWith('--')) throw new UsageError(`${argv[index]} needs a value`);
  return value;
}

function parseArgs(argv) {
  const options = { action: null, yes: false, json: false, help: false, scope: 'user', projectRoot: null };
  // Skill usage declares `--option=<value>`, so both spellings are accepted.
  const words = argv.flatMap((arg) => /^(--(?:scope|project-root))=(.*)$/s.exec(arg)?.slice(1) ?? [arg]);
  for (let index = 0; index < words.length; index += 1) {
    const arg = words[index];
    if (arg === '--yes') options.yes = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help') options.help = true;
    else if (arg === '--scope') options.scope = optionValue(words, index++);
    else if (arg === '--project-root') options.projectRoot = optionValue(words, index++);
    else if (ACTIONS.includes(arg) && !options.action) options.action = arg;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  options.action = options.action || 'plan';
  checkCombination(options);
  return options;
}

function checkCombination({ action, yes, scope, projectRoot }) {
  if (!SCOPES.includes(scope)) throw new UsageError(`unknown scope: ${scope}`);
  if (scope === 'project' && !projectRoot) throw new UsageError('--scope project needs --project-root <dir>');
  if (scope === 'user' && projectRoot) throw new UsageError('--project-root needs --scope project');
  if (yes && !['install', 'uninstall'].includes(action)) throw new UsageError(`${action} does not take --yes`);
}

function shellWord(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function userCodexDir(env) {
  return path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function projectCodexDir(projectRoot) {
  const root = path.resolve(projectRoot);
  const stat = lstatIfPresent(root);
  if (!stat || !(stat.isDirectory() || stat.isSymbolicLink())) {
    throw new Refusal('PROJECT_ROOT_MISSING', `The project root is not a directory: ${root}.`,
      'Give an existing project directory with --project-root.');
  }
  const codexDir = path.join(root, '.codex');
  const codex = lstatIfPresent(codexDir);
  if (codex && codex.isSymbolicLink()) refuseLink(codexDir);
  if (lstatIfPresent(path.join(codexDir, '.dhpk-installed.json'))) {
    throw new Refusal('CODEX_SYNC_ACTIVE', `codex-sync manages this project: ${root}.`,
      `Run: dhpk-install codex-sync uninstall --project-root ${shellWord(root)}`);
  }
  return codexDir;
}

function collision(kept, codexDir) {
  return {
    reason: 'UNOWNED_COLLISION',
    message: 'Some files are unowned or edited. They were kept.',
    next: `Move these away from ${codexDir}, then run the command again: ${kept.map((item) => item.path).join(', ')}`,
  };
}

function execute(options, report) {
  const { action, scope, yes } = options;
  const codexDir = scope === 'user' ? userCodexDir(process.env) : projectCodexDir(options.projectRoot);
  report.codexDir = codexDir;
  const payload = action === 'uninstall' ? null : loadPayload();
  const receipt = readReceipt(codexDir);
  if (!receipt && (action === 'status' || action === 'uninstall')) return { state: 'ABSENT' };
  const desired = payload ? desiredFiles(payload, { scope, codexDir }) : new Map();
  const plan = buildPlan(codexDir, desired, receipt);
  const { gone, ...listed } = plan;
  if (action === 'status') {
    return { ...listed, version: receipt.version, payloadVersion: payload.version, state: installedState(receipt, payload.version, plan) };
  }
  const result = { ...listed, ...(payload ? { version: payload.version } : {}), applied: yes };
  if (!yes) return result;
  if (action === 'uninstall') applyUninstall({ codexDir, receipt, plan });
  else applyInstall({ codexDir, scope, version: payload.version, desired, receipt, plan });
  return plan.kept.length ? { ...result, ...collision(plan.kept, codexDir) } : result;
}

// A failed file operation becomes a refusal; the receipt already lists what was written.
function writeRefusal(error, options) {
  if (!error || !error.code || !error.syscall && error.code !== 'EIO') return null;
  if (!NOT_WRITABLE.includes(error.code)) {
    return new Refusal('WRITE_FAILED', `A file operation failed: ${error.message}.`,
      'Fix the cause, then run the same command again. It completes the files that are left.');
  }
  const next = options.scope === 'user'
    ? `Make the directory writable, or install into one project: node ${shellWord(__filename)} install --yes --scope project --project-root <dir>`
    : 'Make the directory writable, then run the same command again.';
  return new Refusal('TARGET_NOT_WRITABLE', `The target cannot be written: ${error.message}.`, next);
}

function textReport(report) {
  const lines = [`dhpk Codex subagents: ${report.action} (${report.scope} scope)`];
  if (report.codexDir) lines.push(`Codex directory: ${report.codexDir}`);
  if (report.state) lines.push(`State: ${report.state}`);
  if (report.version) lines.push(`Version: ${report.version}`);
  for (const list of LISTS) {
    for (const item of report[list] || []) lines.push(typeof item === 'string' ? `  ${list}: ${item}` : `  ${list} (${item.why}): ${item.path}`);
  }
  if (report.unchanged) lines.push(`  unchanged: ${report.unchanged.length} file(s)`);
  if (report.applied === false) lines.push('Nothing was written. Run install or uninstall with --yes to apply.');
  if (report.reason) lines.push(`${report.reason}: ${report.message}`, `Next: ${report.next}`);
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const report = { action: options.action, scope: options.scope };
  try {
    Object.assign(report, execute(options, report));
  } catch (error) {
    const refusal = error instanceof Refusal ? error : writeRefusal(error, options);
    if (!refusal) throw error;
    Object.assign(report, { reason: refusal.reason, message: refusal.message, next: refusal.next });
  }
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : textReport(report));
  return report.reason ? EXIT_REFUSED : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
