'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'skills/deploy-list/scripts/deploy-list.sh');
const BASH = '/bin/bash';

test('deploy-list help is self-contained and matches the CLI', () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-deploy-list-empty-'));
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-deploy-list-path-'));
  try {
    const help = spawnSync(BASH, [SCRIPT, '--help'], {
      cwd: emptyDir,
      env: { ...process.env, PATH: emptyPath },
      encoding: 'utf8',
    });
    assert.strictEqual(help.status, 0, help.stderr);
    assert.ok(help.stdout.trim().length > 0);
    assert.strictEqual(help.stderr, '');

    const shortHelp = spawnSync(BASH, [SCRIPT, '-h'], {
      cwd: emptyDir,
      env: { ...process.env, PATH: emptyPath },
      encoding: 'utf8',
    });
    assert.strictEqual(shortHelp.status, 0, shortHelp.stderr);
    assert.strictEqual(shortHelp.stdout, help.stdout);
    assert.strictEqual(shortHelp.stderr, '');

    const source = fs.readFileSync(SCRIPT, 'utf8');
    const flags = [...source.matchAll(/^\s+(--[a-z-]+)\)/gm)].map((match) => match[1]);
    assert.strictEqual(flags.length, 12);
    for (const flag of flags) assert.ok(help.stdout.includes(flag), `help is missing ${flag}`);

    for (const preset of ['php-yii', 'laravel', 'node', 'python', 'generic']) {
      assert.ok(help.stdout.includes(preset), `help is missing preset ${preset}`);
    }
    for (const probe of ['protected/yii.php', 'artisan', 'package.json', 'pyproject.toml']) {
      assert.ok(help.stdout.includes(probe), `help is missing probe ${probe}`);
    }

    const baseDefault = /^\s*BASE="\$\{DEFAULT_BASE:-([^}]+)\}"/m.exec(source);
    assert.ok(baseDefault, 'script BASE default could not be located');
    const helpBaseDefault = /^\s*--base REF\s+default: \$\{DEFAULT_BASE:-([^}]+)\}/m.exec(help.stdout);
    assert.ok(helpBaseDefault, 'help base default could not be located');
    assert.strictEqual(helpBaseDefault[1], baseDefault[1]);

    for (const detail of [
      'Otherwise it selects generic',
      'config.sh variables: DEFAULT_PRESET, DEFAULT_BASE, DEFAULT_LANG, DEFAULT_AUTHOR.',
      'Scope modes (mutually exclusive):',
      'The anchor is a literal full string (date, author, [tag], description); no regex escaping.',
      'Pinned: --deploy-commits SHA1,SHA2,...',
      'Fallback: without --anchor or selected deploy commits',
    ]) {
      assert.ok(help.stdout.includes(detail), `help is missing ${detail}`);
    }

    const markers = [
      '# deploy-list schema=v1 header (locked)',
      'optional ⚠️ base-equals-head warning',
      'update time, tag, and project lines',
      'update-files line and main group',
      'optional ⚠️ Out of scope header and group',
      '📊 Stats header',
      '🚫 Filtered out (not deployed) header',
      '🔁 Rollback hints header',
      '# end deploy-list schema=v1 footer (locked)',
    ];
    const markerOffsets = markers.map((marker) => help.stdout.indexOf(marker));
    assert.ok(markerOffsets.every((offset) => offset >= 0), 'help is missing an output marker');
    assert.deepStrictEqual(markerOffsets, [...markerOffsets].sort((left, right) => left - right));
    assert.ok(help.stdout.includes('prefixes ⚠️ 📊 🚫 🔁 are locked.'));

    const withLaterHelp = spawnSync(BASH, [SCRIPT, '--description', '--help'], {
      cwd: emptyDir,
      env: process.env,
      encoding: 'utf8',
    });
    assert.strictEqual(withLaterHelp.status, 1, withLaterHelp.stderr);
    assert.match(withLaterHelp.stderr, /ERROR: --tag required/);
    assert.ok(!withLaterHelp.stdout.includes('Usage:'), 'later --help printed usage');

    const withLaterShortHelp = spawnSync(BASH, [SCRIPT, '--description', '-h'], {
      cwd: emptyDir,
      env: process.env,
      encoding: 'utf8',
    });
    assert.strictEqual(withLaterShortHelp.status, 1, withLaterShortHelp.stderr);
    assert.match(withLaterShortHelp.stderr, /ERROR: --tag required/);
    assert.ok(!withLaterShortHelp.stdout.includes('Usage:'), 'later -h printed usage');

    const noArgs = spawnSync(BASH, [SCRIPT], {
      cwd: emptyDir,
      env: process.env,
      encoding: 'utf8',
    });
    assert.strictEqual(noArgs.status, 1, noArgs.stderr);
    assert.match(noArgs.stderr, /ERROR: --tag required/);
    assert.ok(!noArgs.stdout.includes('Usage:'), 'no arguments printed usage');
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(emptyPath, { recursive: true, force: true });
  }
});

run('deploy-list-help');
