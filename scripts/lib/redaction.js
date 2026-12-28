'use strict';

const os = require('node:os');
const path = require('node:path');

// One redaction boundary for consumer/release diagnostics. Redact before
// truncating so a secret at the retained tail cannot leak through evidence.

const DEFAULT_ROOT = path.join(__dirname, '..', '..');
const AUTH_HEADER = /\b(authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic)\s+[^\r\n,;]+/gi;
const SENSITIVE_ASSIGNMENT = /(["']?)(authorization|proxy-authorization|token|access[_-]?token|refresh[_-]?token|oauth[_-]?token|id[_-]?token|session[_-]?token|password|secret|api[_-]?key|credential)\1\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/gi;
const URL_CREDENTIALS = /\b((?:https?|postgres(?:ql)?|mysql|mariadb|redis|mongodb(?:\+srv)?):\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const BEARER_AUTH = /\b(bearer|basic)\s+[^\s,;\r\n]+/gi;
const KNOWN_TOKEN = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b|\bsk-[A-Za-z0-9_-]{20,}\b/gi;

function redactSensitiveText(value, { maxLength = 800 } = {}) {
  if (value === undefined || value === null) return null;
  let text = String(value);
  text = text.replace(URL_CREDENTIALS, '$1<redacted>@');
  text = text.replace(AUTH_HEADER, (match, key) => `${key}: <redacted>`);
  text = text.replace(BEARER_AUTH, (match) => `${match.split(/\s+/, 1)[0]} <redacted>`);
  text = text.replace(SENSITIVE_ASSIGNMENT, (match, quote, key) => `${key}: <redacted>`);
  text = text.replace(KNOWN_TOKEN, '<redacted-token>');
  return text.slice(-maxLength);
}

// Redact-then-truncate text of a caught error. A falsy `.message` falls back to
// `fallback` (when given) or to the error value itself, like the call sites it
// replaces: String(error && error.message ? error.message : fallback ?? error).
function redactedErrorText(error, { maxLength = 800, fallback } = {}) {
  const text = error && error.message ? error.message : (fallback !== undefined ? fallback : error);
  return redactSensitiveText(String(text), { maxLength });
}

function redactSandboxPath(value) {
  if (!value) return value;
  const tempRoot = path.resolve(os.tmpdir()).split(path.sep).join('/');
  const normalized = String(value).split(path.sep).join('/');
  return normalized.startsWith(`${tempRoot}/`)
    ? `<sandbox>/${normalized.slice(tempRoot.length + 1)}`
    : normalized;
}

function redactEvidence(value, root = DEFAULT_ROOT) {
  if (!value) return value;
  let redacted = String(value);
  const replacements = [
    [path.resolve(root), '<repo>'],
    [path.resolve(os.tmpdir()), '<sandbox>'],
  ].map(([prefix, label]) => [prefix.split(path.sep).join('/'), label]);
  redacted = redacted.split(path.sep).join('/');
  for (const [prefix, label] of replacements) {
    redacted = redacted.split(prefix).join(label);
  }
  return redactSandboxPath(redactSensitiveText(redacted));
}

module.exports = {
  redactEvidence,
  redactSandboxPath,
  redactSensitiveText,
  redactedErrorText,
};
