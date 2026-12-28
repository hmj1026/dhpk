'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { SECTION_FILES, removeSection, sectionCopyKind, isAgentPayload } = require('../../benchmarks/reachability/lib/arms');
const { coveringTasksForSection } = require('../../benchmarks/reachability/lib/section-coverage');
const { TASKS } = require('../../benchmarks/reachability/lib/tasks');
const { grade } = require('../../benchmarks/reachability/lib/graders');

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
  return file ? files.filter((relative) => sectionCopyKind(file, relative)) : [];
}

function snapshotFiles(tree, targets) {
  return targets.map((relative) => {
    const full = path.join(tree, relative);
    return { full, content: fs.readFileSync(full) };
  });
}

function restoreFiles(snapshots) {
  for (const { full, content } of snapshots) fs.writeFileSync(full, content);
}

// The dhpk-setup payload holds one file per entry, so each entry is graded on its own.
function documentTexts(relative, text) {
  return isAgentPayload(relative) ? Object.values(JSON.parse(text).files) : [text];
}

function readTexts(tree, relative) {
  const full = path.join(tree, relative);
  return fs.statSync(full).size > MAX_FILE_BYTES ? [] : documentTexts(relative, fs.readFileSync(full, 'utf8'));
}

function remember(cache, key, make) {
  if (!cache.has(key)) cache.set(key, make());
  return cache.get(key);
}

function findArmLeaks(tree, sections, coverage) {
  const files = listFiles(tree);
  const leaks = new Map();
  // The tree holds many equal copies, and the grade depends on the text only.
  const unchangedTexts = new Map();
  const answers = new Map();
  const passes = (task, text) => remember(remember(answers, task, () => new Map()), text,
    () => grade(task, { calls: [], finalText: text, result: { isError: false } }).pass);
  for (const section of sections) {
    const tasks = coveringTasksForSection(section, coverage)
      .filter((task) => TASKS[task] && TASKS[task].section && TASKS[task].stratum === 'maintainer');
    if (!tasks.length) continue;

    const snapshots = snapshotFiles(tree, sectionTargets(section, files));
    try {
      const changed = new Set(removeSection(tree, section));
      for (const relative of files) {
        const texts = changed.has(relative)
          ? readTexts(tree, relative)
          : remember(unchangedTexts, relative, () => readTexts(tree, relative));
        for (const task of tasks) {
          if (texts.some((text) => passes(task, text))) {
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
