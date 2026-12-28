'use strict';

const { test, run, assert: strictAssert } = require('./_lib/tinytest');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makeTempDir } = require('./_lib/temp-dir');
const {
  buildClaudeExtension,
  grokManifest,
  missingAgentDocuments,
  staleReferences,
} = require('../scripts/build/claude-extension');
const { planStacksTree } = require('../scripts/ci/gen-claude-marketplace-package');
const { RULE_ACTIVATION_MAP } = require('../scripts/lib/rule-activation-map');
const { NATIVE_AGENT_TRAP_FILES, collectNativeAgentTrapAssets } = require('../scripts/lib/standalone-package-assets');
const { buildCursorExtension, extractKernelSections, KERNEL_SECTIONS } = require('../scripts/build/cursor-extension');
const { resolveTarget } = require('../scripts/lib/dispatch-engine');
const { SCHEMAS, createProviderModelCatalog } = require('../scripts/lib/dispatch-contract');
const { cursorAgentModel } = require('../scripts/lib/cursor-harness-adapt');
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

// --- build cursor extension ---

const versionCursorExtension = '1.2.3';
const rootReference = '${CURSOR_PLUGIN_ROOT}/';
const KERNEL_START = '<!-- dhpk:rule-kernel:start (subagent subset generated from rules/execution-policy-kernel.md; do not edit) -->';
const KERNEL_END = '<!-- dhpk:rule-kernel:end -->';
const FULL_POLICY_LINE = 'Full policy: ' + rootReference + 'com.cursor/rules/execution-policy.mdc';

test('every Cursor agent embeds the execution-policy kernel subset exactly once', () => {
  const output = buildCursorExtension({ root, version: versionCursorExtension });
  const agents = [...output].filter(([relPath]) => /^com\.cursor\/agents\/[^/]+\.md$/.test(relPath));
  assert.ok(agents.length > 0);
  for (const [relPath, { content }] of agents) {
    const body = content.toString();
    assert.equal(body.split(KERNEL_START).length - 1, 1, relPath);
    assert.equal(body.split(KERNEL_END).length - 1, 1, relPath);
    const start = body.indexOf(KERNEL_START);
    const end = body.indexOf(KERNEL_END);
    assert.ok(start < end, relPath);
    const section = body.slice(start, end + KERNEL_END.length);
    for (const name of KERNEL_SECTIONS) assert.ok(section.includes(`## ${name}\n`), `${relPath} lacks ${name}`);
    for (const absent of ['Invocation and route boundary', 'Planning and composition', 'Conditional references', 'POLICY_BUNDLE_ROOT']) {
      assert.ok(!section.includes(absent), `${relPath} embeds ${absent}`);
    }
    assert.ok(section.includes(FULL_POLICY_LINE), relPath);
    assert.ok(body.endsWith(KERNEL_END + '\n'), relPath);
    const size = Buffer.byteLength(section);
    assert.ok(size < 2500, `${relPath} kernel section is ${size} bytes`);
  }
});

test('kernel extraction keeps the allowlisted sections in order and drops the rest', () => {
  const text = '# T\n\npre\n\n## B\n\nb1\n\n## X\n\nx\n\n## A\n\na1\na2\n';
  assert.equal(extractKernelSections(text, ['A', 'B']), '## A\n\na1\na2\n\n## B\n\nb1');
});

test('kernel extraction throws when an allowlisted heading is missing', () => {
  assert.throws(() => extractKernelSections('# T\n\n## A\n\na\n', ['A', 'Gone']), /"Gone" is missing/);
});

const sourceDocuments = (directory) => fs.readdirSync(path.join(root, directory))
  .filter((name) => name.endsWith('.md') && !/^(?:INDEX|README)\./i.test(name));

