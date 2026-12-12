'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const fixturePath = path.join(__dirname, 'fixtures', 'agent-safety-policy', 'conformance.json');
const cases = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

for (const entry of cases) {
  test(entry.name, () => {
    const { loadPolicy, decide } = require('../scripts/lib/agent-safety-policy');
    let policy;
    try {
      policy = loadPolicy(entry.policy);
    } catch (error) {
      assert.equal(entry.expected, 'invalid', `unexpected invalid policy: ${error.message}`);
      return;
    }

    assert.notEqual(entry.expected, 'invalid', 'expected loadPolicy to reject this policy');
    const realpath = entry.realpaths
      ? (candidate) => entry.realpaths[candidate] || candidate
      : undefined;
    const result = decide({
      policy,
      profile: entry.profile,
      workspace: entry.workspace,
      home: entry.home,
      op: entry.op,
      path: entry.path,
      agent: entry.agent,
      realpath,
    });
    assert.equal(typeof result.allowed, 'boolean', 'decision must include a boolean allowed value');
    assert.equal(result.allowed, entry.expected === 'allow', result.reason);
    assert.equal(typeof result.reason, 'string', 'decision must include a reason');
  });
}

run('agent-safety-policy');
