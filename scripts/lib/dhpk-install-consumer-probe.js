'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isInsideByFileIdentity } = require('./bounded-filesystem');
const { DEFAULT_TAIL_BYTES, hostCliProbeEvidence, runHostCliProbe } = require('./host-cli-probe');
const { shellWord } = require('./plan-boundary-envelope');
const { redactSensitiveText } = require('./redaction');
const { normalizeConsumerEvidence } = require('./release-evidence');
const { HELP_CATALOG_HEADER, entryName } = require('../../skills/flow-guide/scripts/usage-card');

const CATALOG_PATH = path.join(__dirname, '..', '..', 'skills', 'flow-guide', 'references', 'codex-usage-catalog.json');
const DEFAULT_TIMEOUT_MS = 120000;
const HOST_BY_SURFACE = Object.freeze({
  claude: 'claude',
  'codex-native': 'codex',
  'agent-plugin': 'cursor',
  cursor: 'cursor',
  'agy-plugin': 'agy',
});
// No supported Cursor CLI exists: `cursor-agent` on PATH can be another product.
const HOSTS_WITHOUT_CLI = new Set(['cursor']);
// `codex exec` prints this on stderr and does not start outside a Git repository.
const CODEX_UNTRUSTED_DIRECTORY = 'Not inside a trusted directory';

function buildCanary(host, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  switch (host) {
    case 'claude': return { command: 'claude', args: ['-p', '/dhpk:flow-guide help'] };
    case 'codex': return { command: 'codex', args: ['exec', '$flow-guide help'] };
    case 'agy': {
      const seconds = Math.ceil(timeoutMs / 1000) - 1;
      return { command: 'agy', args: ['--print-timeout', `${seconds}s`, '-p', '/flow-guide help'] };
    }
    default: throw new Error(`Unknown consumer probe Host '${host}'`);
  }
}

function selectProbeHosts(statusReport) {
  const configured = Object.entries(HOST_BY_SURFACE).filter(([surface]) => {
    const report = statusReport.surfaces?.[surface];
    return report && report.state !== 'ABSENT' && report.state !== 'UNAVAILABLE';
  });
  const byHost = Map.groupBy(configured, ([, host]) => host);
  return Array.from(byHost, ([host, entries]) => ({ host, surfaces: entries.map(([surface]) => surface) }));
}

// The project can hold untrusted files, so a Host CLI that resolves inside it never runs.
function locateExecutable(command, env, projectRoot) {
  let physicalRoot;
  try {
    physicalRoot = fs.realpathSync(projectRoot);
  } catch {
    return { reasonCode: 'CLI_NOT_FOUND' };
  }
  const windows = process.platform === 'win32';
  const pathValue = env.PATH ?? (windows ? env.Path : '') ?? '';
  const names = windows ? [`${command}.com`, `${command}.exe`] : [command];
  let reasonCode = 'CLI_NOT_FOUND';
  let skippedInside = false;
  for (const directory of pathValue.split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        if (!fs.statSync(candidate).isFile()) {
          reasonCode = 'CLI_NOT_EXECUTABLE';
          continue;
        }
        fs.accessSync(candidate, fs.constants.X_OK);
        if (!isInsideByFileIdentity(physicalRoot, fs.realpathSync(candidate))) return { executable: candidate };
        skippedInside = true;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') reasonCode = 'CLI_NOT_EXECUTABLE';
      }
    }
  }
  return { reasonCode: skippedInside ? 'CLI_INSIDE_PROJECT' : reasonCode };
}

