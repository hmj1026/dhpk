'use strict';

// Dedicated unit coverage for scripts/ci/_lib/frontmatter.js — direct exports
// (extract/isEmpty), not just transitively via validate-agents-behavior.test.js.

const { test, run, assert } = require('./_lib/tinytest');
const { extract, findEmbeddedDelimiters, isEmpty, extractInvocationClass, extractMetadata } = require('../scripts/ci/_lib/frontmatter');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

// The official-validator probe shells out to the `claude` CLI. That CLI is
// absent on Linux CI (status !== 0, skip) but present on a maintainer's macOS
// machine, where it can block instead of returning -- which stalled this file
// until run-all.js killed it at its 180s per-file ceiling. Bound every probe
// and treat an unresponsive CLI the same as a missing one, but say so instead
// of skipping silently.
const CLI_PROBE_TIMEOUT_MS = 30000;

function runClaudeCli(args, options = {}) {
  return spawnSync('claude', args, {
    encoding: 'utf8',
    timeout: CLI_PROBE_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    ...options,
  });
}

// CI sets DHPK_REQUIRE_CLAUDE_CLI=1, where a skip would lose the check in silence.
function claudeCliUnusable(result, what) {
  if (process.env.DHPK_REQUIRE_CLAUDE_CLI === '1') {
    assert.strictEqual(result.error, undefined, `'claude ${what}' is required here: ${result.error && result.error.message}`);
    assert.strictEqual(result.status, 0, `'claude ${what}' is required here: ${result.stdout}\n${result.stderr}`);
  }
  if (result.error) {
    const reason = result.error.code === 'ETIMEDOUT'
      ? `did not return within ${CLI_PROBE_TIMEOUT_MS}ms`
      : result.error.message;
    console.error(`  note - skipping official strict validation: 'claude ${what}' ${reason}`);
    return true;
  }
  return false;
}
const OFFICIAL_STRICT_FAILURE_SET = [
  'swift',
  'php',
  'python',
  'js-static-checks',
  'laravel',
  'phpunit',
  'flow-guide',
  'flow-drive',
  'library-author',
  'openspec-artifact-guard',
  'doc-maintain',
  'vue-2-notes',
];

