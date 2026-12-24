'use strict';

// Consumer structural acceptance report builder (#1861).
// Classifies an existing all-surface inspectStatus report without running
// a second inspection or mutating install state.

const { PLAN_VERDICTS, shellWord, uniqueRemediation } = require('./plan-boundary-envelope');

const { projectIsSource } = require('./host-observation');

const CONSUMER_VERIFY_SCHEMA = 'dhpk.consumer-verify.v1';
const PROJECT_SURFACES = Object.freeze(['claude', 'codex-sync', 'cursor']);
const ALL_SURFACES = Object.freeze(['claude', 'codex-sync', 'codex-native', 'agent-plugin', 'cursor', 'agy-plugin']);
const UPGRADE_PLAN_PHASES = Object.freeze(['project-sync', 'user-scope', 'host-side', 'verify']);
const UPGRADE_PHASE_BY_SURFACE = Object.freeze({
  'codex-sync': 'project-sync',
  cursor: 'project-sync',
  'agy-plugin': 'user-scope',
  claude: 'host-side',
  'codex-native': 'host-side',
  'agent-plugin': 'host-side',
});
const [PLAN_READY, PLAN_CHANGES_PENDING, PLAN_BLOCKED] = PLAN_VERDICTS;
const STATUS_RECHECK = /^dhpk-install [a-z-]+ status(?: |$)/;
const INSTALL_WRITE = /^(?:dhpk-install [a-z-]+|node (?:[^'\\\s]|'[^']*'|\\')+) (?:install|update|uninstall|rollback)(?: |$)/;
const AGY_UPDATE_PREVIEW = /^node (?:[^'\\\s]*\/install-agy-plugin\.js|'(?:[^']|'\\'')*\/install-agy-plugin\.js') plan(?: |$)/;
const AGY_DISTRIBUTION_BUILD = /^(?:\/[^'\\\s]*bin\/dhpk|'\/(?:[^']|'\\'')*bin\/dhpk') distribution build agy-plugin(?: |$)/;
const UPGRADE_DIAGNOSTIC_CODES = new Set([
  'SURFACE_STALE',
  'ASSET_RECEIPT_STALE',
  'VERSION_DRIFT',
  'CACHE_DRIFT',
  'SOURCE_MISMATCH',
  'LEGACY_MIGRATED_LINK',
  'RETIRED_ROUTE',
]);
const SEVERITY_CLASSIFICATION = Object.freeze({
  notice: Object.freeze({ bucket: 'expectedNotices', exitEffect: 'none' }),
  info: Object.freeze({ bucket: 'expectedNotices', exitEffect: 'none' }),
  warning: Object.freeze({ bucket: 'expectedNotices', exitEffect: 'none' }),
  drift: Object.freeze({ bucket: 'policyViolations', exitEffect: 'drift' }),
  blocked: Object.freeze({ bucket: 'policyViolations', exitEffect: 'blocked' }),
});
const UNKNOWN_SEVERITY_CLASSIFICATION = Object.freeze({
  bucket: 'policyViolations',
  exitEffect: 'drift',
});

function classifySeverity(severity) {
  return Object.hasOwn(SEVERITY_CLASSIFICATION, severity)
    ? SEVERITY_CLASSIFICATION[severity]
    : UNKNOWN_SEVERITY_CLASSIFICATION;
}

function toFinding(diagnostic) {
  const finding = {
    surface: diagnostic.surface || null,
    scope: diagnostic.scope || null,
    code: diagnostic.code,
    severity: diagnostic.severity,
    message: diagnostic.message,
  };
  if (Array.isArray(diagnostic.remediation) && diagnostic.remediation.length > 0) {
    finding.remediation = diagnostic.remediation;
  }
  if (Array.isArray(diagnostic.affectedPaths) && diagnostic.affectedPaths.length > 0) {
    finding.affectedPaths = diagnostic.affectedPaths;
  }
  if (diagnostic.driftKind) {
    finding.driftKind = diagnostic.driftKind;
    finding.versionSources = diagnostic.versionSources;
    finding.actionOwner = 'consumer';
  }
  return finding;
}

function upgradeStep(surface, phase, { kind, command = null, summary }) {
  const hostSide = phase === 'host-side';
  const serialization = phase === 'project-sync' ? 'project-install-lock' : null;
  const notes = [summary];
  if (surface === 'codex-native') notes.push('The Codex native plugin is Experimental.');
  if (hostSide) notes.push('dhpk-install cannot run this host-side step.');
  if (serialization) notes.push('Run codex-sync and Cursor project changes serially. DHPK_INSTALL_LOCK_WAIT_SECONDS controls how long one can wait for the project install lock.');
  let expectedExit = null;
  if (!hostSide && command) {
    if (INSTALL_WRITE.test(command)) expectedExit = 0;
    // The AGY preview reports CHANGES_PENDING with exit 1 for an owned upgrade.
    else if (AGY_UPDATE_PREVIEW.test(command)) expectedExit = 1;
    else if (AGY_DISTRIBUTION_BUILD.test(command)) expectedExit = 0;
  }
  return {
    phase,
    surface,
    kind,
    command,
    summary: notes.join(' '),
    hostSide,
    expectedExit,
    serialization,
  };
}

/** Build an ordered preview from the observations and remediation in one status report. */
function buildUpgradePlan(statusReport) {
  return consumerVerifyReport(statusReport, { upgradePlan: true }).upgradePlan;
}

function planFromVerification(statusReport, violations, exitCode) {
  const { surfaces = {}, diagnostics = [], projectRoot } = statusReport;
  const upgradeFindings = diagnostics.filter(({ code }) => UPGRADE_DIAGNOSTIC_CODES.has(code));
  const blockedFindings = [...violations, ...upgradeFindings.filter(({ severity }) => severity === 'blocked')];
  const blockedSurfaces = new Set(blockedFindings.map(({ surface }) => surface ?? null));
  for (const surface of ALL_SURFACES) {
    if (surfaces[surface]?.state === 'BLOCKED') blockedSurfaces.add(surface);
  }
  const blockers = [...ALL_SURFACES, null].filter((surface) => blockedSurfaces.has(surface)).map((surface) => {
    const findings = blockedFindings.filter((finding) => (finding.surface ?? null) === surface);
    const remediation = surfaces[surface]?.remediation?.length
      ? surfaces[surface].remediation : findings.flatMap((finding) => finding.remediation || []);
    const codes = findings.filter((finding) => !finding.remediation?.length).map((finding) => finding.code);
    return { surface, remediation, ...(codes.length ? { codes } : {}) };
  });
  const steps = [];
  for (const phase of UPGRADE_PLAN_PHASES) {
    if (phase === 'verify' && steps.length > 0) {
      steps.push({
        phase,
        surface: null,
        kind: 'verify',
        command: `dhpk-install verify --project-root ${shellWord(projectRoot)}`,
        summary: 'Verify the consumer installation after the upgrade.',
        hostSide: false,
        expectedExit: 0,
        serialization: null,
      });
    }
    for (const surface of ALL_SURFACES) {
      if (UPGRADE_PHASE_BY_SURFACE[surface] !== phase || blockedSurfaces.has(surface)) continue;
      const entries = uniqueRemediation(upgradeFindings
        .filter((finding) => finding.surface === surface)
        .flatMap((finding) => finding.remediation || []));
      for (const entry of entries) {
        if (!STATUS_RECHECK.test(entry.command || '')) steps.push(upgradeStep(surface, phase, entry));
      }
    }
  }
  const blocked = blockedSurfaces.size > 0 || exitCode === 2 || (exitCode !== 0 && !upgradeFindings.length);
  return {
    verdict: blocked ? PLAN_BLOCKED : (upgradeFindings.length > 0 ? PLAN_CHANGES_PENDING : PLAN_READY),
    steps: steps.map((step, index) => ({ order: index + 1, ...step })),
    blockers,
  };
}

/**
 * Classify an all-surface inspectStatus report into dhpk.consumer-verify.v1.
 */
function consumerVerifyReport(statusReport, { expectProjectSurfaces = [], upgradePlan = false } = {}) {
  const expectedSet = new Set(expectProjectSurfaces);
  const upgradeRequired = [];
  const policyViolations = [];
  const optionalSurfacesAbsent = [];
  const expectedNotices = [];
  const pendingConsumerActions = [];
  const exemptCodes = new Set();
  const { source, projectRoot } = statusReport;
  const canonical = typeof source?.version === 'string' && source.version.trim().length > 0
    && projectIsSource(projectRoot, source.root);

  for (const diagnostic of statusReport.diagnostics || []) {
    const finding = toFinding(diagnostic);
    if (finding.severity === 'drift' && finding.surface === 'claude'
      && finding.code === 'VERSION_DRIFT' && finding.driftKind === 'REGISTRY_BEHIND_FOLDER') {
      pendingConsumerActions.push(finding);
      exemptCodes.add(finding.code);
    } else if (canonical && finding.severity === 'drift' && finding.scope === 'project'
      && ['codex-sync', 'cursor'].includes(finding.surface)
      && ['SURFACE_STALE', 'VERSION_DRIFT'].includes(finding.code)) {
      expectedNotices.push({ ...finding, expectedReason: 'CANONICAL_CHECKOUT' });
      exemptCodes.add(finding.code);
    } else if (UPGRADE_DIAGNOSTIC_CODES.has(diagnostic.code)) {
      upgradeRequired.push(finding);
    } else if (classifySeverity(diagnostic.severity).bucket === 'expectedNotices') {
      expectedNotices.push(finding);
    } else {
      policyViolations.push(finding);
    }
  }

  for (const surfaceName of expectProjectSurfaces) {
    const surfaceReport = statusReport.surfaces?.[surfaceName];
    const projectInstalled = Boolean(surfaceReport?.scopes?.project?.installed);
    if (!projectInstalled) {
      policyViolations.push({
        surface: surfaceName,
        scope: 'project',
        code: 'EXPECTED_PROJECT_SURFACE_ABSENT',
        severity: 'drift',
        message: `Expected project-scope installation for '${surfaceName}' is absent`,
      });
    }
  }

  const structuralSurfaces = {};
  for (const [name, surfaceReport] of Object.entries(statusReport.surfaces || {})) {
    structuralSurfaces[name] = {
      state: surfaceReport.state,
      installed: Boolean(surfaceReport.installed),
      projectInstalled: Boolean(surfaceReport.scopes?.project?.installed),
    };
    if (surfaceReport.state === 'ABSENT' && !expectedSet.has(name)) {
      optionalSurfacesAbsent.push({
        surface: name,
        state: surfaceReport.state,
      });
    }
  }

  const failingFindings = [...upgradeRequired, ...policyViolations];
  const hasBlocked = failingFindings.some((f) => classifySeverity(f.severity).exitEffect === 'blocked')
    || statusReport.summary?.verdict === 'BLOCKED';
  const hasDrift = failingFindings.some((f) => classifySeverity(f.severity).exitEffect === 'drift')
    || (statusReport.summary?.verdict === 'DRIFT'
      && (!exemptCodes.size || statusReport.summary.driftReasons?.some(code => !exemptCodes.has(code))));

  const exitCode = hasBlocked ? 2 : (hasDrift ? 1 : 0);
  const passingVerdict = statusReport.summary?.verdict === 'CURRENT' || statusReport.summary?.counts?.installed
    ? 'CURRENT' : 'ABSENT';
  const verdict = hasBlocked ? 'BLOCKED' : (hasDrift ? 'DRIFT' : passingVerdict);
  const blockedReasons = [...new Set(failingFindings.filter((f) => classifySeverity(f.severity).exitEffect === 'blocked').map((f) => f.code).filter(Boolean))];
  const driftReasons = [...new Set(failingFindings.filter((f) => classifySeverity(f.severity).exitEffect === 'drift').map((f) => f.code).filter(Boolean))];
  const reasonCodes = [...new Set([...blockedReasons, ...driftReasons])];

  return Object.freeze({
    schema: CONSUMER_VERIFY_SCHEMA,
    projectRoot: statusReport.projectRoot,
    strict: Boolean(statusReport.strict),
    offline: Boolean(statusReport.offline),
    expectProjectSurfaces: [...expectProjectSurfaces],
    source: statusReport.source,
    lifecycle: Object.freeze({ verdict: hasBlocked ? 'BLOCKED' : 'INSTALL_PASS' }),
    structural: Object.freeze({
      verdict,
      pass: exitCode === 0,
      surfaces: structuralSurfaces,
      reasonCodes,
      blockedReasons,
      driftReasons,
    }),
    classified: Object.freeze({
      upgradeRequired,
      policyViolations,
      optionalSurfacesAbsent,
      expectedNotices,
      ...(pendingConsumerActions.length ? { pendingConsumerActions } : {}),
    }),
    consumerProbe: 'NOT_RUN',
    mutation: Object.freeze({ performed: false }),
    ...(upgradePlan ? { upgradePlan: planFromVerification(statusReport, policyViolations, exitCode) } : {}),
    exitCode,
  });
}

function formatConsumerVerifyReport(report) {
  const lines = [];
  const sha = report.source?.commitSha ? report.source.commitSha.slice(0, 12) : 'unknown';
  lines.push(`dhpk-install verify verdict=${report.structural.verdict} pass=${report.structural.pass} consumerProbe=${report.consumerProbe} source=${report.source?.version || 'unknown'} (${sha}) project=${report.projectRoot}${report.offline ? ' [offline]' : ''}${report.strict ? ' [strict]' : ''}`);
  for (const [name, surface] of Object.entries(report.structural.surfaces || {})) {
    lines.push(`- ${name}: state=${surface.state} installed=${surface.installed} projectInstalled=${surface.projectInstalled}`);
  }
  const { upgradeRequired, policyViolations, optionalSurfacesAbsent, expectedNotices, pendingConsumerActions = [] } = report.classified;
  if (pendingConsumerActions.length > 0) {
    lines.push(`pendingConsumerActions (${pendingConsumerActions.length}):`);
    for (const item of pendingConsumerActions) lines.push(`  [${item.code}] (${item.surface}) ${item.message}`);
  }
  if (upgradeRequired.length > 0) {
    lines.push(`upgradeRequired (${upgradeRequired.length}):`);
    for (const item of upgradeRequired) lines.push(`  [${item.code}] (${item.surface}) ${item.message}`);
  }
  if (policyViolations.length > 0) {
    lines.push(`policyViolations (${policyViolations.length}):`);
    for (const item of policyViolations) lines.push(`  [${item.code}] (${item.surface}) ${item.message}`);
  }
  if (optionalSurfacesAbsent.length > 0) {
    lines.push(`optionalSurfacesAbsent (${optionalSurfacesAbsent.length}): ${optionalSurfacesAbsent.map((item) => item.surface).join(', ')}`);
  }
  if (expectedNotices.length > 0) {
    lines.push(`expectedNotices (${expectedNotices.length}):`);
    for (const item of expectedNotices) lines.push(`  [${item.code}]${item.expectedReason ? ` [${item.expectedReason}]` : ''} (${item.surface}) ${item.message}`);
  }
  if (report.upgradePlan) {
    const { verdict, steps, blockers } = report.upgradePlan;
    lines.push(`Upgrade plan: ${verdict}`);
    for (const { surface, remediation, codes } of blockers) {
      lines.push(`  Blocked: ${surface || 'installation'}${codes ? ' ' + codes.join(', ') : ''}`);
      for (const entry of remediation) {
        lines.push(`    ${entry.summary}`);
        if (entry.command) lines.push(`    ${entry.command}`);
      }
    }
    for (const step of steps) {
      const label = step.surface || step.kind;
      lines.push(`  ${step.order}. ${label}${step.hostSide ? ' [host-side]' : ''} — ${step.summary}`);
      if (step.command) lines.push(`     ${step.command}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

module.exports = {
  CONSUMER_VERIFY_SCHEMA,
  PROJECT_SURFACES,
  ALL_SURFACES,
  SEVERITY_CLASSIFICATION,
  UPGRADE_PLAN_PHASES,
  buildUpgradePlan,
  consumerVerifyReport,
  formatConsumerVerifyReport,
};
