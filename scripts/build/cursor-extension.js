'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readDirectoryEntries, readFileBounded } = require('../lib/bounded-filesystem');
const {
  cursorAgentModel,
  parseToolList,
  rewriteCursorHarnessBody,
  rewriteCursorNativeAgentBody,
} = require('../lib/cursor-harness-adapt');
const { sanitizeMarkdownLinks } = require('../lib/markdown-link-sanitizer');
const { rewriteCursorNativeSupportBody } = require('../lib/native-agent-support');
const { RULE_ACTIVATION_MAP } = require('../lib/rule-activation-map');
const { collectNativeAgentTrapAssets } = require('../lib/standalone-package-assets');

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

const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

function manifest(version) {
  return {
    // The Portable Core plugin is named dhpk on every Host (ADR-0045).
    name: 'dhpk',
    version,
    description: 'Reusable software-development workflows, role-based subagents, and rules for Cursor.',
    author: { name: 'hmj1026' },
    homepage: 'https://github.com/hmj1026/dhpk',
    repository: 'https://github.com/hmj1026/dhpk',
    license: 'MIT',
    keywords: ['dhpk', 'agent', 'cursor'],
    rules: './com.cursor/rules/',
    agents: './com.cursor/agents/',
    variables: { type: 'object', properties: {} },
    skills: './skills/',
  };
}

function parseScalar(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed); } catch (_) { return trimmed.slice(1, -1); }
  }
  return trimmed;
}

// Top-level frontmatter keys as strings; a block scalar (| or >) is joined into one value.
function parseFrontmatter(content) {
  const clean = String(content).replace(/^\uFEFF/, '');
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { fields: {}, body: clean };
  const lines = match[1].split(/\r?\n/);
  const fields = Object.create(null);
  for (let index = 0; index < lines.length; index += 1) {
    const keyMatch = lines[index].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) continue;
    const raw = keyMatch[2].trim();
    if (!/^[|>]/.test(raw)) {
      fields[keyMatch[1]] = parseScalar(raw);
      continue;
    }
    const block = [];
    while (index + 1 < lines.length && (/^\s+/.test(lines[index + 1]) || lines[index + 1].trim() === '')) {
      index += 1;
      block.push(lines[index].replace(/^\s{2}/, ''));
    }
    fields[keyMatch[1]] = block.join(raw.startsWith('>') ? ' ' : '\n').trim();
  }
  return { fields, body: clean.slice(match[0].length) };
}

// Source documents of one Canonical Source directory, without its index and readme.
function listDocuments(directory) {
  const entries = readDirectoryEntries(directory);
  const link = entries.find((entry) => entry.isSymbolicLink());
  if (link) throw new Error(`Cursor source must not be a symlink: ${path.join(directory, link.name)}`);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !/^(?:INDEX|README)\./i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function renderFrontmatter(fields, body) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'boolean') lines.push(`${key}: ${value}`);
    else if (key === 'name') lines.push(`${key}: ${value}`);
    else lines.push(`${key}: ${JSON.stringify(String(value))}`);
  }
  lines.push('---');
  const text = String(body || '').replace(/^\r?\n/, '');
  return `${lines.join('\n')}\n${text}${text.endsWith('\n') || text.length === 0 ? '' : '\n'}`;
}

// Reads one source document; a document Cursor cannot load fails the build.
function readDocument(root, relative) {
  const file = path.join(root, relative);
  const parsed = parseFrontmatter(readFileBounded(file).toString('utf8'));
  const name = parsed.fields.name || path.basename(relative, '.md').toLowerCase().replace(/[^a-z0-9.-]+/g, '-');
  if (!NAME_PATTERN.test(name)) throw new Error(`Cursor document name is not Cursor-safe: ${relative}`);
  return { file, name, fields: parsed.fields, body: parsed.body };
}

function renderAgent(root, relative) {
  const document = readDocument(root, relative);
  const description = document.fields.description;
  if (!description) throw new Error(`Cursor agent has no description: ${relative}`);
  const tools = parseToolList(document.fields.tools);
  return renderFrontmatter({
    name: document.name,
    description,
    model: cursorAgentModel(document.name),
    readonly: !(tools.includes('Write') || tools.includes('Edit')),
  }, sanitizeMarkdownLinks(rewriteCursorNativeAgentBody(document.body), document.file, root));
}

function renderRule(root, relative) {
  const policy = RULE_ACTIVATION_MAP[relative];
  if (!policy) throw new Error(`Cursor rule has no entry in the rule activation map: ${relative}`);
  const document = readDocument(root, relative);
  return renderFrontmatter({
    name: document.name,
    description: policy.description,
    alwaysApply: policy.alwaysOn,
    globs: document.fields.globs,
  }, sanitizeMarkdownLinks(rewriteCursorHarnessBody(document.body), document.file, root));
}

function buildCursorExtension({ root, version }) {
  const kernelSection = readKernelSection(root);
  const entries = [];
  // The kernel section is appended after the path rewrite, which does not apply to it.
  const add = (destination, content, mode = 0o644, suffix = '') => entries.push([
    'com.cursor/' + destination,
    { content: rewriteReferences(content, destination) + suffix, mode },
  ]);

  let needsTraps = false;
  for (const name of listDocuments(path.join(root, 'agents'))) {
    const agent = renderAgent(root, 'agents/' + name);
    // Agents use both direct trap paths and a loader that chooses trap sheets dynamically.
    if (agent.includes(ROOT_REFERENCE + 'agent-traps/')) needsTraps = true;
    add('agents/' + name, agent, 0o644, kernelSection);
  }
  for (const name of listDocuments(path.join(root, 'rules'))) {
    const relative = 'rules/' + name;
    if (RULE_ACTIVATION_MAP[relative] && RULE_ACTIVATION_MAP[relative].maintainerOnly) continue;
    add(relative + 'c', renderRule(root, relative));
  }
  for (const trap of needsTraps ? collectNativeAgentTrapAssets({ root }) : []) {
    add(trap.destination, rewriteCursorNativeSupportBody(trap.content.toString('utf8')), trap.mode);
  }

  entries.push(['.cursor-plugin/plugin.json', {
    content: JSON.stringify(manifest(version), null, 2) + '\n',
    mode: 0o644,
  }]);

  return new Map(entries.sort(([left], [right]) => (left < right ? -1 : Number(left > right))));
}

module.exports = { buildCursorExtension, extractKernelSections, KERNEL_SECTIONS, KNOWN_GAPS };
