'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sha256Hex } = require('../lib/content-fingerprint');
const { GENERATED_PATHS, parseNumstat, simplificationPassRequired } = require('../lib/simplification-pass');
const { effectiveBrief, keyInterfacePaths } = require('./check-agent-brief');

const HELP = `usage: node scripts/maintainer/delivery-run.js verify --root <worktree> --repo <owner/name> --issue <n> --evidence <dir> [--head <40-hex sha>] [--extra-file <path>=<reason> ...]
       node scripts/maintainer/delivery-run.js merge --repo <owner/name> --pr <number> --head <40-hex sha> --evidence <dir> --reviewers <a,b>

Use an existing evidence directory. Merge requires local.log and review-r1.md.
When the gate asks for a Simplification Pass, the Simplification Pass report is simplify.md there.
Verify fails on a changed file that the issue's trusted Agent Brief does not name under Key interfaces
(a path ending in "/" covers the files below it, and a root file is written as ./NAME; changelog.d/,
generated paths, managed skill resource copies and their manifests need no name).
Name such a file in a brief correction, or pass --extra-file; verify records it in <evidence>/scope.json.
Exit status: 0 success, 1 failed step, 2 invalid or missing input.`;

// The manifests that declare the managed skill resource copies; the second one lists the copies.
const RESOURCE_MAP = 'manifests/skill-resources.json';
const RESOURCE_LEDGER = 'manifests/skill-resource-copies.json';

/**
 * The generated skill resource files: both manifests, each copy that the ledger of the worktree
 * lists, and each copy of the base ledger that the worktree no longer has.
 * @param {string} root @param {string} baseSha the merge base that the changed list starts from
 */
function skillResourceFiles(root, baseSha) {
  const copiesOf = (/** @type {string} */ ledger) => Object.keys(JSON.parse(ledger).files);
  const ledger = path.join(root, RESOURCE_LEDGER);
  const managed = fs.existsSync(ledger) ? copiesOf(fs.readFileSync(ledger, 'utf8')) : [];
  const base = spawnSync('git', ['show', baseSha + ':' + RESOURCE_LEDGER], { cwd: root, encoding: 'utf8' });
  const removed = base.status === 0 ? copiesOf(base.stdout).filter(file => !fs.existsSync(path.join(root, file))) : [];
  return new Set([RESOURCE_MAP, RESOURCE_LEDGER, ...managed, ...removed]);
}

/** @param {Map<string, string>} extra @param {string} value */
function addExtraFile(extra, value) {
  const at = value.indexOf('=');
  const reason = value.slice(at + 1).trim();
  if (at < 1 || !reason) throw new Error('--extra-file needs <path>=<reason>');
  const file = path.posix.normalize(value.slice(0, at));
  if (path.posix.isAbsolute(file) || file === '.' || file === '..' || file.startsWith('../')) {
    throw new Error('--extra-file path is not inside the repository: ' + file);
  }
  if (extra.has(file)) throw new Error('duplicate --extra-file ' + file);
  extra.set(file, reason);
}

/** @param {string} entry @param {string} file */
function covers(entry, file) {
  return entry === file || (entry.endsWith('/') && file.startsWith(entry));
}

/**
 * Judge the changed files by the Agent Brief scope; returns the lines to print with the verdict.
 * @param {string[]} changed @param {Record<string, string>} values @param {Map<string, string>} extra @param {string} evidence
 * @param {Set<string>} resources generated skill resource files
 */
function checkScope(changed, values, extra, evidence, resources) {
  const named = keyInterfacePaths(effectiveBrief(values['--repo'], values['--issue']));
  const isNamed = file => named.some(entry => covers(entry, file));
  const outside = changed.filter(file => !isNamed(file) && !extra.has(file) && !resources.has(file) &&
    !file.startsWith('changelog.d/') && !GENERATED_PATHS.some(pattern => pattern.test(file)));
  if (outside.length) {
    throw new Error('changed files outside the Agent Brief scope: ' + outside.join(', ') +
      '; name them under Key interfaces in a brief correction (write a root file as ./NAME),' +
      ' or pass --extra-file <path>=<reason>');
  }
  const unneeded = [...extra.keys()].filter(file => !changed.includes(file) || isNamed(file));
  if (unneeded.length) {
    throw new Error('--extra-file is not changed or is already in the Agent Brief: ' + unneeded.join(', '));
  }
  const extraFiles = [...extra].map(([file, reason]) => ({ path: file, reason }));
  fs.writeFileSync(path.join(evidence, 'scope.json'), JSON.stringify({ issue: Number(values['--issue']), extraFiles }));
  return [
    ...extraFiles.map(file => `extra file: ${file.path} (${file.reason})`),
    ...named.filter(entry => !changed.some(file => covers(entry, file))).map(entry => 'named but not changed: ' + entry),
  ];
}

