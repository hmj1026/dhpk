'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-review-capability-matrix.js');
const MATRIX_REL = 'docs/maintainer/review-capability-gaps.md';

const HEADER = [
  '| Built-in | Observed as | Capability | dhpk counterpart | Status | Evidence | Absorbed in |',
  '| --- | --- | --- | --- | --- | --- | --- |',
].join('\n');

function row(cells) {
  return `| ${cells.join(' | ')} |`;
}

function passingRows() {
  return [
    row(['/simplify', 'bundled-skill', 'Review reuse in the current change', 'skills/code-simplify/SKILL.md', 'covered', '`skills/code-simplify/SKILL.md`', '']),
    row(['/code-review', 'bundled-skill', 'Report findings with a concrete failure scenario', 'skills/diff-review/SKILL.md', 'covered', '`skills/diff-review/SKILL.md`', '']),
    row(['/security-review', 'bundled-command', 'Report injection with an exploit scenario', 'agents/security-reviewer.md', 'covered', '`agents/security-reviewer.md`', '']),
    row(['/review', 'bundled-command', 'Run the same read-only change review as the code-review skill', 'skills/diff-review/SKILL.md', 'covered', '`skills/diff-review/SKILL.md`', '']),
  ];
}

function matrixText(options = {}) {
  const version = options.version === undefined ? 'Claude Code version compared: 1.2.3' : options.version;
  const rows = options.rows || passingRows();
  const extra = options.extra || '';
  return `${version}\n\n${HEADER}\n${rows.join('\n')}\n${extra}`;
}

function writeRepo(matrix, files = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-review-capability-'));
  const defaults = {
    'skills/code-simplify/SKILL.md': 'Review reuse in the current change\n',
    'skills/diff-review/SKILL.md': 'Report findings with a concrete failure scenario\nRun the same read-only change review as the code-review skill\n',
    'agents/security-reviewer.md': 'Report injection with an exploit scenario\n',
    'tests/validate-review-capability-matrix.test.js': 'fixture\n',
    'scripts/ci/validate-review-capability-matrix.js': 'fixture\n',
  };
  for (const [rel, text] of Object.entries({ ...defaults, ...files })) {
    const target = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  if (matrix !== null) {
    const target = path.join(tmp, MATRIX_REL);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, matrix);
  }
  return tmp;
}

function runValidator(root) {
  const result = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function withRepo(matrix, files, fn) {
  const tmp = writeRepo(matrix, files);
  try {
    fn(runValidator(tmp), tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('a complete matrix fixture passes', () => {
  withRepo(matrixText(), {}, (result) => {
    assert.strictEqual(result.status, 0, result.output);
  });
});

test('the repository matrix passes the validator', () => {
  const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', cwd: ROOT });
  assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
});

test('package.json runs the matrix validator from npm run validate', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(
    pkg.scripts['validate:review-capability-matrix'],
    'node scripts/ci/validate-review-capability-matrix.js',
  );
  assert.ok(pkg.scripts.validate.includes('npm run validate:review-capability-matrix'));
});

test('a missing matrix file fails and names the file', () => {
  withRepo(null, {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /docs\/maintainer\/review-capability-gaps\.md/);
  });
});

test('a missing version line fails and names the version line', () => {
  withRepo(matrixText({ version: '# Review capability gaps' }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /Claude Code version compared/);
  });
});

test('a malformed version fails and names the line', () => {
  withRepo(matrixText({ version: 'Claude Code version compared: 1.2' }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /:1:/);
    assert.match(result.output, /1\.2/);
  });
});

test('a built-in with no row fails and names the built-in', () => {
  const rows = passingRows().filter((line) => !line.includes('/review'));
  withRepo(matrixText({ rows }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /\/review/);
  });
});

test('an unknown Observed as value fails and names the line', () => {
  const rows = passingRows();
  rows[0] = row(['/simplify', 'plugin-skill', 'Review reuse in the current change', 'skills/code-simplify/SKILL.md', 'covered', '`skills/code-simplify/SKILL.md`', '']);
  withRepo(matrixText({ rows }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /plugin-skill/);
  });
});

test('an unknown Status value fails and names the line', () => {
  const rows = passingRows();
  rows[1] = row(['/code-review', 'bundled-skill', 'Report findings with a concrete failure scenario', 'skills/diff-review/SKILL.md', 'gap', '`skills/diff-review/SKILL.md`', '']);
  withRepo(matrixText({ rows }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /gap/);
  });
});

test('a covered row citing a missing path fails and names the line', () => {
  const rows = passingRows();
  rows[0] = row(['/simplify', 'bundled-skill', 'Review reuse in the current change', 'skills/missing/SKILL.md', 'covered', '`skills/missing/SKILL.md`', '']);
  withRepo(matrixText({ rows }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /skills\/missing\/SKILL\.md/);
  });
});

test('a gap-absorbed row without a test or validator path fails and names the line', () => {
  const rows = passingRows();
  rows[0] = row(['/simplify', 'bundled-skill', 'When the resolved diff is small, review all four angles in one pass', 'skills/code-simplify/SKILL.md', 'gap-absorbed', '`skills/code-simplify/SKILL.md`', '`skills/code-simplify/SKILL.md`']);
  withRepo(matrixText({ rows }), {
    'skills/code-simplify/SKILL.md': 'When the resolved diff is small, review all four angles in one pass\n',
  }, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /gap-absorbed/);
  });
});

test('a user-skill row that is not not-applicable fails and names the line', () => {
  const rows = passingRows();
  rows[1] = row(['/code-review', 'user-skill', 'Report findings with a concrete failure scenario', 'skills/diff-review/SKILL.md', 'covered', '`skills/diff-review/SKILL.md`', '']);
  withRepo(matrixText({ rows }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /user-skill/);
  });
});

test('an absent row that is not not-applicable fails and names the line', () => {
  const rows = passingRows();
  rows[3] = row(['/review', 'absent', 'No capability claimed', 'skills/diff-review/SKILL.md', 'covered', '`skills/diff-review/SKILL.md`', '']);
  withRepo(matrixText({ rows }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /absent/);
  });
});

test('a fenced code block fails and names the line', () => {
  withRepo(matrixText({ extra: '\n```\npasted built-in text\n```\n' }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /fenced|```/);
  });
});

test('a blockquote line fails and names the line', () => {
  withRepo(matrixText({ extra: '\n> pasted built-in text\n' }), {}, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /blockquote|>/);
  });
});

test('a gap-absorbed row fails when the absorbed capability is missing from the counterpart', () => {
  const rows = passingRows();
  rows[0] = row(['/simplify', 'bundled-skill', 'When the resolved diff is small, review all four angles in one pass', 'skills/code-simplify/SKILL.md', 'gap-absorbed', '`skills/code-simplify/SKILL.md`', '`tests/validate-review-capability-matrix.test.js`']);
  withRepo(matrixText({ rows }), {
    'skills/code-simplify/SKILL.md': 'Review reuse in the current change\n',
  }, (result) => {
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /When the resolved diff is small, review all four angles in one pass/);
  });
});

run('validate-review-capability-matrix');
