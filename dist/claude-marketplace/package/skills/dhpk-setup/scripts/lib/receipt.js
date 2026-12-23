'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { lstatIfPresent, refuseLink, writeAtomic } = require('./files');
const { isSafeName } = require('./payload');
const { Refusal } = require('./refusal');

const RECEIPT_NAME = '.dhpk-agents.json';
const RECEIPT_SCHEMA = 'dhpk.codex-agents-receipt.v1';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isHashMap(value) {
  return isObject(value) && Object.entries(value)
    .every(([name, digest]) => isSafeName(name) && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
}

function isReceipt(value) {
  return isObject(value) && value.schema === RECEIPT_SCHEMA && typeof value.version === 'string'
    && ['user', 'project'].includes(value.scope) && isHashMap(value.files)
    && (value.pending === undefined || isHashMap(value.pending));
}

// `pending` holds the hash of a file that was being written when a run stopped.
function readReceipt(codexDir) {
  const file = path.join(codexDir, RECEIPT_NAME);
  const stat = lstatIfPresent(file);
  if (!stat) return null;
  if (stat.isSymbolicLink()) refuseLink(file);
  let receipt = null;
  if (stat.isFile()) {
    try { receipt = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (!isReceipt(receipt)) {
    throw new Refusal('RECEIPT_INVALID', `The receipt is not valid: ${file}.`,
      `Move ${file} away, then run the command again. The files that it listed then count as unowned.`);
  }
  return { ...receipt, pending: receipt.pending || {} };
}

function saveReceipt(codexDir, { version, scope, files, pending }) {
  const document = {
    schema: RECEIPT_SCHEMA,
    version,
    scope,
    files,
    ...(Object.keys(pending).length ? { pending } : {}),
  };
  writeAtomic(path.join(codexDir, RECEIPT_NAME), `${JSON.stringify(document, null, 2)}\n`);
}

function deleteReceipt(codexDir) {
  fs.rmSync(path.join(codexDir, RECEIPT_NAME), { force: true });
}

module.exports = { deleteReceipt, readReceipt, saveReceipt };
