'use strict';

// Section-level coverage declarations stay separate from line-source coverage.
const fs = require('node:fs');
const path = require('node:path');
const { SECTION_FILES, listSections } = require('./arms');
const { TASK_IDS, SECTION_TASKS, tasksForHost } = require('./tasks');

const DEFAULT_COVERAGE = path.join(__dirname, '..', 'section-coverage.json');
const ENTRY_KEYS = new Set(['tasks', 'anchors', 'untested']);
const SECTION_TASK_IDS = new Set(SECTION_TASKS);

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
  const sectionsByPathAndHeading = new Map(sections.map((section) => [`${section.file}\0${section.heading}`, section]));
  const sourceByPath = new Map();
  for (const { file } of sections) {
    if (!sourceByPath.has(file)) sourceByPath.set(file, fs.readFileSync(path.join(tree, file), 'utf8'));
  }
  const declaredByPath = new Map();
  for (const [file, declaration] of Object.entries(coverage.files)) {
    if (!registeredPaths.has(file)) problems.push(`coverage file path is not registered: ${file}`);
    const declaredSections = declaration && declaration.sections;
    if (!declaredSections || typeof declaredSections !== 'object' || Array.isArray(declaredSections)) {
      problems.push(`coverage sections must be an object for ${file}`);
      continue;
    }
    declaredByPath.set(file, declaredSections);
    for (const [heading, entry] of Object.entries(declaredSections)) {
      const section = sectionsByPathAndHeading.get(`${file}\0${heading}`);
      if (registeredPaths.has(file) && !section) {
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
      if (!Object.hasOwn(entry, 'tasks') && !Object.hasOwn(entry, 'untested')) {
        problems.push(`coverage entry needs tasks or untested for ${file}: ${heading}`);
      }
      if (Object.hasOwn(entry, 'untested') && Object.hasOwn(entry, 'anchors')) {
        problems.push(`untested coverage cannot have anchors for ${file}: ${heading}`);
      }
      if (Object.hasOwn(entry, 'tasks')) {
        if (!Array.isArray(entry.tasks)) problems.push(`coverage tasks must be an array for ${file}: ${heading}`);
        else {
          if (entry.tasks.length === 0) problems.push(`coverage tasks must not be empty for ${file}: ${heading}`);
          for (const task of entry.tasks) {
            if (!TASK_IDS.includes(task)) problems.push(`coverage names unknown task for ${file} / ${heading}: ${task}`);
            if (!SECTION_TASK_IDS.has(task)) problems.push(`coverage task is not a section task for ${file} / ${heading}: ${task}`);
          }
          if (!Array.isArray(entry.anchors) || entry.anchors.length === 0) {
            problems.push(`coverage tasks have no anchor for ${file}: ${heading}`);
          } else if (entry.tasks.length !== entry.anchors.length) {
            problems.push(`coverage task and anchor counts must match for ${file}: ${heading}`);
          }
        }
      }
      if (Object.hasOwn(entry, 'anchors') && !Array.isArray(entry.anchors)) {
        problems.push(`coverage anchors must be an array for ${file}: ${heading}`);
      } else if (Array.isArray(entry.anchors) && section) {
        const source = sourceByPath.get(file) || '';
        for (const anchor of entry.anchors) {
          if (typeof anchor !== 'string') {
            problems.push(`coverage anchor must be a string for ${file} / ${heading}`);
          } else if (anchor.length < 30) {
            problems.push(`coverage anchor must be at least 30 characters for ${file} / ${heading}`);
          } else {
            const first = source.indexOf(anchor);
            const last = source.lastIndexOf(anchor);
            if (first === -1 || !section.text.includes(anchor)) {
              problems.push(`coverage anchor occurs zero times in its section for ${file} / ${heading}`);
            } else if (first !== last) {
              problems.push(`coverage anchor occurs more than once in ${file} for ${heading}`);
            }
          }
        }
      }
      if (Object.hasOwn(entry, 'untested') && typeof entry.untested !== 'string') {
        problems.push(`coverage untested reason must be a string for ${file}: ${heading}`);
      } else if (Object.hasOwn(entry, 'untested') && entry.untested.trim().length === 0) {
        problems.push(`coverage untested reason must not be empty for ${file}: ${heading}`);
      }
    }
  }
  for (const section of sections) {
    if (!Object.hasOwn((declaredByPath.get(section.file) || {}), section.heading)) {
      problems.push(`coverage section is undeclared in ${section.file}: ${section.heading}`);
    }
  }
  return problems;
}

// Count prose paragraphs and list items, which are the rule blocks section anchors cover.
function countBlocks(sectionText) {
  let blocks = 0;
  let inFence = false;
  let paragraphOpen = false;
  let listItemOpen = false;
  for (const line of String(sectionText).split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      paragraphOpen = false;
      listItemOpen = false;
      continue;
    }
    if (inFence || /^\s*$/.test(line)) {
      paragraphOpen = false;
      if (/^\s*$/.test(line)) listItemOpen = false;
      continue;
    }
    if (/^\s{0,3}#{1,6}\s/.test(line)) {
      paragraphOpen = false;
      listItemOpen = false;
      continue;
    }
    if (/^\s*(?:[-+*]|\d+[.)])\s+/.test(line)) {
      blocks += 1;
      paragraphOpen = false;
      listItemOpen = true;
      continue;
    }
    if (listItemOpen && /^\s+/.test(line)) continue;
    listItemOpen = false;
    if (!paragraphOpen) blocks += 1;
    paragraphOpen = true;
  }
  return blocks;
}

function describeSectionCoverage(section, coverage) {
  const entry = coverage.files?.[section.file]?.sections?.[section.heading];
  return `blocks ${countBlocks(section.text)}, anchored ${entry?.anchors?.length || 0}`;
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

module.exports = { loadCoverage, validateCoverage, coveringTasksForSection, countBlocks, describeSectionCoverage };
