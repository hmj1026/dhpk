'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const cli = path.resolve(__dirname, '../scripts/maintainer/delivery-run.js');
const tests = ['select', 'prepare', 'handoff', 'a.test.js'];

const template = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-template-'));

function repository(directory) {
  const cwd = path.join(directory, 'repo');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  function write(file, body) {
    const dest = path.resolve(cwd, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body, { mode: 0o755 });
  }
  return { cwd, git, write };
}

function setup() {
  const { cwd, git, write } = repository(template);
  const stub = "#!/usr/bin/env node\nconst args = process.argv;\n" +
    "function record(step) { require('fs').appendFileSync(process.env.TRACE, step+'\\n'); if(step === process.env.STOP_AT) process.exit(1); }\n";
  write('scripts/maintainer/related-tests.js', stub + "record('select'); if(process.env.STOP_AT !== 'empty') console.log('a.test.js')");
  write('tests/_lib/on-demand-prebuild.js', stub + "exports.ensureOnDemandPackages = () => record('prepare')");
  write('scripts/cli-dispatch/verify-handoff.js', stub +
    "record('handoff'); const receipt = require(args[args.indexOf('--handoff')+1]);" +
    "require('assert')(args.includes('--require-committed') && receipt.files.old === null);" +
    "const [cmd,...files] = args.slice(args.indexOf('--')+1);" +
    "process.exit(require('child_process').spawnSync(cmd, files, {stdio:'inherit'}).status ?? 1)");
  write('tests/run-all.js', stub + "record(args.slice(2).join(' ')); console.log('PASS: 1/1 test file(s) passed')");
  write('../npm', stub + 'record(args[3])');
  write('scripts/maintainer/delivery-gate.js', stub +
    "if(process.env.STOP_AT === 'pull') require('assert')(require('fs').existsSync('new file'));" +
    "record(args.includes('--write-evidence') ? 'write-' + args[args.indexOf('--scope')+1] : args.includes('--execute') ? 'execute' : 'gate')");
  write('old', 'base');
  git('init', '-qb', 'develop');
  function commit() {
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
  }
  commit();
  git('remote', 'add', 'origin', '.');
  git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
  git('checkout', '-qb', 'feature');
  fs.unlinkSync(path.join(cwd, 'old'));
  write('new file', 'content');
  commit();
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/pull/1/head', head);
  return head;
}

let head;
function scenario(action, name, failure, calls) {
  test(action + ' ' + name, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-run-'));
    try {
      const { cwd, git, write } = repository(tmp);
      const trace = path.join(tmp, 'trace');
      fs.cpSync(template, tmp, { recursive: true });
      write(trace, '');
      if (name === 'fetch') git('update-ref', '-d', 'refs/pull/1/head');
      if (name === 'stale') {
        write('new file', 'other content');
        git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'later');
      }
      if (name === 'ahead' || name === 'pull') {
        git('clone', '-q', '--mirror', '.', '../origin');
        git('remote', 'set-url', 'origin', '../origin');
        if (name === 'ahead') git('branch', '-f', 'develop', head);
        else git('--git-dir=../origin', 'update-ref', 'refs/heads/develop', head);
      }
      if (action === 'merge' && name !== 'branch') git('checkout', '-q', 'develop');
      if (action === 'merge') {
        for (const file of ['local.log', 'review-r1.md']) {
          if (name !== file) write(path.join(tmp, file), 'fixture');
        }
      }
      if (name === 'dirty') write('dirty', '');
      const assigned = name === 'missing' ? ['old'] : ['old', 'new file', ...(name === 'extra' ? ['extra'] : [])];
      const args = action === 'verify' ? ['--root', cwd, ...assigned.flatMap(file => ['--assigned-file', file])]
        : ['--repo', 'a/b', '--pr', '1', '--head', head, '--reviewers', 'a,b'];
      const evidence = name === 'visible' ? path.join(cwd, 'evidence') : tmp;
      if (name === 'visible') {
        fs.mkdirSync(evidence);
        write('.git/info/exclude', 'evidence/*.log\n');
      }
      const pin = name === 'stale' || name === 'pass' && action === 'verify' ? ['--head', head] : name === 'invalid' ? ['--head', 'bad'] : [];
      const result = spawnSync(process.execPath, [cli, action, ...args, ...pin, '--evidence', evidence], {
        cwd: name === 'outside' ? tmp : name === 'subdir' ? path.join(cwd, 'tests') : cwd, encoding: 'utf8',
        env: { ...process.env, PATH: tmp + path.delimiter + process.env.PATH, TRACE: trace, STOP_AT: name },
      });
      if (['outside', 'invalid', 'local.log', 'review-r1.md'].includes(name)) {
        assert.strictEqual(result.status, 2, result.stderr);
        assert.ok(result.stderr.includes(failure), result.stderr);
        if (name === 'invalid') assert.match(result.stderr, /invalid/);
        assert.strictEqual(fs.existsSync(path.join(tmp, 'branch.log')), false);
        assert.strictEqual(fs.readFileSync(trace, 'utf8'), '');
        return;
      }
      assert.strictEqual(result.status, failure ? 1 : 0, result.stderr);
      const log = path.join(evidence, failure + '.log');
      assert.strictEqual(result.stdout.trim().split('\n').at(-1), failure
        ? 'VERDICT: FAIL | ' + failure + ' | ' + log : 'VERDICT: PASS | ' + tmp);
      if (failure) assert.ok(fs.existsSync(log));
      assert.deepStrictEqual(fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean), calls);
      if (!failure && action === 'verify') {
        assert.strictEqual(fs.readFileSync(path.join(tmp, 'local.log'), 'utf8').trim(), 'PASS: 1/1 test file(s) passed');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

scenario('verify', 'pass', '', [...tests, 'validate', 'check:generated']);
scenario('verify', 'dirty', 'clean', []);
scenario('verify', 'missing', 'assigned', []);
scenario('verify', 'extra', 'assigned', []);
scenario('verify', 'empty', 'related', ['select']);
scenario('verify', 'a.test.js', 'local', tests);
scenario('verify', 'validate', 'validate', [...tests, 'validate']);
scenario('merge', 'branch', 'branch', []);
scenario('merge', 'gate', 'gate', ['write-related', 'gate']);
scenario('merge', 'pass', '', ['write-related', 'gate', 'execute']);
scenario('verify', 'stale', 'head', []);
scenario('verify', 'invalid', '--head', []);
scenario('verify', 'visible', 'clean', []);
scenario('merge', 'dirty', 'clean', []);
scenario('merge', 'ahead', 'level', []);
scenario('merge', 'pull', '', ['write-related', 'gate', 'execute']);
scenario('merge', 'fetch', 'fetch', []);
scenario('merge', 'subdir', '', ['write-related', 'gate', 'execute']);
scenario('merge', 'outside', 'Git', []);
scenario('merge', 'local.log', 'local.log', []);
scenario('merge', 'review-r1.md', 'review-r1.md', []);

test('help lists actions and exit statuses', () => {
  const result = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0);
  assert.match(result.stdout, /verify .*--head/);
  assert.match(result.stdout, /merge .*--reviewers/);
  assert.match(result.stdout, /exit.*0.*1.*2/is);
});

test('missing option stops before steps', () => {
  const result = spawnSync(process.execPath, [cli, 'verify', '--evidence', __dirname], { encoding: 'utf8' });
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /--root/);
});

