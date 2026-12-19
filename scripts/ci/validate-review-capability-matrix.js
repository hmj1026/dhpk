#!/usr/bin/env node
'use strict';

// Validate the maintainer review capability-gap matrix.
// Usage: node scripts/ci/validate-review-capability-matrix.js [repo-root]

const fs = require('node:fs');
const path = require('node:path');

const MATRIX_REL = 'docs/maintainer/review-capability-gaps.md';
const BUILT_INS = Object.freeze(['/simplify', '/code-review', '/security-review', '/review']);
const OBSERVED_AS = Object.freeze(['bundled-skill', 'bundled-command', 'user-skill', 'absent']);
const STATUSES = Object.freeze(['covered', 'gap-absorbed', 'not-applicable']);
const VERSION_LINE = /^Claude Code version compared: (\d+\.\d+\.\d+)$/;
const VERSION_PREFIX = 'Claude Code version compared:';
const TEST_OR_VALIDATOR = /^(tests\/|scripts\/ci\/)/;

function splitRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  return trimmed.slice(1, -1).split('|').map((cell) => cell.trim());
}

function isSeparator(cells) {
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function citedPaths(cell) {
  const text = String(cell || '');
  const paths = [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  if (paths.length === 0 && text && !text.includes(' ')) paths.push(text);
  return paths;
}

function existingPath(root, rel) {
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return false;
  return fs.existsSync(path.join(root, rel));
}

function readIfPresent(root, rel) {
  if (!existingPath(root, rel)) return null;
  const abs = path.join(root, rel);
  if (!fs.statSync(abs).isFile()) return null;
  return fs.readFileSync(abs, 'utf8');
}

function validateMatrix(root) {
  const errors = [];
  const matrixPath = path.join(root, MATRIX_REL);
  if (!fs.existsSync(matrixPath)) {
    errors.push(`${MATRIX_REL}: missing matrix file`);
    return errors;
  }

  const raw = fs.readFileSync(matrixPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNo = index + 1;
    if (/^\s*```/.test(line)) {
      errors.push(`${MATRIX_REL}:${lineNo}: fenced code block is not allowed`);
    }
    if (/^\s*>/.test(line)) {
      errors.push(`${MATRIX_REL}:${lineNo}: blockquote line is not allowed`);
    }
  }

  const first = lines[0] || '';
  const versionMatch = VERSION_LINE.exec(first);
  if (!first.startsWith(VERSION_PREFIX)) {
    errors.push(`${MATRIX_REL}: missing ${VERSION_PREFIX} line`);
  } else if (!versionMatch) {
    errors.push(`${MATRIX_REL}:1: version must be X.Y.Z, got ${first.slice(VERSION_PREFIX.length).trim() || '(empty)'}`);
  }

  const seen = new Set();
  let headerSeen = false;
  for (let index = 0; index < lines.length; index += 1) {
    const cells = splitRow(lines[index]);
    if (!cells) continue;
    const lineNo = index + 1;
    if (!headerSeen) {
      headerSeen = true;
      continue;
    }
    if (isSeparator(cells)) continue;
    if (cells.length < 7) {
      errors.push(`${MATRIX_REL}:${lineNo}: expected 7 columns`);
      continue;
    }

    const [builtIn, observed, capability, counterpart, status, evidence, absorbed] = cells;
    if (!BUILT_INS.includes(builtIn)) {
      errors.push(`${MATRIX_REL}:${lineNo}: unknown built-in ${builtIn}`);
    } else {
      seen.add(builtIn);
    }
    if (!OBSERVED_AS.includes(observed)) {
      errors.push(`${MATRIX_REL}:${lineNo}: unknown Observed as ${observed}`);
    }
    if (!STATUSES.includes(status)) {
      errors.push(`${MATRIX_REL}:${lineNo}: unknown Status ${status}`);
    }
    if ((observed === 'user-skill' || observed === 'absent') && status !== 'not-applicable') {
      errors.push(`${MATRIX_REL}:${lineNo}: ${observed} rows must be not-applicable`);
    }

    if (status === 'covered' || status === 'gap-absorbed') {
      const paths = [...citedPaths(counterpart), ...citedPaths(evidence)];
      if (paths.length === 0) {
        errors.push(`${MATRIX_REL}:${lineNo}: ${status} row cites no repository path`);
      }
      for (const rel of paths) {
        if (!existingPath(root, rel)) {
          errors.push(`${MATRIX_REL}:${lineNo}: cited path does not exist: ${rel}`);
        }
      }
    }

    if (status === 'gap-absorbed') {
      const absorbedPaths = citedPaths(absorbed);
      const testPaths = absorbedPaths.filter((rel) => TEST_OR_VALIDATOR.test(rel));
      if (testPaths.length === 0) {
        errors.push(`${MATRIX_REL}:${lineNo}: gap-absorbed row needs a tests/ or scripts/ci/ path`);
      }
      for (const rel of absorbedPaths) {
        if (!existingPath(root, rel)) {
          errors.push(`${MATRIX_REL}:${lineNo}: cited path does not exist: ${rel}`);
        }
      }
      const evidencePaths = citedPaths(evidence);
      const present = evidencePaths.some((rel) => {
        const text = readIfPresent(root, rel);
        return text !== null && capability && text.includes(capability);
      });
      if (!present) {
        errors.push(`${MATRIX_REL}:${lineNo}: gap-absorbed capability missing from counterpart: ${capability}`);
      }
    }
  }

  for (const builtIn of BUILT_INS) {
    if (!seen.has(builtIn)) {
      errors.push(`${MATRIX_REL}: built-in ${builtIn} has no row`);
    }
  }

  return errors;
}

function main(argv = process.argv.slice(2)) {
  const root = path.resolve(argv[0] || path.join(__dirname, '..', '..'));
  const errors = validateMatrix(root);
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
    return 1;
  }
  console.log(`PASS [review-capability-matrix]: ${MATRIX_REL}`);
  return 0;
}

if (require.main === module) main();

module.exports = { BUILT_INS, validateMatrix, main };
