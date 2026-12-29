'use strict';

// Host manifests of dist/plugin/ that carry no extension content:
// .codex-plugin/plugin.json (native Codex form) and .antigravity-plugin/plugin.json,
// plus the README and the icon that a marketplace shows for the package.
// The package root never carries a plugin.json; AGY strict validation rejects
// one beside .antigravity-plugin/plugin.json.

const fs = require('node:fs');
const path = require('node:path');
const { buildCoreSkills } = require('./core-skills');

const ROOT = path.join(__dirname, '..', '..');
const ICON_DESTINATION = 'assets/dhpk-icon.svg';
const README_SOURCE = 'distribution/plugin/README.md';

function readJson(root, relative) {
  return JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
}

function jsonFile(value) {
  return { content: Buffer.from(`${JSON.stringify(value, null, 2)}\n`), mode: 0o644 };
}

// workflowCount: top-level skill directories; referenceCount: Specialist Reference entries (REFERENCE.md) nested below them.
function skillCounts(skills) {
  const top = new Set();
  let nested = 0;
  for (const relative of skills.keys()) {
    const parts = relative.split('/');
    if (parts.length === 3 && parts[2] === 'SKILL.md') top.add(parts[1]);
    else if (parts[parts.length - 1] === 'REFERENCE.md') nested += 1;
  }
  return { workflowCount: top.size, referenceCount: nested };
}

function fillCounts(text, counts) {
  const filled = text.replace(/\{(\w+)\}/g, (match, key) => (key in counts ? String(counts[key]) : match));
  if (/\{\w+\}/.test(filled)) throw new Error('listing longDescription has an unresolved count token');
  return filled;
}

// The listing icon is copied to assets/ and the interface points at the copy.
function codexInterface(root, listing, skills) {
  const rewritten = { ...listing, longDescription: fillCounts(listing.longDescription, skillCounts(skills)) };
  const iconSources = new Set();
  for (const field of ['composerIcon', 'logo']) {
    if (typeof listing[field] !== 'string') continue;
    iconSources.add(listing[field].replace(/^\.\//, ''));
    rewritten[field] = `./${ICON_DESTINATION}`;
  }
  if (iconSources.size > 1) throw new Error(`listing icons must be one asset, found: ${[...iconSources].join(', ')}`);
  return { listing: rewritten, iconSource: [...iconSources][0] || null };
}

function buildManifests({ root = ROOT, skills, version = readJson(root, 'package.json').version } = {}) {
  const listing = readJson(root, 'manifests/listing-metadata.json');
  const base = listing.extensions['com.openai'].interface;
  const { listing: codexListing, iconSource } = codexInterface(root, base, skills || buildCoreSkills({ root, version }));
  const { agy } = listing.packages;
  const files = new Map();

  files.set('README.md', { content: fs.readFileSync(path.join(root, README_SOURCE)), mode: 0o644 });
  files.set('.codex-plugin/plugin.json', jsonFile({
    description: listing.description,
    interface: codexListing,
    keywords: listing.keywords,
    name: 'dhpk',
    skills: './skills/',
    version,
  }));
  files.set('.antigravity-plugin/plugin.json', jsonFile({
    name: 'dhpk',
    displayName: agy.displayName,
    version,
    description: agy.description,
    author: listing.author,
    homepage: listing.homepage,
    repository: listing.homepage,
    license: listing.license,
    keywords: agy.keywords,
    suggestedPrompts: agy.suggestedPrompts,
    skills: ['./skills/'],
    ...(iconSource ? { logo: ICON_DESTINATION } : {}),
  }));
  if (iconSource) {
    files.set(ICON_DESTINATION, { content: fs.readFileSync(path.join(root, iconSource)), mode: 0o644 });
  }
  return new Map([...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
}

module.exports = { buildManifests };
