'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { validateTarget } = require('../skills/ui-ux-verify/scripts/validate-target');

// --- validate review capability matrix ---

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

// --- resolve review triggers ---

const resolver = path.resolve(__dirname, '../skills/change-verdict/scripts/resolve-review-triggers.js');
const modules = path.resolve(__dirname, '../modules');

test('review triggers resolve exactly the requested Git scope and configuration', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-review-triggers-'));
  process.on('exit', () => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
  function write(name) {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, 'example\n');
  }
  function resolve(...args) {
    return spawnSync(process.execPath, [resolver, ...args], {
      cwd, encoding: 'utf8',
      env: { ...process.env, DHPK_ACTIVE_MODULES: '', CLAUDE_PLUGIN_OPTION_MODULES: '', CLAUDE_PLUGIN_OPTION_REVIEW_TRIGGER_EXTRA_PATHS: '' },
    });
  }

  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Fixture');
  write('notes.txt');
  write('src/Home.jsx');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  assert.strictEqual(resolve('--staged').stdout, '[]\n');
  write('docs/example.md');
  git('add', 'docs');
  git('commit', '-qm', 'docs');
  write('config/\nAuth.php');
  git('add', 'config');
  write('src/Home.jsx');

  const staged = resolve('--staged', '--extra', 'mig:config/');
  assert.strictEqual(staged.status, 0, staged.stderr);
  assert.deepStrictEqual(JSON.parse(staged.stdout), ['code-reviewer', 'migration-reviewer', 'security-reviewer']);
  const unstagedArgs = ['--unstaged', '--modules-root', modules, '--modules', 'react-19'];
  const unstaged = resolve(...unstagedArgs);
  assert.strictEqual(unstaged.status, 0, unstaged.stderr);
  assert.strictEqual(unstaged.stdout, '["frontend-reviewer"]\n');
  assert.strictEqual(resolve(...unstagedArgs).stdout, unstaged.stdout);
  assert.strictEqual(resolve('--base', base).stdout, '["doc-reviewer"]\n');
  assert.notStrictEqual(resolve('--base', 'does-not-exist').status, 0);
  assert.notStrictEqual(resolve('--staged', '--unstaged').status, 0);
  assert.notStrictEqual(resolve('--staged', '--extra', 'unknown:src/').status, 0);

  fs.mkdirSync(path.join(cwd, '.claude'));
  fs.writeFileSync(path.join(cwd, '.claude/settings.local.json'), JSON.stringify({
    pluginConfigs: { 'dhpk@dhpk': { options: { review_trigger_extra_paths: ['db:src/'] } } },
  }));
  assert.strictEqual(resolve(...unstagedArgs).stdout, '["database-reviewer","frontend-reviewer"]\n');

  git('reset', '-q');
  write('.claude/agents/example.md');
  git('add', '.claude/agents/example.md');
  assert.strictEqual(resolve('--staged').stdout, '["doc-reviewer"]\n');
});

// --- ui ux verify validate target ---

const VALIDATE_TARGET_SCRIPT = path.join(ROOT, 'skills', 'ui-ux-verify', 'scripts', 'validate-target.js');
const VALID_URL = 'https://app.example.test/x';

test('raw URL validation rejects every forbidden character before parsing', () => {
  const forbiddenCharacters = [
    ';', '|', '&', '$', '`', '(', ')', '<', '>', '"', "'", '\\',
    '\n', '\r', ' ', '\t', '\u00a0',
  ];

  for (const character of forbiddenCharacters) {
    const result = validateTarget({ url: `${VALID_URL}${character}` });
    assert.strictEqual(result.status, 'BLOCKED', `character ${JSON.stringify(character)}`);
    assert.strictEqual(result.reason, 'url_forbidden_character');
  }
});

test('URL validation requires a parseable HTTPS URL with a non-empty host', () => {
  assert.strictEqual(validateTarget({ url: 'http://app.example.test/x' }).reason, 'url_scheme');
  assert.strictEqual(validateTarget({ url: 'https://' }).status, 'BLOCKED');
});

test('host allow-list matching is case-insensitive and exact', () => {
  const matched = validateTarget({
    url: 'https://APP.example.test/x',
    allowHosts: ['app.example.test'],
  });
  assert.strictEqual(matched.status, 'PASS');
  assert.strictEqual(matched.host_policy, 'allow-list');

  const mismatch = validateTarget({
    url: 'https://sub.app.example.test/x',
    allowHosts: ['app.example.test'],
  });
  assert.strictEqual(mismatch.status, 'BLOCKED');
  assert.strictEqual(mismatch.reason, 'url_host_not_allowed');
});

