'use strict';

require('./_lib/ungated-installer');

const { test, run, assert } = require('./_lib/tinytest');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shouldPrintGitignoreSuggestion, formatGitignoreSuggestion } = require('../scripts/lib/dhpk-install-gitignore-suggestion');
const { parseRequest, execute } = require('../scripts/lib/dhpk-install-lifecycle');
const { readPackageSourceVersion } = require('../scripts/lib/install-history');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = readPackageSourceVersion(REPO_ROOT);

function loadManifests() {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifests', name), 'utf8'));
  return {
    inventory: read('distribution-inventory.json'),
    profiles: read('install-profiles.json'),
    moduleCatalog: read('module-catalog.json'),
  };
}

const MANIFESTS = loadManifests();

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

function runLifecycle(args, home, extraEnv = {}) {
  const request = parseRequest(args);
  const { inventory, ...manifests } = MANIFESTS;
  const result = execute(request, inventory, {
    ...manifests,
    root: REPO_ROOT,
    sourceVersion: SOURCE_VERSION,
    env: { ...process.env, HOME: home, ...extraEnv },
  });
  const status = result.exitCode ?? (result.lifecycle.verdict === 'BLOCKED' ? 2 : 0);
  const stderr = (result.installer?.stderr || []).join('\n');
  return { request, result, status, stderr };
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

const SCRATCH_SEGMENT_PREFIX = '.dhpk-test-scratch-';

function sourceCopyFilter(src) {
  if (src.includes(`${path.sep}.git`) || src.includes(`${path.sep}node_modules`)) return false;
  return !path.relative(REPO_ROOT, src).split(path.sep).some((segment) => segment.startsWith(SCRATCH_SEGMENT_PREFIX));
}

function copySourceTree(dest) {
  const listed = execFileSync(
    'git',
    ['-C', REPO_ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  ).split('\0').filter(Boolean);
  for (const rel of new Set(listed)) {
    const from = path.join(REPO_ROOT, rel);
    if (!sourceCopyFilter(from)) continue;
    let stat;
    try {
      stat = fs.lstatSync(from);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    const isLink = stat.isSymbolicLink();
    if (!isLink && !stat.isFile()) continue;
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (isLink) {
      fs.symlinkSync(fs.readlinkSync(from), to);
      continue;
    }
    fs.copyFileSync(from, to);
    fs.chmodSync(to, stat.mode & 0o777);
  }
}

let sharedSourceTree = null;

function getSharedSourceTree() {
  if (!sharedSourceTree) {
    sharedSourceTree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gitignore-src-')));
    process.on('exit', () => {
      if (sharedSourceTree) {
        fs.rmSync(sharedSourceTree, { recursive: true, force: true });
        sharedSourceTree = null;
      }
    });
    copySourceTree(sharedSourceTree);
  }
  return sharedSourceTree;
}

function withMutableSourceTree(body) {
  const sourceCopy = getSharedSourceTree();
  const manifestRels = [
    'manifests/distribution-inventory.json',
    'manifests/install-profiles.json',
    'manifests/profile-projection-sets.json',
  ];
  const originals = manifestRels.map((rel) => {
    const filePath = path.join(sourceCopy, rel);
    return [filePath, fs.readFileSync(filePath, 'utf8')];
  });
  const addedPaths = [];
  const trackAdded = (absPath) => {
    addedPaths.push(absPath);
    return absPath;
  };
  try {
    return body({ sourceCopy, trackAdded });
  } finally {
    for (const [filePath, content] of originals) {
      fs.writeFileSync(filePath, content, 'utf8');
    }
    for (const absPath of addedPaths.reverse()) {
      fs.rmSync(absPath, { recursive: true, force: true });
    }
  }
}

const plannedLinesCache = new Map();

function getPlannedLines(surface) {
  if (!plannedLinesCache.has(surface)) {
    withTempEnv(({ home, project }) => {
      gitInit(project);
      const res = runLifecycle([surface, 'plan', '--project-root', project, '--json'], home);
      assert.ok(res.status === 0 || res.status === 1, `unexpected plan exit ${res.status}: ${res.stderr}`);
      assert.ok(Array.isArray(res.result.consumerGitignoreLines) && res.result.consumerGitignoreLines.length > 0);
      plannedLinesCache.set(surface, res.result.consumerGitignoreLines);
    });
  }
  return plannedLinesCache.get(surface);
}

for (const surface of ['codex-sync', 'cursor']) {
  const hostDir = surface === 'codex-sync' ? '.codex' : '.cursor';

  test(`testConsumerGitignore_${surface}_planAndInstallJsonIncludeOwnedPatterns`, () => withTempEnv(({ home, project }) => {
    gitInit(project);

    const planRes = runLifecycle([surface, 'plan', '--project-root', project, '--json'], home);
    assert.ok(planRes.status === 0 || planRes.status === 1, `unexpected plan exit ${planRes.status}: ${planRes.stderr}`);
    const planJson = planRes.result;
    assert.ok(Array.isArray(planJson.consumerGitignoreLines), 'plan JSON must include consumerGitignoreLines array');
    assert.ok(planJson.consumerGitignoreLines.length > 0, 'plan consumerGitignoreLines must be non-empty');
    plannedLinesCache.set(surface, planJson.consumerGitignoreLines);
    assert.strictEqual(fs.existsSync(path.join(project, '.gitignore')), false, 'plan must not write .gitignore');

    const installRes = runCli([surface, 'install', '--project-root', project, '--yes', '--json'], home);
    assert.strictEqual(installRes.status, 0, `install failed: ${installRes.stderr}`);
    const installJson = JSON.parse(installRes.stdout);
    assert.ok(Array.isArray(installJson.consumerGitignoreLines), 'install JSON must include consumerGitignoreLines array');
    assert.deepStrictEqual(installJson.consumerGitignoreLines, planJson.consumerGitignoreLines);
    assert.strictEqual(fs.existsSync(path.join(project, '.gitignore')), false, 'install must not write .gitignore');
    assert.ok(installJson.consumerGitignoreLines.includes(`${hostDir}/dhpk/`), `expected ${hostDir}/dhpk/ in consumerGitignoreLines`);
    assert.strictEqual(
      installJson.consumerGitignoreLines.some((line) => line.startsWith(`${hostDir}/dhpk/`) && line !== `${hostDir}/dhpk/`),
      false,
      `expected ${hostDir}/dhpk/ to collapse per-file entries`,
    );
    const agentExt = surface === 'codex-sync' ? 'toml' : 'md';
    assert.ok(installJson.consumerGitignoreLines.includes(`${hostDir}/agents/architect.${agentExt}`), `expected per-file ${hostDir}/agents/architect.${agentExt}`);
    assert.strictEqual(installJson.consumerGitignoreLines.includes(`${hostDir}/agents/`), false, `expected ${hostDir}/agents/ not to be collapsed`);
    assert.ok(installJson.consumerGitignoreLines.includes('.agents/skills/change-verdict/'), 'expected per-skill .agents/skills/change-verdict/');
    assert.ok(installJson.consumerGitignoreLines.includes(`${hostDir}/skills/change-verdict`), `expected per-skill ${hostDir}/skills/change-verdict`);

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

    const installRes = runLifecycle([surface, 'install', '--project-root', project, '--yes', '--json'], home);
    assert.strictEqual(installRes.status, 0, `install failed: ${installRes.stderr}`);
    const installJson = installRes.result;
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

    const lines = getPlannedLines(surface);
    assert.strictEqual(shouldPrintGitignoreSuggestion(project, lines), true);
    const suggestion = formatGitignoreSuggestion(project, lines);
    assert.match(suggestion, /Suggested \.gitignore lines/);
    assert.match(suggestion, /\.agents\/\.dhpk-installed\.json/);
    assert.strictEqual(suggestion.match(/Suggested \.gitignore lines/g)?.length, 1, 'formatted suggestion must print once');
    assert.strictEqual(fs.existsSync(path.join(project, '.gitignore')), false, 'formatGitignoreSuggestion must not write .gitignore');
  }));

  test(`testConsumerGitignore_${surface}_textOutputOmitsSuggestionWhenAllIgnored`, () => withTempEnv(({ project }) => {
    gitInit(project);

    const lines = getPlannedLines(surface);
    fs.writeFileSync(path.join(project, '.gitignore'), `${lines.join('\n')}\n`, 'utf8');

    assert.strictEqual(shouldPrintGitignoreSuggestion(project, lines), false);
    const suggestion = formatGitignoreSuggestion(project, lines);
    assert.strictEqual(suggestion, '');
    assert.doesNotMatch(suggestion, /Suggested \.gitignore lines/);
    assert.doesNotMatch(suggestion, /\.agents\/\.dhpk-installed\.json/);
  }));

  test(`testConsumerGitignore_${surface}_newOwnedPathAppearsWithoutCodeChange`, () => withTempEnv(({ home, project }) => withMutableSourceTree(({ sourceCopy, trackAdded }) => {
    gitInit(project);

    const extraAssetRel = 'dhpk/extra-test-asset.txt';
    const extraSourceRel = `${surface === 'codex-sync' ? 'codex' : 'cursor'}/${extraAssetRel}`;
    writeFile(trackAdded(path.join(sourceCopy, extraSourceRel)), 'extra owned asset\n');

    const invPath = path.join(sourceCopy, 'manifests', 'distribution-inventory.json');
    const inventory = JSON.parse(fs.readFileSync(invPath, 'utf8'));
    inventory.supporting_assets.push({ source: extraSourceRel, destination: extraAssetRel });
    fs.writeFileSync(invPath, `${JSON.stringify(inventory, null, 2)}\n`, 'utf8');

    const installRes = runLifecycle([surface, 'install', '--project-root', project, '--source', sourceCopy, '--yes', '--json'], home);
    assert.strictEqual(installRes.status, 0, `install failed: ${installRes.stderr}`);
    const installJson = installRes.result;
    const reservedLine = `${hostDir}/dhpk/`;
    assert.ok(
      Array.isArray(installJson.consumerGitignoreLines) && installJson.consumerGitignoreLines.includes(reservedLine),
      `expected ${reservedLine} in consumerGitignoreLines`,
    );

    fs.writeFileSync(path.join(project, '.gitignore'), `${installJson.consumerGitignoreLines.join('\n')}\n`, 'utf8');
    const assetIgnore = spawnSync('git', ['check-ignore', `${hostDir}/${extraAssetRel}`], { cwd: project, encoding: 'utf8' });
    assert.strictEqual(assetIgnore.status, 0, `expected ${hostDir}/${extraAssetRel} to be ignored by ${reservedLine}`);
    const untracked = gitStatusPaths(project).filter((item) => item !== '.gitignore');
    assert.deepStrictEqual(untracked, [], `untracked paths remained: ${untracked.join(', ')}`);
  })));

  test(`testConsumerGitignore_${surface}_newShippedSkillAppearsWithoutCodeChange`, () => withTempEnv(({ home, project }) => withMutableSourceTree(({ sourceCopy, trackAdded }) => {
    gitInit(project);

    const extraSkill = 'extra-test-skill';
    const hostSrc = surface === 'codex-sync' ? 'codex' : 'cursor';
    const skillContent = `---\nname: ${extraSkill}\ndescription: extra test skill\n---\n\n# Extra Test Skill\n`;
    writeFile(path.join(trackAdded(path.join(sourceCopy, 'skills', extraSkill)), 'SKILL.md'), skillContent);
    writeFile(path.join(trackAdded(path.join(sourceCopy, hostSrc, 'skills', extraSkill)), 'SKILL.md'), skillContent);

    const invPath = path.join(sourceCopy, 'manifests', 'distribution-inventory.json');
    const inventory = JSON.parse(fs.readFileSync(invPath, 'utf8'));
    inventory.skills.push({
      id: extraSkill,
      name: extraSkill,
      name_style: 'portable-family',
      path: `skills/${extraSkill}`,
      capability_id: `dhpk.skill.${extraSkill}`,
      invocation_class: 'implicit-eligible',
      lifecycle: 'promoted',
      tier: 'core',
      profiles: ['core'],
      surfaces: ['claude-core', 'cursor-sync', 'codex-sync', 'codex-native'],
    });
    fs.writeFileSync(invPath, `${JSON.stringify(inventory, null, 2)}\n`, 'utf8');

    const profilesPath = path.join(sourceCopy, 'manifests', 'install-profiles.json');
    const profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
    profiles.profiles.common.skillIds.push(extraSkill);
    fs.writeFileSync(profilesPath, `${JSON.stringify(profiles, null, 2)}\n`, 'utf8');

    const projSetsPath = path.join(sourceCopy, 'manifests', 'profile-projection-sets.json');
    const projSets = JSON.parse(fs.readFileSync(projSetsPath, 'utf8'));
    projSets.profiles.common['codex-sync'].push(extraSkill);
    projSets.profiles.common.cursor.push(extraSkill);
    fs.writeFileSync(projSetsPath, `${JSON.stringify(projSets, null, 2)}\n`, 'utf8');

    const installRes = runLifecycle([surface, 'install', '--project-root', project, '--source', sourceCopy, '--yes', '--json'], home);
    assert.strictEqual(installRes.status, 0, `install failed: ${installRes.stderr}`);
    const installJson = installRes.result;
    const expectedSkillLine = `.agents/skills/${extraSkill}/`;
    assert.ok(
      Array.isArray(installJson.consumerGitignoreLines) && installJson.consumerGitignoreLines.includes(expectedSkillLine),
      `expected ${expectedSkillLine} in consumerGitignoreLines`,
    );

    fs.writeFileSync(path.join(project, '.gitignore'), `${installJson.consumerGitignoreLines.join('\n')}\n`, 'utf8');
    const skillIgnore = spawnSync('git', ['check-ignore', `.agents/skills/${extraSkill}/SKILL.md`], { cwd: project, encoding: 'utf8' });
    assert.strictEqual(skillIgnore.status, 0, `expected .agents/skills/${extraSkill}/SKILL.md to be ignored`);
    const untracked = gitStatusPaths(project).filter((item) => item !== '.gitignore');
    assert.deepStrictEqual(untracked, [], `untracked paths remained: ${untracked.join(', ')}`);
  })));

  test(`testConsumerGitignore_${surface}_sameNameTrackedConsumerSkill_notIgnored`, () => withTempEnv(({ home, project }) => {
    gitInit(project);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: project, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: project, stdio: 'pipe' });

    const trackedSkill = '.agents/skills/change-verdict/SKILL.md';
    const trackedContent = '# consumer tracked skill\n';
    writeFile(path.join(project, trackedSkill), trackedContent);
    execFileSync('git', ['add', trackedSkill], { cwd: project, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'track consumer skill'], { cwd: project, stdio: 'pipe' });

    const planRes = runLifecycle([surface, 'plan', '--project-root', project, '--json'], home);
    assert.ok(planRes.status === 0 || planRes.status === 1, `unexpected plan exit ${planRes.status}: ${planRes.stderr}`);
    const planJson = planRes.result;
    assert.strictEqual(
      planJson.consumerGitignoreLines.includes('.agents/skills/change-verdict/'),
      false,
      'plan consumerGitignoreLines must not ignore colliding tracked consumer skill',
    );
    assert.strictEqual(
      planJson.consumerGitignoreLines.includes(`${hostDir}/skills/change-verdict`),
      false,
      `plan consumerGitignoreLines must not include ${hostDir}/skills/change-verdict when shared skill collides`,
    );

    const installRes = runLifecycle([surface, 'install', '--project-root', project, '--yes', '--json'], home);
    assert.strictEqual(installRes.status, 2, `expected BLOCKED exit 2 on collision, got ${installRes.status}`);
    const installJson = installRes.result;
    assert.strictEqual(installJson.verdict, 'BLOCKED');
    assert.strictEqual(fs.readFileSync(path.join(project, trackedSkill), 'utf8'), trackedContent);
    assert.strictEqual(
      installJson.consumerGitignoreLines.includes('.agents/skills/change-verdict/'),
      false,
      'install consumerGitignoreLines must not ignore colliding tracked consumer skill',
    );
    assert.strictEqual(
      installJson.consumerGitignoreLines.includes(`${hostDir}/skills/change-verdict`),
      false,
      `install consumerGitignoreLines must not include ${hostDir}/skills/change-verdict when shared skill collides`,
    );

    fs.writeFileSync(path.join(project, '.gitignore'), `${installJson.consumerGitignoreLines.join('\n')}\n`, 'utf8');
    const check = spawnSync('git', ['check-ignore', trackedSkill], { cwd: project, encoding: 'utf8' });
    assert.notStrictEqual(check.status, 0, 'git check-ignore must not ignore tracked same-name consumer skill');
  }));
}

test('testConsumerGitignore_nonGitProject_stillIncludesJsonAndPrintsTextSuggestion', () => withTempEnv(({ home, project }) => {
  writeFile(path.join(project, 'package.json'), '{"name":"non-git-consumer"}\n');

  const jsonRes = runLifecycle(['codex-sync', 'install', '--project-root', project, '--yes', '--json'], home);
  assert.strictEqual(jsonRes.status, 0, `install failed: ${jsonRes.stderr}`);
  const parsed = jsonRes.result;
  assert.ok(Array.isArray(parsed.consumerGitignoreLines) && parsed.consumerGitignoreLines.length > 0);

  assert.strictEqual(shouldPrintGitignoreSuggestion(project, parsed.consumerGitignoreLines), true);
  assert.match(formatGitignoreSuggestion(project, parsed.consumerGitignoreLines), /Suggested \.gitignore lines/);
}));

test('testConsumerGitignore_formatGitignoreSuggestion_omitsWhenAbsent', () => {
  assert.strictEqual(shouldPrintGitignoreSuggestion(null, ['.codex/']), false);
  assert.strictEqual(formatGitignoreSuggestion(null, ['.codex/']), '');
  assert.strictEqual(shouldPrintGitignoreSuggestion(REPO_ROOT, []), false);
  assert.strictEqual(formatGitignoreSuggestion(REPO_ROOT, []), '');
});

test('testConsumerGitignore_gitCheckIgnoreTimeout_printsSuggestion', () => withTempEnv(({ root, home, project }) => {
  gitInit(project);
  const fakeBin = path.join(root, 'fake-bin');
  const fakeGit = path.join(fakeBin, 'git');
  const marker = path.join(root, 'check-ignore-reached');
  writeFile(
    fakeGit,
    `#!/bin/sh\nif [ "$1" = "check-ignore" ]; then : > "${marker}"; exec tail -f /dev/null; fi\nexec /usr/bin/git "$@"\n`,
  );
  fs.chmodSync(fakeGit, 0o755);

  const printed = shouldPrintGitignoreSuggestion(project, ['.codex/'], {
    timeoutMs: 300,
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH || ''}` },
  });
  assert.strictEqual(printed, true);
  assert.ok(fs.existsSync(marker), 'fake git check-ignore branch was not reached');
}));

test('testConsumerGitignore_sourceCopyFilter_skipsSiblingScratchDirsOnly', () => {
  assert.strictEqual(
    sourceCopyFilter(path.join(REPO_ROOT, '.dhpk-test-scratch-1323-tmp-abc', 'x', 'codex', 'AGENTS.md')),
    false,
  );
  assert.strictEqual(sourceCopyFilter(path.join(REPO_ROOT, 'skills', 'x', 'SKILL.md')), true);
  assert.strictEqual(sourceCopyFilter(path.join(REPO_ROOT, 'skills', 'a.dhpk-test-scratch-note.md')), true);
  assert.strictEqual(sourceCopyFilter(path.join(REPO_ROOT, 'node_modules', 'pkg', 'index.js')), false);
});

run('install-consumer-gitignore');
