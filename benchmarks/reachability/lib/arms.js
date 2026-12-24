'use strict';

// Arm builder. Every arm is a `git archive <ref>` export (no .git, no history, no stash).
// Leave-one-out arms remove exactly one guidance line from the canonical source and from the
// generated copies that carry the same line, so every host sees the removal.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { OUTPUT: AGENT_PAYLOAD } = require('../../../scripts/ci/gen-codex-agents-payload');

// Leakage guard: the eval itself must never be visible to the agent under test.
// A `*` in the last path segment matches any characters within that directory.
const LEAKAGE_PATHS = [
  'benchmarks/reachability',
  'tests/reachability-*.test.js',
  'tests/_lib/reachability-*.js',
  // Graded answers, and changelog text that restates rules. TEMPLATE.md and the `.none` markers stay.
  'tests/fixtures/reachability-*',
  'changelog.d/*.*.md',
  'CHANGELOG.md',
  // These two specs restate the e2e-runner trap sheet. They are not delivered guidance, so they
  // must not answer for a row that an arm removes. The rest of openspec/ stays in the arms.
  'openspec/specs/e2e-verdict-integrity',
  'openspec/specs/e2e-native-dialog-handling',
];

const SOURCES = {
  agents: { file: 'AGENTS.md', copies: false },
  kernel: { file: 'rules/execution-policy-kernel.md', copies: true },
  dispatch: { file: 'scripts/hooks/session-start.sh', copies: true },
};
const SECTION_FILES = {
  'implementation-dispatch': 'skills/flow-guide/references/implementation-dispatch.md',
  'flow-drive': 'skills/flow-drive/SKILL.md',
  'code-reviewer': 'agents/code-reviewer.md',
  'migration-reviewer': 'agents/migration-reviewer.md',
  'react-18': 'skills/react/references/18.md',
  'react-19': 'skills/react/references/19.md',
  'nextjs-15-5': 'skills/nextjs/references/15.5.md',
  'nextjs-16': 'skills/nextjs/references/16.md',
  'laravel-5-4': 'skills/laravel/references/5-4.md',
  'laravel-6': 'skills/laravel/references/6.md',
  'laravel-7': 'skills/laravel/references/7.md',
  'laravel-8': 'skills/laravel/references/8.md',
  'laravel-9': 'skills/laravel/references/9.md',
  'laravel-10': 'skills/laravel/references/10.md',
  'laravel-11': 'skills/laravel/references/11.md',
  'laravel-mix': 'skills/laravel/references/mix.md',
  'anti-rationalization': 'rules/anti-rationalization.md',
  'e2e-playwright': 'agent-traps/e2e-runner/playwright.md',
  'database-fastapi': 'agent-traps/database-reviewer/fastapi.md',
};
// Files whose table body rows are removable units, in addition to their `## ` sections.
const ROW_FILES = new Set(['anti-rationalization', 'e2e-playwright', 'database-fastapi']);
// Copy scan skips these top-level trees (tests, docs and specs quote rule text but are not delivered rules).
const COPY_SKIP_TOP = new Set(['tests', 'docs', 'benchmarks', 'openspec', 'node_modules', '.git']);
const COPY_EXTENSIONS = new Set(['.md', '.mdc', '.sh', '.toml']);

const splitLines = (text) => text.split('\n');

function bulletsBetween(lines, startIdx, endIdx) {
  const found = [];
  for (let i = startIdx; i < endIdx; i += 1) {
    if (lines[i].startsWith('- ')) found.push({ text: lines[i], line: i + 1 });
  }
  return found;
}

const indexOrEnd = (lines, from, pred) => {
  const i = lines.findIndex((l, idx) => idx >= from && pred(l));
  return i < 0 ? lines.length : i;
};

function agentsLines(lines) {
  const start = lines.indexOf('## Where to look');
  return start < 0 ? [] : bulletsBetween(lines, start + 1, indexOrEnd(lines, start + 1, (l) => l.startsWith('## ')));
}

