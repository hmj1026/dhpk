'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { SECTION_FILES, removeSection } = require('./arms');
const { coveringTasksForSection } = require('./section-coverage');
const { TASKS } = require('./tasks');
const { grade } = require('./graders');

const MAX_FILE_BYTES = 1024 * 1024;

function listFiles(tree) {
  const files = [];
  const visit = (directory, prefix = '') => {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(full, relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  visit(tree);
  return files;
}

function sectionTargets(section, files) {
  const file = section.file || SECTION_FILES[section.fileKey];
  const codexToml = file && file.startsWith('agents/') && file.endsWith('.md')
    ? `codex/agents/${path.posix.basename(file, '.md')}.toml`
    : null;
  return files.filter((relative) => relative === file || relative.endsWith(`/${file}`) || relative === codexToml);
}

function snapshotFiles(tree, targets) {
  return targets.map((relative) => {
    const full = path.join(tree, relative);
    const stat = fs.lstatSync(full);
    return {
      full,
      content: fs.readFileSync(full),
      mode: stat.mode & 0o7777,
      atime: stat.atime,
      mtime: stat.mtime,
    };
  });
}

function restoreFiles(snapshots) {
  for (const snapshot of snapshots) {
    fs.writeFileSync(snapshot.full, snapshot.content);
    fs.chmodSync(snapshot.full, snapshot.mode);
    fs.utimesSync(snapshot.full, snapshot.atime, snapshot.mtime);
  }
}

function findArmLeaks(tree, sections, coverage) {
  const files = listFiles(tree);
  const leaks = new Map();
  for (const section of sections) {
    const tasks = coveringTasksForSection(section, coverage)
      .filter((task) => TASKS[task] && TASKS[task].section && TASKS[task].stratum === 'maintainer');
    if (!tasks.length) continue;

    const snapshots = snapshotFiles(tree, sectionTargets(section, files));
    try {
      removeSection(tree, section);
      for (const relative of files) {
        const full = path.join(tree, relative);
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
        const text = fs.readFileSync(full, 'utf8');
        for (const task of tasks) {
          if (grade(task, { calls: [], finalText: text, result: { isError: false } }).pass) {
            const key = `${task}\0${section.heading}`;
            if (!leaks.has(key)) leaks.set(key, { task, section: section.heading, files: [] });
            leaks.get(key).files.push(relative);
          }
        }
      }
    } finally {
      restoreFiles(snapshots);
    }
  }
  return [...leaks.values()].map((leak) => ({ ...leak, files: leak.files.sort() }));
}

module.exports = { findArmLeaks };
