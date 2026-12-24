'use strict';

// Coverage for scripts/run-skill.sh — resolves <repo>/skills/<name>/scripts/<file>
// relative to the wrapper's own location and execs it with the matching
// interpreter (node/.js, python3/.py, bash/.sh). Guards path components and
// unknown script types/missing files with exit 2.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'run-skill.sh');

function runScript(args) {
  return spawnSync('bash', [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
}

function isolatedRunSkill({ inventory, helper, target }) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-skill-security-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-skill-outside-')));
  try {
    fs.cpSync(path.join(ROOT, 'scripts'), path.join(scratch, 'scripts'), { recursive: true, dereference: true });
    fs.mkdirSync(path.join(scratch, 'manifests'), { recursive: true });
    if (inventory !== undefined) {
      fs.writeFileSync(path.join(scratch, 'manifests', 'distribution-inventory.json'), inventory);
    }
    const helperPath = path.join(scratch, 'skills', helper.skill, 'scripts', helper.file);
    fs.mkdirSync(path.dirname(helperPath), { recursive: true });
    const outsidePath = path.join(outside, 'retained-helper.js');
    fs.writeFileSync(outsidePath, 'process.stdout.write("outside-helper-executed\\n");\n');
    if (target === 'symlink') fs.symlinkSync(outsidePath, helperPath);
    else fs.writeFileSync(helperPath, 'process.stdout.write("retained-helper-executed\\n");\n');
    const result = spawnSync('bash', [path.join(scratch, 'scripts', 'run-skill.sh'), helper.skill, helper.file], {
      cwd: scratch,
      encoding: 'utf8',
      timeout: 10000,
    });
    return { result, scratch, outside };
  } catch (error) {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    throw error;
  }
}

test('the Claude marketplace wrapper accepts its packaged inventory before looking up a script', () => {
  const wrapper = path.join(ROOT, 'dist/claude-marketplace/package/scripts/run-skill.sh');
  const result = spawnSync('bash', [wrapper, 'repo-intake', 'no-such.js'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 2, result.stderr);
  assert.match(result.stderr, /script not found/);
  assert.doesNotMatch(result.stderr, /distribution inventory/);
});

test('the Claude marketplace plugin wrapper runs a script from the skills directory beside its root', () => {
  const wrapper = path.join(ROOT, 'dist/plugin/com.anthropic.claude-code/scripts/run-skill.sh');
  const result = spawnSync('bash', [wrapper, 'flow-drive', 'plan-tickets.js', '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.doesNotMatch(result.stderr, /canonical skills root is unavailable/);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: plan-tickets\.js/);
});

test('a skills directory above a root with another name is never used', () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-skill-parent-skills-')));
  try {
    const root = path.join(scratch, 'other-root');
    fs.cpSync(path.join(ROOT, 'scripts'), path.join(root, 'scripts'), { recursive: true, dereference: true });
    fs.mkdirSync(path.join(root, 'manifests'), { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, 'manifests', 'distribution-inventory.json'),
      path.join(root, 'manifests', 'distribution-inventory.json'),
    );
    const helperPath = path.join(scratch, 'skills', 'repo-intake', 'scripts', 'helper.js');
    fs.mkdirSync(path.dirname(helperPath), { recursive: true });
    fs.writeFileSync(helperPath, 'process.stdout.write("parent-helper-executed\\n");\n');
    const res = spawnSync('bash', [path.join(root, 'scripts', 'run-skill.sh'), 'repo-intake', 'helper.js'], {
      cwd: scratch,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 2, res.stderr);
    assert.match(res.stderr, /canonical skills root is unavailable/i);
    assert.strictEqual(res.stdout, '');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
});

test('missing args prints usage and exits 2', () => {
  const res = runScript(['only-one-arg']);
  assert.strictEqual(res.status, 2);
  assert.ok(res.stderr.includes('usage:'), res.stderr);
});

test('resolves and execs a real .js skill script (read-only repo-intake scan)', () => {
  const res = runScript(['repo-intake', 'scan_repo.js', '--format', 'json']);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(res.stdout.length > 0);
  assert.doesNotThrow(() => JSON.parse(res.stdout));
});

test('missing canonical skills root fails closed before script lookup', () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-skill-no-skills-')));
  try {
    fs.cpSync(path.join(ROOT, 'scripts'), path.join(scratch, 'scripts'), { recursive: true, dereference: true });
    fs.mkdirSync(path.join(scratch, 'manifests'), { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, 'manifests', 'distribution-inventory.json'),
      path.join(scratch, 'manifests', 'distribution-inventory.json'),
    );
    const res = spawnSync('bash', [path.join(scratch, 'scripts', 'run-skill.sh'), 'repo-intake', 'scan_repo.js'], {
      cwd: scratch,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 2, res.stderr);
    assert.match(res.stderr, /canonical skills root is unavailable/i);
    assert.strictEqual(res.stdout, '');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('rejects a skill-name argument containing a path component', () => {
  const res = runScript(['../etc', 'scan_repo.js']);
  assert.strictEqual(res.status, 2);
  assert.ok(res.stderr.includes('illegal path component'), res.stderr);
});

test('rejects a file argument containing a path component', () => {
  const res = runScript(['repo-intake', '../../etc/passwd']);
  assert.strictEqual(res.status, 2);
  assert.ok(res.stderr.includes('illegal path component'), res.stderr);
});

test('unknown skill/script combination reports script not found (exit 2)', () => {
  const res = runScript(['nonexistent-skill-xyz', 'nope.js']);
  assert.strictEqual(res.status, 2);
  assert.ok(res.stderr.includes('script not found'), res.stderr);
});

test('malformed inventory fails closed before a retained helper can execute', () => {
  const helper = { skill: 'dhpk-retired-helper', file: 'retained.js' };
  const { result, scratch, outside } = isolatedRunSkill({ inventory: '{malformed', helper });
  try {
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /distribution inventory.*(malformed|unavailable|invalid)/i);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('unavailable inventory fails closed before a retained helper can execute', () => {
  const helper = { skill: 'dhpk-retired-helper', file: 'retained.js' };
  const { result, scratch, outside } = isolatedRunSkill({ inventory: undefined, helper });
  try {
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /distribution inventory.*(malformed|unavailable|invalid)/i);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('rejects a script symlink that resolves outside the canonical skills root', () => {
  const helper = { skill: 'dhpk-retained-helper', file: 'retained.js' };
  const inventory = fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8');
  const { result, scratch, outside } = isolatedRunSkill({ inventory, helper, target: 'symlink' });
  try {
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /script target escapes the canonical skills root|symlinked script targets are not executable/i);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('an existing bare unsupported script is rejected without executing its contents', () => {
  const inventory = fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8');
  const helper = { skill: 'repo-intake', file: 'retained.txt' };
  const { result, scratch, outside } = isolatedRunSkill({ inventory, helper });
  try {
    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stderr.trim(), 'run-skill: unsupported script type: retained.txt');
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

run('run-skill');
