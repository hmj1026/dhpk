'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'dhpk-install.js');

function withTempEnv(body) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gitignore-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  try {
    return body({ root, home, project });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function gitInit(project) {
  execFileSync('git', ['init'], { cwd: project, stdio: 'pipe' });
}

function runCli(args, home, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: home, ...extraEnv },
    encoding: 'utf8',
  });
}

function gitStatusPaths(project) {
  const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: project,
    encoding: 'utf8',
  });
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.slice(3));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

for (const surface of ['codex-sync', 'cursor']) {
  const hostDir = surface === 'codex-sync' ? '.codex' : '.cursor';

  test(`testConsumerGitignore_${surface}_planAndInstallJsonIncludeOwnedPatterns`, () => withTempEnv(({ home, project }) => {
    gitInit(project);

    const planRes = runCli([surface, 'plan', '--project-root', project, '--json'], home);
    assert.ok(planRes.status === 0 || planRes.status === 1, `unexpected plan exit ${planRes.status}: ${planRes.stderr}`);
    const planJson = JSON.parse(planRes.stdout);
    assert.ok(Array.isArray(planJson.consumerGitignoreLines), 'plan JSON must include consumerGitignoreLines array');
    assert.ok(planJson.consumerGitignoreLines.length > 0, 'plan consumerGitignoreLines must be non-empty');
    assert.strictEqual(fs.existsSync(path.join(project, '.gitignore')), false, 'plan must not write .gitignore');

    const installRes = runCli([surface, 'install', '--project-root', project, '--yes', '--json'], home);
    assert.strictEqual(installRes.status, 0, `install failed: ${installRes.stderr}`);
    const installJson = JSON.parse(installRes.stdout);
    assert.ok(Array.isArray(installJson.consumerGitignoreLines), 'install JSON must include consumerGitignoreLines array');
    assert.deepStrictEqual(installJson.consumerGitignoreLines, planJson.consumerGitignoreLines);
    assert.strictEqual(fs.existsSync(path.join(project, '.gitignore')), false, 'install must not write .gitignore');

    fs.writeFileSync(path.join(project, '.gitignore'), `${installJson.consumerGitignoreLines.join('\n')}\n`, 'utf8');
    const untracked = gitStatusPaths(project).filter((item) => item !== '.gitignore');
    assert.deepStrictEqual(untracked, [], `untracked installer-owned paths remained: ${untracked.join(', ')}`);
  }));

  test(`testConsumerGitignore_${surface}_consumerOwnedSkillNotIgnored`, () => withTempEnv(({ home, project }) => {
    gitInit(project);
    const consumerSkill = '.agents/skills/consumer-custom-skill/SKILL.md';
    const consumerHostFile = `${hostDir}/consumer-custom.txt`;
    writeFile(path.join(project, consumerSkill), '# custom skill\n');
    writeFile(path.join(project, consumerHostFile), 'custom\n');

    const installRes = runCli([surface, 'install', '--project-root', project, '--yes', '--json'], home);
    assert.strictEqual(installRes.status, 0, `install failed: ${installRes.stderr}`);
    const installJson = JSON.parse(installRes.stdout);
    assert.ok(Array.isArray(installJson.consumerGitignoreLines));

    fs.writeFileSync(path.join(project, '.gitignore'), `${installJson.consumerGitignoreLines.join('\n')}\n`, 'utf8');

    const checkSkill = spawnSync('git', ['check-ignore', consumerSkill], { cwd: project, encoding: 'utf8' });
    assert.notStrictEqual(checkSkill.status, 0, 'consumer-owned skill under .agents/skills/ must not be ignored');

    const checkHost = spawnSync('git', ['check-ignore', consumerHostFile], { cwd: project, encoding: 'utf8' });
    assert.notStrictEqual(checkHost.status, 0, `consumer-owned file under ${hostDir}/ must not be ignored`);

    const untracked = gitStatusPaths(project);
    assert.ok(untracked.includes(consumerSkill), 'consumer skill must remain visible to git status');
    assert.ok(untracked.includes(consumerHostFile), 'consumer host file must remain visible to git status');
  }));

  test(`testConsumerGitignore_${surface}_textOutputPrintsSuggestionOnceWhenNotIgnored`, () => withTempEnv(({ home, project }) => {
    gitInit(project);

    const planRes = runCli([surface, 'plan', '--project-root', project], home);
    assert.ok(planRes.status === 0 || planRes.status === 1, `unexpected plan exit ${planRes.status}: ${planRes.stderr}`);
    assert.match(planRes.stdout, /Suggested \.gitignore lines/);
    assert.match(planRes.stdout, /\.agents\/\.dhpk-installed\.json/);
    assert.strictEqual(planRes.stdout.match(/Suggested \.gitignore lines/g)?.length, 1, 'plan text suggestion must print once');
    assert.strictEqual(fs.existsSync(path.join(project, '.gitignore')), false, 'plan text must not write .gitignore');

    const installRes = runCli([surface, 'install', '--project-root', project, '--yes'], home);
    assert.strictEqual(installRes.status, 0, `install failed: ${installRes.stderr}`);
    assert.match(installRes.stdout, /Suggested \.gitignore lines/);
    assert.match(installRes.stdout, /\.agents\/\.dhpk-installed\.json/);
    assert.strictEqual(installRes.stdout.match(/Suggested \.gitignore lines/g)?.length, 1, 'install text suggestion must print once');
    assert.strictEqual(fs.existsSync(path.join(project, '.gitignore')), false, 'install text must not write .gitignore');
  }));

  test(`testConsumerGitignore_${surface}_textOutputOmitsSuggestionWhenAllIgnored`, () => withTempEnv(({ home, project }) => {
    gitInit(project);

    const seedRes = runCli([surface, 'plan', '--project-root', project, '--json'], home);
    assert.ok(seedRes.status === 0 || seedRes.status === 1);
    const seedJson = JSON.parse(seedRes.stdout);
    assert.ok(Array.isArray(seedJson.consumerGitignoreLines) && seedJson.consumerGitignoreLines.length > 0);
    fs.writeFileSync(path.join(project, '.gitignore'), `${seedJson.consumerGitignoreLines.join('\n')}\n`, 'utf8');

    const planText = runCli([surface, 'plan', '--project-root', project], home);
    assert.ok(planText.status === 0 || planText.status === 1);
    assert.doesNotMatch(planText.stdout, /Suggested \.gitignore lines/);
    assert.doesNotMatch(planText.stdout, /\.agents\/\.dhpk-installed\.json/);

    const installText = runCli([surface, 'install', '--project-root', project, '--yes'], home);
    assert.strictEqual(installText.status, 0, `install failed: ${installText.stderr}`);
    assert.doesNotMatch(installText.stdout, /Suggested \.gitignore lines/);
    assert.doesNotMatch(installText.stdout, /\.agents\/\.dhpk-installed\.json/);
  }));

  test(`testConsumerGitignore_${surface}_newOwnedPathAppearsWithoutCodeChange`, () => withTempEnv(({ root, home, project }) => {
    gitInit(project);
    const sourceCopy = path.join(root, 'source');
    fs.cpSync(REPO_ROOT, sourceCopy, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}.git`) && !src.includes(`${path.sep}node_modules`),
    });

    const extraAssetRel = 'dhpk/extra-test-asset.txt';
    const extraSourceRel = `${surface === 'codex-sync' ? 'codex' : 'cursor'}/${extraAssetRel}`;
    writeFile(path.join(sourceCopy, extraSourceRel), 'extra owned asset\n');

    const invPath = path.join(sourceCopy, 'manifests', 'distribution-inventory.json');
    const inventory = JSON.parse(fs.readFileSync(invPath, 'utf8'));
    inventory.supporting_assets.push({ source: extraSourceRel, destination: extraAssetRel });
    fs.writeFileSync(invPath, `${JSON.stringify(inventory, null, 2)}\n`, 'utf8');

    const installRes = runCli([surface, 'install', '--project-root', project, '--source', sourceCopy, '--yes', '--json'], home);
    assert.strictEqual(installRes.status, 0, `install failed: ${installRes.stderr}`);
    const installJson = JSON.parse(installRes.stdout);
    const expectedLine = `${hostDir}/${extraAssetRel}`;
    assert.ok(
      Array.isArray(installJson.consumerGitignoreLines) && installJson.consumerGitignoreLines.includes(expectedLine),
      `expected ${expectedLine} in consumerGitignoreLines`,
    );

    fs.writeFileSync(path.join(project, '.gitignore'), `${installJson.consumerGitignoreLines.join('\n')}\n`, 'utf8');
    const untracked = gitStatusPaths(project).filter((item) => item !== '.gitignore');
    assert.deepStrictEqual(untracked, [], `untracked paths remained: ${untracked.join(', ')}`);
  }));
}

test('testConsumerGitignore_nonGitProject_stillIncludesJsonAndPrintsTextSuggestion', () => withTempEnv(({ home, project }) => {
  writeFile(path.join(project, 'package.json'), '{"name":"non-git-consumer"}\n');

  const jsonRes = runCli(['codex-sync', 'install', '--project-root', project, '--yes', '--json'], home);
  assert.strictEqual(jsonRes.status, 0, `install failed: ${jsonRes.stderr}`);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.ok(Array.isArray(parsed.consumerGitignoreLines) && parsed.consumerGitignoreLines.length > 0);

  const textRes = runCli(['codex-sync', 'install', '--project-root', project, '--yes'], home);
  assert.strictEqual(textRes.status, 0, `text install failed: ${textRes.stderr}`);
  assert.match(textRes.stdout, /Suggested \.gitignore lines/);
}));

run('install-consumer-gitignore');
