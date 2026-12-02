'use strict';

const path = require('node:path');
const { compileCursorPackage } = require('../lib/cursor-plugin-package');

const ROOT_REFERENCE = '${CURSOR_PLUGIN_ROOT}/';
const KNOWN_GAPS = Object.freeze([
  ROOT_REFERENCE + '../dhpk-agent/scripts/cli-dispatch',
]);
const ROOT_REFERENCE_PATTERN = /\$\{CURSOR_PLUGIN_ROOT\}\/(?:(rules|agent-traps|agents)\/|\.\.\/dhpk-agent\/scripts\/cli-dispatch(?=\/|[\s`"'<>()[\]{}:,;]|$))?/g;

function rewriteReferences(content, destination) {
  return content.replace(ROOT_REFERENCE_PATTERN, (reference, directory) => {
    if (directory) return ROOT_REFERENCE + 'com.cursor/' + directory + '/';
    if (KNOWN_GAPS.includes(reference)) return reference;
    throw new Error(`Unsupported CURSOR_PLUGIN_ROOT reference in ${destination}`);
  });
}

function buildCursorExtension({ root, inventory, version }) {
  const compiled = compileCursorPackage({
    root,
    inventory,
    version,
    outDir: path.join(root, 'dist/plugin'),
    sourceCommit: '0'.repeat(40),
  });
  const { outputs } = compiled.adapter.render();
  const agents = outputs.filter(({ destination }) => destination.startsWith('agents/'));
  const rules = outputs.filter(({ destination }) => /^rules\/[^/]+\.mdc$/.test(destination));
  // Agents use both direct trap paths and a loader that chooses trap sheets dynamically.
  const needsTraps = agents.some(({ content }) => content.includes(ROOT_REFERENCE + 'agent-traps/'));
  const traps = needsTraps ? outputs.filter(({ destination }) => destination.startsWith('agent-traps/')) : [];

  const entries = [...agents, ...rules, ...traps].map(({ destination, content, mode }) => [
    'com.cursor/' + destination,
    { content: rewriteReferences(content.toString('utf8'), destination), mode },
  ]);

  const { hooks, commands, ...manifest } = compiled.manifest;
  entries.push(['.cursor-plugin/plugin.json', {
    content: JSON.stringify({
      ...manifest,
      // The Portable Core plugin is named dhpk on every Host (ADR-0045).
      name: 'dhpk',
      description: 'Reusable software-development workflows, role-based subagents, and rules for Cursor.',
      agents: './com.cursor/agents/',
      rules: './com.cursor/rules/',
      skills: './skills/',
    }, null, 2) + '\n',
    mode: 0o644,
  }]);

  return new Map(entries.sort(([left], [right]) => (left < right ? -1 : Number(left > right))));
}

module.exports = { buildCursorExtension, KNOWN_GAPS };
