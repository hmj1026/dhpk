'use strict';

require('./_lib/ungated-installer');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.resolve(__dirname, '..');

for (const [surface, directory, hook] of [
  ['codex-sync', '.codex', 'install-codex-skills.sh'],
  ['cursor', '.cursor', 'install-cursor-harness.sh'],
]) {
  for (const invalid of ['missing', 'empty', 'incomplete', 'version']) {
    test(`${surface} blocks ${invalid} source for plan, install, and status without project writes`, () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-invalid-source-'));
      const project = path.join(temp, 'project');
      const home = path.join(temp, 'home');
      const source = invalid === 'version' ? 'v0.88.0' : path.join(temp, invalid);
      fs.mkdirSync(project); fs.mkdirSync(home); fs.mkdirSync(path.join(project, '.git'));
      if (invalid === 'empty') fs.mkdirSync(source);
      if (invalid === 'incomplete') {
        fs.mkdirSync(path.join(source, surface === 'cursor' ? 'cursor' : 'codex'), { recursive: true });
        fs.mkdirSync(path.join(source, '.claude-plugin'));
        fs.writeFileSync(path.join(source, '.claude-plugin', 'plugin.json'), '{"name":"dhpk"}');
      }
      try {
        const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, 'state') };
        for (const action of ['plan', 'install', 'status']) {
          const args = [path.join(ROOT, 'bin', 'dhpk'), 'install', surface, action, '--scope', 'project', '--project-root', project, '--source', source, '--offline', '--json'];
          if (action === 'install') args.push('--yes');
          const result = spawnSync('bash', args, { cwd: project, env, encoding: 'utf8' });
          assert.strictEqual(result.status, 2, result.stdout || result.stderr);
          const report = JSON.parse(result.stdout);
          assert.ok(JSON.stringify(report).includes('INVALID_SOURCE'), result.stdout);
          assert.deepStrictEqual(fs.readdirSync(project), ['.git']);
        }
      } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    });
  }

  test(`${surface} without --source uses the CLI checkout`, () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-default-source-'));
    const project = path.join(temp, 'project');
    const home = path.join(temp, 'home');
    fs.mkdirSync(project); fs.mkdirSync(home); fs.mkdirSync(path.join(project, '.git'));
    try {
      const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, 'state') };
      const result = spawnSync('bash', [path.join(ROOT, 'bin', 'dhpk'), 'install', surface, 'install', '--scope', 'project', '--project-root', project, '--yes', '--offline', '--json'], { cwd: project, env, encoding: 'utf8' });
      assert.strictEqual(result.status, 0, result.stdout || result.stderr);
      const receipt = JSON.parse(fs.readFileSync(path.join(project, directory, '.dhpk-installed.json'), 'utf8'));
      const asset = Object.values(receipt.managed_entries.supporting_assets).find((entry) => entry.mode === 'symlink');
      assert.ok(asset);
      assert.ok(fs.realpathSync(path.join(project, directory, asset.destination)).startsWith(`${ROOT}${path.sep}`));
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });

  test(`${surface} uses an explicit source checkout for symlink assets across updates`, () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-source-root-'));
    const source = path.join(temp, 'source');
    const project = path.join(temp, 'project');
    const home = path.join(temp, 'home');
    fs.mkdirSync(source); fs.mkdirSync(project); fs.mkdirSync(home); fs.mkdirSync(path.join(project, '.git'));
    try {
      for (const item of ['scripts', 'codex', 'cursor', 'skills', 'agents', 'rules', 'manifests', '.claude-plugin', 'package.json', 'agent-traps', 'docs']) {
        fs.cpSync(path.join(ROOT, item), path.join(source, item), { recursive: true });
      }
      const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, '.local', 'state') };
      const invoke = (action) => spawnSync('bash', [path.join(ROOT, 'bin', 'dhpk'), 'install', surface, action, '--scope', 'project', '--project-root', project, '--source', source, '--json', ...(action === 'install' ? ['--yes'] : ['--dry-run'])], { cwd: project, env, encoding: 'utf8' });
      const install = invoke('install');
      assert.strictEqual(install.status, 0, install.stderr || install.stdout);
      const receipt = JSON.parse(fs.readFileSync(path.join(project, directory, '.dhpk-installed.json'), 'utf8'));
      const asset = Object.values(receipt.managed_entries.supporting_assets).find((entry) => entry.mode === 'symlink');
      assert.ok(asset, 'a supporting asset must use symlink mode');
      assert.ok(fs.realpathSync(path.join(project, directory, asset.destination)).startsWith(`${source}${path.sep}`), 'asset must resolve inside the requested source checkout');
      const initialPlan = invoke('plan');
      assert.strictEqual(initialPlan.status, 0, initialPlan.stdout || initialPlan.stderr);
      assert.strictEqual(JSON.parse(initialPlan.stdout).verdict, 'READY');
      for (let iteration = 0; iteration < 2; iteration += 1) {
        const update = spawnSync('bash', [path.join(source, 'scripts', 'hooks', hook), '--update'], { cwd: project, env, encoding: 'utf8' });
        assert.strictEqual(update.status, 0, update.stderr || update.stdout);
        assert.match(update.stdout, /updated=0(?:,|\b)/);
      }
      const finalPlan = invoke('plan');
      assert.strictEqual(finalPlan.status, 0, finalPlan.stdout || finalPlan.stderr);
      assert.strictEqual(JSON.parse(finalPlan.stdout).verdict, 'READY');
      const status = spawnSync('bash', [path.join(ROOT, 'bin', 'dhpk'), 'install', surface, 'status', '--scope', 'project', '--project-root', project, '--source', source, '--offline', '--json'], { cwd: project, env, encoding: 'utf8' });
      assert.strictEqual(status.status, 0, status.stdout || status.stderr);
      assert.strictEqual(JSON.parse(status.stdout).surfaces[surface].state, 'STALE');
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });
}

run('install-project-sync-source');
