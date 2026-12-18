'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { validateTarget } = require('../skills/ui-ux-verify/scripts/validate-target');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'skills', 'ui-ux-verify', 'scripts', 'validate-target.js');
const VALID_URL = 'https://app.example.test/x';

test('raw URL validation rejects every forbidden character before parsing', () => {
  const forbiddenCharacters = [
    ';', '|', '&', '$', '`', '(', ')', '<', '>', '"', "'", '\\',
    '\n', '\r', ' ', '\t', '\u00a0',
  ];

  for (const character of forbiddenCharacters) {
    const result = validateTarget({ url: `${VALID_URL}${character}` });
    assert.strictEqual(result.status, 'BLOCKED', `character ${JSON.stringify(character)}`);
    assert.strictEqual(result.reason, 'url_forbidden_character');
  }
});

test('URL validation requires a parseable HTTPS URL with a non-empty host', () => {
  assert.strictEqual(validateTarget({ url: 'http://app.example.test/x' }).reason, 'url_scheme');
  assert.strictEqual(validateTarget({ url: 'https://' }).status, 'BLOCKED');
});

test('host allow-list matching is case-insensitive and exact', () => {
  const matched = validateTarget({
    url: 'https://APP.example.test/x',
    allowHosts: ['app.example.test'],
  });
  assert.strictEqual(matched.status, 'PASS');
  assert.strictEqual(matched.host_policy, 'allow-list');

  const mismatch = validateTarget({
    url: 'https://sub.app.example.test/x',
    allowHosts: ['app.example.test'],
  });
  assert.strictEqual(mismatch.status, 'BLOCKED');
  assert.strictEqual(mismatch.reason, 'url_host_not_allowed');
});

test('slug validation accepts the allowed alphabet and rejects empty or unsafe path values', () => {
  assert.deepStrictEqual(validateTarget({ url: VALID_URL, slugs: ['a_b-1'] }), {
    status: 'PASS',
    url: VALID_URL,
    slugs: ['a_b-1'],
    host_policy: 'none',
  });

  for (const slug of ['', 'a/b', '.', '..', 'has space']) {
    const result = validateTarget({ url: VALID_URL, slugs: [slug] });
    assert.strictEqual(result.status, 'BLOCKED', `slug ${JSON.stringify(slug)}`);
    assert.match(result.reason, /^slug_/);
  }
});

test('CLI emits one JSON result and uses the documented PASS and BLOCKED exit codes', () => {
  const pass = spawnSync(process.execPath, [
    SCRIPT, '--url', VALID_URL, '--allow-host', 'app.example.test', '--slug', 'orders', '--slug', 'index',
  ], { encoding: 'utf8' });
  assert.strictEqual(pass.status, 0, pass.stderr);
  assert.deepStrictEqual(JSON.parse(pass.stdout), {
    status: 'PASS',
    url: VALID_URL,
    slugs: ['orders', 'index'],
    host_policy: 'allow-list',
  });
  assert.strictEqual(pass.stdout.trim().split('\n').length, 1);

  const blocked = spawnSync(process.execPath, [SCRIPT, '--url', `${VALID_URL};id`], { encoding: 'utf8' });
  assert.strictEqual(blocked.status, 1, blocked.stderr);
  assert.strictEqual(JSON.parse(blocked.stdout).status, 'BLOCKED');
});

test('CLI reports a missing URL as a usage block with exit code 2 and rejects an empty slug', () => {
  const missingUrl = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.strictEqual(missingUrl.status, 2, missingUrl.stderr);
  const usage = JSON.parse(missingUrl.stdout);
  assert.strictEqual(usage.status, 'BLOCKED');
  assert.match(usage.reason, /^usage:/);

  const emptySlug = spawnSync(process.execPath, [SCRIPT, '--url', VALID_URL, '--slug', ''], { encoding: 'utf8' });
  assert.strictEqual(emptySlug.status, 1, emptySlug.stderr);
  assert.strictEqual(JSON.parse(emptySlug.stdout).status, 'BLOCKED');
});

run('ui-ux-verify target validation');