test('slug validation accepts the allowed alphabet and rejects empty or unsafe path values', () => {
  assert.deepStrictEqual(validateTarget({ url: VALID_URL, slugs: ['a_b-1'] }), {
    status: 'PASS',
    url: VALID_URL,
    slugs: ['a_b-1'],
    host_policy: 'none',
  });

  for (const slug of ['', 'a/b', '.', '..', 'has space']) {
    const result = validateTarget({ url: VALID_URL, slugs: [slug] });
    assert.strictEqual(result.status, 'BLOCKED', `slug ${JSON.stringify(slug)}`);
    assert.match(result.reason, /^slug_/);
  }
});

test('CLI emits one JSON result and uses the documented PASS and BLOCKED exit codes', () => {
  const pass = spawnSync(process.execPath, [
    VALIDATE_TARGET_SCRIPT, '--url', VALID_URL, '--allow-host', 'app.example.test', '--slug', 'orders', '--slug', 'index',
  ], { encoding: 'utf8' });
  assert.strictEqual(pass.status, 0, pass.stderr);
  assert.deepStrictEqual(JSON.parse(pass.stdout), {
    status: 'PASS',
    url: VALID_URL,
    slugs: ['orders', 'index'],
    host_policy: 'allow-list',
  });
  assert.strictEqual(pass.stdout.trim().split('\n').length, 1);

  const blocked = spawnSync(process.execPath, [VALIDATE_TARGET_SCRIPT, '--url', `${VALID_URL};id`], { encoding: 'utf8' });
  assert.strictEqual(blocked.status, 1, blocked.stderr);
  assert.strictEqual(JSON.parse(blocked.stdout).status, 'BLOCKED');
});

test('CLI reports a missing URL as a usage block with exit code 2 and rejects an empty slug', () => {
  const missingUrl = spawnSync(process.execPath, [VALIDATE_TARGET_SCRIPT], { encoding: 'utf8' });
  assert.strictEqual(missingUrl.status, 2, missingUrl.stderr);
  const usage = JSON.parse(missingUrl.stdout);
  assert.strictEqual(usage.status, 'BLOCKED');
  assert.match(usage.reason, /^usage:/);

  const emptySlug = spawnSync(process.execPath, [VALIDATE_TARGET_SCRIPT, '--url', VALID_URL, '--slug', ''], { encoding: 'utf8' });
  assert.strictEqual(emptySlug.status, 1, emptySlug.stderr);
  assert.strictEqual(JSON.parse(emptySlug.stdout).status, 'BLOCKED');
});

// --- api exec ---

const API_EXEC_SCRIPT = path.join(__dirname, '..', 'skills', 'feature-verify', 'scripts', 'api-exec.sh');

test('executes one request with evidence fields and a request ID', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-api-exec-'));
  try {
    const bin = path.join(tmp, 'bin');
    const log = path.join(tmp, 'curl.log');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nprintf "%s\\n" "$*" > "$CURL_LOG"\nprintf \'{"ok":true}\\n__DHPK_META__ 200 0.125\'\n', { mode: 0o755 });
    const res = spawnSync('bash', [API_EXEC_SCRIPT, 'POST', 'https://test.invalid/query', '{"id":0}'], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CURL_LOG: log },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    const call = fs.readFileSync(log, 'utf8');
    assert.ok(call.includes('-X POST'));
    assert.ok(call.includes('X-Request-ID: feature-verify-'));
    assert.ok(call.includes('--data {"id":0}'));
    assert.ok(res.stdout.includes('http_code=200'));
    assert.ok(res.stdout.includes('latency_seconds=0.125'));
    assert.ok(res.stdout.includes('body={"ok":true}'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('rejects mutating methods before invoking curl', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-api-exec-'));
  try {
    const bin = path.join(tmp, 'bin');
    const invocationMarker = path.join(tmp, 'curl-invoked');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nprintf "invoked\\n" >> "$CURL_INVOKED"\n', { mode: 0o755 });

    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = spawnSync('bash', [API_EXEC_SCRIPT, method, 'https://test.invalid/resource'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CURL_INVOKED: invocationMarker },
      });
      assert.strictEqual(res.status, 2, `${method}: ${res.stderr}`);
      assert.ok(res.stderr.includes('GET or allowlisted POST'), `${method}: ${res.stderr}`);
      assert.strictEqual(fs.existsSync(invocationMarker), false, `${method} must be rejected before curl is invoked`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('propagates curl transport failures without emitting evidence', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-api-exec-'));
  try {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\necho "curl: connection failed" >&2\nexit 7\n', { mode: 0o755 });
    const res = spawnSync('bash', [API_EXEC_SCRIPT, 'GET', 'https://test.invalid/health'], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.strictEqual(res.status, 7);
    assert.ok(res.stderr.includes('curl: connection failed'));
    assert.strictEqual(res.stdout, '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

run('review-routing');