/** @param {string[]} argv */
function options(argv) {
  const [action, ...args] = argv;
  if (action !== 'verify' && action !== 'merge') throw new Error('expected verify or merge');
  const required = action === 'verify' ? ['--root', '--repo', '--issue'] : ['--repo', '--pr', '--head', '--reviewers'];
  const allowed = [...required, '--evidence', '--head', ...(action === 'verify' ? ['--extra-file'] : [])];
  const values = /** @type {Record<string, string>} */ ({});
  const extra = /** @type {Map<string, string>} */ (new Map());
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!allowed.includes(key)) throw new Error('unknown option ' + key);
    if (!value || value.startsWith('--')) throw new Error('missing value for ' + key);
    if (key === '--extra-file') addExtraFile(extra, value);
    else if (values[key]) throw new Error('duplicate ' + key);
    else values[key] = value;
  }
  for (const key of [...required, '--evidence']) {
    if (!values[key]) throw new Error('missing ' + key);
  }
  if (values['--head'] && !/^[a-f0-9]{40}$/i.test(values['--head'])) throw new Error('invalid --head');
  if (action === 'verify') {
    if (!/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(values['--repo'])) throw new Error('invalid --repo');
    if (!/^[1-9]\d*$/.test(values['--issue'])) throw new Error('invalid --issue');
  }
  let root = path.resolve(values['--root'] || '.');
  const evidence = path.resolve(values['--evidence']);
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error('missing --root ' + root);
  if (!fs.statSync(evidence, { throwIfNoEntry: false })?.isDirectory()) throw new Error('missing --evidence ' + evidence);
  if (action === 'merge') {
    if (!/^[1-9]\d*$/.test(values['--pr'])) throw new Error('invalid --pr');
    const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (top.status !== 0) throw new Error('merge requires a Git checkout');
    root = top.stdout.trimEnd();
    for (const file of ['local.log', 'review-r1.md']) {
      const input = path.join(evidence, file);
      if (!fs.statSync(input, { throwIfNoEntry: false })?.isFile()) throw new Error('missing ' + input);
    }
  }
  return { action, root, evidence, extra, values };
}

