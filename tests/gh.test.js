'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { GH_HOST, ghEnvironment, ghSync, ghAsync } = require('../scripts/lib/gh');

async function withStubGh(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gh-stub-'));
  const bin = path.join(dir, 'bin');
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(bin);
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'ghe.invalid:\n    user: someone\n');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
'use strict';
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hasGhRepo: Object.hasOwn(process.env, 'GH_REPO'),
  ghHost: process.env.GH_HOST ?? null,
  ghConfigDir: process.env.GH_CONFIG_DIR ?? null,
}));
`);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  try {
    return await fn({ dir, bin, configDir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('ghEnvironment deletes GH_REPO and sets GH_HOST to github.com without mutating base', () => {
  const base = { PATH: '/bin', GH_REPO: 'attacker/repo', GH_HOST: 'ghe.invalid', OTHER: '1' };
  const env = ghEnvironment(base);
  assert.strictEqual(GH_HOST, 'github.com');
  assert.strictEqual(Object.hasOwn(env, 'GH_REPO'), false);
  assert.strictEqual(env.GH_HOST, 'github.com');
  assert.strictEqual(env.OTHER, '1');
  assert.strictEqual(base.GH_REPO, 'attacker/repo');
  assert.strictEqual(base.GH_HOST, 'ghe.invalid');
});

test('ghSync passes GH_HOST=github.com and removes GH_REPO when parent sets both and hosts.yml targets another host', () => withStubGh(({ bin, configDir }) => {
  const saved = { PATH: process.env.PATH, GH_HOST: process.env.GH_HOST, GH_REPO: process.env.GH_REPO, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH || ''}`;
  process.env.GH_HOST = 'ghe.invalid';
  process.env.GH_REPO = 'attacker/evil';
  process.env.GH_CONFIG_DIR = configDir;
  try {
    const result = ghSync(['pr', 'view', '1'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    const seen = JSON.parse(result.stdout);
    assert.deepStrictEqual(seen.argv, ['pr', 'view', '1']);
    assert.strictEqual(seen.hasGhRepo, false);
    assert.strictEqual(seen.ghHost, 'github.com');
    assert.strictEqual(seen.ghConfigDir, configDir);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}));

test('ghAsync passes GH_HOST=github.com and removes GH_REPO', async () => withStubGh(async ({ bin, configDir }) => {
  const saved = { PATH: process.env.PATH, GH_HOST: process.env.GH_HOST, GH_REPO: process.env.GH_REPO, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH || ''}`;
  process.env.GH_HOST = 'ghe.invalid';
  process.env.GH_REPO = 'attacker/evil';
  process.env.GH_CONFIG_DIR = configDir;
  try {
    const seen = await new Promise((resolve, reject) => {
      const child = ghAsync(['run', 'watch', '99'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code !== 0) reject(new Error(`unexpected exit ${code}`));
        else resolve(JSON.parse(out));
      });
    });
    assert.deepStrictEqual(seen.argv, ['run', 'watch', '99']);
    assert.strictEqual(seen.hasGhRepo, false);
    assert.strictEqual(seen.ghHost, 'github.com');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}));

test('ghSync reports ENOENT when gh is absent from PATH', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gh-missing-'));
  try {
    const result = ghSync(['--version'], { encoding: 'utf8', env: { PATH: empty } });
    assert.ok(result.error, 'expected spawn error when gh is absent');
    assert.strictEqual(result.error.code, 'ENOENT');
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

run('gh');
