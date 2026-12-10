'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { projectOverlapsSource } = require('../scripts/lib/project-source-overlap');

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

run('project-source-overlap');
