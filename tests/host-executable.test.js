'use strict';

// The one lookup of a Host CLI on PATH: nothing that is inside the project
// root, reached through it, or named by a relative PATH entry qualifies.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { environmentOutsideProject, resolveHostExecutable } = require('../scripts/lib/host-executable');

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

test('testLookup_WindowsRootRelativeLinkTarget_ResolvesOnTheDriveOfTheLink', () => {
  const setup = fixture();
  const rootRelative = (file) => `\\${file.slice(path.parse(file).root.length).split(path.sep).join('\\')}`;
  const globalExe = path.join(setup.globalBin, 'claude.exe');
  const insideExe = path.join(setup.project, 'bin', 'tool.exe');
  for (const file of [globalExe, insideExe]) fs.writeFileSync(file, '', { mode: 0o755 });
  link(rootRelative(globalExe), path.join(setup.outside, 'shim', 'claude.exe'));
  link(rootRelative(insideExe), path.join(setup.outside, 'into', 'claude.exe'));
  const windows = (directory) => resolveHostExecutable('claude', {
    env: { Path: directory }, projectRoot: setup.project, platform: 'win32',
  });
  assert.deepStrictEqual(windows(path.join(setup.outside, 'shim')), {
    executable: globalExe, candidate: path.join(setup.outside, 'shim', 'claude.exe'), reasonCode: null,
  });
  // The reason code is not asserted: it needs a file system that follows the target.
  assert.strictEqual(windows(path.join(setup.outside, 'into')).candidate, null);
});

// The PATH that a child gets, as a list.
function childEntries(setup, entries, options = {}) {
  return environmentOutsideProject({ PATH: entries.join(path.delimiter) }, { projectRoot: setup.project, ...options })
    .PATH.split(path.delimiter);
}

test('testEnvironment_ProjectEntryAndOutsideLinkToProject_Removed', () => {
  const setup = fixture();
  link(path.join(setup.project, 'bin'), path.join(setup.outside, 'into-project'));
  link(setup.globalBin, path.join(setup.project, 'out-of-project'));
  link(path.join(setup.project, 'out-of-project'), path.join(setup.outside, 'through-project'));
  link(setup.globalBin, path.join(setup.outside, 'shim'));
  assert.deepStrictEqual(childEntries(setup, [
    path.join(setup.project, 'bin'),
    setup.project,
    path.join(setup.outside, 'into-project'),
    path.join(setup.project, 'out-of-project'),
    path.join(setup.outside, 'through-project'),
    path.join(setup.outside, 'shim'),
    setup.globalBin,
  ]), [path.join(setup.outside, 'shim'), setup.globalBin]);
});

test('testEnvironment_RelativeEmptyAndMissingEntries_Removed', () => {
  const setup = fixture();
  assert.deepStrictEqual(
    childEntries(setup, ['', '.', 'bin', path.join(setup.base, 'missing'), path.join(setup.globalCli, 'below-a-file'), setup.globalBin, '']),
    [setup.globalBin],
  );
});

test('testEnvironment_NothingLeftOrUnknownProjectRoot_FindsNoProgram', () => {
  const setup = fixture();
  const inside = path.join(setup.project, 'bin');
  for (const [platform, nowhere] of [['linux', '/dev/null'], ['win32', '\\\\.\\nul']]) {
    const options = { projectRoot: setup.project, platform };
    assert.strictEqual(environmentOutsideProject({ PATH: `${inside}${path.delimiter}` }, options).PATH, nowhere);
    assert.strictEqual(environmentOutsideProject({}, options).PATH, nowhere);
    const unknownRoot = { projectRoot: path.join(setup.base, 'missing'), platform };
    assert.strictEqual(environmentOutsideProject({ PATH: setup.globalBin }, unknownRoot).PATH, nowhere);
  }
});

test('testEnvironment_InputObject_NotChangedAndOtherVariablesKept', () => {
  const setup = fixture();
  const entries = `${path.join(setup.project, 'bin')}${path.delimiter}${setup.globalBin}`;
  const env = Object.freeze({ PATH: entries, HOME: setup.home, Path: 'unrelated' });
  const result = environmentOutsideProject(env, { projectRoot: setup.project, platform: 'linux' });
  assert.notStrictEqual(result, env);
  assert.strictEqual(env.PATH, entries);
  assert.deepStrictEqual(result, { PATH: setup.globalBin, HOME: setup.home, Path: 'unrelated' });
});