function unquoteScalar(value) {
  if (/^'[^]*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  if (/^"[^]*"$/.test(value)) return value.slice(1, -1);
  return value;
}

test('extract parses a simple frontmatter block into key/value pairs', () => {
  const content = '---\nname: foo\ndescription: does a thing\n---\nbody text\n';
  const r = extract(content);
  assert.strictEqual(r.present, true);
  assert.strictEqual(r.values.name, 'foo');
  assert.strictEqual(r.values.description, 'does a thing');
  assert.deepStrictEqual(r.duplicates, []);
  assert.strictEqual(r.descriptionIndicator, null);
});

test('extract preserves colon-containing quoted descriptions as one scalar', () => {
  const content = [
    '---',
    'name: quoted-description',
    "description: 'Use when: routing metadata is needed. Output: a checked result.'",
    '---',
  ].join('\n');
  const r = extract(content);
  assert.strictEqual(r.values.description, "'Use when: routing metadata is needed. Output: a checked result.'");
  assert.strictEqual(unquoteScalar(r.values.description), 'Use when: routing metadata is needed. Output: a checked result.');
  assert.strictEqual(r.descriptionIndicator, null);
});

test('official strict-failure skills expose non-empty quoted descriptions', () => {
  for (const skill of OFFICIAL_STRICT_FAILURE_SET) {
    const file = path.join(ROOT, 'skills', skill, 'SKILL.md');
    const content = fs.readFileSync(file, 'utf8');
    const parsed = extract(content);
    assert.strictEqual(parsed.present, true, `${skill} must have frontmatter`);
    assert.strictEqual(parsed.descriptionIndicator, null, `${skill} must use an inline scalar`);
    const sourceDescription = parsed.values.description;
    assert.match(sourceDescription, /^'/, `${skill} description must be single-quoted for strict YAML`);
    const semanticDescription = unquoteScalar(sourceDescription);
    assert.ok(semanticDescription.trim().length > 0, 'description must be non-empty');
  }
});

test('official strict validator accepts a fixture using the same quoted scalar metadata', () => {
  const claude = runClaudeCli(['--version']);
  if (claudeCliUnusable(claude, '--version') || claude.status !== 0) return;
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-frontmatter-official-'));
  try {
    fs.mkdirSync(path.join(fixture, '.claude-plugin'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'skills'), path.join(fixture, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'skills', 'quoted-description'), { recursive: true });
    fs.writeFileSync(path.join(fixture, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'frontmatter-fixture',
      version: '0.0.1',
      description: 'frontmatter fixture',
      author: { name: 'dhpk test' },
      skills: ['./skills/'],
    }));
    fs.writeFileSync(path.join(fixture, 'skills', 'quoted-description', 'SKILL.md'), [
      '---',
      'name: quoted-description',
      "description: 'Use when: testing. Not for: none. Output: pass.'",
      '---',
      '# fixture',
      '',
    ].join('\n'));
    const result = runClaudeCli(
      ['plugin', 'validate', path.join(fixture, '.claude-plugin', 'plugin.json'), '--strict'],
      { cwd: fixture },
    );
    if (claudeCliUnusable(result, 'plugin validate --strict')) return;
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('extract returns present:false when there is no frontmatter block', () => {
  const r = extract('just a plain markdown file\nno frontmatter here\n');
  assert.strictEqual(r.present, false);
  assert.deepStrictEqual(r.values, {});
});

test('extract flags duplicate top-level keys', () => {
  const content = '---\nname: foo\nname: bar\n---\n';
  const r = extract(content);
  assert.strictEqual(r.present, true);
  assert.strictEqual(r.values.name, 'bar', 'last value wins for a duplicate key');
  assert.deepStrictEqual(r.duplicates, ['name']);
});

test('extract detects a literal block-scalar description (|) and skips its nested lines', () => {
  const content = [
    '---',
    'name: foo',
    'description: |',
    '  line one',
    '  line two',
    'model: sonnet',
    '---',
  ].join('\n');
  const r = extract(content);
  assert.strictEqual(r.present, true);
  assert.strictEqual(r.descriptionIndicator, '|');
  assert.strictEqual(r.values.model, 'sonnet', 'top-level key after the block scalar is still parsed');
});

test('extract tolerates a UTF-8 BOM and CRLF line endings', () => {
  const content = '\uFEFF---\r\nname: foo\r\n---\r\nbody\r\n';
  const r = extract(content);
  assert.strictEqual(r.present, true);
  assert.strictEqual(r.values.name, 'foo');
});

test('frontmatter and asset-inventory sources contain no raw UTF-8 BOM bytes', () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  for (const rel of [
    'scripts/ci/_lib/frontmatter.js',
    'skills/flow-guide/scripts/_lib/frontmatter.js',
    'scripts/lib/asset-inventory.js',
  ]) {
    const bytes = fs.readFileSync(path.join(ROOT, rel));
    assert.strictEqual(bytes.includes(bom), false, `${rel} must not contain raw UTF-8 BOM bytes`);
  }
});

test('extract does not treat a value containing # as a comment (C#, single-quoted)', () => {
  const content = "---\ndescription: 'Reviews C# code and #tags'\n---\n";
  const r = extract(content);
  assert.strictEqual(r.values.description, "'Reviews C# code and #tags'");
});

test('isEmpty treats missing, blank, and empty-quoted strings as empty', () => {
  assert.strictEqual(isEmpty(undefined), true);
  assert.strictEqual(isEmpty(''), true);
  assert.strictEqual(isEmpty('   '), true);
  assert.strictEqual(isEmpty("''"), true);
  assert.strictEqual(isEmpty('""'), true);
  assert.strictEqual(isEmpty('a value'), false);
});

test('extractInvocationClass reads the nested metadata.dhpk-invocation-class mapping', () => {
  const content = '---\nname: foo\nmetadata:\n  dhpk-invocation-class: explicit-only\n---\n';
  const r = extractInvocationClass(content);
  assert.strictEqual(r.present, true);
  assert.strictEqual(r.value, 'explicit-only');
  assert.strictEqual(r.unknownValue, false);
  assert.strictEqual(r.dottedSubstitute, false);
});

test('extractInvocationClass reads implicit-eligible alongside sibling metadata keys', () => {
  const content = [
    '---',
    'name: foo',
    'metadata:',
    '  origin: oh-my-agent-check',
    '  dhpk-invocation-class: implicit-eligible',
    '---',
  ].join('\n');
  const r = extractInvocationClass(content);
  assert.strictEqual(r.present, true);
  assert.strictEqual(r.value, 'implicit-eligible');
});

test('extractInvocationClass reports absence when metadata block is missing', () => {
  const content = '---\nname: foo\ndescription: bar\n---\n';
  const r = extractInvocationClass(content);
  assert.strictEqual(r.present, false);
  assert.strictEqual(r.value, null);
});

test('extractInvocationClass flags an unknown class value', () => {
  const content = '---\nmetadata:\n  dhpk-invocation-class: sometimes\n---\n';
  const r = extractInvocationClass(content);
  assert.strictEqual(r.present, true);
  assert.strictEqual(r.value, 'sometimes');
  assert.strictEqual(r.unknownValue, true);
});

test('extractInvocationClass rejects a dotted top-level key substitute', () => {
  const content = '---\nmetadata.dhpk-invocation-class: explicit-only\n---\n';
  const r = extractInvocationClass(content);
  assert.strictEqual(r.dottedSubstitute, true, 'must detect the dotted top-level substitute');
  assert.strictEqual(r.present, false, 'the dotted form is not a valid nested mapping');
});

test('extractInvocationClass does not see a metadata block that never nests the key', () => {
  const content = '---\nmetadata:\n  origin: something\n---\n';
  const r = extractInvocationClass(content);
  assert.strictEqual(r.present, false);
  assert.strictEqual(r.value, null);
});

test('extractMetadata reads nested next maps and modes alongside invocation policy', () => {
  const parsed = extractMetadata('---\nmetadata:\n  dhpk-invocation-class: explicit-only\n  dhpk-modes: [code, docs]\n  dhpk-next:\n    PASS: none\n    code:PASS: precommit\n---\n');
  assert.deepStrictEqual(parsed.errors, []);
  assert.deepStrictEqual(parsed.values['dhpk-modes'], ['code', 'docs']);
  assert.strictEqual(parsed.values['dhpk-next']['code:PASS'], 'precommit');
  assert.strictEqual(parsed.values['dhpk-invocation-class'], 'explicit-only');

  const quoted = extractMetadata("---\nmetadata:\n  dhpk-modes: [code, docs]\n  dhpk-next:\n    PASS: none\n    'code:PASS': precommit\n    \"docs:PASS\": git-smart-commit\n---\n");
  assert.deepStrictEqual(quoted.errors, []);
  assert.strictEqual(quoted.values['dhpk-next']['code:PASS'], 'precommit');
  assert.strictEqual(quoted.values['dhpk-next']['docs:PASS'], 'git-smart-commit');
});

test('extractMetadata rejects dotted keys, unknown dhpk keys, and Host syntax values', () => {
  for (const body of [
    'metadata.dhpk-next: none',
    'metadata:\n  dhpk-mystery: value',
    'metadata:\n  dhpk-next:\n    PASS: /repo-verify',
    'metadata:\n  dhpk-next:\n    PASS: $repo-verify',
  ]) {
    assert.ok(extractMetadata(`---\n${body}\n---\n`).errors.length > 0, body);
  }
});

test('distribution identity metadata preserves handoff keys and rejects unknown siblings', () => {
  const parsed = extractMetadata('---\nmetadata:\n  dhpk-name-style: unprefixed\n  dhpk-capability-id: dhpk.skill.fixture\n  dhpk-invocation-class: explicit-only\n  dhpk-modes: [code]\n  dhpk-handoff-reserved: value\n---\n');
  assert.deepStrictEqual(parsed.errors, []);
  assert.strictEqual(parsed.values['dhpk-capability-id'], 'dhpk.skill.fixture');
  assert.ok(extractMetadata('---\nmetadata:\n  dhpk-unregistered: value\n---\n').errors.some(error => error.includes('dhpk-unregistered')));
});

test('findEmbeddedDelimiters reports an inline --- inside a folded description', () => {
  const content = [
    '---',
    'name: foo',
    'description: >-',
    '  agent files carrying a `---` frontmatter block',
    'model: haiku',
    '---',
    'body',
    '',
  ].join('\n');
  assert.deepStrictEqual(findEmbeddedDelimiters(content), [4]);
});

test('findEmbeddedDelimiters reports nothing for normal frontmatter', () => {
  assert.deepStrictEqual(findEmbeddedDelimiters('---\nname: foo\nmodel: haiku\n---\nbody\n'), []);
  assert.deepStrictEqual(findEmbeddedDelimiters('no frontmatter\n'), []);
});

test('findEmbeddedDelimiters ignores --- that appears only in the body', () => {
  const content = '---\nname: foo\n---\nbody\n\n---\nmore `---` text\n';
  assert.deepStrictEqual(findEmbeddedDelimiters(content), []);
});

test('findEmbeddedDelimiters tolerates BOM and CRLF', () => {
  const content = '\uFEFF---\r\nname: foo\r\ndescription: a `---` b\r\n---\r\nbody\r\n';
  assert.deepStrictEqual(findEmbeddedDelimiters(content), [3]);
});

run('frontmatter');
