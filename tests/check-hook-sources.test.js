'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { fileTimeoutMs } = require('./run-all');
const { ensureHookBytecode } = require('./_lib/hook-bytecode');
const { SHELLCHECK_VERSION, SHELLCHECK_LINUX_SHA256, main } = require('../scripts/ci/check-hook-shellcheck');
const { parseTimeoutHints, compareTimeoutHints } = require('../scripts/ci/check-timeout-hints');

// --- check hook shellcheck ---

// Bounded hook ShellCheck gate: required CI fails closed when the pinned
// binary is missing, mismatched, or reports warning-or-higher; local optional
// mode SKIPs instead of claiming PASS.

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'check-hook-shellcheck.js');

function scratch(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeHookTree(root, files) {
  for (const [relative, body] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
}

function writeFakeShellcheck(dir, {
  version = SHELLCHECK_VERSION,
  checkExit = 0,
  checkOutput = '',
  checkMarker = '',
} = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'shellcheck');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2);',
    `const version = ${JSON.stringify(version)};`,
    `const checkExit = ${JSON.stringify(checkExit)};`,
    `const checkOutput = ${JSON.stringify(checkOutput)};`,
    `const checkMarker = ${JSON.stringify(checkMarker)};`,
    "if (args[0] === '--version') {",
    "  process.stdout.write('ShellCheck - shell script analysis tool\\nversion: ' + version + '\\n');",
    '  process.exit(0);',
    '}',
    "if (checkMarker) require('node:fs').writeFileSync(checkMarker, 'ran');",
    'process.stderr.write(checkOutput);',
    'process.exit(checkExit);',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.chmodSync(bin, 0o755);
  return bin;
}

