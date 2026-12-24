'use strict';

// Claude Code extension of the Portable Core package: every non-skill part of
// the Claude runtime (agents, hooks, scripts, rules, ...) relocated under
// com.anthropic.claude-code/, plus the Claude plugin manifest that registers it.
// Pure function: returns Map<relPath, { content, mode }> and writes nothing.

const fs = require('node:fs');
const path = require('node:path');
const { buildCanonicalRuntimeMap } = require('../ci/gen-claude-marketplace-package');
const { stripYamlFrontmatter } = require('../lib/claude-directory-reduction');

const EXTENSION = 'com.anthropic.claude-code';
const MANIFEST = '.claude-plugin/plugin.json';
const GROK_MANIFEST = '.grok-plugin/plugin.json';
const SOURCE_ICON = '.claude-plugin/icon.png';
const ICON = `${EXTENSION}/icon.png`;
const HOOKS_SOURCE = 'hooks/hooks.json';
const HOOKS = `${EXTENSION}/hooks.json`;
const AGENT_INDEX = `${EXTENSION}/agents/INDEX.md`;
const PLUGIN_ROOT = '${CLAUDE_PLUGIN_ROOT}';
// Runtime directories that move under the extension.
const NESTED_DIRECTORIES = ['agent-traps', 'agents', 'docs', 'hooks', 'manifests', 'rules', 'scripts', 'templates'];
// Referenced directories that keep their package-root location (core skills).
const ROOT_DIRECTORIES = ['skills'];
// Root files of the runtime map that belong to the core package, not the extension.
const CORE_ROOT_FILES = new Set(['LICENSE', 'README.md', 'provenance.json']);

const REFERENCE = /\$\{CLAUDE_PLUGIN_ROOT\}("?)\/([A-Za-z0-9._-]+)/g;

function rewriteReferences(text, file) {
  return text.replace(REFERENCE, (match, quote, directory) => {
    if (ROOT_DIRECTORIES.includes(directory)) return match;
    if (!NESTED_DIRECTORIES.includes(directory)) {
      throw new Error(`${file}: unmapped ${PLUGIN_ROOT} reference: ${match}`);
    }
    return `${PLUGIN_ROOT}${quote}/${EXTENSION}/${directory}`;
  });
}

function rewriteJson(value, file) {
  if (typeof value === 'string') return rewriteReferences(value, file);
  if (Array.isArray(value)) return value.map((item) => rewriteJson(item, file));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteJson(item, file)]));
  }
  return value;
}

function relocatedContent(source, destination, entry) {
  const buffer = Buffer.from(entry.content);
  if (buffer.includes(0)) return buffer;
  const original = buffer.toString('utf8');
  if (!original.includes(PLUGIN_ROOT)) return buffer;
  if (source === HOOKS_SOURCE) {
    return Buffer.from(`${JSON.stringify(rewriteJson(JSON.parse(original), destination), null, 2)}\n`);
  }
  const rewritten = rewriteReferences(original, destination);
  return rewritten === original ? buffer : Buffer.from(rewritten);
}

function relocate(runtime) {
  const files = new Map();
  for (const [source, entry] of runtime) {
    if (source.startsWith('skills/') || CORE_ROOT_FILES.has(source) || source === MANIFEST) continue;
    const destination = source === HOOKS_SOURCE ? HOOKS
      : (source === SOURCE_ICON ? ICON : `${EXTENSION}/${source}`);
    files.set(destination, { content: relocatedContent(source, destination, entry), mode: entry.mode });
  }
  // Grok Build takes every Markdown file with frontmatter in the agent directory
  // for a role, and the index is not one.
  const index = files.get(AGENT_INDEX);
  if (index) files.set(AGENT_INDEX, { ...index, content: Buffer.from(stripYamlFrontmatter(index.content.toString('utf8'))) });
  return files;
}

// After relocation no reference may still point at the old package-root layout:
// the bare $CLAUDE_PLUGIN_ROOT/ form (never rewritten), or a braced form whose
// first directory is neither a core directory nor the extension directory.
const BARE_REFERENCE = /\$CLAUDE_PLUGIN_ROOT(?![A-Za-z0-9_])"?\//;

function staleReferences(files) {
  const stale = [];
  for (const [file, entry] of files) {
    const buffer = Buffer.from(entry.content);
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    if (BARE_REFERENCE.test(text)) stale.push(`${file}: bare $CLAUDE_PLUGIN_ROOT/ reference`);
    for (const [match, , directory] of text.matchAll(new RegExp(REFERENCE.source, 'g'))) {
      if (!ROOT_DIRECTORIES.includes(directory) && directory !== EXTENSION) stale.push(`${file}: un-rewritten reference ${match}`);
    }
  }
  return stale;
}

// Documents that agent text names: a repository-relative docs/ path, which no
// consumer project resolves, or a plugin-root path under the extension.
const REPOSITORY_DOCUMENT = /(?<![\w./}>~-])(?:\.{0,2}\/)*docs\/[\w./-]+\.md\b/g;
const PACKAGED_DOCUMENT = /\$\{CLAUDE_PLUGIN_ROOT\}"?\/(com\.anthropic\.claude-code\/[\w./-]+\.md)\b/g;

