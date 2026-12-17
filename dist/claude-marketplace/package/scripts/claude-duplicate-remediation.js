#!/usr/bin/env node
'use strict';

// Package-local remediation for Claude DUPLICATE_DISCOVERY.  It deliberately
// has no source-checkout dependency: the installed package supplies the
// catalog and publisher, while the consumer project supplies the receipt.
const path = require('node:path');
const { resolveClaudePluginProvision } = require('./lib/host-observation');
const { classifyClaudeSkillsLink } = require('./lib/install-adapters/project-sync');
const {
  inspectHostBindingReceipt,
  previewClaudePluginBindingWithdrawal,
  withdrawClaudePluginBindings,
  previewClaudeSkillsDirectoryConversion,
  applyClaudeSkillsDirectoryConversion,
} = require('./lib/project-agent-projection-publisher');

function usage() {
  return 'usage: claude-duplicate-remediation --project-root <path> (--preview|--apply) [--replace-tracked-symlink] [--json]';
}

function parseArgs(argv) {
  const args = { projectRoot: null, mode: null, json: false, replaceTrackedSymlink: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { ...args, help: true };
    if (arg === '--json') args.json = true;
    else if (arg === '--replace-tracked-symlink') args.replaceTrackedSymlink = true;
    else if (arg === '--preview' || arg === '--apply') {
      if (args.mode) throw new Error('--preview and --apply are mutually exclusive');
      args.mode = arg.slice(2);
    } else if (arg === '--project-root') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error('--project-root requires a value');
      args.projectRoot = path.resolve(value);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.projectRoot) throw new Error('--project-root is required');
  if (!args.mode) throw new Error('exactly one of --preview or --apply is required');
  return args;
}

function blocked(args, code, extra = {}) {
  return { ok: false, state: 'BLOCKED', code, withdrawnPaths: [], projectRoot: args.projectRoot, ...extra };
}

function blockedBy(args, error) {
  const errors = error.projectionDetails?.errors || [error.message];
  return blocked(args, error.projectionCode || error.code || 'REMEDIATION_BLOCKED', { errors });
}

function directoryFields(result) {
  return {
    ok: result.ok,
    state: result.state,
    mode: 'directory-symlink',
    tracked: result.tracked,
    requiresOptIn: result.requiresOptIn,
    excluded: result.excluded,
    retained: result.retained,
    projectRoot: result.projectRoot,
  };
}

// A directory symlink is not a set of receipt binding links. Convert it only
// through the explicit preview/apply path; a real directory keeps withdrawal.
function directoryResult(args) {
  const link = classifyClaudeSkillsLink(args.projectRoot);
  if (link.kind === 'broken') return blocked(args, 'INVALID_SKILLS_LINK');
  if (link.kind === 'outside') return blocked(args, 'PATH_ESCAPE');
  if (link.kind === 'unreadable') return blocked(args, 'SKILLS_LINK_UNREADABLE');
  const observed = inspectHostBindingReceipt({ projectRoot: args.projectRoot });
  if (!observed.present || !observed.receipt) return blocked(args, 'MISSING_RECEIPT');
  const provision = resolveClaudePluginProvision({ projectRoot: args.projectRoot, override: 'auto' });
  if (provision.status !== 'ENABLED') {
    return blocked(args, 'CLAUDE_PLUGIN_STATE_UNKNOWN', { reason: provision.reason || provision.status });
  }
  try {
    if (args.mode === 'preview') {
      return directoryFields(previewClaudeSkillsDirectoryConversion({ projectRoot: args.projectRoot, pluginProvision: provision }));
    }
    return directoryFields(applyClaudeSkillsDirectoryConversion({
      projectRoot: args.projectRoot,
      pluginProvision: provision,
      replaceTrackedSymlink: args.replaceTrackedSymlink === true,
    }));
  } catch (error) {
    return blockedBy(args, error);
  }
}

// Preview only reads; apply revalidates ownership inside the publisher and
// records its effects in the Projection Journal.
function resultFor(args) {
  const link = classifyClaudeSkillsLink(args.projectRoot);
  if (link.kind === 'alias' || link.kind === 'broken' || link.kind === 'outside' || link.kind === 'unreadable') {
    return directoryResult(args);
  }
  const observed = inspectHostBindingReceipt({ projectRoot: args.projectRoot });
  if (!observed.present || !observed.receipt) return blocked(args, 'MISSING_RECEIPT');
  const provision = resolveClaudePluginProvision({ projectRoot: args.projectRoot, override: 'auto' });
  if (provision.status !== 'ENABLED') {
    return blocked(args, 'CLAUDE_PLUGIN_STATE_UNKNOWN', { reason: provision.reason || provision.status });
  }
  const stableIds = [...new Set((provision.providedIdentities || []).map((identity) => identity.stableId))].sort();
  try {
    if (args.mode === 'preview') {
      const preview = previewClaudePluginBindingWithdrawal({ projectRoot: args.projectRoot, stableIds });
      if (!preview.ok) return blocked(args, preview.classification, { errors: preview.errors });
      return { ok: true, state: 'PREVIEW', candidates: preview.candidates.map((candidate) => candidate.stableId), withdrawnPaths: preview.candidates.map((candidate) => candidate.path), projectRoot: args.projectRoot };
    }
    const applied = withdrawClaudePluginBindings({ projectRoot: args.projectRoot, stableIds, pluginProvision: provision });
    return { ok: applied.ok, state: applied.state, withdrawnPaths: applied.withdrawnPaths, projectRoot: args.projectRoot };
  } catch (error) {
    return blockedBy(args, error);
  }
}

function main(argv) {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      process.stdout.write(`${usage()}\n`);
      return 0;
    }
    const result = resultFor(args);
    if (args.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      const count = result.mode === 'directory-symlink'
        ? (result.excluded?.length || 0) + (result.retained?.length || 0)
        : (result.withdrawnPaths?.length || result.candidates?.length || 0);
      process.stdout.write(`claude-duplicate-remediation: ${result.state.toLowerCase()} ${count} bindings\n`);
    }
    return result.ok ? 0 : 2;
  } catch (error) {
    process.stderr.write(`${usage()}\n${error.message}\n`);
    return 64;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main, parseArgs, resultFor, usage };
