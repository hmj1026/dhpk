'use strict';

// The AGY form of the Host extension content at the package root: agents/,
// rules/ and the support files those agents read, rendered from the Canonical
// Sources. skills/ come from core-skills and the manifest from manifests, so
// neither is emitted here.

const fs = require('node:fs');
const path = require('node:path');
const { adaptFrontmatter } = require('../agy-adapt-agents');
const { RULE_ACTIVATION_MAP } = require('../lib/rule-activation-map');
const { assertPhysicalDirectory, isInside, lstatOrNull, readFileBounded } = require('../lib/bounded-filesystem');
const { sanitizeMarkdownLinks } = require('../lib/markdown-link-sanitizer');
const { NATIVE_AGENT_TRAP_FILES } = require('../lib/standalone-package-assets');
const {
  NATIVE_AGENT_SUPPORT_FILES,
  rewriteAgyNativeAgentBody,
  rewriteAgyNativeSupportBody,
} = require('../lib/native-agent-support');

const ROOT = path.join(__dirname, '..', '..');
const DISPATCH_REFERENCE = /scripts\/(?:cli-dispatch\/|fast-worker-selector\.js)/;
const EXECUTION_POLICY_RULE = 'rules/execution-policy.md';
const EXECUTION_POLICY_POINTER = [
  '# Execution Policy',
  '',
  'For routing, dispatch, review, git, or escalation questions, select the',
  '[full execution policy](../skills/flow-guide/references/execution-bundle/rules/execution-policy.md).',
  "Resolve this link relative to this rule file's directory, not the consumer",
  "working directory. Derive `POLICY_BUNDLE_ROOT` from the selected resource's",
  'real grandparent. Read its kernel first, then load only required sections.',
  '',
].join('\n');

function assertSafeRelative(relative, label) {
  if (typeof relative !== 'string' || relative.length === 0 || relative.includes('\0')) {
    throw new Error(`${label} must be a non-empty relative path`);
  }
  if (relative.includes('\\') || path.posix.isAbsolute(relative) || /^[A-Za-z]:[\\/]/.test(relative)) {
    throw new Error(`${label} must be POSIX relative: ${relative}`);
  }
  const normalized = path.posix.normalize(relative);
  if (normalized !== relative || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`${label} escapes its root: ${relative}`);
  }
}

// Refuses a source that is missing, is not a regular file, or reaches outside
// the source root through a symlink at any level.
function physicalSourceFile(sourceRoot, relative, label) {
  assertSafeRelative(relative, label);
  let current = sourceRoot;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (stat && stat.isSymbolicLink()) throw new Error(`symlink is not allowed for ${label}: ${current}`);
  }
  const stat = lstatOrNull(current);
  if (!stat || !stat.isFile()) throw new Error(`${label} is missing: ${current}`);
  if (!isInside(fs.realpathSync(sourceRoot), fs.realpathSync(current))) throw new Error(`${label} resolves outside its root: ${relative}`);
  return { file: current, stat };
}

// Descriptions are fixed literals owned by rule-activation-map; rule prose is not read for them.
function ruleFrontmatter(relative) {
  const entry = RULE_ACTIVATION_MAP[relative];
  if (!entry || entry.maintainerOnly) return null;
  return `---\ntrigger: ${entry.alwaysOn ? 'always_on' : 'model_decision'}\ndescription: ${entry.description}\n---\n`;
}

function hasTriggerFrontmatter(content) {
  const match = String(content).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return Boolean(match) && /^trigger:\s*["']?(?:always_on|model_decision|glob|manual)["']?\s*$/m.test(match[1]);
}

function renderRule(content, relative) {
  const frontmatter = ruleFrontmatter(relative);
  if (!frontmatter) throw new Error(`AGY rule has no entry in the rule activation map: ${relative}`);
  if (relative === EXECUTION_POLICY_RULE) return `${frontmatter}${EXECUTION_POLICY_POINTER}`;
  return hasTriggerFrontmatter(content) ? content : `${frontmatter}${content}`;
}

function selectedNames(inventory, key) {
  const configuration = inventory && inventory.agy_plugin;
  if (!configuration || !Array.isArray(configuration[key])) throw new Error(`inventory.agy_plugin.${key} must be an array`);
  return [...new Set(configuration[key])].sort();
}

function renderAgent(sourceRoot, name) {
  if (path.extname(name) !== '.md') throw new Error(`invalid AGY agent selection: ${name}`);
  const { file } = physicalSourceFile(sourceRoot, `agents/${name}`, 'source agent');
  const adapted = adaptFrontmatter(readFileBounded(file).toString('utf8'), { filePath: file });
  return rewriteAgyNativeAgentBody(sanitizeMarkdownLinks(adapted.text, file, sourceRoot));
}

function renderRuleFile(sourceRoot, relative) {
  assertSafeRelative(relative, 'source rule');
  if (!relative.startsWith('rules/') || path.extname(relative) !== '.md') throw new Error(`invalid AGY rule selection: ${relative}`);
  const { file } = physicalSourceFile(sourceRoot, relative, 'source rule');
  return renderRule(sanitizeMarkdownLinks(readFileBounded(file).toString('utf8'), file, sourceRoot), relative);
}

// Pure: returns Map<relPath, { content, mode }> sorted by path.
function buildAgyForm({ root = ROOT } = {}) {
  const sourceRoot = assertPhysicalDirectory(root, 'canonical root');
  const inventory = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const files = new Map();
  const add = (relative, content, mode = 0o644) => files.set(relative, { content: Buffer.from(content), mode });

  let needsDispatchSupport = false;
  for (const name of selectedNames(inventory, 'agents')) {
    const agent = renderAgent(sourceRoot, name);
    if (DISPATCH_REFERENCE.test(agent)) needsDispatchSupport = true;
    add(`agents/${name}`, agent);
  }
  for (const relative of selectedNames(inventory, 'rules')) add(relative, renderRuleFile(sourceRoot, relative));
  for (const relative of NATIVE_AGENT_TRAP_FILES) {
    if (!lstatOrNull(path.join(sourceRoot, ...relative.split('/')))) continue;
    const { file, stat } = physicalSourceFile(sourceRoot, relative, 'source trap sheet');
    add(relative, rewriteAgyNativeSupportBody(readFileBounded(file).toString('utf8')), stat.mode & 0o777);
  }
  // The dispatch scripts ship only when an agent names one.
  for (const relative of needsDispatchSupport ? NATIVE_AGENT_SUPPORT_FILES : []) {
    const { file, stat } = physicalSourceFile(sourceRoot, relative, 'source support file');
    add(relative, fs.readFileSync(file), stat.mode & 0o7777);
  }
  return new Map([...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
}

module.exports = { buildAgyForm };
