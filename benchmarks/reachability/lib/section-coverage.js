'use strict';

// Section-level coverage declarations stay separate from line-source coverage.
const fs = require('node:fs');
const path = require('node:path');
const { SECTION_FILES, listSections } = require('./arms');
const { TASK_IDS, tasksForHost } = require('./tasks');

const DEFAULT_COVERAGE = path.join(__dirname, '..', 'section-coverage.json');
const ENTRY_KEYS = new Set(['tasks', 'anchors', 'untested']);

function loadCoverage(file = DEFAULT_COVERAGE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function validateCoverage(coverage, tree) {
  const problems = [];
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return ['coverage must be a JSON object'];
  for (const key of Object.keys(coverage)) {
    if (!['negativeControl', 'files'].includes(key)) problems.push(`coverage has unknown key: ${key}`);
  }
  if (coverage.negativeControl !== undefined && !TASK_IDS.includes(coverage.negativeControl)) {
    problems.push(`coverage negativeControl names unknown task: ${coverage.negativeControl}`);
  }
  if (!coverage.files || typeof coverage.files !== 'object' || Array.isArray(coverage.files)) {
    problems.push('coverage files must be an object');
    return problems;
  }
  const registeredPaths = new Set(Object.values(SECTION_FILES));
  const sections = listSections(tree);
  for (const [file, declaration] of Object.entries(coverage.files)) {
    if (!registeredPaths.has(file)) problems.push(`coverage file path is not registered: ${file}`);
    const declaredSections = declaration && declaration.sections;
    if (!declaredSections || typeof declaredSections !== 'object' || Array.isArray(declaredSections)) {
      problems.push(`coverage sections must be an object for ${file}`);
      continue;
    }
    for (const [heading, entry] of Object.entries(declaredSections)) {
      if (registeredPaths.has(file) && !sections.some((section) => section.file === file && section.heading === heading)) {
        problems.push(`coverage heading is not present in ${file}: ${heading}`);
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        problems.push(`coverage entry must be an object for ${file}: ${heading}`);
        continue;
      }
      for (const key of Object.keys(entry)) if (!ENTRY_KEYS.has(key)) problems.push(`coverage entry has unknown key for ${file} / ${heading}: ${key}`);
      if (Object.hasOwn(entry, 'tasks') && Object.hasOwn(entry, 'untested')) {
        problems.push(`coverage entry cannot hold both tasks and untested for ${file}: ${heading}`);
      }
      if (Object.hasOwn(entry, 'tasks')) {
        if (!Array.isArray(entry.tasks)) problems.push(`coverage tasks must be an array for ${file}: ${heading}`);
        else for (const task of entry.tasks) if (!TASK_IDS.includes(task)) problems.push(`coverage names unknown task for ${file} / ${heading}: ${task}`);
      }
      if (Object.hasOwn(entry, 'anchors') && !Array.isArray(entry.anchors)) {
        problems.push(`coverage anchors must be an array for ${file}: ${heading}`);
      }
      if (Object.hasOwn(entry, 'untested') && typeof entry.untested !== 'string') {
        problems.push(`coverage untested reason must be a string for ${file}: ${heading}`);
      }
    }
  }
  return problems;
}

// The only section coverage lookup: host and --tasks filters are applied before adding the negative control.
function coveringTasksForSection(section, coverage, { host = 'claude', tasks = null } = {}) {
  const file = section.file || SECTION_FILES[section.fileKey];
  const entry = file && coverage && coverage.files && coverage.files[file]
    && coverage.files[file].sections && coverage.files[file].sections[section.heading];
  if (!entry || Object.hasOwn(entry, 'untested') || !Array.isArray(entry.tasks)) return [];
  let selected = tasksForHost(host, entry.tasks.filter((task) => TASK_IDS.includes(task)));
  if (tasks) selected = selected.filter((task) => tasks.includes(task));
  if (!selected.length) return [];
  const result = [...selected];
  const negativeControl = coverage.negativeControl;
  if (negativeControl && TASK_IDS.includes(negativeControl)
    && tasksForHost(host, [negativeControl]).length
    && (!tasks || tasks.includes(negativeControl))) {
    result.push(negativeControl);
  }
  return [...new Set(result)];
}

module.exports = { loadCoverage, validateCoverage, coveringTasksForSection };
