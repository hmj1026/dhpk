'use strict';

// Planning: which arms and tasks a mode runs, and the cells they expand to.
const { TASK_IDS, DEFAULT_TASKS, TASKS_BY_LINE_KIND, tasksForHost } = require('./tasks');
const { SECTION_FILES } = require('./arms');
const { UsageError } = require('./args');
const { loadCoverage, coveringTasksForSection } = require('./section-coverage');

const intersect = (ids, filter) => (filter ? ids.filter((t) => filter.includes(t)) : ids);

function lineMatches(line, filter) {
  return !filter || filter.includes(line.kind) || filter.includes(line.id);
}

// Line kinds reach different host surfaces; unsupported kinds are reported in dry-run plans.
const LINE_HOSTS = {
  agents: ['claude', 'cursor', 'agy', 'codex', 'grok-build'],
  kernel: ['claude', 'cursor', 'agy', 'grok-build'],
  dispatch: ['claude'],
};
const reachesHost = (line, host) => (LINE_HOSTS[line.kind] || []).includes(host);

// A task list for one arm: host-supported tasks, narrowed by --tasks.
const armTasks = (host, ids, opts) => intersect(tasksForHost(host, ids), opts.tasks);

function selectSections(selections, sections, sectionFiles) {
  const keys = Object.keys(sectionFiles);
  const selected = [];
  const emptySectionFiles = [];
  for (const value of selections || []) {
    if (Object.hasOwn(sectionFiles, value)) {
      const matches = sections.filter((section) => section.fileKey === value);
      if (matches.length) selected.push(...matches);
      else emptySectionFiles.push(value);
      continue;
    }
    const fileKey = keys.find((key) => value.startsWith(`${key}-`) && /^\d+$/.test(value.slice(key.length + 1)));
    if (!fileKey) throw new UsageError(`unknown --sections value "${value}"; known file keys: ${keys.join(', ')}`);
    const match = sections.find((section) => section.id === value);
    if (!match) {
      const count = sections.filter((section) => section.fileKey === fileKey).length;
      throw new UsageError(`unknown section id "${value}": ${fileKey} has ${count} sections; known file keys: ${keys.join(', ')}`);
    }
    selected.push(match);
  }
  return { sections: [...new Map(selected.map((section) => [section.id, section])).values()], emptySectionFiles: [...new Set(emptySectionFiles)] };
}

function planArms(opts, lines, sections = [], { coverage, sectionFiles = SECTION_FILES } = {}) {
  // Section tasks enter the baseline only through arm selection or explicit task IDs.
  const baselineIds = opts.mode === 'leave-one-out' || opts.tasks ? TASK_IDS : DEFAULT_TASKS;
  const baselineTasks = armTasks(opts.host, baselineIds, opts);
  const unavailableLineKinds = opts.lines
    ? Object.keys(LINE_HOSTS).filter((kind) => opts.lines.includes(kind) && !LINE_HOSTS[kind].includes(opts.host))
    : [];
  if (opts.mode === 'calibrate') return { baselineTasks, arms: [], unavailableLineKinds };
  if (opts.mode === 'compare') {
    return { baselineTasks, arms: [{ id: 'compare', ref: opts.armCompare, tasks: baselineTasks }], unavailableLineKinds };
  }
  const lineArms = (!opts.sections || opts.lines !== null) ? lines
    .filter((l) => lineMatches(l, opts.lines) && reachesHost(l, opts.host))
    .map((line) => ({ id: line.id, line, tasks: armTasks(opts.host, TASKS_BY_LINE_KIND[line.kind], opts) }))
    .filter((arm) => arm.tasks.length > 0) : [];
  let sectionArms = [];
  let emptySectionFiles = [];
  if (opts.sections) {
    const selected = selectSections(opts.sections, sections, sectionFiles);
    emptySectionFiles = selected.emptySectionFiles;
    const declaration = coverage || loadCoverage();
    sectionArms = selected.sections.map((section) => ({
      id: section.id, section,
      tasks: coveringTasksForSection(section, declaration, { host: opts.host, tasks: opts.tasks }),
    }));
  }
  const arms = [...lineArms, ...sectionArms];
  const needed = new Set(arms.flatMap((a) => a.tasks));
  return { baselineTasks: baselineTasks.filter((t) => needed.has(t)), arms, emptySectionFiles, unavailableLineKinds };
}

function expandCells(armId, tree, tasks, n, extra = {}) {
  return tasks.flatMap((task) => Array.from({ length: n }, (_, i) => ({ arm: armId, task, rep: i + 1, tree, ...extra })));
}

const countCells = (plan, n) => (plan.baselineTasks.length + plan.arms.reduce((s, a) => s + a.tasks.length, 0)) * n;

module.exports = { planArms, selectSections, expandCells, countCells };
