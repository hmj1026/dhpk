'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const cli = path.resolve(__dirname, '../scripts/maintainer/delivery-run.js');
const tests = ['select', 'prepare', 'handoff', 'a.test.js'];

function scenario(action, name, failure, calls) {
  test(action + ' ' + name, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-run-'));
    try {
      const cwd = path.join(tmp, 'repo');
      const trace = path.join(tmp, 'trace');
      const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      function write(file, body) {
        const dest = path.resolve(cwd, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, body, { mode: 0o755 });
      }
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
        "record(args.includes('--write-evidence') ? 'write-' + args[args.indexOf('--scope')+1] : args.includes('--execute') ? 'execute' : 'gate')");
      write('old', 'base');
      write(trace, '');
      git('init', '-qb', 'develop');
      function commit() {
        git('add', '-A');
        git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
      }
      commit();
      git('remote', 'add', 'origin', cwd);
      git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
      git('checkout', '-qb', 'feature');
      fs.unlinkSync(path.join(cwd, 'old'));
      write('new file', 'content');
      commit();
      const head = git('rev-parse', 'HEAD');
      git('update-ref', 'refs/pull/1/head', head);
      if (action === 'merge' && name !== 'branch') git('checkout', '-q', 'develop');
      if (name === 'dirty') write('dirty', '');
      const assigned = name === 'missing' ? ['old'] : ['old', 'new file', ...(name === 'extra' ? ['extra'] : [])];
      const args = action === 'verify' ? ['--root', cwd, ...assigned.flatMap(file => ['--assigned-file', file])]
        : ['--repo', 'a/b', '--pr', '1', '--head', head, '--reviewers', 'a,b'];
      const result = spawnSync(process.execPath, [cli, action, ...args, '--evidence', tmp], {
        cwd, encoding: 'utf8',
        env: { ...process.env, PATH: tmp + path.delimiter + process.env.PATH, TRACE: trace, STOP_AT: name },
      });
      assert.strictEqual(result.status, failure ? 1 : 0, result.stderr);
      const log = path.join(tmp, failure + '.log');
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

test('missing option stops before steps', () => {
  const result = spawnSync(process.execPath, [cli, 'verify', '--evidence', __dirname], { encoding: 'utf8' });
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /--root/);
});

run('maintainer-delivery-run');
