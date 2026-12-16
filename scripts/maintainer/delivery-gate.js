'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { sha256Hex } = require('../lib/content-fingerprint');
const { createCiPlan } = require('../lib/ci-plan');

const HELP = `usage: node scripts/maintainer/delivery-gate.js --repo <owner/name> --pr <number> --print-metadata
       node scripts/maintainer/delivery-gate.js --repo <owner/name> --pr <number> --head <40-hex sha> --evidence <evidence.json> [--execute]

Verifies a PR against delivery evidence and hosted checks. Read-only unless --execute is given,
which merges the exact head after a second validation.
Read-only validation accepts draft PRs and reports their status; --execute requires a nondraft PR.
Except for release, sync and Dependabot PRs, name at least one issue via <type>/<issue>-<slug> or a closing keyword.
Require a trusted Agent Brief that passes check-agent-brief.js for the branch issue and every issue a closing keyword names.
An unexpired "Brief-exempt: <reason> (expires YYYY-MM-DD)" line in the PR body waives this check and is printed.
Use --print-metadata to emit the PR title and body digest JSON for delivery evidence; bodySha256 is
the SHA-256 of the PR body exactly as the REST API returns it, with no added newline.
Validation first blocks when this script, scripts/lib/content-fingerprint.js, scripts/lib/bounded-filesystem.js,
scripts/lib/ci-plan.js, or scripts/lib/ci-runner-recovery.js differs from the PR base branch on GitHub;
run the gate from a checkout synced with the base branch (a PR that edits the gate or the planner is gated from such a checkout).

Flags:
  --repo      GitHub owner/name
  --pr        PR number
  --head      Expected PR head SHA (40 lowercase hex characters)
  --evidence  Path to the evidence JSON file
  --execute   Merge with --match-head-commit after validation (default: read-only)
  --print-metadata  Print {title, bodySha256} from the PR REST response (no --head or --evidence)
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

function requireGate(condition, message) {
  if (!condition) throw new Error(message);
}

function options(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    requireGate(['--repo', '--pr', '--head', '--evidence', '--execute', '--print-metadata'].includes(key), 'unknown argument');
    requireGate(!Object.hasOwn(result, key), 'duplicate argument');
    result[key] = ['--execute', '--print-metadata'].includes(key) ? true : argv[++i];
    requireGate(result[key] !== undefined, 'missing argument value');
  }
  requireGate(/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(result['--repo']), 'invalid repo');
  requireGate(/^[1-9][0-9]*$/.test(result['--pr']), 'invalid PR number');
  if (result['--print-metadata']) {
    requireGate(!result['--execute'] && !Object.hasOwn(result, '--head') && !Object.hasOwn(result, '--evidence'),
      '--print-metadata cannot be combined with --execute, --head, or --evidence');
    return result;
  }
  requireGate(/^[a-f0-9]{40}$/.test(result['--head']), 'invalid head SHA');
  requireGate(typeof result['--evidence'] === 'string' && result['--evidence'].length > 0, 'missing evidence');
  return result;
}

function gh(args, allow404 = false) {
  const result = spawnSync('gh', args, { encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  if (allow404 && result.status !== 0 && /\(HTTP 404\)/.test(result.stderr || '')) return null;
  // 不印出 gh 原始回應，避免驗證失敗時將 PR 或認證資訊帶入日誌。
  requireGate(!result.error && result.status === 0, `gh command failed: ${args.slice(0, 2).join(' ')}`);
  return result.stdout;
}

// Binary variant of gh() for artifact downloads; same error handling, no text decoding.
function ghBytes(args) {
  const result = spawnSync('gh', args, { timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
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

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

const LOCAL_SCOPES = Object.freeze(['full', 'related', 'validators']);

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

const REVIEW_ROUND_CAP = 2;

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
    const lines = report.split(/\r?\n/);
    requireGate(/^Verdict: (APPROVE|CHANGES REQUESTED)$/.test(lines[0]), `${label}: invalid verdict`);
    const header = lines[1] === '' ? lines[2] : lines[1];
    const match = /^Round (\d+) of (\d+) · #([1-9]\d*) · (\S+) · ([a-f0-9]{40})$/.exec(header);
    requireGate(match && match[1] === String(round) && match[2] === String(REVIEW_ROUND_CAP),
      `${label}: invalid round header or sha`);
    requireGate(match[4] === branch, `${label}: branch mismatch`);
    requireGate(!issues.length || issues.includes(match[3]), `${label}: issue mismatch`);
    if (round === rounds.length) {
      requireGate(lines[0] === 'Verdict: APPROVE', `${label}: last verdict must be APPROVE`);
      requireGate(match[5] === opts['--head'], `${label}: sha differs from head`);
    }
    return lines;
  });
  const start = reports[0].findIndex((line) => line.trim() === '## Criteria');
  requireGate(start >= 0, 'review round 1 missing ## Criteria');
  const lines = reports[0].slice(start + 1);
  const end = lines.findIndex((line) => /^#{1,2}\s/.test(line));
  return lines.slice(0, end < 0 ? lines.length : end).map((line) =>
    line.trim().replace(/^[-*]\s+/, '').replace(/^\[[ xX]\]\s+/, '').toLowerCase());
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

const PLAN_ENTRY = 'ci-plan.json';
const PLAN_MAX_BYTES = 16 * 1024 * 1024;

// Reads one named entry from a zip held in memory. Sizes come from the central directory because
// upload-artifact archives may use data descriptors; zip64, encryption and unknown methods fail closed.
function zipEntry(buffer, wanted) {
  const bad = (reason) => new Error(`CI plan archive is unreadable: ${reason}`);
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw bad('too short');
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 0xffff); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw bad('no end-of-directory record');
  const count = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  for (let n = 0; n < count; n += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) throw bad('bad central directory');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const next = cursor + 46 + nameLength + buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
    const local = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor = next;
    if (name !== wanted) continue;
    if (flags & 1 || compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw bad('unsupported entry');
    if (size > PLAN_MAX_BYTES || local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) throw bad('bad entry');
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (start + compressed > buffer.length) throw bad('truncated entry');
    const data = buffer.subarray(start, start + compressed);
    let bytes;
    try {
      if (method === 0) bytes = data;
      else if (method === 8) bytes = zlib.inflateRawSync(data, { maxOutputLength: PLAN_MAX_BYTES });
      else throw bad(`compression method ${method}`);
    } catch (error) {
      throw error.message.startsWith('CI plan archive') ? error : bad('corrupt entry');
    }
    if (bytes.length !== size) throw bad('size mismatch');
    return bytes.toString('utf8');
  }
  throw bad(`no ${wanted} entry`);
}

// A related local run is only evidence together with a full-suite CI run, and a validators-only run
// only for a light plan: the latest successful CI run at the head, in its latest attempt, must have
// planned that mode for this exact head (#2013), and this checkout must compute the same mode.
function requireCiPlanMode(repo, pull, head, expectedMode) {
  const runs = allPages(`repos/${repo}/actions/runs?head_sha=${head}`, 'workflow_runs')
    .filter((run) => run && run.name === 'CI' && run.head_sha === head &&
      run.status === 'completed' && run.conclusion === 'success' && Number.isSafeInteger(run.id));
  requireGate(runs.length > 0, `no successful CI workflow run at ${head}; scope "related" needs a green CI run with a full plan`);
  const run = runs.reduce((a, b) => (b.id > a.id ? b : a));
  requireGate(Number.isSafeInteger(run.run_attempt) && run.run_attempt >= 1, `CI run ${run.id} has no run attempt`);
  const name = `dhpk-ci-plan-${run.id}-${run.run_attempt}`;
  const artifact = allPages(`repos/${repo}/actions/runs/${run.id}/artifacts`, 'artifacts')
    .find((entry) => entry && entry.name === name && entry.expired !== true);
  requireGate(artifact && Number.isSafeInteger(artifact.id), `CI run ${run.id} has no CI plan artifact ${name}`);
  const archive = ghBytes(['api', `repos/${repo}/actions/artifacts/${artifact.id}/zip`]);
  let plan;
  try { plan = JSON.parse(zipEntry(archive, PLAN_ENTRY)); }
  catch (error) {
    if (error.message.startsWith('CI plan archive')) throw new Error(`${error.message} (run ${run.id}, ${name})`);
    throw new Error(`CI plan JSON is invalid (run ${run.id}, ${name})`);
  }
  requireGate(plan && typeof plan === 'object' && plan.identities?.headSha === head,
    `CI plan ${name} belongs to a different head (${plan?.identities?.headSha ?? 'unknown'}); expected ${head}`);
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
  'scripts/lib/content-fingerprint.js',
  'scripts/lib/bounded-filesystem.js',
  'scripts/lib/ci-plan.js',
  'scripts/lib/ci-runner-recovery.js',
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
  for (const tag of ['absent', 'invalid', 'unavailable', 'untrusted']) {
    consume(tag, (line) => new RegExp(`^${tag}\\b`).test(line));
  }
}

function requirePassingBriefs(repo, issues, lines) {
  for (const issue of issues) {
    let brief;
    try {
      brief = agentBrief.effectiveBrief(repo, issue);
    } catch (error) {
      if (error instanceof agentBrief.UsageError) throw error;
      throw new agentBrief.OperationalError(`issue ${issue} Agent Brief lookup failed`);
    }
    const { messages, open } = agentBrief.checkEffectiveBrief(brief, path.resolve(__dirname, '..', '..'));
    requireGate(messages.length === 0, `issue ${issue} Agent Brief failed lint: ${messages.join('; ')}`);
    requireCoverage(lines, open, issue);
  }
}

function validate(opts) {
  const pull = pullFor(opts);
  requireCurrentGate(opts['--repo'], pull?.base?.ref);
  const branch = pull.head?.ref;
  requireGate(nonempty(branch), 'PR head branch unavailable');
  const exemptBranch = /^(?:release|sync|dependabot)\//.test(branch) || branch === 'sync-develop';
  const exemptions = !exemptBranch && typeof pull.body === 'string' ? briefExemptions(pull.body) : [];
  const legacy = exemptBranch || exemptions.length > 0;
  const evidence = evidenceFor(opts, legacy);
  requireGate(pull?.number === Number(opts['--pr']) && pull.state === 'open' && pull.merged === false &&
    pull.base?.ref === 'develop', 'PR must be OPEN targeting develop');
  requireGate(pull.draft === true || pull.draft === false, 'PR draft status unavailable');
  if (opts['--execute']) requireGate(pull.draft === false, 'PR is draft; mark it ready before --execute');
  requireGate(pull.head?.sha === opts['--head'], 'PR head SHA changed');
  requireGate(pull.mergeable === true, 'PR mergeability is unresolved or conflicting');
  requireGate(pull.title === evidence.metadata.title && typeof pull.body === 'string' &&
    sha256Hex(pull.body) === evidence.metadata.bodySha256, 'PR title or body digest differs from metadata evidence');
  if (!legacy) {
    const issues = closingIssues(pull.body, opts['--repo'], branch);
    requireGate(issues.length > 0,
      `PR ${pull.number} names no issue in its branch or body; name the branch <type>/<issue>-<slug> or add a Brief-exempt line`);
    const lines = reviewRounds(evidence.review, opts, branch, issues);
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

function main() {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log(HELP);
    return;
  }
  const opts = options(process.argv.slice(2));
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
}

module.exports = { GATE_SOURCES };

if (require.main === module) {
  try { main(); } catch (error) {
    const operational = agentBrief && error instanceof agentBrief.OperationalError;
    console.error(`${operational ? 'ERROR' : 'BLOCKED'}: ${error.message}`);
    process.exitCode = operational ? 3 : 2;
  }
}
