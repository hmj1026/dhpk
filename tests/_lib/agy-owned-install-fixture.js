'use strict';

// Writes the custom AGY install that the retired installer left: the files of a
// small sample package and its two receipts. The receipt is the record of that
// installer, kept as data; nothing in the repository writes this format now.

const fs = require('node:fs');
const path = require('node:path');
const { sha256Hex } = require('../../scripts/lib/content-fingerprint');

const SAMPLE_FILES = Object.freeze({
  'agents/sample.md': '---\nname: sample\ndescription: Sample\ntools: ["view_file"]\nmodel: inherit\n---\n\n# Agent\n',
  'rules/sample.md': '# Rule\n',
  'skills/dhpk-sample/SKILL.md': '---\nname: dhpk-sample\ndescription: Sample\n---\n# Skill\n',
});
const INVENTORY_DIGEST = '3825bef65974cd4b51da3d9dd730b5379731d12372051827dc77e1698fdea285';
const PLAN_ID = '251da4e7e5918ce0bf266e76af4d3d75a40fefab85579f49e1cbd95215f85840';

// Keys are in the sorted order that the installer wrote.
// `planId`, `fingerprints.plan` and `rollbackIdentity` of `installation` keep the
// values of version 0.0.1 for every version. The live code checks only that they
// are digests and that `fingerprints.plan` equals `planId`; it does not derive
// them from the version.
function receipt(version, fingerprints) {
  return {
    evidence: {},
    fingerprints,
    generatedFromCommit: 'a'.repeat(40),
    generatorVersion: '1.0.0',
    installation: {
      fingerprints: { inventory: INVENTORY_DIGEST, plan: PLAN_ID },
      ownership: { owner: 'plugins/dhpk-agy', roots: ['plugins/dhpk-agy'] },
      planId: PLAN_ID,
      profileId: 'surface-default',
      rollbackIdentity: '46b1e56f7aadfb91fd8b3d259396bdf036bf19a0a815640b20f15051f555b807',
      schema: 'dhpk.installation-receipt.v1',
      scope: 'user',
      selectedStableIds: ['sample'],
      supportClosure: { stableIds: ['sample'] },
    },
    inventoryDigest: INVENTORY_DIGEST,
    inventoryRevision: `sha256:${INVENTORY_DIGEST}`,
    owner: 'plugins/dhpk-agy',
    packageRoot: 'plugins/dhpk-agy',
    provenanceSchema: 'dhpk.platform-provenance.v1',
    route: { packageRoot: 'plugins/dhpk-agy/', sourceRoot: 'agents/, rules/, skills/, agent-traps/' },
    schema: 'dhpk.agy-plugin.v1',
    selectedIds: { agents: ['sample.md'], rules: ['rules/sample.md'], skills: ['sample'] },
    selection: {
      compiler: { id: 'distribution-compiler', version: '1' },
      planFingerprint: '98a54491d3a5fdf75732992e1e9cc0218da99da16d47bfa60b436c55e3675a10',
      selectedStableIds: ['sample'],
      selectionPolicy: null,
      surface: 'agy-plugin',
    },
    sourceCommit: 'a'.repeat(40),
    sourceVersion: version,
    surface: 'agy-plugin',
    transform: { id: 'agy-agent-frontmatter-v1', version: '1' },
  };
}

function writeOwnedAgyInstall(targetRoot, { version = '0.0.1' } = {}) {
  const files = {
    ...SAMPLE_FILES,
    'plugin.json': `${JSON.stringify({ description: 'dhpk native Antigravity CLI plugin', name: 'dhpk', skills: ['./skills/'], version })}\n`,
  };
  const fingerprints = Object.fromEntries(Object.keys(files).sort().map((relative) => [relative, sha256Hex(files[relative])]));
  files['fingerprints.json'] = `${JSON.stringify({ files: fingerprints, schema: 'dhpk.agy-plugin.v1' })}\n`;
  files['provenance.json'] = `${JSON.stringify(receipt(version, fingerprints))}\n`;
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(targetRoot, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    fs.chmodSync(file, 0o644);
  }
  return targetRoot;
}

module.exports = { writeOwnedAgyInstall };
