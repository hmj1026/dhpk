'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

test('writes test line counts, hook size, and script coverage', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-reduction-baseline-'));
  const script = path.resolve(__dirname, '../scripts/ci/test-reduction-baseline.js');

  try {
    const fixtures = {
      'tests/a.test.js': 'one\ntwo\n',
      'tests/nested/helper.js': 'unterminated line',
      'tests/fixtures/excluded.js': 'fixture\n',
      'tests/not-javascript.txt': 'ignored\n',
      'scripts/validate/test-hooks.sh': '#!/bin/bash\n\ntrue\n',
      '.coverage/coverage-summary.json': JSON.stringify({
        total: { lines: { total: 4, covered: 3, pct: 75 } },
        [path.join(root, 'scripts/example.js')]: { lines: { pct: 75 } },
        [path.join(root, 'scripts-other/excluded.js')]: { lines: { pct: 0 } },
      }),
    };
    for (const [file, contents] of Object.entries(fixtures)) {
      const destination = path.join(root, file);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, contents);
    }

    execFileSync(process.execPath, [script], { cwd: root });
    const baseline = JSON.parse(fs.readFileSync(path.join(root, 'docs/evidence/test-reduction-baseline.json'), 'utf8'));
    assert.deepEqual(baseline, {
      tests: {
        fileCount: 2,
        totalLines: 3,
        linesByFile: { 'tests/a.test.js': 2, 'tests/nested/helper.js': 1 },
      },
      hookTestLines: 3,
      scriptCoverage: {
        lines: { total: 4, covered: 3, pct: 75 },
        linePctByFile: { 'scripts/example.js': 75 },
      },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('test-reduction-baseline');
