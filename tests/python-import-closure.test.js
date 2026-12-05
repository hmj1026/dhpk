'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { resolveLocalPythonImportClosure } = require('../scripts/lib/python-import-closure');

function writeFixtureFile(root, relative, contents) {
  const destination = path.join(root, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, contents);
}

test('relative imports include sibling modules and ignore names defined by package __init__.py', () => {
  const libraryRoot = path.join(makeTempDir('dhpk-python-import-attributes-'), '_lib');
  try {
    writeFixtureFile(libraryRoot, 'package/__init__.py', 'PACKAGE_VALUE = 1\n');
    writeFixtureFile(libraryRoot, 'package/entry.py', 'from . import PACKAGE_VALUE, sibling\n');
    writeFixtureFile(libraryRoot, 'package/sibling.py', 'SIBLING_VALUE = 2\n');

    assert.deepStrictEqual(
      resolveLocalPythonImportClosure({ libraryRoot, entrypoints: ['package/entry.py'] }),
      ['package/__init__.py', 'package/sibling.py'],
    );
  } finally {
    fs.rmSync(path.dirname(libraryRoot), { recursive: true, force: true });
  }
});

test('a local package initializer takes precedence over a same-named module file', () => {
  const libraryRoot = path.join(makeTempDir('dhpk-python-import-package-priority-'), '_lib');
  try {
    writeFixtureFile(libraryRoot, 'entry.py', 'import issue_1748_package\n');
    writeFixtureFile(libraryRoot, 'issue_1748_package/__init__.py', 'from . import child\n');
    writeFixtureFile(libraryRoot, 'issue_1748_package/child.py', 'CHILD_VALUE = True\n');
    writeFixtureFile(libraryRoot, 'issue_1748_package.py', 'import issue_1748_shadowed_module\n');

    assert.deepStrictEqual(
      resolveLocalPythonImportClosure({ libraryRoot, entrypoints: ['entry.py'] }),
      ['issue_1748_package/__init__.py', 'issue_1748_package/child.py'],
    );
  } finally {
    fs.rmSync(path.dirname(libraryRoot), { recursive: true, force: true });
  }
});

test('relative namespace-package imports still resolve sibling modules', () => {
  const libraryRoot = path.join(makeTempDir('dhpk-python-import-namespace-'), '_lib');
  try {
    writeFixtureFile(libraryRoot, 'namespace/entry.py', 'from . import sibling\n');
    writeFixtureFile(libraryRoot, 'namespace/sibling.py', 'SIBLING_VALUE = True\n');

    assert.deepStrictEqual(
      resolveLocalPythonImportClosure({ libraryRoot, entrypoints: ['namespace/entry.py'] }),
      ['namespace/sibling.py'],
    );
  } finally {
    fs.rmSync(path.dirname(libraryRoot), { recursive: true, force: true });
  }
});

run('python-import-closure');
