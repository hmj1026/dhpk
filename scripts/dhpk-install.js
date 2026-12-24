#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { formatStatusReport } = require('./lib/dhpk-install-status');
const { formatConsumerVerifyReport } = require('./lib/dhpk-install-consumer-verify');
const { formatRecoverReport, recoveryReceiptSamples } = require('./lib/dhpk-install-recover');
const { formatGitignoreSuggestion } = require('./lib/dhpk-install-gitignore-suggestion');
const { appendInstallHistory, readPackageSourceVersion, readHostReceiptSummary } = require('./lib/install-history');

const root = path.resolve(__dirname, '..');
const sourceVersion = readPackageSourceVersion(root);
const hostDirs = { 'codex-sync': '.codex', cursor: '.cursor' };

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

function formatResult(request, result) {
  if (request.json) {
    const { exitCode, ...report } = result;
    const output = request.recover && result.sharedProjection
      ? { ok: report.ok, projectRoot: report.projectRoot, projectionJournal: report.projectionJournal, sharedProjection: report.sharedProjection, installerJournals: report.installerJournals }
      : report;
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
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
      if (['BLOCKED', 'UNAVAILABLE'].includes(row.result)) process.stderr.write(`dhpk-install: ${row.reasonCode}: ${row.reason}\n`);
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
    if (result.restoreCommand) process.stdout.write(`restore: ${result.restoreCommand}\n`);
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
  if (request.action === 'recover' && result.sharedProjection) {
    process.stdout.write(formatRecoverReport(result));
    return;
  }
  for (const line of result.installer?.stdout || []) process.stdout.write(`${line}\n`);
  for (const line of result.installer?.stderr || []) process.stderr.write(`${line}\n`);
  const reason = result.reasonCode ? ` (${result.reasonCode})` : '';
  process.stdout.write(`${result.verdict || result.lifecycle.verdict}: ${request.surface} ${request.action}${reason}\n`);
  printRemediation(result);
  if (!result.installer) {
    for (const diagnostic of result.diagnostics || []) process.stderr.write(`dhpk-install: ${diagnostic.code}: ${diagnostic.message}\n`);
  }
  if (['plan', 'install'].includes(request.action) && Array.isArray(result.consumerGitignoreLines) && result.consumerGitignoreLines.length > 0) {
    const projectRoot = request.projectRoot ? path.resolve(request.projectRoot) : null;
    const suggestion = formatGitignoreSuggestion(projectRoot, result.consumerGitignoreLines);
    if (suggestion) process.stdout.write(suggestion);
  }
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
  if (request.action !== 'status') {
    appendInstallHistory({
      surface: request.surface || 'dhpk-install', action: request.action, scope: request.scope,
      projectRoot: request.projectRoot ? path.resolve(request.projectRoot) : null,
      sourceVersion, exitCode: 2, verdict: 'BLOCKED', reasonCodes: [code],
    });
  }
  return 2;
}

function main(argv) {
  let request;
  try {
    const { parseRequest, helpFor, execute } = require('./lib/dhpk-install-lifecycle');
    request = parseRequest(argv);
    if (request.help) {
      process.stdout.write(helpFor(request));
      return 0;
    }
    const projectRoot = request.projectRoot ? path.resolve(request.projectRoot) : null;
    const receipt = (hostDir) => projectRoot && hostDir ? readHostReceiptSummary(projectRoot, hostDir) : null;
    const recovering = request.action === 'recover';
    const before = recovering ? null : receipt(hostDirs[request.surface]);
    const { inventory, ...manifests } = request.action === 'recover' ? {} : loadManifests();
    const result = execute(request, inventory, { ...manifests, root, sourceVersion, env: process.env });
    const exitCode = result.exitCode ?? (result.lifecycle.verdict === 'BLOCKED' ? 2 : 0);
    formatResult(request, result);
    if (request.action !== 'status' && !(request.action === 'verify' && !request.surface) && !(request.action === 'update' && request.all && request.dryRun) && !(request.action === 'update' && request.reset && result.preview)) {
      const recoveredHost = result.projectionJournal?.host;
      const recoverySurface = { cursor: 'cursor', codex: 'codex-sync' }[recoveredHost];
      const surface = (recovering ? recoverySurface : request.surface) || 'dhpk-install';
      const samples = result.projectionJournal?.[recoveryReceiptSamples];
      const unknown = { version: null, state: 'unknown' };
      const beforeVersion = recovering
        ? samples?.before || unknown
        : before && { ...before, version: before.version || result.receiptVersion || null };
      const afterVersion = recovering
        ? samples?.after || unknown
        : request.action === 'plan' ? beforeVersion : receipt(hostDirs[surface]) || beforeVersion;
      appendInstallHistory({
        surface, action: request.action, scope: request.scope, projectRoot, sourceVersion,
        exitCode, verdict: result.verdict || result.lifecycle.verdict, reasonCodes: result.reasonCodes,
        beforeVersion, afterVersion,
      });
    }
    return exitCode;
  } catch (error) {
    if (request && !request.help) return reportRuntimeFailure(request, error);
    process.stderr.write(`dhpk-install: ${error.message}\n`);
    const recover = argv.includes('--recover');
    appendInstallHistory({
      surface: 'dhpk-install', action: recover ? 'recover' : 'invalid-args',
      scope: recover ? 'project' : null, sourceVersion, exitCode: 64,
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
