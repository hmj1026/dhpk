'use strict';

// Guardrail for repository JavaScript: every tracked or new .js/.cjs file must
// parse as CommonJS, and modules marked `dhpk:read-only-planner` must stay
// read-only and read untrusted files through descriptors, never readFileSync.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { checkFiles, main, PLANNER_MARKER } = require('../scripts/ci/validate-js-guardrails');

const ROOT = path.join(__dirname, '..');
const RUNTIME_GUIDANCE_MARKER = 'dhpk:runtime-guidance-test';
const HARNESS_TAIL = "const { run } = require('./_lib/tinytest');\nrun('fixture');\n";

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-js-guardrails-'));
  for (const [relativePath, source] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  return root;
}

function errorsFor(files) {
  const root = fixture(files);
  try {
    return checkFiles(root, Object.keys(files));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runtimeGuidanceErrors(source) {
  const root = fixture({
    'package.json': JSON.stringify({ version: '9.9.9-fixture' }),
    'tests/runtime-guidance.test.js': source,
  });
  try {
    return checkFiles(root, ['tests/runtime-guidance.test.js']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const planner = (body) => `'use strict';\n// ${PLANNER_MARKER}\nconst fs = require('node:fs');\n${body}\n`;
const runtimeGuidance = (body) => `'use strict';\n// ${RUNTIME_GUIDANCE_MARKER}\nconst fs = require('node:fs');\n${body}\n${HARNESS_TAIL}`;

test('the real repository satisfies the JavaScript guardrails', () => {
  const result = main(ROOT);
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
  assert.ok(result.checked > 0, 'repository scan must not be empty');
});

test('a syntax error is reported with its file', () => {
  const errors = errorsFor({ 'scripts/broken.js': "'use strict';\nfunction ( {\n" });
  assert.strictEqual(errors.length, 1);
  assert.ok(errors[0].startsWith('scripts/broken.js: syntax:'), errors[0]);
});

test('a shebang script parses', () => {
  assert.deepStrictEqual(errorsFor({ 'bin/tool.js': "#!/usr/bin/env node\n'use strict';\nconsole.log(1);\n" }), []);
});

test('a marked planner may not use readFileSync', () => {
  const errors = errorsFor({ 'scripts/lib/x-plan.js': planner("fs.readFileSync('a');") });
  assert.deepStrictEqual(errors, ['scripts/lib/x-plan.js: read-only planner uses readFileSync; read through a descriptor opened with O_NOFOLLOW']);
});

test('a marked planner may not call any write API', () => {
  for (const call of ['fs.writeFileSync(a, b);', 'fs.mkdirSync(a);', 'fs.rmSync(a);', 'fs.renameSync(a, b);', 'fs.createWriteStream(a);', 'fs.promises.writeFile(a, b);']) {
    const errors = errorsFor({ 'scripts/lib/x-plan.js': planner(call) });
    assert.strictEqual(errors.length, 1, `${call} -> ${errors.join('; ')}`);
    assert.ok(errors[0].includes('read-only planner uses write API'), errors[0]);
  }
});

test('destructured, aliased, bracketed, and promise-based write APIs are caught', () => {
  for (const call of [
    "const { writeFileSync } = require('node:fs'); writeFileSync(a, b);",
    "const f = require('node:fs'); f.writeFileSync(a, b);",
    "fs['writeFileSync'](a, b);",
    "require('node:fs/promises');",
  ]) {
    const errors = errorsFor({ 'a.js': planner(call) });
    assert.strictEqual(errors.length, 1, `${call} -> ${errors.join('; ')}`);
  }
});

test('dynamic child_process imports are caught', () => {
  assert.strictEqual(errorsFor({ 'a.js': planner("import('node:child_process');") }).length, 1);
});

test('a marked planner may not open files for writing or spawn processes', () => {
  assert.ok(errorsFor({ 'a.js': planner("fs.openSync(p, 'w');") }).some((e) => e.includes('opens a file for writing')));
  assert.ok(errorsFor({ 'a.js': planner('fs.openSync(p, fs.constants.O_RDWR);') }).some((e) => e.includes('opens a file for writing')));
  assert.strictEqual(errorsFor({ 'a.js': planner("require('node:child_process');") }).length, 1);
});

test('a marked planner using openSync must pair O_NOFOLLOW with fstatSync', () => {
  const noNofollow = errorsFor({ 'scripts/lib/x-plan.js': planner('const fd = fs.openSync(p, fs.constants.O_RDONLY); fs.fstatSync(fd); fs.closeSync(fd);') });
  assert.deepStrictEqual(noNofollow, ['scripts/lib/x-plan.js: read-only planner uses openSync without O_NOFOLLOW']);
  const noFstat = errorsFor({ 'scripts/lib/x-plan.js': planner('const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); fs.readSync(fd, buf); fs.closeSync(fd);') });
  assert.deepStrictEqual(noFstat, ['scripts/lib/x-plan.js: read-only planner uses openSync without fstatSync descriptor validation']);
});

test('a marked planner may not expose raw error.message in summary or detail', () => {
  const errors = errorsFor({ 'scripts/lib/x-plan.js': planner('return { status: "BLOCKED", summary: `failed: ${err.message}` };') });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assert.ok(errors[0].includes('exposes raw error.message'), errors[0]);
});

test('a marked json-cli module may not call process.exit()', () => {
  const bad = errorsFor({ 'scripts/ci/out.js': "'use strict';\n// dhpk:json-cli\nconsole.log(JSON.stringify({ ok: true }));\nprocess.exit(0);\n" });
  assert.strictEqual(bad.length, 1, bad.join('\n'));
  assert.ok(bad[0].includes('set process.exitCode'), bad[0]);
  const good = errorsFor({ 'scripts/ci/out.js': "'use strict';\n// dhpk:json-cli\nconsole.log(JSON.stringify({ ok: true }));\nprocess.exitCode = 0;\n" });
  assert.deepStrictEqual(good, []);
});

test('a read-only planner using descriptors with O_NOFOLLOW and fstatSync passes, and unmarked modules are unrestricted', () => {
  assert.deepStrictEqual(errorsFor({
    'scripts/lib/ok-plan.js': planner('const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); fs.fstatSync(fd); fs.readSync(fd, buf); fs.closeSync(fd);'),
    'scripts/lib/writer.js': "'use strict';\nrequire('node:fs').writeFileSync('a', 'b');\n",
  }), []);
});

test('a marked runtime-guidance test may not read raw file contents', () => {
  for (const call of [
    "fs.readFileSync('skill.md', 'utf8');",
    "fs.readFile('skill.md', 'utf8', () => {});",
    "fs.promises.readFile('skill.md', 'utf8');",
    "fs.createReadStream('skill.md');",
  ]) {
    const errors = runtimeGuidanceErrors(runtimeGuidance(call));
    assert.ok(errors.length > 0, `${call} should be rejected by the runtime-guidance rule`);
    assert.ok(errors.some((error) => error.includes('tests/runtime-guidance.test.js')), errors.join('\n'));
  }
});

test('marked runtime-guidance tests may use metadata parsing and resource existence checks', () => {
  assert.deepStrictEqual(runtimeGuidanceErrors(runtimeGuidance([
    "const metadata = parseSkillMetadata(markdown);",
    "if (fs.existsSync(resourcePath)) return metadata;",
  ].join('\n'))), []);
});

test('unmarked tests may read fixture or package files directly', () => {
  assert.deepStrictEqual(runtimeGuidanceErrors([
    "'use strict';",
    "const fs = require('node:fs');",
    "fs.readFileSync('fixture.json', 'utf8');",
    HARNESS_TAIL,
  ].join('\n')), []);
});

test('a test file may not hard-code the current root package version', () => {
  const currentVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const root = fixture({
    'package.json': JSON.stringify({ version: currentVersion }),
    'tests/current-version.test.js': `const expected = '${currentVersion}';\n${HARNESS_TAIL}`,
  });
  try {
    const errors = checkFiles(root, ['tests/current-version.test.js']);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.ok(errors[0].startsWith('tests/current-version.test.js:'), errors[0]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a test file may read the current version from package.json', () => {
  const currentVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const root = fixture({
    'package.json': JSON.stringify({ version: currentVersion }),
    'tests/current-version.test.js': `const { run } = require('./_lib/tinytest');\nconst expected = require('../package.json').version;\nrun('fixture');\n`,
  });
  try {
    assert.deepStrictEqual(checkFiles(root, ['tests/current-version.test.js']), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a current-version fixture is allowed only on its explicitly marked line', () => {
  const currentVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const root = fixture({
    'package.json': JSON.stringify({ version: currentVersion }),
    'tests/historical-version.test.js': `const historicalFixture = '${currentVersion}'; // dhpk:historical-version-fixture\n${HARNESS_TAIL}`,
  });
  try {
    assert.deepStrictEqual(checkFiles(root, ['tests/historical-version.test.js']), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a historical fixture exemption does not hide an unannotated current version', () => {
  const currentVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const root = fixture({
    'package.json': JSON.stringify({ version: currentVersion }),
    'tests/version-fixture.test.js': [
      "const historicalFixture = '0.66.5'; // dhpk:historical-version-fixture",
      `const currentVersion = '${currentVersion}';`,
      HARNESS_TAIL,
    ].join('\n'),
  });
  try {
    const errors = checkFiles(root, ['tests/version-fixture.test.js']);
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.ok(errors[0].startsWith('tests/version-fixture.test.js:'), errors[0]);
    assert.match(errors[0], /line 2|:2:/, errors[0]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function harnessErrorsFor(files) {
  const root = fixture({ 'package.json': JSON.stringify({ version: '9.9.9-fixture' }), ...files });
  try {
    return checkFiles(root, Object.keys(files));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const TINYTEST_REQUIRE = "const { test, run, assert } = require('./_lib/tinytest');";

test('a top-level test file without the tinytest harness is rejected with the fix hints', () => {
  const errors = harnessErrorsFor({ 'tests/foo.test.js': "const assert = require('node:assert');\nassert.ok(true);\n" });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assert.ok(errors[0].startsWith('tests/foo.test.js:'), errors[0]);
  assert.ok(errors[0].includes("require('./_lib/tinytest')"), errors[0]);
  assert.ok(errors[0].includes("run('<suite-name>')"), errors[0]);
  assert.ok(errors[0].includes('node tests/run-all.js tests/foo.test.js'), errors[0]);
});

test('a top-level test file that requires tinytest but never calls run is rejected', () => {
  const errors = harnessErrorsFor({ 'tests/foo.test.js': `${TINYTEST_REQUIRE}\ntest('a', () => assert.ok(true));\n` });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assert.ok(errors[0].startsWith('tests/foo.test.js:'), errors[0]);
});

test('a run call or tinytest require that appears only in comments is rejected', () => {
  const lineComments = harnessErrorsFor({
    'tests/foo.test.js': `${TINYTEST_REQUIRE}\n// run('x');\n`,
    'tests/bar.test.js': "// const { run } = require('./_lib/tinytest');\nrun('x');\n",
  });
  assert.strictEqual(lineComments.length, 2, lineComments.join('\n'));
  const blockComment = harnessErrorsFor({
    'tests/baz.test.js': `${TINYTEST_REQUIRE}\n/*\nrun('x');\n*/\n`,
  });
  assert.strictEqual(blockComment.length, 1, blockComment.join('\n'));
});

test('a compliant top-level test file is accepted', () => {
  assert.deepStrictEqual(harnessErrorsFor({
    'tests/foo.test.js': `${TINYTEST_REQUIRE}\ntest('a', () => assert.ok(true));\nrun('foo');\n`,
    'tests/bar.test.js': "const { run } = require(\"./_lib/tinytest\");\nrun(\"bar\")\n",
  }), []);
});

test('test files outside the top-level tests directory are not checked for the harness', () => {
  assert.deepStrictEqual(harnessErrorsFor({
    'tests/_lib/helper.js': "'use strict';\n",
    'tests/on-demand/x.test.js': "'use strict';\n",
    'scripts/foo.test.js': "'use strict';\n",
  }), []);
});

const DISTRIBUTION_HEAD_BEFORE_FIX = [
  "'use strict';",
  '',
  "const fs = require('node:fs');",
  "const { makeTempDir, sweepOnExit } = require('./_lib/temp-dir');",
  '',
  '// A successful preview without --output intentionally leaves its reported',
  '// dhpk-preview-output-* directory for the caller (issue #1323); tests that only',
  '// remove `output` rely on this sweep for the parent. See temp-dir.js.',
  "sweepOnExit(['dhpk-preview-output-']);",
  "const os = require('node:os');",
  "const path = require('node:path');",
  "const { execFileSync, spawnSync } = require('node:child_process');",
  "const { test, run, assert } = require('./_lib/tinytest');",
  "run('fixture');",
  '',
].join('\n');

const DISTRIBUTION_HEAD_TODAY = [
  "'use strict';",
  '',
  "const fs = require('node:fs');",
  '// The harness sets the temp root of a direct run, so it loads before',
  '// sweepOnExit reads that root.',
  "const { test, run, assert } = require('./_lib/tinytest');",
  "const { makeTempDir, sweepOnExit } = require('./_lib/temp-dir');",
  '',
  '// A successful preview without --output intentionally leaves its reported',
  '// dhpk-preview-output-* directory for the caller (issue #1323); tests that only',
  '// remove `output` rely on this sweep for the parent. See temp-dir.js.',
  "sweepOnExit(['dhpk-preview-output-']);",
  "const os = require('node:os');",
  "run('fixture');",
  '',
].join('\n');

test('a relative require above the harness is rejected naming the module and the fix', () => {
  const errors = harnessErrorsFor({ 'tests/dhpk-distribution.test.js': DISTRIBUTION_HEAD_BEFORE_FIX });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assert.ok(errors[0].startsWith('tests/dhpk-distribution.test.js:'), errors[0]);
  assert.ok(errors[0].includes('./_lib/temp-dir'), errors[0]);
  assert.ok(errors[0].includes("move the require('./_lib/tinytest') above it"), errors[0]);
  assert.ok(errors[0].includes('temp root'), errors[0]);
});

test('the same file with the harness require first is accepted', () => {
  assert.deepStrictEqual(harnessErrorsFor({ 'tests/dhpk-distribution.test.js': DISTRIBUTION_HEAD_TODAY }), []);
});

test('node: and bare package requires above the harness are accepted', () => {
  assert.deepStrictEqual(harnessErrorsFor({
    'tests/foo.test.js': `const fs = require('node:fs');\nconst pkg = require('some-package');\nconst os = require('os');\n${TINYTEST_REQUIRE}\nrun('foo');\n`,
  }), []);
});

test('a ../ require above the harness is rejected', () => {
  const errors = harnessErrorsFor({
    'tests/foo.test.js': `const lib = require('../scripts/lib/thing');\n${TINYTEST_REQUIRE}\nrun('foo');\n`,
  });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assert.ok(errors[0].includes('../scripts/lib/thing'), errors[0]);
});

test('a relative require above the harness that sits in a comment is ignored', () => {
  assert.deepStrictEqual(harnessErrorsFor({
    'tests/foo.test.js': `// const x = require('./_lib/temp-dir');\n/*\nconst y = require('../scripts/y');\n*/\n${TINYTEST_REQUIRE}\nrun('foo');\n`,
  }), []);
});

test('a relative require below the harness is accepted', () => {
  assert.deepStrictEqual(harnessErrorsFor({
    'tests/foo.test.js': `${TINYTEST_REQUIRE}\nconst t = require('./_lib/temp-dir');\nrun('foo');\n`,
  }), []);
});

test('direct gh child process calls under scripts/ are rejected and name scripts/lib/gh.js', () => {
  for (const call of [
    "spawn('gh', args);",
    "spawnSync('gh', args);",
    "execFile('gh', args);",
    "execFileSync('gh', args);",
    "child_process.spawnSync('gh', args);",
    "runner('gh', args);",
    "deps.runner('gh', args);",
  ]) {
    const errors = errorsFor({ 'scripts/maintainer/tool.js': `'use strict';\n${call}\n` });
    assert.strictEqual(errors.length, 1, `${call} -> ${errors.join('; ')}`);
    assert.ok(errors[0].includes('scripts/lib/gh.js'), errors[0]);
  }
});

const DELIVERY_GATE_GH_BEFORE = [
  "'use strict';",
  "const { spawnSync } = require('node:child_process');",
  'function gh(args, allow404 = false) {',
  "  const result = spawnSync('gh', args, { encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024 });",
  '  return result.stdout;',
  '}',
  '',
].join('\n');

test('the guardrail fails on the pre-change version of delivery-gate.js', () => {
  const errors = errorsFor({ 'scripts/maintainer/delivery-gate.js': DELIVERY_GATE_GH_BEFORE });
  assert.ok(errors.some((e) => e.includes('scripts/lib/gh.js')), errors.join('\n'));
});

test('scripts/lib/gh.js, non-gh calls, and method lookups with gh are allowed', () => {
  assert.deepStrictEqual(harnessErrorsFor({
    'scripts/lib/gh.js': "'use strict';\nspawnSync('gh', args);\nspawn('gh', args);\n",
    'scripts/maintainer/ok.js': "'use strict';\nspawnSync('git', args);\nmap.set('gh', 1);\nargs.includes('gh');\n// spawnSync('gh', args);\n",
    'tests/helper.js': "'use strict';\nspawnSync('gh', args);\n",
  }), []);
});

const B1B7574D_STATUS_REMEDIATION_LINE = '{ command: `dhpk-install ${ctx.surfaceName} update${migrate} --project-root ${planBoundary.shellWord(ctx.projectRoot)}` })];';
const B1B7574D_PLAN_BOUNDARY_LINE = '{ command: `dhpk-install codex-sync update --migrate --yes --project-root ${shellWord(projectRoot)}` }),';

test('hand-written project-sync dhpk-install commands under scripts/ are rejected and name projectSyncCommand', () => {
  for (const [file, code] of [
    ['scripts/lib/dhpk-install-status-remediation.js', `function f() { return [r('u', 's',\n${B1B7574D_STATUS_REMEDIATION_LINE}\n}`],
    ['scripts/lib/plan-boundary-envelope.js', `function f() { return [r('u', 's',\n${B1B7574D_PLAN_BOUNDARY_LINE}\n]; }`],
    ['scripts/lib/install-adapters/codex.js', 'const cmd = `dhpk-install ${HOST.declaredProjectionHostKey} ${action} ${PROJECT_ARG}`;'],
    ['scripts/lib/install-adapters/project-sync-receipts.js', 'const cmd = `dhpk-install cursor install --project-root ${shellWord(projectRoot)}`;'],
  ]) {
    const errors = errorsFor({ [file]: `'use strict';\n${code}\n` });
    assert.strictEqual(errors.length, 1, `${file} -> ${errors.join('; ')}`);
    assert.ok(errors[0].includes('scripts/lib/project-sync-command.js'), errors[0]);
    assert.ok(errors[0].includes('projectSyncCommand'), errors[0]);
  }
});

test('project-sync-command.js, update --reset, status, plan, uninstall, comments, and tests/ are allowed', () => {
  assert.deepStrictEqual(harnessErrorsFor({
    'scripts/lib/project-sync-command.js': "'use strict';\nconst cmd = `dhpk-install ${surface} ${action} --project-root ${shellWord(projectRoot)}`;\n",
    'scripts/lib/ok.js': [
      "'use strict';",
      'const a = `dhpk-install cursor update --reset --purge --yes --project-root ${root}`;',
      'const b = `dhpk-install ${surface} status --project-root ${root} --json`;',
      'const c = `dhpk-install ${surface} plan --project-root ${root} --json`;',
      'const d = `dhpk-install ${surface} uninstall --project-root ${root}`;',
      '// const e = `dhpk-install codex-sync update --project-root ${root}`;',
      '/* const f = `dhpk-install cursor install --project-root ${root}`; */',
      '',
    ].join('\n'),
    'tests/helper.js': "'use strict';\nconst cmd = `dhpk-install codex-sync update --migrate --yes --project-root ${p}`;\n",
  }), []);
});

const OLD_CODEX_RECONCILIATION_LINE = "printErr(`[install-codex-skills] ACTION REQUIRED: bash ${INSTALLER_SCRIPT} ${copy ? '--copy ' : ''}--migrate --update --force${planBoundary.skillFlags(skillIds)}`);";

test('hand-written project-sync commands across line breaks, + joins, or hook migrate/update strings are rejected', () => {
  for (const [label, file, code] of [
    ['line break', 'scripts/lib/a.js', 'const cmd = `dhpk-install codex-sync\n  update --project-root ${p}`;'],
    ['line break template surface', 'scripts/lib/b.js', 'const cmd = `dhpk-install ${surface}\ninstall --project-root ${p}`;'],
    ['plus join with variable', 'scripts/lib/c.js', "const cmd = 'dhpk-install ' + surface + ' update --project-root ' + p;"],
    ['plus join across lines', 'scripts/lib/d.js', "const cmd = 'dhpk-install '\n  + surface\n  + ' install';"],
    ['codex hook update', 'scripts/lib/e.js', "const cmd = 'bash scripts/hooks/install-codex-skills.sh --update --force';"],
    ['cursor hook migrate', 'scripts/lib/f.js', 'const cmd = `bash install-cursor-harness.sh --migrate --update`;'],
    ['literal adopt', 'scripts/lib/g.js', 'const cmd = "install-codex-skills.sh --update --adopt=value";'],
    ['collision adopt', 'scripts/lib/h.js', 'const cmd = `${INSTALLER_SCRIPT} --update ${collision.action}`;'],
    ['old codex-reconciliation line', 'scripts/lib/install-adapters/codex-reconciliation.js', OLD_CODEX_RECONCILIATION_LINE],
  ]) {
    const errors = errorsFor({ [file]: `'use strict';\n${code}\n` });
    assert.strictEqual(errors.length, 1, `${label} -> ${errors.join('; ')}`);
    assert.ok(errors[0].includes('scripts/lib/project-sync-command.js'), `${label}: ${errors[0]}`);
  }
});

test('spawn argument arrays for hook scripts pass the project-sync guardrail', () => {
  assert.deepStrictEqual(harnessErrorsFor({
    'scripts/lib/spawn-ok.js': [
      "'use strict';",
      "spawnSync('bash', ['scripts/hooks/install-codex-skills.sh', '--update']);",
      "spawnSync('bash', [script, '--update', '--plan', '--json']);",
      "spawnSync('bash', [path.join(root, 'scripts', 'hooks', 'install-cursor-harness.sh'), '--migrate']);",
      '',
    ].join('\n'),
  }), []);
});

run('validate-js-guardrails');