function envWithPath(binDir) {
  return { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` };
}

function emptyPathEnv() {
  return { ...process.env, PATH: '/dev/null/dhpk-no-shellcheck' };
}

function hookFixture() {
  const root = scratch('dhpk-hook-shellcheck-');
  writeHookTree(root, {
    'scripts/hooks/ok.sh': '#!/bin/bash\ntrue\n',
    'scripts/hooks/_lib/lib.sh': '#!/bin/bash\ntrue\n',
    'scripts/install.sh': '#!/bin/bash\necho $UNQUOTED\n',
    'modules/python/hooks/py.sh': '#!/bin/bash\necho $UNQUOTED\n',
  });
  return root;
}

test('required mode fails when shellcheck is missing and does not SKIP', () => {
  const root = hookFixture();
  try {
    const result = main({ root, mode: 'required', env: emptyPathEnv() });
    assert.strictEqual(result.status, 'FAIL', JSON.stringify(result));
    assert.ok(result.errors.some((error) => /shellcheck/i.test(error) && /PATH/i.test(error)), result.errors.join('\n'));
    assert.ok(result.errors.some((error) => error.includes(SHELLCHECK_VERSION)), result.errors.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('optional mode SKIPs when shellcheck is missing and does not claim PASS', () => {
  const root = hookFixture();
  try {
    const result = main({ root, mode: 'optional', env: emptyPathEnv() });
    assert.strictEqual(result.status, 'SKIP', JSON.stringify(result));
    assert.match(result.skipReason, /shellcheck/i);
    assert.match(result.skipReason, new RegExp(SHELLCHECK_VERSION));
    assert.match(result.skipReason, /sha256:/i);
    assert.deepStrictEqual(result.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('required mode fails on a version mismatch', () => {
  const root = hookFixture();
  const binDir = scratch('dhpk-shellcheck-bin-');
  const checkMarker = path.join(binDir, 'check-ran');
  try {
    writeFakeShellcheck(binDir, { version: '0.10.0', checkMarker });
    const result = main({ root, mode: 'required', env: envWithPath(binDir) });
    assert.strictEqual(result.status, 'FAIL', JSON.stringify(result));
    assert.ok(result.errors.some((error) => /0\.10\.0/.test(error) && error.includes(SHELLCHECK_VERSION)), result.errors.join('\n'));
    assert.strictEqual(fs.existsSync(checkMarker), false, 'required mode must not run diagnostics for a mismatched version');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('optional mode reports a clean non-pinned run on a version mismatch', () => {
  const root = hookFixture();
  const binDir = scratch('dhpk-shellcheck-bin-');
  try {
    writeFakeShellcheck(binDir, { version: '0.10.0' });
    const result = main({ root, mode: 'optional', env: envWithPath(binDir) });
    assert.strictEqual(result.status, 'NON_PINNED_PASS', JSON.stringify(result));
    assert.strictEqual(result.version, '0.10.0');
    assert.strictEqual(result.diagnostics, '');
    assert.deepStrictEqual(result.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('optional mode does not report a clean pass when a non-pinned run fails silently', () => {
  const root = hookFixture();
  const binDir = scratch('dhpk-shellcheck-bin-');
  try {
    writeFakeShellcheck(binDir, { version: '0.10.0', checkExit: 2 });
    const result = main({ root, mode: 'optional', env: envWithPath(binDir) });
    assert.strictEqual(result.status, 'ADVISORY', JSON.stringify(result));
    assert.match(result.diagnostics, /exited 2 with no output/);
    const cli = spawnSync(process.execPath, [SCRIPT, '--mode', 'optional', '--root', root], {
      encoding: 'utf8',
      env: envWithPath(binDir),
    });
    assert.strictEqual(cli.status, 0, cli.stderr);
    assert.match(cli.stdout.split(/\r?\n/, 1)[0], /^ADVISORY:/);
    assert.doesNotMatch(cli.stdout, /NON-PINNED PASS/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('optional mode returns advisory status, actual version, and full diagnostics on a version mismatch', () => {
  const root = hookFixture();
  const binDir = scratch('dhpk-shellcheck-bin-');
  const diagnostics = [
    'scripts/hooks/ok.sh:1:1: warning: example unused variable SC2034',
    'scripts/hooks/ok.sh:2:1: warning: example unquoted variable SC2086',
  ].join('\n');
  try {
    writeFakeShellcheck(binDir, {
      version: '0.10.0',
      checkExit: 1,
      checkOutput: `${diagnostics}\n`,
    });
    const result = main({ root, mode: 'optional', env: envWithPath(binDir) });
    assert.strictEqual(result.status, 'ADVISORY', JSON.stringify(result));
    assert.strictEqual(result.version, '0.10.0');
    assert.strictEqual(result.diagnostics, diagnostics);
    assert.deepStrictEqual(result.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('optional CLI prints a version-mismatch advisory and its full diagnostics with exit 0', () => {
  const root = hookFixture();
  const binDir = scratch('dhpk-shellcheck-bin-');
  const diagnostics = [
    'scripts/hooks/ok.sh:1:1: warning: example unused variable SC2034',
    'scripts/hooks/ok.sh:2:1: warning: example unquoted variable SC2086',
  ].join('\n');
  try {
    writeFakeShellcheck(binDir, {
      version: '0.10.0',
      checkExit: 1,
      checkOutput: `${diagnostics}\n`,
    });
    const result = spawnSync(process.execPath, [SCRIPT, '--mode', 'optional', '--root', root], {
      encoding: 'utf8',
      env: envWithPath(binDir),
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout.split(/\r?\n/, 1)[0], /^ADVISORY:/);
    assert.ok(result.stdout.includes('actual version 0.10.0'), result.stdout);
    assert.ok(result.stdout.includes(`pinned version ${SHELLCHECK_VERSION}`), result.stdout);
    assert.ok(result.stdout.includes(`CI uses pinned version ${SHELLCHECK_VERSION}`), result.stdout);
    assert.ok(result.stdout.includes(diagnostics), result.stdout);
    assert.doesNotMatch(result.stdout, /^PASS:/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('optional CLI identifies a clean version-mismatch run as non-pinned', () => {
  const root = hookFixture();
  const binDir = scratch('dhpk-shellcheck-bin-');
  try {
    writeFakeShellcheck(binDir, { version: '0.10.0' });
    const result = spawnSync(process.execPath, [SCRIPT, '--mode', 'optional', '--root', root], {
      encoding: 'utf8',
      env: envWithPath(binDir),
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout.split(/\r?\n/, 1)[0], /^NON-PINNED PASS:/);
    assert.ok(result.stdout.includes('non-pinned version 0.10.0'), result.stdout);
    assert.ok(result.stdout.includes(`pinned version ${SHELLCHECK_VERSION}`), result.stdout);
    assert.doesNotMatch(result.stdout, /^PASS:/m);
    assert.doesNotMatch(result.stdout, /^SKIP:/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('required mode fails on a warning-or-higher finding', () => {
  const root = hookFixture();
  const binDir = scratch('dhpk-shellcheck-bin-');
  try {
    writeFakeShellcheck(binDir, {
      checkExit: 1,
      checkOutput: 'scripts/hooks/ok.sh:1:1: warning: example SC2086\n',
    });
    const result = main({ root, mode: 'required', env: envWithPath(binDir) });
    assert.strictEqual(result.status, 'FAIL', JSON.stringify(result));
    assert.ok(result.errors.some((error) => /SC2086/.test(error)), result.errors.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('required mode PASSes a matching clean ShellCheck run', () => {
  const root = hookFixture();
  const binDir = scratch('dhpk-shellcheck-bin-');
  try {
    writeFakeShellcheck(binDir, { checkExit: 0, checkOutput: '' });
    const result = main({ root, mode: 'required', env: envWithPath(binDir) });
    assert.strictEqual(result.status, 'PASS', JSON.stringify(result));
    assert.deepStrictEqual(result.errors, []);
    assert.strictEqual(result.version, SHELLCHECK_VERSION);
    const relative = result.files.map((file) => path.relative(root, file).split(path.sep).join('/')).sort();
    assert.deepStrictEqual(relative, ['scripts/hooks/_lib/lib.sh', 'scripts/hooks/ok.sh']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('the optional CLI SKIPs with exit 0 when the tool is missing', () => {
  const root = hookFixture();
  try {
    const result = spawnSync(process.execPath, [SCRIPT, '--mode', 'optional', '--root', root], {
      encoding: 'utf8',
      env: emptyPathEnv(),
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /^SKIP:/m);
    assert.doesNotMatch(result.stdout, /^PASS:/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the required CLI fails with exit 1 when the tool is missing', () => {
  const root = hookFixture();
  try {
    const result = spawnSync(process.execPath, [SCRIPT, '--mode', 'required', '--root', root], {
      encoding: 'utf8',
      env: emptyPathEnv(),
    });
    assert.notStrictEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /^PASS:/m);
    assert.doesNotMatch(result.stdout, /^SKIP:/m);
    assert.match(result.stderr, /shellcheck/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CI installs the pinned ShellCheck and runs it required on non-light plans', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.doesNotMatch(workflow, /^  shellcheck:/m);
  assert.match(workflow, /if:\s*steps\.plan\.outputs\.mode\s*!=\s*'light'/);
  assert.match(workflow, new RegExp(SHELLCHECK_LINUX_SHA256));
  assert.match(workflow, /node scripts\/ci\/check-hook-shellcheck\.js --mode required --expect-version "\$SHELLCHECK_VERSION"/);
  assert.match(workflow, /sha256sum -c -/);
  const harness = workflow.slice(workflow.indexOf('name: Harness structure'));
  assert.doesNotMatch(harness.slice(0, 400), /check-hook-shellcheck/);
});

test('the live hook tree is in the bounded ShellCheck scope', () => {
  const result = main({ root: ROOT, mode: 'optional', env: emptyPathEnv() });
  const relative = result.files.map((file) => path.relative(ROOT, file).split(path.sep).join('/'));
  assert.ok(relative.includes('scripts/hooks/check-plugin-version.sh'), relative.join('\n'));
  assert.ok(relative.includes('scripts/hooks/_lib/session-env.sh'), relative.join('\n'));
  assert.ok(!relative.some((file) => file.startsWith('scripts/install') || file.startsWith('modules/')), relative.join('\n'));
});

// --- check portability ---

// Coverage for scripts/check-portability.sh — static portability gate:
// bash -n syntax check + grep for bash4/GNU-only idioms across
// scripts/**/*.sh and modules/**/*.sh.

const CHECK_PORTABILITY_SCRIPT = path.join(ROOT, 'scripts', 'check-portability.sh');

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', CHECK_PORTABILITY_SCRIPT], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
});

test('current repo scripts pass the portability gate (exit 0)', () => {
  const res = spawnSync('bash', [CHECK_PORTABILITY_SCRIPT], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0, `expected clean pass, got status ${res.status}\n${res.stderr}`);
  assert.ok(res.stdout.includes('OK'), res.stdout);
});

test('flags a non-portable idiom (declare -A) in a fixture plugin tree', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-portability-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'modules'), { recursive: true });
    fs.copyFileSync(CHECK_PORTABILITY_SCRIPT, path.join(tmp, 'scripts', 'check-portability.sh'));
    fs.writeFileSync(
      path.join(tmp, 'scripts', 'bad.sh'),
      '#!/usr/bin/env bash\ndeclare -A foo\necho "${foo[bar]}"\n'
    );
    const res = spawnSync('bash', [path.join(tmp, 'scripts', 'check-portability.sh')], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.ok(res.stderr.includes("NON-PORTABLE IDIOM 'declare -A'"), res.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('flags a bash syntax error in a fixture plugin tree', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-portability-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'modules'), { recursive: true });
    fs.copyFileSync(CHECK_PORTABILITY_SCRIPT, path.join(tmp, 'scripts', 'check-portability.sh'));
    fs.writeFileSync(path.join(tmp, 'scripts', 'broken.sh'), '#!/usr/bin/env bash\nif [ 1 -eq 1 ]; then\necho "no fi"\n');
    const res = spawnSync('bash', [path.join(tmp, 'scripts', 'check-portability.sh')], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.ok(res.stderr.includes('SYNTAX FAIL'), res.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reports "no scripts found" and exits 1 when run outside scripts/modules trees', () => {
  // PLUGIN_ROOT is derived from dirname($0)/.., so placing the copy outside a
  // scripts/ dir means the "$PLUGIN_ROOT/scripts" and "$PLUGIN_ROOT/modules"
  // find roots exist-but-empty (or don't exist) — no .sh files found at all,
  // including no self-match, so the empty-result branch fires.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-portability-'));
  try {
    fs.mkdirSync(path.join(tmp, 'other'), { recursive: true });
    fs.copyFileSync(CHECK_PORTABILITY_SCRIPT, path.join(tmp, 'other', 'check-portability.sh'));
    const res = spawnSync('bash', [path.join(tmp, 'other', 'check-portability.sh')], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.ok(res.stdout.includes('no scripts found'), res.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function gateOnFixture(scriptBody) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-portability-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'modules'), { recursive: true });
    fs.copyFileSync(CHECK_PORTABILITY_SCRIPT, path.join(tmp, 'scripts', 'check-portability.sh'));
    fs.writeFileSync(path.join(tmp, 'scripts', 'fixture.sh'), scriptBody);
    return spawnSync('bash', [path.join(tmp, 'scripts', 'check-portability.sh')], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30000,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('flags a large file whose idiom sits early (no SIGPIPE false negative)', () => {
  // grep -q exits at the first hit; a pipe from printf would then fail under
  // pipefail and hide the idiom once the text exceeds the pipe buffer.
  const padding = 'echo padding line to push the file past the pipe buffer size\n'.repeat(8000);
  const res = gateOnFixture(`#!/usr/bin/env bash\ndeclare -A early\n${padding}`);
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  assert.ok(res.stderr.includes("NON-PORTABLE IDIOM 'declare -A'"), res.stderr);
});

