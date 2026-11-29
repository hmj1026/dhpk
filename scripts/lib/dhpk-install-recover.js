'use strict';

// `dhpk-install --recover`: explicit recovery for the states that stay
// fail-closed (ADR-0033). It resolves an orphaned held shared-projection
// publication and names every Host journal a dhpk 0.72/0.73 installer left
// unfinished. This release no longer recovers those (issue #1321); the report
// points at the dhpk 0.74.x line that does. It never guesses a commit.

const fs = require('node:fs');
const path = require('node:path');
const { recoverSharedProjection, inspectProjectionBlockers } = require('./shared-projection-bindings');
const { recoverProjectSync } = require('./install-adapters/project-sync');
const { lstatOrNull } = require('./bounded-filesystem');
const { readHostReceiptSummary } = require('./install-history');

// Internal metadata for Install History. Recovery reports serialize only the operation result.
const recoveryReceiptSamples = Symbol('recoveryReceiptSamples');

function parseRecoverArgs(argv) {
  const options = { projectRoot: process.cwd(), json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--recover') continue;
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--project-root') {
      const value = argv[++index];
      if (!value || value.startsWith('--') || value === '-h') throw new Error('--project-root requires a value');
      options.projectRoot = value;
    } else throw new Error(`unknown --recover option: ${arg}`);
  }
  options.projectRoot = path.resolve(options.projectRoot);
  return options;
}

// js-projection-journal stage 3: one Projection Journal and one install lock
// per project. Recovery runs the installer of the Host the journal (or the
// lock) names with --recover, which removes a stale lock, finishes or undoes
// the journal by its commit point, and recovers that Host's older journals.
function recoverProjectionJournal(projectRoot, installerRoot, { historyDelegated = false } = {}) {
  const agents = path.join(projectRoot, '.agents');
  const journalPath = path.join(agents, '.dhpk-projection-journal.json');
  const lockPath = path.join(agents, '.dhpk-install.lock');
  const readHost = (file) => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      return value && typeof value.host === 'string' ? value.host : null;
    } catch (_) {
      return null;
    }
  };
  // lstat, not existsSync: a dangling symlink exists and must reach the installer.
  const journalPresent = pathExists(journalPath);
  const lockPresent = pathExists(lockPath);
  if (!journalPresent && !lockPresent) return { ok: true, state: 'ABSENT' };
  const host = (journalPresent && readHost(journalPath)) || (lockPresent && readHost(lockPath)) || null;
  if (!host) {
    return { ok: false, state: 'BLOCKED', code: 'HOST_UNKNOWN', message: 'neither .agents/.dhpk-projection-journal.json nor .agents/.dhpk-install.lock names a readable Host; inspect or remove them by hand, then rerun the Codex installer' };
  }
  if (host !== 'codex' && host !== 'cursor') {
    return { ok: false, state: 'BLOCKED', code: 'UNKNOWN_HOST', message: `the Projection Journal names an unknown Host: ${host}` };
  }
  const destRel = `.${host}`;
  const before = historyDelegated ? readHostReceiptSummary(projectRoot, destRel) : null;
  let result;
  try {
    const outcome = recoverProjectSync({ host, pluginRoot: installerRoot, installerRoot, projectRoot, historyDelegated });
    result = outcome.ok
      ? { ok: true, state: 'RECOVERED', host }
      : { ok: false, state: 'BLOCKED', code: 'RECOVERY_FAILED', host, message: `${outcome.stdout}${outcome.stderr}`.trim() };
  } catch (error) {
    result = { ok: false, state: 'BLOCKED', code: 'RECOVERY_FAILED', host, message: `the ${host} installer could not run: ${error && error.message ? error.message : error}` };
  }
  if (!historyDelegated) return result;
  return {
    ...result,
    [recoveryReceiptSamples]: { before, after: readHostReceiptSummary(projectRoot, destRel) },
  };
}

function pathExists(file) {
  return lstatOrNull(file) !== null;
}

function recoverProject({ projectRoot, installerRoot, historyDelegated = false }) {
  // Host journals first: when one blocks, neither mutating recovery may run
  // (it would change the tree this release then tells the user to hand to 0.74.x).
  const { legacyHostJournals: installerJournals } = inspectProjectionBlockers({ projectRoot });
  if (installerJournals.length > 0) {
    const skipped = { ok: false, state: 'SKIPPED', code: 'LEGACY_HOST_JOURNAL', message: 'not run: a Host journal this release cannot recover blocks every mutating recovery' };
    return { ok: false, projectRoot, projectionJournal: { ...skipped }, sharedProjection: { ...skipped }, installerJournals };
  }
  const projectionJournal = recoverProjectionJournal(projectRoot, installerRoot, { historyDelegated });
  const sharedProjection = recoverSharedProjection({ projectRoot });
  return {
    ok: projectionJournal.ok && sharedProjection.ok && installerJournals.length === 0,
    projectRoot,
    projectionJournal,
    sharedProjection,
    installerJournals,
  };
}

function formatRecoverReport(report) {
  const lines = [];
  const journal = report.projectionJournal;
  if (journal && journal.state === 'SKIPPED') {
    lines.push(`projection journal: SKIPPED (${journal.message})`);
  } else if (journal && journal.state !== 'ABSENT') {
    lines.push(journal.ok ? `projection journal: ${journal.state} (${journal.host})` : `projection journal: BLOCKED (${journal.code}): ${journal.message}`);
  }
  const shared = report.sharedProjection;
  lines.push(shared.state === 'SKIPPED' ? `shared projection: SKIPPED (${shared.message})` : shared.ok ? `shared projection: ${shared.state}` : `shared projection: BLOCKED (${shared.code}): ${shared.message}`);
  for (const journal of report.installerJournals) {
    if (journal.code === 'LEGACY_HOST_JOURNAL') lines.push(`${journal.host} transaction ${journal.run} is ${journal.phase}; ${journal.action}`);
    else lines.push(`${journal.host} transaction ${journal.run} is ${journal.phase} (${journal.journalPath}: ${journal.error}); ${journal.action}`);
  }
  if (report.ok) lines.push('no incomplete rollback or orphaned shared projection remains; an interrupted installer run is reconciled by its next normal run');
  return `${lines.join('\n')}\n`;
}

module.exports = {
  parseRecoverArgs,
  recoverProject,
  formatRecoverReport,
  recoveryReceiptSamples,
};
