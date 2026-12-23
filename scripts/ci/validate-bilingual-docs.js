#!/usr/bin/env node
'use strict';

// Ensures edits to any Markdown document that has a `.zh-TW.md` bilingual twin
// (or vice versa) also update its twin in the same change, unless an unexpired
// `<!-- bilingual-exempt: <reason> (expires YYYY-MM-DD) -->` marker is present.
//
// Usage:
//   node scripts/ci/validate-bilingual-docs.js [--diff-base <ref>] [--repo-root <dir>]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const EXEMPT_RE = /<!--\s*bilingual-exempt:\s*([^(\n]+?)\s*\(expires\s+(\d{4}-\d{2}-\d{2})\)\s*-->/;

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, diffBase: null, files: null, today: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--diff-base') args.diffBase = argv[++i];
    else if (arg === '--repo-root') args.root = path.resolve(argv[++i]);
    else if (arg === '--files') args.files = argv[++i].split(',').filter(Boolean);
    else if (arg === '--today') args.today = argv[++i];
    else {
      console.error(`validate-bilingual-docs: unknown argument '${arg}'`);
      process.exit(2);
    }
  }
  return args;
}

/** @param {string} root @param {string[]} gitArgs */
function gitLines(root, gitArgs) {
  const out = execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8' });
  return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** @param {string} root */
function collectBilingualTwins(root) {
  const twins = new Map();
  const zhFiles = gitLines(root, ['ls-files', '*.zh-TW.md']);
  for (const zh of zhFiles) {
    const en = zh.replace(/\.zh-TW\.md$/, '.md');
    if (fs.existsSync(path.join(root, en))) {
      twins.set(en, zh);
      twins.set(zh, en);
    }
  }
  return twins;
}

/** @param {string} root @param {string | null} diffBase */
function collectChangedFiles(root, diffBase) {
  const changed = new Set();
  if (diffBase) {
    for (const file of gitLines(root, ['diff', '--name-only', `${diffBase}...HEAD`])) changed.add(file);
  }
  for (const file of gitLines(root, ['diff', '--name-only', 'HEAD'])) changed.add(file);
  for (const file of gitLines(root, ['diff', '--name-only', '--cached'])) changed.add(file);
  return [...changed].sort();
}

/** @param {string} root @param {string} relPath @param {string} today */
function hasValidExemption(root, relPath, today) {
  const abs = path.join(root, relPath);
  if (!fs.existsSync(abs)) return { valid: false, expired: null };
  const text = fs.readFileSync(abs, 'utf8');
  const match = text.match(EXEMPT_RE);
  if (!match) return { valid: false, expired: null };
  const expiry = match[2];
  if (expiry < today) return { valid: false, expired: expiry };
  return { valid: true, expired: null };
}

/**
 * @param {{ root?: string, diffBase?: string | null, files?: string[] | null, today?: string | null }} [options]
 */
function checkBilingualDocs(options = {}) {
  const root = options.root || DEFAULT_ROOT;
  const today = options.today || new Date().toISOString().slice(0, 10);
  const twins = collectBilingualTwins(root);
  const changed = options.files ? [...new Set(options.files)].sort() : collectChangedFiles(root, options.diffBase || null);
  const changedSet = new Set(changed);
  const errors = [];

  for (const file of changed) {
    const twin = twins.get(file);
    if (!twin || changedSet.has(twin)) continue;
    const exempt = hasValidExemption(root, file, today);
    if (exempt.valid) continue;
    if (exempt.expired) {
      errors.push(`${file}: bilingual-exempt expired on ${exempt.expired}; update its twin ${twin} or renew with human approval`);
    } else {
      errors.push(`${file}: edited without updating its bilingual twin ${twin} (update ${twin} or add <!-- bilingual-exempt: <reason> (expires YYYY-MM-DD) -->)`);
    }
  }

  return { ok: errors.length === 0, pairCount: twins.size / 2, checkedCount: changed.length, errors };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = checkBilingualDocs(args);
  if (!result.ok) {
    for (const error of result.errors) console.error(`FAIL [bilingual-docs]: ${error}`);
    process.exit(1);
  }
  console.log(`PASS [bilingual-docs]: ${result.pairCount} EN/zh-TW pair(s), ${result.checkedCount} changed file(s) clean`);
}

if (require.main === module) main();

module.exports = { checkBilingualDocs, collectBilingualTwins };
