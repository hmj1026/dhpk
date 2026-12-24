'use strict';

// Native install of an arm tree into a home template, and the content that it installed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const INSTALL_TIMEOUT_MS = 120000;

function requireManifest(armTree, relative) {
  if (!fs.existsSync(path.join(armTree, relative))) throw new Error(`arm tree has no ${relative}`);
}

// Only these variables reach an install step: never the real home.
function templateEnv(home, extra = {}) {
  return { PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), ...extra };
}

// A step that does not end says nothing about the arm, so its error is marked.
function runStep(bin, args, { env, cwd, timeoutMs = INSTALL_TIMEOUT_MS }) {
  try {
    execFileSync(bin, args, { env, cwd, stdio: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL' });
  } catch (error) {
    const step = [path.basename(bin), ...args].join(' ');
    if (error.code === 'ETIMEDOUT') {
      const failure = new Error(`infrastructure failure: install step did not end within ${timeoutMs} ms: ${step}`);
      throw Object.assign(failure, { infrastructure: true });
    }
    const output = `${error.stdout || ''}${error.stderr || ''}`.trim();
    throw new Error(`install step failed with status ${error.status}: ${step}\n${output || error.message}`);
  }
}

// { relative path: sha256 } of every file below the named directories of `root`.
function hashFiles(root, directories) {
  const hashes = {};
  const visit = (relative) => {
    const full = path.join(root, relative);
    if (!fs.existsSync(full)) return;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) hashes[child] = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, child))).digest('hex');
    }
  };
  directories.forEach(visit);
  return hashes;
}

function differingFiles(baseline, content) {
  const files = new Set([...Object.keys(baseline), ...Object.keys(content)]);
  return [...files].filter((file) => baseline[file] !== content[file]).sort();
}

module.exports = { INSTALL_TIMEOUT_MS, requireManifest, templateEnv, runStep, hashFiles, differingFiles };