test('testEnvironment_WindowsPathSpelling_FilteredUnderBothNames', () => {
  const setup = fixture();
  const env = { Path: `${path.join(setup.project, 'bin')}${path.delimiter}${setup.globalBin}` };
  assert.deepStrictEqual(
    environmentOutsideProject(env, { projectRoot: setup.project, platform: 'win32' }),
    { PATH: setup.globalBin, Path: setup.globalBin },
  );
});

// Runs `action` with `directory` as the working directory of this process.
function from(directory, action) {
  const previous = process.cwd();
  process.chdir(directory);
  try {
    return action();
  } finally {
    process.chdir(previous);
  }
}

test('testRoots_RepositoryAboveWorkingDirectoryOrProjectRoot_Refused', () => {
  const setup = fixture();
  const sub = path.join(setup.project, 'sub');
  const nested = path.join(sub, 'nested');
  for (const directory of [path.join(setup.project, '.git'), path.join(nested, '.git')]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(setup.project, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const entries = [path.join(setup.project, 'bin')];
  // The default root is the working directory; the repository around it counts.
  assert.deepStrictEqual(from(nested, () => resolveHostExecutable('claude', { env: { PATH: entries[0], HOME: setup.home } })),
    REFUSED_INSIDE);
  // So does the repository around an explicit root, from anywhere.
  assert.deepStrictEqual(lookup(setup, entries, { projectRoot: nested }), REFUSED_INSIDE);
  // And the working directory with its repository, for another explicit root.
  assert.deepStrictEqual(from(sub, () => lookup(setup, entries, { projectRoot: setup.outside })), REFUSED_INSIDE);
  assert.strictEqual(from(sub, () => environmentOutsideProject(
    { PATH: entries[0], HOME: setup.home }, { projectRoot: setup.outside }).PATH), '/dev/null');
});

test('testRoots_GitFileAndUnreadableGitEntry_CountAsRepository', () => {
  for (const make of [
    (at) => fs.writeFileSync(at, 'gitdir: elsewhere\n'),
    (at) => fs.symlinkSync('.git', at),
  ]) {
    const setup = fixture();
    make(path.join(setup.project, '.git'));
    fs.writeFileSync(path.join(setup.project, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
    fs.mkdirSync(path.join(setup.project, 'sub'));
    assert.deepStrictEqual(lookup(setup, [path.join(setup.project, 'bin')], { projectRoot: path.join(setup.project, 'sub') }),
      REFUSED_INSIDE);
  }
});

test('testRoots_RepositoryInHomeOrAbove_NotAdded', () => {
  const setup = fixture();
  for (const directory of [setup.home, setup.base]) fs.mkdirSync(path.join(directory, '.git'));
  const localBin = path.join(setup.home, '.local', 'bin');
  link(setup.globalCli, path.join(localBin, 'claude'));
  const found = (options) => resolveHostExecutable('claude', {
    env: { PATH: localBin, HOME: setup.home }, ...options,
  }).candidate;
  const candidate = path.join(localBin, 'claude');
  assert.strictEqual(from(setup.project, () => found({})), candidate);
  assert.strictEqual(from(setup.home, () => found({ projectRoot: setup.project })), candidate);
  // The root that was named is strict, also when it is the home directory.
  assert.strictEqual(from(setup.project, () => found({ projectRoot: setup.home })), null);
});

test('testLookup_WindowsPathEntryWithoutDriveOrShare_NeverUsed', () => {
  const setup = fixture();
  // On Windows `\tools` is absolute, but on whichever drive is current. The
  // host's `isAbsolute` and a directory of that name stand in for it here.
  fs.mkdirSync(path.join(setup.outside, '\\tools'));
  fs.writeFileSync(path.join(setup.outside, '\\tools', 'claude.exe'), '', { mode: 0o755 });
  const hostIsAbsolute = path.isAbsolute;
  path.isAbsolute = path.win32.isAbsolute;
  try {
    from(setup.outside, () => {
      const options = { projectRoot: setup.project, platform: 'win32' };
      const env = { PATH: '\\tools', PATHEXT: '.EXE' };
      assert.strictEqual(resolveHostExecutable('claude', { env, ...options }).candidate, null);
      assert.strictEqual(environmentOutsideProject(env, options).PATH, '\\\\.\\nul');
    });
  } finally {
    path.isAbsolute = hostIsAbsolute;
  }
});

run('host-executable');
