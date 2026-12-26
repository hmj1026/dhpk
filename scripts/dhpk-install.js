#!/usr/bin/env node
'use strict';

if (require.main === module) require('./lib/host-executable').normalizeProcessPath();

const fs = require('node:fs');
const path = require('node:path');
const { formatStatusReport } = require('./lib/dhpk-install-status');
const { formatConsumerVerifyReport } = require('./lib/dhpk-install-consumer-verify');
const { appendInstallHistory, readPackageSourceVersion } = require('./lib/install-history');

const root = path.resolve(__dirname, '..');
const sourceVersion = readPackageSourceVersion(root);

function loadManifests() {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, 'manifests', name), 'utf8'));
  return { inventory: read('distribution-inventory.json'), profiles: read('install-profiles.json'), moduleCatalog: read('module-catalog.json') };
}

function printRemediation(result) {
  for (const entry of result.remediation || []) {
    const summary = typeof entry === 'string' ? entry : entry.summary + (entry.command ? `: ${entry.command}` : '');
    process.stdout.write(`  ${summary}\n`);
  }
}

function printRowFailure(row) {
  if (['BLOCKED', 'UNAVAILABLE', 'FAILED'].includes(row.result)) process.stderr.write(`dhpk-install: ${row.reasonCode}: ${row.reason}\n`);
}

// A run that only reads or previews leaves no history record, whether it passes or throws.
function writesHistory(request) {
  if (request.action === 'status') return false;
  if (request.action === 'verify') return Boolean(request.surface);
  if (request.action !== 'update') return true;
  if (request.reset) return Boolean(request.yes && !request.dryRun);
  return !(request.all && request.dryRun);
}

