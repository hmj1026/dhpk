#!/usr/bin/env node
'use strict';

// Validate agents/*.md frontmatter.
//   FAIL: missing frontmatter, missing/empty name or description, duplicate
//         keys, embedded '---' inside frontmatter, name/basename mismatch,
//         missing/empty tools, invalid model / effort / maxTurns value.
//   WARN: missing model / effort (promoted to FAIL under
//         --strict for fields that are explicitly present but empty).
//   Local policy (not official schema): tools required; name matches basename.
// INDEX.md is a navigation file, not an agent — skipped.

const fs = require('fs');
const path = require('path');
const { extract, findEmbeddedDelimiters, isEmpty } = require('./_lib/frontmatter');
const { createReporter } = require('./_lib/report');
const { collectCodexCoverageErrors, collectCodexRuntimeErrors } = require('./_lib/codex-runtime');
const { collectTrapSheetErrors } = require('./_lib/trap-sheet-check');

const ROOT = path.join(__dirname, '..', '..');
const VALID_MODELS = ['haiku', 'sonnet', 'opus', 'fable', 'inherit'];
const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Claude Code silently ignores these fields on plugin-shipped agents for security.
const PLUGIN_IGNORED_AGENT_KEYS = ['hooks', 'mcpServers', 'permissionMode'];
const VERDICT_PLACEMENT_EXEMPTIONS = Object.freeze({});

function parseRoot(argv) {
  const index = argv.indexOf('--root');
  if (index === -1) return ROOT;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    console.error('ERROR [agents]: --root requires a directory path');
    process.exit(2);
  }
  return path.resolve(value);
}

function hasFrontmatterKey(values, key) {
  return Object.prototype.hasOwnProperty.call(values, key);
}

function isPositiveInteger(value) {
  const normalized = String(value).trim().replace(/^(['"])(.*)\1$/, '$2');
  return /^[1-9]\d*$/.test(normalized);
}

function collectAgentFiles(root) {
  const roots = [path.join(root, 'agents')];
  const modulesDir = path.join(root, 'modules');
  if (fs.existsSync(modulesDir)) {
    for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(path.join(modulesDir, entry.name, 'agents'));
    }
  }
  return roots.flatMap((directory) => {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'INDEX.md')
      .map((entry) => path.join(directory, entry.name));
  });
}

function removeFencedCodeBlocks(markdown) {
  let marker = null;
  let markerLength = 0;
  return markdown.split(/\r?\n/).filter((line) => {
    if (marker) {
      const closingFence = new RegExp(`^ {0,3}${marker}{${markerLength},}[\\t ]*$`);
      if (closingFence.test(line)) {
        marker = null;
        markerLength = 0;
      }
      return false;
    }

    const openingFence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (!openingFence) return true;
    marker = openingFence[1][0];
    markerLength = openingFence[1].length;
    return false;
  }).join('\n');
}

function collectVerdictPlacementErrors(root, options = {}) {
  const exemptions = options.exemptions || VERDICT_PLACEMENT_EXEMPTIONS;
  return collectAgentFiles(root).flatMap((fullPath) => {
    const file = path.relative(root, fullPath).split(path.sep).join('/');
    const agentName = path.basename(fullPath, '.md');
    if (hasFrontmatterKey(exemptions, file) || hasFrontmatterKey(exemptions, agentName)) return [];

    const content = fs.readFileSync(fullPath, 'utf8');
    const body = content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
    if (!/^\s*Verdict:/m.test(body)) return [];
    if (/\bfirst line\b/i.test(removeFencedCodeBlocks(body))) return [];

    return [`${file} — Verdict line must be stated as the first line of the reply outside fenced examples`];
  });
}

function main(argv = process.argv) {
  const validationRoot = parseRoot(argv);
  const agentsDir = path.join(validationRoot, 'agents');
  const r = createReporter('agents');

  function warnOptional(message) {
    if (r.strict) console.warn(`WARN [agents]: ${message}`);
    else r.warn(message);
  }

  if (!fs.existsSync(agentsDir)) {
    console.log('No agents/ directory — skipping.');
    process.exit(0);
  }

  const files = collectAgentFiles(validationRoot);

  for (const fullPath of files) {
    const file = path.relative(validationRoot, fullPath).split(path.sep).join('/');
    const content = fs.readFileSync(fullPath, 'utf8');
    const fm = extract(content);

    if (!fm.present) {
      r.err(`${file} — missing frontmatter`);
      continue;
    }
    for (const line of findEmbeddedDelimiters(content)) {
      r.err(`${file} — line ${line}: embedded '---' inside frontmatter (Claude Code truncates frontmatter there)`);
    }
    if (fm.duplicates.length) {
      r.err(`${file} — duplicate frontmatter keys: ${[...new Set(fm.duplicates)].join(', ')}`);
    }
    if (isEmpty(fm.values.name)) r.err(`${file} — missing/empty 'name'`);
    else {
      const basename = path.basename(fullPath, '.md');
      if (basename !== fm.values.name) {
        r.err(`${file} — name '${fm.values.name}' does not match basename '${basename}'`);
      }
    }
    if (isEmpty(fm.values.description)) r.err(`${file} — missing/empty 'description'`);
    if (isEmpty(fm.values.model)) r.warn(`${file} — missing 'model'`);
    else if (!VALID_MODELS.includes(fm.values.model)) {
      r.err(`${file} — invalid model '${fm.values.model}' (expected: ${VALID_MODELS.join(', ')})`);
    }
    if (isEmpty(fm.values.tools)) r.err(`${file} — missing/empty 'tools'`);
    if (isEmpty(fm.values.effort)) {
      if (hasFrontmatterKey(fm.values, 'effort')) r.warn(`${file} — missing/empty 'effort'`);
      else warnOptional(`${file} — missing 'effort'`);
    } else if (!VALID_EFFORTS.includes(fm.values.effort)) {
      r.err(`${file} — invalid effort '${fm.values.effort}' (expected: ${VALID_EFFORTS.join(', ')})`);
    }
    for (const key of PLUGIN_IGNORED_AGENT_KEYS) {
      if (hasFrontmatterKey(fm.values, key)) {
        r.err(`${file} — frontmatter key '${key}' is ignored on plugin-shipped agents; remove it from agent frontmatter`);
      }
    }
    if (isEmpty(fm.values.maxTurns)) {
      if (hasFrontmatterKey(fm.values, 'maxTurns')) r.warn(`${file} — missing/empty 'maxTurns'`);
    } else if (!isPositiveInteger(fm.values.maxTurns)) {
      r.err(`${file} — invalid maxTurns '${fm.values.maxTurns}' (expected a positive integer)`);
    }
  }

  for (const error of collectVerdictPlacementErrors(validationRoot)) r.err(error);
  for (const error of collectCodexRuntimeErrors(validationRoot)) r.err(error);
  for (const error of collectCodexCoverageErrors(validationRoot)) r.err(error);
  for (const error of collectTrapSheetErrors(validationRoot)) r.err(error);

  r.done(`${files.length} agent files, verdict placement, Codex runtime projection, and coverage matrix`);
}

if (require.main === module) main();

module.exports = {
  VERDICT_PLACEMENT_EXEMPTIONS,
  collectVerdictPlacementErrors,
};
