'use strict';

// The registry of the native Hosts (#2541): a row is complete, every consumer
// holds the same Hosts, and no second list of them stands under scripts/release/
// or scripts/maintainer/ (#2542: `codex` and `agy` alone also form unrelated
// dispatch lists elsewhere).

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { HOST_IDS, NATIVE_HOSTS, PACKAGE, commandArgs, loadNativeHosts } = require('../scripts/lib/native-hosts');
const { readEvidence, validateEvidence } = require('../scripts/maintainer/native-route/evidence');
const { ADAPTERS, INSTALL_ROUTES } = require('../scripts/maintainer/native-route/hosts');
const { failures } = require('../scripts/release/native-route-gate');

const ROOT = path.join(__dirname, '..');
const LIST_DIRECTORIES = ['scripts/release', 'scripts/maintainer'];

const ROW = Object.freeze({
  id: 'demo',
  name: 'Demo',
  client: 'demo',
  version: /^(\d+)$/,
  install: ['demo install'],
  update: ['demo update'],
  remove: ['demo remove'],
});

function namesOfEvidenceProblems() {
  return validateEvidence({ schema: 'dhpk.native-route-evidence.v1', hosts: {} })
    .map((line) => line.split(':')[0]);
}

// The Hosts that the gate asks a record of.
function gateHosts() {
  const dir = makeTempDir('dhpk-native-hosts-');
  try {
    const file = path.join(dir, 'evidence.json');
    fs.writeFileSync(file, '{"hosts":{}}');
    return failures(file, new Date()).map((line) => line.split(':')[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function consumers() {
  return {
    gate: gateHosts(),
    'evidence schema': namesOfEvidenceProblems(),
    'evidence file': Object.keys(readEvidence(ROOT).hosts),
    adapters: Object.keys(ADAPTERS),
    'install routes': Object.keys(INSTALL_ROUTES),
  };
}

function keyProblems(ids, byConsumer) {
  const expected = [...ids].sort().join(', ');
  return Object.entries(byConsumer)
    .filter(([, keys]) => [...keys].sort().join(', ') !== expected)
    .map(([consumer, keys]) => `${consumer}: holds ${[...keys].sort().join(', ')}, the registry holds ${expected}`);
}

// A run of names joined as a list is: `'a', 'b'`, `<a|b>`, `a, b or c`, and in a
// shell script `a b c`.
function listPattern(shell) {
  const separator = `(?:["'\`]?(?:\\s*(?:,|\\||\\bor\\b|\\band\\b))+\\s*["'\`]?${shell ? '|[ \\t]+' : ''})`;
  const id = `(?<![\\w-])(?:${HOST_IDS.join('|')})(?![\\w-])`;
  return new RegExp(`${id}(?:${separator}${id})+`, 'g');
}

// A list that holds `claude` as well is one of all Hosts, not of the native ones.
const AFTER_CLAUDE = /claude(?:-code)?["'`]?\s*[,|]\s*["'`]?$/;

function hostLists(text, { shell = false } = {}) {
  const expected = [...HOST_IDS].sort().join();
  return [...text.matchAll(listPattern(shell))]
    .filter((match) => [...new Set(match[0].match(/[a-z]+/g).filter((word) => HOST_IDS.includes(word)))].sort().join() === expected)
    .filter((match) => !AFTER_CLAUDE.test(text.slice(0, match.index)))
    .map((match) => ({ line: text.slice(0, match.index).split('\n').length, list: match[0] }));
}

function secondLists() {
  return LIST_DIRECTORIES.flatMap((directory) => fs.readdirSync(path.join(ROOT, directory), { recursive: true })
    .filter((name) => /\.(?:js|sh)$/.test(name))
    .flatMap((name) => hostLists(fs.readFileSync(path.join(ROOT, directory, name), 'utf8'), { shell: name.endsWith('.sh') })
      .map((found) => `${directory}/${name}:${found.line}: ${found.list}`)));
}

const REGISTRY = 'scripts/lib/native-hosts.js';
// A message that writes one of these by hand goes stale when the registry changes.
const CODEX_COMMAND = /codex plugin (?:add|remove) dhpk@dhpk/;

function handWrittenCommands(files) {
  return files.filter(([file]) => file !== REGISTRY).flatMap(([file, text]) => text.split('\n')
    .flatMap((line, index) => (CODEX_COMMAND.test(line) ? [`${file}:${index + 1}`] : [])));
}

function scriptFiles() {
  return fs.readdirSync(path.join(ROOT, 'scripts'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => [path.relative(ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')]);
}

test('a hand-written Codex plugin command is found outside the registry', () => {
  const files = [
    [REGISTRY, "'codex plugin add dhpk@dhpk'"],
    ['scripts/a.js', "x\nrun `codex plugin add dhpk@dhpk` again"],
    ['scripts/b.sh', 'codex plugin remove dhpk@dhpk'],
    ['scripts/c.js', 'codex plugin marketplace remove dhpk'],
  ];
  assert.deepStrictEqual(handWrittenCommands(files), ['scripts/a.js:2', 'scripts/b.sh:1']);
});

test('no file under scripts/ writes a Codex plugin command of the registry by hand', () => {
  assert.deepStrictEqual(handWrittenCommands(scriptFiles()), []);
});

test('the registry holds the native Hosts in their order', () => {
  assert.deepStrictEqual(HOST_IDS, ['codex', 'agy', 'grok']);
  assert.deepStrictEqual(Object.keys(NATIVE_HOSTS), HOST_IDS);
});

test('the Grok Build row holds the commands of the supported route', () => {
  const { client, install, update, remove, version } = NATIVE_HOSTS.grok;
  assert.strictEqual(client, 'grok');
  assert.deepStrictEqual(install, ['grok plugin marketplace add hmj1026/dhpk', 'grok plugin install dhpk --trust']);
  assert.deepStrictEqual(update, ['grok plugin update dhpk']);
  // The marketplace removal of Grok Build also deletes the marketplace of Claude Code.
  assert.deepStrictEqual(remove, ['grok plugin uninstall dhpk']);
  assert.strictEqual(version.exec('grok 2.0.25 (d45bc0d81417) [unified]\n')?.[1], '2.0.25');
  assert.strictEqual(version.exec('grok-cli 1.0.0\n'), null);
});

test('the registry is frozen data', () => {
  assert.ok(Object.isFrozen(NATIVE_HOSTS));
  for (const row of Object.values(NATIVE_HOSTS)) {
    assert.ok(Object.isFrozen(row) && Object.isFrozen(row.install) && Object.isFrozen(row.update) && Object.isFrozen(row.remove), row.id);
  }
});

test('an incomplete row is refused by Host and field', () => {
  assert.deepStrictEqual(Object.keys(loadNativeHosts([ROW])), ['demo']);
  for (const field of ['name', 'client', 'version', 'install', 'update', 'remove']) {
    const { [field]: dropped, ...rest } = ROW;
    assert.throws(() => loadNativeHosts([rest]), new RegExp(`demo.*${field}`), field);
  }
  for (const field of ['install', 'update', 'remove']) {
    for (const value of [[], [''], 'demo install']) {
      assert.throws(() => loadNativeHosts([{ ...ROW, [field]: value }]), new RegExp(`demo.*${field}`), field);
    }
  }
  assert.throws(() => loadNativeHosts([{ ...ROW, client: '' }]), /demo.*client/);
  assert.throws(() => loadNativeHosts([{ ...ROW, id: undefined }]), /id/);
  assert.throws(() => loadNativeHosts([ROW, ROW]), /demo.*twice/);
});

test('a command gives the arguments of its client, with each placeholder as one argument', () => {
  assert.deepStrictEqual(commandArgs(`demo add ${PACKAGE}`, { [PACKAGE]: '/a b' }), ['add', '/a b']);
});

test('the gate, the evidence, the adapters and the registry hold the same Hosts', () => {
  assert.deepStrictEqual(keyProblems(HOST_IDS, consumers()), []);
});

test('a key that one consumer lacks is reported', () => {
  const byConsumer = consumers();
  byConsumer.adapters = byConsumer.adapters.filter((id) => id !== 'agy');
  assert.deepStrictEqual(keyProblems(HOST_IDS, byConsumer), ['adapters: holds codex, grok, the registry holds agy, codex, grok']);
});

test('a second list of the native Hosts is found', () => {
  for (const text of [
    "const HOSTS = ['codex', 'agy', 'grok'];",
    'const HOSTS = [\n  "grok",\n  "agy",\n  "codex",\n];',
    'usage: probe --host <codex|agy|grok>',
    '--host must be codex, agy or grok',
    'records of codex, agy, and grok.',
  ]) assert.strictEqual(hostLists(text).length, 1, text);
  assert.strictEqual(hostLists('for host in codex agy grok; do', { shell: true }).length, 1);
  for (const text of [
    "['claude-code', 'codex', 'agy', 'grok']",
    'usage: x [--agent claude|codex|agy|grok]',
    "['codex', 'cursor']",
    "{ 'codex-native': 'codex', 'agy-plugin': 'agy' }",
  ]) assert.deepStrictEqual(hostLists(text), [], text);
});

test('no second list of the native Hosts stands under scripts/release/ or scripts/maintainer/', () => {
  assert.deepStrictEqual(secondLists(), []);
});

run('native-hosts');