function formatResult(request, result) {
  if (request.json) {
    const { exitCode, ...report } = result;
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  if (request.action === 'status') {
    process.stdout.write(formatStatusReport(result));
    return;
  }
  if (request.action === 'update' && request.reset && result.rows) {
    const paths = result.preview ? (result.wouldRemove || []) : (result.removed || []);
    for (const cachePath of paths) process.stdout.write(`${cachePath}\n`);
    for (const row of result.rows || []) {
      process.stdout.write(`${row.surface}\t${row.oldVersion || '-'}\t${row.newVersion || '-'}\t${row.result}\n`);
      printRowFailure(row);
    }
    for (const item of result.hostActions || []) {
      process.stdout.write(`host-owned\t${item.surface}\t${item.action}\n`);
    }
    for (const item of result.invalid || []) {
      process.stdout.write(`kept\t${item.path}\t${item.reason}\n`);
    }
    for (const item of result.refused || []) {
      process.stdout.write(`refused\t${item.path}\t${item.reason}\n`);
    }
    printRemediation(result);
    if (result.status) process.stdout.write(formatStatusReport(result.status));
    return;
  }
  if (request.action === 'update' && request.all) {
    const rows = Array.isArray(result.rows) ? result.rows : [];
    process.stdout.write(request.dryRun
      ? 'surface\toldVersion\tnewVersion\tresult\tplannedAction\n'
      : 'surface\toldVersion\tnewVersion\tresult\n');
    for (const row of rows) {
      const columns = [row.surface, row.oldVersion || '-', row.newVersion || '-', row.result];
      if (request.dryRun) columns.push(row.action || 'No action');
      process.stdout.write(`${columns.join('\t')}\n`);
      printRowFailure(row);
    }
    for (const row of rows.filter((item) => item.result === 'RETIRED')) printRemediation(row);
    if (request.dryRun && rows.some((row) => row.result === 'PLANNED')) {
      process.stdout.write('Nothing was changed. To update, run with --yes and without --dry-run.\n');
    }
    for (const item of result.hostActions || []) {
      process.stdout.write(`host-owned\t${item.surface}\t${item.action}\n`);
    }
    if (result.status) process.stdout.write(formatStatusReport(result.status));
    return;
  }
  if (request.action === 'verify' && !request.surface) {
    process.stdout.write(formatConsumerVerifyReport(result));
    return;
  }
  const reason = result.reasonCode ? ` (${result.reasonCode})` : '';
  process.stdout.write(`${result.verdict || result.lifecycle.verdict}: ${request.surface} ${request.action}${reason}\n`);
  printRemediation(result);
  for (const diagnostic of result.diagnostics || []) process.stderr.write(`dhpk-install: ${diagnostic.code}: ${diagnostic.message}\n`);
}

// A failure after argument parsing is not a usage error: exit 2 with a report.
function reportRuntimeFailure(request, error) {
  const { createLifecycleResult } = require('./lib/dhpk-install-lifecycle');
  const { manualRemediation } = require('./lib/plan-boundary-envelope');
  const code = error.code || 'UNEXPECTED_FAILURE';
  process.stderr.write(`dhpk-install: ${error.message}\n`);
  if (request.json) {
    // A named input: the inferred parameter type of createLifecycleResult omits lifecycleVerdict.
    const blocked = {
      lifecycleVerdict: 'BLOCKED', request,
      diagnostics: [{ code, message: error.message }],
      remediation: manualRemediation(error.path
        ? `Inspect ${error.path}, fix the reported error and run the command again.`
        : 'Fix the reported error and run the command again.'),
    };
    formatResult(request, { ...createLifecycleResult(blocked), ok: false, verdict: 'BLOCKED', reasonCodes: [code] });
  } else {
    process.stdout.write(`BLOCKED: ${request.surface || 'dhpk-install'} ${request.action} (${code})\n`);
  }
  if (writesHistory(request)) {
    appendInstallHistory({
      surface: request.surface || 'dhpk-install', action: request.action, scope: request.scope,
      projectRoot: request.projectRoot ? path.resolve(request.projectRoot) : null,
      sourceVersion, exitCode: 2, verdict: 'BLOCKED', reasonCodes: [code],
    });
  }
  return 2;
}

function main(argv) {
  let lifecycle;
  try {
    // The module reads the inventory when it loads; a failure here is not a usage error.
    lifecycle = require('./lib/dhpk-install-lifecycle');
  } catch (error) {
    process.stderr.write(`dhpk-install: ${error.message}\n`);
    appendInstallHistory({
      surface: 'dhpk-install', action: 'load', scope: null, sourceVersion, exitCode: 2,
      verdict: 'BLOCKED', reasonCodes: [error.code || 'UNEXPECTED_FAILURE'],
    });
    return 2;
  }
  const { parseRequest, helpFor, execute } = lifecycle;
  let request;
  try {
    request = parseRequest(argv);
    if (request.help) {
      process.stdout.write(helpFor(request));
      return 0;
    }
    const projectRoot = request.projectRoot ? path.resolve(request.projectRoot) : null;
    const { inventory, ...manifests } = loadManifests();
    const result = execute(request, inventory, { ...manifests, root, sourceVersion, env: process.env });
    const exitCode = result.exitCode ?? (result.lifecycle.verdict === 'BLOCKED' ? 2 : 0);
    formatResult(request, result);
    if (writesHistory(request)) {
      appendInstallHistory({
        surface: request.surface || 'dhpk-install', action: request.action, scope: request.scope,
        projectRoot, sourceVersion,
        exitCode, verdict: result.verdict || result.lifecycle.verdict, reasonCodes: result.reasonCodes,
      });
    }
    return exitCode;
  } catch (error) {
    if (request && !request.help) return reportRuntimeFailure(request, error);
    process.stderr.write(`dhpk-install: ${error.message}\n`);
    appendInstallHistory({
      surface: 'dhpk-install', action: 'invalid-args', scope: null, sourceVersion, exitCode: 64,
      verdict: 'BLOCKED', reasonCodes: [error.code || 'INVALID_ARGUMENT'],
    });
    return 64;
  }
}

// A reader that closes the pipe early must not replace the command's exit status.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error) => {
    if (error.code !== 'EPIPE') throw error;
  });
}

process.exitCode = main(process.argv.slice(2));
