'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { checkBilingualDocs } = require('../scripts/ci/validate-bilingual-docs');
const { MANUAL_PROCEDURE_COVERED_SCRIPT_BASENAMES } = require('../scripts/lib/manual-procedure-covered-scripts');
const { renderOpenaiSubmissionManifest } = require('../scripts/lib/host-manifests.js');

// --- validate doc routing ---

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-doc-routing.js');

function writeFixture(docs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-doc-routing-'));
  const skills = {
    'code-trace': ['explore', 'history', 'select-tool'],
    'change-verdict': ['code', 'plan'],
    'failure-diagnose': null,
  };
  for (const [name, modes] of Object.entries(skills)) {
    const dir = path.join(tmp, 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    const options = modes ? [{ id: 'mode', value_kind: 'enum', enum_values: modes }] : [];
    fs.writeFileSync(path.join(dir, 'distribution.yaml'), JSON.stringify({ usage: { options } }));
  }
  fs.mkdirSync(path.join(tmp, 'manifests'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'manifests', 'retired-routes.json'), path.join(tmp, 'manifests', 'retired-routes.json'));
  fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'agents', 'architect.md'), '# architect\n');
  for (const [rel, text] of Object.entries(docs)) {
    const file = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return tmp;
}

function runValidator(root) {
  const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

function withFixture(docs, fn) {
  const tmp = writeFixture(docs);
  try {
    fn(runValidator(tmp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('removed mode with $skill --mode=m fails and names file:line', () => {
  withFixture({ 'docs/a.md': 'intro\nRun `$code-trace --mode=diagnose` now.\n' }, (r) => {
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /docs\/a\.md:2:/);
    assert.match(r.output, /diagnose/);
  });
});

test('removed mode with /dhpk:skill --mode m fails', () => {
  withFixture({ 'README.md': '/dhpk:code-trace --mode diagnose\n' }, (r) => {
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /README\.md:1:/);
  });
});

test('valid mode passes', () => {
  withFixture({ 'docs/a.md': 'Use `$change-verdict --mode code` and $code-trace --mode=<mode>.\n' }, (r) => {
    assert.strictEqual(r.status, 0, r.output);
    assert.match(r.output, /PASS/);
  });
});

test('excluded paths are ignored', () => {
  withFixture({
    'docs/adr/0001.md': '$code-trace --mode=diagnose\n',
    'CHANGELOG.md': '$code-trace --mode=diagnose\n',
    'docs/skill-platform-migration.md': '$code-trace --mode=diagnose\n',
  }, (r) => {
    assert.strictEqual(r.status, 0, r.output);
  });
});

test('use of an unknown skill name fails', () => {
  withFixture({ 'skills/x/SKILL.md': 'Tracing: use `no-such-skill`.\n' }, (r) => {
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /skills\/x\/SKILL\.md:1:/);
    assert.match(r.output, /no-such-skill/);
  });
});

test('use of a real skill or agent passes', () => {
  withFixture({ 'docs/a.md': 'Use `code-trace`.\n使用 `architect`，然後\n' }, (r) => {
    assert.strictEqual(r.status, 0, r.output);
  });
});

test('retired route: old sentence naming code-trace and diagnosing fails', () => {
  withFixture({ 'skills/flow-guide/SKILL.md': '- Tracing code or diagnosing a failure: use `code-trace`.\n' }, (r) => {
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /skills\/flow-guide\/SKILL\.md:1: retired route code-trace\/diagnose; use failure-diagnose/);
  });
});

test('retired route: bare diagnose in a code-trace mode list fails', () => {
  const row = '| [`code-trace`](../skills/code-trace/SKILL.md) | explore | `explore`, `diagnose`, `history` | none |\n';
  withFixture({ 'docs/cheat.zh-TW.md': row }, (r) => {
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /docs\/cheat\.zh-TW\.md:1: retired route/);
  });
});

test('retired route: a line naming the successor passes', () => {
  withFixture({ 'docs/a.md': 'Tracing: `code-trace`; diagnosing a failure: `failure-diagnose`.\n' }, (r) => {
    assert.strictEqual(r.status, 0, r.output);
  });
});

test('retired route: successor on the adjacent wrapped line passes', () => {
  withFixture({ 'docs/a.md': 'Not a `code-trace` mode; failure diagnosis is\nthe standalone `failure-diagnose` skill.\n' }, (r) => {
    assert.strictEqual(r.status, 0, r.output);
  });
});