/** @param {ReturnType<typeof options>} opts */
function run({ action, root, evidence, extra, values }) {
  const env = { DHPK_TEST_JOBS: '2', DHPK_TEST_TIMEOUT_MS: '480000', ...process.env };
  let step = '';
  let log = '';
  let notes = /** @type {string[]} */ ([]);

  /** @param {string} name @param {string} cmd @param {string[]} args */
  function execute(name, cmd, args) {
    step = name;
    log = path.join(evidence, step + '.log');
    const fd = fs.openSync(log, 'w');
    try {
      const result = spawnSync(cmd, args, { cwd: root, env, stdio: ['ignore', fd, fd] });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(cmd + ' failed: ' + (result.signal || result.status));
    } finally {
      fs.closeSync(fd);
    }
  }

  /** @param {string} name @param {string[]} args */
  function git(name, ...args) {
    execute(name, 'git', args);
    return fs.readFileSync(log, 'utf8').trimEnd();
  }

  function clean() {
    if (git('clean', 'status', '--porcelain')) throw new Error('dirty worktree');
  }

  function verify() {
    clean();
    const headSha = git('head', 'rev-parse', 'HEAD');
    if (values['--head'] && values['--head'].toLowerCase() !== headSha) {
      throw new Error('HEAD differs from reported ' + values['--head']);
    }
    const baseSha = git('base', 'merge-base', 'origin/develop', 'HEAD');
    // The last step before the scope check: a scope failure is reported under it.
    const changed = git('assigned', 'diff', '--name-only', '--no-renames', '-z', 'origin/develop...HEAD')
      .split('\0').filter(Boolean);
    notes = checkScope(changed, values, extra, evidence, skillResourceFiles(root, baseSha));
    const journeysPath = path.join(root, 'scripts/maintainer/journeys.json');
    if (fs.statSync(journeysPath, { throwIfNoEntry: false })?.isFile()) {
      const journeys = JSON.parse(fs.readFileSync(journeysPath, 'utf8'));
      const suites = Array.isArray(journeys) ? journeys.flatMap(entry => Array.isArray(entry?.suites) ? entry.suites : []) : [];
      if (suites.length && changed.some(file => suites.includes(file))) {
        const raw = git('journey', 'diff', '--numstat', '-z', '--no-renames', 'origin/develop...HEAD', '--', ...suites);
        const touched = parseNumstat(raw).filter(entry => suites.includes(entry.path) && (entry.deleted || entry.binary));
        if (touched.length) {
          const names = touched.map(entry => entry.path).join(', ');
          const prBodyPath = path.join(evidence, 'pr-body.md');
          if (fs.statSync(prBodyPath, { throwIfNoEntry: false })?.isFile()) {
            const body = fs.readFileSync(prBodyPath, 'utf8');
            if (!/^Journey contract:[^\S\r\n]*\S/m.test(body)) {
              throw new Error('Add a non-empty Journey contract: line to pr-body.md for changes to existing owner suite lines: ' + names);
            }
          } else {
            notes.push('NOTICE: the gate requires a non-empty Journey contract: line in the PR body for changes to existing owner suite lines: ' + names);
          }
        }
      }
    }
    const size = parseNumstat(git('size', 'diff', '--numstat', '-z', '--find-renames', 'origin/develop...HEAD'));
    if (simplificationPassRequired(size).required) {
      notes.push('NOTICE: the gate requires a Simplification Pass for this diff unless the PR is Brief-exempt; run skills/code-simplify and save its report as '
        + path.join(evidence, 'simplify.md'));
    }
    const files = Object.fromEntries(changed.map(file => {
      const target = path.join(root, file);
      return [file, fs.existsSync(target) ? sha256Hex(fs.readFileSync(target)) : null];
    }));
    const receipt = path.join(evidence, 'receipt.json');
    fs.writeFileSync(receipt, JSON.stringify({ status: 'DONE', headSha, files }));
    clean();

    execute('related', process.execPath, ['scripts/maintainer/related-tests.js', '--base', 'origin/develop']);
    const tests = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    if (!tests.length) throw new Error('no related tests');
    execute('local', process.execPath, ['scripts/cli-dispatch/verify-handoff.js', '--root', root, '--handoff', receipt,
      ...changed.flatMap(file => ['--assigned-file', file]), '--require-committed', '--',
      process.execPath, 'tests/run-all.js', ...tests]);
    execute('validate', 'npm', ['run', 'validate']);
    execute('generated', 'npm', ['run', 'check:generated']);
  }

  function merge() {
    if (git('branch', 'branch', '--show-current') !== 'develop') throw new Error('expected develop');
    clean();
    execute('pull', 'git', ['pull', '--ff-only', 'origin', 'develop']);
    if (git('level', 'rev-list', '--count', 'origin/develop...HEAD') !== '0') throw new Error('develop differs from origin');
    execute('fetch', 'git', ['fetch', 'origin', 'pull/' + values['--pr'] + '/head']);
    const gate = ['scripts/maintainer/delivery-gate.js', '--repo', values['--repo'], '--pr', values['--pr'], '--head', values['--head']];
    execute('write', process.execPath, [...gate, '--write-evidence', evidence, '--reviewers', values['--reviewers'], '--scope', 'related']);
    const check = [...gate, '--evidence', path.join(evidence, 'evidence.json')];
    execute('gate', process.execPath, check);
    execute('execute', process.execPath, [...check, '--execute']);
  }

  try {
    if (action === 'verify') verify();
    else merge();
    for (const note of notes) console.log(note);
    console.log('VERDICT: PASS | ' + evidence);
  } catch (error) {
    try {
      fs.appendFileSync(log, '\n' + String(error) + '\n');
    } catch {
      console.error(String(error));
    }
    for (const note of notes) console.log(note);
    console.log('VERDICT: FAIL | ' + step + ' | ' + log);
    process.exitCode = 1;
  }
}

try {
  if (process.argv[2] === '--help') console.log(HELP);
  else run(options(process.argv.slice(2)));
} catch (error) {
  console.error(String(error));
  process.exitCode = 2;
}
