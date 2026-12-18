'use strict';

// Pin shared react/nextjs target-selection procedure and Resource boundary (#2180).

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.resolve(__dirname, '..');

const REACT_TARGET_SELECTION = 'skills/react/references/target-selection.md';
const NEXTJS_TARGET_SELECTION = 'skills/nextjs/references/target-selection.md';
const REACT_SKILL = 'skills/react/SKILL.md';
const NEXTJS_SKILL = 'skills/nextjs/SKILL.md';

const TARGET_START = 'Resolve the target before reading';
const CLARIFICATION_GATE = 'Clarification gate';

const NEXTJS_ONLY_BLOCK_START = 'For a single-target compatibility review';
const NEXTJS_ONLY_BLOCK_END = 'an explicit additional target.';

const RESOURCE_BOUNDARY = 'Resource boundary';
const OUTPUT_SECTION = 'Output';

function collapseWhitespace(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractThroughSection(text, fileLabel, startPhrase, sectionTitle) {
  const startIdx = text.indexOf(startPhrase);
  if (startIdx === -1) {
    throw new Error(`${fileLabel}: missing start phrase ${JSON.stringify(startPhrase)}`);
  }
  const sectionRe = new RegExp(`^##\\s+${escapeRegExp(sectionTitle)}\\s*$`, 'm');
  const fromStart = text.slice(startIdx);
  const sectionMatch = sectionRe.exec(fromStart);
  if (!sectionMatch) {
    throw new Error(`${fileLabel}: missing heading ## ${sectionTitle}`);
  }
  const afterHeading = fromStart.slice(sectionMatch.index + sectionMatch[0].length);
  const nextSection = /^##\s+/m.exec(afterHeading);
  const endInFromStart = nextSection
    ? sectionMatch.index + sectionMatch[0].length + nextSection.index
    : fromStart.length;
  const extracted = fromStart.slice(0, endInFromStart);
  if (!collapseWhitespace(extracted)) {
    throw new Error(`${fileLabel}: empty extraction for ## ${sectionTitle}`);
  }
  return extracted;
}

function extractNamedSection(text, fileLabel, sectionTitle, nextSectionTitle) {
  const sectionRe = new RegExp(`^##\\s+${escapeRegExp(sectionTitle)}\\s*$`, 'm');
  const sectionMatch = sectionRe.exec(text);
  if (!sectionMatch) {
    throw new Error(`${fileLabel}: missing heading ## ${sectionTitle}`);
  }
  const afterHeading = text.slice(sectionMatch.index + sectionMatch[0].length);
  const nextRe = new RegExp(`^##\\s+${escapeRegExp(nextSectionTitle)}\\s*$`, 'm');
  const nextMatch = nextRe.exec(afterHeading);
  const body = nextMatch ? afterHeading.slice(0, nextMatch.index) : afterHeading;
  const extracted = `## ${sectionTitle}\n${body}`.replace(/\s+$/, '');
  if (!collapseWhitespace(extracted)) {
    throw new Error(`${fileLabel}: empty extraction for ## ${sectionTitle}`);
  }
  return extracted;
}

function permittedNextjsOnlyBlockRe() {
  return new RegExp(
    `For a\\s+single-target compatibility review[\\s\\S]*?${escapeRegExp(NEXTJS_ONLY_BLOCK_END)}`,
  );
}

function removePermittedNextjsOnlyBlock(text) {
  const blockRe = permittedNextjsOnlyBlockRe();
  const match = blockRe.exec(text);
  if (!match) {
    return { ok: false, normalized: collapseWhitespace(text), reason: 'permitted-block-markers' };
  }
  const without = `${text.slice(0, match.index).replace(/\s+$/, '')} ${text.slice(match.index + match[0].length).replace(/^\s*/, '')}`;
  return { ok: true, normalized: collapseWhitespace(without) };
}

function firstDifferingLine(leftLines, rightLines) {
  const max = Math.max(leftLines.length, rightLines.length);
  for (let i = 0; i < max; i += 1) {
    const left = leftLines[i] === undefined ? undefined : collapseWhitespace(leftLines[i]);
    const right = rightLines[i] === undefined ? undefined : collapseWhitespace(rightLines[i]);
    if (left !== right) {
      return {
        lineNumber: i + 1,
        left: leftLines[i] ?? '(end of file)',
        right: rightLines[i] ?? '(end of file)',
      };
    }
  }
  return null;
}

function assertNormalizedEqual(left, right, leftPath, rightPath) {
  if (collapseWhitespace(left) === collapseWhitespace(right)) return;
  const diff = firstDifferingLine(left.split(/\r?\n/), right.split(/\r?\n/));
  const detail = diff
    ? `first differing line ${diff.lineNumber}: ${leftPath} has ${JSON.stringify(diff.left)} vs ${rightPath} has ${JSON.stringify(diff.right)}`
    : 'normalized text differs after line comparison';
  assert.fail(`${leftPath} and ${rightPath}: ${detail}`);
}

function compareNormalizedPair(left, right, leftLabel, rightLabel) {
  const leftNorm = collapseWhitespace(left);
  const rightNorm = collapseWhitespace(right);
  if (leftNorm === rightNorm) {
    return { match: true };
  }
  const diff = firstDifferingLine(left.split(/\r?\n/), right.split(/\r?\n/));
  return {
    match: false,
    message: diff
      ? `${leftLabel} and ${rightLabel}: first differing line ${diff.lineNumber}`
      : `${leftLabel} and ${rightLabel}: normalized text differs`,
  };
}

function readSkillFamilyTargetSelectionParity(inputs = {}) {
  const reactTargetPath = inputs.reactTargetPath ?? path.join(ROOT, REACT_TARGET_SELECTION);
  const nextjsTargetPath = inputs.nextjsTargetPath ?? path.join(ROOT, NEXTJS_TARGET_SELECTION);
  const reactSkillPath = inputs.reactSkillPath ?? path.join(ROOT, REACT_SKILL);
  const nextjsSkillPath = inputs.nextjsSkillPath ?? path.join(ROOT, NEXTJS_SKILL);

  const reactTargetLabel = inputs.reactTargetLabel ?? REACT_TARGET_SELECTION;
  const nextjsTargetLabel = inputs.nextjsTargetLabel ?? NEXTJS_TARGET_SELECTION;
  const reactSkillLabel = inputs.reactSkillLabel ?? REACT_SKILL;
  const nextjsSkillLabel = inputs.nextjsSkillLabel ?? NEXTJS_SKILL;

  const reactTarget = inputs.reactTargetText ?? fs.readFileSync(reactTargetPath, 'utf8');
  const nextjsTarget = inputs.nextjsTargetText ?? fs.readFileSync(nextjsTargetPath, 'utf8');
  const reactSkill = inputs.reactSkillText ?? fs.readFileSync(reactSkillPath, 'utf8');
  const nextjsSkill = inputs.nextjsSkillText ?? fs.readFileSync(nextjsSkillPath, 'utf8');

  const reactShared = extractThroughSection(
    reactTarget,
    reactTargetLabel,
    TARGET_START,
    CLARIFICATION_GATE,
  );
  const nextjsShared = extractThroughSection(
    nextjsTarget,
    nextjsTargetLabel,
    TARGET_START,
    CLARIFICATION_GATE,
  );
  const stripped = removePermittedNextjsOnlyBlock(nextjsShared);
  if (!stripped.ok) {
    return {
      targetSelection: {
        match: false,
        message: `${nextjsTargetLabel}: permitted nextjs-only block markers missing or out of order; cannot normalize`,
      },
      resourceBoundary: { match: true },
    };
  }

  const targetSelection =
    collapseWhitespace(reactShared) === stripped.normalized
      ? { match: true }
      : compareNormalizedPair(reactShared, stripped.normalized, reactTargetLabel, nextjsTargetLabel);

  const reactBoundary = extractNamedSection(
    reactSkill,
    reactSkillLabel,
    RESOURCE_BOUNDARY,
    OUTPUT_SECTION,
  );
  const nextjsBoundary = extractNamedSection(
    nextjsSkill,
    nextjsSkillLabel,
    RESOURCE_BOUNDARY,
    OUTPUT_SECTION,
  );
  const resourceBoundary =
    collapseWhitespace(reactBoundary) === collapseWhitespace(nextjsBoundary)
      ? { match: true }
      : compareNormalizedPair(reactBoundary, nextjsBoundary, reactSkillLabel, nextjsSkillLabel);

  return { targetSelection, resourceBoundary };
}

module.exports = {
  collapseWhitespace,
  extractThroughSection,
  extractNamedSection,
  removePermittedNextjsOnlyBlock,
  compareNormalizedPair,
  readSkillFamilyTargetSelectionParity,
};

test('target-selection shared procedure matches after permitted nextjs-only removal', () => {
  const result = readSkillFamilyTargetSelectionParity();
  assert.strictEqual(result.targetSelection.match, true, result.targetSelection.message);
});

test('Resource boundary section matches between react and nextjs SKILL.md', () => {
  const result = readSkillFamilyTargetSelectionParity();
  assert.strictEqual(result.resourceBoundary.match, true, result.resourceBoundary.message);
});

test('compareNormalizedPair reports mismatch for synthetic one-word drift', () => {
  const left = 'alpha beta gamma\nsecond line';
  const right = 'alpha delta gamma\nsecond line';
  const outcome = compareNormalizedPair(left, right, 'left.md', 'right.md');
  assert.strictEqual(outcome.match, false);
  assert.match(outcome.message, /left\.md and right\.md: first differing line 1/);
});

test('repository files pass normalized extraction assertions', () => {
  const reactTarget = fs.readFileSync(path.join(ROOT, REACT_TARGET_SELECTION), 'utf8');
  const nextjsTarget = fs.readFileSync(path.join(ROOT, NEXTJS_TARGET_SELECTION), 'utf8');
  const reactSkill = fs.readFileSync(path.join(ROOT, REACT_SKILL), 'utf8');
  const nextjsSkill = fs.readFileSync(path.join(ROOT, NEXTJS_SKILL), 'utf8');

  const reactShared = extractThroughSection(
    reactTarget,
    REACT_TARGET_SELECTION,
    TARGET_START,
    CLARIFICATION_GATE,
  );
  const nextjsShared = extractThroughSection(
    nextjsTarget,
    NEXTJS_TARGET_SELECTION,
    TARGET_START,
    CLARIFICATION_GATE,
  );
  const stripped = removePermittedNextjsOnlyBlock(nextjsShared);
  assert.strictEqual(stripped.ok, true);
  assertNormalizedEqual(reactShared, stripped.normalized, REACT_TARGET_SELECTION, NEXTJS_TARGET_SELECTION);

  const reactBoundary = extractNamedSection(
    reactSkill,
    REACT_SKILL,
    RESOURCE_BOUNDARY,
    OUTPUT_SECTION,
  );
  const nextjsBoundary = extractNamedSection(
    nextjsSkill,
    NEXTJS_SKILL,
    RESOURCE_BOUNDARY,
    OUTPUT_SECTION,
  );
  assertNormalizedEqual(reactBoundary, nextjsBoundary, REACT_SKILL, NEXTJS_SKILL);
});

run('skill-family-target-selection-parity');