test('retired route: successor in an unrelated next sentence still fails', () => {
  withFixture({ 'docs/a.md': 'Use `code-trace` for diagnosis.\nSee `failure-diagnose` elsewhere.\n' }, (r) => {
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /docs\/a\.md:1: retired route/);
  });
});

test('root-cause keyword with code-trace fails', () => {
  withFixture({ 'docs/a.md': 'Unknown root cause: route to `$code-trace` first.\n' }, (r) => {
    assert.strictEqual(r.status, 1, r.output);
  });
});

test('unparseable distribution.yaml fails with its file name', () => {
  const tmp = writeFixture({});
  try {
    fs.writeFileSync(path.join(tmp, 'skills', 'code-trace', 'distribution.yaml'), '{ not json');
    const r = runValidator(tmp);
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /skills\/code-trace\/distribution\.yaml: cannot parse/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validation reports errors in deterministic sorted path order', () => {
  const tmp = writeFixture({
    'docs/z-last.md': 'Run `/dhpk:code-trace --mode bogus`.\n',
    'docs/a-first.md': 'Run `/dhpk:code-trace --mode bogus`.\n',
    'docs/m-mid.md': 'Run `/dhpk:code-trace --mode bogus`.\n',
  });
  try {
    const r = runValidator(tmp);
    assert.strictEqual(r.status, 1, r.output);
    const lines = r.output.split('\n').filter((l) => l.startsWith('docs/'));
    assert.deepStrictEqual(lines.map((l) => l.split(':')[0]), ['docs/a-first.md', 'docs/m-mid.md', 'docs/z-last.md']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- validate bilingual docs ---

const CLI = path.resolve(__dirname, '../scripts/ci/validate-bilingual-docs.js');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bilingual-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (rel, text) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  git('init', '-qb', 'develop');
  write('docs/guide.md', '# Guide\nOriginal EN\n');
  write('docs/guide.zh-TW.md', '# 指南\n原始中文\n');
  write('docs/only-en.md', '# Single\n');
  git('add', '-A');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
  return { dir, git, write };
}

test('fails when EN doc is edited without its zh-TW twin (and names the twin)', () => {
  const { dir, git, write } = makeRepo();
  try {
    git('checkout', '-qb', 'fix/en-only');
    write('docs/guide.md', '# Guide\nUpdated EN without zh-TW\n');
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'en only');
    const res = spawnSync(process.execPath, [CLI, '--repo-root', dir, '--diff-base', 'origin/develop'], { encoding: 'utf8' });
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /docs\/guide\.md: edited without updating its bilingual twin docs\/guide\.zh-TW\.md/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fails when zh-TW doc is edited without its EN twin', () => {
  const { dir, write } = makeRepo();
  try {
    write('docs/guide.zh-TW.md', '# 指南\n更新中文\n');
    const result = checkBilingualDocs({ root: dir });
    assert.strictEqual(result.ok, false);
    assert.match(result.errors[0], /docs\/guide\.zh-TW\.md: edited without updating its bilingual twin docs\/guide\.md/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('passes when both twins are updated or when a doc has no twin', () => {
  const { dir, write } = makeRepo();
  try {
    write('docs/guide.md', '# Guide\nUpdated EN\n');
    write('docs/guide.zh-TW.md', '# 指南\n更新中文\n');
    write('docs/only-en.md', '# Single\nUpdated\n');
    const result = checkBilingualDocs({ root: dir });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.pairCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('respects unexpired bilingual-exempt marker and rejects expired one', () => {
  const { dir, write } = makeRepo();
  try {
    write('docs/guide.md', '<!-- bilingual-exempt: typo fix only (expires 2027-01-15) -->\n# Guide\n');
    const ok = checkBilingualDocs({ root: dir, today: '2026-12-23' });
    assert.strictEqual(ok.ok, true);
    const expired = checkBilingualDocs({ root: dir, today: '2027-02-01' });
    assert.strictEqual(expired.ok, false);
    assert.match(expired.errors[0], /expired on 2027-01-15/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- validate comment scripts ---

const COMMENT_SCRIPTS_SCRIPT = path.join(__dirname, '..', 'scripts', 'ci', 'validate-comment-scripts.js');

// Runs the command on a temporary repository with these files.
function validateRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-comment-scripts-'));
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    for (const args of [['init', '-q'], ['add', '-A']]) {
      assert.strictEqual(spawnSync('git', ['-C', root, ...args]).status, 0);
    }
    return spawnSync(process.execPath, [COMMENT_SCRIPTS_SCRIPT, '--repo-root', root], { encoding: 'utf8' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// #2577: the dispatcher deferred to a hook that was removed three months before.
test('a comment that names a removed script fails with its file, line and name', () => {
  const result = validateRepo({ 'scripts/hooks/stop.sh': '#!/usr/bin/env bash\n# Defers to stop-review-reminder.sh.\n' });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /scripts\/hooks\/stop\.sh:2: the comment names 'stop-review-reminder\.sh'/);
});

test('JavaScript and Python comments are read, also with a directory before the name', () => {
  const result = validateRepo({
    'scripts/a.js': '// See scripts/lib/old-name.js.\n/**\n * Mirrors old_tool.py.\n */\n',
    'scripts/b.py': '# Called by old-name.js\n',
  });
  assert.deepStrictEqual(result.stderr.match(/\S+:\d+(?=: the comment)/g), ['scripts/a.js:1', 'scripts/a.js:3', 'scripts/b.py:1']);
});

test('present scripts, patterns, code, tests and generated copies pass', () => {
  const result = validateRepo({
    'scripts/hooks/pre-edit.sh': '# pre-edit.sh, hooks/pre-edit.sh, stop-*.sh, <my-tool>.sh, $DIR/my-tool.sh, non-.py\nrun old-name.sh\n',
    'tests/a.test.js': '// old-name.js\n',
    'dist/plugin/a.js': '// old-name.js\n',
  });
  assert.strictEqual(result.status, 0, result.stderr);
});

test('an approved exception hides the line until it expires', () => {
  const line = (date) => ({ 'scripts/a.sh': `# old-name.sh dhpk:comment-script-ok consumer file (approved by Ann, expires ${date})\n` });
  assert.strictEqual(validateRepo(line('2999-01-01')).status, 0);
  assert.strictEqual(validateRepo(line('2020-01-01')).status, 1);
});

// --- doc journeys ---

// Stub clients only: no real AGY, no network and no real home.

const DOC_JOURNEYS_SCRIPT = path.join(__dirname, '..', 'scripts', 'maintainer', 'doc-journeys.js');
const AGY_UPDATE = 'agy plugin uninstall dhpk && agy plugin install dist/plugin';

// The checkout holds a file with its version; `git pull` moves it to 9.9.9.
const GIT = `#!/usr/bin/env bash
case "$*" in
  *"clone -q"*) mkdir checkout ;;
  *"reset -q --hard v"*) printf '%s' "\${@: -1}" | tr -d v > checkout/version ;;
  pull) printf 9.9.9 > version ;;
esac
`;
const AGY = `#!/usr/bin/env bash
case "$2" in
  install) cp version "$HOME/installed" ;;
  uninstall) rm "$HOME/installed" ;;
  list) [ -e "$HOME/installed" ] && echo "- dhpk (enabled, $(cat "$HOME/installed"))"; env | grep -c SECRET_TOKEN ;;
esac
exit 0
`;

// Claude Code always loads dhpk here; the removal of Grok Build depends on the stub.
const CLAUDE = '#!/usr/bin/env bash\n[ "$2" = list ] && printf "  ❯ dhpk@dhpk\\n    Version: 9.9.9\\n    Status: ✔ enabled\\n"\nexit 0\n';
const grokStub = (uninstall) => `#!/usr/bin/env bash
case "$2" in
  install) touch "$HOME/grok" ;;
  uninstall) ${uninstall} ;;
  list) [ -e "$HOME/grok" ] && echo "  p-1: dhpk [local]" ;;
esac
exit 0
`;
const GROK_GUIDE = 'grok plugin marketplace add hmj1026/dhpk\ngrok plugin install dhpk --trust\ngrok plugin uninstall dhpk';

const agyJourney = (command, stubs = { git: GIT, agy: AGY }) => journey('agy-update', command, stubs);
const grokJourney = (stubs) => journey('grok-beside-claude', GROK_GUIDE, stubs);

function journey(id, command, stubs) {
  const dir = makeTempDir('dhpk-doc-journeys-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const [name, text] of Object.entries(stubs)) fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  if (command) fs.writeFileSync(path.join(dir, 'README.md'), `# x\n\n\`\`\`bash\n${command}   # update\n\`\`\`\n`);
  return spawnSync(process.execPath, [DOC_JOURNEYS_SCRIPT, '--journey', id, '--guides', dir], {
    encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: '/nonexistent', SECRET_TOKEN: 'x' },
  });
}

test('a continued command is joined, and text outside of a fence is no command', () => {
  const done = agyJourney(`git pull && \\\n  ${AGY_UPDATE}\n\`\`\`\n\n${AGY_UPDATE}\n\n\`\`\`bash\necho`);
  assert.strictEqual(done.status, 0, done.stdout + done.stderr);
});

test('an update command that takes the new version passes', () => {
  const done = agyJourney(`git pull && ${AGY_UPDATE}`);
  assert.strictEqual(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /^PASS: AGY loads/);
});

test('an update command that reinstalls the old version fails and is named with its guide', () => {
  const done = agyJourney(AGY_UPDATE);
  assert.strictEqual(done.status, 1, done.stdout + done.stderr);
  assert.ok(done.stdout.includes(`FAIL: AGY loads a new version after the update\n  README.md: ${AGY_UPDATE}\n    exit status 0:`), done.stdout);
});

test('a guide without the command fails', () => {
  const done = agyJourney('echo nothing');
  assert.strictEqual(done.status, 1, done.stdout + done.stderr);
  assert.match(done.stdout, /README\.md: the guide gives no such command/);
});

test('a missing guide file fails and is named', () => {
  const done = agyJourney(null);
  assert.strictEqual(done.status, 1, done.stdout + done.stderr);
  assert.match(done.stdout, /README\.md: the guide gives no such command/);
});

test('a Grok Build removal passes only when Grok Build no longer lists dhpk', () => {
  const works = grokJourney({ claude: CLAUDE, grok: grokStub('rm "$HOME/grok"') });
  assert.strictEqual(works.status, 0, works.stdout + works.stderr);
  const refused = grokJourney({ claude: CLAUDE, grok: grokStub('echo refused by the client; exit 1') });
  assert.strictEqual(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /^FAIL: Grok Build removes dhpk[^]*exit status 1: refused by the client/m);
});

test('a missing client is UNAVAILABLE and never FAIL', () => {
  for (const done of [grokJourney({ claude: CLAUDE }), journey('checkout-install', 'bash scripts/install.sh --non-interactive --yes', { git: GIT })]) {
    assert.strictEqual(done.status, 2, done.stdout + done.stderr);
    assert.match(done.stdout, /^UNAVAILABLE: .*preparation failed: \w+ --version/);
  }
});

test('a client that cannot prepare the old version is UNAVAILABLE and never PASS', () => {
  const done = agyJourney(AGY_UPDATE, { git: GIT, agy: '#!/usr/bin/env bash\nexit 127\n' });
  assert.strictEqual(done.status, 2, done.stdout + done.stderr);
  assert.match(done.stdout, /^UNAVAILABLE: agy-update \(preparation failed: agy plugin install/);
});

test('no variable of the caller reaches a client', () => {
  const leak = AGY.replace('list) ', 'list) [ -z "$SECRET_TOKEN" ] || exit 1; ');
  assert.strictEqual(agyJourney(`git pull && ${AGY_UPDATE}`, { git: GIT, agy: leak }).status, 0);
});

test('an unknown option, journey or tag is a usage error', () => {
  for (const args of [['--nope', 'x'], ['--journey', 'nope'], ['--from', 'main'], ['--guides']]) {
    const done = spawnSync(process.execPath, [DOC_JOURNEYS_SCRIPT, ...args], { encoding: 'utf8' });
    assert.strictEqual(done.status, 64, args.join(' '));
    assert.match(done.stderr, /usage: doc-journeys\.js/);
  }
});

// --- manual procedure drift ---

// Drift and contract verification between stage IDs declared in the six
// script-dependent skills' scripts and their Manual Procedures in
// references/manual-procedure.md (ADR-0041, task 7.1).

const MANUAL_PROCEDURE_SKILLS = Object.freeze(
  Object.entries(MANUAL_PROCEDURE_COVERED_SCRIPT_BASENAMES).map(([skill, basenames]) => ({
    skill,
    scripts: basenames.map((basename) => `skills/${skill}/scripts/${basename}`),
  })),
);

function extractDeclaredStageIds(scriptText) {
  const found = [];
  const add = (id) => {
    const clean = id.trim();
    if (clean && !found.includes(clean)) found.push(clean);
  };

  for (const match of String(scriptText).matchAll(/^\s*(?:#|\/\/)\s*dhpk-stage-ids:\s*(.+)$/gm)) {
    for (const token of match[1].split(',')) add(token);
  }
  for (const match of String(scriptText).matchAll(/\bconst\s+(?:STAGE_ORDER|STAGE_IDS)\s*=\s*(?:Object\.freeze\(\s*)?\[([^\]]+)\]/g)) {
    for (const item of match[1].matchAll(/['"]([a-z0-9_-]+)['"]/g)) add(item[1]);
  }
  return found;
}

function extractProcedureStages(markdown) {
  const stages = [];
  const duplicates = [];
  for (const match of String(markdown).matchAll(/^##\s+Stage:\s*([a-z0-9_-]+)\b/gm)) {
    const id = match[1];
    if (stages.includes(id)) duplicates.push(id);
    else stages.push(id);
  }
  return { stages, duplicates };
}

function verifyStageParity(skill, scriptIds, procedureMarkdown) {
  const errors = [];
  if (!scriptIds || scriptIds.length === 0) {
    errors.push(`${skill}: no stage IDs declared in skill scripts`);
  }
  if (typeof procedureMarkdown !== 'string' || procedureMarkdown.trim().length === 0) {
    errors.push(`${skill}: references/manual-procedure.md is missing`);
    return { ok: false, errors };
  }

  const { stages: procIds, duplicates } = extractProcedureStages(procedureMarkdown);
  for (const dup of duplicates) {
    errors.push(`${skill}: duplicate procedure heading for stage '${dup}'`);
  }

  const scriptSet = new Set(scriptIds);
  const procSet = new Set(procIds);
  for (const id of scriptIds) {
    if (!procSet.has(id)) {
      errors.push(`${skill}: script declares stage '${id}' which is missing from references/manual-procedure.md`);
    }
  }
  for (const id of procIds) {
    if (!scriptSet.has(id)) {
      errors.push(`${skill}: references/manual-procedure.md declares stage '${id}' which scripts do not declare`);
    }
  }

  const safetyMatch = /^##\s+Safety Rules\b/m.exec(procedureMarkdown);
  const firstStageMatch = /^##\s+Stage:\s*[a-z0-9_-]+\b/m.exec(procedureMarkdown);
  if (!safetyMatch) {
    errors.push(`${skill}: references/manual-procedure.md must include a '## Safety Rules' section`);
  } else if (firstStageMatch && safetyMatch.index > firstStageMatch.index) {
    errors.push(`${skill}: '## Safety Rules' must appear before the first '## Stage:' section`);
  }

  if (!/`?mode:\s*manual`?/.test(procedureMarkdown)) {
    errors.push(`${skill}: references/manual-procedure.md must require reporting 'mode: manual'`);
  }
  if (!/\bNOT_RUN\b/.test(procedureMarkdown)) {
    errors.push(`${skill}: references/manual-procedure.md must keep unexecuted stages as NOT_RUN without an overall pass`);
  }
  if (/(?:^|[\s`])npx\s+[a-z0-9@/_-]+/i.test(procedureMarkdown)) {
    errors.push(`${skill}: references/manual-procedure.md must not invoke npx`);
  }

  return { ok: errors.length === 0, errors };
}

test('synthetic missing or extra stage IDs fail parity and name skill and stage ID', () => {
  const missingProc = '## Safety Rules\nKeep clean.\n\n## Stage: alpha\nReport mode: manual, NOT_RUN otherwise.\n';
  const missingRes = verifyStageParity('sample-skill', ['alpha', 'beta'], missingProc);
  assert.strictEqual(missingRes.ok, false);
  assert.ok(missingRes.errors.some((e) => e.includes('sample-skill') && e.includes('beta')), missingRes.errors.join('\n'));

  const extraRes = verifyStageParity('sample-skill', ['alpha'], `${missingProc}\n## Stage: gamma\n`);
  assert.strictEqual(extraRes.ok, false);
  assert.ok(extraRes.errors.some((e) => e.includes('sample-skill') && e.includes('gamma')), extraRes.errors.join('\n'));
});

for (const spec of MANUAL_PROCEDURE_SKILLS) {
  test(`${spec.skill}: script stage IDs match references/manual-procedure.md headings and safety contract`, () => {
    const declaredIds = [];
    for (const rel of spec.scripts) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const id of extractDeclaredStageIds(content)) {
        if (!declaredIds.includes(id)) declaredIds.push(id);
      }
    }

    const procPath = path.join(ROOT, 'skills', spec.skill, 'references', 'manual-procedure.md');
    const procText = fs.existsSync(procPath) ? fs.readFileSync(procPath, 'utf8') : null;
    const verdict = verifyStageParity(spec.skill, declaredIds, procText);
    assert.strictEqual(verdict.ok, true, verdict.errors.join('\n'));

    const skillMd = fs.readFileSync(path.join(ROOT, 'skills', spec.skill, 'SKILL.md'), 'utf8');
    assert.match(skillMd, /references\/manual-procedure\.md/, `${spec.skill}/SKILL.md must reference references/manual-procedure.md fallback`);
  });
}

test('lesson-learn procedure states the redaction rule before any stage and keeps NOT_RUN', () => {
  const text = fs.readFileSync(path.join(ROOT, 'skills/lesson-learn/references/manual-procedure.md'), 'utf8');
  const safety = /^##\s+Safety Rules\b[\s\S]*?(?=^##\s)/m.exec(text);
  assert.ok(safety, 'Safety Rules section is required');
  assert.match(safety[0], /redact/i);
  assert.match(safety[0], /\[REDACTED\]/);
  assert.match(safety[0], /\bNOT_RUN\b/);
  assert.ok(safety.index < text.search(/^##\s+Stage:/m));
});

// --- deploy list help ---

const LIST_HELP_SCRIPT = path.join(ROOT, 'skills/deploy-list/scripts/deploy-list.sh');
const BASH = '/bin/bash';

test('deploy-list help is self-contained and matches the CLI', () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-deploy-list-empty-'));
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-deploy-list-path-'));
  try {
    const help = spawnSync(BASH, [LIST_HELP_SCRIPT, '--help'], {
      cwd: emptyDir,
      env: { ...process.env, PATH: emptyPath },
      encoding: 'utf8',
    });
    assert.strictEqual(help.status, 0, help.stderr);
    assert.ok(help.stdout.trim().length > 0);
    assert.strictEqual(help.stderr, '');

    const shortHelp = spawnSync(BASH, [LIST_HELP_SCRIPT, '-h'], {
      cwd: emptyDir,
      env: { ...process.env, PATH: emptyPath },
      encoding: 'utf8',
    });
    assert.strictEqual(shortHelp.status, 0, shortHelp.stderr);
    assert.strictEqual(shortHelp.stdout, help.stdout);
    assert.strictEqual(shortHelp.stderr, '');

    const source = fs.readFileSync(LIST_HELP_SCRIPT, 'utf8');
    const flags = [...source.matchAll(/^\s+(--[a-z-]+)\)/gm)].map((match) => match[1]);
    assert.strictEqual(flags.length, 12);
    for (const flag of flags) assert.ok(help.stdout.includes(flag), `help is missing ${flag}`);

    for (const preset of ['php-yii', 'laravel', 'node', 'python', 'generic']) {
      assert.ok(help.stdout.includes(preset), `help is missing preset ${preset}`);
    }
    for (const probe of ['protected/yii.php', 'artisan', 'package.json', 'pyproject.toml']) {
      assert.ok(help.stdout.includes(probe), `help is missing probe ${probe}`);
    }

    const baseDefault = /^\s*BASE="\$\{DEFAULT_BASE:-([^}]+)\}"/m.exec(source);
    assert.ok(baseDefault, 'script BASE default could not be located');
    const helpBaseDefault = /^\s*--base REF\s+default: \$\{DEFAULT_BASE:-([^}]+)\}/m.exec(help.stdout);
    assert.ok(helpBaseDefault, 'help base default could not be located');
    assert.strictEqual(helpBaseDefault[1], baseDefault[1]);

    for (const detail of [
      'Otherwise it selects generic',
      'config.sh variables: DEFAULT_PRESET, DEFAULT_BASE, DEFAULT_LANG, DEFAULT_AUTHOR.',
      'Scope modes (mutually exclusive):',
      'The anchor is a literal full string (date, author, [tag], description); no regex escaping.',
      'Pinned: --deploy-commits SHA1,SHA2,...',
      'Fallback: without --anchor or selected deploy commits',
    ]) {
      assert.ok(help.stdout.includes(detail), `help is missing ${detail}`);
    }

    const markers = [
      '# deploy-list schema=v1 header (locked)',
      'optional ⚠️ base-equals-head warning',
      'update time, tag, and project lines',
      'update-files line and main group',
      'optional ⚠️ Out of scope header and group',
      '📊 Stats header',
      '🚫 Filtered out (not deployed) header',
      '🔁 Rollback hints header',
      '# end deploy-list schema=v1 footer (locked)',
    ];
    const markerOffsets = markers.map((marker) => help.stdout.indexOf(marker));
    assert.ok(markerOffsets.every((offset) => offset >= 0), 'help is missing an output marker');
    assert.deepStrictEqual(markerOffsets, [...markerOffsets].sort((left, right) => left - right));
    assert.ok(help.stdout.includes('prefixes ⚠️ 📊 🚫 🔁 are locked.'));

    const withLaterHelp = spawnSync(BASH, [LIST_HELP_SCRIPT, '--description', '--help'], {
      cwd: emptyDir,
      env: process.env,
      encoding: 'utf8',
    });
    assert.strictEqual(withLaterHelp.status, 1, withLaterHelp.stderr);
    assert.match(withLaterHelp.stderr, /ERROR: --tag required/);
    assert.ok(!withLaterHelp.stdout.includes('Usage:'), 'later --help printed usage');

    const withLaterShortHelp = spawnSync(BASH, [LIST_HELP_SCRIPT, '--description', '-h'], {
      cwd: emptyDir,
      env: process.env,
      encoding: 'utf8',
    });
    assert.strictEqual(withLaterShortHelp.status, 1, withLaterShortHelp.stderr);
    assert.match(withLaterShortHelp.stderr, /ERROR: --tag required/);
    assert.ok(!withLaterShortHelp.stdout.includes('Usage:'), 'later -h printed usage');

    const noArgs = spawnSync(BASH, [LIST_HELP_SCRIPT], {
      cwd: emptyDir,
      env: process.env,
      encoding: 'utf8',
    });
    assert.strictEqual(noArgs.status, 1, noArgs.stderr);
    assert.match(noArgs.stderr, /ERROR: --tag required/);
    assert.ok(!noArgs.stdout.includes('Usage:'), 'no arguments printed usage');
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(emptyPath, { recursive: true, force: true });
  }
});

// --- pages publication ---

// Privacy and support pages are published on GitHub Pages and every manifest
// points there (#1499). Static checks only: the live URL needs repository
// Pages settings that a test cannot change.

const PAGES_BASE = 'https://hmj1026.github.io/dhpk';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('listing metadata privacy and support URLs point at GitHub Pages', () => {
  const iface = JSON.parse(read('manifests/listing-metadata.json')).extensions['com.openai'].interface;
  assert.strictEqual(iface.privacyPolicyURL, `${PAGES_BASE}/privacy.html`);
  assert.strictEqual(iface.supportURL, `${PAGES_BASE}/support.html`);
});

test('the rendered OpenAI manifest carries the same Pages URLs', () => {
  const iface = renderOpenaiSubmissionManifest(ROOT, '0.0.0').extensions['com.openai'].interface;
  assert.strictEqual(iface.privacyPolicyURL, `${PAGES_BASE}/privacy.html`);
  assert.strictEqual(iface.supportURL, `${PAGES_BASE}/support.html`);
});

test('the privacy policy is finalized and carries no DRAFT marker', () => {
  const text = read('docs/privacy.md');
  assert.doesNotMatch(text, /DRAFT/i);
  assert.doesNotMatch(text, /this draft/i);
});

test('the support page no longer calls the support URL a candidate', () => {
  assert.doesNotMatch(read('docs/support.md'), /candidate support URL/i);
});

test('the Pages workflow publishes exactly the privacy and support pages with pinned actions', () => {
  const workflow = read('.github/workflows/pages.yml');
  assert.match(workflow, /docs\/privacy\.md/);
  assert.match(workflow, /docs\/support\.md/);
  assert.match(workflow, /deploy-pages@[0-9a-f]{40}/);
  assert.match(workflow, /pages: write/);
  assert.match(workflow, /id-token: write/);
  assert.doesNotMatch(workflow, /uses: [^\n]*@(v\d|main|master)\b/);
});

run('validate-docs');
