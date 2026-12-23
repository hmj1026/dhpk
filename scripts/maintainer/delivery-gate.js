'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { sha256Hex } = require('../lib/content-fingerprint');
const { createCiPlan } = require('../lib/ci-plan');
const {
  SIMPLIFICATION_PASS_MIN_LINES, SIMPLIFICATION_PASS_MIN_SOURCE_FILES,
  parseNumstat, simplificationPassRequired, verifySimplificationPassReport,
} = require('../lib/simplification-pass');
const { ciRunForHead, ghAdapter } = require('../lib/ci-evidence');
const {
  REPORT_PLACEHOLDER, FAILURE_MODE_TAGS, LOCAL_SCOPES,
  requireGate, nonempty, verifyLocalLog, readReport,
  buildReportTemplate, generateEvidence,
} = require('../lib/delivery-evidence');
const { ghSync } = require('../lib/gh');

const HELP = `usage: node scripts/maintainer/delivery-gate.js --repo <owner/name> --pr <number> --print-metadata
       node scripts/maintainer/delivery-gate.js --repo <owner/name> --pr <number> --head <40-hex sha> --evidence <evidence.json> [--execute]
       node scripts/maintainer/delivery-gate.js --repo <owner/name> --check-report <file> --round <k> --issue <n> --branch <name> --head <40-hex sha>
       node scripts/maintainer/delivery-gate.js --check-simplification <file> --branch <name> --head <40-hex sha> [--pr-body <file>]
       node scripts/maintainer/delivery-gate.js --print-report-template --repo <owner/name> --round <k> --issue <n> --branch <name> --head <40-hex sha>
       node scripts/maintainer/delivery-gate.js --write-evidence <dir> --repo <owner/name> --pr <number> --head <40-hex sha> --reviewers <a,b> [--scope full|related|validators]

Verifies a PR against delivery evidence and hosted checks. Read-only unless --execute is given,
which merges the exact head after a second validation.
--check-report validates one review round report with the same parser as a full gate run.
It performs no merge and no PR lookup. Round 1 also checks coverage against the issue's effective Agent Brief.
--check-simplification validates a Simplification Pass report offline with no PR lookup.
Without --pr-body, behavior change findings are checked against an empty PR body.
--print-report-template prints a review report template with ${REPORT_PLACEHOLDER} placeholder text;
a report that still contains the placeholder text is refused by --check-report and the gate, also when a finding quotes it.
Read-only validation accepts draft PRs and reports their status; --execute requires a nondraft PR.
Except for release, sync and Dependabot PRs, name at least one issue via <type>/<issue>-<slug> or a closing keyword.
Require a trusted Agent Brief that passes check-agent-brief.js for the branch issue and every issue a closing keyword names.
An unexpired "Brief-exempt: <reason> (expires YYYY-MM-DD)" line in the PR body waives this check and is printed.
Use --print-metadata to emit the PR title and body digest JSON for delivery evidence; bodySha256 is
the SHA-256 of the PR body exactly as the REST API returns it, with no added newline.
Validation first blocks when this script, scripts/lib/content-fingerprint.js, scripts/lib/bounded-filesystem.js,
scripts/lib/ci-plan.js, scripts/lib/ci-evidence.js, scripts/lib/ci-runner-recovery.js, scripts/lib/simplification-pass.js, or scripts/lib/delivery-evidence.js differs from the PR base branch on GitHub;
run the gate from a checkout synced with the base branch (a PR that edits the gate or the planner is gated from such a checkout).

Flags:
  --repo      GitHub owner/name
  --pr        PR number
  --head      Expected PR head SHA (40 lowercase hex characters)
  --evidence  Path to the evidence JSON file
  --execute   Merge with --match-head-commit after validation (default: read-only). After a confirmed merge,
              delete the remote head branch unless it is in another repository, moved, the base of an open PR,
              or named main, develop, release/*, hotfix/* or sync/*; a failure there only warns
  --print-metadata  Print {title, bodySha256} from the PR REST response (no --head or --evidence)
  --print-report-template  Print a review report template for --round (1 or 2) to stdout
  --write-evidence  Validate local.log, reports, and head, then write <dir>/evidence.json (v2 only)
  --reviewers Comma-separated reviewer names for --write-evidence
  --scope     Local run scope for --write-evidence: full, related, or validators
  --check-report  Path to one review round report to validate offline
  --check-simplification  Path to one Simplification Pass report to validate offline
  --pr-body   Path to the PR body text used for behavior change findings
  --round     Review round number for --check-report or --print-report-template (1 or 2)
  --issue     Issue number for --check-report or --print-report-template
  --branch    PR head branch name for --check-report or --print-report-template
  --help      Print this help and exit 0

Evidence schema "dhpk.delivery-evidence.v2" (JSON object), every headSha equals --head:
  schema    "dhpk.delivery-evidence.v2"
  headSha   head SHA
  local     {headSha, status: "PASS", command, logPath, scope?: "full" | "related" | "validators"}
  review    {headSha, status: "APPROVE", reviewers: [non-empty strings], rounds: [{round, reportPath}]}
  Supply 1 or 2 rounds under the evidence directory. Round 1 covers brief criteria and failure modes
  under ## Criteria. The last verdict must be APPROVE at head. Release, sync and Brief-exempt PRs
  retain "dhpk.delivery-evidence.v1" with review.reportPath instead of rounds.
  metadata  {title, bodySha256: 64 hex characters}
  simplificationPass  {headSha, reportPath}, optional below the threshold, required at or above it (v2 only)
  Journey contract: add a non-empty line with this prefix when deleting or changing existing lines in a
  suite listed in scripts/maintainer/journeys.json or removing the suite. Additions alone are exempt.
  Simplification Pass: the gate computes git diff --numstat --find-renames <base.sha>...<head> in its own checkout, ignores
  prose and generated-projection paths, and requires simplificationPass when at least one source file (not under tests/)
  remains and the remaining changed lines (tests/ included) total ${SIMPLIFICATION_PASS_MIN_LINES} or more
  (SIMPLIFICATION_PASS_MIN_LINES = ${SIMPLIFICATION_PASS_MIN_LINES}), or ${SIMPLIFICATION_PASS_MIN_SOURCE_FILES} or more distinct source files
  (SIMPLIFICATION_PASS_MIN_SOURCE_FILES = ${SIMPLIFICATION_PASS_MIN_SOURCE_FILES}); a binary path counts as one source file and requires it.
  headSha must equal --head. The report (under the evidence directory) is the skills/code-simplify output: first line
  "Simplification pass: PASS", header "Simplification pass · <branch> · <sha>", ## Angles with Reuse, Simplification,
  Efficiency and Altitude each "reviewed", a ### Skipped list whose bullets carry "Reason: behavior change | out of scope |
  false positive" (each behavior change summary must appear in the PR body), and a "Final: PASS" line. When the base or
  head commit is missing locally, run: git fetch origin pull/<number>/head
  local.logPath's last nonempty line must be exactly "PASS: N/N test file(s) passed" (N >= 1, both counts equal)
  or "VERDICT: PASS", which may be followed by " | <path>". Any "FAIL: ..." test summary or "VERDICT: FAIL" blocks.
  Partial or skipped-run PASS summaries are not accepted. Paths are resolved relative to the evidence file.
  With either summary form, the log must also contain at least one "HEAD: <40-hex sha>" line; every such line
  must carry --head, and none may end with " (dirty)". tests/run-all.js prints it; a VERDICT: PASS chain prints
  it itself from a clean tree (echo "HEAD: $(git rev-parse HEAD)"). An unparsable HEAD: line blocks.
  local.scope: "full" (default when absent) needs a full local run as described above. "related" accepts a run of the
  related test files only (pass the files as arguments, because run-all.js ignores stdin:
  node tests/run-all.js $(node scripts/maintainer/related-tests.js --base origin/develop)):
  its log must end in "PASS: N/N test file(s) passed" (not "VERDICT: PASS") and carry the head SHA. "validators" accepts
  validators only: its log must carry the head SHA and end in exactly "VERDICT: PASS | npm run validate", for example
  { echo "HEAD: $(git rev-parse HEAD)"; npm run validate && echo "VERDICT: PASS | npm run validate"; } > local.log
  For "related" and "validators" the gate also requires the latest successful "CI" workflow run at --head, in its latest
  attempt, to have published the artifact dhpk-ci-plan-<run_id>-<run_attempt> whose identities.headSha equals --head and
  whose plan mode is "full" ("related") or "light" ("validators"). The gate then computes the mode again from the PR's
  base-to-head paths with its own checkout, through scripts/lib/ci-plan.js and the PR head tree in this repository's object
  store (fetch it first: git fetch origin pull/<number>/head), and blocks unless that mode equals the artifact's. The
  planner code of the PR is never used. Any other mode, an unknown scope, a missing or unreadable artifact, or a failed
  API call blocks.

Exit codes:
  0  PASS (read-only validation, or merge confirmed)
  2  BLOCKED (bad arguments, invalid evidence, failed gate; message on stderr)
  3  operational failure (GitHub issue comment lookup failed; message on stderr)`;

