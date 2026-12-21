#!/usr/bin/env node
'use strict';

// Strict YAML check for frontmatter in tracked Markdown that hosts load.
//
// The zero-dep line parser in _lib/frontmatter.js is deliberately tolerant, so
// it accepts values a real YAML parser rejects (an unquoted `Use when: x`, or a
// value starting with an indicator such as a backtick, `@`, `%`, `*`). Hosts
// parse frontmatter with real YAML and silently skip such a skill or agent.
// This validator parses every tracked frontmatter block with js-yaml (a dev
// dependency of the tools/markdown-lint workspace: run
// `npm ci --workspace=tools/typecheck --workspace=tools/markdown-lint --ignore-scripts` first) and rejects what hosts
// would reject, including duplicate keys.
//
// Usage: node scripts/ci/validate-frontmatter-yaml.js [--root <dir>]

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createReporter } = require('./_lib/report');

const REPO_ROOT = path.join(__dirname, '..', '..');
const SCAN_ROOTS = [
  'skills', 'agents', 'rules', 'modules', 'agent-traps',
  'codex', 'cursor', 'dist', 'plugins',
];
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const HINT = "quote any value containing ': ' or starting with a YAML indicator character";

function loadYaml() {
  try {
    return require('js-yaml');
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
    console.error('ERROR [frontmatter-yaml]: js-yaml is not installed. Run: npm ci --workspace=tools/typecheck --workspace=tools/markdown-lint --ignore-scripts');
    process.exit(1);
  }
}

// SKILL.md and agent definitions must declare a name and description.
function needsIdentity(relPath) {
  const parts = relPath.split('/');
  const base = parts[parts.length - 1];
  if (base === 'SKILL.md') return true;
  return parts.slice(0, -1).includes('agents') && base !== 'INDEX.md';
}

function firstLine(message) {
  return String(message).split('\n')[0];
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * @param {string} relPath repo-relative path (forward slashes)
 * @param {string} content file text
 * @returns {string[]} one message per problem; empty when valid or no frontmatter
 */
function validateContent(relPath, content) {
  const m = content.replace(/^﻿/, '').match(FRONTMATTER);
  if (!m) return [];

  let data;
  try {
    data = loadYaml().load(m[1]);
  } catch (e) {
    return [firstLine(e.message)];
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return ['frontmatter is not a YAML mapping'];
  }
  if (!needsIdentity(relPath)) return [];

  return ['name', 'description']
    .filter((key) => !isNonEmptyString(data[key]))
    .map((key) => `missing or non-string '${key}'`);
}

function listTrackedMarkdown(root) {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', ...SCAN_ROOTS], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return out.split('\0').filter((f) => f.endsWith('.md'));
}

function main(argv = process.argv.slice(2)) {
  const rootIdx = argv.indexOf('--root');
  const root = rootIdx >= 0 ? path.resolve(argv[rootIdx + 1]) : REPO_ROOT;
  const reporter = createReporter('frontmatter-yaml');

  let checked = 0;
  let failures = 0;
  for (const rel of listTrackedMarkdown(root)) {
    let content;
    try {
      content = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue; // tracked but deleted in the work tree
      throw e;
    }
    const problems = validateContent(rel, content);
    if (FRONTMATTER.test(content.replace(/^﻿/, ''))) checked += 1;
    for (const problem of problems) {
      reporter.err(`${rel}: ${problem}`);
      failures += 1;
    }
  }
  if (failures > 0) console.error(`Hint: ${HINT}.`);
  reporter.done(`${checked} frontmatter block(s) parse as strict YAML`);
}

if (require.main === module) main();

module.exports = { validateContent, listTrackedMarkdown, needsIdentity, main };
