#!/usr/bin/env node
'use strict';
// dhpk:json-cli

// Flags stale routing pointers in maintained Markdown: a skill named with a
// --mode value its distribution.yaml no longer declares, and "use `<name>`"
// phrases naming something that is neither a skill nor an agent.
// Usage: node scripts/ci/validate-doc-routing.js [repo-root]  (or DHPK_DOC_ROUTING_ROOT)

const fs = require('node:fs');
const path = require('node:path');

const EXCLUDED_PREFIXES = [
  'docs/adr/',
  'docs/evidence/',
  'docs/design/',
  'skills/flow-guide/references/execution-bundle/',
  'dist/',
  'plugins/',
  'openspec/',
  'node_modules/',
  '.git/',
];
const EXCLUDED_FILES = new Set([
  'CHANGELOG.md',
  'docs/skill-platform-migration.md',
  'docs/skill-platform-migration.zh-TW.md',
]);
const SKIP_DIRS = new Set(['node_modules', '.git']);

function listMarkdown(root, rel, out) {
  const abs = path.join(root, rel);
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (EXCLUDED_PREFIXES.some((p) => `${child}/`.startsWith(p))) continue;
      listMarkdown(root, child, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(child);
    }
  }
}

function collectDocs(root) {
  const found = [];
  for (const rel of ['README.md', 'README.zh-TW.md']) {
    if (fs.existsSync(path.join(root, rel))) found.push(rel);
  }
  for (const dir of ['docs', 'skills', 'rules']) listMarkdown(root, dir, found);
  const codex = [];
  try {
    for (const entry of fs.readdirSync(path.join(root, 'codex'), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) codex.push(`codex/${entry.name}`);
    }
  } catch (e) {
    // no codex directory
  }
  return [...found, ...codex].filter((rel) => !EXCLUDED_FILES.has(rel)
    && !EXCLUDED_PREFIXES.some((p) => rel.startsWith(p))).sort();
}

// distribution.yaml files are JSON documents; a parse failure must fail the
// validator (reported in `errors`) rather than silently disable the mode check.
function loadSkills(root, errors) {
  const skills = new Map();
  const dir = path.join(root, 'skills');
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return skills;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, 'distribution.yaml');
    if (!fs.existsSync(file)) continue;
    let modes = null;
    try {
      const options = JSON.parse(fs.readFileSync(file, 'utf8')).usage?.options || [];
      const mode = options.find((o) => o && o.id === 'mode');
      if (mode && Array.isArray(mode.enum_values)) modes = new Set(mode.enum_values);
    } catch (e) {
      errors.push(`${path.relative(root, file)}: cannot parse distribution document: ${e.message}`);
    }
    skills.set(entry.name, modes);
  }
  return skills;
}

function loadAgents(root) {
  try {
    return new Set(fs.readdirSync(path.join(root, 'agents'))
      .filter((f) => f.endsWith('.md'))
      .map((f) => f.slice(0, -3)));
  } catch (e) {
    return new Set();
  }
}

const MODE_RE = /(?:\$|\/dhpk:|`)([a-z][a-z0-9-]*)`?\s+--mode[= ]([A-Za-z][A-Za-z0-9_-]*)/g;
const USE_RE = /(?:\buse|改用|使用)\s+`([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`(?=[.,)，。）]|\s*$)/gi;

const MANIFEST_REL = path.join('manifests', 'retired-routes.json');

// Routes come from the validated root; a root without the manifest (an older
// checkout under comparison) falls back to this repository's copy.
function loadRetiredRoutes(root) {
  for (const base of [root, path.join(__dirname, '..', '..')]) {
    const file = path.join(base, MANIFEST_REL);
    if (!fs.existsSync(file)) continue;
    return (JSON.parse(fs.readFileSync(file, 'utf8')).routes || []).map((route) => {
      const owner = escapeRegExp(route.owner);
      return {
        ...route,
        ownerRe: new RegExp(`\`${owner}\`|\\$${owner}(?![\\w-])|/dhpk:${owner}(?![\\w-])|${owner}/SKILL\\.md`),
        modeRe: new RegExp(`\`${escapeRegExp(route.mode)}\``),
        keywords: (route.keywords || []).map((k) => k.toLowerCase()),
      };
    });
  }
  return [];
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function endsSentence(line) {
  return /(?:[.。|:：]|^\s*)$/.test(line.trimEnd());
}

// Text of the sentence a line belongs to: the line itself, plus the next line
// when this line does not end a sentence, plus the previous line when that one
// does not end a sentence.
function sentenceContext(lines, i) {
  const parts = [lines[i]];
  if (i + 1 < lines.length && !endsSentence(lines[i])) parts.push(lines[i + 1]);
  if (i > 0 && !endsSentence(lines[i - 1])) parts.unshift(lines[i - 1]);
  return parts.join('\n');
}

// The successor check looks at `context`, the sentence text around the line.
function checkRetired(line, routes, context = line) {
  const problems = [];
  const lower = line.toLowerCase();
  for (const route of routes) {
    if (!route.ownerRe.test(line) || context.includes(route.successor)) continue;
    const named = route.keywords.some((k) => lower.includes(k)) || route.modeRe.test(line);
    if (named) problems.push(`retired route ${route.owner}/${route.mode}; use ${route.successor}`);
  }
  return problems;
}

function checkLine(line, skills, agents, routes = [], context = line) {
  const problems = checkRetired(line, routes, context);
  for (const m of line.matchAll(MODE_RE)) {
    const modes = skills.get(m[1]);
    if (modes && !modes.has(m[2])) {
      problems.push(`${m[1]} has no mode '${m[2]}' (declared: ${[...modes].join(', ')})`);
    }
  }
  for (const m of line.matchAll(USE_RE)) {
    const name = m[1];
    if (!skills.has(name) && !agents.has(name)) {
      problems.push(`'use \`${name}\`' names no skill or agent`);
    }
  }
  return problems;
}

function validateRepository(root) {
  const errors = [];
  const skills = loadSkills(root, errors);
  const agents = loadAgents(root);
  const routes = loadRetiredRoutes(root);
  const docs = collectDocs(root);
  for (const rel of docs) {
    const lines = fs.readFileSync(path.join(root, rel), 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const problem of checkLine(line, skills, agents, routes, sentenceContext(lines, i))) {
        errors.push(`${rel}:${i + 1}: ${problem}`);
      }
    });
  }
  return { errors, files: docs.length, skills: skills.size };
}

function main() {
  const root = path.resolve(process.argv[2] || process.env.DHPK_DOC_ROUTING_ROOT
    || path.join(__dirname, '..', '..'));
  const result = validateRepository(root);
  if (result.errors.length > 0) {
    console.error(result.errors.join('\n'));
    console.error(`FAIL [doc-routing]: ${result.errors.length} stale pointer(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(`PASS [doc-routing]: files=${result.files} skills=${result.skills}`);
}

if (require.main === module) main();

module.exports = { validateRepository };