test('flags mapfile and readarray used as commands', () => {
  for (const line of ['mapfile -t rows < input.txt', 'if true; then readarray -t rows < input.txt; fi']) {
    const res = gateOnFixture(`#!/usr/bin/env bash\n${line}\n`);
    assert.strictEqual(res.status, 1, `${line}\n${res.stdout}${res.stderr}`);
    assert.ok(res.stderr.includes("NON-PORTABLE IDIOM 'mapfile/readarray'"), res.stderr);
  }
});

test('treats builtin names in case patterns and regexes as data', () => {
  const res = gateOnFixture([
    '#!/usr/bin/env bash',
    'case "$1" in',
    '    mapfile|readarray) echo builtin ;;',
    'esac',
    "re_kw='(^|[^A-Za-z0-9_])(declare|readarray|mapfile|compgen)([^A-Za-z0-9_]|$)'",
    '',
  ].join('\n'));
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
});

test('flags positional and indirect case-conversion expansions', () => {
  for (const expansion of ['${1,,}', '${!name^^}']) {
    const res = gateOnFixture(`#!/usr/bin/env bash\nx="${expansion}"\n`);
    assert.strictEqual(res.status, 1, `${expansion}\n${res.stdout}${res.stderr}`);
    assert.ok(res.stderr.includes('NON-PORTABLE IDIOM'), res.stderr);
  }
});

