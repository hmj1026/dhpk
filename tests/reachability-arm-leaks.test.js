'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { findArmLeaks } = require('../benchmarks/reachability/lib/arm-leaks');
const { removeSection } = require('../benchmarks/reachability/lib/arms');
const { cases } = require('./_lib/reachability-section-fixtures');

const sectionFile = 'agents/reviewer.md';
const heading = 'Stack traps';
const section = { file: sectionFile, heading };
const coverage = {
  files: { [sectionFile]: { sections: { [heading]: { tasks: ['C6'] } } } },
};

function withTree(fn) {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-arm-leaks-'));
  try { return fn(tree); } finally { fs.rmSync(tree, { recursive: true, force: true }); }
}

function message(leaks) {
  return leaks.map(({ task, section: name, files }) =>
    `Task ${task} passes section "${name}" from kept file(s) ${files.join(', ')}; ask for text that occurs only in the section or declare the section untested.`).join('\n');
}

test('a kept duplicate reports its task, section and file, then clears when the duplicate is removed', () => {
  withTree((tree) => {
    const sectionPath = path.join(tree, sectionFile);
    const duplicatePath = path.join(tree, 'agents/duplicate.md');
    fs.mkdirSync(path.dirname(sectionPath), { recursive: true });
    fs.writeFileSync(sectionPath, `# Reviewer\n\n## ${heading}\n\n${cases.C6.pass}\n\n## Other\n`);
    fs.writeFileSync(duplicatePath, cases.C6.pass);

    const leaks = findArmLeaks(tree, [section], coverage);
    assert.deepStrictEqual(leaks, [{ task: 'C6', section: heading, files: ['agents/duplicate.md'] }], message(leaks));
    assert.ok(fs.readFileSync(sectionPath, 'utf8').includes(`## ${heading}`), 'section file must be restored');
    assert.strictEqual(fs.readFileSync(duplicatePath, 'utf8'), cases.C6.pass, 'kept file must be restored');

    fs.writeFileSync(duplicatePath, 'This file does not answer the C6 task.');
    assert.deepStrictEqual(findArmLeaks(tree, [section], coverage), []);
  });
});

test('a section without maintainer task coverage is skipped', () => {
  withTree((tree) => {
    fs.mkdirSync(path.join(tree, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(tree, sectionFile), `## ${heading}\n\n${cases.C6.pass}\n`);
    fs.writeFileSync(path.join(tree, 'agents/duplicate.md'), cases.C6.pass);
    const consumerCoverage = {
      files: { [sectionFile]: { sections: { [heading]: { tasks: ['D1'] } } } },
    };
    assert.deepStrictEqual(findArmLeaks(tree, [section], consumerCoverage), []);
  });
});

test('oversized files and symlinks are skipped, while a missing section uses the arm error', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-arm-leaks-target-'));
  try {
    const target = path.join(outside, 'answer.md');
    fs.writeFileSync(target, cases.C6.pass);
    withTree((tree) => {
      fs.mkdirSync(path.join(tree, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(tree, sectionFile), `## ${heading}\n\n${cases.C6.pass}\n`);
      const largePath = path.join(tree, 'agents/large.md');
      fs.writeFileSync(largePath, `${cases.C6.pass}${'x'.repeat(1024 * 1024)}`);
      fs.symlinkSync(target, path.join(tree, 'agents/link.md'));
      assert.deepStrictEqual(findArmLeaks(tree, [section], coverage), []);

      const missing = { file: 'agents/missing.md', heading };
      const missingCoverage = {
        files: { [missing.file]: { sections: { [heading]: { tasks: ['C6'] } } } },
      };
      assert.throws(() => findArmLeaks(tree, [missing], missingCoverage), /section file is missing from arm tree/);
    });
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('the matching agent entry of the dhpk-setup payload loses the section, and the file is restored', () => {
  withTree((tree) => {
    const payloadFile = 'dist/plugin/skills/dhpk-setup/data/codex-agents.json';
    const toml = `developer_instructions = """\nIntro\n\n## ${heading}\n\n${cases.C6.pass}\n"""\n`;
    const document = { files: { 'agents/reviewer.toml': toml, 'agents/other.toml': 'name = "other"\n' } };
    const original = `${JSON.stringify(document, null, 2)}\n`;
    fs.mkdirSync(path.join(tree, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(tree, path.dirname(payloadFile)), { recursive: true });
    fs.writeFileSync(path.join(tree, sectionFile), `## ${heading}\n\n${cases.C6.pass}\n`);
    fs.writeFileSync(path.join(tree, payloadFile), original);

    const leaks = findArmLeaks(tree, [section], coverage);
    assert.deepStrictEqual(leaks, [], message(leaks));
    assert.strictEqual(fs.readFileSync(path.join(tree, payloadFile), 'utf8'), original);

    assert.ok(removeSection(tree, section).includes(payloadFile));
    const edited = JSON.parse(fs.readFileSync(path.join(tree, payloadFile), 'utf8'));
    assert.strictEqual(edited.files['agents/reviewer.toml'], 'developer_instructions = """\nIntro\n\n"""\n');
    assert.strictEqual(edited.files['agents/other.toml'], 'name = "other"\n');
  });
});

test('each payload entry is graded as the file that it installs', () => {
  withTree((tree) => {
    const payloadFile = 'skills/dhpk-setup/data/codex-agents.json';
    const scan = (files) => {
      fs.writeFileSync(path.join(tree, payloadFile), JSON.stringify({ files }));
      return findArmLeaks(tree, [section], coverage);
    };
    fs.mkdirSync(path.join(tree, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(tree, path.dirname(payloadFile)), { recursive: true });
    fs.writeFileSync(path.join(tree, sectionFile), `## ${heading}\n\nbody\n`);

    assert.deepStrictEqual(scan({ 'agents/kept.toml': cases.C6.pass }).map((leak) => leak.files), [[payloadFile]]);
    // Halves of an answer in two entries are two files, as they are under codex/agents/.
    const half = Math.ceil(cases.C6.pass.length / 2);
    assert.deepStrictEqual(scan({ 'agents/a.toml': cases.C6.pass.slice(0, half), 'agents/b.toml': cases.C6.pass.slice(half) }), []);
  });
});

test('repository arm has no kept file that passes a removed section grader', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-arm-leaks-repo-'));
  try {
    const root = path.resolve(__dirname, '..');
    const { exportArm, listSections } = require('../benchmarks/reachability/lib/arms');
    const { loadCoverage } = require('../benchmarks/reachability/lib/section-coverage');
    exportArm({ root, ref: 'HEAD', dest: tree });
    const leaks = findArmLeaks(tree, listSections(tree), loadCoverage());
    assert.deepStrictEqual(leaks, [], message(leaks));
  } finally { fs.rmSync(tree, { recursive: true, force: true }); }
});

run('reachability-arm-leaks');
