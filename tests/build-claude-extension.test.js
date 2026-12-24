'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, run } = require('./_lib/tinytest');
const { buildClaudeExtension, grokManifest, missingAgentDocuments, staleReferences } = require('../scripts/build/claude-extension');
const { planStacksTree } = require('../scripts/ci/gen-claude-marketplace-package');

const root = path.join(__dirname, '..');
const version = '1.0.0';
const extension = 'com.anthropic.claude-code';
const pluginRoot = '${CLAUDE_PLUGIN_ROOT}';

test('Claude extension relocates the runtime and registers its agents and hooks', () => {
  const files = buildClaudeExtension({ root, version });
  const agents = [...files.keys()].filter((file) => file.startsWith(`${extension}/agents/`));
  const reference = fs.readdirSync(path.join(root, 'dist/claude-marketplace/package/agents'));
  assert.deepEqual(agents.map((file) => path.basename(file)), reference.sort());

  const manifest = JSON.parse(files.get('.claude-plugin/plugin.json').content);
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.agents, agents
    .filter((file) => file.endsWith('.md') && path.basename(file) !== 'INDEX.md')
    .map((file) => `./${file}`));
  assert.equal(manifest.hooks, `./${extension}/hooks.json`);
  assert.equal(manifest.skills, './skills/');
  assert.ok(files.has(manifest.icon.slice(2)));

  const hooks = JSON.parse(files.get(manifest.hooks.slice(2)).content);
  let hookPaths = 0;
  for (const event of Object.values(hooks.hooks)) {
    for (const group of event) {
      for (const hook of group.hooks) {
        for (const argument of hook.args ?? []) {
          if (!argument.startsWith(`${pluginRoot}/`)) continue;
          assert.ok(files.has(argument.slice(pluginRoot.length + 1)), argument);
          hookPaths += 1;
        }
      }
    }
  }
  assert.ok(hookPaths > 0);
  for (const [file, entry] of files) {
    assert.ok(!entry.content.includes(`${pluginRoot}/scripts/`), file);
    assert.ok(file === '.claude-plugin/plugin.json' || file === '.grok-plugin/plugin.json' || file.startsWith(`${extension}/`), file);
  }
  assert.deepEqual([...files], [...buildClaudeExtension({ root, version })]);
});

test('Claude extension emits a Grok manifest that names the agent directory', () => {
  const files = buildClaudeExtension({ root, version });
  const claude = JSON.parse(files.get('.claude-plugin/plugin.json').content);
  assert.deepEqual(JSON.parse(files.get('.grok-plugin/plugin.json').content), {
    name: claude.name,
    version,
    description: claude.description,
    skills: './skills/',
    hooks: claude.hooks,
    agents: `./${extension}/agents/`,
  });
});

test('Claude extension ships the agent index without frontmatter and leaves its source', () => {
  const read = () => fs.readFileSync(path.join(root, 'agents/INDEX.md'), 'utf8');
  const source = read();
  const frontmatter = source.match(/^---\n[\s\S]*?\n---\n+/);
  assert.ok(frontmatter);
  const built = buildClaudeExtension({ root, version }).get(`${extension}/agents/INDEX.md`).content.toString('utf8');
  // Relocation also moves the plugin-root references of the body.
  const body = source.slice(frontmatter[0].length).replaceAll(`${pluginRoot}/rules/`, `${pluginRoot}/${extension}/rules/`);
  assert.equal(built, body);
  assert.equal(read(), source);
});

test('the Grok manifest needs the agents in exactly one directory', () => {
  const claude = (agents) => ({ name: 'dhpk', version, description: 'd', agents });
  const component = { skills: './skills/', hooks: './hooks/hooks.json' };
  assert.throws(() => grokManifest(claude(['./a/one.md', './b/two.md']), component), /one directory/);
  assert.throws(() => grokManifest(claude([]), component), /one directory/);
});