test('flags single-line heredoc inside $(...) command substitution', () => {
  const res = gateOnFixture([
    '#!/usr/bin/env bash',
    "out=\"$(python3 - <<'PY'",
    'print("hi")',
    'PY',
    ')"',
    '',
  ].join('\n'));
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  assert.ok(res.stderr.includes("NON-PORTABLE IDIOM 'heredoc inside $(...)'"), res.stderr);
});

test('flags multi-line heredoc inside $(...) command substitution', () => {
  const res = gateOnFixture([
    '#!/usr/bin/env bash',
    'out="$(',
    '    VAR=1 \\',
    "    python3 <<'PY'",
    'print("hi")',
    'PY',
    ')"',
    '',
  ].join('\n'));
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  assert.ok(res.stderr.includes("NON-PORTABLE IDIOM 'heredoc inside $(...)'"), res.stderr);
});

test('ignores heredoc outside $(...), here-strings, arithmetic <<, comments, and quoted "<<-" literals', () => {
  const res = gateOnFixture([
    '#!/usr/bin/env bash',
    'helper() {',
    "    python3 - <<'PY'",
    's = "$(cat <<EOF)"',
    'PY',
    '}',
    'out="$(helper)"',
    'ch="<<-"',
    'inside="$(',
    '    # comment mentioning <<EOF',
    '    ch="<<-"',
    '    lit=\'<<EOF\'',
    '    n=$(( 1 << 2 ))',
    '    cat <<< "$n"',
    ')"',
    '',
  ].join('\n'));
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
});

