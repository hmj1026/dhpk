'use strict';

// The one list of the native Hosts (#2541). The release gate, the evidence
// schema, the probe and its adapters, and the native steps of the remediation
// read it; tests compare the installation guides with it.

const REPOSITORY = 'hmj1026/dhpk';
// The package of a checkout; remediation text puts the real path here.
const PACKAGE = '<source>/dist/plugin';
// The Codex commands that messages outside the registry print too.
const CODEX_PLUGIN_ADD = 'codex plugin add dhpk@dhpk';
const CODEX_PLUGIN_REMOVE = 'codex plugin remove dhpk@dhpk';
// Without it a reinstall takes the old version from the marketplace snapshot.
const CODEX_MARKETPLACE_UPGRADE = 'codex plugin marketplace upgrade dhpk';

// Commands of retired clients. On PATH such a name can be another product
// (ADR-0057); the JavaScript guardrail refuses a script that names one.
const RETIRED_CLIENTS = Object.freeze(['cursor-agent']);

const ROWS = [
  {
    id: 'codex',
    name: 'Codex',
    client: 'codex',
    version: /^codex-cli (\d+\.\d+\.\d+\S*)/m,
    install: [`codex plugin marketplace add ${REPOSITORY}`, CODEX_PLUGIN_ADD],
    update: [CODEX_MARKETPLACE_UPGRADE, CODEX_PLUGIN_REMOVE, CODEX_PLUGIN_ADD],
    remove: [CODEX_PLUGIN_REMOVE, 'codex plugin marketplace remove dhpk'],
  },
  {
    id: 'agy',
    name: 'Antigravity CLI',
    client: 'agy',
    version: /^(?:agy )?v?(\d+\.\d+\.\d+)\s*$/m,
    install: [`agy plugin install ${PACKAGE}`],
    update: ['agy plugin uninstall dhpk', `agy plugin install ${PACKAGE}`],
    remove: ['agy plugin uninstall dhpk'],
  },
  {
    id: 'grok',
    name: 'Grok Build',
    client: 'grok',
    version: /^grok (\d+\.\d+\.\d+)/m,
    install: [`grok plugin marketplace add ${REPOSITORY}`, 'grok plugin install dhpk --trust'],
    update: ['grok plugin update dhpk'],
    // Not `grok plugin marketplace remove dhpk`: it also deletes the marketplace of
    // Claude Code, and its dhpk plugin then fails to load.
    remove: ['grok plugin uninstall dhpk'],
  },
];

const isText = (value) => typeof value === 'string' && value !== '';
const isCommandList = (value) => Array.isArray(value) && value.length > 0 && value.every(isText);
const FIELDS = Object.freeze({
  name: isText,
  client: isText,
  version: (value) => value instanceof RegExp,
  install: isCommandList,
  update: isCommandList,
  remove: isCommandList,
});

function frozenRow(row) {
  if (!isText(row.id)) throw new Error('native Host registry: a row has no id');
  for (const [field, valid] of Object.entries(FIELDS)) {
    if (!valid(row[field])) throw new Error(`native Host ${row.id}: the field "${field}" is missing or invalid`);
  }
  const commands = ['install', 'update', 'remove'].map((field) => [field, Object.freeze([...row[field]])]);
  return Object.freeze({ ...row, ...Object.fromEntries(commands) });
}

/**
 * The rows by id, in their order; an incomplete row or a second id throws.
 * @returns {Readonly<Record<string, any>>}
 */
function loadNativeHosts(rows) {
  /** @type {Record<string, any>} */
  const hosts = {};
  for (const row of rows) {
    const next = frozenRow(row);
    if (Object.hasOwn(hosts, next.id)) throw new Error(`native Host ${next.id}: listed twice`);
    hosts[next.id] = next;
  }
  return Object.freeze(hosts);
}

// The arguments after the client; a placeholder becomes one argument.
function commandArgs(command, replacements) {
  return command.split(' ').slice(1)
    .map((word) => (Object.hasOwn(replacements, word) ? replacements[word] : word));
}

const NATIVE_HOSTS = loadNativeHosts(ROWS);
const HOST_IDS = Object.freeze(Object.keys(NATIVE_HOSTS));

module.exports = {
  CODEX_PLUGIN_ADD, CODEX_PLUGIN_REMOVE, HOST_IDS, NATIVE_HOSTS, PACKAGE, REPOSITORY, RETIRED_CLIENTS, commandArgs, loadNativeHosts,
};