function requireReportIdentity(result) {
  requireGate(/^[1-9][0-9]*$/.test(result['--round']) && Number(result['--round']) <= REVIEW_ROUND_CAP, 'invalid round');
  requireGate(/^[1-9][0-9]*$/.test(result['--issue']), 'invalid issue');
  requireGate(nonempty(result['--branch']), 'invalid branch');
  requireGate(/^[a-f0-9]{40}$/.test(result['--head']), 'invalid head SHA');
}

function parseWriteEvidenceOptions(result) {
  requireGate(!result['--execute'] && !Object.hasOwn(result, '--evidence'),
    '--write-evidence cannot be combined with --execute or --evidence');
  requireGate(typeof result['--write-evidence'] === 'string' && result['--write-evidence'].length > 0, 'missing --write-evidence');
  requireGate(typeof result['--reviewers'] === 'string', 'missing --reviewers');
  const reviewers = result['--reviewers'].split(',').map((name) => name.trim());
  requireGate(reviewers.length > 0 && reviewers.every(nonempty), 'invalid --reviewers');
  requireGate(!Object.hasOwn(result, '--scope') || LOCAL_SCOPES.includes(result['--scope']),
    `unknown local scope ${JSON.stringify(result['--scope'])}; expected "full", "related" or "validators"`);
  result.reviewers = reviewers;
  return result;
}

