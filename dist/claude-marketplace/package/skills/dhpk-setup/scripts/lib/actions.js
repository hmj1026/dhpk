'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { inspect, pruneEmptyDirectories, sha256, writeAtomic } = require('./files');
const { deleteReceipt, saveReceipt } = require('./receipt');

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
    record.pending = { ...record.pending, [name]: digest };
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
  pruneEmptyDirectories(codexDir, plan.remove);
  saveReceipt(codexDir, { ...record, version });
}

function applyUninstall({ codexDir, receipt, plan }) {
  const record = { ...receipt, files: { ...receipt.files }, pending: { ...receipt.pending } };
  removeFiles(codexDir, record, [...plan.remove, ...plan.gone]);
  pruneEmptyDirectories(codexDir, [...plan.remove, ...plan.gone]);
  if (Object.keys(record.files).length || Object.keys(record.pending).length) saveReceipt(codexDir, record);
  else deleteReceipt(codexDir);
}

function installedState(receipt, version, plan) {
  if (receipt.version !== version) return 'OUTDATED';
  if (plan.create.length || Object.keys(receipt.pending).length) return 'INCOMPLETE';
  if (plan.kept.length) return 'EDITED';
  return plan.update.length || plan.remove.length ? 'OUTDATED' : 'CURRENT';
}

module.exports = { applyInstall, applyUninstall, buildPlan, installedState };
