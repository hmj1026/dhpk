'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { builtPackage } = require('./_lib/on-demand-packages-fixture');
const { validateAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');

const TRACKED_AGY_PACKAGE = builtPackage('agy-plugin');

test('validation result is identical when the content cache is disabled', () => {
  const cached = validateAgyPluginPackage(TRACKED_AGY_PACKAGE);
  const uncached = validateAgyPluginPackage(TRACKED_AGY_PACKAGE, { contentCacheMaxBytes: 0 });
  assert.strictEqual(cached.ok, true);
  assert.deepStrictEqual(uncached.errors, cached.errors);
  assert.deepStrictEqual(uncached.files, cached.files);
});

test('a small byte budget stops caching and still raises the same budget error', () => {
  const budgetError = (options) => {
    try {
      validateAgyPluginPackage(TRACKED_AGY_PACKAGE, options);
    } catch (error) {
      return error.message;
    }
    return null;
  };
  const limits = { traversalLimits: { maxBytes: 4096 } };
  const expected = budgetError({ ...limits, contentCacheMaxBytes: 0 });
  assert.match(expected, /maximum fingerprint byte budget \(4096 bytes\) exceeded/);
  // Default cache limit follows the traversal budget, so caching stops early
  // yet the same file triggers the same error.
  assert.strictEqual(budgetError(limits), expected);
});

run('agy-plugin-store-ownership');
