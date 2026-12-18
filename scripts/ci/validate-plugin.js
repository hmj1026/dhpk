#!/usr/bin/env node
'use strict';

// Validate .claude-plugin/plugin.json references resolve on disk.
//   FAIL: an agents[] file that does not exist; a skills[] directory that does
//         not exist; a commands[] path that does not exist; version not semver.
// These are the paths Claude Code loads at install time — a stale entry ships a
// broken plugin.

const fs = require('fs');
const path = require('path');
const { createReporter } = require('./_lib/report');
const { extract } = require('./_lib/frontmatter');
const { listAgentFiles, relativePosix } = require('../lib/asset-inventory');

const ROOT = path.join(__dirname, '..', '..');
const PLUGIN_JSON = path.join(ROOT, '.claude-plugin', 'plugin.json');
// dhpk-stacks registers the module agents and commands the core manifest does not.
const STACKS_PLUGIN_JSON = path.join(ROOT, 'distribution', 'stacks-plugin', 'plugin.json');

const r = createReporter('plugin');

function splitTableCells(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  const body = trimmed.endsWith('|') ? trimmed.slice(1, -1) : trimmed.slice(1);
  return body.split('|').map((cell) => cell.trim());
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

// The whole first cell must be the link. Names and targets stay literal strings.
function parseAgentLink(cell) {
  if (!cell.startsWith('[') || !cell.endsWith(')')) return null;
  const splitAt = cell.indexOf('](');
  if (splitAt <= 0) return null;
  const name = cell.slice(1, splitAt);
  const target = cell.slice(splitAt + 2, -1);
  if (!name || !target || target.includes(')')) return null;
  return { name, target };
}

function firstModelToken(cell) {
  const stripped = cell.split('`').join('').trim();
  if (!stripped) return '';
  const space = stripped.search(/\s/);
  return space === -1 ? stripped : stripped.slice(0, space);
}

function repoRelative(root, resolved) {
  const rel = path.relative(path.resolve(root), resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function validateAgentIndexRows(indexText, onDiskAgents) {
  const rows = [];
  let pendingHeader = null;
  let modelColumn = false;

  for (const line of indexText.split(/\r?\n/)) {
    const cells = splitTableCells(line);
    if (!cells) {
      pendingHeader = null;
      modelColumn = false;
      continue;
    }
    if (isSeparatorRow(cells)) {
      if (pendingHeader !== null) {
        modelColumn = pendingHeader.startsWith('Model');
        pendingHeader = null;
      }
      continue;
    }
    const link = parseAgentLink(cells[0] || '');
    if (!link) {
      pendingHeader = cells[1] || '';
      modelColumn = false;
      continue;
    }
    rows.push({
      name: link.name,
      target: link.target,
      modelCell: cells[1] || '',
      modelColumn,
    });
  }

  if (rows.length === 0 && onDiskAgents.length > 0) {
    r.err('no agent rows found in agents/INDEX.md');
  }

  const linked = new Set();
  const agentsDir = path.join(ROOT, 'agents');
  for (const row of rows) {
    const label = 'agents/INDEX.md — row [' + row.name + ']';
    if (!row.target.endsWith('.md')) {
      r.err(label + ' links to ' + row.target + ', which is not a .md path');
      continue;
    }
    const resolved = path.resolve(agentsDir, row.target);
    const repoRel = repoRelative(ROOT, resolved);
    if (repoRel === null) {
      r.err(label + ' links to ' + row.target + ', which leaves the repository');
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        r.err(label + ' links to ' + row.target + ', which does not exist');
      } else {
        r.err(label + ' links to ' + repoRel + ', which cannot be read');
      }
      continue;
    }
    if (!stat.isFile()) {
      r.err(label + ' links to ' + row.target + ', which does not exist');
      continue;
    }
    linked.add(repoRel);
    let content;
    try {
      content = fs.readFileSync(resolved, 'utf8');
    } catch {
      r.err(label + ' links to ' + repoRel + ', which cannot be read');
      continue;
    }
    if (!row.modelColumn) continue;
    const fm = extract(content);
    if (!Object.hasOwn(fm.values, 'model')) continue;
    const token = firstModelToken(row.modelCell);
    if (token !== fm.values.model) {
      r.err(label + ' declares model ' + row.modelCell.trim() + ' but ' + repoRel + ' declares ' + fm.values.model);
    }
  }

  for (const fp of onDiskAgents) {
    const rp = relativePosix(ROOT, fp);
    if (!linked.has(rp)) r.err(rp + ' has no row in agents/INDEX.md');
  }
}

if (!fs.existsSync(PLUGIN_JSON)) {
  r.err('.claude-plugin/plugin.json not found');
  r.done('plugin manifest');
}

let plugin;
try {
  plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
} catch (e) {
  r.err(`plugin.json — invalid JSON: ${e.message}`);
  r.done('plugin manifest'); // exits 1 because an error was recorded
}

const resolve = (p) => path.join(ROOT, p.replace(/^\.\//, ''));

// A checkout without the dhpk-stacks source (a minimal fixture) has no second
// manifest to validate; the repository's own marketplace entry pins its presence.
let stacksPlugin = {};
if (fs.existsSync(STACKS_PLUGIN_JSON)) {
  try {
    stacksPlugin = JSON.parse(fs.readFileSync(STACKS_PLUGIN_JSON, 'utf8'));
  } catch (e) {
    r.err(`distribution/stacks-plugin/plugin.json — invalid JSON: ${e.message}`);
  }
  if (stacksPlugin.name !== 'dhpk-stacks') r.err("distribution/stacks-plugin/plugin.json — name must be 'dhpk-stacks'");
  if (!(stacksPlugin.dependencies || []).some((dep) => (typeof dep === 'string' ? dep : dep && dep.name) === plugin.name)) {
    r.err(`distribution/stacks-plugin/plugin.json — dependencies must require the core plugin '${plugin.name}'`);
  }
  for (const key of Object.keys(stacksPlugin.userConfig || {})) {
    if (Object.prototype.hasOwnProperty.call(plugin.userConfig || {}, key)) {
      r.err(`userConfig '${key}' is declared by both dhpk and dhpk-stacks`);
    }
  }
  for (const entry of [...(stacksPlugin.agents || []), ...(stacksPlugin.commands || [])]) {
    if (!fs.existsSync(resolve(entry))) r.err(`distribution/stacks-plugin/plugin.json — missing path: ${entry}`);
  }
}

if (!/^\d+\.\d+\.\d+/.test(plugin.version || '')) {
  r.warn(`plugin.json — version '${plugin.version}' is not semver`);
}

for (const a of plugin.agents || []) {
  if (!fs.existsSync(resolve(a))) r.err(`plugin.json agents[] — missing file: ${a}`);
}
for (const s of plugin.skills || []) {
  if (!fs.existsSync(resolve(s))) r.err(`plugin.json skills[] — missing directory: ${s}`);
}
for (const c of plugin.commands || []) {
  if (!fs.existsSync(resolve(c))) r.err(`plugin.json commands[] — missing path: ${c}`);
}

// Reverse check (fail-loud): every on-disk agent file must be registered in
// agents[]. Catches a new agents/*.md or modules/*/agents/*.md file that was
// created but never added to the manifest — installed consumers would never
// discover it. INDEX.md is excluded at both levels as a roster doc, not a
// registrable agent: the root-level exclusion matches scripts/ci/catalog.js;
// the module-level one is a deliberate superset (catalog.js's module walk has
// no module INDEX.md to exclude today — this stays correct if one is added).
const onDiskAgents = listAgentFiles(ROOT);
const registeredAgents = new Set(
  [...(plugin.agents || []), ...(stacksPlugin.agents || [])].map((a) => a.replace(/^\.\//, '').split(path.sep).join('/'))
);
const agentIndex = path.join(ROOT, 'agents', 'INDEX.md');
if (fs.existsSync(agentIndex)) {
  const indexText = fs.readFileSync(agentIndex, 'utf8');
  const rosterMetadata = indexText.match(/^<!-- dhpk-agent-roster-counts: (\{[^\r\n]*\}) -->$/m);
  const rootAgentCount = [...registeredAgents].filter((entry) => entry.startsWith('agents/')).length;
  const moduleAgentCount = [...registeredAgents].filter((entry) => entry.startsWith('modules/') && entry.includes('/agents/')).length;
  let rosterCounts = null;
  if (rosterMetadata) {
    try { rosterCounts = JSON.parse(rosterMetadata[1]); } catch (_) { /* reported below */ }
  }
  if (!rosterCounts || typeof rosterCounts !== 'object' || Array.isArray(rosterCounts)
    || rosterCounts.schema !== 'dhpk.agent-roster-counts.v1'
    || !['total', 'root', 'module'].every((key) => Number.isSafeInteger(rosterCounts[key]) && rosterCounts[key] >= 0)) {
    r.err('agents/INDEX.md — missing or invalid machine-readable roster count metadata');
  } else {
    if (rosterCounts.total !== registeredAgents.size || rosterCounts.root !== rootAgentCount
      || rosterCounts.module !== moduleAgentCount) {
      r.err(`agents/INDEX.md — roster count drift: metadata declares ${rosterCounts.total} total `
        + `(${rosterCounts.root} root-level, ${rosterCounts.module} module), but plugin.json agents[] `
        + `contains ${registeredAgents.size} (${rootAgentCount} root-level, ${moduleAgentCount} module)`);
    }
  }
  validateAgentIndexRows(indexText, onDiskAgents);
}
for (const fp of onDiskAgents) {
  const rp = relativePosix(ROOT, fp);
  if (!registeredAgents.has(rp)) {
    r.err(`plugin.json agents[] — unregistered agent file on disk: ${rp} (add it to agents[] or the plugin ships it undiscoverable)`);
  }
}

const counts = {
  agents: (plugin.agents || []).length,
  skills: (plugin.skills || []).length,
  commands: (plugin.commands || []).length,
};
r.done(`agents=${counts.agents} skills=${counts.skills} commands=${counts.commands}`);