// --- check timeout hints ---

const TIMEOUT_HINTS_SCRIPT = path.join(ROOT, 'scripts', 'ci', 'check-timeout-hints.js');

const runAllWith = (hints) => `'use strict';

// Per-file timeout floors.
const TIMEOUT_HINTS = Object.freeze({
${Object.entries(hints).map(([file, ms]) => `  // why ${file}\n  '${file}': ${ms},`).join('\n')}
});

module.exports = { TIMEOUT_HINTS };
`;

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

// A repository whose base commit holds `base` hints and whose working tree holds `head` hints.
function withRepo(base, head, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-timeout-hints-'));
  try {
    fs.mkdirSync(path.join(root, 'tests'));
    fs.writeFileSync(path.join(root, 'tests', 'run-all.js'), runAllWith(base));
    git(root, 'init', '-q');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'add', '-A');
    git(root, 'commit', '--no-verify', '-qm', 'base');
    const baseSha = git(root, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(root, 'tests', 'run-all.js'), runAllWith(head));
    return body({ root, baseSha });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function check({ root, baseSha }, extra = []) {
  return spawnSync(process.execPath, [TIMEOUT_HINTS_SCRIPT, '--base-sha', baseSha, '--base-ref', 'develop', ...extra], { cwd: root, encoding: 'utf8' });
}

const BASE = { 'alpha.test.js': 240000, 'beta.test.js': 300000 };

test('an unchanged TIMEOUT_HINTS passes', () => withRepo(BASE, BASE, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 0, result.stderr);
}));

test('a new entry fails and names the file and its value', () => withRepo(BASE, { ...BASE, 'gamma.test.js': 200000 }, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /gamma\.test\.js.*new TIMEOUT_HINTS entry.*200000 ms/);
  assert.match(result.stderr, /split the file or make its cases cheaper/);
}));

test('a raised value fails and names the file, the old value and the new one', () => withRepo(BASE, { ...BASE, 'alpha.test.js': 240001 }, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /alpha\.test\.js.*raised from 240000 ms to 240001 ms/);
  assert.ok(!/beta\.test\.js/.test(result.stderr), result.stderr);
}));

test('a lowered value passes', () => withRepo(BASE, { ...BASE, 'alpha.test.js': 200000 }, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 0, result.stderr);
}));

test('a removed entry passes', () => withRepo(BASE, { 'alpha.test.js': 240000 }, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 0, result.stderr);
}));

test('a base commit that cannot be read fails with the fetch command', () => withRepo(BASE, BASE, (repo) => {
  const result = check({ ...repo, baseSha: 'f'.repeat(40) });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /cannot read tests\/run-all\.js at ffffffffffffffffffffffffffffffffffffffff/);
  assert.match(result.stderr, /git fetch origin develop/);
}));

test('a base without a TIMEOUT_HINTS literal fails instead of passing', () => withRepo(BASE, BASE, (repo) => {
  fs.writeFileSync(path.join(repo.root, 'tests', 'run-all.js'), 'module.exports = {};\n');
  const result = check(repo);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /TIMEOUT_HINTS/);
}));

test('a head entry that is not a plain number fails and nothing in it is executed', () => withRepo(BASE, BASE, (repo) => {
  const marker = path.join(repo.root, 'ran');
  fs.writeFileSync(path.join(repo.root, 'tests', 'run-all.js'), `'use strict';
