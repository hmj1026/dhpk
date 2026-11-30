#!/usr/bin/env node
'use strict';

// Package-local remediation for Claude DUPLICATE_DISCOVERY.  It deliberately
// has no source-checkout dependency: the installed package supplies the
// catalog and publisher, while the consumer project supplies the receipt.
const path = require('node:path');
const { resolveClaudePluginProvision } = require('./lib/host-observation');
const {
  inspectHostBindingReceipt,
  planClaudePluginBindings,
  validateRelocatableAgentsSkillsProjection,
  withdrawClaudePluginBindings,
} = require('./lib/project-agent-projection-publisher');

function usage() {
  return 'usage: claude-duplicate-remediation --project-root <path> (--preview|--apply) [--json]';
}

function parseArgs(argv) {
  const args = { projectRoot: null, mode: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { ...args, help: true };
    if (arg === '--json') args.json = true;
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

// Planning runs before validation on purpose: validation recovers a pending
// projection journal, which is a write.  The plan refuses a pending journal
// first, so both preview and apply stop before any recovery happens.
function planFor(args, provision) {
  const provided = new Set((provision.providedIdentities || []).map((identity) => identity.stableId));
  try {
    return { plan: planClaudePluginBindings({ projectRoot: args.projectRoot, stableIds: [...provided].sort() }) };
  } catch (error) {
    return { blocked: blocked(args, error.projectionCode || error.code || 'REMEDIATION_BLOCKED', { errors: [error.message] }) };
  }
}

function resultFor(args) {
  const observed = inspectHostBindingReceipt({ projectRoot: args.projectRoot });
  if (!observed.present || !observed.receipt) return blocked(args, 'MISSING_RECEIPT');
  const provision = resolveClaudePluginProvision({ projectRoot: args.projectRoot, override: 'auto' });
  if (provision.status !== 'ENABLED') {
    return blocked(args, 'CLAUDE_PLUGIN_STATE_UNKNOWN', { reason: provision.reason || provision.status });
  }
  const { plan, blocked: planBlocked } = planFor(args, provision);
  if (planBlocked) return planBlocked;
  const validation = validateRelocatableAgentsSkillsProjection({ projectRoot: args.projectRoot });
  if (!validation.ok) {
    return blocked(args, validation.classification || 'INVALID_RECEIPT', { errors: validation.errors });
  }
  const candidates = plan.candidates.map((binding) => {
    const entry = plan.receipt.entries.find((candidate) => `.claude/skills/${candidate.name}` === binding.path);
    return { stableId: entry.stableId, path: binding.path };
  }).sort((left, right) => left.stableId.localeCompare(right.stableId));
  if (args.mode === 'preview') {
    return { ok: true, state: 'PREVIEW', candidates: candidates.map((candidate) => candidate.stableId), withdrawnPaths: candidates.map((candidate) => candidate.path), projectRoot: args.projectRoot };
  }
  try {
    const applied = withdrawClaudePluginBindings({
      projectRoot: args.projectRoot,
      stableIds: candidates.map((candidate) => candidate.stableId),
      pluginProvision: provision,
    });
    return { ok: applied.ok, state: applied.state, withdrawnPaths: applied.withdrawnPaths, projectRoot: args.projectRoot };
  } catch (error) {
    return blocked(args, error.projectionCode || error.code || 'REMEDIATION_BLOCKED', { errors: [error.message] });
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
    else process.stdout.write(`claude-duplicate-remediation: ${result.state.toLowerCase()} ${result.withdrawnPaths.length || result.candidates?.length || 0} bindings\n`);
    return result.ok ? 0 : 2;
  } catch (error) {
    process.stderr.write(`${usage()}\n${error.message}\n`);
    return 64;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main, parseArgs, resultFor, usage };
