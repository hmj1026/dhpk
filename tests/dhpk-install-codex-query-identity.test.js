'use strict';

const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { setup } = require('./_lib/dhpk-install-update-fixtures');
const { createHostQueryCache } = require('../scripts/lib/dhpk-install-lifecycle');

test('only equivalent Codex plugin lists share the status reply', () => {
  const { home, project, binDir, codexHome } = setup('identity');
  const binary = path.join(binDir, 'launcher.js');
  const args = ['plugin', 'list', '--json', '--marketplace', 'dhpk'];
  const env = { HOME: home, CODEX_HOME: codexHome };
  let calls = 0;
  const cache = createHostQueryCache((_command, _args, options) =>
    ({ status: 0, call: ++calls, cwd: options.cwd }));
  const installer = { HOME: home, DHPK_PROJECT_ROOT: project, DHPK_HARNESS_KIND: 'codex' };
  const query = (overrides = {}, command = binary) =>
    cache.spawn(command, args, { env: { ...installer, ...overrides } }, 'codex').call;

  assert.strictEqual(cache.spawn(binary, args, { cwd: project, env }, 'codex').call, 1);
  assert.strictEqual(query(), 1);
  assert.strictEqual(query({ CODEX_HOME: path.join(home, 'other') }), 2);
  assert.strictEqual(query({ DHPK_PROJECT_ROOT: home }), 3);
  assert.strictEqual(cache.spawn(binary, args, { cwd: home, env }, 'codex').cwd, home);
  assert.strictEqual(query({ LANG: 'C' }), 4);
  assert.strictEqual(query({}, path.join(home, 'codex')), 5);
  const debug = ['debug', 'prompt-input'];
  const plan = { ...env, DHPK_PLAN: '1' };
  assert.strictEqual(cache.spawn(binary, debug, { cwd: project, env }, 'codex').call, 6);
  assert.strictEqual(cache.spawn(binary, debug, { cwd: project, env: plan }, 'codex').call, 7);
  assert.strictEqual(cache.spawn(binary, args, { cwd: project, env }, 'claude').call, 8);
  assert.strictEqual(cache.spawn(binary, args, { cwd: project, env: plan }, 'claude').call, 9);
});

run('dhpk-install-codex-query-identity');