test('relocation check flags bare and un-rewritten plugin root references', () => {
  const file = (content) => ({ content: Buffer.from(content), mode: 0o644 });
  const files = new Map([
    ['com.anthropic.claude-code/ok.sh', file('${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/scripts/a.sh ${CLAUDE_PLUGIN_ROOT}/skills/x')],
    ['com.anthropic.claude-code/bare.sh', file('bash $CLAUDE_PLUGIN_ROOT/scripts/a.sh')],
    ['com.anthropic.claude-code/bare-quoted.sh', file('bash "$CLAUDE_PLUGIN_ROOT"/scripts/a.sh')],
    ['com.anthropic.claude-code/braced.sh', file('bash ${CLAUDE_PLUGIN_ROOT}/scripts/a.sh')],
    ['com.anthropic.claude-code/other-var.sh', file('$CLAUDE_PLUGIN_ROOT_EXTRA/x')],
  ]);
  const stale = staleReferences(files);
  assert.equal(stale.length, 3, stale.join('\n'));
  assert.ok(stale.some((line) => line.startsWith('com.anthropic.claude-code/bare.sh')));
  assert.ok(stale.some((line) => line.startsWith('com.anthropic.claude-code/bare-quoted.sh')));
  assert.ok(stale.some((line) => line.startsWith('com.anthropic.claude-code/braced.sh')));
  assert.deepEqual(staleReferences(new Map([['skills/x.md', file('plain')]])), []);
});

test('every document a registered agent references is in the package', () => {
  const files = buildClaudeExtension({ root, version });
  // buildClaudeExtension throws when missingAgentDocuments reports one.
  assert.ok(files.has(`${extension}/docs/contracts/artifact-contract.md`));
});

test('agent document check flags repository paths and documents missing from the package', () => {
  const entry = (content) => ({ content: Buffer.from(content), mode: 0o644 });
  const agent = (name) => `${extension}/agents/${name}.md`;
  const missing = missingAgentDocuments(new Map([
    [`${extension}/docs/contracts/a.md`, entry('contract')],
    [agent('ok'), entry(`\`${pluginRoot}/${extension}/docs/contracts/a.md\` \`.claude/docs/local.md\` https://example.com/docs/a.md <project>/docs/a.md ~/docs/a.md`)],
    [agent('bare'), entry('see `docs/contracts/a.md`')],
    [agent('link'), entry('see [a](../docs/contracts/a.md)')],
    [agent('dot'), entry('see [a](./docs/contracts/a.md)')],
    [agent('root'), entry('see [a](/docs/contracts/a.md)')],
    [agent('quoted'), entry(`see "${pluginRoot}"/${extension}/agent-traps/none.md`)],
    [agent('missing'), entry(`see ${pluginRoot}/${extension}/agent-traps/none.md`)],
  ]));
  assert.deepEqual(missing.map((line) => line.split(':')[0]), [
    agent('bare'), agent('link'), agent('dot'), agent('root'), agent('quoted'), agent('missing'),
  ]);
});

test('agent text marks every file of the dhpk-stacks plugin', () => {
  const entry = (content) => ({ content: Buffer.from(content), mode: 0o644 });
  const sheet = (name) => `${extension}/agent-traps/reviewer/${name}.md`;
  const missing = missingAgentDocuments(new Map([
    [sheet('ok'), entry(`\`dhpk-stacks:modules/js/a.md\` \`skills/core/a.md\` \`${pluginRoot}/skills/core/a.md\` \`.claude/skills/own/SKILL.md\` [a](../skills/core/a.md) src/modules/js/a.md`)],
    [sheet('module'), entry('see `modules/js/a.md`')],
    [sheet('module-link'), entry('see [a](../modules/js/a.md)')],
    [sheet('module-dot'), entry('see ./modules/js/a.md')],
    [sheet('skill-link'), entry('see [a](../../skills/php/a.md)')],
    [sheet('stack-skill'), entry('see `skills/php/a.md`')],
    [sheet('absent-skill-file'), entry(`see ${pluginRoot}/skills/core/none.md`)],
  ]), ['skills/core/a.md']);
  assert.deepEqual(missing.map((line) => line.split(':')[0]), [
    sheet('module'), sheet('module-link'), sheet('module-dot'), sheet('skill-link'), sheet('stack-skill'), sheet('absent-skill-file'),
  ]);
});

test('every dhpk-stacks path that agent text names is in the dhpk-stacks package', () => {
  const stacks = new Set(planStacksTree(root).outputs.map((output) => output.destination));
  const named = [...buildClaudeExtension({ root, version })]
    .filter(([file]) => file.endsWith('.md'))
    .flatMap(([file, entry]) => [...entry.content.toString('utf8').matchAll(/dhpk-stacks:((?:modules|skills)\/[\w./-]+)/g)]
      .map(([, target]) => ({ file, target })));
  assert.ok(named.length > 0);
  assert.deepEqual(named.filter(({ target }) => !stacks.has(target)), []);
});

run('build-claude-extension');
