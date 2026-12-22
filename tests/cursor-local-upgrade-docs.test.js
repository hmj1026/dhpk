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

function upgrade(home, command, success, checkGuard) {
  const env = { HOME: home, PATH: process.env.PATH };
  if (checkGuard) {
    const guard = runHook('pre-bash-guard.sh', {
      cwd: home, env, payload: { tool_name: 'Bash', tool_input: { command } },
    });
    assert.equal(guard.status, 0, guard.stderr);
  }
  const result = spawnSync('bash', ['-c', command], { cwd: home, env, encoding: 'utf8' });
  assert.ok(Number.isInteger(result.status));
  assert.equal(result.status === 0, success, result.stderr || 'unexpected upgrade status');
}

function checkVersion(root, name, expected) {
  assert.equal(fs.readFileSync(join(root, name, 'version'), 'utf8'), expected);
  assert.ok(!fs.existsSync(join(root, name, name)));
}

function check(home, block, scenario, target) {
  const local = join(home, '.cursor/plugins/local');
  const dist = join(home, 'dist/on-demand');
  const backup = join(home, '.cursor/dhpk-backup/before-' + version);
  const other = packages.find(name => name !== target);
  const absent = scenario === 'alone' ? other : scenario === 'absent' ? target : null;
  const linked = join(home, 'linked');
  for (const name of packages) {
    if (name === target && scenario === 'symlink') {
      writeVersion(linked, 'old');
      fs.mkdirSync(local, { recursive: true });
      fs.symlinkSync(linked, join(local, name), 'dir');
    } else if (name !== absent) writeVersion(join(local, name), 'old');
    writeVersion(join(dist, name), version);
    const archive = join(dist, name + '-' + version + '.tar.gz');
    if (name === target && scenario === 'missing') continue;
    execFileSync('tar', ['-czf', archive, '-C', dist, name]);
    if (name === target && scenario === 'corrupt') fs.writeFileSync(archive, 'broken');
    if (name === target && scenario === 'collision') writeVersion(join(backup, name), 'saved');
  }
  const template = scenario === 'unreplaced' ? block : block.replace('X.Y.Z', version);
  const command = name => template.replace('name=dhpk-cursor', 'name=' + name);
  const success = scenario === 'both' || scenario === 'alone';
  upgrade(home, command(target), success, scenario === 'both');
  if (absent) assert.ok(!fs.existsSync(join(local, absent)));
  if (target !== absent) checkVersion(local, target, success ? version : 'old');
  if (other !== absent) checkVersion(local, other, 'old');
  if (scenario === 'symlink') assert.equal(fs.readlinkSync(join(local, target)), linked);
  if (scenario === 'collision') checkVersion(backup, target, 'saved');
  else if (!success) assert.ok(!fs.existsSync(backup), 'unexpected backup directory');
  if (success) checkVersion(backup, target, 'old');
  if (scenario === 'both') {
    assert.ok(!fs.existsSync(join(backup, other)));
    upgrade(home, command(other), true, false);
    for (const name of packages) {
      checkVersion(local, name, version);
      checkVersion(backup, name, 'old');
    }
  }
}

for (const file of ['platform-installation.md', 'platform-installation.zh-TW.md']) {
  const doc = fs.readFileSync(join(__dirname, '../docs', file), 'utf8');
  const section = doc.split('<a id="cursor-local-package-upgrade"></a>')[1];
  assert.ok(section, file + ' missing upgrade section');
  const block = section.split(/^## /m)[0].match(/```bash\n([\s\S]*?)\n```/)[1];
  for (const scenario of ['both', 'alone', 'unreplaced', 'missing', 'corrupt', 'collision', 'absent', 'symlink']) {
    for (const target of packages) {
      test([file, scenario, target].join(' '), () => {
        const home = fs.mkdtempSync(join(os.tmpdir(), 'cursor-upgrade-'));
        try {
          check(home, block, scenario, target);
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });
    }
  }
}

run('cursor-local-upgrade-docs');
