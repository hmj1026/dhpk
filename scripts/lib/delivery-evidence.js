'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPORT_PLACEHOLDER = '<REPLACE>';
const FAILURE_MODE_TAGS = Object.freeze(['absent', 'invalid', 'unavailable', 'untrusted']);
const LOCAL_SCOPES = Object.freeze(['full', 'related', 'validators']);
const SCOPE_COMMANDS = Object.freeze({
  full: 'DHPK_TEST_JOBS=2 npm test',
  related: 'node tests/run-all.js $(node scripts/maintainer/related-tests.js --base origin/develop)',
  validators: 'npm run validate',
});

function requireGate(condition, message) {
  if (!condition) throw new Error(message);
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Binds the log to the head commit (#1826): the runner (or the chaining command) prints
// "HEAD: <sha>" or "HEAD: <sha> (dirty)"; any HEAD: line that is not exactly one of those blocks.
// Only raw lines with HEAD: at column 0 count; an indented one (nested test output) is ignored.
function requireLogHead(lines, expectedHead, resolved) {
  const headLines = lines.filter((line) => line.startsWith('HEAD:'));
  requireGate(headLines.length > 0,
    `local log has no HEAD: line: ${resolved}; the log must print "HEAD: <sha>" from a clean tree (e.g. echo "HEAD: $(git rev-parse HEAD)")`);
  for (const line of headLines) {
    const match = /^HEAD: ([a-f0-9]{40})( \(dirty\))?$/.exec(line);
    requireGate(match !== null, `local log has an unparsable HEAD: line: ${resolved}: ${line}`);
    requireGate(match[1] === expectedHead,
      `local log HEAD ${match[1]} does not match the expected head ${expectedHead}: ${resolved}; rerun the tests on the expected head`);
    requireGate(match[2] === undefined, `local log was produced from a dirty tree: ${resolved}: ${line}; commit first, then rerun the tests`);
  }
}

function verifyLocalLog(logPath, evidencePath, expectedHead, scope = 'full') {
  const resolved = path.resolve(path.dirname(path.resolve(evidencePath)), logPath);
  let contents;
  try {
    requireGate(fs.statSync(resolved).isFile(), 'local log is not a file');
    contents = fs.readFileSync(resolved, 'utf8');
  } catch {
    throw new Error(`invalid local log pointer: ${resolved}`);
  }

  const lines = contents.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const failure = lines.find((line) => /^FAIL: \d+\/\d+ test file\(s\) failed(?:: .+)?$/.test(line) ||
    line === 'VERDICT: FAIL' || line.startsWith('VERDICT: FAIL | '));
  if (failure) throw new Error(`local log reports failure: ${resolved}: ${failure}`);

  const summary = lines.at(-1) || '<empty>';
  const fullSuitePass = /^PASS: ([1-9]\d*)\/\1 test file\(s\) passed$/.test(summary);
  const verdictPass = /^VERDICT: PASS(?: \| .+)?$/.test(summary);
  requireGate(fullSuitePass || verdictPass, `local log has no recognized success summary: ${resolved}: ${summary}`);
  requireGate(scope !== 'related' || fullSuitePass,
    `local scope "related" requires a "PASS: N/N test file(s) passed" summary, not "VERDICT: PASS": ${resolved}: ${summary}`);
  requireGate(scope !== 'validators' || summary === 'VERDICT: PASS | npm run validate',
    `local scope "validators" requires the summary "VERDICT: PASS | npm run validate": ${resolved}: ${summary}`);
  requireLogHead(contents.split(/\r?\n/), expectedHead, resolved);
}

function readReport(directory, file, label) {
  requireGate(nonempty(file), `${label}: missing reportPath`);
  let resolved;
  try { resolved = fs.realpathSync(path.resolve(directory, file)); }
  catch { throw new Error(`${label}: missing reportPath ${file}`); }
  const relative = path.relative(directory, resolved);
  requireGate(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
    `${label}: reportPath outside evidence directory`);
  try {
    if (fs.statSync(resolved).isFile()) {
      const report = fs.readFileSync(resolved, 'utf8');
      if (report.trim()) return report;
    }
  } catch { /* Report the same invalid pointer for unreadable and empty reports. */ }
  throw new Error(`invalid evidence pointer: ${label} reportPath ${file}`);
}

function buildReportTemplate({ round, roundHeader, openCriteria = [] }) {
  const lines = [
    'Verdict: APPROVE | CHANGES REQUESTED',
    roundHeader,
    '',
    '## Findings',
    '',
    `- ${REPORT_PLACEHOLDER}`,
    '',
  ];
  if (round === 1) {
    lines.push('## Criteria', '');
    openCriteria.forEach((text, index) => {
      const clean = String(text).replace(/\r?\n/g, ' ').trim();
      lines.push(`- AC${index + 1} ${REPORT_PLACEHOLDER} — ${clean}`);
    });
    for (const tag of FAILURE_MODE_TAGS) lines.push(`- ${tag} ${REPORT_PLACEHOLDER}`);
  } else {
    lines.push('## Fixes', '', `- ${REPORT_PLACEHOLDER}`);
  }
  return `${lines.join('\n')}\n`;
}

function buildEvidence({ head, command, scope, reviewers, rounds, metadata, simplificationPass }) {
  return {
    schema: 'dhpk.delivery-evidence.v2',
    headSha: head,
    local: {
      headSha: head,
      status: 'PASS',
      command,
      logPath: 'local.log',
      ...(scope === undefined ? {} : { scope }),
    },
    review: {
      headSha: head,
      status: 'APPROVE',
      reviewers,
      rounds,
    },
    metadata,
    ...(simplificationPass === undefined ? {} : { simplificationPass }),
  };
}

function writeJsonAtomic(directory, filename, value) {
  const target = path.join(directory, filename);
  const tmp = path.join(directory, `.${filename}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const content = `${JSON.stringify(value, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

function filePresent(directory, name) {
  try {
    fs.lstatSync(path.join(directory, name));
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function resolveDirectory(rawDir) {
  try {
    requireGate(fs.statSync(rawDir).isDirectory(), 'not a directory');
    return fs.realpathSync(rawDir);
  } catch {
    throw new Error(`invalid evidence directory: ${rawDir}`);
  }
}

function generateEvidence({ dir, repo, pr, head, reviewers, scope, deps }) {
  const directory = resolveDirectory(dir);
  const evidencePath = path.join(directory, 'evidence.json');
  const resolvedScope = scope || 'full';
  verifyLocalLog('local.log', evidencePath, head, resolvedScope);

  const pull = deps.pullFor({ '--repo': repo, '--pr': pr });
  requireGate(pull?.number === Number(pr) && pull.state === 'open' && pull.merged === false &&
    pull.base?.ref === 'develop', 'PR must be OPEN targeting develop');
  requireGate(pull.head?.sha === head, 'PR head SHA changed');
  requireGate(typeof pull.body === 'string', 'PR body is not a string');
  requireGate(typeof pull.title === 'string' && nonempty(pull.title), 'PR title is not a non-empty string');

  const { branch, legacy } = deps.pullBriefStatus(pull);
  requireGate(!legacy,
    'schema v1 is not supported by --write-evidence (release, sync, Dependabot, and Brief-exempt PRs use v1)');

  const issues = deps.closingIssues(pull.body, repo, branch);
  requireGate(issues.length > 0,
    `PR ${pull.number} names no issue in its branch or body; name the branch <type>/<issue>-<slug> or add a Brief-exempt line`);

  const rounds = [{ round: 1, reportPath: 'review-r1.md' }];
  if (filePresent(directory, 'review-r2.md')) rounds.push({ round: 2, reportPath: 'review-r2.md' });
  const criteriaLines = deps.reviewRounds({ rounds }, { '--evidence': evidencePath, '--head': head }, branch, issues);
  deps.requirePassingBriefs(repo, issues, criteriaLines);

  let simplificationPass;
  if (filePresent(directory, 'simplify.md')) {
    deps.verifySimplificationPassReport(
      readReport(directory, 'simplify.md', 'simplificationPass'),
      { branch, head, prBody: pull.body },
    );
    simplificationPass = { headSha: head, reportPath: 'simplify.md' };
  }

  const evidence = buildEvidence({
    head,
    command: SCOPE_COMMANDS[resolvedScope],
    scope,
    reviewers,
    rounds,
    metadata: { title: pull.title, bodySha256: deps.sha256Hex(pull.body) },
    simplificationPass,
  });
  writeJsonAtomic(directory, 'evidence.json', evidence);
  return evidencePath;
}

module.exports = {
  REPORT_PLACEHOLDER, FAILURE_MODE_TAGS, LOCAL_SCOPES, SCOPE_COMMANDS,
  requireGate, nonempty, verifyLocalLog, readReport,
  buildReportTemplate, buildEvidence, writeJsonAtomic, generateEvidence,
};
