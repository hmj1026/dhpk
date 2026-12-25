#!/usr/bin/env node
'use strict';

// Rejects an exact inventory count (skills, stable IDs, catalog entries, roles)
// in openspec/specs/. Such a number goes stale when the inventory changes, so a
// spec states the rule instead.
//
// A count is a number before one of those nouns, with up to four words between
// them. Left alone: the words "one" to "four" and the digits 0 and 1 (structure,
// not a total), limits and examples such as "at most 8" or "when 2", version and
// status numbers such as "Python 3", closed historical sets ("retired",
// "former", "predecessor", "stale", "historical"), and "entries" that are not
// called catalog, live, inventory, public, common, skill or role.
//
// Usage:
//   node scripts/ci/validate-spec-counts.js [--repo-root <dir>]

const fs = require('node:fs');
const path = require('node:path');

const SPECS = 'openspec/specs';

const TENS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
const UNITS = 'one|two|three|four|five|six|seven|eight|nine';
const SMALL = 'five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
const NUMBER = `(?:[2-9]|[1-9][0-9]+|(?:${TENS})(?:-(?:${UNITS}))?|${SMALL})`;
const MARK = '(?:\\*\\*|`)?';
// A space or one line break, never a blank line.
const GAP = '(?:[ \\t]+|[ \\t]*\\n[ \\t]*)';
// Function words end the phrase: "status 2 and the entry" counts nothing.
const STOP = '(?:a|an|and|or|the|of|in|on|to|for|with|is|are|has|per|when|if|by|from|that|then|than)(?![\\w-])';
const QUALIFIER = `(?!${STOP})\`?[a-z][\\w-]*\`?`;
// The singular counts only in the hyphenated form, as in "15-entry selection".
const NOUN = '(?:skills|roles|entries|ids|identifiers|(?<=-)(?:skill|role|entry))';
const COUNT = new RegExp(
  `(?<![\\w.-])${MARK}${NUMBER}${MARK}(?:-|${GAP})(?:${QUALIFIER}${GAP}){0,4}?${NOUN}(?![\\w-])`,
  'gi',
);
const NOT_A_TOTAL = /\b(?:at most|at least|up to|more than|fewer than|a maximum of|a minimum of|exceeds|first|last|when|between\s+\S+\s+and|node|python|php|react|http|status)\s+$/i;
const HISTORICAL = /\b(?:retired|former|predecessor|stale|historical)\b/i;
const INVENTORY_ENTRIES = /\b(?:catalog|live|inventory|public|common|skills?|roles?)\b/i;

/** @param {string} text */
function findCounts(text) {
  const found = [];
  for (const match of text.matchAll(COUNT)) {
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    if (NOT_A_TOTAL.test(before) || HISTORICAL.test(`${before.slice(-16)} ${match[0]}`)) continue;
    if (/\sentries$/i.test(match[0]) && !INVENTORY_ENTRIES.test(match[0])) continue;
    found.push({
      line: text.slice(0, match.index).split('\n').length,
      phrase: match[0].replace(/\s+/g, ' '),
    });
  }
  return found;
}

/** @param {string} root */
function checkSpecCounts(root) {
  const base = path.join(root, SPECS);
  if (!fs.existsSync(base)) return { fileCount: 0, errors: [`${SPECS} is missing under ${root}`] };
  const files = fs.readdirSync(base, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.md'))
    .sort();
  if (files.length === 0) return { fileCount: 0, errors: [`${SPECS} has no spec file under ${root}`] };
  const errors = files.flatMap((file) => findCounts(fs.readFileSync(path.join(base, file), 'utf8'))
    .map(({ line, phrase }) => `${SPECS}/${file.split(path.sep).join('/')}:${line}: exact inventory count '${phrase}'; state the rule and not the number`));
  return { fileCount: files.length, errors };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length > 0 && !(argv.length === 2 && argv[0] === '--repo-root')) {
    console.error('usage: node scripts/ci/validate-spec-counts.js [--repo-root <dir>]');
    process.exit(2);
  }
  const { fileCount, errors } = checkSpecCounts(path.resolve(argv[1] || path.join(__dirname, '..', '..')));
  if (errors.length > 0) {
    for (const error of errors) console.error(`FAIL [spec-counts]: ${error}`);
    process.exit(1);
  }
  console.log(`PASS [spec-counts]: ${fileCount} spec file(s) state no inventory count`);
}

main();
