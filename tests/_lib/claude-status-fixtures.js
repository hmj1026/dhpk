'use strict';

// Shared fixtures for the Claude surface status CLI tests: a stub `claude`
// binary whose text and JSON listings come from files, plus a runner that
// drives `dhpk-install claude status` against a throwaway HOME.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { assert } = require('./tinytest');
const { makeTempDir } = require('./temp-dir');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const CLAUDE_LISTING_STUB = `#!/bin/sh
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  if [ -n "\${DHPK_TEST_CLAUDE_JSON_FILE:-}" ]; then
    /bin/cat "$DHPK_TEST_CLAUDE_JSON_FILE"
  else
    printf '[]\\n'
  fi
  exit "\${DHPK_TEST_CLAUDE_JSON_EXIT:-0}"
fi
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ -z "$3" ]; then
  if [ -n "\${DHPK_TEST_CLAUDE_TEXT_FILE:-}" ]; then
    /bin/cat "$DHPK_TEST_CLAUDE_TEXT_FILE"
  else
    printf 'Installed plugins:\\n'
  fi
  exit 0
fi
exit 2
`;

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

function writeJson(file, value) {
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function setupClaudeEnv(label) {
  const root = makeTempDir(`dhpk-claude-${label}-`);
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(home, { recursive: true });
  writeFile(path.join(binDir, 'claude'), CLAUDE_LISTING_STUB, 0o755);
  return { root, home, binDir };
}

function makeProject(root, name) {
  const project = path.join(root, name);
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  return project;
}

function textListing(blocks) {
  const lines = ['Installed plugins:', ''];
  for (const block of blocks) {
    lines.push(
      `  ❯ ${block.id}`,
      `    Version: ${block.version}`,
      ...(block.readFrom ? [`    Read from: ${block.readFrom}`] : []),
      `    Scope: ${block.scope}`,
      `    Status: ${block.enabled === false ? '✘ disabled' : '✔ enabled'}`,
      '',
    );
  }
  return lines.join('\n');
}

function runClaudeStatus(args, { home, binDir, textFile, jsonFile, jsonExit, human = false }) {
  const env = { ...process.env, HOME: home, PATH: `${binDir}:/usr/bin:/bin` };
  delete env.CODEX_HOME;
  if (textFile) env.DHPK_TEST_CLAUDE_TEXT_FILE = textFile;
  if (jsonFile) env.DHPK_TEST_CLAUDE_JSON_FILE = jsonFile;
  if (jsonExit) env.DHPK_TEST_CLAUDE_JSON_EXIT = String(jsonExit);
  return spawnSync(process.execPath, [CLI, 'claude', 'status', ...args, ...(human ? [] : ['--json'])], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, env,
  });
}

function claudeSurface(result, label) {
  assert.strictEqual(result.error, undefined, `${label}: ${result.stderr}`);
  try {
    return JSON.parse(result.stdout).surfaces.claude;
  } catch (error) {
    assert.fail(`${label}: expected JSON stdout (${error.message})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return null;
}

module.exports = {
  SOURCE_VERSION, writeFile, writeJson, setupClaudeEnv, makeProject, textListing, runClaudeStatus, claudeSurface,
};
