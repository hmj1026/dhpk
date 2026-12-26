'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sha256Hex } = require('./content-fingerprint');
const { verifySimplificationPassReport } = require('./simplification-pass');

const REPORT_PLACEHOLDER = '<REPLACE>';
const FAILURE_MODE_TAGS = Object.freeze(['absent', 'invalid', 'unavailable', 'untrusted']);
const LOCAL_SCOPES = Object.freeze(['full', 'related', 'validators']);
const UNRECORDED_COMMAND = 'not recorded; see local.log';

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

const REVIEW_ROUND_CAP = 2;

function expectedRoundHeader(round, issue, branch, sha) {
  return `Round ${round} of ${REVIEW_ROUND_CAP} · #${issue} · ${branch} · ${sha}`;
}

function parseRoundReport(report, { round, last, requireHead, branch, issues, head, label }) {
  const lines = report.split(/\r?\n/);
  const expected = expectedRoundHeader(round, issues[0] || '<issue>', branch, head);
  requireGate(/^Verdict: (APPROVE|CHANGES REQUESTED)$/.test(lines[0]),
    `${label}: invalid verdict; write Verdict: APPROVE or Verdict: CHANGES REQUESTED`);
  const header = lines[1] === '' ? lines[2] : lines[1];
  const match = /^Round (\d+) of (\d+) · #([1-9]\d*) · (\S+) · ([a-f0-9]{40})$/.exec(header);
  requireGate(match && match[1] === String(round) && match[2] === String(REVIEW_ROUND_CAP),
    `${label}: invalid round header or sha; write ${expected}`);
  requireGate(match[4] === branch, `${label}: branch mismatch; write ${expected}`);
  requireGate(!issues.length || issues.includes(match[3]), `${label}: issue mismatch; write ${expected}`);
  if (last) {
    requireGate(lines[0] === 'Verdict: APPROVE', `${label}: last verdict must be APPROVE; write Verdict: APPROVE`);
  }
  if (last || requireHead) {
    requireGate(match[5] === head, `${label}: sha differs from head; write ${expected}`);
  }
  const placeholderLine = lines.findIndex((line) => line.includes(REPORT_PLACEHOLDER));
  requireGate(placeholderLine < 0, `${label}: line ${placeholderLine + 1} still contains placeholder ${REPORT_PLACEHOLDER}`);
  return lines;
}

function criteriaFromRound1(lines) {
  const start = lines.findIndex((line) => line.trim() === '## Criteria');
  requireGate(start >= 0, 'review round 1 missing ## Criteria; write ## Criteria');
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{1,2}\s/.test(line));
  return rest.slice(0, end < 0 ? rest.length : end).map((line) =>
    line.trim().replace(/^[-*]\s+/, '').replace(/^\[[ xX]\]\s+/, '').toLowerCase());
}

function reviewRounds(review, opts, branch, issues) {
  const { rounds } = review;
  requireGate(Array.isArray(rounds) && rounds.length, 'review: evidence v2 requires review.rounds');
  requireGate(rounds.length <= REVIEW_ROUND_CAP,
    `review: ${rounds.length} rounds exceed the cap of ${REVIEW_ROUND_CAP}; narrow or redesign the target`);
  const directory = fs.realpathSync(path.dirname(path.resolve(opts['--evidence'])));
  if (review.reportPath !== undefined) readReport(directory, review.reportPath, 'review');
  const reports = rounds.map((entry, index) => {
    const round = index + 1;
    const label = `review round ${round}`;
    requireGate(entry?.round === round, `${label}: missing or out-of-order round number`);
    const report = readReport(directory, entry.reportPath, label);
    return parseRoundReport(report, {
      round, last: round === rounds.length, requireHead: false, branch, issues, head: opts['--head'], label,
    });
  });
  return criteriaFromRound1(reports[0]);
}

function briefExemptions(body) {
  const lines = body.split(/\r?\n/).filter((line) => /^\s*Brief-exempt\b/i.test(line));
  return lines.map((line) => {
    const match = /^\s*Brief-exempt:\s*(.+?)\s+\(expires (\d{4}-\d{2}-\d{2})\)\s*$/i.exec(line);
    requireGate(match !== null && match[1].trim() !== '', `malformed Brief-exempt line: ${line.trim()}`);
    const expires = new Date(`${match[2]}T00:00:00.000Z`);
    requireGate(Number.isFinite(expires.getTime()) && expires.toISOString().slice(0, 10) === match[2],
      `malformed Brief-exempt expiration date: ${line.trim()}`);
    const today = new Date().toISOString().slice(0, 10);
    requireGate(match[2] > today, `expired Brief-exempt line: ${line.trim()}`);
    return line.trim();
  });
}

function withoutInlineCode(text) {
  // Index equal-length runs once so unmatched openers never rescan the suffix.
  const runs = [...text.matchAll(/`+/g)];
  const next = new Map();
  const pairs = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const width = runs[i][0].length;
    pairs[i] = next.get(width);
    next.set(width, i);
  }
  const parts = [];
  let start = 0;
  for (let i = 0; i < runs.length; i++) {
    if (pairs[i] === undefined) continue;
    parts.push(text.slice(start, runs[i].index));
    i = pairs[i];
    start = runs[i].index + runs[i][0].length;
  }
  parts.push(text.slice(start));
  // Keep fragments separate so removing code cannot assemble a new reference.
  return parts.join('\n');
}

function* proseLines(body) {
  let fence;
  let paragraph = [];
  for (const line of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
          /^[ \t]*$/.test(line.slice(marker[0].length))) fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === '~' || !line.slice(marker[0].length).includes('`'))) {
      fence = marker[1];
    } else if (line.trim()) {
      paragraph.push(line);
      continue;
    }
    yield* withoutInlineCode(paragraph.join('\n')).split('\n');
    paragraph = [];
  }
  yield* withoutInlineCode(paragraph.join('\n')).split('\n');
}

