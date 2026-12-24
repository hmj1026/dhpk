'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sha256Hex } = require('../lib/content-fingerprint');
const { parseNumstat } = require('../lib/simplification-pass');

const HELP = `usage: node scripts/maintainer/delivery-run.js verify --root <worktree> --evidence <dir> [--head <40-hex sha>] --assigned-file <path> [--assigned-file <path> ...]
       node scripts/maintainer/delivery-run.js merge --repo <owner/name> --pr <number> --head <40-hex sha> --evidence <dir> --reviewers <a,b>

Use an existing evidence directory. Merge requires local.log and review-r1.md.
Exit status: 0 success, 1 failed step, 2 invalid or missing input.`;

/** @param {string[]} argv */
function options(argv) {
  const [action, ...args] = argv;
  if (action !== 'verify' && action !== 'merge') throw new Error('expected verify or merge');
  const required = action === 'verify' ? ['--root', '--assigned-file'] : ['--repo', '--pr', '--head', '--reviewers'];
  const values = /** @type {Record<string, string>} */ ({});
  const assigned = [];
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (key !== '--evidence' && key !== '--head' && !required.includes(key)) throw new Error('unknown option ' + key);
    if (!value || value.startsWith('--')) throw new Error('missing value for ' + key);
    if (key === '--assigned-file') assigned.push(value);
    else if (values[key]) throw new Error('duplicate ' + key);
    values[key] = value;
  }
  for (const key of [...required, '--evidence']) {
    if (!values[key]) throw new Error('missing ' + key);
  }
  if (values['--head'] && !/^[a-f0-9]{40}$/i.test(values['--head'])) throw new Error('invalid --head');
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
  return { action, root, evidence, assigned, values };
}

/** @param {ReturnType<typeof options>} opts */
function run({ action, root, evidence, assigned, values }) {
  const env = { DHPK_TEST_JOBS: '2', DHPK_TEST_TIMEOUT_MS: '480000', ...process.env };
  let step = '';
  let log = '';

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
    const changed = git('assigned', 'diff', '--name-only', '--no-renames', '-z', 'origin/develop...HEAD')
      .split('\0').filter(Boolean);
    const expected = new Set(assigned);
    if (changed.length !== expected.size || changed.some(file => !expected.has(file))) {
      throw new Error('changed files differ from assignment ' + JSON.stringify(assigned));
    }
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
            fs.appendFileSync(log, `\nNOTICE: Journey contract: line required in PR body for: ${names}\n`);
          }
        }
      }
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
    execute('prepare', process.execPath, ['-e',
      "require('./tests/_lib/on-demand-prebuild.js').ensureOnDemandPackages(process.cwd(), process.env)"]);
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
    console.log('VERDICT: PASS | ' + evidence);
  } catch (error) {
    try {
      fs.appendFileSync(log, '\n' + String(error) + '\n');
    } catch {
      console.error(String(error));
    }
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
