'use strict';

// The Portable Core provenance validation lists every file on purpose and does
// not skip bytecode (it is the release gate). A package directory that hooks
// run from accumulates _lib/__pycache__ (ADR 0047), so tests validate a
// bytecode-free export of dist/plugin instead of the live directory.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { exportPortableCore } = require('../scripts/lib/portable-core-export');
const { validatePortableCoreProvenance } = require('../scripts/build/check-package');

const TEMPS = [];
process.on('exit', () => TEMPS.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const BYTECODE_DIR = ['com.anthropic.claude-code', 'scripts', 'hooks', '_lib', '__pycache__'];

// A private copy of the export that a case may dirty without touching the shared export.
function dirtyCopy() {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-portable-core-dirty-'));
  TEMPS.push(tmp);
  const copy = path.join(tmp, 'plugin');
  fs.cpSync(exportPortableCore(), copy, { recursive: true });
  return copy;
}

function validate(directory) {
  const { sourceVersion } = JSON.parse(fs.readFileSync(path.join(directory, 'provenance.json'), 'utf8'));
  return validatePortableCoreProvenance(directory, sourceVersion);
}

function plantBytecode(copy) {
  const dir = path.join(copy, ...BYTECODE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'gate.cpython-312.pyc'), 'bytecode');
}

test('the validator stays strict: a package holding a .pyc fails as an unlisted file', () => {
  const copy = dirtyCopy();
  plantBytecode(copy);
  const result = validate(copy);
  assert.strictEqual(result.ok, false);
  assert.ok(
    result.errors.some((error) => /contains an unlisted file/.test(error) && /__pycache__/.test(error)),
    result.errors.join('\n'),
  );
});

test('the export of a package holding hook bytecode passes validation', () => {
  const copy = dirtyCopy();
  plantBytecode(copy);
  const exported = exportPortableCore({ source: copy });
  assert.ok(!fs.existsSync(path.join(exported, ...BYTECODE_DIR)), 'the export must omit __pycache__');
  const result = validate(exported);
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
});

test('the export hides nothing else: a stray non-bytecode file still fails as unlisted', () => {
  const copy = dirtyCopy();
  fs.writeFileSync(path.join(copy, 'stray.txt'), 'stray');
  const result = validate(exportPortableCore({ source: copy }));
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some((error) => /contains an unlisted file.*stray\.txt/.test(error)), result.errors.join('\n'));
});

run('portable-core-export');
