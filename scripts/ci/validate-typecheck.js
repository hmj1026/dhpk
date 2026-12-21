'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const baseline = path.join(__dirname, 'typecheck-baseline.json');

function compile() {
  let compiler;
  try {
    compiler = require.resolve('typescript/bin/tsc', { paths: [path.join(root, 'tools/typecheck')] });
  } catch {
    throw new Error('Missing compiler. Run npm ci --workspace=tools/typecheck --workspace=tools/markdown-lint --ignore-scripts');
  }
  const result = spawnSync(process.execPath, [compiler, '-p', 'tools/typecheck', '--pretty', 'false'], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  const groups = new Map();
  // tsc follows imports into tests and skills. Only scripts own baseline entries.
  const diagnostic = /^(.+?)\(\d+,\d+\): error (TS\d+):.*(?:\r?\n[ \t]+.*)*/gm;
  const diagnostics = [...(result.stdout || '').matchAll(diagnostic)];
  // With noEmit, tsc exits 2 for source diagnostics. Reject crashes even after partial output.
  if (result.error || (result.status !== 0 && (result.status !== 2 || !diagnostics.length))
      || /^error TS/m.test(result.stdout)) {
    throw new Error(`Compiler failed (${result.status}): ${result.error || result.stderr || result.stdout}`);
  }
  for (const [message, file, code] of diagnostics) {
    if (!file.startsWith('scripts/')) continue;
    const key = file + ' ' + code;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(message);
  }
  return groups;
}

function readBaseline() {
  try {
    const counts = JSON.parse(fs.readFileSync(baseline, 'utf8'));
    if (counts && typeof counts === 'object' && !Array.isArray(counts)
        && Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0)) return counts;
  } catch {
    // Missing and unreadable baselines have the same recovery command.
  }
  throw new Error('Missing or invalid baseline. Run npm run validate:typecheck -- --write');
}

function main() {
  const groups = compile();
  if (process.argv.includes('--write')) {
    const counts = Object.fromEntries([...groups.keys()].sort().map(key => [key, groups.get(key).length]));
    fs.writeFileSync(baseline, JSON.stringify(counts, null, 2) + '\n');
    console.log('Wrote typecheck baseline');
    return;
  }
  const counts = readBaseline();
  for (const key of new Set([...Object.keys(counts), ...groups.keys()])) {
    const messages = groups.get(key) || [];
    const limit = counts[key] || 0;
    if (messages.length > limit) {
      console.error(`${key}: ${messages.length} exceeds ${limit}\n${messages.join('\n')}`);
      process.exitCode = 1;
    } else if (messages.length < limit) {
      console.log(`Notice: ${key} decreased from ${limit} to ${messages.length}`);
    }
  }
  if (!process.exitCode) console.log('Typecheck within baseline');
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
