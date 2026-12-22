'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { runHook } = require('./_lib/hookharness');

const packages = ['dhpk-cursor', 'dhpk-agent'];
const version = '1.2.3';

function writeVersion(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'version'), version);
}

function check(home, command, failure, target) {
  const local = join(home, '.cursor/plugins/local');
  const dist = join(home, 'dist/on-demand');
  const backup = join(home, '.cursor/dhpk-backup/before-' + version);
  for (const name of packages) {
    writeVersion(join(local, name), 'old');
    writeVersion(join(dist, name), version);
    const archive = join(dist, name + '-' + version + '.tar.gz');
    if (name === target && failure === 'missing') continue;
    execFileSync('tar', ['-czf', archive, '-C', dist, name]);
    if (name === target && failure === 'corrupt') fs.writeFileSync(archive, 'broken');
    if (name === target && failure === 'collision') writeVersion(join(backup, name), 'saved');
  }
  const env = { HOME: home, PATH: process.env.PATH };
  if (!failure) {
    const guard = runHook('pre-bash-guard.sh', {
      cwd: home, env, payload: { tool_name: 'Bash', tool_input: { command } },
    });
    assert.equal(guard.status, 0, guard.stderr);
  }
  const result = spawnSync('bash', ['-c', command], { cwd: home, env, encoding: 'utf8' });
  assert.ok(Number.isInteger(result.status));
  assert.equal(result.status === 0, !failure, result.stderr);
  for (const name of packages) {
    assert.equal(fs.readFileSync(join(local, name, 'version'), 'utf8'), failure ? 'old' : version);
    assert.ok(!fs.existsSync(join(local, name, name)));
    if (!failure) assert.equal(fs.readFileSync(join(backup, name, 'version'), 'utf8'), 'old');
  }
}

for (const file of ['platform-installation.md', 'platform-installation.zh-TW.md']) {
  const doc = fs.readFileSync(join(__dirname, '../docs', file), 'utf8');
  const section = doc.split('<a id="cursor-local-package-upgrade"></a>')[1];
  assert.ok(section, file + ' missing upgrade section');
  const block = section.split(/^## /m)[0].match(/```bash\n([\s\S]*?)\n```/)[1];
  assert.equal(block.split('\n')[0], 'version=X.Y.Z &&', file);
  for (const failure of [null, 'unreplaced', 'missing', 'corrupt', 'collision']) {
    const command = failure === 'unreplaced' ? block : block.replace('X.Y.Z', version);
    for (const target of failure && failure !== 'unreplaced' ? packages : [null]) {
      test([file, failure || 'upgrade and guard', target].filter(Boolean).join(' '), () => {
        const home = fs.mkdtempSync(join(os.tmpdir(), 'cursor-upgrade-'));
        try {
          check(home, command, failure, target);
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });
    }
  }
}

run('cursor-local-upgrade-docs');