// A stack module or skill path. dhpk-stacks ships the modules and the stack
// skills; text that names one marks it with the dhpk-stacks: prefix.
const STACK_PATH = /(?<![\w./:}>~-])(?:\.{1,2}\/)*(modules|skills)\/([\w.*-]+)\/[\w./*-]*/g;
const PACKAGED_SKILL_FILE = /\$\{CLAUDE_PLUGIN_ROOT\}"?\/(skills\/[\w./-]+\.\w+)/g;
const AGENT_TEXT = [`${EXTENSION}/agents/`, `${EXTENSION}/agent-traps/`];

function missingAgentDocuments(files, skillFiles = []) {
  const missing = [];
  const shippedSkillFiles = new Set(skillFiles);
  const shippedSkills = new Set(skillFiles.map((file) => file.split('/')[1]));
  for (const [file, entry] of files) {
    // The index is not a registered agent.
    if (!AGENT_TEXT.some((prefix) => file.startsWith(prefix)) || !file.endsWith('.md') || path.posix.basename(file) === 'INDEX.md') continue;
    const text = Buffer.from(entry.content).toString('utf8');
    for (const [match] of text.matchAll(REPOSITORY_DOCUMENT)) missing.push(`${file}: repository path ${match}`);
    for (const [match, target] of text.matchAll(PACKAGED_DOCUMENT)) {
      if (!files.has(target)) missing.push(`${file}: missing document ${match}`);
    }
    for (const [match, kind, id] of text.matchAll(STACK_PATH)) {
      if (kind === 'modules' || !shippedSkills.has(id)) missing.push(`${file}: unmarked dhpk-stacks path ${match}`);
    }
    for (const [match, target] of text.matchAll(PACKAGED_SKILL_FILE)) {
      if (!shippedSkillFiles.has(target)) missing.push(`${file}: missing skill file ${match}`);
    }
  }
  return missing;
}

function assertRelocated(files, skillFiles) {
  const stale = staleReferences(files);
  if (stale.length > 0) throw new Error(`Claude extension keeps ${PLUGIN_ROOT} references to the old layout:\n${stale.join('\n')}`);
  const missing = missingAgentDocuments(files, skillFiles);
  if (missing.length > 0) {
    throw new Error(`Claude agents reference documents the package does not contain (ship the document and use ${PLUGIN_ROOT}/docs/..., or write dhpk-stacks:<path> for a file of that plugin):\n${missing.join('\n')}`);
  }
}

function claudeManifest(runtime, files) {
  const source = runtime.get(MANIFEST);
  if (!source) throw new Error(`Claude runtime has no ${MANIFEST}`);
  const base = JSON.parse(Buffer.from(source.content).toString('utf8'));
  const agents = [...files.keys()]
    .filter((file) => file.startsWith(`${EXTENSION}/agents/`) && file.endsWith('.md') && path.posix.basename(file) !== 'INDEX.md')
    .sort()
    .map((file) => `./${file}`);
  const { commands, ...rest } = base;
  const manifest = { ...rest, icon: `./${ICON}`, agents, hooks: `./${HOOKS}`, skills: './skills/' };
  const commandFiles = [...files.keys()].filter((file) => file.startsWith(`${EXTENSION}/commands/`) && file.endsWith('.md')).sort();
  if (commandFiles.length > 0) manifest.commands = commandFiles.map((file) => `./${file}`);
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

// Grok Build prefers this manifest over the Claude one. It reads `agents` as a
// directory, where Claude Code takes a list of files.
/**
 * @param {{ name: string, version: string, description: string, agents?: string[] }} claude
 * @param {{ skills?: string, hooks: string }} components
 */
function grokManifest({ name, version, description, agents = [] }, { skills, hooks }) {
  const directories = [...new Set(agents.map((agent) => path.posix.normalize(path.posix.dirname(agent))))];
  if (directories.length !== 1) {
    throw new Error(`${GROK_MANIFEST}: the ${name} agents must be in one directory, found ${directories.length}`);
  }
  return `${JSON.stringify({ name, version, description, skills, hooks, agents: `./${directories[0]}/` }, null, 2)}\n`;
}

function buildClaudeExtension({ root, version }) {
  const runtime = buildCanonicalRuntimeMap(fs.realpathSync(root), { version });
  const files = relocate(runtime);
  assertRelocated(files, [...runtime.keys()].filter((file) => file.startsWith('skills/')));
  const manifest = claudeManifest(runtime, files);
  const claude = JSON.parse(manifest);
  files.set(MANIFEST, { content: manifest, mode: 0o644 });
  files.set(GROK_MANIFEST, { content: grokManifest(claude, claude), mode: 0o644 });
  return new Map([...files].sort(([left], [right]) => (left < right ? -1 : (left > right ? 1 : 0))));
}

module.exports = { EXTENSION, GROK_MANIFEST, buildClaudeExtension, grokManifest, missingAgentDocuments, staleReferences };
