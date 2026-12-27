'use strict';

// The one lookup of a Host CLI on PATH: nothing that is inside the project
// root, reached through it, or named by a relative PATH entry qualifies.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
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

const REFUSED_SHIM = { executable: null, candidate: null, reasonCode: 'CLI_VERSION_MANAGER_SHIM' };

function program(file, body = '#!/bin/sh\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

// One directory for each shape of shim that a version manager puts on PATH.
function shimDirectories(setup) {
  const at = (...parts) => path.join(setup.base, 'managers', ...parts);
  program(at('volta', 'bin', 'volta-shim'));
  link('volta-shim', at('volta', 'bin', 'claude'));
  program(at('mise', 'bin', 'mise'));
  link(at('mise', 'bin', 'mise'), at('mise', 'shims', 'claude'));
  // mise itself installed as a link to a file with another name.
  program(at('linked-mise', 'libexec', 'mise-2026'));
  link('../libexec/mise-2026', at('linked-mise', 'bin', 'mise'));
  link('../bin/mise', at('linked-mise', 'shims', 'claude'));
  program(at('asdf', 'shims', 'claude'), '#!/usr/bin/env bash\n# asdf-plugin: claude 2.1.0\nexec asdf exec "claude" "$@"');
  program(at('asdf-old', 'shims', 'claude'),
    '#!/usr/bin/env bash\n# asdf-plugin: claude 2.1.0\nexec /opt/asdf/bin/asdf exec "claude" "$@" # asdf_allow: \' asdf \'\n');
  program(at('mise-file', 'shims', 'claude'), '#!/bin/bash\n# mise generated shim\n\nexec mise x -- claude "$@"\n');
  program(at('volta-bash', 'bin', 'claude'), '#!/bin/bash\nvolta run "$(basename $0)" "$@"');
  return ['volta/bin', 'mise/shims', 'linked-mise/shims', 'asdf/shims', 'asdf-old/shims', 'mise-file/shims', 'volta-bash/bin']
    .map((directory) => at(directory));
}

test('testLookup_VersionManagerShim_RefusedAndLaterRealCliUsed', () => {
  const setup = fixture();
  const directories = shimDirectories(setup);
  for (const directory of directories) {
    assert.deepStrictEqual(lookup(setup, [directory]), REFUSED_SHIM, directory);
    assert.deepStrictEqual(lookup(setup, [directory, setup.globalBin]),
      { executable: setup.globalCli, candidate: setup.globalCli, reasonCode: null }, directory);
  }
  // Inside the project is the stronger reason; not executable is the weaker one.
  const [volta] = directories;
  program(path.join(setup.project, 'bin', 'claude'));
  assert.deepStrictEqual(lookup(setup, [volta, path.join(setup.project, 'bin')]), REFUSED_INSIDE);
  fs.writeFileSync(path.join(setup.outside, 'claude'), '', { mode: 0o644 });
  assert.deepStrictEqual(lookup(setup, [setup.outside, volta]), REFUSED_SHIM);
});

test('testLookup_WindowsVersionManagerShim_Refused', () => {
  const setup = fixture();
  const at = (...parts) => path.join(setup.base, 'windows', ...parts);
  const filler = 'x'.repeat(64);
  program(at('mise-exe', 'claude.exe'), 'MZ' + filler + 'mise generated native shim v1\nmise-shim-version:\n1\n');
  program(at('volta', 'Volta-Shim.exe'), 'MZ');
  link('Volta-Shim.exe', at('volta', 'claude.exe'));
  program(at('mise-link', 'bin', 'mise.exe'), 'MZ');
  link('../bin/mise.exe', at('mise-link', 'shims', 'claude.exe'));
  const win = (directory) => resolveHostExecutable('claude', {
    env: { PATH: directory, PATHEXT: '.COM;.EXE' }, projectRoot: setup.project, platform: 'win32',
  });
  for (const directory of [at('mise-exe'), at('volta'), at('mise-link', 'shims')]) {
    assert.deepStrictEqual(win(directory), REFUSED_SHIM, directory);
  }
  program(at('real', 'claude.exe'), 'MZ' + filler);
  assert.strictEqual(win(at('real')).candidate, path.join(at('real'), 'claude.exe'));
  // The marker of the Windows launcher says nothing on another platform.
  program(at('posix', 'claude'), 'ELF' + filler + 'mise generated native shim v1\n');
  assert.strictEqual(lookup(setup, [at('posix')]).candidate, path.join(at('posix'), 'claude'));
});

test('testLookup_RealCliLayouts_Accepted', () => {
  const setup = fixture();
  const at = (...parts) => path.join(setup.base, 'real', ...parts);
  const accepted = (file, name = 'claude') => {
    const found = lookup(setup, [path.dirname(file)], { name });
    assert.strictEqual(found.candidate, file, file + ': ' + found.reasonCode);
    assert.strictEqual(found.reasonCode, null, file);
  };
  // The installer of Claude Code: a link to the versioned program.
  program(at('home', '.local', 'share', 'claude', 'versions', '2.1.0'), 'ELF');
  link('../share/claude/versions/2.1.0', at('home', '.local', 'bin', 'claude'));
  accepted(at('home', '.local', 'bin', 'claude'));
  // A global npm install, also below the node of nvm or fnm: a link to a script
  // of the package. Its text is not read when it is larger than a shim.
  const cli = '#!/usr/bin/env node\n' + 'x'.repeat(20000) + '\nvolta run x\n# asdf-plugin: x 1\n';
  program(at('nvm', 'versions', 'node', 'v24', 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), cli);
  link('../lib/node_modules/@openai/codex/bin/codex.js', at('nvm', 'versions', 'node', 'v24', 'bin', 'codex'));
  accepted(at('nvm', 'versions', 'node', 'v24', 'bin', 'codex'), 'codex');
  // Homebrew: a link into the Cellar.
  program(at('brew', 'Cellar', 'codex', '1', 'bin', 'codex'), 'ELF');
  link('../Cellar/codex/1/bin/codex', at('brew', 'bin', 'codex'));
  accepted(at('brew', 'bin', 'codex'), 'codex');
  // The directory that mise or asdf installed the CLI into, when it is on PATH.
  program(at('mise', 'installs', 'claude', '2.1.0', 'bin', 'claude'), 'ELF');
  accepted(at('mise', 'installs', 'claude', '2.1.0', 'bin', 'claude'));
  program(at('asdf', 'installs', 'grok', '1', 'bin', 'grok'), '#!/bin/sh\n# installed with asdf exec grok in mind\nexec true\n');
  accepted(at('asdf', 'installs', 'grok', '1', 'bin', 'grok'), 'grok');
  // A wrapper script of the user.
  program(at('wrapper', 'agy'), '#!/bin/sh\nexec /opt/agy/bin/agy "$@"\n');
  accepted(at('wrapper', 'agy'), 'agy');
});

test('testLookup_ShimNamesAndScriptLines_OneRuleWithTheShell', () => {
  const setup = fixture();
  const at = (...parts) => path.join(setup.base, 'rule', ...parts);
  const reason = (directory) => lookup(setup, [directory]).reasonCode;
  const script = (name, body) => path.dirname(program(at(name, 'claude'), body));
  // A link straight at a versioned program of mise.
  program(at('versioned', 'bin', 'mise-2026.12.19'), 'ELF');
  link('../bin/mise-2026.12.19', at('versioned', 'shims', 'claude'));
  // `..` after a linked directory leaves the directory that the link names.
  program(at('tree', 'other'), 'ELF');
  link('other', at('tree', 'mise'));
  link('mise', at('tree', 'stage'));
  link('../stage', at('tree', 'inner', 'claude'));
  link(at('tree', 'inner'), at('linked-directory'));
  const refused = [
    at('versioned', 'shims'),
    at('linked-directory'),
    script('large', '#!/bin/sh\n# asdf-plugin: claude 1\n' + 'x'.repeat(20000) + '\n'),
    script('quoted', '#!/bin/sh\nexec "asdf exec claude"\n'),
    script('bare', '#!/bin/sh\nexec asdf exec claude\n'),
    script('crlf', '#!/bin/sh\r\n# mise generated shim\r\n'),
    script('line-65', '#!/bin/sh\n' + '\n'.repeat(63) + 'volta run x\n'),
  ];
  for (const directory of refused) assert.strictEqual(reason(directory), 'CLI_VERSION_MANAGER_SHIM', directory);
  const accepted = [
    script('myasdf', '#!/bin/sh\nexec myasdf exec claude\n'),
    script('shim-like', '#!/bin/sh\n# mise generated shim-like wrapper\n'),
    script('line-66', '#!/bin/sh\n' + '\n'.repeat(64) + 'volta run x\n'),
    script('past-16k', '#!/bin/sh\n' + 'x'.repeat(16384) + '\n# asdf-plugin: claude 1\n'),
    script('first-line', 'volta run x\n'),
  ];
  for (const directory of accepted) assert.strictEqual(reason(directory), null, directory);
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
  const found = (cwd, projectRoot = cwd) => lookupAfterStart(setup, {
    cwd, entries: [localBin], start: false, options: `{ projectRoot: ${JSON.stringify(projectRoot)} }`,
  })[0];
  const candidate = path.join(localBin, 'claude');
  assert.strictEqual(found(setup.project), candidate);
  assert.strictEqual(found(setup.home, setup.project), candidate);
  // The root that was named is strict, also when it is the home directory.
  assert.strictEqual(found(setup.project, setup.home), null);
});

// A new process that normalizes its PATH as an entry script does, with `argv`
// as its arguments, and then prints the result of one lookup.
function lookupAfterStart(setup, { cwd, argv = [], entries, options = '{}', start = true, PWD }) {
  const source = `const lookup = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'host-executable.js'))});\n`
    + (start ? `lookup.normalizeProcessPath({ argv: ${JSON.stringify(argv)} });\n` : '')
    + `const found = lookup.resolveHostExecutable('claude', ${options});\n`
    + "process.stdout.write(JSON.stringify([found.candidate, found.reasonCode]));\n";
  const res = spawnSync(process.execPath, ['-e', source],
    {
      cwd, encoding: 'utf8', timeout: 60000,
      env: { PATH: entries.join(path.delimiter), HOME: setup.home, ...(PWD === undefined ? {} : { PWD }) },
    });
  assert.strictEqual(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test('testRoots_WorkingDirectorySpelledThroughLinkOfProject_ProjectCounts', () => {
  const setup = fixture();
  fs.mkdirSync(path.join(setup.project, '.git'));
  fs.writeFileSync(path.join(setup.project, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const linked = path.join(setup.project, 'linked');
  link(setup.outside, linked);
  const inside = path.join(setup.project, 'bin');
  // A link outside the project whose way to the CLI goes through the project.
  link(path.join(inside, 'claude'), path.join(setup.base, 'shim', 'claude'));
  const refused = [null, 'CLI_INSIDE_PROJECT'];
  const used = [path.join(inside, 'claude'), null];
  const options = '{ env: process.env }';
  for (const start of [true, false]) {
    const from = (PWD, entries = [inside]) => lookupAfterStart(setup, { cwd: setup.outside, entries, options, start, PWD });
    assert.deepStrictEqual(from(linked), refused, `start=${start}`);
    assert.deepStrictEqual(from(path.join(setup.project, 'bin', '..', 'linked')), refused, `start=${start}`);
    assert.deepStrictEqual(from(linked, [path.join(setup.base, 'shim')]), refused, `start=${start}`);
    // The physical spelling, no PWD, and a PWD that does not name the working directory add nothing.
    for (const PWD of [setup.outside, undefined, setup.project, 'project/linked', path.join(setup.base, 'missing')]) {
      assert.deepStrictEqual(from(PWD), used, `start=${start} PWD=${PWD}`);
    }
  }
  // The PATH that an entry script leaves for every later start follows the same rule.
  const pathAfterStart = (PWD) => {
    const source = `require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'host-executable.js'))})`
      + '.normalizeProcessPath({ argv: [] });\nprocess.stdout.write(process.env.PATH);\n';
    const res = spawnSync(process.execPath, ['-e', source], {
      cwd: setup.outside, encoding: 'utf8', timeout: 60000,
      env: { PATH: [inside, setup.globalBin].join(path.delimiter), HOME: setup.home, PWD },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout;
  };
  assert.strictEqual(pathAfterStart(linked), setup.globalBin);
  assert.strictEqual(pathAfterStart(setup.outside), [inside, setup.globalBin].join(path.delimiter));
  // `..` is read as text: this spelling names the directory, but not through the project.
  const around = path.relative(setup.base, setup.outside);
  assert.deepStrictEqual(lookupAfterStart(setup, {
    cwd: setup.outside, entries: [inside], options, PWD: `${setup.project}/${path.relative(setup.project, setup.base)}/${around}`,
  }), used);
  // The home directory, not named, spelled through a link of the project: the
  // project counts, the home directory does not, and a relative entry says nothing.
  const homeLink = path.join(setup.project, 'home-link');
  link(setup.home, homeLink);
  const localBin = path.join(setup.home, '.local', 'bin');
  link(setup.globalCli, path.join(localBin, 'claude'));
  fs.mkdirSync(path.join(setup.home, 'bin'));
  fs.writeFileSync(path.join(setup.home, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const fromHome = (entries) => lookupAfterStart(setup, { cwd: setup.home, entries, options, PWD: homeLink });
  assert.deepStrictEqual(fromHome([localBin]), [path.join(localBin, 'claude'), null]);
  assert.deepStrictEqual(fromHome([inside]), refused);
  assert.deepStrictEqual(fromHome(['bin']), [null, 'CLI_NOT_FOUND']);
  // The PATH of a started Host CLI follows the same rule.
  const source = `const lookup = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'host-executable.js'))});\n`
    + 'process.stdout.write(lookup.environmentOutsideProject(process.env).PATH);\n';
  const res = spawnSync(process.execPath, ['-e', source], {
    cwd: setup.outside, encoding: 'utf8', env: { PATH: [inside, setup.globalBin].join(path.delimiter), HOME: setup.home, PWD: linked },
  });
  assert.strictEqual(res.stdout, setup.globalBin, res.stderr);
});

function homeWithLocalCli() {
  const setup = fixture();
  const localBin = path.join(setup.home, '.local', 'bin');
  link(setup.globalCli, path.join(localBin, 'claude'));
  return { setup, localBin, candidate: path.join(localBin, 'claude') };
}

test('testRoots_UnnamedRootIsHomeOrAbove_IsNoProject', () => {
  const { setup, localBin, candidate } = homeWithLocalCli();
  const entries = [localBin];
  assert.deepStrictEqual(lookupAfterStart(setup, { cwd: setup.home, entries }), [candidate, null]);
  assert.deepStrictEqual(lookupAfterStart(setup, { cwd: setup.base, entries }), [candidate, null]);
  // A command passes its default root, the working directory, to the lookup.
  assert.deepStrictEqual(lookupAfterStart(setup, {
    cwd: setup.home, entries, options: '{ projectRoot: process.cwd() }',
  }), [candidate, null]);
  // An option that names another directory does not name the home directory.
  assert.deepStrictEqual(lookupAfterStart(setup, {
    cwd: setup.home, argv: ['--project-root', setup.outside], entries,
  }), [candidate, null]);
  // A dotfiles repository in the home directory changes nothing.
  fs.mkdirSync(path.join(setup.home, '.git'));
  assert.deepStrictEqual(lookupAfterStart(setup, { cwd: setup.home, entries }), [candidate, null]);
  // An ordinary directory below the home directory is a project as before.
  assert.deepStrictEqual(lookupAfterStart(setup, { cwd: path.join(setup.home, '.local'), entries }), [null, 'CLI_INSIDE_PROJECT']);
});

test('testRoots_UnnamedHomeWithRelativePathEntry_NotFoundAndNoProjectNamed', () => {
  const { setup } = homeWithLocalCli();
  fs.mkdirSync(path.join(setup.home, 'bin'));
  fs.writeFileSync(path.join(setup.home, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  for (const entries of [['bin'], ['']]) {
    assert.deepStrictEqual(lookupAfterStart(setup, { cwd: setup.home, entries }), [null, 'CLI_NOT_FOUND']);
  }
});

test('testRoots_HomeNamedOrStartUnknown_StaysStrict', () => {
  const { setup, localBin } = homeWithLocalCli();
  const entries = [localBin];
  const refused = [null, 'CLI_INSIDE_PROJECT'];
  const missing = path.join(setup.base, 'missing');
  const cases = {
    'option with the working directory': { cwd: setup.home, argv: ['--project-root', '.'] },
    'option with the path': { cwd: setup.home, argv: ['--project-root', setup.home] },
    'option=value': { cwd: setup.home, argv: [`--project-root=${setup.home}`] },
    'workspace option': { cwd: setup.home, argv: ['--workspace', setup.home] },
    'a second option': { cwd: setup.home, argv: ['--project-root', setup.outside, '--workspace', '.'] },
    'a second option after the working directory': { cwd: setup.home, argv: ['--project-root', '.', '--workspace', setup.outside] },
    'a named directory that cannot be resolved': { cwd: setup.home, argv: ['--project-root', missing] },
    'no entry script recorded the start': { cwd: setup.home, start: false },
    'root above home that is named': { cwd: setup.base, argv: ['--project-root', '.'] },
    'root that is not the working directory': {
      cwd: setup.outside, options: `{ projectRoot: ${JSON.stringify(setup.home)} }`,
    },
  };
  for (const [name, options] of Object.entries(cases)) {
    assert.deepStrictEqual(lookupAfterStart(setup, { entries, ...options }), refused, name);
  }
});

// `check-duplicate-discovery --home <dir>` gives the lookup a home inside the repository.
test('testRoots_RepositoryAboveAHomeThatOnlyTheLookupGets_StaysAProject', () => {
  const setup = fixture();
  const home = path.join(setup.project, '.tmp-home');
  const linkBin = path.join(setup.outside, 'link-bin');
  const projectCli = path.join(setup.project, 'tools', 'claude');
  for (const directory of [home, path.dirname(projectCli)]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(projectCli, '#!/bin/sh\n', { mode: 0o755 });
  link(projectCli, path.join(linkBin, 'claude'));
  const options = `{ env: { ...process.env, HOME: ${JSON.stringify(home)} } }`;
  const refused = [null, 'CLI_INSIDE_PROJECT'];
  assert.deepStrictEqual(lookupAfterStart(setup, { cwd: setup.project, entries: [linkBin], options }), refused);
  // Below the top, only the repository around the start holds the CLI.
  fs.mkdirSync(path.join(setup.project, '.git'));
  const below = path.join(setup.project, 'src');
  fs.mkdirSync(below);
  assert.deepStrictEqual(lookupAfterStart(setup, { cwd: below, entries: [linkBin], options }), refused);
  assert.deepStrictEqual(lookupAfterStart(setup, {
    cwd: setup.outside, entries: [linkBin], options: options.replace('{ env:', `{ projectRoot: ${JSON.stringify(below)}, env:`),
  }), refused);
});

test('testRoots_RepositoryAtTheHomeOfTheProcessAndALookupHomeInside_IsNoProject', () => {
  const { setup, localBin, candidate } = homeWithLocalCli();
  fs.mkdirSync(path.join(setup.home, '.git'));
  const home = path.join(setup.home, '.tmp-home');
  fs.mkdirSync(home);
  assert.deepStrictEqual(lookupAfterStart(setup, {
    cwd: setup.project, entries: [localBin], options: `{ env: { ...process.env, HOME: ${JSON.stringify(home)} } }`,
  }), [candidate, null]);
});

test('testRoots_HomeThatDoesNotExist_FreesNoDirectory', () => {
  const setup = fixture();
  const inside = path.join(setup.project, 'bin');
  fs.writeFileSync(path.join(inside, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  for (const home of [path.join(setup.base, 'missing', 'home'), 'missing', path.join('missing', 'home')]) {
    assert.deepStrictEqual(lookupAfterStart(setup, {
      cwd: setup.project, entries: [inside], start: false, options: `(process.env.HOME = ${JSON.stringify(home)}, { env: process.env })`,
    }), [null, 'CLI_INSIDE_PROJECT'], home);
    assert.deepStrictEqual(lookupAfterStart(setup, {
      cwd: setup.project, entries: [inside], options: `(process.env.HOME = ${JSON.stringify(home)}, { env: { ...process.env, PATH: ${JSON.stringify(inside)} } })`,
    }), [null, 'CLI_INSIDE_PROJECT'], home);
  }
});

test('testRoots_DirectoryAboveOnlyOneOfTheTwoHomes_StaysAProject', () => {
  const { base } = fixture();
  const cases = {
    'the home of the process does not exist': { root: 'a', processHome: 'a/gone', lookupHome: 'a/u' },
    'the home of the process is a link': { root: 'c/home', processHome: 'c/home/u', lookupHome: 'c/data/u/sub' },
  };
  fs.mkdirSync(path.join(base, 'a', 'u'), { recursive: true });
  fs.mkdirSync(path.join(base, 'c', 'data', 'u', 'sub'), { recursive: true });
  link(path.join(base, 'c', 'data', 'u'), path.join(base, 'c', 'home', 'u'));
  for (const [name, { root, processHome, lookupHome }] of Object.entries(cases)) {
    const bin = path.join(base, root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
    assert.deepStrictEqual(lookupAfterStart({ home: path.join(base, processHome) }, {
      cwd: path.join(base, root), entries: [bin],
      options: `{ env: { PATH: ${JSON.stringify(bin)}, HOME: ${JSON.stringify(path.join(base, lookupHome))} } }`,
    }), [null, 'CLI_INSIDE_PROJECT'], name);
  }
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