// Rule lines are the bullets before the pointer section; the pointers are not rules.
function kernelLines(lines) {
  const first = lines.findIndex((l) => l.startsWith('## '));
  if (first < 0) return [];
  return bulletsBetween(lines, first, indexOrEnd(lines, first, (l) => l.startsWith('## Conditional references')));
}

function dispatchLines(lines) {
  const start = lines.findIndex((l) => /<<\s*'DELTA'/.test(l));
  if (start < 0) return [];
  const found = [];
  for (let i = start + 1; i < lines.length && lines[i] !== 'DELTA'; i += 1) {
    if (lines[i].startsWith('[dhpk dispatch]')) found.push({ text: lines[i], line: i + 1 });
  }
  return found;
}

const EXTRACTORS = { agents: agentsLines, kernel: kernelLines, dispatch: dispatchLines };

// Enumerate every removable line in a tree: [{ id, kind, file, text, line }].
function listLines(tree) {
  const all = [];
  for (const [kind, { file }] of Object.entries(SOURCES)) {
    const full = path.join(tree, file);
    if (!fs.existsSync(full)) continue;
    const lines = splitLines(fs.readFileSync(full, 'utf8'));
    EXTRACTORS[kind](lines).forEach((entry, i) => all.push({ id: `${kind}-${i + 1}`, kind, file, text: entry.text, line: entry.line }));
  }
  return all;
}