function options(argv) {
  const result = {};
  const allowed = ['--repo', '--pr', '--head', '--evidence', '--execute', '--print-metadata',
    '--check-report', '--check-simplification', '--pr-body', '--print-report-template', '--round', '--issue', '--branch',
    '--write-evidence', '--reviewers', '--scope'];
  const flags = ['--execute', '--print-metadata', '--print-report-template'];
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    requireGate(allowed.includes(key), 'unknown argument');
    requireGate(!Object.hasOwn(result, key), 'duplicate argument');
    result[key] = flags.includes(key) ? true : argv[++i];
    if (argv.includes('--check-simplification')) {
      requireGate(result[key] !== undefined && !allowed.includes(result[key]), `${key} requires a value`);
    }
    requireGate(result[key] !== undefined, 'missing argument value');
  }
  if (Object.hasOwn(result, '--check-simplification') || Object.hasOwn(result, '--pr-body')) {
    requireGate(Object.hasOwn(result, '--check-simplification'), '--pr-body requires --check-simplification');
    requireGate(!['--repo', '--pr', '--evidence', '--execute', '--print-metadata', '--check-report',
      '--print-report-template', '--round', '--issue', '--write-evidence', '--reviewers', '--scope']
      .some((key) => Object.hasOwn(result, key)),
    '--check-simplification cannot be combined with PR or evidence options');
    requireGate(nonempty(result['--check-simplification']), 'missing --check-simplification');
    requireGate(nonempty(result['--branch']), 'missing --branch');
    requireGate(nonempty(result['--head']), 'missing --head');
    requireGate(/^[a-f0-9]{40}$/.test(result['--head']), 'invalid head SHA');
    requireGate(!Object.hasOwn(result, '--pr-body') || nonempty(result['--pr-body']), 'missing --pr-body');
    return result;
  }
  requireGate(/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(result['--repo']), 'invalid repo');
  if (Object.hasOwn(result, '--check-report') || result['--print-report-template']) {
    requireGate(!(Object.hasOwn(result, '--check-report') && result['--print-report-template']) &&
      !['--execute', '--print-metadata', '--pr', '--evidence', '--write-evidence', '--reviewers', '--scope'].some((key) => Object.hasOwn(result, key)),
    `${result['--print-report-template'] ? '--print-report-template' : '--check-report'} cannot be combined with PR or evidence options`);
    if (Object.hasOwn(result, '--check-report')) {
      requireGate(typeof result['--check-report'] === 'string' && result['--check-report'].length > 0, 'missing --check-report');
    }
    requireReportIdentity(result);
    return result;
  }
  requireGate(!['--round', '--issue', '--branch'].some((key) => Object.hasOwn(result, key)), 'unknown argument');
  requireGate(/^[1-9][0-9]*$/.test(result['--pr']), 'invalid PR number');
  if (result['--print-metadata']) {
    requireGate(!result['--execute'] && !Object.hasOwn(result, '--head') && !Object.hasOwn(result, '--evidence') &&
      !['--write-evidence', '--reviewers', '--scope'].some((key) => Object.hasOwn(result, key)),
    '--print-metadata cannot be combined with --execute, --head, --evidence, or --write-evidence');
    return result;
  }
  requireGate(/^[a-f0-9]{40}$/.test(result['--head']), 'invalid head SHA');
  if (Object.hasOwn(result, '--write-evidence')) return parseWriteEvidenceOptions(result);
  requireGate(!['--reviewers', '--scope'].some((key) => Object.hasOwn(result, key)), 'unknown argument');
  requireGate(typeof result['--evidence'] === 'string' && result['--evidence'].length > 0, 'missing evidence');
  return result;
}

