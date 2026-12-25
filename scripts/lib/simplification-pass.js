'use strict';

// Simplification Pass: the four-angle `skills/code-simplify` procedure, required by the delivery gate
// above a diff-size threshold. Every constant and rule lives here; the gate only supplies git numstat.

const { isProsePath } = require('./ci-plan');

const SIMPLIFICATION_PASS_MIN_LINES = 50;
const SIMPLIFICATION_PASS_MIN_SOURCE_FILES = 3;
const ANGLES = Object.freeze(['Reuse', 'Simplification', 'Efficiency', 'Altitude']);
const SKIP_REASONS = Object.freeze(['behavior change', 'out of scope', 'false positive']);

// Trees that scripts/ci/gen-fixpoint.js rewrites from canonical sources: dist/ (build, gen-claude-marketplace-package),
// codex/ (sync-codex-supporting, gen-codex-agents) and manifests/distribution-inventory.json
// (gen-distribution-inventory), .claude-plugin/plugin.json (gen-claude-manifest),
// skills/dhpk-setup/data/codex-agents.json (gen-codex-agents-payload).
const GENERATED_PATHS = Object.freeze([
  /^dist\//,
  /^codex\/(?:skills|agents|supporting)\//,
  /^codex\/(?:agent-projection-manifest\.json|config\.toml\.example)$/,
  /^manifests\/distribution-inventory\.json$/,
  /^\.claude-plugin\/plugin\.json$/,
  /^skills\/dhpk-setup\/data\/codex-agents\.json$/,
]);

const REPORT_PASS = 'Simplification pass: PASS';
const REPORT_HEADER_PREFIX = 'Simplification pass';
const ANGLES_HEADING = '## Angles';
const SKIPPED_HEADING = '### Skipped';
const FINAL_PASS = 'Final: PASS';

function classify(file) {
  if (isProsePath(file)) return 'prose';
  if (GENERATED_PATHS.some((pattern) => pattern.test(file))) return 'generated';
  if (file.startsWith('tests/')) return 'test';
  return 'source';
}

// Parses `git diff --numstat -z --find-renames`: "<added>\t<deleted>\t<path>\0", or for a rename
// "<added>\t<deleted>\t\0<old>\0<new>\0". A binary path prints "-" for both counts.
function parseNumstat(output) {
  const fields = output.split('\0');
  const entries = [];
  for (let index = 0; index < fields.length;) {
    const field = fields[index++];
    if (field === '') continue;
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(field);
    if (!match) throw new Error('invalid git numstat record');
    let file = match[3];
    if (file === '') {
      index += 1;
      file = fields[index++];
      if (!file) throw new Error('incomplete git numstat rename record');
    }
    const binary = match[1] === '-' || match[2] === '-';
    entries.push({ path: file, added: binary ? 0 : Number(match[1]), deleted: binary ? 0 : Number(match[2]), binary });
  }
  return entries;
}

function simplificationPassRequired(numstat) {
  const counted = numstat.filter((entry) => !['prose', 'generated'].includes(classify(entry.path)));
  const sources = new Set(counted.filter((entry) => entry.binary || classify(entry.path) === 'source').map((entry) => entry.path));
  const lines = counted.reduce((sum, entry) => sum + entry.added + entry.deleted, 0);
  const unmeasurable = counted.some((entry) => entry.binary);
  const required = sources.size >= 1 &&
    (unmeasurable || lines >= SIMPLIFICATION_PASS_MIN_LINES || sources.size >= SIMPLIFICATION_PASS_MIN_SOURCE_FILES);
  return { required, lines, sourceFiles: sources.size, unmeasurable };
}

function section(lines, heading) {
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{1,6}\s/.test(line));
  return rest.slice(0, end < 0 ? rest.length : end);
}

function fail(message) {
  throw new Error(`simplification pass report: ${message}`);
}

function verifySimplificationPassReport(report, { branch, head, prBody }) {
  const lines = report.split(/\r?\n/);
  if (lines[0] !== REPORT_PASS) fail(`first line must be "${REPORT_PASS}"`);
  const header = lines.slice(1).find((line) => line.trim() !== '');
  const match = /^Simplification pass · (\S+) · ([a-f0-9]{40})$/.exec(header || '');
  if (!match) fail(`missing header "${REPORT_HEADER_PREFIX} · <branch> · <sha>"`);
  if (match[1] !== branch) fail(`branch ${match[1]} differs from the PR head ref ${branch}`);
  if (match[2] !== head) fail(`sha ${match[2]} differs from head ${head}`);

  const angles = section(lines, ANGLES_HEADING);
  if (!angles) fail(`missing ${ANGLES_HEADING}`);
  for (const angle of ANGLES) {
    const line = angles.map((entry) => new RegExp(`^[-*] ${angle}: (.+)$`).exec(entry.trim())).find(Boolean);
    if (!line) fail(`angle ${angle} is missing`);
    if (line[1].trim() !== 'reviewed') fail(`angle ${angle} is not reviewed`);
  }

  const skipped = section(lines, SKIPPED_HEADING);
  if (!skipped) fail(`missing ${SKIPPED_HEADING}`);
  for (const entry of skipped.map((line) => line.trim()).filter(Boolean)) {
    if (entry === '- none') continue;
    const bullet = /^[-*] (.*?)\s*[—-]?\s*Reason: (.+)$/.exec(entry);
    if (!bullet || !SKIP_REASONS.includes(bullet[2].trim())) {
      fail(`skipped bullet needs "Reason: ${SKIP_REASONS.join('" | "')}": ${entry}`);
    }
    if (bullet[2].trim() === 'behavior change') {
      const summary = bullet[1].replace(/^\[[^\]]*\]\s*/, '').replace(/\s*[—-]\s*$/, '').trim();
      if (!summary || !prBody.includes(summary)) fail(`behavior change finding is not in the PR body: ${summary || entry}`);
    }
  }

  if (!lines.some((line) => new RegExp(`^(?:[-*] )?${FINAL_PASS}(?: [—-] .*)?$`).test(line.trim()))) fail(`missing "${FINAL_PASS}" test line`);
}

module.exports = {
  SIMPLIFICATION_PASS_MIN_LINES, SIMPLIFICATION_PASS_MIN_SOURCE_FILES, ANGLES, SKIP_REASONS, GENERATED_PATHS,
  REPORT_PASS, ANGLES_HEADING, SKIPPED_HEADING, FINAL_PASS,
  classify, parseNumstat, simplificationPassRequired, verifySimplificationPassReport,
};
