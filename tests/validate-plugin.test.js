'use strict';

// Behavioral guards for the plugin, command, and module validators: declared
// plugin paths must resolve, command aliases must match their live invocation
// policy, and module metadata must satisfy structural boundaries.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-plugin-'));
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
  return tmp;
}

function writePluginJson(tmp, plugin) {
  const dir = path.join(tmp, '.claude-plugin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(plugin, null, 2));
}

function runValidator(tmp) {
  const res = spawnSync('node', [path.join(tmp, 'scripts', 'ci', 'validate-plugin.js')], {
    encoding: 'utf8',
  });
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

function readRepoText(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function stageRealAgents(tmp) {
  const sourcePlugin = JSON.parse(readRepoText(path.join('.claude-plugin', 'plugin.json')));
  const stacksRel = path.join('distribution', 'stacks-plugin', 'plugin.json');
  const stacksPlugin = JSON.parse(readRepoText(stacksRel));
  fs.mkdirSync(path.join(tmp, path.dirname(stacksRel)), { recursive: true });
  fs.writeFileSync(path.join(tmp, stacksRel), JSON.stringify({ ...stacksPlugin, userConfig: {}, commands: [] }));
  for (const declaredPath of [...sourcePlugin.agents, ...stacksPlugin.agents]) {
    const relative = declaredPath.replace(/^\.\//, '');
    const target = path.join(tmp, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(ROOT, relative), target);
  }
  const indexPath = path.join(tmp, 'agents', 'INDEX.md');
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'agents', 'INDEX.md'), indexPath);
  writePluginJson(tmp, { name: 'dhpk', version: '1.0.0', agents: sourcePlugin.agents });
  return indexPath;
}

function rewrite(filePath, mutate) {
  const text = fs.readFileSync(filePath, 'utf8');
  const next = mutate(text);
  assert.notStrictEqual(next, text, 'fixture mutation missed: ' + filePath);
  fs.writeFileSync(filePath, next);
}

test('real repo plugin.json passes validation', () => {
  const res = spawnSync('node', [path.join(ROOT, 'scripts', 'ci', 'validate-plugin.js')], {
    encoding: 'utf8',
  });
  assert.strictEqual(res.status, 0, `expected real repo to pass, got:\n${res.stdout}${res.stderr}`);
});

test('commands/ contains no INDEX.md (it would register as /dhpk:INDEX)', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'commands', 'INDEX.md')), false);
});