function gh(args, allow404 = false) {
  const result = ghSync(args, { encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  if (allow404 && result.status !== 0 && /\(HTTP 404\)/.test(result.stderr || '')) return null;
  // 不印出 gh 原始回應，避免驗證失敗時將 PR 或認證資訊帶入日誌。
  requireGate(!result.error && result.status === 0, `gh command failed: ${args.slice(0, 2).join(' ')}`);
  return result.stdout;
}

function api(endpoint, { optional = false } = {}) {
  const output = gh(['api', endpoint], optional);
  if (output === null) return null;
  try { return JSON.parse(output); } catch { throw new Error('invalid gh API JSON'); }
}

// 舊版 gh 不支援 --slurp；逐頁讀取真實 REST 物件，避免靠多份 JSON 串接解析。
function allPages(endpoint, collection) {
  const rows = [];
  for (let page = 1; page <= 1000; page += 1) {
    const value = api(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const batch = collection ? value?.[collection] : value;
    requireGate(Array.isArray(batch), 'invalid required checks or rules page');
    rows.push(...batch);
    if (Number.isSafeInteger(value?.total_count)) {
      if (rows.length >= value.total_count) return rows;
      requireGate(batch.length > 0, 'incomplete required checks pagination');
    } else if (batch.length < 100) return rows;
  }
  throw new Error('required checks pagination limit exceeded');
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

function readCheckReport(file) {
  let report;
  try {
    requireGate(fs.statSync(file).isFile(), 'not a file');
    report = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`missing report file ${file}`);
  }
  requireGate(report.trim().length > 0, `empty report file ${file}`);
  return report;
}

function checkReport(opts) {
  const round = Number(opts['--round']);
  const issue = opts['--issue'];
  const report = readCheckReport(opts['--check-report']);
  const lines = parseRoundReport(report, {
    round, last: false, requireHead: true, branch: opts['--branch'], issues: [issue],
    head: opts['--head'], label: `review round ${round}`,
  });
  if (round !== 1) return;
  requirePassingBriefs(opts['--repo'], [issue], criteriaFromRound1(lines));
}

function checkSimplification(opts) {
  const report = readCheckReport(opts['--check-simplification']);
  let prBody = '';
  if (opts['--pr-body']) {
    try { prBody = fs.readFileSync(opts['--pr-body'], 'utf8'); }
    catch { throw new Error(`missing PR body file ${opts['--pr-body']}`); }
  }
  verifySimplificationPassReport(report, { branch: opts['--branch'], head: opts['--head'], prBody });
}

function gitInRoot(args) {
  return execFileSync('git', ['-C', path.join(__dirname, '..', '..'), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

// Counts come from this checkout's git objects only; an unreadable diff is never treated as small.
function diffNumstat(pull, head, suites) {
  const unavailable = `PR base or head commit is not in this checkout, so the diff size cannot be computed; run: git fetch origin pull/${pull.number}/head`;
  requireGate(/^[a-f0-9]{40}$/.test(pull.base?.sha || ''), unavailable);
  try {
    // Count a renamed owner suite as removal even when its contents are unchanged.
    const range = `${pull.base.sha}...${head}`;
    const args = suites ? ['--no-renames', range, '--', ...suites] : ['--find-renames', range];
    return parseNumstat(gitInRoot(['diff', '--numstat', '-z', ...args]));
  } catch { throw new Error(unavailable); }
}

function journeySuites(entries) {
  requireGate(Array.isArray(entries) && entries.length === 6, 'invalid journeys.json list');
  return entries.flatMap(entry => {
    requireGate(nonempty(entry?.id) && nonempty(entry.contract) && nonempty(entry.command) &&
      nonempty(entry.does_not_prove) && Array.isArray(entry.suites) &&
      entry.suites.every(file => /^tests\/[\w-]+\.test\.js$/.test(file)) &&
      (entry.id === 'projection-drift' ? !entry.suites.length : entry.suites.length > 0),
    'invalid journeys.json entry');
    return entry.suites;
  });
}

function requireJourneyContract(pull, head) {
  const suites = journeySuites(journeys);
  const changes = diffNumstat(pull, head, suites);
  if (changes.some(entry => suites.includes(entry.path) && (entry.deleted || entry.binary))) {
    requireGate(/^Journey contract:[^\S\r\n]*\S/m.test(pull.body),
      'Add a non-empty Journey contract: line for changes to existing owner suite lines');
  }
}

function requireSimplificationPass(evidence, opts, pull, branch) {
  const need = simplificationPassRequired(diffNumstat(pull, opts['--head']));
  if (!need.required) return;
  const counts = `${need.unmeasurable ? 'an unmeasurable number of' : need.lines} changed line(s) and ${need.sourceFiles} changed source file(s)`;
  const record = evidence.simplificationPass;
  requireGate(record && typeof record === 'object',
    `Simplification Pass required: ${counts} (SIMPLIFICATION_PASS_MIN_LINES = ${SIMPLIFICATION_PASS_MIN_LINES}, SIMPLIFICATION_PASS_MIN_SOURCE_FILES = ${SIMPLIFICATION_PASS_MIN_SOURCE_FILES}); add evidence simplificationPass {headSha, reportPath} from skills/code-simplify`);
  requireGate(record.headSha === opts['--head'], 'simplificationPass: headSha differs from head');
  const directory = fs.realpathSync(path.dirname(path.resolve(opts['--evidence'])));
  verifySimplificationPassReport(readReport(directory, record.reportPath, 'simplificationPass'),
    { branch, head: opts['--head'], prBody: pull.body });
}

function evidenceFor(opts, legacy) {
  let evidence;
  try { evidence = JSON.parse(fs.readFileSync(opts['--evidence'], 'utf8')); }
  catch { throw new Error('unreadable evidence JSON'); }
  const head = opts['--head'];
  const schema = legacy ? 'dhpk.delivery-evidence.v1' : 'dhpk.delivery-evidence.v2';
  requireGate(evidence && evidence.schema === schema && evidence.headSha === head, `invalid evidence schema or head; expected ${schema}`);
  const local = evidence.local;
  const review = evidence.review;
  requireGate(local && local.headSha === head && local.status === 'PASS' && nonempty(local.command), 'invalid local evidence');
  requireGate(review && review.headSha === head && review.status === 'APPROVE' &&
    Array.isArray(review.reviewers) && review.reviewers.length > 0 && review.reviewers.every(nonempty), 'invalid review evidence');
  requireGate(nonempty(local.logPath), 'missing evidence pointer');
  requireGate(local.scope === undefined || LOCAL_SCOPES.includes(local.scope),
    `unknown local scope ${JSON.stringify(local.scope)}; expected "full", "related" or "validators"`);
  verifyLocalLog(local.logPath, opts['--evidence'], head, local.scope);
  if (legacy) {
    requireGate(nonempty(review.reportPath), 'missing evidence pointer');
    const resolvedReport = path.resolve(path.dirname(path.resolve(opts['--evidence'])), review.reportPath);
    try {
      requireGate(fs.statSync(resolvedReport).isFile() && fs.readFileSync(resolvedReport, 'utf8').trim().length > 0, 'empty evidence pointer');
    } catch { throw new Error('invalid evidence pointer'); }
  }
  requireGate(evidence.metadata && nonempty(evidence.metadata.title) &&
    /^[a-f0-9]{64}$/.test(evidence.metadata.bodySha256), 'invalid metadata evidence');
  return evidence;
}

function pullFor(opts) {
  return api(`repos/${opts['--repo']}/pulls/${opts['--pr']}`);
}

// The active develop ruleset currently requires the same Validate harness assets
// check. The gate uses this baseline as a fallback only when neither live rules
// nor branch protection specify required checks for develop.
const BASELINE_CHECKS = Object.freeze([{ name: 'Validate harness assets', app: 15368 }]);

function requiredChecks(repo) {
  const protection = api(`repos/${repo}/branches/develop/protection`, { optional: true });
  requireGate(protection === null || (typeof protection === 'object' && !Array.isArray(protection)), 'invalid branch protection');
  const classic = protection?.required_status_checks || null;
  const rules = allPages(`repos/${repo}/rules/branches/develop`);
  requireGate(rules.every((rule) => rule && typeof rule.type === 'string'), 'invalid effective branch rule');
  const modern = rules.filter((rule) => rule.type === 'required_status_checks');
  const checks = [];
  if (classic !== null) {
    requireGate(classic && typeof classic === 'object' && !Array.isArray(classic), 'invalid branch protection');
    requireGate(classic.checks === undefined || Array.isArray(classic.checks), 'invalid protection checks');
    requireGate(classic.contexts === undefined || Array.isArray(classic.contexts), 'invalid protection contexts');
    checks.push(...(classic.checks || []).map((check) => ({ name: check.context, app: check.app_id })));
    for (const context of classic.contexts || []) {
      if (!checks.some((check) => check.name === context)) checks.push({ name: context, app: null });
    }
  }
  for (const rule of modern) {
    requireGate(Array.isArray(rule.parameters?.required_status_checks), 'invalid required rules');
    checks.push(...rule.parameters.required_status_checks.map((check) => ({ name: check.context, app: check.integration_id })));
  }
  // Only a develop with no live requirement at all takes the baseline; any
  // live rule (reviews, pull_request, ...) keeps the strict live-rule path.
  const protectionRequires = Boolean(protection && (protection.required_status_checks || protection.required_pull_request_reviews));
  if (!protectionRequires && rules.length === 0) {
    return { checks: BASELINE_CHECKS.map((check) => ({ ...check })), reviewRequired: false, baseline: true };
  }
  requireGate(classic !== null || modern.length > 0, 'missing branch protection and effective required rules');
  requireGate(checks.length > 0 && checks.every((check) => nonempty(check.name) &&
    (check.app == null || (Number.isSafeInteger(check.app) && check.app >= -1))), 'missing or invalid required checks');
  // 其他規則存在不能掩蓋專案必要的 harness CI 遺漏。
  requireGate(checks.some((check) => check.name === 'Validate harness assets'), 'required Validate harness assets rule missing');
  const reviewRequired = (review) => review &&
    (review.required_approving_review_count > 0 || review.require_code_owner_reviews === true);
  return { checks, reviewRequired: Boolean(reviewRequired(protection?.required_pull_request_reviews) ||
    rules.some((rule) => rule.type === 'pull_request' && reviewRequired(rule.parameters))) };
}

function latest(runs) {
  // GitHub 同名 rerun 的舊綠燈不能蓋過較新的 pending；無排序證據時保守驗證全部。
  if (runs.every((run) => Number.isSafeInteger(run.id))) {
    const id = Math.max(...runs.map((run) => run.id));
    return runs.filter((run) => run.id === id);
  }
  return runs;
}

function checkHosted(repo, head, required) {
  const runs = allPages(`repos/${repo}/commits/${head}/check-runs?filter=all`, 'check_runs');
  const statuses = allPages(`repos/${repo}/commits/${head}/status`, 'statuses');
  for (const check of required) {
    const namedRuns = runs.filter((run) => run.name === check.name);
    const namedStatuses = statuses.filter((status) => status.context === check.name);
    const matching = namedRuns.filter((run) => check.app == null || check.app === -1 || run.app?.id === check.app);
    requireGate(matching.length > 0 || ((check.app == null || check.app === -1) && namedStatuses.length > 0), `required check missing or wrong app: ${check.name}`);
    requireGate(latest(matching).every((run) => run.head_sha === head && run.status === 'completed' && run.conclusion === 'success'), `required check not successful at head: ${check.name}`);
    // Commit statuses 沒有 head_sha，查詢的 commit endpoint 即是其綁定；若帶 sha 仍須相符。
    requireGate(latest(namedStatuses).every((status) => status.state === 'success' && (!status.sha || status.sha === head)), `required status not successful: ${check.name}`);
  }
}

// A related local run is only evidence together with a full-suite CI run, and a validators-only run
// only for a light plan: the latest successful CI run at the head, in its latest attempt, must have
// planned that mode for this exact head (#2013), and this checkout must compute the same mode.
function requireCiPlanMode(repo, pull, head, expectedMode) {
  const found = ciRunForHead({ repo, head, github: ghAdapter() });
  requireGate(found.ok, found.reason === 'no-ci-run'
    ? `${found.detail}; scope "related" needs a green CI run with a full plan` : found.detail);
  const { plan, artifact: name } = found;
  requireGate(plan.mode === expectedMode,
    `CI plan ${name} has mode ${JSON.stringify(plan.mode)}, not ${JSON.stringify(expectedMode)}; this local scope needs a ${expectedMode} CI plan, so use the scope that fits the plan`);
  requireRecomputedMode(pull, head, plan.mode, name);
}

// The planner that decides here is this checkout's, never the PR's: a PR that edits the planner to report
// "light" for a script change is caught because this copy still computes "full". The PR head must be in this
// checkout's object store; when it is not, the diff is unavailable and the plan is full.
function requireRecomputedMode(pull, head, artifactMode, name) {
  requireGate(nonempty(pull?.base?.sha) && nonempty(pull.base.ref), 'PR base commit unavailable; cannot compute the CI mode');
  const recomputed = createCiPlan({ root: path.join(__dirname, '..', '..'), baseSha: pull.base.sha, headSha: head, baseRef: pull.base.ref });
  requireGate(recomputed.mode === artifactMode,
    `recomputed plan is ${JSON.stringify(recomputed.mode)} (${recomputed.reason}) from this checkout, but the CI plan artifact ${name} says ${JSON.stringify(artifactMode)}; the PR head and base commits must exist here (git fetch origin pull/<number>/head)`);
}

// The gate's own sources; a checkout behind the base branch would apply old rules silently (#1818).
const GATE_SOURCES = Object.freeze([
  'scripts/maintainer/delivery-gate.js',
  'scripts/maintainer/journeys.json',
  'scripts/lib/content-fingerprint.js',
  'scripts/lib/bounded-filesystem.js',
  'scripts/lib/ci-plan.js',
  'scripts/lib/ci-evidence.js',
  'scripts/lib/ci-runner-recovery.js',
  'scripts/lib/delivery-evidence.js',
  'scripts/lib/gh.js',
  'scripts/lib/simplification-pass.js',
  'tests/_lib/macos-installer-files.js',
]);

function gitBlobSha(file) {
  const bytes = fs.readFileSync(file);
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');
}

function baseBlobSha(repo, file, baseRef) {
  try { return api(`repos/${repo}/contents/${file}?ref=${encodeURIComponent(baseRef)}`)?.sha ?? null; } catch { return null; }
}

// Hashed once at process start so the --execute re-validation compares the code that was loaded, not later disk state.
let loadedGateShas = null;
let agentBrief = null;
const BRIEF_SOURCE = 'scripts/maintainer/check-agent-brief.js';

function loadGateShas() {
  loadedGateShas = Object.fromEntries([...GATE_SOURCES, BRIEF_SOURCE].map((file) =>
    [file, gitBlobSha(path.join(__dirname, '..', '..', file))]));
  agentBrief = require('./check-agent-brief');
}

function requireCurrentGate(repo, baseRef, sources = GATE_SOURCES) {
  requireGate(nonempty(baseRef), 'PR base ref unavailable; cannot verify the gate is current');
  for (const file of sources) {
    const local = loadedGateShas[file];
    const remote = baseBlobSha(repo, file, baseRef);
    requireGate(typeof remote === 'string' && remote === local,
      `gate source is stale or unverifiable: ${file} (local blob ${local}, ${baseRef} blob ${remote ?? 'unavailable'}); run the gate from a checkout synced with the base branch`);
  }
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

function fetchPassingBrief(repo, issue) {
  let brief;
  try {
    brief = agentBrief.effectiveBrief(repo, issue);
  } catch (error) {
    if (error instanceof agentBrief.UsageError) throw error;
    throw new agentBrief.OperationalError(`issue ${issue} Agent Brief lookup failed`);
  }
  const { messages, open, openText } = agentBrief.checkEffectiveBrief(brief, path.resolve(__dirname, '..', '..'));
  requireGate(messages.length === 0, `issue ${issue} Agent Brief failed lint: ${messages.join('; ')}`);
  return { open, openText };
}

function requirePassingBriefs(repo, issues, lines) {
  for (const issue of issues) requireCoverage(lines, fetchPassingBrief(repo, issue).open, issue);
}

function printReportTemplate(opts) {
  const round = Number(opts['--round']);
  const openCriteria = round === 1 ? fetchPassingBrief(opts['--repo'], opts['--issue']).openText : [];
  const roundHeader = expectedRoundHeader(round, opts['--issue'], opts['--branch'], opts['--head']);
  process.stdout.write(buildReportTemplate({ round, roundHeader, openCriteria }));
}

function writeEvidence(opts) {
  return generateEvidence({
    dir: opts['--write-evidence'],
    repo: opts['--repo'],
    pr: opts['--pr'],
    head: opts['--head'],
    reviewers: opts.reviewers,
    scope: opts['--scope'],
    deps: {
      pullFor, pullBriefStatus, closingIssues, reviewRounds, requirePassingBriefs,
    },
  });
}

function pullBriefStatus(pull) {
  const branch = pull.head?.ref;
  requireGate(nonempty(branch), 'PR head branch unavailable');
  const exemptBranch = /^(?:release|sync|dependabot)\//.test(branch) || branch === 'sync-develop';
  const exemptions = !exemptBranch && typeof pull.body === 'string' ? briefExemptions(pull.body) : [];
  return { branch, exemptions, legacy: exemptBranch || exemptions.length > 0 };
}

function validate(opts) {
  const pull = pullFor(opts);
  requireCurrentGate(opts['--repo'], pull?.base?.ref);
  const { branch, exemptions, legacy } = pullBriefStatus(pull);
  const evidence = evidenceFor(opts, legacy);
  requireGate(pull?.number === Number(opts['--pr']) && pull.state === 'open' && pull.merged === false &&
    pull.base?.ref === 'develop', 'PR must be OPEN targeting develop');
  requireGate(pull.draft === true || pull.draft === false, 'PR draft status unavailable');
  if (opts['--execute']) requireGate(pull.draft === false, 'PR is draft; mark it ready before --execute');
  requireGate(pull.head?.sha === opts['--head'], 'PR head SHA changed');
  requireGate(pull.mergeable === true, 'PR mergeability is unresolved or conflicting');
  requireGate(pull.title === evidence.metadata.title && typeof pull.body === 'string' &&
    sha256Hex(pull.body) === evidence.metadata.bodySha256, 'PR title or body digest differs from metadata evidence');
  requireJourneyContract(pull, opts['--head']);
  if (!legacy) {
    const issues = closingIssues(pull.body, opts['--repo'], branch);
    requireGate(issues.length > 0,
      `PR ${pull.number} names no issue in its branch or body; name the branch <type>/<issue>-<slug> or add a Brief-exempt line`);
    const lines = reviewRounds(evidence.review, opts, branch, issues);
    requireSimplificationPass(evidence, opts, pull, branch);
    requireCurrentGate(opts['--repo'], pull.base.ref, [BRIEF_SOURCE]);
    requirePassingBriefs(opts['--repo'], issues, lines);
  }
  let review;
  try { review = JSON.parse(gh(['pr', 'view', opts['--pr'], '--repo', opts['--repo'], '--json', 'reviewDecision'])); }
  catch { throw new Error('reviewDecision lookup failed'); }
  const requirements = requiredChecks(opts['--repo']);
  // 未設定遠端審批規則時，自行維護 PR 的空決議仍由本機 APPROVE 證據約束。
  const decision = review?.reviewDecision;
  requireGate(decision === 'APPROVED' || (!requirements.reviewRequired && (decision === '' || decision === null)),
    'live reviewDecision does not satisfy applicable review requirements');
  checkHosted(opts['--repo'], opts['--head'], requirements.checks);
  const planMode = { related: 'full', validators: 'light' }[evidence.local.scope];
  if (planMode) requireCiPlanMode(opts['--repo'], pull, opts['--head'], planMode);
  if (requirements.baseline) {
    const comparison = api(`repos/${opts['--repo']}/compare/develop...${opts['--head']}`);
    requireGate(comparison && Number.isSafeInteger(comparison.behind_by), 'develop comparison unavailable');
    requireGate(comparison.behind_by === 0, `PR head is ${comparison.behind_by} commit(s) behind develop; update the branch first`);
  }
  return { pull, exemptions: exemptions.map((line) => `; ${line}`).join('') };
}

const KEPT_BRANCH = /^(?:main|develop|(?:release|hotfix|sync)\/.*)$/;

// Best effort after a confirmed merge: every path returns one line to print and none throws into the merge result.
function deleteMergedBranch(repo, pull, head, run = gh) {
  const ref = pull.head?.ref;
  try { execFileSync('git', ['check-ref-format', `refs/heads/${ref || ''}`], { stdio: 'ignore' }); }
  catch { return `WARNING: remote branch kept: ${JSON.stringify(ref ?? null)} is not a valid branch name`; }
  const kept = (reason) => `remote branch ${ref} kept: ${reason}`;
  if (pull.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) return kept('the head is in another repository');
  if (KEPT_BRANCH.test(ref)) return kept('the name is protected');
  // The branch name comes from the PR: encode each part, also the characters a shell would read in the printed command.
  const encoded = ref.split('/').map((part) => encodeURIComponent(part)
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
  const target = `repos/${repo}/git/refs/heads/${encoded}`;
  try {
    const found = run(['api', `repos/${repo}/git/ref/heads/${encoded}`], true);
    if (found === null) return `remote branch ${ref} is already gone`;
    const { sha } = JSON.parse(String(found)).object;
    if (sha !== head) return kept(`its ref moved to ${sha}`);
    const open = JSON.parse(String(run(['api', `repos/${repo}/pulls?state=open&base=${encoded}`])));
    if (open.length !== 0) return kept(`an open pull request uses it as base (#${open[0].number})`);
    run(['api', '-X', 'DELETE', target]);
    return `deleted remote branch ${ref}`;
  } catch {
    return `WARNING: ${kept('the GitHub API call failed')}; to delete it, run: gh api -X DELETE ${target}`;
  }
}

function main() {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log(HELP);
    return;
  }
  const opts = options(process.argv.slice(2));
  if (opts['--check-report']) {
    agentBrief = require('./check-agent-brief');
    checkReport(opts);
    console.log(`PASS: review report ${opts['--check-report']}`);
    return;
  }
  if (Object.hasOwn(opts, '--check-simplification')) {
    checkSimplification(opts);
    console.log(`PASS: simplification pass report ${opts['--check-simplification']}`);
    return;
  }
  if (opts['--print-report-template']) {
    agentBrief = require('./check-agent-brief');
    printReportTemplate(opts);
    return;
  }
  if (Object.hasOwn(opts, '--write-evidence')) {
    agentBrief = require('./check-agent-brief');
    console.log(`WROTE: ${writeEvidence(opts)}`);
    return;
  }
  if (!opts['--print-metadata']) loadGateShas();
  if (opts['--print-metadata']) {
    const pull = pullFor(opts);
    requireGate(typeof pull?.body === 'string', 'PR body is not a string');
    requireGate(typeof pull.title === 'string' && nonempty(pull.title), 'PR title is not a non-empty string');
    process.stdout.write(`${JSON.stringify({ title: pull.title, bodySha256: sha256Hex(pull.body) })}\n`);
    return;
  }
  const { pull, exemptions } = validate(opts);
  if (!opts['--execute']) {
    const draft = pull.draft ? `, PR #${pull.number} is draft; mark it ready before --execute` : '';
    console.log(`PASS: delivery gate at ${opts['--head']} (read-only${draft})${exemptions}`);
    return;
  }
  validate(opts);
  gh(['pr', 'merge', opts['--pr'], '--repo', opts['--repo'], '--merge', '--match-head-commit', opts['--head']]);
  const observed = pullFor(opts);
  requireGate(observed?.number === Number(opts['--pr']) && observed.merged === true && observed.state === 'closed' &&
    observed.head?.sha === opts['--head'] && /^[a-f0-9]{40}$/.test(observed.merge_commit_sha), 'merge readback pending or head mismatch; no confirmed merge');
  console.log(`PASS: merged head ${opts['--head']}; merge commit ${observed.merge_commit_sha}${exemptions}`);
  console.log(deleteMergedBranch(opts['--repo'], observed, opts['--head']));
}

let journeys;
try {
  // Keep the manifest in require.cache for GATE_SOURCES without enabling JSON imports across scripts.
  journeys = require(path.join(__dirname, 'journeys.json'));
} catch (error) {
  if (require.main !== module) throw error;
  console.error(`BLOCKED: journeys.json: ${error.message}`);
  process.exit(2);
}

module.exports = { GATE_SOURCES, journeySuites, deleteMergedBranch };

if (require.main === module) {
  try { main(); } catch (error) {
    const operational = agentBrief && error instanceof agentBrief.OperationalError;
    console.error(`${operational ? 'ERROR' : 'BLOCKED'}: ${error.message}`);
    process.exitCode = operational ? 3 : 2;
  }
}
