#!/usr/bin/env node
'use strict';

// Regenerate the tracked Codex native package (plugins/dhpk) the one supported
// way: from a clean commit, into a directory outside the checkout, then
// replace plugins/dhpk with the output. No-op when the package is current.
//   npm run gen:codex-package

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TARGET = path.join(ROOT, 'plugins', 'dhpk');

function regenerateCodexPackage({ isClean, isCurrent, generate, replace, log }) {
  if (!isClean()) {
    log('FAIL [gen-codex-package]: the checkout is dirty; commit the source change first, then rerun `npm run gen:codex-package`');
    return { ok: false };
  }
  if (isCurrent()) {
    log('PASS [gen-codex-package]: plugins/dhpk is current');
    return { ok: true, changed: false };
  }
  replace(generate());
  log('CHANGE [gen-codex-package]: plugins/dhpk regenerated; next: git add plugins/dhpk, commit, then `npm run check:packages`');
  return { ok: true, changed: true };
}

function git(args) {
  return spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' });
}

function defaultDeps() {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
  return {
    isClean: () => git(['status', '--porcelain', '--untracked-files=normal']).stdout.trim() === '',
    isCurrent: () => spawnSync(process.execPath, ['scripts/ci/verify-platform-packages.js', '--surface', 'codex-native'], { cwd: ROOT, stdio: 'ignore' }).status === 0,
    generate: () => {
      const out = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-packages-')), 'dhpk');
      const res = spawnSync(path.join(ROOT, 'bin', 'dhpk'), ['distribution', 'codex-native', 'generate', '--output', out, `--version=${version}`, '--json'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
      if (res.status !== 0) throw new Error(`codex-native generate exited ${res.status}`);
      return out;
    },
    replace: (from) => {
      fs.rmSync(TARGET, { recursive: true, force: true });
      fs.cpSync(from, TARGET, { recursive: true, preserveTimestamps: true });
      fs.rmSync(path.dirname(from), { recursive: true, force: true });
    },
    log: console.log,
  };
}

if (require.main === module) process.exit(regenerateCodexPackage(defaultDeps()).ok ? 0 : 1);

module.exports = { regenerateCodexPackage };
