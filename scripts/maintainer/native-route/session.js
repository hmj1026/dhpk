'use strict';

// Disposable homes and bounded client processes. A login file is linked, never
// read or copied, and every link is removed when the run ends.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const OUTPUT_LIMIT = 1024 * 1024;

// Ends a probe early with a result that no check can express.
class Stop extends Error {
  constructor(result, reason) {
    super(reason);
    this.result = result;
    this.reason = reason;
  }
}

function createWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-native-route-'));
  const links = [];
  const children = new Set();
  return {
    dir,
    children,
    directory(...parts) {
      const target = path.join(dir, ...parts);
      fs.mkdirSync(target, { recursive: true });
      return target;
    },
    linkLogin(source, target) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.rmSync(target, { force: true });
      fs.symlinkSync(source, target);
      links.push(target);
    },
    remove() {
      for (const child of children) killGroup(child);
      for (const link of links) fs.rmSync(link, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

// `output` is both streams; `stdout` is for an answer that must be read as data.
function collect(child) {
  const text = { output: '', stdout: '' };
  const append = (key, chunk) => {
    if (text[key].length < OUTPUT_LIMIT) text[key] += chunk;
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      append('output', chunk);
      if (stream === child.stdout) append('stdout', chunk);
    });
  }
  return text;
}

// stdin stays closed: some clients wait on an open one for ever.
function runClient(workspace, command, args, { env, cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const output = collect(child);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    workspace.children.add(child);
    const finish = (settle, value) => {
      clearTimeout(timer);
      workspace.children.delete(child);
      settle(value);
    };
    child.on('error', () => finish(reject, new Stop('UNAVAILABLE', 'CLIENT_NOT_FOUND')));
    child.on('close', (status) => {
      if (timedOut) finish(reject, new Stop('NOT_RUN', 'TIMEOUT'));
      else finish(resolve, { status, ...output });
    });
  });
}

module.exports = { Stop, createWorkspace, runClient };
