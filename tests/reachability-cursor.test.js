'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const cursor = require('../benchmarks/reachability/lib/hosts/cursor');

function makeTree() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-cursor-'));
  const versions = path.join(root, 'versions');
  fs.mkdirSync(versions);
  return { root, versions };
}

function addVersion(versions, name, withBin = true) {
  const dir = path.join(versions, name);
  fs.mkdirSync(dir, { recursive: true });
  if (withBin) fs.writeFileSync(path.join(dir, 'cursor-agent'), '#!/bin/sh\n');
  return dir;
}

function makePreflightFixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-cursor-preflight-'));
  const homeDir = path.join(root, 'home');
  const cursorData = path.join(homeDir, '.local', 'share', 'cursor-agent');
  const versions = path.join(cursorData, 'versions');
  fs.mkdirSync(versions, { recursive: true });
  const bin = path.join(addVersion(versions, '2026.12.15-99da7c2'), 'cursor-agent');
  const cursorAuth = path.join(homeDir, '.config', 'cursor', 'auth.json');
  fs.mkdirSync(path.dirname(cursorAuth), { recursive: true });
  fs.writeFileSync(cursorAuth, '{}');
  return { root, homeDir, cursorData, cursorAuth, bin };
}

const LEGACY_HELP = [
  '-p, --print', '--output-format <format>', 'stream-json', '--model', '-f, --force', '--trust', '--workspace',
].join('\n');

function preflightDeps(execFileSync, calls = []) {
  return {
    detectSystem: () => ({ resolv: null, linuxbrew: false, slirpBin: '/usr/bin/slirp4netns', hostNetwork: false }),
    execFileSync: (bin, args, options) => {
      calls.push({ bin, args, options });
      return execFileSync(bin, args, options);
    },
  };
}

function acceptedExec(bin, calls = []) {
  return preflightDeps((requestedBin, args) => {
    assert.strictEqual(requestedBin, bin);
    if (args[0] === '--version') return '2026.12.15-99da7c2\n';
    if (args[0] === '--help') return LEGACY_HELP;
    throw new Error(`unexpected probe ${args[0]}`);
  }, calls);
}

