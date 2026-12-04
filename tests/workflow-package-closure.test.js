'use strict';

// Path-safety contract for the physical Skill tree every publisher shares.
// Per-Skill descriptors, runtime overlays, and peer closures are retired;
// what remains must still fail closed on escapes, symlinks, and caches.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  projectPhysicalSkillTree,
  flowDriveOracleMessage,
} = require('./_lib/flow-drive-published-files');
const {
  isIgnoredTreeName,
  physicalSkillTree,
  resolveSafeSkillPath,
} = require('../scripts/lib/workflow-package-closure');

const ROOT = path.join(__dirname, '..');

function tempRoot(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeSkill(root, relative, name) {
  const skillRoot = path.join(root, relative);
  fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), `---\nname: ${name}\n---\n`);
  return skillRoot;
}

test('Flow Guide publishes its retained policy bundle from its own tree', () => {
  const files = physicalSkillTree(ROOT, { id: 'flow-guide' }).map((file) => file.relative);
  assert.ok(files.includes('SKILL.md'));
  assert.ok(files.includes('references/execution-bundle/rules/execution-policy.md'));
  assert.ok(files.includes('references/execution-bundle/scripts/lib/flow-handoff-contract.js'));
  assert.ok(!files.includes('skill-package.json'), 'retired descriptors have no special meaning');
});

test('Flow Drive publishes only its portable native task contract', () => {
  const files = physicalSkillTree(ROOT, { id: 'flow-drive' }).map((file) => file.relative).sort();
  assert.deepStrictEqual(files, projectPhysicalSkillTree(), flowDriveOracleMessage('physicalSkillTree'));
});

