'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { buildToolsOnlyDir } = require('./_lib/restricted-path');

test('restricted-path rejects shell syntax and removes a partial tools directory after lookup failure', () => {
  const sentinel = path.join(os.tmpdir(), 'restricted-path-injection-' + process.pid);
  let toolsDir;
  const originalMkdtempSync = fs.mkdtempSync;
  fs.mkdtempSync = (...args) => {
    toolsDir = originalMkdtempSync(...args);
    return toolsDir;
  };
  try {
    assert.throws(
      () => buildToolsOnlyDir(['missing; touch ' + sentinel + ' #']),
      /invalid tool name/i,
    );
    assert.ok(!fs.existsSync(sentinel), 'tool name must not execute shell syntax');
    const injectionToolsDir = toolsDir;
    if (injectionToolsDir) {
      assert.ok(!fs.existsSync(injectionToolsDir), 'invalid tool names must not leave a partial directory');
    }
    toolsDir = undefined;
    assert.throws(
      () => buildToolsOnlyDir(['node', 'missing-' + process.pid + '-restricted-path']),
      /could not resolve required tool/i,
    );
    assert.ok(toolsDir, 'the helper should create a private tools directory before resolving names');
    assert.ok(!fs.existsSync(toolsDir), 'failed helper setup must remove its partial directory');
  } finally {
    fs.mkdtempSync = originalMkdtempSync;
    fs.rmSync(sentinel, { force: true });
    if (toolsDir) fs.rmSync(toolsDir, { recursive: true, force: true });
  }
});

run('restricted-path');
