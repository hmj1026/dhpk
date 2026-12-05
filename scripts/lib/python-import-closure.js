'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RESOLVER = path.join(__dirname, 'python-import-closure.py');

function resolveLocalPythonImportClosure({ libraryRoot, entrypoints }) {
  if (!Array.isArray(entrypoints) || entrypoints.length === 0) {
    throw new Error('Python import closure needs at least one entrypoint');
  }
  const result = spawnSync('python3', [
    '-I', '-S', '-B', RESOLVER, path.resolve(libraryRoot), ...entrypoints,
  ], { encoding: 'utf8', timeout: 10000 });
  if (result.error) {
    throw new Error(`could not start isolated Python import resolver: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(detail || `isolated Python import resolver exited with status ${result.status}`);
  }
  let closure;
  try {
    closure = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`isolated Python import resolver returned invalid JSON: ${error.message}`);
  }
  if (!Array.isArray(closure) || closure.some((relative) => typeof relative !== 'string')) {
    throw new Error('isolated Python import resolver returned an invalid closure');
  }
  return closure;
}

module.exports = { resolveLocalPythonImportClosure };