function boundedTail(text) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= DEFAULT_TAIL_BYTES) return text;
  let start = bytes.length - DEFAULT_TAIL_BYTES;
  while ((bytes[start] & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString('utf8');
}

function probeOutcome(status, reasonCode, command = null, exitCode = null, stdoutTail = '') {
  return { status, reasonCode, command, exitCode, stdoutTail };
}

// A reply-language instruction can translate the catalog header, so accept
// output that names every public skill as a whole token. Names are matched as
// fixed strings; an empty catalog never passes.
function namesEveryPublicSkill(stdout) {
  const { entries } = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const names = (entries || []).map(entryName);
  return names.length > 0 && names.every((name) => {
    for (let at = stdout.indexOf(name); at !== -1; at = stdout.indexOf(name, at + 1)) {
      const before = stdout[at - 1] ?? '';
      const after = stdout[at + name.length] ?? '';
      if (!/[a-z0-9-]/.test(before) && !/[a-z0-9-]/.test(after)) return true;
    }
    return false;
  });
}

function probeHost(host, { env, cwd, run, timeoutMs }) {
  if (HOSTS_WITHOUT_CLI.has(host)) return probeOutcome('NOT_RUN', 'NO_CLI_PROBE');
  const { command, args } = buildCanary(host, { timeoutMs });
  const redactedCommand = redactSensitiveText([command, ...args].map(shellWord).join(' '));
  const { executable, reasonCode } = locateExecutable(command, env, cwd);
  if (!executable) return probeOutcome('BLOCKED', reasonCode, redactedCommand);

  const result = run(executable, args, { cwd, env, timeoutMs, reapGroup: 'always' });
  if (result.error?.code === 'ENOENT') return probeOutcome('BLOCKED', 'CLI_NOT_FOUND', redactedCommand);
  if (['EACCES', 'EPERM', 'ENOEXEC', 'ENOTDIR'].includes(result.error?.code)) {
    return probeOutcome('BLOCKED', 'CLI_NOT_EXECUTABLE', redactedCommand);
  }

  // Redact full bounded subprocess output before taking its tail so the cut
  // cannot remove the label from an otherwise recognizable secret.
  const stdout = result.stdout ?? result.stdoutTail ?? '';
  const { exitCode, stdoutTail } = hostCliProbeEvidence({ ...result, stdoutTail: stdout }, (text) => (
    boundedTail(redactSensitiveText(text, { maxLength: Infinity }))
  ));
  if (result.timedOut) return probeOutcome('FAIL', 'PROBE_TIMEOUT', redactedCommand, exitCode, stdoutTail);
  if (host === 'codex' && exitCode > 0 && result.stderr?.includes(CODEX_UNTRUSTED_DIRECTORY)) {
    return probeOutcome('BLOCKED', 'DIRECTORY_NOT_TRUSTED', redactedCommand, exitCode, stdoutTail);
  }
  if (result.error || result.outputLimited || exitCode !== 0) {
    return probeOutcome('FAIL', 'PROBE_EXIT_FAILED', redactedCommand, exitCode, stdoutTail);
  }
  if (!stdout.includes(HELP_CATALOG_HEADER) && !namesEveryPublicSkill(stdout)) {
    return probeOutcome('FAIL', 'MARKER_MISSING', redactedCommand, exitCode, stdoutTail);
  }
  return probeOutcome('PASS', null, redactedCommand, exitCode, stdoutTail);
}

function runConsumerProbes({ statusReport, env = process.env, run = runHostCliProbe, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const cwd = statusReport.projectRoot || process.cwd();
  const structuralBlocked = statusReport.summary?.verdict === 'BLOCKED';
  const outcomes = structuralBlocked ? new Map() : new Map(
    selectProbeHosts(statusReport).flatMap(({ host, surfaces }) => {
      const outcome = probeHost(host, { env, cwd, run, timeoutMs });
      return surfaces.map((surface) => [surface, outcome]);
    }),
  );
  const skipped = probeOutcome('NOT_RUN', structuralBlocked ? 'STRUCTURAL_BLOCKED' : 'SURFACE_ABSENT');
  const entries = Object.entries(HOST_BY_SURFACE)
    .filter(([surface]) => Object.hasOwn(statusReport.surfaces || {}, surface))
    .map(([surface, host]) => ({ surface, host, ...(outcomes.get(surface) || skipped) }));
  if (entries.length === 0) return { consumerProbe: 'NOT_RUN', consumerProbeSurfaces: [] };
  const { surfaceResults } = normalizeConsumerEvidence({ stage: 'CONSUMER', environment: 'local', surfaceResults: entries });
  const consumerProbeSurfaces = surfaceResults.map(({ surface, host, status, command, exitCode, stdoutTail, reasonCode }) => ({
    surface, host, status, command, exitCode, stdoutTail: boundedTail(stdoutTail), reasonCode,
  }));
  const statuses = new Set(consumerProbeSurfaces.map(({ status }) => status));
  const consumerProbe = ['FAIL', 'BLOCKED', 'PASS'].find((status) => statuses.has(status)) || 'NOT_RUN';
  return { consumerProbe, consumerProbeSurfaces };
}

module.exports = { buildCanary, selectProbeHosts, runConsumerProbes };
