'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Refusal } = require('./refusal');

const PAYLOAD_PATH = path.join(__dirname, '..', '..', 'data', 'codex-agents.json');
const PAYLOAD_SCHEMA = 'dhpk.codex-agents-payload.v1';
// `~/.codex/dhpk/` and `<project>/.codex/dhpk/` are not project-relative references.
const RELATIVE_REFERENCE = /(?<![\w~/.-])\.codex\/dhpk\//g;

// Only these two subtrees are ever written or removed, so config.toml stays out of reach.
function isSafeName(name) {
  if (!/^(?:agents\/[^/]+\.toml|dhpk\/.+)$/.test(name) || /[\\\0]/.test(name)) return false;
  return name.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function invalid(detail) {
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
    throw invalid(error.message);
  }
  if (!payload || payload.schema !== PAYLOAD_SCHEMA || typeof payload.version !== 'string'
    || !payload.files || typeof payload.files !== 'object') throw invalid('it has another schema');
  for (const [name, content] of Object.entries(payload.files)) {
    if (!isSafeName(name) || typeof content !== 'string') throw invalid(`unsafe entry ${JSON.stringify(name)}`);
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

module.exports = { desiredFiles, isSafeName, loadPayload };