function closingIssues(body, repo, branch) {
  const issues = new Set();
  const branchIssue = /^[a-z]+\/([1-9][0-9]*)-/.exec(branch);
  if (branchIssue) issues.add(branchIssue[1]);
  const closing = /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\b\s*:?\s*/gi;
  const reference = /(?:([\w.-]+\/[\w.-]+))?#([+-]?\w+)/y;
  const separator = /\s*(?:,\s*(?:and\s+)?|and\s+)/iy;
  for (const line of proseLines(body)) {
    for (const keyword of line.matchAll(closing)) {
      reference.lastIndex = keyword.index + keyword[0].length;
      let match;
      while ((match = reference.exec(line))) {
        const [, target, issue] = match;
        if ((!target || target.toLowerCase() === repo.toLowerCase()) && /^[1-9][0-9]*$/.test(issue)) {
          issues.add(issue);
        }
        separator.lastIndex = reference.lastIndex;
        if (!separator.test(line)) break;
        reference.lastIndex = separator.lastIndex;
      }
    }
  }
  for (const issue of issues) {
    requireGate(Number.isSafeInteger(Number(issue)),
      `invalid Closes issue number: ${issue}`);
  }
  return [...issues];
}

function requireCoverage(lines, open, issue) {
  const remaining = [...lines];
  function consume(item, matches) {
    const index = remaining.findIndex(matches);
    requireGate(index >= 0, `review round 1 has no Criteria line for ${item} of issue ${issue}`);
    remaining.splice(index, 1);
  }
  [...open].forEach((text, index) => {
    const item = `AC${index + 1}`;
    const marker = new RegExp(`^${item}\\b`, 'i');
    consume(item, (line) => marker.test(line) || (line.startsWith(text) && !/\w/.test(line.slice(text.length, text.length + 1))));
  });
  for (const tag of FAILURE_MODE_TAGS) {
    consume(tag, (line) => new RegExp(`^${tag}\\b`).test(line));
  }
}

function requirePassingBriefs(issues, lines, openCriteria) {
  for (const issue of issues) requireCoverage(lines, openCriteria(issue), issue);
}

function pullBriefStatus(pull) {
  const branch = pull.head?.ref;
  requireGate(nonempty(branch), 'PR head branch unavailable');
  const exemptBranch = /^(?:release|sync|dependabot)\//.test(branch) || branch === 'sync-develop';
  const exemptions = !exemptBranch && typeof pull.body === 'string' ? briefExemptions(pull.body) : [];
  return { branch, exemptions, legacy: exemptBranch || exemptions.length > 0 };
}

// Owner suites whose existing lines the diff deletes or changes; additions alone need no contract.
function journeyContractSuites(suites, numstat) {
  return numstat.filter((entry) => suites.includes(entry.path) && (entry.deleted || entry.binary))
    .map((entry) => entry.path);
}

function hasJourneyContract(body) {
  return /^Journey contract:[^\S\r\n]*\S/m.test(body);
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
  verifyLocalLog('local.log', evidencePath, head, scope || 'full');

  const pull = deps.pullFor({ '--repo': repo, '--pr': pr });
  requireGate(pull && typeof pull === 'object', 'PR must be OPEN targeting develop');
  const { branch, legacy } = pullBriefStatus(pull);
  requireGate(!legacy,
    'schema v1 is not supported by --write-evidence (release, sync, Dependabot, and Brief-exempt PRs use v1)');
  requireGate(pull.number === Number(pr) && pull.state === 'open' && pull.merged === false &&
    pull.base?.ref === 'develop', 'PR must be OPEN targeting develop');
  requireGate(pull.head?.sha === head, 'PR head SHA changed');
  requireGate(typeof pull.body === 'string', 'PR body is not a string');
  requireGate(typeof pull.title === 'string' && nonempty(pull.title), 'PR title is not a non-empty string');

  const issues = closingIssues(pull.body, repo, branch);
  requireGate(issues.length > 0,
    `PR ${pull.number} names no issue in its branch or body; name the branch <type>/<issue>-<slug> or add a Brief-exempt line`);

  const rounds = [{ round: 1, reportPath: 'review-r1.md' }];
  if (filePresent(directory, 'review-r2.md')) rounds.push({ round: 2, reportPath: 'review-r2.md' });
  const criteriaLines = reviewRounds({ rounds }, { '--evidence': evidencePath, '--head': head }, branch, issues);
  requirePassingBriefs(issues, criteriaLines, deps.openCriteria);

  let simplificationPass;
  if (filePresent(directory, 'simplify.md')) {
    verifySimplificationPassReport(
      readReport(directory, 'simplify.md', 'simplificationPass'),
      { branch, head, prBody: pull.body },
    );
    simplificationPass = { headSha: head, reportPath: 'simplify.md' };
  }

  const evidence = buildEvidence({
    head,
    command: UNRECORDED_COMMAND,
    scope,
    reviewers,
    rounds,
    metadata: { title: pull.title, bodySha256: sha256Hex(pull.body) },
    simplificationPass,
  });
  writeJsonAtomic(directory, 'evidence.json', evidence);
  return evidencePath;
}

module.exports = {
  REPORT_PLACEHOLDER, LOCAL_SCOPES,
  requireGate, nonempty, verifyLocalLog, readReport,
  buildReportTemplate, generateEvidence,
  REVIEW_ROUND_CAP, expectedRoundHeader, parseRoundReport, criteriaFromRound1, reviewRounds,
  closingIssues, pullBriefStatus, requirePassingBriefs, journeyContractSuites, hasJourneyContract,
};
