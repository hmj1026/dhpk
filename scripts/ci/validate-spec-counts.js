#!/usr/bin/env node
'use strict';

// Rejects an exact inventory count (skills, stable IDs, catalog entries, roles)
// in openspec/specs/. Such a number goes stale when the inventory changes, so a
// spec states the rule instead.
//
// A count is a number directly before one of those nouns, with up to four words
// between them. Left alone: the words "one" to "four" and the digits 0 and 1
// (structure, not a total), bounds such as "at most 8", and closed historical
// sets ("retired", "former", "predecessor", "stale", "historical").
//
// Usage:
//   node scripts/ci/validate-spec-counts.js [--repo-root <dir>]

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const SPECS = 'openspec/specs';

const TENS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
const UNITS = 'one|two|three|four|five|six|seven|eight|nine';
const SMALL = 'five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
const NUMBER = `(?:[2-9]|[1-9][0-9]+|(?:${TENS})(?:-(?:${UNITS}))?|${SMALL})`;
// A space or one line break, never a blank line.
const GAP = '(?:[ \\t]+|[ \\t]*\\n[ \\t]*)';
// Function words end the phrase: "status 2 and the entry" counts nothing.
const STOP = '(?:a|an|and|or|the|of|in|on|to|for|with|is|are|has|per|when|if|by|from|that|then|than)(?![\\w-])';
const QUALIFIER = `(?!${STOP})\`?[A-Za-z][\\w-]*\`?`;
const COUNT = new RegExp(
  `(?<![\\w.-])${NUMBER}(?:-|${GAP})(?:${QUALIFIER}${GAP}){0,4}?(?:[Ss]kills|[Ss]kill(?=${GAP}[a-z])|[Rr]oles?|[Ee]ntry|[Ee]ntries|IDs)(?![\\w-])`,
  'g',
);
const BOUND = /(?:at most|at least|up to|more than|fewer than)\s+$/i;
const HISTORICAL = /\b(?:retired|former|predecessor|stale|historical)\b/i;

/** @param {string} text */
function findCounts(text) {
  const found = [];
  for (const match of text.matchAll(COUNT)) {
    const before = text.slice(Math.max(0, match.index - 16), match.index);
    if (BOUND.test(before) || HISTORICAL.test(`${before} ${match[0]}`)) continue;
    found.push({
      line: text.slice(0, match.index).split('\n').length,
      phrase: match[0].replace(/\s+/g, ' '),
    });
  }
  return found;
}

/** @param {{ root?: string }} [options] */
function checkSpecCounts(options = {}) {
  const root = options.root || DEFAULT_ROOT;
  const base = path.join(root, SPECS);
  if (!fs.existsSync(base)) return { ok: false, fileCount: 0, errors: [`${SPECS} is missing under ${root}`] };
  const files = fs.readdirSync(base, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.md'))
    .sort();
  const errors = files.flatMap((file) => findCounts(fs.readFileSync(path.join(base, file), 'utf8'))
    .map(({ line, phrase }) => `${SPECS}/${file.split(path.sep).join('/')}:${line}: exact inventory count '${phrase}'; state the rule and not the number`));
  return { ok: errors.length === 0, fileCount: files.length, errors };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length > 0 && !(argv.length === 2 && argv[0] === '--repo-root')) {
    console.error('usage: node scripts/ci/validate-spec-counts.js [--repo-root <dir>]');
    process.exit(2);
  }
  const result = checkSpecCounts({ root: argv[1] ? path.resolve(argv[1]) : DEFAULT_ROOT });
  if (!result.ok) {
    for (const error of result.errors) console.error(`FAIL [spec-counts]: ${error}`);
    process.exit(1);
  }
  console.log(`PASS [spec-counts]: ${result.fileCount} spec file(s) state no inventory count`);
}

main();
