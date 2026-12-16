'use strict';

const { spawnSync } = require('node:child_process');

// A small model of how GitHub decides whether a job runs, limited to what release.yml uses: `needs`,
// an `if` made of `&&` terms, and the status functions. A job without a status function carries an
// implicit success() over every ancestor in its dependency chain, so one skipped ancestor skips it.

function jobBlocks(workflow) {
  const jobs = {};
  const body = workflow.slice(workflow.indexOf('\njobs:\n') + 1);
  const headers = [...body.matchAll(/^  ([a-z][a-z0-9-]*):\s*$/gm)];
  headers.forEach((header, index) => {
    jobs[header[1]] = body.slice(header.index, index + 1 < headers.length ? headers[index + 1].index : undefined);
  });
  return jobs;
}

function parseJob(block) {
  const needs = (/^    needs:\s*(.+)$/m.exec(block) || [null, ''])[1].replace(/[[\]]/g, '').split(',').map((name) => name.trim()).filter(Boolean);
  const condition = (/^    if:\s*(.+)$/m.exec(block) || [null, null])[1];
  return { needs, condition: condition && condition.replace(/^\$\{\{\s*|\s*\}\}$/g, '') };
}

function evaluateTerm(term, { results, outputs, implicit }) {
  if (term === 'always()') return true;
  if (term === '!cancelled()') return true;
  if (term === 'success()') return implicit;
  const result = /^needs\.([\w-]+)\.result\s*(==|!=)\s*'(\w+)'$/.exec(term);
  if (result) return (results[result[1]] === result[3]) === (result[2] === '==');
  const output = /^needs\.([\w-]+)\.outputs\.(\w+)\s*(==|!=)\s*'(\w*)'$/.exec(term);
  if (output) return ((outputs[output[1]] || {})[output[2]] ?? '') === output[4] === (output[3] === '==');
  throw new Error(`the job graph model does not understand: ${term}`);
}

function shouldRun(name, jobs, state) {
  const ancestors = new Set();
  const visit = (job) => jobs[job].needs.forEach((need) => { if (!ancestors.has(need)) { ancestors.add(need); visit(need); } });
  visit(name);
  const implicit = [...ancestors].every((ancestor) => state.results[ancestor] === 'success');
  const { condition } = jobs[name];
  if (condition === null) return implicit;
  const terms = condition.split('&&').map((term) => term.trim());
  const hasStatus = terms.some((term) => /(?:always|cancelled|success|failure)\(\)/.test(term));
  return (hasStatus || implicit) && terms.every((term) => evaluateTerm(term, { ...state, implicit }));
}

// The shell of the job's first `run: |` step, with its env resolved from the needs it reads.
function runFirstStep(block, state) {
  const start = block.indexOf('run: |');
  const lines = block.slice(start + 'run: |'.length).split('\n').slice(1);
  const end = lines.findIndex((line) => line.trim() !== '' && !line.startsWith('          '));
  const script = (end === -1 ? lines : lines.slice(0, end)).map((line) => line.slice(10)).join('\n');
  const env = {};
  for (const match of block.matchAll(/^ {10}([A-Z_]+):\s*\$\{\{\s*needs\.([\w-]+)\.(?:result|outputs\.(\w+))\s*\}\}\s*$/gm)) {
    env[match[1]] = match[3] ? ((state.outputs[match[2]] || {})[match[3]] ?? '') : state.results[match[2]];
  }
  return spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, ...env } }).status === 0;
}

function order(jobs) {
  const sorted = [];
  const add = (name) => {
    if (sorted.includes(name)) return;
    jobs[name].needs.forEach(add);
    sorted.push(name);
  };
  Object.keys(jobs).forEach(add);
  return sorted;
}

// behavior: evidence {result, accepted}, shards (result of a shard job that runs), verify (later suite steps).
function simulate(workflow, behavior) {
  const blocks = jobBlocks(workflow);
  const jobs = Object.fromEntries(Object.entries(blocks).map(([name, block]) => [name, parseJob(block)]));
  const state = { results: {}, outputs: {} };
  for (const name of order(jobs)) {
    if (!shouldRun(name, jobs, state)) { state.results[name] = 'skipped'; continue; }
    if (name === 'evidence') {
      state.results[name] = behavior.evidence.result;
      state.outputs[name] = { accepted: behavior.evidence.accepted };
    } else if (name === 'suite-shards') {
      state.results[name] = behavior.shards;
    } else if (name === 'suite') {
      const decided = runFirstStep(blocks[name], state);
      const needsReports = state.outputs.evidence?.accepted !== 'true';
      state.results[name] = decided && (!needsReports || behavior.verify === 'success') ? 'success' : 'failure';
    } else if (name === 'release-check') {
      state.results[name] = runFirstStep(blocks[name], state) ? 'success' : 'failure';
    } else {
      state.results[name] = 'success';
    }
  }
  return state.results;
}

module.exports = { simulate };