test('an inventory path outside the source root fails closed', () => {
  const root = tempRoot('dhpk-tree-root-');
  const outside = tempRoot('dhpk-tree-outside-');
  try {
    writeSkill(outside, '.', 'escape');
    const entry = { id: 'escape', path: path.relative(root, outside).split(path.sep).join('/') };
    assert.throws(() => physicalSkillTree(root, entry, { availableEntries: [entry] }), /unsafe|escapes|source root/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a symlinked Skill ancestor or leaf fails closed', () => {
  const root = tempRoot('dhpk-tree-link-');
  const outside = tempRoot('dhpk-tree-link-outside-');
  try {
    writeSkill(outside, 'real', 'linked');
    fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'real'), path.join(root, 'skills', 'linked'));
    assert.throws(() => physicalSkillTree(root, { id: 'linked', path: 'skills/linked' }), /symlink/i);

    const skill = writeSkill(root, 'skills/leaf', 'leaf');
    fs.writeFileSync(path.join(outside, 'data.txt'), 'external');
    fs.symlinkSync(path.join(outside, 'data.txt'), path.join(skill, 'data.txt'));
    assert.throws(() => physicalSkillTree(root, { id: 'leaf', path: 'skills/leaf' }), /symlink/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a stable ID resolves through its renamed canonical path from the inventory', () => {
  const root = tempRoot('dhpk-tree-renamed-');
  try {
    writeSkill(root, 'skills/tdd-workflow', 'tdd-workflow');
    const entry = { id: 'tdd', name: 'tdd-workflow', path: 'skills/tdd-workflow' };
    fs.mkdirSync(path.join(root, 'manifests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), JSON.stringify({ skills: [entry] }));
    assert.strictEqual(resolveSafeSkillPath(root, 'tdd').relative, 'skills/tdd-workflow');
    assert.deepStrictEqual(physicalSkillTree(root, { id: 'tdd' }).map((file) => file.relative), ['SKILL.md']);
    assert.deepStrictEqual(
      physicalSkillTree(root, { id: 'tdd' }, { availableEntries: [entry] }).map((file) => file.relative),
      ['SKILL.md'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('nested bytecode is ignored and a skill-package.json name has no special meaning', () => {
  const root = tempRoot('dhpk-tree-ignored-');
  try {
    const skill = writeSkill(root, 'skills/demo', 'demo');
    for (const relative of [
      'scripts/runtime/__pycache__/runner.js',
      'scripts/runtime/generated/runner.pyc',
      'skill-package.json',
      'references/examples/skill-package.json',
      'scripts/runtime/generated/runner.py',
    ]) {
      fs.mkdirSync(path.dirname(path.join(skill, relative)), { recursive: true });
      fs.writeFileSync(path.join(skill, relative), 'bytes\n');
    }
    assert.deepStrictEqual(physicalSkillTree(root, { id: 'demo', path: 'skills/demo' }).map((file) => file.relative), [
      'SKILL.md',
      'references/examples/skill-package.json',
      'scripts/runtime/generated/runner.py',
      'skill-package.json',
    ]);
    assert.strictEqual(isIgnoredTreeName('__pycache__', true), true);
    assert.strictEqual(isIgnoredTreeName('runner.pyc', false), true);
    assert.strictEqual(isIgnoredTreeName('runner.py', false), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

{
  // F24 source block: workflow-package-runtime.test.js
  const path = require('node:path');
  const fs = require('node:fs');
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');
  const SURFACES = [
    'dist/plugin',
    'dist/claude-marketplace/package',
  ];

  function isolatedEnvironment() {
    const env = { ...process.env };
    delete env.DHPK_SOURCE_ROOT;
    delete env.PLUGIN_ROOT;
    delete env.CLAUDECODE;
    return env;
  }

  function runIsolated(script, args, env = isolatedEnvironment()) {
    return spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
      cwd: __dirname,
      env,
      encoding: 'utf8',
    });
  }

  for (const surface of SURFACES) {
    test(surface + ' carries a self-contained flow workflow runtime', () => {
      const usage = runIsolated(path.join(surface, 'skills/flow-guide/scripts/usage-card.js'), ['--json', 'flow-drive']);
      assert.strictEqual(usage.status, 0, usage.stdout + '\n' + usage.stderr);
      assert.strictEqual(JSON.parse(usage.stdout).id, 'flow-drive');

      const help = runIsolated(path.join(surface, 'skills/flow-guide/scripts/action-runner.js'), ['help', '--json', 'flow-drive']);
      assert.strictEqual(help.status, 0, help.stdout + '\n' + help.stderr);
      assert.strictEqual(JSON.parse(help.stdout).id, 'flow-drive');

      const route = runIsolated(path.join(surface, 'skills/flow-guide/scripts/action-runner.js'), ['route', '--go', 'review current change']);
      assert.strictEqual(route.status, 2, route.stdout + '\n' + route.stderr);
      const routeResult = JSON.parse(route.stdout);
      assert.strictEqual(routeResult.schema, 'dhpk.route-result.v3');
      assert.strictEqual(routeResult.availability, 'not-configured');
      assert.strictEqual(routeResult.disposition, 'blocked');

      for (const action of ['rules', 'close']) {
        const manual = runIsolated(path.join(surface, 'skills/flow-guide/scripts/action-runner.js'), [action]);
        assert.strictEqual(manual.status, 0, manual.stdout + '\n' + manual.stderr);
        const report = JSON.parse(manual.stdout);
        assert.strictEqual(report.action, action);
        assert.strictEqual(report.status, 'manual-evidence-required');
      }

    });

    test(surface + ' preserves declared next mode semantics in its packaged runtime', () => {
      const script = `
        const fs = require('node:fs');
        const path = require('node:path');
        const root = process.argv[1];
        const helper = require(path.join(root, 'skills/flow-guide/scripts/skill-next-actions.js'));
        const metadata = helper.collectSkillMetadata();
        const results = ['update', 'codemap', 'refactor'].map(mode => helper.buildDeclaredNextActions(
          [], 'mid_development', {}, metadata,
          { last_skill: { name: 'doc-maintain', mode, state: 'PASS' } }, 'codex-cli'
        ).find(action => action.id === 'declared-next'));
        process.stdout.write(JSON.stringify(results));
      `;
      const result = spawnSync(process.execPath, ['-e', script, path.join(ROOT, surface)], {
        cwd: __dirname, env: isolatedEnvironment(), encoding: 'utf8',
      });
      assert.strictEqual(result.status, 0, result.stdout + '\n' + result.stderr);
      const [update, ...terminal] = JSON.parse(result.stdout);
      assert.strictEqual(update.skill, 'git-smart-commit');
      assert.strictEqual(update.command, '$git-smart-commit');
      assert.strictEqual(update.handoff.schema, 'dhpk.flow.handoff.v1');
      assert.strictEqual(update.handoff.disposition, 'explicit-required');
      assert.strictEqual(update.handoff.execution, 'not-started');
      for (const action of terminal) {
        assert.strictEqual(action.skill, null);
        assert.strictEqual(action.handoff.execution, 'not-started');
      }
    });
  }

  test('action-runner wires next to the package-local analyzer', () => {
    const env = isolatedEnvironment();
    const actionRunner = runIsolated(
      'dist/plugin/skills/flow-guide/scripts/action-runner.js',
      ['next'],
      env,
    );
    const analyzer = runIsolated(
      'dist/plugin/skills/flow-guide/scripts/analyze.js',
      [],
      env,
    );
    assert.strictEqual(actionRunner.status, analyzer.status, actionRunner.stdout + '\n' + actionRunner.stderr);
    assert.strictEqual(actionRunner.stdout, analyzer.stdout);
    assert.strictEqual(actionRunner.stderr, analyzer.stderr);

    const report = JSON.parse(actionRunner.stdout);
    assert.strictEqual(report.version, 2);
    assert.ok(typeof report.phase === 'string' && report.phase.trim().length > 0);
    assert.ok(Number.isInteger(report.finding_count && report.finding_count.P0)
      && report.finding_count.P0 >= 0);
    assert.ok(Number.isInteger(report.finding_count && report.finding_count.P1)
      && report.finding_count.P1 >= 0);
  });

  test('action-runner rejects multiple or cross-action options', () => {
    const invalid = runIsolated('dist/plugin/skills/flow-guide/scripts/action-runner.js', ['route', 'rules']);
    assert.strictEqual(invalid.status, 2, invalid.stdout + '\n' + invalid.stderr);
    assert.match(invalid.stderr, /exactly one action/i);
    const crossAction = runIsolated('dist/plugin/skills/flow-guide/scripts/action-runner.js', ['help', '--go']);
    assert.strictEqual(crossAction.status, 2);
    assert.match(crossAction.stderr, /only valid for the route action/i);
  });

  test('route query words that match action names stay in the query', () => {
    const { parseAction } = require('../skills/flow-guide/scripts/action-runner');
    const helpQuery = parseAction(['route', 'help', 'me', 'fix', 'login']);
    assert.strictEqual(helpQuery.status, 'ready');
    assert.strictEqual(helpQuery.action, 'route');
    assert.deepStrictEqual([...helpQuery.args], ['help', 'me', 'fix', 'login']);
    const nextQuery = parseAction(['route', 'implement', 'next', 'page', 'pagination']);
    assert.strictEqual(nextQuery.status, 'ready');
    assert.strictEqual(nextQuery.action, 'route');
    assert.strictEqual(parseAction(['route', 'fix', 'login']).status, 'ready');
    const bareSecond = parseAction(['route', 'rules']);
    assert.strictEqual(bareSecond.status, 'blocked');
    assert.match(bareSecond.diagnostics.join(' '), /exactly one action/i);
    const unknown = parseAction(['frobnicate', 'login']);
    assert.strictEqual(unknown.status, 'blocked');
    assert.match(unknown.diagnostics.join(' '), /exactly one action/i);
    const cross = parseAction(['help', '--go']);
    assert.strictEqual(cross.status, 'blocked');
    assert.match(cross.diagnostics.join(' '), /only valid for the route action/i);
    const retired = spawnSync(process.execPath, [
      path.join(ROOT, 'skills/flow-guide/scripts/action-runner.js'), 'route', '--plan', 'bounded',
    ], { encoding: 'utf8' });
    assert.strictEqual(retired.status, 2, retired.stdout + '\n' + retired.stderr);
    assert.match(`${retired.stdout}\n${retired.stderr}`, /retired or unsupported/i);
  });

  test('runtime loader resolves only the physical Skill tree and ignores ambient roots', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-runtime-loader-'));
    try {
      const partialRoot = path.join(tempRoot, 'partial', 'skills', 'flow-guide', 'scripts');
      fs.mkdirSync(path.join(partialRoot, '_lib'), { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'skills/flow-guide/scripts/usage-card.js'), path.join(partialRoot, 'usage-card.js'));
      fs.copyFileSync(path.join(ROOT, 'skills/flow-guide/scripts/_lib/runtime-loader.js'), path.join(partialRoot, '_lib/runtime-loader.js'));
      const blocked = spawnSync(process.execPath, [path.join(partialRoot, 'usage-card.js'), '--json', 'flow-drive'], {
        cwd: tempRoot,
        env: { ...process.env, DHPK_SOURCE_ROOT: ROOT, PLUGIN_ROOT: ROOT },
        encoding: 'utf8',
      });
      assert.notStrictEqual(blocked.status, 0, 'an ambient source root must not satisfy a missing Skill-local resource');
      assert.match(blocked.stderr, /BLOCKED_RESOURCE_MISSING|unavailable/i);

      const skillCopy = path.join(tempRoot, 'relocated', 'flow-guide');
      fs.cpSync(path.join(ROOT, 'skills', 'flow-guide'), skillCopy, { recursive: true });
      const local = spawnSync(process.execPath, [path.join(skillCopy, 'scripts', 'usage-card.js'), '--json', 'flow-drive'], {
        cwd: tempRoot,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !['DHPK_SOURCE_ROOT', 'PLUGIN_ROOT'].includes(key))),
        encoding: 'utf8',
      });
      assert.strictEqual(local.status, 0, local.stdout + '\n' + local.stderr);
      assert.strictEqual(JSON.parse(local.stdout).id, 'flow-drive');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
}

test('installed flow-guide help and next use the skill directory and the consumer repository', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills/flow-guide/SKILL.md'), 'utf8');
  assert.match(skill, /node \$\{CLAUDE_SKILL_DIR\}\/scripts\/action-runner\.js help/);
  assert.match(skill, /node \$\{CLAUDE_SKILL_DIR\}\/scripts\/action-runner\.js next/);
  assert.match(skill, /node \$\{CLAUDE_SKILL_DIR\}\/scripts\/usage-card\.js/);
  assert.match(skill, /bash \$\{CLAUDE_SKILL_DIR\}\/scripts\/pre-route\.sh/);
  assert.doesNotMatch(skill, /node skills\/flow-guide\/scripts\/action-runner\.js/);
  const allowed = skill.split('\n').find((line) => line.startsWith('allowed-tools:'));
  for (const helper of [
    'Bash(node ${CLAUDE_SKILL_DIR}/scripts/action-runner.js:*)',
    'Bash(node ${CLAUDE_SKILL_DIR}/scripts/usage-card.js:*)',
    'Bash(bash ${CLAUDE_SKILL_DIR}/scripts/pre-route.sh:*)',
  ]) assert.ok(allowed.includes(helper), helper);
  assert.doesNotMatch(allowed, /(?:^|,\s*)Bash(?!\()/);
  assert.doesNotMatch(allowed, /Bash\(node:\*\)/);
  assert.doesNotMatch(allowed, /Bash\(bash:\*\)/);
  assert.doesNotMatch(allowed, /Bash\(python/);
  const name = `consumer-evidence-${process.pid}`;
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-flow-guide-consumer-')));
  const consumer = path.join(parent, name);
  fs.mkdirSync(consumer);
  const git = (args) => execFileSync('git', args, { cwd: consumer, encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'consumer-branch']);
  git(['config', 'user.email', 'consumer@example.invalid']);
  git(['config', 'user.name', 'Consumer']);
  fs.writeFileSync(path.join(consumer, 'README.md'), 'consumer\n');
  git(['add', 'README.md']);
  git(['commit', '-qm', 'consumer base']);
  const head = git(['rev-parse', '--short', 'HEAD']);
  const script = path.join(ROOT, 'skills/flow-guide/scripts/action-runner.js');
  try {
    const help = spawnSync(process.execPath, [script, 'help'], { cwd: consumer, encoding: 'utf8' });
    assert.strictEqual(help.status, 0, help.stderr);
    const next = spawnSync(process.execPath, [script, 'next'], { cwd: consumer, encoding: 'utf8' });
    assert.strictEqual(next.status, 0, next.stderr);
    const report = JSON.parse(next.stdout);
    assert.strictEqual(report.repo, name);
    assert.strictEqual(report.branch, 'consumer-branch');
    assert.strictEqual(report.head, head);
    assert.notStrictEqual(report.head, execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim());
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('code-trace pre-approves only the read-only commands its procedure names', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills/code-trace/SKILL.md'), 'utf8');
  const allowed = skill.split('\n').find((line) => line.startsWith('allowed-tools:'));
  assert.equal(allowed, "allowed-tools: 'Read, Grep, Glob, Bash(git log:*), Bash(git show:*), Bash(git diff:*), Bash(git blame:*), Bash(cx:*), Agent'");
  assert.match(skill, /`cx overview`/);
  assert.match(skill, /`git blame`/);
  assert.doesNotMatch(allowed, /Bash\(bash:\*\)/);
  assert.doesNotMatch(allowed, /Bash\(ls:\*\)/);
  assert.doesNotMatch(allowed, /Bash\(find:\*\)/);
  assert.doesNotMatch(allowed, /Bash\(npx gitnexus:\*\)/);
  assert.doesNotMatch(allowed, /\bTask\b/);
});

test('change-verdict authorizes the installed helper paths without unrestricted Bash', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills/change-verdict/SKILL.md'), 'utf8');
  const allowed = skill.split('\n').find((line) => line.startsWith('allowed-tools:'));
  for (const helper of [
    'Bash(node ${CLAUDE_SKILL_DIR}/scripts/risk-analyze.js:*)',
    'Bash(bash ${CLAUDE_SKILL_DIR}/scripts/check-unrelated-changes.sh:*)',
  ]) assert.ok(allowed.includes(helper), helper);
  assert.doesNotMatch(allowed, /review-cli\.sh/);
  assert.doesNotMatch(allowed, /codex review/);
  assert.match(skill, /node \$\{CLAUDE_SKILL_DIR\}\/scripts\/risk-analyze\.js/);
  assert.match(skill, /bash \$\{CLAUDE_SKILL_DIR\}\/scripts\/check-unrelated-changes\.sh/);
  assert.match(skill, /bash \$\{CLAUDE_SKILL_DIR\}\/scripts\/review-cli\.sh/);
  assert.match(allowed, /\bAgent\b/);
  assert.doesNotMatch(allowed, /\bTask\b/);
  assert.doesNotMatch(allowed, /skills\/change-verdict\/scripts/);
  assert.doesNotMatch(allowed, /(?:^|,\s*)Bash(?!\()/);
  assert.doesNotMatch(allowed, /Bash\(node:\*\)/);
  assert.doesNotMatch(allowed, /Bash\(bash:\*\)/);
  const backend = fs.readFileSync(path.join(ROOT, 'skills/change-verdict/references/shared/cli-backend.md'), 'utf8');
  assert.match(backend, /\$SKILL_DIR\/scripts\/review-cli\.sh/);
  assert.doesNotMatch(backend, /skills\/change-verdict\/scripts\/review-cli\.sh/);
});

test('shipped next-edge data fills missing frontmatter keys and never overrides frontmatter', () => {
  const tmp = tempRoot('dhpk-next-data-');
  try {
    const copy = path.join(tmp, 'plugin');
    fs.cpSync(path.join(ROOT, 'dist/plugin'), copy, { recursive: true });
    const skillFile = path.join(copy, 'skills/doc-maintain/SKILL.md');
    const text = fs.readFileSync(skillFile, 'utf8');
    fs.writeFileSync(skillFile, text.replace("    'update:PASS': git-smart-commit", "    'update:PASS': none"));
    const script = `
      const helper = require(process.argv[1] + '/skills/flow-guide/scripts/skill-next-actions.js');
      const meta = helper.collectSkillMetadata();
      process.stdout.write(JSON.stringify(meta['doc-maintain'].values));
    `;
    const out = spawnSync(process.execPath, ['-e', script, copy], { encoding: 'utf8', env: { ...process.env } });
    assert.strictEqual(out.status, 0, out.stderr);
    const values = JSON.parse(out.stdout);
    assert.strictEqual(values['dhpk-next']['update:PASS'], 'none', 'frontmatter stays authoritative');
    assert.deepStrictEqual(values['dhpk-modes'], ['update', 'codemap', 'refactor'], 'missing keys come from the shipped file');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('standalone commit and trace skills package without injected policy dependencies', () => {
  const { compileMarketplaceSkillContent } = require('../scripts/lib/marketplace-skill-content');
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests/distribution-inventory.json'), 'utf8'));
  const declared = inventory.standalone_dependencies['git-smart-commit'];
  assert.strictEqual(declared, undefined);
  assert.deepStrictEqual(Object.keys(inventory.standalone_dependencies), ['flow-guide']);
  const compiled = compileMarketplaceSkillContent({
    root: ROOT,
    inventory,
    publicationView: {
      publicEntries: [{ id: 'git-smart-commit' }, { id: 'code-trace' }],
      bundledChildren: {},
      hostOnly: [],
      selectionDigest: 'a'.repeat(64),
      errors: [],
    },
  });
  assert.strictEqual(compiled.ok, true, compiled.errors && compiled.errors.join('\n'));
  const policy = compiled.files.find((file) => file.path === 'skills/git-smart-commit/references/_dependencies/rules/execution-policy.md');
  assert.strictEqual(policy, undefined);
  assert.ok(!compiled.files.some((file) => file.path.includes('/_dependencies/')));
  const packaged = compiled.files.find((file) => file.path === 'skills/git-smart-commit/SKILL.md').bytes.toString('utf8');
  assert.doesNotMatch(packaged, /_dependencies|--require-policy/);
  assert.doesNotMatch(packaged, /read `rules\/execution-policy\.md`/);
});

run('workflow-package-closure');
