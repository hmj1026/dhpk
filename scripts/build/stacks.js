'use strict';

// dhpk-stacks as a dependent of the Portable Core package. Pure function:
// returns Map<relPath, { content, mode }> and writes nothing.

const { planStacksTree } = require('../ci/gen-claude-marketplace-package');
const { GROK_MANIFEST, grokManifest } = require('./claude-extension');

const MANIFEST = '.claude-plugin/plugin.json';
// The Claude manifest names neither hooks nor skills: Claude Code finds both by default.
function defaultComponents(files) {
  const hasSkills = [...files.keys()].some((file) => file.startsWith('skills/'));
  return { ...(hasSkills ? { skills: './skills/' } : {}), hooks: './hooks/hooks.json' };
}

function withCoreDependency(entry) {
  const manifest = JSON.parse(Buffer.from(entry.content).toString('utf8'));
  return { ...entry, content: Buffer.from(`${JSON.stringify({ ...manifest, dependencies: ['dhpk'] }, null, 2)}\n`) };
}

function buildStacks({ root, version }) {
  const files = new Map();
  for (const output of planStacksTree(root, { version }).outputs) {
    files.set(output.destination, { content: output.content, mode: output.mode });
  }
  const manifest = files.get(MANIFEST);
  if (!manifest) throw new Error(`stacks package has no ${MANIFEST}`);
  files.set(MANIFEST, withCoreDependency(manifest));
  const claude = JSON.parse(Buffer.from(manifest.content).toString('utf8'));
  files.set(GROK_MANIFEST, { content: Buffer.from(grokManifest(claude, defaultComponents(files))), mode: 0o644 });
  return new Map([...files].sort(([left], [right]) => (left < right ? -1 : (left > right ? 1 : 0))));
}

module.exports = { buildStacks };
