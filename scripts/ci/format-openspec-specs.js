#!/usr/bin/env node
'use strict';

// Put a blank line above and below every ATX heading in openspec/specs/**/*.md
// (markdownlint MD022) and collapse repeated blank lines (MD012).
// `openspec archive` and spec sync write headings flush
// against their body, and markdownlint runs only in hosted CI, so this runs in
// gen:fixpoint and its check runs in npm test.
//   node scripts/ci/format-openspec-specs.js (--check|--write)

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(```|~~~)/;
// markdownlint accepts a blockquote line beside a heading as a separator.
const separated = (line) => line === '' || line.startsWith('>');

function formatHeadingSpacing(text) {
  const out = [];
  let inFence = false;
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (FENCE.test(line)) inFence = !inFence;
    if (!inFence && line === '' && out.length > 0 && out[out.length - 1] === '') return; // MD012
    const isHeading = !inFence && HEADING.test(line);
    if (isHeading && out.length > 0 && !separated(out[out.length - 1])) out.push('');
    out.push(line);
    const next = lines[index + 1];
    if (isHeading && next !== undefined && !separated(next)) out.push('');
  });
  return out.join('\n');
}

function specFiles(root) {
  const base = path.join(root, 'openspec', 'specs');
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { recursive: true })
    .filter((rel) => rel.endsWith('.md'))
    .map((rel) => path.join(base, rel));
}

function findUnformattedSpecs(root) {
  return specFiles(root)
    .filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return formatHeadingSpacing(text) !== text;
    })
    .map((file) => path.relative(root, file));
}

function main(argv) {
  const write = argv.includes('--write');
  if (!write && !argv.includes('--check')) {
    console.error('usage: format-openspec-specs.js (--check|--write)');
    return 2;
  }
  const stale = findUnformattedSpecs(ROOT);
  for (const rel of stale) {
    if (write) {
      const file = path.join(ROOT, rel);
      fs.writeFileSync(file, formatHeadingSpacing(fs.readFileSync(file, 'utf8')));
      console.log(`CHANGE [format-openspec-specs]: ${rel}`);
    } else {
      console.error(`DRIFT [format-openspec-specs]: ${rel} needs blank lines around headings; run \`npm run gen:fixpoint\``);
    }
  }
  return write || stale.length === 0 ? 0 : 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { formatHeadingSpacing, findUnformattedSpecs };
