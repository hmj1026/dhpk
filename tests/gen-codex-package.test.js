'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { regenerateCodexPackage } = require('../scripts/ci/gen-codex-package');

function harness({ clean = true, current = false } = {}) {
  const calls = [];
  const lines = [];
  return {
    calls,
    lines,
    deps: {
      isClean: () => clean,
      isCurrent: () => { calls.push('verify'); return current; },
      generate: () => { calls.push('generate'); return '/tmp/out/dhpk'; },
      replace: (from) => { calls.push(`replace:${from}`); },
      log: (line) => lines.push(line),
    },
  };
}

test('a dirty checkout stops before generating and says to commit first', () => {
  const h = harness({ clean: false });
  const result = regenerateCodexPackage(h.deps);
  assert.strictEqual(result.ok, false);
  assert.deepStrictEqual(h.calls, []);
  assert.ok(h.lines.some((l) => /commit/.test(l)));
});

test('a current package is left untouched', () => {
  const h = harness({ current: true });
  const result = regenerateCodexPackage(h.deps);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.changed, false);
  assert.deepStrictEqual(h.calls, ['verify']);
});

test('a drifted package is generated outside the checkout and replaces plugins/dhpk', () => {
  const h = harness({ current: false });
  const result = regenerateCodexPackage(h.deps);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.changed, true);
  assert.deepStrictEqual(h.calls, ['verify', 'generate', 'replace:/tmp/out/dhpk']);
  assert.ok(h.lines.some((l) => l.includes('git add plugins/dhpk')));
});

run('gen-codex-package');
