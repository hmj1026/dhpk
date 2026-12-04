'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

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

run('validate-doc-routing');
