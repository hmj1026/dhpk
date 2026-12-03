'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const SOURCE = path.join(__dirname, '..', 'scripts', 'hooks', '_lib');
const HOST = 'com.anthropic.claude-code';

test('Bash resolves flat and nested skills from the physical hook package', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-skills-root-')));
  try {
    const pkg = path.join(tmp, 'pkg');
    const skills = path.join(pkg, 'skills');
    fs.mkdirSync(path.join(skills, 'flow-guide', 'scripts'), { recursive: true });

    for (const [root, expected] of [
      [pkg, skills],
      [path.join(pkg, HOST), skills],
      [path.join(pkg, 'com.cursor'), null],
    ]) {
      const hooks = path.join(root, 'scripts', 'hooks');
      fs.mkdirSync(path.join(hooks, '_lib'), { recursive: true });
      for (const file of ['plugin-root.sh', 'session-env.sh']) {
        fs.copyFileSync(path.join(SOURCE, file), path.join(hooks, '_lib', file));
      }
      const result = spawnSync('bash', ['-ec', [
        '. "$1/_lib/plugin-root.sh"',
        'dhpk_plugin_root "$1"',
        'dhpk_skills_root "$PLUGIN_ROOT"',
      ].join('\n'), 'bash', hooks], { encoding: 'utf8' });

      assert.ifError(result.error);
      assert.strictEqual(result.status, expected ? 0 : 1, result.stderr);
      assert.strictEqual(result.stdout.trim(), expected || '');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a trailing slash on the plugin root still resolves the nested skills directory', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-skills-root-slash-')));
  try {
    const skills = path.join(tmp, 'skills');
    fs.mkdirSync(skills);
    fs.mkdirSync(path.join(tmp, HOST));
    for (const root of [`${path.join(tmp, HOST)}/`, `${path.join(tmp, HOST)}//`, `${tmp}/`]) {
      const result = spawnSync('bash', ['-ec', '. "$1"\ndhpk_skills_root "$2"', 'bash',
        path.join(SOURCE, 'plugin-root.sh'), root], { encoding: 'utf8' });
      assert.ifError(result.error);
      assert.strictEqual(result.status, 0, `${root}: ${result.stderr}`);
      assert.strictEqual(result.stdout.trim(), skills, root);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

for (const [layout, extension] of [['flat', ''], ['nested', HOST], ['unrelated', 'com.cursor']]) {
  test(`invocation-class CLI resolves the skills directory in the ${layout} layout`, () => {
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-invocation-layout-'));
    try {
      const root = path.join(pkg, extension);
      const skill = path.join(pkg, 'skills', 'layout-fixture');
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, 'SKILL.md'),
        '---\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\n');
      for (const file of [
        'scripts/lib/resolve-invocation-class.js',
        'scripts/lib/package-root.js',
        'scripts/ci/_lib/frontmatter.js',
      ]) {
        const destination = path.join(root, file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(path.join(__dirname, '..', file), destination);
      }

      const result = spawnSync(process.execPath, [
        path.join(root, 'scripts/lib/resolve-invocation-class.js'), 'dhpk:layout-fixture',
      ], { encoding: 'utf8' });
      assert.ifError(result.error);
      const supported = layout !== 'unrelated';
      assert.strictEqual(result.status, supported ? 0 : 1, result.stderr);
      assert.strictEqual(result.stdout.trim(), supported ? 'implicit-eligible' : '');
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true });
    }
  });
}

run('skills-root');
