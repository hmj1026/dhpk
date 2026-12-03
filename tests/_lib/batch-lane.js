'use strict';

// Large hook-replay suites fan out hook batches via xargs -P inside each run-all
// worker. With DHPK_TEST_JOBS=4 on ~4 vCPU CI runners, hookBatchJobsFor yields
// floor(cpus/4)=1, so one worker can sit on a 244-401 s hook suite while peers
// finish in 29-180 s. Run those suites alone first (batch lane, workerCount 1
// so hook batching gets the full CPU count), then schedule the rest normally.

const fs = require('node:fs');

const HOOK_REPLAY_SUITE = /_lib\/hookreplay['"]\)/;

function isHookBatchSuite(file) {
  try {
    return HOOK_REPLAY_SUITE.test(fs.readFileSync(file, 'utf8'));
  } catch (_error) {
    return false;
  }
}

function splitHookBatchLane(files, workerCount) {
  if (workerCount <= 1 || !Array.isArray(files) || files.length === 0) {
    return { lane: [], pooled: files };
  }
  const lane = [];
  const pooled = [];
  for (const file of files) {
    if (isHookBatchSuite(file)) lane.push(file);
    else pooled.push(file);
  }
  if (lane.length === 0 || pooled.length < workerCount) {
    return { lane: [], pooled: files };
  }
  return { lane, pooled };
}

module.exports = {
  isHookBatchSuite,
  splitHookBatchLane,
};
