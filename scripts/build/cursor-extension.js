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
const KERNEL_START = `<!-- dhpk:rule-kernel:start (subagent subset generated from ${KERNEL_SOURCE}; do not edit) -->`;
const KERNEL_END = '<!-- dhpk:rule-kernel:end -->';
// Only these kernel sections reach subagents; the rest stays in the full policy.
const KERNEL_SECTIONS = Object.freeze([
  'Safety and authorization',
  'Completion boundary',
  'Evidence snapshots',
]);
const KERNEL_FULL_POLICY = `Full policy: ${ROOT_REFERENCE}com.cursor/rules/execution-policy.mdc`;

// Extracts each allowlisted H2 section (heading through the line before the next H2 or EOF).
function extractKernelSections(text, sections = KERNEL_SECTIONS) {
  const lines = text.split('\n');
  return sections.map((name) => {
    const start = lines.indexOf(`## ${name}`);
    if (start === -1) throw new Error(`Kernel section "${name}" is missing from ${KERNEL_SOURCE}`);
    const next = lines.findIndex((line, index) => index > start && line.startsWith('## '));
    return lines.slice(start, next === -1 ? lines.length : next).join('\n').trim();
  }).join('\n\n');
}

// Cursor CLI does not load plugin rules, so subagents carry a kernel subset themselves.
function readKernelSection(root) {
  const body = extractKernelSections(fs.readFileSync(path.join(root, KERNEL_SOURCE), 'utf8'));
  return `\n${KERNEL_START}\n${body}\n\n${KERNEL_FULL_POLICY}\n${KERNEL_END}\n`;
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

module.exports = { buildCursorExtension, extractKernelSections, KERNEL_SECTIONS, KNOWN_GAPS };