test('Cursor extension emits every agent, every consumer rule, the trap sheets and the manifest, and nothing else', () => {
  const output = buildCursorExtension({ root, version: versionCursorExtension });
  const rules = sourceDocuments('rules').filter((name) => !RULE_ACTIVATION_MAP['rules/' + name].maintainerOnly);
  assert.ok(rules.length < sourceDocuments('rules').length, 'a maintainer-only rule exists and is left out');
  assert.deepEqual([...output.keys()], [
    '.cursor-plugin/plugin.json',
    ...sourceDocuments('agents').map((name) => 'com.cursor/agents/' + name),
    ...rules.map((name) => 'com.cursor/rules/' + name + 'c'),
    ...NATIVE_AGENT_TRAP_FILES.map((relative) => 'com.cursor/' + relative),
  ].sort());
  for (const [relPath, { content, mode }] of output) {
    assert.equal(mode, 0o644, relPath);
    assert.equal(content.toString(), fs.readFileSync(path.join(root, 'dist', 'plugin', relPath), 'utf8').replace(/"version": "[^"]+"/, '"version": "' + versionCursorExtension + '"'), relPath);
  }
  assert.deepEqual([...buildCursorExtension({ root, version: versionCursorExtension })], [...output]);
});

test('Cursor documents carry the Cursor frontmatter', () => {
  const output = buildCursorExtension({ root, version: versionCursorExtension });
  const frontmatter = (relPath) => output.get(relPath).content.toString().split('\n---\n')[0].split('\n').slice(1);
  const reviewer = frontmatter('com.cursor/agents/code-reviewer.md');
  assert.deepEqual(reviewer.map((line) => line.split(':')[0]), ['name', 'description', 'model', 'readonly']);
  assert.equal(reviewer[0], 'name: code-reviewer');
  assert.equal(reviewer[3], 'readonly: true');
  assert.ok(frontmatter('com.cursor/agents/fast-worker.md').includes('readonly: false'));
  assert.ok(frontmatter('com.cursor/agents/doc-reviewer.md').some((line) => /^description: "Lightweight /.test(line)), 'a block scalar description is one line');
  const kernel = frontmatter('com.cursor/rules/execution-policy-kernel.mdc');
  assert.ok(kernel.includes('alwaysApply: true'));
  assert.ok(kernel.includes('description: ' + JSON.stringify(RULE_ACTIVATION_MAP['rules/execution-policy-kernel.md'].description)));
  assert.ok(frontmatter('com.cursor/rules/tool-routing.mdc').includes('alwaysApply: false'));
});

test('a Cursor document names only the extension and the dispatch files of the package', () => {
  for (const [relPath, { content }] of buildCursorExtension({ root, version: versionCursorExtension })) {
    if (!relPath.startsWith('com.cursor/')) continue;
    assert.ok(!content.includes('${' + 'CLAUDE_PLUGIN_ROOT}'), relPath);
    const stray = content.toString().match(/\$\{CURSOR_PLUGIN_ROOT\}\/(?!com\.cursor\/|scripts\/cli-dispatch\/)/);
    assert.equal(stray, null, relPath);
  }
});

test('the Cursor manifest names the extension directories and no hooks or commands', () => {
  const manifest = JSON.parse(buildCursorExtension({ root, version: versionCursorExtension }).get('.cursor-plugin/plugin.json').content);
  // The Portable Core plugin is named dhpk on every Host (ADR-0045).
  assert.equal(manifest.name, 'dhpk');
  assert.doesNotMatch(manifest.description, /projection/i);
  assert.equal(manifest.version, versionCursorExtension);
  assert.equal(manifest.agents, './com.cursor/agents/');
  assert.equal(manifest.rules, './com.cursor/rules/');
  assert.equal(manifest.skills, './skills/');
  assert.equal(Object.hasOwn(manifest, 'hooks'), false);
  assert.equal(Object.hasOwn(manifest, 'commands'), false);
});

test('every com.cursor path that a Cursor document names is a file of the extension', () => {
  const output = buildCursorExtension({ root, version: versionCursorExtension });
  const named = [...output].flatMap(([relPath, { content }]) =>
    [...content.toString().matchAll(/\$\{CURSOR_PLUGIN_ROOT\}\/(com\.cursor\/[^\s`"'()]+)/g)]
      .map(([, reference]) => ({ relPath, target: reference.replace(/[.,;:]+$/, '') })));
  // A path with a <placeholder> is a pattern that the agent fills in.
  const literal = named.filter(({ target }) => !target.includes('<'));
  assert.ok(literal.length > 0);
  assert.deepEqual(literal.filter(({ target }) => !output.has(target)), []);
});

// A source root with a valid kernel rule; the test adds the document to refuse.
function makeSourceRoot() {
  const fixture = makeTempDir('dhpk-cursor-extension-');
  fs.mkdirSync(path.join(fixture, 'agents'));
  fs.mkdirSync(path.join(fixture, 'rules'));
  fs.writeFileSync(path.join(fixture, 'rules', 'execution-policy-kernel.md'),
    KERNEL_SECTIONS.map((name) => `## ${name}\n\ntext\n`).join('\n'));
  return fixture;
}

test('an agent that Cursor cannot load fails the build', () => {
  const fixture = makeSourceRoot();
  fs.writeFileSync(path.join(fixture, 'agents', 'bad.md'), '---\nname: Bad_Name\ndescription: Sample\ntools: Read\n---\n\n# Agent\n');
  assert.throws(() => buildCursorExtension({ root: fixture, version: versionCursorExtension }), /not Cursor-safe/);
});

test('an agent without a description fails the build', () => {
  const fixture = makeSourceRoot();
  fs.writeFileSync(path.join(fixture, 'agents', 'sample.md'), '---\nname: sample\ntools: Read\n---\n\n# Agent\n');
  assert.throws(() => buildCursorExtension({ root: fixture, version: versionCursorExtension }), /Cursor agent has no description: agents\/sample\.md/);
});

test('a rule without an activation entry fails the build', () => {
  const fixture = makeSourceRoot();
  fs.writeFileSync(path.join(fixture, 'rules', 'unmapped.md'), '# Unmapped\n');
  assert.throws(() => buildCursorExtension({ root: fixture, version: versionCursorExtension }),
    /Cursor rule has no entry in the rule activation map: rules\/unmapped\.md/);
});

for (const [directory, name] of [['agents', 'sample.md'], ['rules', 'execution-policy.md']]) {
  test(`a symlink in ${directory}/ fails the build`, () => {
    const fixture = makeSourceRoot();
    const target = path.join(fixture, 'target.md');
    fs.writeFileSync(target, '---\nname: sample\ndescription: Sample\ntools: Read\n---\n\n# Document\n');
    fs.symlinkSync(target, path.join(fixture, directory, name));
    assert.throws(() => buildCursorExtension({ root: fixture, version: versionCursorExtension }), /Cursor source must not be a symlink: /);
  });
}

for (const [kind, linked] of [
  ['file', 'agent-traps/_common/prompt-defense.md'],
  ['ancestor directory', 'agent-traps/_common'],
]) {
  test(`a symlinked trap ${kind} below agent-traps/ is refused`, () => {
    const fixture = makeTempDir('dhpk-trap-symlink-');
    const trap = path.join(fixture, 'agent-traps', '_common', 'prompt-defense.md');
    fs.mkdirSync(path.dirname(trap), { recursive: true });
    fs.writeFileSync(trap, 'trap\n');
    const link = path.join(fixture, ...linked.split('/'));
    const target = path.join(fixture, 'target');
    fs.renameSync(link, target);
    fs.symlinkSync(target, link);
    assert.throws(() => collectNativeAgentTrapAssets({ root: fixture }), /path contains a symlink/);
  });
}

// --- cursor plugin package ---

// Consolidated source suite: cursor-harness-adapt.
{

  const { test, assert } = require('./_lib/tinytest');
  const {
    cursorAgentModel,
    rewriteCursorHarnessBody,
    rewriteCursorNativeAgentBody,
    rewriteCursorSupportingAssetBody,
  } = require('../scripts/lib/cursor-harness-adapt');

  const PLUGIN_ROOT_TOKEN = '${' + 'CLAUDE_PLUGIN_ROOT}';

  test('cursorAgentModel maps doc roles to Composer and every other role to Grok', () => {
    strictAssert.strictEqual(cursorAgentModel('doc-reviewer.md'), 'composer-2.5-fast');
    strictAssert.strictEqual(cursorAgentModel('docs-lookup'), 'composer-2.5-fast');
    strictAssert.strictEqual(cursorAgentModel('doc-updater.md'), 'composer-2.5-fast');
    strictAssert.strictEqual(cursorAgentModel('code-reviewer.md'), 'cursor-grok-4.6-high');
    strictAssert.strictEqual(cursorAgentModel('fast-worker'), 'cursor-grok-4.6-high');
  });

  test('cursorAgentModel maps quick-worker to Composer while fast-worker stays on Grok', () => {
    strictAssert.strictEqual(cursorAgentModel('quick-worker.md'), 'composer-2.5-fast');
    strictAssert.strictEqual(cursorAgentModel('quick-worker'), 'composer-2.5-fast');
    strictAssert.strictEqual(cursorAgentModel('fast-worker.md'), 'cursor-grok-4.6-high');
  });

  test('rewriteCursorHarnessBody maps plugin-root paths onto the Cursor tree', () => {
    const rewritten = rewriteCursorHarnessBody([
      'Load ' + PLUGIN_ROOT_TOKEN + '/agent-traps/_common/prompt-defense.md',
      'Policy ' + PLUGIN_ROOT_TOKEN + '/rules/execution-policy.md',
      'Economics ' + PLUGIN_ROOT_TOKEN + '/rules/model-economics.md',
      'Peer ' + PLUGIN_ROOT_TOKEN + '/agents/reviewer.md',
      'Contracts ' + PLUGIN_ROOT_TOKEN + '/docs/contracts/output.md',
      'Bare leftover ' + PLUGIN_ROOT_TOKEN,
    ].join('\n'));
    strictAssert.match(rewritten, /\.cursor\/dhpk\/agent-traps\/_common\/prompt-defense\.md/);
    strictAssert.match(rewritten, /\.cursor\/dhpk\/policies\/execution-policy\.md/);
    strictAssert.match(rewritten, /\.cursor\/rules\/model-economics\.mdc/);
    strictAssert.match(rewritten, /\.cursor\/agents\/reviewer\.md/);
    strictAssert.match(rewritten, /\.cursor\/dhpk\/contracts\/output\.md/);
    strictAssert.match(rewritten, /Bare leftover \.cursor\/dhpk/);
    strictAssert.ok(!rewritten.includes(PLUGIN_ROOT_TOKEN));
  });

  test('rewriteCursorHarnessBody maps doc-reviewer local rules to the Cursor project path', () => {
    const rewritten = rewriteCursorHarnessBody(
      '   `.claude/docs/doc-review-local.md` for Claude and AGY,\n'
      + '   `.codex/docs/doc-review-local.md` for Codex, or\n'
      + '   `.cursor/docs/doc-review-local.md` for Cursor.',
    );
    strictAssert.match(rewritten, /\.cursor\/docs\/doc-review-local\.md/);
    strictAssert.match(rewritten, /for Cursor/);
    strictAssert.doesNotMatch(rewritten, /for Claude and AGY/);
    strictAssert.doesNotMatch(rewritten, /for Codex/);
  });

  test('native Cursor agents use the dispatch files of their package', () => {
    const rewritten = rewriteCursorNativeAgentBody(
      'bash "' + PLUGIN_ROOT_TOKEN + '/scripts/cli-dispatch/adapters/run-codex.sh" read-only /work prompt.txt',
    );
    strictAssert.match(rewritten, /bash "\$\{CURSOR_PLUGIN_ROOT\}\/scripts\/cli-dispatch\/adapters\/run-codex\.sh"/);
    strictAssert.ok(!rewritten.includes(PLUGIN_ROOT_TOKEN));
  });

  test('rewriteCursorSupportingAssetBody rewrites Codex support roots', () => {
    const rewritten = rewriteCursorSupportingAssetBody(
      'Read .codex/dhpk/agent-traps/_common/loader.md and ' +
        'write .codex/artifacts/sessions/partial.json and ' +
        PLUGIN_ROOT_TOKEN + '/manifests/x.json',
    );
    strictAssert.match(rewritten, /\.cursor\/dhpk\/agent-traps\/_common\/loader\.md/);
    strictAssert.match(rewritten, /\.cursor\/artifacts\/sessions\/partial\.json/);
    strictAssert.match(rewritten, /\.cursor\/dhpk\/manifests\/x\.json/);
    strictAssert.ok(!rewritten.includes('.codex/dhpk'));
    strictAssert.ok(!rewritten.includes('.codex/artifacts'));
    strictAssert.ok(!rewritten.includes(PLUGIN_ROOT_TOKEN));
  });
}

// --- cursor root marketplace ---

const ROOT = path.join(__dirname, '..');
const readMarketplace = (directory) => JSON.parse(fs.readFileSync(path.join(ROOT, directory, 'marketplace.json'), 'utf8'));

test('the root Cursor marketplace points to the Portable Core', () => {
  const marketplace = readMarketplace('.cursor-plugin');
  strictAssert.strictEqual(marketplace.name, 'dhpk');
  strictAssert.deepStrictEqual(marketplace.owner, readMarketplace('.claude-plugin').owner);
  strictAssert.strictEqual(marketplace.plugins[0].name, 'dhpk');
  strictAssert.strictEqual(marketplace.plugins[0].source, './dist/plugin');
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
  strictAssert.strictEqual(cursorAgentModel('doc-reviewer.md'), 'composer-2.5-fast');
  strictAssert.strictEqual(cursorAgentModel('quick-worker.md'), 'composer-2.5-fast');
  strictAssert.strictEqual(cursorAgentModel('fast-worker.md'), 'cursor-grok-4.6-high');
  strictAssert.strictEqual(cursorAgentModel('code-reviewer.md'), 'cursor-grok-4.6-high');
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
