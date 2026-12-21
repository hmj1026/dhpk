'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseJsonLines, emptyTrace } = require('../transcript');
const sandbox = require('../sandbox');

const PLUGIN_MOUNT = '/home/dhpk-plugin';
const CLAUDE_MOUNT = '/home/sbbin/claude-sb';

function parseTranscript(text) {
  const events = parseJsonLines(text);
  const trace = emptyTrace();
  const byId = new Map();
  for (const e of events) {
    const content = e.message && Array.isArray(e.message.content) ? e.message.content : [];
    for (const c of content) {
      if (e.type === 'assistant' && c.type === 'tool_use') {
        const call = { name: c.name, input: JSON.stringify(c.input || {}), output: '', isError: false };
        byId.set(c.id, call);
        trace.calls.push(call);
      } else if (e.type === 'user' && c.type === 'tool_result' && byId.has(c.tool_use_id)) {
        const call = byId.get(c.tool_use_id);
        call.output = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('\n') : String(c.content || '');
        call.isError = Boolean(c.is_error);
      }
    }
  }
  const result = events.find((e) => e.type === 'result');
  if (result) {
    trace.finalText = String(result.result || '');
    trace.result = {
      costUSD: result.total_cost_usd || 0, durationMs: result.duration_ms || null,
      isError: result.is_error === true || (typeof result.subtype === 'string' && result.subtype !== 'success'),
    };
  }
  return trace;
}

// Resolve everything the sandbox needs from the host machine; throw a clear error when missing.
function preflight(opts) {
  const claudeBin = opts.claudeBin || sandbox.detectBinary('claude');
  const credentials = opts.claudeCredentials || path.join(opts.homeDir, '.claude', '.credentials.json');
  return {
    ...sandbox.detectSystem(opts),
    homeDir: opts.homeDir,
    claudeBin: sandbox.requireFile(claudeBin, '--claude-bin'),
    claudeCredentials: sandbox.requireFile(credentials, '--claude-credentials'),
  };
}

// The fake home carries only the credentials, so user CLAUDE.md, memory, MCP and plugins never load.
function prepareHome(home, env) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const copy = path.join(home, '.claude', '.credentials.json');
  fs.copyFileSync(env.claudeCredentials, copy);
  fs.chmodSync(copy, 0o600);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
}

function buildInvocation(cell, env) {
  const plugin = cell.pluginDir ? [[cell.pluginDir, PLUGIN_MOUNT]] : [];
  const args = [
    '-p', cell.prompt, '--model', cell.model,
    '--setting-sources', 'project', '--strict-mcp-config',
    '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'bypassPermissions',
    '--max-budget-usd', String(env.cellBudgetUsd || 1),
    ...(cell.pluginDir ? ['--plugin-dir', PLUGIN_MOUNT] : []),
  ];
  const flags = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  const argv = [
    ...sandbox.bwrapArgs({
      env, home: cell.home, work: cell.work, resolvConf: cell.resolvConf,
      roBinds: [[env.claudeBin, CLAUDE_MOUNT], ...plugin],
      path: sandbox.sandboxPath(env, ['/home/sbbin']),
      setenv: flags,
    }),
    'claude-sb', ...args,
  ];
  return { argv, env: flags };
}

// Files whose secret values must never reach a recorded transcript.
const credentialFiles = (env) => [env.claudeCredentials];

// Consumer cells load the arm's marketplace package through --plugin-dir.
function pluginDirFor(armTree) {
  return path.join(armTree, 'dist', 'claude-marketplace', 'package');
}

module.exports = { id: 'claude', installsSkills: true, parseTranscript, preflight, prepareHome, buildInvocation, pluginDirFor, credentialFiles };
