'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const fixturePath = path.join(__dirname, 'fixtures', 'agent-safety-policy', 'conformance.json');
const cases = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

test('only the local profile can grant runtimeRead', () => {
  const { loadPolicy } = require('../scripts/lib/agent-safety-policy');
  assert.throws(() => loadPolicy({ ...cases[0].policy, runtimeRead: ['/usr'] }), /runtimeRead/);
});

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
    const realpath = entry.realpaths === null
      ? undefined
      : (candidate) => {
          if (entry.realpaths && Object.hasOwn(entry.realpaths, candidate)) {
            const mapped = entry.realpaths[candidate];
            if (mapped === null) {
              const error = new Error(`ENOENT: no such file or directory, realpath '${candidate}'`);
              error.code = 'ENOENT';
              throw error;
            }
            return mapped || candidate;
          }
          return candidate;
        };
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

test('spec explicitly denies empty or unmatched network destinations', () => {
  const specification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-safety-policy.md'), 'utf8');
  assert.equal(specification.includes('An empty repository or profile `network` list MUST deny every destination.'), true);
  assert.equal(specification.includes('Any destination that does not match an entry in both lists MUST be denied.'), true);
});

test('spec defines Windows absolute and ambiguous path forms', () => {
  const specification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-safety-policy.md'), 'utf8');
  const normalizedSpecification = specification.replace(/\s+/g, ' ');
  assert.equal(normalizedSpecification.includes('Windows absolute paths MUST use either a drive-rooted form such as `C:/repo` or a UNC form such as `//server/share/repo`.'), true);
  assert.equal(normalizedSpecification.includes('Drive-relative and root-relative Windows paths MUST be rejected.'), true);
});

test('spec defines the portable conformance fixture adapter contract', () => {
  const specification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-safety-policy.md'), 'utf8');
  const normalizedSpecification = specification.replace(/\s+/g, ' ');
  assert.equal(normalizedSpecification.includes('For `expected: "invalid"`, the adapter MUST require `loadPolicy(policy)` to reject.'), true);
  assert.equal(normalizedSpecification.includes('For `expected: "allow"` or `"deny"`, the adapter MUST pass `policy`, `profile`, `workspace`, `home`, `op`, `path`, and optional `agent` to its implementation, then compare its boolean `allowed` result'), true);
  assert.equal(normalizedSpecification.includes('If `realpaths` is omitted, unmapped candidates resolve to themselves; if `realpaths` is `null`, the adapter MUST omit `realpath`.'), true);
});

test('spec requires canonicalizing every compared path through one resolver', () => {
  const specification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-safety-policy.md'), 'utf8');
  const normalizedSpecification = specification.replace(/\s+/g, ' ');
  assert.equal(normalizedSpecification.includes('Before any containment, protected-path, policy-file, or profile-resource comparison, an implementation MUST canonicalize the normalized absolute workspace root, requested path, repository policy file path, and each profile resource root it uses through the same resolver.'), true);
  assert.equal(normalizedSpecification.includes('On POSIX, a backslash is a literal filename character; implementations MUST normalize only native path separators or MUST reject ambiguous backslash input.'), true);
});

run('agent-safety-policy');