test('verify blocks before tests when pr-body.md omits Journey contract for edited owner suite', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-journey-'));
  try {
    const { cwd, git, write } = repository(tmp);
    const trace = path.join(tmp, 'trace');
    fs.writeFileSync(trace, '');
    const stub = "#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.TRACE, 'ran\\n');\n";
    write('scripts/maintainer/related-tests.js', stub + "console.log('tests/owner.test.js')");
    write('tests/_lib/on-demand-prebuild.js', "exports.ensureOnDemandPackages = () => {};");
    write('scripts/cli-dispatch/verify-handoff.js', "process.exit(0)");
    write('tests/run-all.js', "console.log('PASS: 1/1 test file(s) passed')");
    write('../npm', "#!/usr/bin/env node\nprocess.exit(0)\n");
    write('scripts/maintainer/journeys.json', JSON.stringify([{
      id: 'owner', contract: 'c', command: 'cmd', does_not_prove: 'x', suites: ['tests/owner.test.js'],
    }]));
    write('tests/owner.test.js', 'line1\nline2\n');
    git('init', '-qb', 'develop');
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
    git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
    git('checkout', '-qb', 'fix/1-owner');
    write('tests/owner.test.js', 'line1\nline2-edited\n');
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'edit owner suite');
    const evidence = path.join(tmp, 'ev');
    fs.mkdirSync(evidence);
    const prBody = path.join(evidence, 'pr-body.md');
    fs.writeFileSync(prBody, 'Closes #1\n');
    const runVerify = () => spawnSync(process.execPath, [
      cli, 'verify', '--root', cwd, '--evidence', evidence, '--assigned-file', 'tests/owner.test.js',
    ], {
      cwd, encoding: 'utf8',
      env: { ...process.env, PATH: tmp + path.delimiter + process.env.PATH, TRACE: trace },
    });
    const blocked = runVerify();
    assert.strictEqual(blocked.status, 1);
    assert.match(blocked.stdout, /VERDICT: FAIL \| journey \|/);
    assert.match(fs.readFileSync(path.join(evidence, 'journey.log'), 'utf8'), /Journey contract:/);
    assert.strictEqual(fs.readFileSync(trace, 'utf8'), '');
    fs.writeFileSync(prBody, 'Journey contract: owner — updated expected line.\n\nCloses #1\n');
    const ok = runVerify();
    assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /VERDICT: PASS \|/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function main() {
  try {
    head = setup();
    await run('maintainer-delivery-run');
  } finally {
    fs.rmSync(template, { recursive: true, force: true });
  }
}
main();
