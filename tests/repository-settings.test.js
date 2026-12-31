'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// The dispatch goes through the launcher, so no rule may open codex exec.
const ANY_CODEX_EXEC = /^(\*|codex( exec)?(:\*| ?\*))$/;

function repositoryPaths(command) {
  return command
    .replace(/(:\*| \*)$/, '')
    .split(/\s+/)
    .map((word) => word.replace(/^["']+|["']+$/g, ''))
    .filter((word) => word.includes('/') && !/^[-/~]|:\/\/|\$/.test(word));
}

function ruleProblems(rule) {
  const bash = /^Bash\((.*)\)$/.exec(rule === 'Bash' ? 'Bash(*)' : rule);
  if (!bash) return [];
  const missing = repositoryPaths(bash[1])
    .filter((file) => !fs.existsSync(path.join(ROOT, file)))
    .map((file) => `${rule}: path does not exist: ${file}`);
  return ANY_CODEX_EXEC.test(bash[1]) ? [`${rule}: allows codex exec for any arguments`, ...missing] : missing;
}

function settingsProblems(text) {
  return (JSON.parse(text).permissions?.allow ?? []).flatMap(ruleProblems);
}

const allowing = (...allow) => JSON.stringify({ permissions: { allow } });

test('the tracked settings allow no missing script and no open codex exec', () => {
  const text = fs.readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8');
  assert.deepStrictEqual(settingsProblems(text), []);
});

test('a rule that allows codex exec for any arguments fails', () => {
  for (const rule of ['Bash(codex exec:*)', 'Bash(codex exec *)', 'Bash(codex:*)', 'Bash(*)', 'Bash']) {
    assert.deepStrictEqual(settingsProblems(allowing(rule)), [`${rule}: allows codex exec for any arguments`]);
  }
});

test('a rule for a script that does not exist names the rule and the path', () => {
  const rule = 'Bash(bash skills/dhpk-codex-bridge/scripts/run-codex.sh:*)';
  assert.deepStrictEqual(settingsProblems(allowing(rule)), [
    `${rule}: path does not exist: skills/dhpk-codex-bridge/scripts/run-codex.sh`,
  ]);
});

test('a rule for an existing script passes', () => {
  assert.deepStrictEqual(settingsProblems(allowing('Bash(node tests/run-all.js:*)', 'Bash(node tests/run-all.js *)')), []);
});

test('options, URLs, variables, absolute paths and other tools are not checked', () => {
  const rules = [
    'Bash(tool --out=no/such)',
    'Bash(curl https://example.invalid/a)',
    'Bash(node "$CLAUDE_PROJECT_DIR/no/such.js")',
    'Bash(/usr/bin/env node)',
    'Read(no/such)',
  ];
  assert.deepStrictEqual(settingsProblems(allowing(...rules)), []);
});

test('settings without permissions or allow pass', () => {
  assert.deepStrictEqual(settingsProblems('{}'), []);
  assert.deepStrictEqual(settingsProblems('{"permissions":{}}'), []);
});

test('settings that are not valid JSON fail', () => {
  assert.throws(() => settingsProblems('{'), SyntaxError);
});

run('repository-settings');
