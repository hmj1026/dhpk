#!/usr/bin/env node
'use strict';

// Validate skills/ — recursively discovers every SKILL.md (handles category
// containers like skills/gitnexus/ that nest multiple skills) and checks:
//   FAIL: a top-level skills/<x>/ that is neither a skill (has SKILL.md) nor a
//         container (descendants have SKILL.md); empty SKILL.md.
//   WARN: SKILL.md missing 'name'; description uses a literal block scalar (|).
//   FAIL: canonical skill frontmatter contains a non-official top-level key.

const fs = require('fs');
const path = require('path');
const { extract, isEmpty, extractMetadata } = require('./_lib/frontmatter');
const { createReporter } = require('./_lib/report');
const { validateNextGraph, FIRST_WAVE_SKILLS } = require('../lib/skill-next-map');
const { checkProgressionTable } = require('./gen-skill-progression-tables');
const skillMetadata = {};

const ROOT = path.join(__dirname, '..', '..');
const SKILLS_DIR = path.join(ROOT, 'skills');
const MODULES_DIR = path.join(ROOT, 'modules');
const OFFICIAL_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'when_to_use',
  'license',
  'compatibility',
  'allowed-tools',
  'disallowed-tools',
  'argument-hint',
  'arguments',
  'disable-model-invocation',
  'user-invocable',
  'metadata',
  'model',
  'effort',
  'context',
  'agent',
  'background',
  'hooks',
  'paths',
  'shell',
]);

const r = createReporter('skills');

if (!fs.existsSync(SKILLS_DIR)) {
  console.log('No skills/ directory — skipping.');
  process.exit(0);
}

const rel = (p) => path.relative(ROOT, p);
const SKILL_MD_MAX_BYTES = 8192;
const LIST = 'scripts/ci/skill-size-allowlist.json';

function readLimits() {
  const limits = new Map();
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ROOT, LIST), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected an object');
    for (const [key, entry] of Object.entries(data)) {
      if (!key || path.win32.isAbsolute(key) || key.includes('..') || key.includes('\\')) {
        r.err(`${key} — invalid path in ${LIST}`);
      } else if (!Number.isInteger(entry?.bytes) || entry.bytes <= 0 ||
                 typeof entry.reason !== 'string' || !entry.reason.trim() || Object.keys(entry).length !== 2) {
        r.err(`${key} — invalid entry in ${LIST}: expected positive integer bytes and non-empty reason`);
      } else {
        limits.set(key, entry.bytes);
      }
    }
  } catch (error) {
    r.err(`${LIST} — ${error.message}`);
  }
  return limits;
}

const limits = readLimits();
const seen = new Set();

function checkSize(key, bytes) {
  const recorded = limits.get(key);
  if (bytes <= SKILL_MD_MAX_BYTES) {
    if (recorded) r.err(`${key} — delete the entry in ${LIST}`);
  } else if (!recorded) {
    r.err(`${key} — ${bytes} bytes exceeds the ${SKILL_MD_MAX_BYTES}-byte ceiling; move detail into references/`);
  } else if (bytes > recorded) {
    r.err(`${key} — grew from ${recorded} to ${bytes} bytes; trim it back, the ratchet only shrinks`);
  } else if (bytes < recorded) {
    r.err(`${key} — lower bytes to ${bytes} in ${LIST}`);
  }
}

function hasDescendantSkill(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const child = path.join(dir, e.name);
    if (fs.existsSync(path.join(child, 'SKILL.md'))) return true;
    if (hasDescendantSkill(child)) return true;
  }
  return false;
}

function validateSkillMd(dir) {
  const skillMd = path.join(dir, 'SKILL.md');
  const real = fs.realpathSync(skillMd);
  const relative = rel(real).split(path.sep).join('/');
  if (seen.has(relative)) return;
  seen.add(relative);
  const buffer = fs.readFileSync(real);
  checkSize(relative, buffer.length);
  const content = buffer.toString('utf8');
  if (content.trim().length === 0) {
    r.err(`${relative} — empty file`);
    return;
  }
  const metadata = extractMetadata(content);
  for (const error of metadata.errors) r.err(`${relative} — ${error}`);
  const fm = extract(content);
  const name = fm.values.name || path.basename(dir);
  skillMetadata[name] = metadata;
  if (!fm.present) return; // SKILL.md without frontmatter is allowed
  const unknownKeys = Object.keys(fm.values).filter((key) => !OFFICIAL_FRONTMATTER_KEYS.has(key));
  if (unknownKeys.length > 0) {
    r.err(`${relative} — unknown frontmatter key(s): ${unknownKeys.join(', ')}`);
  }
  if (isEmpty(fm.values.name)) r.warn(`${relative} — frontmatter missing 'name'`);
  if (fm.descriptionIndicator && fm.descriptionIndicator.startsWith('|')) {
    r.warn(
      `${relative} — description uses literal block scalar '${fm.descriptionIndicator}'; ` +
        `use an inline or folded '>' scalar`
    );
  }
}

// Walk every SKILL.md under skills/ and modules/ and validate it.
const visited = new Set();
function walk(dir, isLink = false) {
  let target = dir;
  try {
    const real = isLink ? fs.realpathSync(dir) : dir;
    if (visited.has(real) || (isLink && !fs.statSync(real).isDirectory())) return;
    visited.add(real);
    const entries = fs.readdirSync(real, { withFileTypes: true });
    if (entries.some(e => e.name === 'SKILL.md')) {
      target = path.join(real, 'SKILL.md');
      validateSkillMd(real);
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory() || e.isSymbolicLink()) walk(path.join(real, e.name), e.isSymbolicLink());
    }
  } catch (error) {
    r.err(`${rel(target)} — ${error.message}`);
  }
}
walk(SKILLS_DIR);
if (fs.lstatSync(MODULES_DIR, { throwIfNoEntry: false })) walk(MODULES_DIR);
for (const key of limits.keys()) {
  if (!seen.has(key)) r.err(`${key} — missing skill, delete the entry in ${LIST}`);
}
const graphErrors = validateNextGraph(skillMetadata, { requiredSkills: FIRST_WAVE_SKILLS.filter(name => Object.prototype.hasOwnProperty.call(skillMetadata, name)) });
for (const error of graphErrors) r.err(error);
const progressionTable = path.join(SKILLS_DIR, 'flow-guide', 'references', 'progression-tables.md');
if (!graphErrors.length && fs.existsSync(progressionTable)) {
  for (const error of checkProgressionTable(skillMetadata, fs.readFileSync(progressionTable, 'utf8'))) r.err(error);
}

// Orphan check: each immediate child of skills/ must be a skill or a container.
for (const e of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
  if (!e.isDirectory() || e.name.startsWith('.')) continue;
  const dir = path.join(SKILLS_DIR, e.name);
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) continue;
  if (!hasDescendantSkill(dir)) r.err(`${rel(dir)}/ — no SKILL.md and no nested skills`);
}

r.done(`${seen.size} skills`);
