'use strict';

// The one list of the native Hosts (#2541). The release gate, the evidence
// schema, the probe and its adapters, and the native steps of the remediation
// read it; tests compare the installation guides with it.

const REPOSITORY = 'hmj1026/dhpk';
// The package of a checkout; remediation text puts the real path here.
const PACKAGE = '<source>/dist/plugin';
// The Cursor package directory below the home.
const CURSOR_PACKAGE_DIRECTORY = '.cursor/plugins/local/dhpk';

const ROWS = [
  {
    id: 'codex',
    name: 'Codex',
    client: 'codex',
    version: /^codex-cli (\d+\.\d+\.\d+\S*)/m,
    install: [`codex plugin marketplace add ${REPOSITORY}`, 'codex plugin add dhpk@dhpk'],
    update: ['codex plugin remove dhpk@dhpk', 'codex plugin add dhpk@dhpk'],
    remove: ['codex plugin remove dhpk@dhpk', 'codex plugin marketplace remove dhpk'],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    client: 'cursor-agent',
    version: /^(\d{4}\.\d{2}\.\d{2}(?:-[0-9a-f]+)?)\s*$/m,
    packageDirectory: CURSOR_PACKAGE_DIRECTORY,
    install: ['mkdir -p ~/.cursor/plugins/local', `cp -R ${PACKAGE} ~/${CURSOR_PACKAGE_DIRECTORY}`],
    // `cp -R` onto an existing directory nests it, so an update removes it first.
    update: [`rm -rf ~/${CURSOR_PACKAGE_DIRECTORY}`, `cp -R ${PACKAGE} ~/${CURSOR_PACKAGE_DIRECTORY}`],
    remove: [`rm -rf ~/${CURSOR_PACKAGE_DIRECTORY}`],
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

module.exports = { HOST_IDS, NATIVE_HOSTS, PACKAGE, REPOSITORY, commandArgs, loadNativeHosts };
