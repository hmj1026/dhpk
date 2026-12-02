'use strict';

const fs = require('node:fs');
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

const KERNEL_SOURCE = 'rules/execution-policy-kernel.md';
const KERNEL_START = `<!-- dhpk:rule-kernel:start (generated from ${KERNEL_SOURCE}; do not edit) -->`;
const KERNEL_END = '<!-- dhpk:rule-kernel:end -->';

// Cursor CLI does not load plugin rules, so subagents carry the kernel text themselves.
// The kernel only uses ${POLICY_BUNDLE_ROOT} placeholders, which are resolved at run time, so no relocation applies.
function readKernelSection(root) {
  const body = fs.readFileSync(path.join(root, KERNEL_SOURCE), 'utf8')
    .replace(/^---\n[\s\S]*?\n---\n/, '')
    .trim();
  return `\n${KERNEL_START}\n${body}\n${KERNEL_END}\n`;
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

  const kernelSection = readKernelSection(root);
  const entries = [...agents, ...rules, ...traps].map(({ destination, content, mode }) => {
    const rewritten = rewriteReferences(content.toString('utf8'), destination);
    const isAgent = /^agents\/[^/]+\.md$/.test(destination);
    return ['com.cursor/' + destination, { content: isAgent ? rewritten + kernelSection : rewritten, mode }];
  });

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
