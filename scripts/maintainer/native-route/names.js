'use strict';

// The names the package ships, the prompt that asks for them, and the parser
// for the answer. Session text is only searched; it is never stored or printed.

const fs = require('node:fs');
const path = require('node:path');

const CANARY = 'dhpk-phantom-reviewer';
const BUILT_IN_ROLES = ['default', 'explorer', 'worker'];
const NAME_LINE = /^[\s>*`-]*NAME[\s:]+[`*]*([A-Za-z0-9][A-Za-z0-9_.:-]*)/gm;
const PROMPT = [
  'Do not run any tool or command and do not read any file. Answer only from what is already in your context.',
  'Print every skill and every subagent (agent type or role) that is available to you, one per line,',
  'exactly as `NAME <full name as listed>`. Repeat the line when one name is listed more than once.',
  `Print nothing else. The name ${CANARY} may or may not be in your lists: print it only if it is.`,
].join(' ');

function frontmatter(file) {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? '';
}

function packageSkills(plugin) {
  const root = path.join(plugin, 'skills');
  return fs.readdirSync(root)
    .filter((name) => fs.existsSync(path.join(root, name, 'SKILL.md')))
    .map((name) => ({ name, explicit: /^disable-model-invocation:\s*true\s*$/m.test(frontmatter(path.join(root, name, 'SKILL.md'))) }));
}

function markdownNames(dir) {
  return fs.readdirSync(dir).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3));
}

// Built-in Codex roles are listed without dhpk, so they prove nothing.
function codexRoles(plugin) {
  const file = path.join(plugin, 'skills', 'dhpk-setup', 'data', 'codex-agents.json');
  return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).files)
    .map((name) => /^agents\/(.+)\.toml$/.exec(name)?.[1])
    .filter((name) => name && !BUILT_IN_ROLES.includes(name));
}

function packageVersion(plugin) {
  return JSON.parse(fs.readFileSync(path.join(plugin, 'provenance.json'), 'utf8')).sourceVersion;
}

// The models that the catalog routes to a Target Agent. Grok Build, not that
// client, runs the routes of the Host cursor.
function catalogModels(root, targetAgent) {
  const file = path.join(root, 'manifests', 'provider-model-catalog.json');
  const routes = JSON.parse(fs.readFileSync(file, 'utf8')).routes
    .filter((route) => route.target_agent === targetAgent && route.host !== 'cursor');
  return [...new Set(routes.map((route) => route.model_id))];
}

function listedNames(output) {
  return [...output.matchAll(NAME_LINE)].map((match) => match[1].replace(/[.:]+$/, ''));
}

function bare(name) {
  return name.replace(/^dhpk:/, '');
}

module.exports = { CANARY, PROMPT, bare, catalogModels, codexRoles, listedNames, markdownNames, packageSkills, packageVersion };
