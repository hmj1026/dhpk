'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const POINTER_SUFFIX = 'skills/doc-maintain/references/update.md';
const HEADING = '### Canonical owners';
const PROJECT_DIR_PREFIX = '$PROJECT_DIR/';

function parseCanonicalOwnerPaths(markdown) {
  const headingIndex = markdown.indexOf(HEADING);
  if (headingIndex < 0) {
    throw new Error(`missing heading ${HEADING}`);
  }
  const afterHeading = markdown.slice(headingIndex);
  const tableStart = afterHeading.indexOf('| Fact |');
  if (tableStart < 0) {
    throw new Error('missing Canonical owners table');
  }
  const tableSection = afterHeading.slice(tableStart);
  const tableEnd = tableSection.search(/\n\n(?!\|)/);
  const tableText = tableEnd < 0 ? tableSection : tableSection.slice(0, tableEnd);
  const paths = [];
  const re = /`(\$PROJECT_DIR\/[^`]+)`/g;
  let match;
  while ((match = re.exec(tableText)) !== null) {
    const full = match[1];
    const rel = full.slice(PROJECT_DIR_PREFIX.length);
    if (rel.includes('..') || rel.startsWith('/')) {
      throw new Error(`invalid canonical owner path: ${full}`);
    }
    paths.push(rel);
  }
  if (paths.length === 0) {
    throw new Error('no $PROJECT_DIR/ paths parsed from Canonical owners table');
  }
  return paths;
}

function pathsMissingOnDisk(paths) {
  return paths.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
}

function stripPluginRootCitations(agentText) {
  return agentText.replace(/\$\{CLAUDE_PLUGIN_ROOT\}\/[^\s`)\]]+/g, '');
}

function pathsFoundInAgent(agentText, paths) {
  const stripped = stripPluginRootCitations(agentText);
  return paths.filter((rel) => stripped.includes(rel));
}

function reportTableProblems(tableMarkdown, agentText) {
  const paths = parseCanonicalOwnerPaths(tableMarkdown);
  const missing = pathsMissingOnDisk(paths);
  const inAgent = pathsFoundInAgent(agentText, paths);
  return { paths, missing, inAgent };
}

test('canonical owner paths exist and stay out of doc-updater agent', () => {
  const updateRef = read('skills', 'doc-maintain', 'references', 'update.md');
  const agent = read('agents', 'doc-updater.md');
  const { paths, missing, inAgent } = reportTableProblems(updateRef, agent);

  assert.ok(paths.length >= 10, `expected at least 10 owner paths, got ${paths.length}`);
  for (const rel of missing) {
    assert.fail(`nonexistent canonical owner path: ${rel}`);
  }
  for (const rel of inAgent) {
    assert.fail(`owner path must not appear in agents/doc-updater.md: ${rel}`);
  }
  assert.ok(
    agent.includes(POINTER_SUFFIX),
    `agents/doc-updater.md must point at ${POINTER_SUFFIX}`,
  );
});

test('fixture: nonexistent table path is reported', () => {
  const table = [
    HEADING,
    '',
    '| Fact | Preferred owner |',
    '| --- | --- |',
    '| Demo | `$PROJECT_DIR/no/such/file.json` |',
  ].join('\n');
  const { missing } = reportTableProblems(table, '');
  assert.deepStrictEqual(missing, ['no/such/file.json']);
});

test('fixture: table path present in agent text is reported', () => {
  const table = [
    HEADING,
    '',
    '| Fact | Preferred owner |',
    '| --- | --- |',
    '| Demo | `$PROJECT_DIR/docs/configuration.md` |',
  ].join('\n');
  const agent = 'see docs/configuration.md for config';
  const { inAgent } = reportTableProblems(table, agent);
  assert.deepStrictEqual(inAgent, ['docs/configuration.md']);
});

test('fixture: invalid path with parent segment is rejected', () => {
  const table = [
    HEADING,
    '',
    '| Fact | Preferred owner |',
    '| --- | --- |',
    '| Bad | `$PROJECT_DIR/../escape` |',
  ].join('\n');
  assert.throws(
    () => parseCanonicalOwnerPaths(table),
    /invalid canonical owner path/,
  );
});

run('doc-updater-owner-map');