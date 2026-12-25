'use strict';

// Consumer structural acceptance report builder (#1861).
// Classifies an existing all-surface inspectStatus report without running
// a second inspection or mutating install state.

const { PLAN_VERDICTS, shellWord, uniqueRemediation } = require('./plan-boundary-envelope');

const CONSUMER_VERIFY_SCHEMA = 'dhpk.consumer-verify.v1';
const PROJECT_SURFACES = Object.freeze(['claude']);
const ALL_SURFACES = Object.freeze(['claude', 'codex-native', 'agent-plugin', 'cursor', 'agy-plugin', 'grok']);
const UPGRADE_PLAN_PHASES = Object.freeze(['user-scope', 'host-side', 'verify']);
const UPGRADE_PHASE_BY_SURFACE = Object.freeze({
  cursor: 'user-scope',
  'agy-plugin': 'user-scope',
  claude: 'host-side',
  'codex-native': 'host-side',
  'agent-plugin': 'host-side',
  grok: 'host-side',
});
const [PLAN_READY, PLAN_CHANGES_PENDING, PLAN_BLOCKED] = PLAN_VERDICTS;
// The status command of the same surface only repeats the check; the status
// command of another surface is a step.
const STATUS_RECHECK = /^dhpk-install ([a-z-]+) status(?: |$)/;
const INSTALL_WRITE = /^(?:dhpk-install [a-z-]+|node (?:[^'\\\s]|'[^']*'|\\')+) (?:install|update|uninstall|rollback)(?: |$)/;
const UPGRADE_DIAGNOSTIC_CODES = new Set([
  'ASSET_RECEIPT_STALE',
  'VERSION_DRIFT',
  'CACHE_DRIFT',
  'SOURCE_MISMATCH',
  'LEGACY_MIGRATED_LINK',
  'RETIRED_ROUTE',
  'AGENTS_MISSING',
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

// The `cursor` CACHE_DRIFT notice asks for no upgrade: no dhpk command repairs it.
function isUpgradeFinding({ code, severity }) {
  return UPGRADE_DIAGNOSTIC_CODES.has(code) && !(code === 'CACHE_DRIFT' && severity === 'notice');
}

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
  const notes = [summary];
  if (surface === 'codex-native') notes.push('The Codex native plugin is Experimental.');
  if (hostSide) notes.push('dhpk-install cannot run this host-side step.');
  const expectedExit = !hostSide && command && INSTALL_WRITE.test(command) ? 0 : null;
  return {
    phase,
    surface,
    kind,
    command,
    summary: notes.join(' '),
    hostSide,
    expectedExit,
    serialization: null,
  };
}

/** Build an ordered preview from the observations and remediation in one status report. */
function buildUpgradePlan(statusReport) {
  return consumerVerifyReport(statusReport, { upgradePlan: true }).upgradePlan;
}

function planFromVerification(statusReport, violations, exitCode) {
  const { surfaces = {}, diagnostics = [], projectRoot } = statusReport;
  const upgradeFindings = diagnostics.filter(isUpgradeFinding);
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
        if (STATUS_RECHECK.exec(entry.command || '')?.[1] !== surface) steps.push(upgradeStep(surface, phase, entry));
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

  for (const diagnostic of statusReport.diagnostics || []) {
    const finding = toFinding(diagnostic);
    if (finding.severity === 'drift' && finding.surface === 'claude'
      && finding.code === 'VERSION_DRIFT' && finding.driftKind === 'REGISTRY_BEHIND_FOLDER') {
      pendingConsumerActions.push(finding);
      exemptCodes.add(finding.code);
    } else if (isUpgradeFinding(diagnostic)) {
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
  for (const { surface, status, reasonCode } of report.consumerProbeSurfaces || []) {
    if (status !== 'PASS') lines.push(`  ${surface}: ${status} [${reasonCode}]`);
  }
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
  PROJECT_SURFACES,
  ALL_SURFACES,
  SEVERITY_CLASSIFICATION,
  UPGRADE_PLAN_PHASES,
  buildUpgradePlan,
  consumerVerifyReport,
  formatConsumerVerifyReport,
};
