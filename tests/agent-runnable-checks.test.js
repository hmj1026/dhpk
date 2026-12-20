'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

function guidance(file) {
  return fs.readFileSync(path.join(__dirname, '../skills', file), 'utf8').replace(/\s+/g, ' ');
}

const workflow = guidance('repo-verify/references/workflow.md');
const review = guidance('change-verdict/references/tests/codex-prompt-test-review.md')
  .split('## Review Dimensions')[1].split('## Output Format')[0];

for (const [skill, text] of Object.entries({
  'repo-verify': workflow,
  'tdd-workflow': guidance('tdd-workflow/references/tests.md'),
  'change-verdict': review,
})) {
  test(`${skill} names missing rerun properties as gaps`, () => {
    for (const rule of [/one command/i, /explicit pass or fail/i, /expected and actual values on failure/i,
      /same result across reruns of the same snapshot/i, /repeat during implementation/i,
      /name each missing property as a gap/i]) {
      assert.match(text, rule);
    }
  });

  test(`${skill} excludes incomplete evidence and retains unavailable status`, () => {
    assert.match(text, /skipped, unrun, or manually interpreted checks as not verified, never as passed/i);
    assert.match(text, /unavailable tool or service[^.]*`(?:SKIP|BLOCKED|NOT_RUN)`/);
  });
}

test('missing scripts stay skipped even when the overall verdict passes', () => {
  assert.match(workflow, /Missing scripts\/tools are `SKIP` with their exact reason/);
  assert.match(workflow, /every `SKIP` stage as not verified beside the overall line/i);
});

run('agent-runnable-checks');