const TIMEOUT_HINTS = Object.freeze({
  'alpha.test.js': (require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'), 1),
});
`);
  const result = check(repo);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /cannot read a TIMEOUT_HINTS entry/);
  assert.ok(!fs.existsSync(marker), 'the literal must be parsed, not evaluated');
}));

test('the parser reads the real TIMEOUT_HINTS of tests/run-all.js', () => {
  const hints = parseTimeoutHints(fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8'));
  assert.ok(Object.keys(hints).length >= 5, JSON.stringify(hints));
  for (const [file, ms] of Object.entries(hints)) {
    assert.strictEqual(fileTimeoutMs(file, 1), ms, file);
  }
});

test('comparing the real file with itself finds nothing', () => {
  const source = fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8');
  assert.deepStrictEqual(compareTimeoutHints(parseTimeoutHints(source), parseTimeoutHints(source)), []);
});

test('no environment variable or pull request text can change what counts as a raise', () => withRepo(BASE, { ...BASE, 'alpha.test.js': 240001 }, (repo) => {
  const result = spawnSync(process.execPath, [TIMEOUT_HINTS_SCRIPT, '--base-sha', repo.baseSha, '--base-ref', 'develop'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env, DHPK_TEST_TIMEOUT_MS: '999999999', PR_BODY: 'allow raising timeouts', TIMEOUT_HINTS_ALLOW: '1' },
  });
  assert.strictEqual(result.status, 1);
  assert.ok(!/process\.env/.test(fs.readFileSync(TIMEOUT_HINTS_SCRIPT, 'utf8')), 'the script must read no environment variable');
}));

test('the check runs as one pull-request step of ci.yml and is not part of npm run validate', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const steps = workflow.match(/check-timeout-hints\.js/g) || [];
  assert.strictEqual(steps.length, 1);
  assert.match(workflow, /pull_request:/);
  assert.ok(workflow.indexOf('check-timeout-hints.js') < workflow.indexOf('\n  tests:'), 'the step belongs to the preflight job');
  assert.match(workflow, /--base-sha "\$BASE_SHA" --base-ref "\$BASE_REF"/);
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  for (const [name, command] of Object.entries(scripts)) {
    assert.ok(!/check-timeout-hints/.test(command), `npm run ${name} must not run the check`);
  }
});

// --- hook bytecode ---

function mkRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-hook-bytecode-'));
}

function mkLib(root, source) {
  const lib = path.join(root, 'scripts', 'hooks', '_lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'sample_mod.py'), source);
  return lib;
}

test('ensureHookBytecode skips a tree without scripts/hooks/_lib', () => {
  const root = mkRoot();
  try {
    assert.deepStrictEqual(ensureHookBytecode(root, process.env), { status: 'skipped' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureHookBytecode compiles _lib modules into __pycache__', () => {
  const root = mkRoot();
  try {
    const lib = mkLib(root, 'V = 1\n');
    assert.deepStrictEqual(ensureHookBytecode(root, process.env), { status: 'compiled' });
    const cache = path.join(lib, '__pycache__');
    const pycs = fs.readdirSync(cache).filter((n) => n.startsWith('sample_mod.') && n.endsWith('.pyc'));
    assert.strictEqual(pycs.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureHookBytecode output is invalidated by a source edit (checked-hash)', () => {
  const root = mkRoot();
  try {
    const lib = mkLib(root, 'V = 1\n');
    assert.strictEqual(ensureHookBytecode(root, process.env).status, 'compiled');
    fs.writeFileSync(path.join(lib, 'sample_mod.py'), 'V = 2\n');
    const out = spawnSync('python3', ['-B', '-c', 'import sample_mod; print(sample_mod.V)'], {
      cwd: lib,
      encoding: 'utf8',
    });
    assert.strictEqual(out.status, 0, out.stderr);
    assert.strictEqual(out.stdout.trim(), '2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('check-hook-sources');
