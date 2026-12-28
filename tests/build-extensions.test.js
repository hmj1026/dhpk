'use strict';

const { test, run, assert: strictAssert } = require('./_lib/tinytest');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  buildClaudeExtension,
  grokManifest,
  missingAgentDocuments,
  staleReferences,
} = require('../scripts/build/claude-extension');
const { planStacksTree } = require('../scripts/ci/gen-claude-marketplace-package');
const { resolveTarget } = require('../scripts/lib/dispatch-engine');
const { SCHEMAS, createProviderModelCatalog } = require('../scripts/lib/dispatch-contract');
const catalog = require('../manifests/provider-model-catalog.json');
const profiles = require('../manifests/host-profiles.json');
const { run: dispositions } = require('../scripts/ci/gen-command-skill-dispositions');

// --- build claude extension ---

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

// --- cursor selector identity ---

const cursorProfile = profiles.profiles.find((profile) => profile.host === 'cursor');

function request(overrides = {}) {
  return {
    schema: SCHEMAS.REQUEST,
    host_profile: cursorProfile,
    task_id: 'cursor-selector-task',
    attempt_id: 'cursor-selector-attempt',
    role: 'worker',
    authority: 'workspace-write',
    task: { description_digest: 'a'.repeat(64) },
    scope: {
      workdir: '/workspace/project',
      assigned_files: [],
      prompt_evidence: {
        path: '/workspace/project/.dhpk/prompt.txt',
        dev: 1,
        ino: 2,
        sha256: 'b'.repeat(64),
      },
    },
    effort: 'medium',
    fallback: { allow: false, retry_budget: 0 },
    parallelism: { dependencies: [], max_concurrency: 1 },
    ...overrides,
  };
}

test('selected Cursor projection selectors have catalog identities without a new route', () => {
  const normalized = createProviderModelCatalog(catalog);
  const fast = normalized.models['cursor/composer-2.5-fast'];
  const grok = normalized.models['xai/cursor-grok-4.6-high'];
  strictAssert.ok(fast, 'composer-2.5-fast selector identity');
  strictAssert.strictEqual(fast.provider, 'cursor');
  strictAssert.strictEqual(fast.model_id, 'composer-2.5-fast');
  strictAssert.ok(grok, 'cursor-grok-4.6-high selector identity');
  strictAssert.strictEqual(grok.model_id, 'cursor-grok-4.6-high');
  strictAssert.strictEqual(normalized.routes.some((route) => route.model_id === 'composer-2.5-fast'), false);
  const grokRoutes = normalized.routes.filter((route) => route.model_id === 'cursor-grok-4.6-high');
  strictAssert.strictEqual(grokRoutes.length, 1);
  strictAssert.deepStrictEqual(grokRoutes[0].roles, ['worker']);
  strictAssert.deepStrictEqual(grokRoutes[0].authorities, ['workspace-write']);
  strictAssert.strictEqual(cursorProfile.role_defaults.worker.model_id, 'composer-2.5');
});

test('a selector identity does not open an unsupported flow-drive combination', () => {
  const fast = resolveTarget(request({
    target: { target_agent: 'cursor', provider: 'cursor', model_id: 'composer-2.5-fast', transport: 'native-runtime' },
  }), { catalog });
  strictAssert.strictEqual(fast.status, 'UNAVAILABLE');
  strictAssert.match(fast.reason, /unsupported for Host cursor/);

  const grokReviewer = resolveTarget(request({
    role: 'reviewer',
    authority: 'read-only',
    effort: 'high',
    target: { target_agent: 'cursor', provider: 'xai', model_id: 'cursor-grok-4.6-high', transport: 'native-runtime' },
  }), { catalog });
  strictAssert.notStrictEqual(grokReviewer.status, 'RESOLVED');
  strictAssert.match(grokReviewer.reason, /does not support Role reviewer/);

  const grokWorker = resolveTarget(request({
    role: 'worker',
    authority: 'workspace-write',
    effort: 'high',
    target: { target_agent: 'cursor', provider: 'xai', model_id: 'cursor-grok-4.6-high', transport: 'native-runtime' },
  }), { catalog });
  strictAssert.strictEqual(grokWorker.status, 'NOT_RUN');
  strictAssert.strictEqual(grokWorker.fallback_eligible, false);
});

// --- command generation ---

