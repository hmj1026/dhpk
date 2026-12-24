'use strict';

// The registry of the native Hosts (#2541): a row is complete, every consumer
// holds the same Hosts, and no second list of them stands under scripts/.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { HOST_IDS, NATIVE_HOSTS, PACKAGE, commandArgs, loadNativeHosts } = require('../scripts/lib/native-hosts');
const { readEvidence, validateEvidence } = require('../scripts/maintainer/native-route/evidence');
const { ADAPTERS, INSTALL_ROUTES } = require('../scripts/maintainer/native-route/hosts');
const { failures } = require('../scripts/release/native-route-gate');

const ROOT = path.join(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const REGISTRY = path.join('lib', 'native-hosts.js');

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
  return fs.readdirSync(SCRIPTS, { recursive: true })
    .filter((name) => /\.(?:js|sh)$/.test(name) && name !== REGISTRY)
    .flatMap((name) => hostLists(fs.readFileSync(path.join(SCRIPTS, name), 'utf8'), { shell: name.endsWith('.sh') })
      .map((found) => `scripts/${name}:${found.line}: ${found.list}`));
}

test('the registry holds the three native Hosts in their order', () => {
  assert.deepStrictEqual(HOST_IDS, ['codex', 'cursor', 'agy']);
  assert.deepStrictEqual(Object.keys(NATIVE_HOSTS), HOST_IDS);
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
  assert.deepStrictEqual(keyProblems(HOST_IDS, byConsumer), ['adapters: holds codex, cursor, the registry holds agy, codex, cursor']);
});

test('a second list of the native Hosts is found', () => {
  for (const text of [
    "const HOSTS = ['codex', 'cursor', 'agy'];",
    'const HOSTS = [\n  "agy",\n  "codex",\n  "cursor",\n];',
    'usage: probe --host <codex|cursor|agy>',
    '--host must be codex, cursor or agy',
    'records of codex, cursor, and agy.',
  ]) assert.strictEqual(hostLists(text).length, 1, text);
  assert.strictEqual(hostLists('for host in codex cursor agy; do', { shell: true }).length, 1);
  for (const text of [
    "['claude-code', 'codex-cli', 'agy', 'cursor']",
    'usage: x [--agent claude|codex|cursor|agy]',
    "['codex', 'agy']",
    "{ 'codex-native': 'codex', cursor: 'cursor', 'agy-plugin': 'agy' }",
  ]) assert.deepStrictEqual(hostLists(text), [], text);
});

test('no second list of the native Hosts stands under scripts/', () => {
  assert.deepStrictEqual(secondLists(), []);
});

run('native-hosts');
