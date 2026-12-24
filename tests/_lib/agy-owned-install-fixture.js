'use strict';

// Writes the custom AGY install that the retired installer leaves: the files of
// a small sample package and its receipts. It needs no installer and no
// on-demand package.

const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./temp-dir');
const { compileAgyPluginPackage } = require('../../scripts/lib/agy-plugin-package');
const { sha256Hex } = require('../../scripts/lib/content-fingerprint');

const SOURCE_COMMIT = 'a'.repeat(40);
const SAMPLE_SOURCE = Object.freeze({
  'agents/sample.md': '---\nname: sample\ndescription: Sample\ntools: ["view_file"]\nmodel: inherit\n---\n\n# Agent\n',
  'rules/sample.md': '# Rule\n',
  'skills/dhpk-sample/SKILL.md': '---\nname: dhpk-sample\ndescription: Sample\n---\n# Skill\n',
});
const SAMPLE_INVENTORY = Object.freeze({
  schema: 'dhpk.distribution-inventory.v2',
  skills: [{ id: 'sample', path: 'skills/dhpk-sample', surfaces: ['agy-plugin'] }],
  modules: [],
  surface_membership: { 'agy-plugin': ['sample'] },
  agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
});

function writeFile(root, relative, content, mode = 0o644) {
  const file = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
}

function writeOwnedAgyInstall(targetRoot, { version = '0.0.1' } = {}) {
  const work = fs.realpathSync(makeTempDir('dhpk-agy-owned-'));
  const source = path.join(work, 'source');
  for (const [relative, content] of Object.entries(SAMPLE_SOURCE)) writeFile(source, relative, content);
  const { plan, adapter } = compileAgyPluginPackage({
    root: source,
    inventory: SAMPLE_INVENTORY,
    outDir: path.join(work, 'package'),
    version,
    sourceVersion: version,
    sourceCommit: SOURCE_COMMIT,
  });
  const { outputs } = adapter.render();
  const contents = new Map(outputs.map((output) => [output.destination, output.content]));
  // The adapter renders the receipts from the digests of the other files.
  const receipts = adapter.renderDerived(plan, {
    session: { fingerprintOf: (file) => sha256Hex(contents.get(file)) },
  }).outputs;
  for (const output of [...outputs, ...receipts]) writeFile(targetRoot, output.destination, output.content, output.mode);
  return targetRoot;
}

module.exports = { writeOwnedAgyInstall };
