'use strict';

const { spawn, spawnSync } = require('node:child_process');

const GH_HOST = 'github.com';

function ghEnvironment(base = process.env) {
  const env = { ...base };
  delete env.GH_REPO;
  env.GH_HOST = GH_HOST;
  return env;
}

function ghSync(args, options = {}) {
  return spawnSync('gh', args, { ...options, env: ghEnvironment(options.env) });
}

function ghAsync(args, options = {}) {
  return spawn('gh', args, { ...options, env: ghEnvironment(options.env) });
}

// Pages through a REST collection (an array response when no collection key is named); both the
// total_count form and the short-page form end the walk. fail(kind) returns the error to throw.
function restPages(json, endpoint, collection, fail) {
  const rows = [];
  for (let page = 1; page <= 1000; page += 1) {
    const value = json(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const batch = collection ? value?.[collection] : value;
    if (!Array.isArray(batch)) throw fail('invalid');
    rows.push(...batch);
    if (Number.isSafeInteger(value?.total_count)) {
      if (rows.length >= value.total_count) return rows;
      if (batch.length === 0) throw fail('incomplete');
    } else if (batch.length < 100) return rows;
  }
  throw fail('limit');
}

module.exports = { GH_HOST, ghEnvironment, ghSync, ghAsync, restPages };
