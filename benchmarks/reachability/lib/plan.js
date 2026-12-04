'use strict';

// Planning: which arms and tasks a mode runs, and the cells they expand to.
const { TASK_IDS, TASKS_BY_LINE_KIND, tasksForHost } = require('./tasks');

const intersect = (ids, filter) => (filter ? ids.filter((t) => filter.includes(t)) : ids);

function lineMatches(line, filter) {
  return !filter || filter.includes(line.kind) || filter.includes(line.id);
}

// Dispatch lines live in the Claude SessionStart hook; other hosts never see them.
const reachesHost = (line, host) => line.kind !== 'dispatch' || host === 'claude';

// A task list for one arm: host-supported tasks, narrowed by --tasks.
const armTasks = (host, ids, opts) => intersect(tasksForHost(host, ids), opts.tasks);

function planArms(opts, lines) {
  const baselineTasks = armTasks(opts.host, TASK_IDS, opts);
  if (opts.mode === 'calibrate') return { baselineTasks, arms: [] };
  if (opts.mode === 'compare') {
    return { baselineTasks, arms: [{ id: 'compare', ref: opts.armCompare, tasks: baselineTasks }] };
  }
  const arms = lines
    .filter((l) => lineMatches(l, opts.lines) && reachesHost(l, opts.host))
    .map((line) => ({ id: line.id, line, tasks: armTasks(opts.host, TASKS_BY_LINE_KIND[line.kind], opts) }))
    .filter((arm) => arm.tasks.length > 0);
  const needed = new Set(arms.flatMap((a) => a.tasks));
  return { baselineTasks: baselineTasks.filter((t) => needed.has(t)), arms };
}

function expandCells(armId, tree, tasks, n, extra = {}) {
  return tasks.flatMap((task) => Array.from({ length: n }, (_, i) => ({ arm: armId, task, rep: i + 1, tree, ...extra })));
}

const countCells = (plan, n) => (plan.baselineTasks.length + plan.arms.reduce((s, a) => s + a.tasks.length, 0)) * n;

module.exports = { planArms, expandCells, countCells };
