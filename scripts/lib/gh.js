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

module.exports = { GH_HOST, ghEnvironment, ghSync, ghAsync };