function fixture(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-command-source-'));
  const put = (name, content) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
  const declaration = { id: 'inspect', public_name: '/dhpk:inspect', argument_contract: '<target>', authority: 'read-only', disposition: 'thin-front-door' };
  put('skills/fixture/SKILL.md', '---\nname: fixture\ndescription: Inspect the target\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\n');
  put('skills/fixture/distribution.yaml', JSON.stringify({ schema: 'dhpk.skill-distribution.v1', commands: [declaration] }));
  put('manifests/command-skill-dispositions.json', JSON.stringify({ schema: 'dhpk.command-skill-dispositions.v1', commands: [] }));
  const messages = [];
  const io = { write: value => messages.push(value) };
  const invoke = (generator, mode) => generator({ root, argv: [mode], stdout: io, stderr: io });
  try { callback({ root, put, declaration, invoke, messages }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('dispositions are directory-authored and aggregate-only owner/resource/argument edits fail', () => fixture(ctx => {
  strictAssert.strictEqual(ctx.invoke(dispositions, '--write').status, 0, ctx.messages.join(''));
  const file = path.join(ctx.root, 'manifests/command-skill-dispositions.json');
  const accepted = fs.readFileSync(file, 'utf8');
  for (const [key, value] of [['skill_owner', 'other'], ['resource', 'skills/other/SKILL.md'], ['argument_contract', '--invented']]) {
    const drift = JSON.parse(accepted);
    drift.commands[0][key] = value;
    fs.writeFileSync(file, JSON.stringify(drift));
    strictAssert.strictEqual(ctx.invoke(dispositions, '--check').status, 1);
    strictAssert.match(ctx.messages.join(''), /inspect/);
  }
}));

test('duplicate command identity fails before any aggregate publication', () => fixture(ctx => {
  ctx.put('skills/other/SKILL.md', '---\nname: other\n---\n');
  ctx.put('skills/other/distribution.yaml', JSON.stringify({ schema: 'dhpk.skill-distribution.v1', commands: [ctx.declaration] }));
  const file = path.join(ctx.root, 'manifests/command-skill-dispositions.json');
  const before = fs.readFileSync(file, 'utf8');
  strictAssert.strictEqual(ctx.invoke(dispositions, '--write').status, 1);
  strictAssert.match(ctx.messages.join(''), /duplicate.*inspect/);
  strictAssert.strictEqual(fs.readFileSync(file, 'utf8'), before);
}));

test('declared description and grant stay out of the disposition row', () => fixture(ctx => {
  ctx.put('skills/fixture/distribution.yaml', JSON.stringify({ schema: 'dhpk.skill-distribution.v1', commands: [{ ...ctx.declaration, description: 'Alias of $fixture inspect; same contract.', allowed_tools: 'Read, Grep, Glob, Edit' }] }));
  strictAssert.strictEqual(ctx.invoke(dispositions, '--write').status, 0, ctx.messages.join(''));
  const row = JSON.parse(fs.readFileSync(path.join(ctx.root, 'manifests/command-skill-dispositions.json'), 'utf8')).commands[0];
  strictAssert.strictEqual(Object.prototype.hasOwnProperty.call(row, 'description'), false);
  strictAssert.strictEqual(row.allowed_tools, undefined);
}));

test('command grants reject empty or multiline declarations', () => fixture(ctx => {
  for (const allowed_tools of ['', 'Read\nWrite', 42]) {
    ctx.put('skills/fixture/distribution.yaml', JSON.stringify({ schema: 'dhpk.skill-distribution.v1', commands: [{ ...ctx.declaration, allowed_tools }] }));
    strictAssert.strictEqual(ctx.invoke(dispositions, '--write').status, 1);
  }
}));

// --- command namespace ---

// Unit contract for the Skill-local command namespace helper. Keep loading
// inside the test boundary so a missing authoring module is reported as RED
// assertions rather than aborting the whole test process during require().

let namespace;
let loadError;
try {
  namespace = require('../scripts/lib/command-namespace');
} catch (error) {
  loadError = error;
}

function moduleUnderTest() {
  strictAssert.ifError(loadError);
  return namespace;
}

test('command namespace exports the approved dhpk constant and qualifier', () => {
  const helper = moduleUnderTest();
  strictAssert.strictEqual(helper.COMMAND_NAMESPACE, 'dhpk');
  strictAssert.strictEqual(typeof helper.qualifyCommand, 'function');
});

test('qualifyCommand prefixes an unqualified slash command exactly once', () => {
  strictAssert.strictEqual(moduleUnderTest().qualifyCommand('/update-docs'), '/dhpk:update-docs');
});

test('qualifyCommand leaves an already dhpk-qualified command unchanged', () => {
  const command = '/dhpk:update-docs';
  strictAssert.strictEqual(moduleUnderTest().qualifyCommand(command), command);
});

test('qualifyCommand leaves dollar, non-command, and empty values unchanged', () => {
  const qualify = moduleUnderTest().qualifyCommand;
  strictAssert.strictEqual(qualify('$change-verdict --mode code'), '$change-verdict --mode code');
  strictAssert.strictEqual(qualify('update-docs'), 'update-docs');
  strictAssert.strictEqual(qualify(''), '');
});

test('other slash namespaces retain the current utils prefix behavior', () => {
  const command = '/other:update-docs';
  const expected = '/dhpk:other:update-docs';
  strictAssert.strictEqual(moduleUnderTest().qualifyCommand(command), expected);
});

run('build-extensions');
