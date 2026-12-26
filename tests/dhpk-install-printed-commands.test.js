'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const { setup, runCli } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/snapshot-tree');
const lifecycle = require('../scripts/lib/dhpk-install-lifecycle');

test('surface help lists reset after the read-only actions', () => {
  for (const surface of ['claude', 'codex-native']) {
    const lines = lifecycle.helpFor({ surface }).split('\n');
    assert.strictEqual(lines[lines.findIndex((line) => line.startsWith('actions:')) + 1],
      `reset: dhpk install ${surface} update --reset [--purge] [--dry-run] [--yes]`);
  }
});

const GUIDES = ['README', 'docs/platform-installation', 'docs/basic-operations']
  .flatMap((name) => [`${name}.md`, `${name}.zh-TW.md`]);
// The guides name this form only to say that it is not enabled.
const NOT_A_ROUTE = new Set(['claude update']);

// Each form that a guide gives: without its optional parts and with all of them.
function documentedForms(text) {
  const variants = [text.replace(/\s*\[[^\]]*\]/g, ''), text.replace(/[[\]]/g, '')];
  return variants.flatMap((form) => {
    const choice = /<(\w[\w-]*(?:\|[\w-]+)+)>/.exec(form);
    return choice ? choice[1].split('|').map((value) => form.replace(choice[0], value)) : [form];
  }).map((form) => form.replace('<surface>', 'claude').replace(/<scope>/g, 'user').replace(/<list>/g, 'claude'));
}

function refusedCommands(markdown) {
  return markdown.split('\n').flatMap((line, index) => {
    const spans = [...line.replaceAll('\\|', '|').matchAll(/(?:`|^|\/)dhpk-install ([a-z][^`#]*)/g)].map((match) => match[1].trim());
    return spans.filter((span) => !span.includes('...') && !line.includes('dhpk-last-uninstall') && /\s/.test(span))
      .flatMap(documentedForms).filter((form) => !NOT_A_ROUTE.has(form)).flatMap((form) => {
        try {
          lifecycle.parseRequest(form.split(/\s+/));
          return [];
        } catch (error) {
          return [`${index + 1}: dhpk-install ${form}: ${error.message}`];
        }
      });
  });
}

test('dhpk-install accepts each command that a guide gives', () => {
  const problems = GUIDES.flatMap((rel) => refusedCommands(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'))
    .map((problem) => `${rel}:${problem}`));
  assert.deepStrictEqual(problems, [], problems.join('\n'));
});

test('a documented command without a required option is reported', () => {
  assert.deepStrictEqual(refusedCommands('Run `dhpk-install claude <plan\\|status>`.'),
    ["1: dhpk-install claude plan: --scope is required for 'claude'", "1: dhpk-install claude plan: --scope is required for 'claude'"]);
});

test('a reset needs no scope, and a write that is not retired does', () => {
  for (const surface of ['claude', 'codex-native']) {
    assert.strictEqual(lifecycle.parseRequest([surface, 'update', '--reset', '--yes']).scope, null);
    assert.throws(() => lifecycle.parseRequest([surface, 'update']), /--scope is required/);
  }
});

test('status refuses an option that it does not read', () => {
  for (const option of [['--yes'], ['--dry-run'], ['--mode', 'copy'], ['--source', '/x'], ['--skill', 'x'], ['--skill=x'], ['--standalone', 'x']]) {
    assert.throws(() => lifecycle.parseRequest(['claude', 'status', ...option]), new RegExp(`^Error: ${option[0].split('=')[0]} has no effect with status`), option.join(' '));
  }
  assert.throws(() => lifecycle.parseRequest(['grok', 'status', '--yes']), /no effect with status/);
  assert.strictEqual(lifecycle.parseRequest(['cursor', 'status', '--source', '/x']).source, '/x');
  assert.strictEqual(lifecycle.parseRequest(['claude', 'status', '--scope', 'user', '--strict', '--offline', '--json']).scope, 'user');
  assert.doesNotMatch(lifecycle.helpFor({ surface: 'claude', action: 'status' }), /--yes|--mode/);
});

test('surface help names no option that the surface refuses', () => {
  for (const surface of ['claude', 'codex-native']) assert.doesNotMatch(lifecycle.helpFor({ surface }), /--agent/);
  assert.match(lifecycle.helpFor({ action: 'status' }), /--scope/);
});

test('a removed action fails before changing a project', () => {
  const env = setup('refuse-rollback');
  const before = snapshotTree(env.project);
  const result = runCli(['cursor', 'rollback', '--yes', '--json', '--project-root', env.project], env);
  assert.strictEqual(result.status, 64, result.stderr);
  assert.ok(result.stderr.includes("unknown action 'rollback'"), result.stderr);
  assert.strictEqual(snapshotTree(env.project), before);
});

run('dhpk-install-printed-commands');