function fileLines(text) {
  const lines = splitLines(text);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function linesOutsideFences(lines) {
  const outside = [];
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^(?:```|~~~)/.test(lines[i])) {
      const marker = lines[i].slice(0, 3);
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence === null) outside.push({ line: lines[i], index: i });
  }
  return outside;
}

function headingsOutsideFences(lines) {
  return linesOutsideFences(lines)
    .filter(({ line }) => line.startsWith('## '))
    .map(({ line, index }) => ({ heading: line.slice(3), index }));
}

const TABLE_DELIMITER = /^\|(?:\s*:?-+:?\s*\|)+\s*$/;
const firstCell = (line) => line.slice(1).split(/(?<!\\)\|/)[0].trim();

// Table body rows: the unbroken run of `|` lines after a delimiter line.
function rowsOutsideFences(lines) {
  const rows = [];
  let last = null;
  for (const { line, index } of linesOutsideFences(lines)) {
    if (TABLE_DELIMITER.test(line)) last = index;
    else if (last === index - 1 && line.startsWith('|')) {
      rows.push({ heading: firstCell(line), index });
      last = index;
    }
  }
  return rows;
}

function onlyMatch(matches, { kind, file, heading }) {
  if (matches.length !== 1) {
    throw new Error(`${kind} must appear exactly once in ${file}, found ${matches.length}: ${heading}`);
  }
  return matches[0];
}

function sectionUnits(lines) {
  const headings = headingsOutsideFences(lines);
  return headings.map(({ heading, index }, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].index : lines.length;
    return { heading, first: index + 1, last: end, line: index + 1, text: lines.slice(index, end).join('\n') };
  });
}

function rowUnits(lines, file) {
  const rows = rowsOutsideFences(lines);
  return rows.map(({ heading, index }) => {
    onlyMatch(rows.filter((row) => row.heading === heading), { kind: 'row first cell', file, heading });
    return { heading, first: index + 1, last: index + 1, line: index + 1, text: lines[index], row: true };
  });
}

// Enumerate candidate units: level-two sections, plus table rows in the row files, in line order.
function listSections(tree, registry = SECTION_FILES) {
  const sections = [];
  for (const [fileKey, file] of Object.entries(registry)) {
    const full = path.join(tree, file);
    if (!fs.existsSync(full)) continue;
    const lines = fileLines(fs.readFileSync(full, 'utf8'));
    const rows = ROW_FILES.has(fileKey) ? rowUnits(lines, file) : [];
    [...sectionUnits(lines), ...rows]
      .sort((left, right) => left.line - right.line)
      .forEach((unit, i) => sections.push({ id: `${fileKey}-${i + 1}`, fileKey, file, ...unit }));
  }
  return sections;
}

// Returns `original` without the row, or null when it is optional and absent.
function removeRowFromText(original, heading, { file, optional }) {
  const lines = fileLines(original);
  const matches = rowsOutsideFences(lines).filter((item) => item.heading === heading);
  if (matches.length === 0 && optional) return null;
  lines.splice(onlyMatch(matches, { kind: 'row first cell', file, heading }).index, 1);
  return original.endsWith('\n') ? `${lines.join('\n')}\n` : lines.join('\n');
}

// Returns `original` without the section, or null when it is optional and absent.
function removeSectionFromText(original, heading, { file, optional }) {
  const lines = fileLines(original);
  const matches = headingsOutsideFences(lines).filter((item) => item.heading === heading);
  if (matches.length === 0 && optional) return null;
  const start = onlyMatch(matches, { kind: 'section heading', file, heading }).index;
  const next = headingsOutsideFences(lines).find((item) => item.index > start);
  let end = next ? next.index : lines.length;
  if (!next && file.endsWith('.toml')) {
    const closeIdx = lines.findIndex((l, idx) => idx > start && l.trim() === '"""');
    if (closeIdx > start) end = closeIdx;
  }
  lines.splice(start, end - start);
  let result = lines.join('\n');
  if (!next && !file.endsWith('.toml')) result = `${result.replace(/\n+$/, '')}\n`;
  else if (original.endsWith('\n')) result += '\n';
  return result;
}

const atSuffix = (rel, file) => rel === file || rel.endsWith(`/${file}`);
const isAgentFile = (file) => file.startsWith('agents/') && file.endsWith('.md');
const isTrapFile = (file) => file.startsWith('agent-traps/');

// Which files of a tree hold a copy of the canonical section file, and in which form:
// 'copy' by path suffix (and the Cursor `.mdc` form of a `rules/` file), 'codex' the Codex
// agent of an `agents/` file, and 'payload' the dhpk-setup JSON that holds the text of that
// Codex agent, or of an `agent-traps/` file, as one entry.
function sectionCopyKind(file, rel) {
  if (atSuffix(rel, file)) return 'copy';
  if (file.startsWith('rules/') && file.endsWith('.md') && atSuffix(rel, `${file.slice(0, -3)}.mdc`)) return 'copy';
  if (isAgentFile(file) && rel === `codex/${codexAgentEntry(file)}`) return 'codex';
  return (isAgentFile(file) || isTrapFile(file)) && isAgentPayload(rel) ? 'payload' : null;
}

function isAgentPayload(rel) {
  return atSuffix(rel, AGENT_PAYLOAD);
}

function codexAgentEntry(file) {
  return `agents/${path.posix.basename(file, '.md')}.toml`;
}

function removeSectionFromCopy(full, { heading, row }, { file, kind }) {
  const original = fs.readFileSync(full, 'utf8');
  const remove = row ? removeRowFromText : removeSectionFromText;
  if (kind !== 'payload') {
    const result = remove(original, heading, { file: full, optional: kind === 'codex' });
    if (result === null) return false;
    fs.writeFileSync(full, result);
    return true;
  }
  const document = JSON.parse(original);
  // A trap entry is a verbatim copy, so it must hold the unit; a Codex agent may not.
  const name = isTrapFile(file) ? `dhpk/${file}` : codexAgentEntry(file);
  const text = document.files[name];
  const result = text === undefined ? null : remove(text, heading, { file: name, optional: !isTrapFile(file) });
  if (result === null) return false;
  document.files[name] = result;
  fs.writeFileSync(full, `${JSON.stringify(document, null, 2)}\n`);
  return true;
}

// Remove a section from its canonical file and every eligible copy.
function removeSection(tree, section) {
  const file = section.file || SECTION_FILES[section.fileKey];
  if (!file) throw new Error(`section file is not registered: ${section.fileKey || ''}`);
  const changed = [];
  for (const rel of walkFiles(tree)) {
    const kind = sectionCopyKind(file, rel);
    if (!kind || (kind !== 'payload' && !isTextFile(rel))) continue;
    if (removeSectionFromCopy(path.join(tree, rel), section, { file, kind })) changed.push(rel);
  }
  if (!changed.includes(file)) throw new Error(`section file is missing from arm tree: ${file}`);
  return changed.sort();
}

function removeFirstExact(file, text, { requireOnce }) {
  const lines = splitLines(fs.readFileSync(file, 'utf8'));
  const hits = lines.flatMap((l, i) => (l.replace(/\r$/, '') === text ? [i] : []));
  if (requireOnce && hits.length !== 1) {
    throw new Error(`line must appear exactly once in ${file}, found ${hits.length}: ${text}`);
  }
  if (hits.length === 0) return false;
  lines.splice(hits[0], 1);
  fs.writeFileSync(file, lines.join('\n'));
  return true;
}

const isTextFile = (rel) => COPY_EXTENSIONS.has(path.extname(rel));

function* walkFiles(tree) {
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    for (const entry of fs.readdirSync(path.join(tree, rel), { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (rel === '' && COPY_SKIP_TOP.has(entry.name)) continue;
        if (entry.name !== 'node_modules') stack.push(child);
      } else yield child;
    }
  }
}

function* walkTextFiles(tree) {
  for (const rel of walkFiles(tree)) if (isTextFile(rel)) yield rel;
}

// Remove `line` from its canonical file (must appear exactly once) and, for kernel and dispatch
// lines, from every generated copy that carries the identical line. Returns changed repo-relative paths.
function removeLine(tree, line) {
  const canonical = path.join(tree, line.file);
  removeFirstExact(canonical, line.text, { requireOnce: true });
  const changed = [line.file];
  if (SOURCES[line.kind] && SOURCES[line.kind].copies) {
    for (const rel of walkTextFiles(tree)) {
      if (rel === line.file) continue;
      if (removeFirstExact(path.join(tree, rel), line.text, { requireOnce: false })) changed.push(rel);
    }
  }
  return changed.sort();
}

function removeLeakage(dest) {
  for (const rel of LEAKAGE_PATHS) {
    const base = path.basename(rel);
    if (!base.includes('*')) {
      fs.rmSync(path.join(dest, rel), { recursive: true, force: true });
      continue;
    }
    const dir = path.join(dest, path.dirname(rel));
    const pattern = new RegExp(`^${base.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) if (pattern.test(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

function resolveRef(root, ref) {
  if (ref.startsWith('-')) throw new Error(`invalid git ref: ${ref}`);
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    throw new Error(`git ref not found in ${root}: ${ref}`);
  }
}

function exportArm({ root, ref, dest }) {
  const sha = resolveRef(root, ref);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  execFileSync('bash', ['-o', 'pipefail', '-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'bash', root, sha, dest], { stdio: 'pipe' });
  removeLeakage(dest);
  return { sha };
}

function buildLeaveOneOutArm({ root, ref, dest, line }) {
  const { sha } = exportArm({ root, ref, dest });
  return { sha, changedFiles: removeLine(dest, line) };
}

function buildSectionArm({ root, ref, dest, section }) {
  const { sha } = exportArm({ root, ref, dest });
  return { sha, changedFiles: removeSection(dest, section) };
}

module.exports = {
  LEAKAGE_PATHS, SECTION_FILES, resolveRef, listLines, listSections, exportArm,
  removeLine, removeSection, sectionCopyKind, isAgentPayload, buildLeaveOneOutArm, buildSectionArm,
};
