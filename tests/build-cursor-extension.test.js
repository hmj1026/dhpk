'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test, run } = require('./_lib/tinytest');
const { compileCursorPackage } = require('../scripts/lib/cursor-plugin-package');
const { buildCursorExtension, KNOWN_GAPS } = require('../scripts/build/cursor-extension');

const root = path.resolve(__dirname, '..');
const inventory = require('../manifests/distribution-inventory.json');
const version = '1.2.3';
const rootReference = '${CURSOR_PLUGIN_ROOT}/';

test('Cursor extension preserves the native documents and relocates the plugin paths', () => {
  const options = { root, inventory, version };
  const compiled = compileCursorPackage({
    ...options,
    outDir: path.join(root, 'dist/plugin'),
    sourceCommit: '0'.repeat(40),
  });
  const nativeOutputs = compiled.adapter.render().outputs;
  const documents = nativeOutputs.filter(({ destination }) =>
    /^agents\//.test(destination) || /^rules\/[^/]+\.mdc$/.test(destination));
  const hasTrapReferences = documents.some(({ destination, content }) =>
    destination.startsWith('agents/') && content.includes(rootReference + 'agent-traps/'));
  const trapFiles = nativeOutputs.filter(({ destination }) =>
    hasTrapReferences && destination.startsWith('agent-traps/'));
  const manifestPath = '.cursor-plugin/plugin.json';
  const output = buildCursorExtension(options);

  assert.ok(output instanceof Map);
  assert.ok(documents.some(({ destination }) => destination.startsWith('agents/')));
  assert.ok(documents.some(({ destination }) => destination.startsWith('rules/')));
  assert.ok(trapFiles.length > 0);
  assert.deepEqual([...output.keys()], [
    manifestPath,
    ...[...documents, ...trapFiles].map(({ destination }) => 'com.cursor/' + destination),
  ].sort());

  for (const { destination, content, mode } of [...documents, ...trapFiles]) {
    const projected = output.get('com.cursor/' + destination);
    assert.equal(projected.mode, mode, destination);
    const body = projected.content.toString();
    const expected = content.toString().replace(
      /\$\{CURSOR_PLUGIN_ROOT\}\/(?=(?:rules|agent-traps|agents)\/)/g,
      rootReference + 'com.cursor/',
    );
    assert.equal(body, expected, destination);
    assert.deepEqual(
      Buffer.from(body.replaceAll(rootReference + 'com.cursor/', rootReference)),
      content,
      destination,
    );
  }

  const manifest = JSON.parse(output.get(manifestPath).content);
  // The Portable Core plugin is named dhpk on every Host (ADR-0045).
  assert.equal(manifest.name, 'dhpk');
  assert.doesNotMatch(manifest.description, /projection/i);
  assert.equal(manifest.version, version);
  assert.equal(manifest.agents, './com.cursor/agents/');
  assert.equal(manifest.rules, './com.cursor/rules/');
  assert.equal(manifest.skills, './skills/');
  for (const key of ['agents', 'rules', 'skills']) {
    assert.match(manifest[key], /^\.\/(?:com\.cursor|skills)\//, key);
  }
  for (const [relPath, { content }] of output) {
    if (!relPath.startsWith('com.cursor/')) continue;
    const stray = content.toString().match(/\$\{CURSOR_PLUGIN_ROOT\}\/(?!com\.cursor\/|\.\.\/dhpk-agent\/scripts\/cli-dispatch)/);
    assert.equal(stray, null, relPath);
  }
  assert.equal(Object.hasOwn(manifest, 'hooks'), false);
  assert.equal(Object.hasOwn(manifest, 'commands'), false);
  assert.deepEqual(KNOWN_GAPS, [rootReference + '../dhpk-agent/scripts/cli-dispatch']);
  assert.deepEqual([...buildCursorExtension(options)], [...output]);
});

run('build-cursor-extension');
