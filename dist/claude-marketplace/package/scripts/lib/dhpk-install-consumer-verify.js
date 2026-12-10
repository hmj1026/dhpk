'use strict';

// Consumer structural acceptance report builder (#1861).
// Classifies an existing all-surface inspectStatus report without running
// a second inspection or mutating install state.

const CONSUMER_VERIFY_SCHEMA = 'dhpk.consumer-verify.v1';
const PROJECT_SURFACES = Object.freeze(['claude', 'codex-sync', 'agent-plugin', 'cursor']);
const UPGRADE_DIAGNOSTIC_CODES = new Set([
  'SURFACE_STALE',
  'ASSET_RECEIPT_STALE',
  'VERSION_DRIFT',
  'CACHE_DRIFT',
  'SOURCE_MISMATCH',
  'LEGACY_MIGRATED_LINK',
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
  return finding;
}

/**
 * Classify an all-surface inspectStatus report into dhpk.consumer-verify.v1.
 */
function consumerVerifyReport(statusReport, { expectProjectSurfaces = [] } = {}) {
  const expectedSet = new Set(expectProjectSurfaces);
  const upgradeRequired = [];
  const policyViolations = [];
  const optionalSurfacesAbsent = [];
  const expectedNotices = [];

  for (const diagnostic of statusReport.diagnostics || []) {
    const finding = toFinding(diagnostic);
    if (UPGRADE_DIAGNOSTIC_CODES.has(diagnostic.code)) {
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
    || statusReport.summary?.verdict === 'DRIFT';

  const exitCode = hasBlocked ? 2 : (hasDrift ? 1 : 0);
  const verdict = hasBlocked ? 'BLOCKED' : (hasDrift ? 'DRIFT' : (statusReport.summary?.verdict || 'ABSENT'));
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
    }),
    consumerProbe: 'NOT_RUN',
    mutation: Object.freeze({ performed: false }),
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
  const { upgradeRequired, policyViolations, optionalSurfacesAbsent, expectedNotices } = report.classified;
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
    for (const item of expectedNotices) lines.push(`  [${item.code}] (${item.surface}) ${item.message}`);
  }
  return `${lines.join('\n')}\n`;
}

module.exports = {
  CONSUMER_VERIFY_SCHEMA,
  PROJECT_SURFACES,
  SEVERITY_CLASSIFICATION,
  consumerVerifyReport,
  formatConsumerVerifyReport,
};
