'use strict';

// What the payload wants, how it differs from the Codex directory, and how to apply it.

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');

const { Refusal, inspect, isSafeName, saveReceipt, sha256, writeAtomic } = store;
const PAYLOAD_PATH = path.join(__dirname, '..', '..', 'data', 'codex-agents.json');
const PAYLOAD_SCHEMA = 'dhpk.codex-agents-payload.v1';
// `~/.codex/dhpk/` and `<project>/.codex/dhpk/` are not project-relative references.
const RELATIVE_REFERENCE = /(?<![\w~/.-])\.codex\/dhpk\//g;

function invalidPayload(detail) {
  return new Refusal('PAYLOAD_INVALID', `The payload is not usable: ${detail}.`, 'Reinstall the dhpk plugin, then run the command again.');
}

function readPayloadText() {
  try {
    return fs.readFileSync(PAYLOAD_PATH, 'utf8');
  } catch (error) {
    throw new Refusal('BLOCKED_RESOURCE_MISSING', `The payload file cannot be read: ${PAYLOAD_PATH} (${error.code}).`,
      'Reinstall the dhpk plugin, then run the command again.');
  }
}

function loadPayload() {
  const text = readPayloadText();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw invalidPayload(error.message);
  }
  if (!payload || payload.schema !== PAYLOAD_SCHEMA || typeof payload.version !== 'string'
    || !payload.files || typeof payload.files !== 'object') throw invalidPayload('it has another schema');
  for (const [name, content] of Object.entries(payload.files)) {
    if (!isSafeName(name) || typeof content !== 'string') throw invalidPayload(`unsafe entry ${JSON.stringify(name)}`);
  }
  return payload;
}

// The agent bodies are TOML basic strings, where a quote, a backslash or a
// control character would need escaping.
function referenceRoot(codexDir) {
  const root = path.sep === '\\' ? codexDir.replaceAll('\\', '/') : codexDir;
  if (/["\\\u0000-\u001f\u007f]/.test(root)) {
    throw new Refusal('CODEX_HOME_UNSUPPORTED',
      `The Codex directory path holds a quote, a backslash or a control character: ${JSON.stringify(codexDir)}.`,
      'Set CODEX_HOME to a path without these characters, then run the command again.');
  }
  return `${root}/dhpk/`;
}

// Returns Map<name, content> as it is written for this scope.
function desiredFiles(payload, { scope, codexDir }) {
  const root = scope === 'user' ? referenceRoot(codexDir) : null;
  return new Map(Object.entries(payload.files).map(([name, content]) => [
    name,
    root === null ? content : content.replace(RELATIVE_REFERENCE, () => root),
  ]));
}

function without(object, name) {
  const copy = { ...object };
  delete copy[name];
  return copy;
}

function keep(plan, file, why) {
  if (!plan.kept.some((item) => item.path === file)) plan.kept.push({ path: file, why });
}

// Only a listed file whose hash is unchanged is owned, so only it may change.
function classify(plan, name, { state, want, listed, owned }) {
  if (want === undefined) {
    if (state.kind === 'absent') plan.gone.push(name);
    else if (owned) plan.remove.push(name);
    else keep(plan, name, 'edited');
  } else if (state.kind === 'absent') {
    plan.create.push(name);
  } else if (state.kind === 'blocked') {
    keep(plan, state.at, 'not a regular file or directory');
  } else if (!listed) {
    keep(plan, name, 'unowned');
  } else if (state.digest === want) {
    plan.unchanged.push(name);
  } else if (owned) {
    plan.update.push(name);
  } else {
    keep(plan, name, 'edited');
  }
}

// Read-only. Refuses a link before any caller can write.
function buildPlan(codexDir, desired, receipt) {
  const plan = { create: [], update: [], remove: [], unchanged: [], gone: [], kept: [] };
  const files = receipt ? receipt.files : {};
  const pending = receipt ? receipt.pending : {};
  const names = new Set([...desired.keys(), ...Object.keys(files), ...Object.keys(pending)]);
  for (const name of [...names].sort()) {
    const state = inspect(codexDir, name);
    const listed = Object.hasOwn(files, name) || Object.hasOwn(pending, name);
    const owned = state.kind === 'file' && (state.digest === files[name] || state.digest === pending[name]);
    const want = desired.has(name) ? sha256(desired.get(name)) : undefined;
    classify(plan, name, { state, want, listed, owned });
  }
  return plan;
}

function removeFiles(codexDir, record, names) {
  for (const name of names) {
    fs.rmSync(path.join(codexDir, name), { force: true });
    record.files = without(record.files, name);
    record.pending = without(record.pending, name);
  }
}

// The receipt names a file before it is written and confirms it afterwards, so a
// run that stops at any point leaves every written file owned.
function writeFiles(codexDir, record, desired, names) {
  for (const name of names) {
    const digest = sha256(desired.get(name));
    // An earlier stopped run may have written this file and left it only in `pending`.
    const earlier = record.pending[name];
    if (earlier && inspect(codexDir, name).digest === earlier) record.files = { ...record.files, [name]: earlier };
    record.pending = {...record.pending, [name]: digest };
    saveReceipt(codexDir, record);
    writeAtomic(path.join(codexDir, name), desired.get(name));
    record.files = { ...record.files, [name]: digest };
    record.pending = without(record.pending, name);
  }
}

function applyInstall({ codexDir, scope, version, desired, receipt, plan }) {
  const record = {
    version: receipt ? receipt.version : version,
    scope,
    files: { ...(receipt && receipt.files) },
    pending: { ...(receipt && receipt.pending) },
  };
  for (const name of plan.unchanged) {
    record.files[name] = sha256(desired.get(name));
    delete record.pending[name];
  }
  removeFiles(codexDir, record, plan.gone);
  saveReceipt(codexDir, record);
  writeFiles(codexDir, record, desired, [...plan.create, ...plan.update]);
  removeFiles(codexDir, record, plan.remove);
  store.pruneEmptyDirectories(codexDir, plan.remove);
  saveReceipt(codexDir, { ...record, version });
}

function applyUninstall({ codexDir, receipt, plan }) {
  const record = { ...receipt, files: { ...receipt.files }, pending: { ...receipt.pending } };
  const dropped = [...plan.remove, ...plan.gone];
  removeFiles(codexDir, record, dropped);
  store.pruneEmptyDirectories(codexDir, dropped);
  if (Object.keys(record.files).length || Object.keys(record.pending).length) saveReceipt(codexDir, record);
  else store.deleteReceipt(codexDir);
}

function installedState(receipt, version, plan) {
  if (receipt.version !== version) return 'OUTDATED';
  if (plan.create.length || Object.keys(receipt.pending).length) return 'INCOMPLETE';
  if (plan.kept.length) return 'EDITED';
  return plan.update.length || plan.remove.length ? 'OUTDATED' : 'CURRENT';
}

module.exports = { applyInstall, applyUninstall, buildPlan, desiredFiles, installedState, loadPayload };
