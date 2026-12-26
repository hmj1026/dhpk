'use strict';

// The one lookup of a Host CLI on PATH: nothing that is inside the project
// root, reached through it, or named by a relative PATH entry qualifies.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { resolveHostExecutable } = require('../scripts/lib/host-executable');

function fixture() {
  const base = fs.realpathSync(makeTempDir('dhpk-host-executable-'));
  const project = path.join(base, 'home', 'project');
  const outside = path.join(base, 'outside');
  const globalBin = path.join(base, 'global', 'bin');
  for (const directory of [path.join(project, 'bin'), outside, globalBin]) fs.mkdirSync(directory, { recursive: true });
  const globalCli = path.join(globalBin, 'claude');
  fs.writeFileSync(globalCli, '#!/bin/sh\n', { mode: 0o755 });
  return { base, project, outside, globalBin, globalCli, home: path.join(base, 'home') };
}

function link(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at);
}

function lookup(setup, entries, { projectRoot = setup.project, name = 'claude' } = {}) {
  return resolveHostExecutable(name, { env: { PATH: entries.join(path.delimiter) }, projectRoot });
}

const REFUSED_INSIDE = { executable: null, candidate: null, reasonCode: 'CLI_INSIDE_PROJECT' };

test('testLookup_ProjectLinkToOutsideProgram_RefusedAsInsideProject', () => {
  const setup = fixture();
  link('/bin/sh', path.join(setup.project, 'bin', 'claude'));
  assert.deepStrictEqual(lookup(setup, [path.join(setup.project, 'bin')]), REFUSED_INSIDE);
});

test('testLookup_PathEntryIsLinkToProjectDirectory_RefusedAsInsideProject', () => {
  const setup = fixture();
  link('/bin/sh', path.join(setup.project, 'bin', 'claude'));
  link(path.join(setup.project, 'bin'), path.join(setup.outside, 'pathdir'));
  assert.deepStrictEqual(lookup(setup, [path.join(setup.outside, 'pathdir')]), REFUSED_INSIDE);
});

test('testLookup_ChainWithMiddleLinkInsideProject_RefusedAsInsideProject', () => {
  const setup = fixture();
  link('/bin/sh', path.join(setup.project, 'sub', 'hop'));
  link(path.join(setup.project, 'sub', 'hop'), path.join(setup.outside, 'file-chain', 'claude'));
  assert.deepStrictEqual(lookup(setup, [path.join(setup.outside, 'file-chain')]), REFUSED_INSIDE);

  link('/bin', path.join(setup.project, 'sub', 'directory-hop'));
  link(path.join(setup.project, 'sub', 'directory-hop', 'sh'), path.join(setup.outside, 'directory-chain', 'claude'));
  assert.deepStrictEqual(lookup(setup, [path.join(setup.outside, 'directory-chain')]), REFUSED_INSIDE);
});

test('testLookup_ProjectLocalLinkToGlobalCli_RefusedUnlessLaterEntryOutside', () => {
  const setup = fixture();
  link(setup.globalCli, path.join(setup.project, 'bin', 'claude'));
  assert.deepStrictEqual(lookup(setup, [path.join(setup.project, 'bin')]), REFUSED_INSIDE);
  assert.deepStrictEqual(lookup(setup, [path.join(setup.project, 'bin'), setup.globalBin]), {
    executable: setup.globalCli, candidate: setup.globalCli, reasonCode: null,
  });
});

test('testLookup_RelativeAndEmptyEntries_NeverUsed', () => {
  const setup = fixture();
  fs.writeFileSync(path.join(setup.project, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  assert.deepStrictEqual(lookup(setup, ['bin']), REFUSED_INSIDE);
  assert.strictEqual(lookup(setup, ['bin', '', setup.globalBin]).candidate, setup.globalCli);
  fs.rmSync(path.join(setup.project, 'bin', 'claude'));
  assert.strictEqual(lookup(setup, ['bin', '']).reasonCode, 'CLI_NOT_FOUND');
});

test('testLookup_LinkChainOutsideProject_ReturnsCandidateAndPhysicalFile', () => {
  const setup = fixture();
  link(setup.globalCli, path.join(setup.outside, 'shim', 'claude'));
  assert.deepStrictEqual(lookup(setup, [path.join(setup.outside, 'shim')]), {
    executable: setup.globalCli, candidate: path.join(setup.outside, 'shim', 'claude'), reasonCode: null,
  });
});

test('testLookup_ProjectRootIsOrIsAboveHome_RefusesCliUnderIt', () => {
  const setup = fixture();
  link(setup.globalCli, path.join(setup.home, 'bin', 'claude'));
  assert.deepStrictEqual(lookup(setup, [path.join(setup.home, 'bin')], { projectRoot: setup.home }), REFUSED_INSIDE);
  assert.deepStrictEqual(lookup(setup, [setup.globalBin], { projectRoot: setup.base }), REFUSED_INSIDE);
  assert.strictEqual(lookup(setup, [setup.globalBin], { projectRoot: setup.home }).candidate, setup.globalCli);
});

test('testLookup_MissingNotExecutableLoopOrUnknownName_GivesReasonAndNoPath', () => {
  const setup = fixture();
  assert.strictEqual(lookup(setup, [setup.outside]).reasonCode, 'CLI_NOT_FOUND');
  assert.strictEqual(lookup(setup, [setup.globalBin], { name: 'node' }).reasonCode, 'CLI_NOT_FOUND');
  assert.strictEqual(lookup(setup, [setup.globalBin], { projectRoot: path.join(setup.base, 'missing') }).reasonCode, 'CLI_NOT_FOUND');
  fs.writeFileSync(path.join(setup.outside, 'claude'), '', { mode: 0o644 });
  assert.strictEqual(lookup(setup, [setup.outside]).reasonCode, 'CLI_NOT_EXECUTABLE');
  link('claude', path.join(setup.outside, 'loop', 'claude'));
  assert.strictEqual(lookup(setup, [path.join(setup.outside, 'loop')]).reasonCode, 'CLI_NOT_EXECUTABLE');
  for (const name of ['codex', 'grok', 'agy']) {
    fs.writeFileSync(path.join(setup.globalBin, name), '#!/bin/sh\n', { mode: 0o755 });
    assert.strictEqual(lookup(setup, [setup.globalBin], { name }).candidate, path.join(setup.globalBin, name));
  }
});

test('testLookup_WindowsPlatform_UsesOnlyExeAndComNames', () => {
  const setup = fixture();
  fs.writeFileSync(path.join(setup.globalBin, 'claude.cmd'), '', { mode: 0o755 });
  const env = { PATH: setup.globalBin, PATHEXT: '.CMD;.EXE' };
  assert.strictEqual(resolveHostExecutable('claude', { env, projectRoot: setup.project, platform: 'win32' }).reasonCode, 'CLI_NOT_FOUND');
  fs.writeFileSync(path.join(setup.globalBin, 'claude.exe'), '', { mode: 0o755 });
  assert.strictEqual(
    resolveHostExecutable('claude', { env, projectRoot: setup.project, platform: 'win32' }).candidate,
    path.join(setup.globalBin, 'claude.exe'),
  );
});

run('host-executable');
