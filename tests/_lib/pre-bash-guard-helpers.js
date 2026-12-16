'use strict';

const { assert } = require('./tinytest');
const { runHook: runHookRaw } = require('./hookharness');

function runHook(command, env = {}) {
  return runHookRaw('pre-bash-guard.sh', {
    payload: { tool_input: { command } },
    env,
    deleteEnv: ['DHPK_ALLOW_NO_VERIFY'],
  });
}

function runRoleHook(hook, repo, agentType, command, env = {}) {
  return runHookRaw(hook, {
    cwd: repo,
    projectDir: repo,
    payload: { agent_type: agentType, cwd: repo, tool_input: { command } },
    env,
    deleteEnv: ['DHPK_ALLOW_NO_VERIFY'],
  });
}

function productionSshRun(hook, command, hosts, extra = {}) {
  const payload = { tool_input: { command }, ...(extra.subagent ? { agent_type: 'subagent', agent_id: 'synthetic-worker' } : {}) };
  const options = {
    payload,
    env: { CLAUDE_PLUGIN_OPTION_PRODUCTION_SSH_HOSTS: hosts },
    deleteEnv: [
      'DHPK_GLOBAL_OPTION_PRODUCTION_SSH_HOSTS', 'DHPK_PROJECT_OPTION_PRODUCTION_SSH_HOSTS',
      'DHPK_PRODUCTION_SSH_CONFIG_ERROR',
    ],
  };
  if (extra.cwd) options.cwd = extra.cwd;
  if (extra.env) Object.assign(options.env, extra.env);
  return runHookRaw(hook, options);
}

// statusChecker(run) -> (command, status, env) asserting the hook exit status.
function statusChecker(run) {
  return (command, status, env) => {
    const res = run(command, env);
    assert.strictEqual(res.status, status, `${command}: expected status ${status}, got ${res.status} / ${res.stderr}`);
    return res;
  };
}

module.exports = { runHook, runRoleHook, productionSshRun, statusChecker };
