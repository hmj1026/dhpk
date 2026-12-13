'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { projectOverlapsSource, projectIsSource } = require('../scripts/lib/host-observation');

test('testProjectOverlapsSource_equalPaths_returnsTrue', () => {
  const dir = makeTempDir('dhpk-overlap-equal-');
  const source = path.join(dir, 'repo');
  fs.mkdirSync(source, { recursive: true });
  assert.strictEqual(projectOverlapsSource(source, source), true);
});

test('testProjectOverlapsSource_projectInsideSource_returnsTrue', () => {
  const dir = makeTempDir('dhpk-overlap-inside-');
  const source = path.join(dir, 'repo');
  const nested = path.join(source, 'packages', 'sub');
  fs.mkdirSync(nested, { recursive: true });
  assert.strictEqual(projectOverlapsSource(nested, source), true);
});

test('testProjectOverlapsSource_projectOutsideSource_returnsFalse', () => {
  const dir = makeTempDir('dhpk-overlap-outside-');
  const source = path.join(dir, 'repo');
  const other = path.join(dir, 'consumer');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  assert.strictEqual(projectOverlapsSource(other, source), false);
});

test('testProjectOverlapsSource_symlinkedPath_returnsExpectedOverlap', () => {
  const dir = makeTempDir('dhpk-overlap-symlink-');
  const source = path.join(dir, 'repo');
  const outside = path.join(dir, 'outside');
  const linkToSource = path.join(dir, 'repo-link');
  const linkToOutside = path.join(dir, 'outside-link');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(source, linkToSource);
  fs.symlinkSync(outside, linkToOutside);
  assert.strictEqual(projectOverlapsSource(linkToSource, source), true);
  assert.strictEqual(projectOverlapsSource(source, linkToSource), true);
  assert.strictEqual(projectOverlapsSource(linkToOutside, source), false);
});

test('testProjectOverlapsSource_projectIsParentOfSource_returnsTrue', () => {
  const dir = makeTempDir('dhpk-overlap-parent-');
  const source = path.join(dir, 'workspace', 'dhpk');
  fs.mkdirSync(source, { recursive: true });
  assert.strictEqual(projectOverlapsSource(path.join(dir, 'workspace'), source), true);
});

test('testProjectOverlapsSource_nonExistentPath_returnsDefinedResultWithoutThrowing', () => {
  const dir = makeTempDir('dhpk-overlap-missing-');
  const source = path.join(dir, 'repo');
  fs.mkdirSync(source, { recursive: true });
  assert.strictEqual(projectOverlapsSource(path.join(dir, 'does-not-exist'), source), false);
  assert.strictEqual(projectOverlapsSource(path.join(source, 'missing-child'), source), true);
  assert.strictEqual(projectOverlapsSource(path.join(dir, 'missing-a'), path.join(dir, 'missing-b')), false);
});

test('testProjectOverlapsSource_invalidAndRootPaths_returnsExpectedWithoutThrowing', () => {
  const dir = makeTempDir('dhpk-overlap-invalid-');
  const source = path.join(dir, 'repo');
  fs.mkdirSync(source, { recursive: true });
  assert.strictEqual(projectOverlapsSource(undefined, source), false);
  assert.strictEqual(projectOverlapsSource(source, undefined), false);
  assert.strictEqual(projectOverlapsSource('', source), false);
  assert.strictEqual(projectOverlapsSource('/', source), true);
});

test('testProjectIsSource_strictRealpathEquality_returnsTrueOnlyForSameDirectory', () => {
  const dir = makeTempDir('dhpk-is-source-');
  const parent = path.join(dir, 'workspace');
  const source = path.join(parent, 'repo');
  const child = path.join(source, 'nested');
  const sibling = path.join(parent, 'repo-other');
  const linkToSource = path.join(dir, 'repo-link');
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  fs.symlinkSync(source, linkToSource);

  assert.strictEqual(projectIsSource(source, source), true);
  assert.strictEqual(projectIsSource(linkToSource, source), true);
  assert.strictEqual(projectIsSource(source, linkToSource), true);
  assert.strictEqual(projectIsSource(parent, source), false);
  assert.strictEqual(projectIsSource(child, source), false);
  assert.strictEqual(projectIsSource(sibling, source), false);
  assert.strictEqual(projectIsSource(path.join(dir, 'does-not-exist'), source), false);
  assert.strictEqual(projectIsSource(undefined, source), false);
  assert.strictEqual(projectIsSource(source, undefined), false);
  assert.strictEqual(projectIsSource('', source), false);
  assert.strictEqual(projectIsSource(source, ''), false);
});

run('project-source-overlap');
