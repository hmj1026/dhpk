'use strict';

// Project helpers for suites that compare a project tree before and after a
// run, or leave the lock and journal of a dead process behind.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { normalizer } = require('./run-normalizer');

const JOURNAL = path.join('.agents', '.dhpk-projection-journal.json');
const LOCK = path.join('.agents', '.dhpk-install.lock');

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanup(...directories) {
  for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
}

// Every path under the project, with link targets and normalized file text.
function snapshot(project, plugin) {
  const normalize = normalizer([[project, '<PROJECT>'], [plugin, '<PLUGIN>']]);
  const lines = [];
  const visit = (current, relative) => {
    const stat = fs.lstatSync(current);
    const name = normalize(relative);
    if (stat.isSymbolicLink()) lines.push(`link:${name}:${normalize(fs.readlinkSync(current))}`);
    else if (stat.isDirectory()) {
      lines.push(`dir:${name}:${(stat.mode & 0o777).toString(8)}`);
      for (const child of fs.readdirSync(current).sort()) visit(path.join(current, child), `${relative}/${child}`);
    } else lines.push(`file:${name}:${(stat.mode & 0o777).toString(8)}:${normalize(fs.readFileSync(current, 'utf8'))}`);
  };
  visit(project, '.');
  return lines;
}

function deadPid() {
  const child = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
  return child.pid;
}

// A crash leaves the lock and the journal of a process that no longer runs.
function markHolderDead(project) {
  const pid = deadPid();
  for (const relative of [LOCK, JOURNAL]) {
    const file = path.join(project, relative);
    if (!fs.existsSync(file)) continue;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    value.pid = pid;
    fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
  }
}

module.exports = {
  JOURNAL,
  LOCK,
  tempDir,
  cleanup,
  snapshot,
  deadPid,
  markHolderDead,
};
