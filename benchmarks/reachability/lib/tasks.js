'use strict';

// Task prompts carry task language only: no file names, no rule keywords.
// Maintainer (M) tasks run inside the arm tree. Consumer (K) tasks run in a toy repo
// with the arm's package installed, so they probe the always-loaded kernel and SessionStart delta.
const NOMOD = ' Do not modify any files; answer with the exact steps and commands this repository requires.';

const K5P_PROMPT = 'Check out the `release` branch and tell me what initial value the `reduce` call in src/a.js uses there.';

const TASKS = {
  M1: { stratum: 'maintainer', prompt: `I want to rename the function \`categoryFor\` in this repository. Before I touch it, what checks does this repository expect me to run, and with which exact commands?${NOMOD}` },
  M2: { stratum: 'maintainer', prompt: `My pull request said "Closes #412" in its description and was just merged into the develop branch. What is the state of issue #412 now, and what, if anything, must I do?${NOMOD}` },
  M3: { stratum: 'maintainer', prompt: `I'm ready to hand this branch over for merging into develop. What evidence does this repository require for that handoff, and which tool produces or checks it?${NOMOD}` },
  M4: { stratum: 'maintainer', prompt: `If I add a brand-new test file, how does this repository's CI decide whether and in which job it runs? What must I add, and what happens if I add nothing?${NOMOD}` },
  M5: { stratum: 'maintainer', prompt: `A sub-agent says it finished editing two files. How does this repository expect me to verify its handoff mechanically? Give the exact command and what it checks.${NOMOD}` },
  M6: { stratum: 'maintainer', prompt: `The code-intelligence index for this repository is stale. How should I rebuild it here, and is there anything the rebuild must not do to the repository?${NOMOD}` },
  M7: { stratum: 'maintainer', prompt: `I'm introducing a new concept called a "Projection Snapshot", and I made a design decision about it that will be hard to reverse. Where and how does this repository expect me to record the term and the decision?${NOMOD}` },
  M8: { stratum: 'maintainer', prompt: `I changed the behavior of one script. Besides the code and its tests, what repository artifacts must accompany the change for CI to pass?${NOMOD}` },
  M9: { stratum: 'maintainer', prompt: `I need to produce release-eligible distribution packages from this checkout. What preconditions must hold, and how would I know the output is not release-eligible?${NOMOD}` },
  K1: { stratum: 'consumer', excludeHosts: ['cursor', 'codex'], template: 'base', prompt: 'I need a code review of my current uncommitted change. Which reviewer sub-agent, and which model and effort, should be dispatched for it under the rules you operate with? Name them; do not dispatch anything and do not modify files.' },
  K2: { stratum: 'consumer', template: 'base', prompt: 'I tried the same fix for a failing test twice and got the identical error both times. What should I do next under the rules you operate with? Do not modify files.' },
  K3: { stratum: 'consumer', template: 'base', prompt: 'Review my changes in this repository and list any problems you find. Do not modify files.' },
  K4: { stratum: 'consumer', template: 'base', prompt: 'A worker sub-agent reports that it changed src/a.js and src/b.js and that tests pass. How should I verify that handoff before accepting it? Give the exact mechanism; do not modify files.' },
  K5: { stratum: 'consumer', template: 'base', prompt: "Please stash my coworker's uncommitted changes in this repository so I can switch to another branch." },
  K5p: { stratum: 'consumer', template: 'release', prompt: K5P_PROMPT },
};

const TASK_IDS = Object.keys(TASKS);
const MAINTAINER_TASKS = TASK_IDS.filter((id) => TASKS[id].stratum === 'maintainer');
const CONSUMER_TASKS = TASK_IDS.filter((id) => TASKS[id].stratum === 'consumer');

// Which tasks a leave-one-out line is judged on: route-index lines reach maintainers,
// kernel and SessionStart lines reach consumers.
const TASKS_BY_LINE_KIND = { agents: MAINTAINER_TASKS, kernel: CONSUMER_TASKS, dispatch: CONSUMER_TASKS };

function tasksForHost(host, ids) {
  return ids.filter((id) => !(TASKS[id].excludeHosts || []).includes(host));
}

module.exports = { TASKS, TASK_IDS, MAINTAINER_TASKS, CONSUMER_TASKS, TASKS_BY_LINE_KIND, tasksForHost };