test('missing plugin.json fails', () => {
  const tmp = makeTempRepo();
  try {
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /plugin\.json not found/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('invalid JSON fails', () => {
  const tmp = makeTempRepo();
  try {
    fs.mkdirSync(path.join(tmp, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.claude-plugin', 'plugin.json'), '{ not valid json');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /invalid JSON/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a missing agents[] file fails', () => {
  const tmp = makeTempRepo();
  try {
    writePluginJson(tmp, { version: '1.0.0', agents: ['agents/ghost.md'] });
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /agents\[\] — missing file: agents\/ghost\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a missing skills[] directory fails', () => {
  const tmp = makeTempRepo();
  try {
    writePluginJson(tmp, { version: '1.0.0', skills: ['skills/ghost'] });
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /skills\[\] — missing directory: skills\/ghost/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a missing commands[] path fails', () => {
  const tmp = makeTempRepo();
  try {
    writePluginJson(tmp, { version: '1.0.0', commands: ['commands/ghost.md'] });
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /commands\[\] — missing path: commands\/ghost\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('non-semver version warns but does not fail (non-strict)', () => {
  const tmp = makeTempRepo();
  try {
    writePluginJson(tmp, { version: 'not-a-version' });
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0);
    assert.match(out, /is not semver/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unregistered on-disk agent file fails (reverse check)', () => {
  const tmp = makeTempRepo();
  try {
    writePluginJson(tmp, { version: '1.0.0', agents: [] });
    fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'agents', 'stray.md'), '# stray agent\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /unregistered agent file on disk: agents\/stray\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a fully self-consistent minimal plugin passes', () => {
  const tmp = makeTempRepo();
  try {
    fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'agents', 'a.md'), '# a\n');
    fs.mkdirSync(path.join(tmp, 'skills', 's'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'skills', 's', 'SKILL.md'), '# s\n');
    fs.mkdirSync(path.join(tmp, 'commands'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'commands', 'c.md'), '# c\n');
    writePluginJson(tmp, {
      version: '1.0.0',
      agents: ['agents/a.md'],
      skills: ['skills/s'],
      commands: ['commands/c.md'],
    });
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agents/INDEX.md machine-readable roster counts must match manifest agent paths', () => {
  const tmp = makeTempRepo();
  try {
    const sourcePlugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
    for (const declaredPath of sourcePlugin.agents) {
      const relative = declaredPath.replace(/^\.\//, '');
      const source = path.join(ROOT, relative);
      const target = path.join(tmp, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
    fs.copyFileSync(path.join(ROOT, 'agents', 'INDEX.md'), path.join(tmp, 'agents', 'INDEX.md'));
    const indexPath = path.join(tmp, 'agents', 'INDEX.md');
    const indexText = fs.readFileSync(indexPath, 'utf8');
    const metadata = indexText.match(/^<!-- dhpk-agent-roster-counts: (\{[^\r\n]*\}) -->$/m);
    assert.ok(metadata, 'agents/INDEX.md must declare the machine-readable roster contract');
    const counts = JSON.parse(metadata[1]);
    counts.total += 1;
    fs.writeFileSync(indexPath, indexText.replace(metadata[0], `<!-- dhpk-agent-roster-counts: ${JSON.stringify(counts)} -->`));
    writePluginJson(tmp, { name: 'dhpk', version: '1.0.0', agents: sourcePlugin.agents });

    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, `stale agents/INDEX.md roster counts should fail validation:\n${out}`);
    assert.match(out, /agents\/INDEX\.md/i);
    assert.match(out, /count|drift|roster|mismatch/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agents/INDEX.md prose wording may change without changing roster validation', () => {
  const tmp = makeTempRepo();
  try {
    const sourcePlugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
    // Module agents are registered by the dhpk-stacks manifest, not the core one.
    const stacksPath = path.join('distribution', 'stacks-plugin', 'plugin.json');
    const stacksPlugin = JSON.parse(fs.readFileSync(path.join(ROOT, stacksPath), 'utf8'));
    fs.mkdirSync(path.join(tmp, path.dirname(stacksPath)), { recursive: true });
    fs.writeFileSync(path.join(tmp, stacksPath), JSON.stringify({ ...stacksPlugin, userConfig: {}, commands: [] }));
    for (const declaredPath of [...sourcePlugin.agents, ...stacksPlugin.agents]) {
      const relative = declaredPath.replace(/^\.\//, '');
      const source = path.join(ROOT, relative);
      const target = path.join(tmp, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
    const indexPath = path.join(tmp, 'agents', 'INDEX.md');
    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    const sourceIndex = fs.readFileSync(path.join(ROOT, 'agents', 'INDEX.md'), 'utf8');
    fs.writeFileSync(indexPath, sourceIndex.replace(/^> .*$/m, '> Roster details are maintained with the plugin manifest.'));
    writePluginJson(tmp, { name: 'dhpk', version: '1.0.0', agents: sourcePlugin.agents });

    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, `prose wording should not control roster validation:\n${out}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('real agents/INDEX.md rows match on-disk agents and frontmatter models', () => {
  const tmp = makeTempRepo();
  try {
    stageRealAgents(tmp);
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an agents/INDEX.md row whose link target is missing fails', () => {
  const tmp = makeTempRepo();
  try {
    const indexPath = stageRealAgents(tmp);
    rewrite(indexPath, (text) => text.replace(
      '| [architect](architect.md) |',
      '| [architect](missing-architect.md) |'
    ));
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /agents\/INDEX\.md — row \[architect\] links to missing-architect\.md, which does not exist/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('deleting one agents/INDEX.md row fails and names that agent', () => {
  const tmp = makeTempRepo();
  try {
    const indexPath = stageRealAgents(tmp);
    rewrite(indexPath, (text) => {
      const lines = text.split('\n');
      const row = lines.find((line) => line.startsWith('| [architect]('));
      assert.ok(row, 'architect table row should exist');
      return lines.filter((line) => line !== row).join('\n');
    });
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /agents\/architect\.md has no row in agents\/INDEX\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a Model cell with a different tier than frontmatter fails', () => {
  const tmp = makeTempRepo();
  try {
    const indexPath = stageRealAgents(tmp);
    rewrite(indexPath, (text) => text.replace(
      '| [architect](architect.md) | fable |',
      '| [architect](architect.md) | haiku |'
    ));
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /row \[architect\] declares model haiku but agents\/architect\.md declares fable/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a Model cell may add words after the frontmatter model token', () => {
  const tmp = makeTempRepo();
  try {
    const indexPath = stageRealAgents(tmp);
    rewrite(indexPath, (text) => text.replace(
      '| [tdd-guide](tdd-guide.md) | sonnet |',
      '| [tdd-guide](tdd-guide.md) | sonnet + codex CLI |'
    ));
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('changing only the prose column of an agents/INDEX.md row still passes', () => {
  const tmp = makeTempRepo();
  try {
    const indexPath = stageRealAgents(tmp);
    rewrite(indexPath, (text) => text.replace(
      '| [architect](architect.md) | fable | Cross-module design, DDD layering, tech-debt analysis',
      '| [architect](architect.md) | fable | opus should not be read as the model'
    ));
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the module table checks polyfill-reviewer existence and presence but not model', () => {
  const tmp = makeTempRepo();
  const agentRel = path.join('modules', 'library-author', 'agents', 'polyfill-reviewer.md');
  const tableLink = '| [polyfill-reviewer](../modules/library-author/agents/polyfill-reviewer.md) |';
  const missingLink = '| [polyfill-reviewer](../modules/library-author/agents/missing-polyfill.md) |';
  try {
    const indexPath = stageRealAgents(tmp);
    const original = fs.readFileSync(indexPath, 'utf8');
    rewrite(indexPath, (text) => text.replace(tableLink, missingLink));
    const missing = runValidator(tmp);
    assert.strictEqual(missing.status, 1, missing.out);
    assert.match(missing.out, /row \[polyfill-reviewer\] links to \.\.\/modules\/library-author\/agents\/missing-polyfill\.md, which does not exist/);

    fs.writeFileSync(indexPath, original);
    rewrite(indexPath, (text) => {
      const lines = text.split('\n');
      const row = lines.find((line) => line.startsWith('| [polyfill-reviewer]('));
      assert.ok(row, 'polyfill-reviewer table row should exist');
      return lines.filter((line) => line !== row).join('\n');
    });
    const absent = runValidator(tmp);
    assert.strictEqual(absent.status, 1, absent.out);
    assert.match(absent.out, /modules\/library-author\/agents\/polyfill-reviewer\.md has no row in agents\/INDEX\.md/);
    assert.doesNotMatch(absent.out, /declares model/);

    fs.writeFileSync(indexPath, original);
    rewrite(path.join(tmp, agentRel), (text) => {
      const marker = 'model: sonnet';
      assert.strictEqual(text.indexOf(marker, text.indexOf(marker) + marker.length), -1);
      return text.replace(marker, 'model: opus');
    });
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function rosterComment(total, rootCount, moduleCount) {
  return '<!-- dhpk-agent-roster-counts: {"schema":"dhpk.agent-roster-counts.v1","total":'
    + total + ',"root":' + rootCount + ',"module":' + moduleCount + '} -->\n';
}

function writeSyntheticIndex(tmp, indexBody, agentBody) {
  fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
  const agentName = 'a.md';
  fs.writeFileSync(path.join(tmp, 'agents', agentName), agentBody);
  fs.writeFileSync(path.join(tmp, 'agents', 'INDEX.md'), rosterComment(1, 1, 0) + indexBody);
  writePluginJson(tmp, { name: 'dhpk', version: '1.0.0', agents: ['agents/' + agentName] });
}

test('an index with no parsable rows fails when agent files exist', () => {
  const tmp = makeTempRepo();
  try {
    writeSyntheticIndex(tmp, '# Index\n\nNo table here.\n', '---\nname: a\nmodel: sonnet\n---\n# a\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /no agent rows found in agents\/INDEX\.md/);
    assert.match(out, /agents\/a\.md has no row in agents\/INDEX\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a row whose link target is not a markdown path fails', () => {
  const tmp = makeTempRepo();
  try {
    writeSyntheticIndex(
      tmp,
      '| Agent | Model | Role |\n| --- | --- | --- |\n| [a](a.txt) | sonnet | work |\n',
      '---\nname: a\nmodel: sonnet\n---\n# a\n'
    );
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /row \[a\] links to a\.txt, which is not a \.md path/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a row link that leaves the repository is rejected', () => {
  const tmp = makeTempRepo();
  try {
    writeSyntheticIndex(
      tmp,
      '| Agent | Model | Role |\n| --- | --- | --- |\n| [a](../../outside.md) | sonnet | work |\n',
      '---\nname: a\nmodel: sonnet\n---\n# a\n'
    );
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /row \[a\] links to \.\.\/\.\.\/outside\.md, which leaves the repository/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an agent file with no model key still needs a row but is not model-compared', () => {
  const tmp = makeTempRepo();
  try {
    writeSyntheticIndex(
      tmp,
      '| Agent | Model | Role |\n| --- | --- | --- |\n| [a](a.md) | opus | work |\n',
      '---\nname: a\n---\n# a\n'
    );
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('backticks around a Model cell do not change the compared token', () => {
  const tmp = makeTempRepo();
  try {
    writeSyntheticIndex(
      tmp,
      '| Agent | Model | Role |\n| --- | --- | --- |\n| [a](a.md) | `sonnet` + note | work |\n',
      '---\nname: a\nmodel: sonnet\n---\n# a\n'
    );
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a linked agent file that cannot be read is an error', () => {
  const tmp = makeTempRepo();
  const agentPath = path.join(tmp, 'agents', 'a.md');
  try {
    writeSyntheticIndex(
      tmp,
      '| Agent | Model | Role |\n| --- | --- | --- |\n| [a](a.md) | sonnet | work |\n',
      '---\nname: a\nmodel: sonnet\n---\n# a\n'
    );
    fs.chmodSync(agentPath, 0);
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.match(out, /agents\/a\.md, which cannot be read/);
  } finally {
    try { fs.chmodSync(agentPath, 0o644); } catch { /* already gone */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Consolidated from tests/validate-commands.test.js; test registrations remain isolated in this lexical block.
{
  const fs = require('node:fs');
  const path = require('node:path');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');

  test('canonical commands retire the approved aliases and retain supported adapters', () => {
    const readSkill = (name) => fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(readSkill('precommit'), /--fast/);
    assert.match(readSkill('harness-setup'), /--install=<group>/);
    assert.equal(fs.existsSync(path.join(ROOT, 'commands')), false, 'the plugin ships skills only');

    for (const name of [
      'check-skill.md', 'create-dev.md', 'do.md', 'codex-review.md',
      'codex-review-fast.md', 'codex-review-branch.md', 'codex-review-doc.md',
      'codex-security.md', 'codex-test-review.md', 'review-spec.md',
    ]) assert.ok(!fs.existsSync(path.join(ROOT, 'commands', name)), `${name} must be retired without an alias`);

    for (const name of [
      'precommit-fast.md', 'install-hooks.md', 'install-rules.md',
      'install-scripts.md', 'check-coverage.md', 'codex-test-gen.md',
    ]) {
      assert.ok(!fs.existsSync(path.join(ROOT, 'commands', name)), `${name} must be retired`);
    }
    assert.ok(!fs.existsSync(path.join(ROOT, 'commands', 'zh-tw.md')), 'zh-tw must be retired');
  });

  test('flow-guide routing, flow-drive implementation, and setup installation have deterministic executable contracts', () => {
    const guide = fs.readFileSync(path.join(ROOT, 'skills', 'flow-guide', 'SKILL.md'), 'utf8');
    const drive = fs.readFileSync(path.join(ROOT, 'skills', 'flow-drive', 'SKILL.md'), 'utf8');
    const setupProcedure = fs.readFileSync(path.join(ROOT, 'skills', 'harness-setup', 'references', 'claude-setup.md'), 'utf8');
    assert.match(guide, /route --go/);
    assert.match(guide, /advisory|does not execute|without `--go`/i);
    assert.match(drive, /confirmed specification|confirmed work/i);
    assert.doesNotMatch(drive, /--route-only|flow-drive:author/);
    assert.match(setupProcedure, /scripts\/setup\/install-assets\.sh/);
    assert.match(setupProcedure, /--source.*--target.*--dry-run.*--force/is);
  });


    const RETIRED_COMMANDS = ['do', 'zh-tw'];
    const FORWARDING_COMMANDS = [
      'precommit-fast', 'install-hooks', 'install-rules', 'install-scripts',
      'check-coverage', 'codex-test-gen',
    ];

    function assertCurrentCommandSurface(commandsDir, inventory) {
      const currentNames = new Set((fs.existsSync(commandsDir) ? fs.readdirSync(commandsDir) : [])
        .filter((name) => name.endsWith('.md') && name !== 'INDEX.md')
        .map((name) => name.slice(0, -3)));
      const historicalNames = new Set(inventory.commands.map((entry) => entry.name));

      assert.ok(historicalNames.has('do'), 'historical inventory should identify the retired do alias');
      for (const name of FORWARDING_COMMANDS) {
        assert.ok(historicalNames.has(name), `historical inventory should retain ${name}`);
      }
      for (const name of RETIRED_COMMANDS) {
        assert.ok(!currentNames.has(name), `commands/${name}.md must remain retired`);
      }
      for (const name of FORWARDING_COMMANDS) {
        assert.ok(!currentNames.has(name), `commands/${name}.md must remain retired`);
      }
    }

    test('invocation inventory preserves history while current aliases remain retired', () => {
      const inventory = JSON.parse(fs.readFileSync(
        path.join(ROOT, 'tests', 'fixtures', 'invocation-inventory-baseline.json'), 'utf8'
      ));
      const commandsDir = process.env.DHPK_789_COMMANDS_DIR || path.join(ROOT, 'commands');
      assertCurrentCommandSurface(commandsDir, inventory);

      const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dhpk-retired-commands-'));
      try {
        const mutatedCommands = path.join(tmp, 'commands');
        fs.mkdirSync(mutatedCommands, { recursive: true });
        if (fs.existsSync(commandsDir)) fs.cpSync(commandsDir, mutatedCommands, { recursive: true });
        fs.writeFileSync(path.join(mutatedCommands, 'do.md'), '---\ndescription: retired alias mutation\n---\nbody\n');
      assert.throws(
        () => assertCurrentCommandSurface(mutatedCommands, inventory),
        /commands\/do\.md must remain retired/
      );
      fs.rmSync(path.join(mutatedCommands, 'do.md'));

      fs.writeFileSync(path.join(mutatedCommands, 'install-hooks.md'), '---\ndescription: retired installation alias\n---\nbody\n');
      assert.throws(
        () => assertCurrentCommandSurface(mutatedCommands, inventory),
        /install-hooks\.md must remain retired/
      );
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });


}


// Consolidated from tests/validate-modules.test.js; test registrations remain isolated in this lexical block.
{
  // Behavioral guard for scripts/ci/validate-modules.js: module.yaml structural
  // checks (name matches directory, requires[] resolves) and the softer
  // warnings (version/description/triggers, provides.skills resolution).

  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');

  function makeTempRepo() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-modules-'));
    fs.cpSync(path.join(ROOT, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
    return tmp;
  }

  function writeModule(tmp, id, yaml) {
    const dir = path.join(tmp, 'modules', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'module.yaml'), yaml);
  }

  function runValidator(tmp, extraArgs = []) {
    const res = spawnSync(
      'node',
      [path.join(tmp, 'scripts', 'ci', 'validate-modules.js'), ...extraArgs],
      { encoding: 'utf8' }
    );
    return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
  }

  test('real repo modules/ pass validation', () => {
    const res = spawnSync('node', [path.join(ROOT, 'scripts', 'ci', 'validate-modules.js')], {
      encoding: 'utf8',
    });
    assert.strictEqual(res.status, 0, `expected real repo to pass, got:\n${res.stdout}${res.stderr}`);
  });

  test('no modules/ directory — exits 0 (skip)', () => {
    const tmp = makeTempRepo();
    try {
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 0);
      assert.match(out, /skipping/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('module directory missing module.yaml fails', () => {
    const tmp = makeTempRepo();
    try {
      fs.mkdirSync(path.join(tmp, 'modules', 'ghost'), { recursive: true });
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 1);
      assert.match(out, /missing module\.yaml/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('name mismatched with directory fails', () => {
    const tmp = makeTempRepo();
    try {
      writeModule(tmp, 'foo', 'name: bar\nversion: 1.0.0\ndescription: x\ntriggers:\n  - x\n');
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 1);
      assert.match(out, /name 'bar' != directory 'foo'/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('requires[] pointing at a non-existent module fails', () => {
    const tmp = makeTempRepo();
    try {
      writeModule(
        tmp,
        'foo',
        "name: foo\nversion: 1.0.0\ndescription: x\ntriggers:\n  - x\nrequires: [nonexistent-module]\n"
      );
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 1);
      assert.match(out, /requires non-existent module 'nonexistent-module'/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('requires[] pointing at an existing module passes', () => {
    const tmp = makeTempRepo();
    try {
      writeModule(tmp, 'base', 'name: base\nversion: 1.0.0\ndescription: x\ntriggers:\n  - x\n');
      writeModule(
        tmp,
        'foo',
        'name: foo\nversion: 1.0.0\ndescription: x\ntriggers:\n  - x\nrequires: [base]\n'
      );
      const { status } = runValidator(tmp);
      assert.strictEqual(status, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('missing version/description warn but do not fail (non-strict)', () => {
    const tmp = makeTempRepo();
    try {
      writeModule(tmp, 'foo', 'name: foo\ntriggers:\n  - x\n');
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 0);
      assert.match(out, /missing 'version'/);
      assert.match(out, /missing 'description'/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('missing version/description fail under --strict', () => {
    const tmp = makeTempRepo();
    try {
      writeModule(tmp, 'foo', 'name: foo\ntriggers:\n  - x\n');
      const { status } = runValidator(tmp, ['--strict']);
      assert.strictEqual(status, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('provides.skills entry with no resolvable SKILL.md warns', () => {
    const tmp = makeTempRepo();
    try {
      writeModule(
        tmp,
        'foo',
        'name: foo\nversion: 1.0.0\ndescription: x\ntriggers:\n  - x\nprovides:\n  skills: [nonexistent-skill]\n'
      );
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 0);
      assert.match(out, /provides skill 'nonexistent-skill' but no SKILL\.md found/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('module with no triggers and no provided skills warns (no-op module)', () => {
    const tmp = makeTempRepo();
    try {
      writeModule(tmp, 'foo', 'name: foo\nversion: 1.0.0\ndescription: x\n');
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, 0);
      assert.match(out, /no 'triggers' and no provided skills/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

run('validate-plugin');
