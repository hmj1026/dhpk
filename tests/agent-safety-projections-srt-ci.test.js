'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const root = path.join(__dirname, '..');
const doc = fs.readFileSync(path.join(root, 'docs', 'agent-safety-projections.md'), 'utf8');
const probeWorkflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'srt-ci-probe.yml'), 'utf8');

const CI_RUN = '49258858425';
const SRT_START_ERROR = 'apply-seccomp: write /proc/self/setgroups';

test('projections document records ubuntu-26.04 CI run, namespace, AppArmor, and port probe', () => {
  assert.match(doc, new RegExp(CI_RUN));
  assert.match(doc, /ubuntu-26\.04/);
  assert.match(doc, /unshare --user.*exited 0|user namespaces available/i);
  assert.match(doc, /bwrap-userns-restrict not loaded/);
  assert.match(doc, /kernel\.apparmor_restrict_unprivileged_userns=1/);
  assert.match(doc, /runtime port probe is `NOT_RUN`/i);
  assert.match(doc, new RegExp(SRT_START_ERROR));
  assert.doesNotMatch(doc, /runtime port probe is `PASS`/i);
  assert.match(doc, /PROBE port-allowed: NOT_RUN srt did not start/);
  assert.doesNotMatch(doc, /PROBE port-(allowed|other|malformed): PASS/);
});

test('srt CI probe workflow gates port PROBE lines on srt start', () => {
  assert.match(probeWorkflow, /id:\s*srtstart/);
  assert.match(probeWorkflow, /NOT_RUN srt did not start/);
  assert.match(probeWorkflow, /SRT_STARTED:\s*\$\{\{\s*steps\.srtstart\.outputs\.started\s*\}\}/);
});

run('agent-safety-projections-srt-ci');