test('findCursorBin chooses the newest non-dot directory and ignores partial entries', () => {
  const { root, versions } = makeTree();
  try {
    addVersion(versions, '2026.12.14-3564be9');
    addVersion(versions, '.2026.12.31-stale');
    addVersion(versions, '.2026.12.30-partial');
    addVersion(versions, '2026.12.15-99da7c2');
    addVersion(versions, '2026.01.01-empty', false);
    assert.strictEqual(
      cursor.findCursorBin(root),
      path.join(versions, '2026.12.15-99da7c2', 'cursor-agent'),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findCursorBin breaks same-date ties by directory modification time', () => {
  const { root, versions } = makeTree();
  try {
    const olderName = addVersion(versions, '2026.12.15-zzz');
    const newerName = addVersion(versions, '2026.12.15-aaa');
    fs.utimesSync(olderName, new Date('2026-12-15T00:00:00Z'), new Date('2026-12-15T00:00:00Z'));
    fs.utimesSync(newerName, new Date('2026-12-16T00:00:00Z'), new Date('2026-12-16T00:00:00Z'));
    assert.strictEqual(cursor.findCursorBin(root), path.join(newerName, 'cursor-agent'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findCursorBin reports missing, empty, and incomplete versions directories with --cursor-bin guidance', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-cursor-'));
  try {
    assert.throws(() => cursor.findCursorBin(path.join(root, 'missing')), /--cursor-bin/);
    const versions = path.join(root, 'empty', 'versions');
    fs.mkdirSync(versions, { recursive: true });
    assert.throws(() => cursor.findCursorBin(path.join(root, 'empty')), /--cursor-bin/);
    const newest = addVersion(versions, '2026.12.15-missing-bin', false);
    addVersion(versions, '2026.12.14-valid');
    assert.throws(
      () => cursor.findCursorBin(path.join(root, 'empty')),
      (error) => error.message.includes('--cursor-bin') && error.message.includes(path.join(newest, 'cursor-agent')),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('preflight resolves the legacy CLI, probes with a minimal environment, and preserves its returned keys', () => {
  const fixture = makePreflightFixture();
  const calls = [];
  try {
    const env = cursor.preflight(
      { homeDir: fixture.homeDir, cursorData: fixture.cursorData, cursorAuth: fixture.cursorAuth },
      acceptedExec(fixture.bin, calls),
    );
    assert.strictEqual(env.cursorBin, fixture.bin);
    assert.strictEqual(env.cursorData, fixture.cursorData);
    assert.strictEqual(env.cursorAuth, fixture.cursorAuth);
    assert.deepStrictEqual(
      Object.keys(env).sort(),
      ['cursorAuth', 'cursorBin', 'cursorData', 'homeDir', 'hostNetwork', 'linuxbrew', 'resolv', 'slirpBin'],
    );
    assert.deepStrictEqual(calls.map((call) => call.args), [['--version'], ['--help']]);
    for (const call of calls) {
      assert.strictEqual(call.options.timeout, 10000);
      assert.strictEqual(call.options.maxBuffer, 64 * 1024);
      assert.deepStrictEqual(call.options.env, { PATH: '/usr/bin:/bin', HOME: fixture.homeDir });
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('preflight refuses Grok Build before checking whether the explicit binary is under cursor data', () => {
  const fixture = makePreflightFixture();
  const outsideBin = path.join(fixture.root, 'outside', 'cursor-agent');
  fs.mkdirSync(path.dirname(outsideBin), { recursive: true });
  fs.writeFileSync(outsideBin, '');
  try {
    assert.throws(
      () => cursor.preflight(
        { homeDir: fixture.homeDir, cursorData: fixture.cursorData, cursorAuth: fixture.cursorAuth, cursorBin: outsideBin },
        preflightDeps((_bin, args) => args[0] === '--version' ? 'GrOk 2.0.21 (build)\n' : LEGACY_HELP),
      ),
      (error) => error.message.includes(outsideBin)
        && error.message.includes('"GrOk 2.0.21 (build)"')
        && error.message.includes('Grok Build CLI')
        && error.message.includes('--host cursor')
        && error.message.includes('--cursor-bin')
        && error.message.includes('--cursor-data')
        && !error.message.includes('is not under'),
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('preflight refuses empty version output and failed version or help probes', () => {
  const fixture = makePreflightFixture();
  try {
    assert.throws(
      () => cursor.preflight(
        { homeDir: fixture.homeDir, cursorData: fixture.cursorData, cursorAuth: fixture.cursorAuth },
        preflightDeps((_bin, args) => args[0] === '--version' ? '' : LEGACY_HELP),
      ),
      (error) => error.message.includes(fixture.bin) && error.message.includes('--version') && error.message.includes('""'),
    );
    for (const failedFlag of ['--version', '--help']) {
      const failure = Object.assign(new Error('probe failure with private output'), { code: 'ETIMEDOUT' });
      assert.throws(
        () => cursor.preflight(
          { homeDir: fixture.homeDir, cursorData: fixture.cursorData, cursorAuth: fixture.cursorAuth },
          preflightDeps((_bin, args) => {
            if (args[0] === failedFlag) throw failure;
            return args[0] === '--version' ? '2026.12.15-99da7c2\n' : LEGACY_HELP;
          }),
        ),
        (error) => error.message.includes(fixture.bin)
          && error.message.includes(failedFlag)
          && error.message.includes('ETIMEDOUT')
          && !error.message.includes('private output'),
      );
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('preflight names every required help token that is missing', () => {
  const fixture = makePreflightFixture();
  const required = ['--print', '--output-format', 'stream-json', '--model', '--force', '--trust', '--workspace'];
  try {
    for (const missing of required) {
      const help = LEGACY_HELP.replace(missing, '');
      assert.throws(
        () => cursor.preflight(
          { homeDir: fixture.homeDir, cursorData: fixture.cursorData, cursorAuth: fixture.cursorAuth },
          preflightDeps((_bin, args) => args[0] === '--version' ? '2026.12.15-99da7c2\n' : help),
        ),
        (error) => error.message.includes(fixture.bin) && error.message.includes(missing),
      );
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('preflight honors --cursor-bin and continues to require a file under cursor data', () => {
  const fixture = makePreflightFixture();
  const explicitBin = path.join(fixture.cursorData, 'custom', 'cursor-agent');
  fs.mkdirSync(path.dirname(explicitBin), { recursive: true });
  fs.writeFileSync(explicitBin, '');
  const calls = [];
  try {
    const env = cursor.preflight(
      { homeDir: fixture.homeDir, cursorData: fixture.cursorData, cursorAuth: fixture.cursorAuth, cursorBin: explicitBin },
      acceptedExec(explicitBin, calls),
    );
    assert.strictEqual(env.cursorBin, explicitBin);
    assert.throws(
      () => cursor.preflight(
        { homeDir: fixture.homeDir, cursorData: fixture.cursorData, cursorAuth: fixture.cursorAuth, cursorBin: path.join(fixture.root, 'missing') },
        acceptedExec(path.join(fixture.root, 'missing')),
      ),
      /--cursor-bin/,
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

run('reachability-cursor');
