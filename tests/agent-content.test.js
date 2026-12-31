'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');

// --- agent consumer neutral ---

// Issue #1203 contract: shipped subagent bodies and stack trap sheets stay
// consumer-neutral. Project-specific values come from task inputs or the
// consumer's own rules, never from private notes or one consumer's paths.

const ROOT = path.join(__dirname, '..');

function listMarkdown(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listMarkdown(full);
    return entry.name.endsWith('.md') ? [full] : [];
  });
}

function shippedAgentDocs() {
  const moduleAgents = fs.readdirSync(path.join(ROOT, 'modules'))
    .flatMap((name) => listMarkdown(path.join(ROOT, 'modules', name, 'agents')));
  return [
    ...listMarkdown(path.join(ROOT, 'agents')),
    ...moduleAgents,
    ...listMarkdown(path.join(ROOT, 'agent-traps')),
  ];
}

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

const FORBIDDEN = [
  { label: 'private memory note', pattern: /\bmemory\/[\w.-]+\.md/ },
  { label: 'consumer rule path', pattern: /\.claude\/rules\/(php|frontend)/ },
  // doc-reviewer resolves links against Claude Code's user-level directories,
  // so naming them there is a lookup location, not a private reference.
  { label: 'user-private config path', pattern: /~\/\.claude\//, allow: ['agents/doc-reviewer.md'] },
  { label: 'consumer application host', pattern: /\.test\/dev3/ },
  { label: 'consumer collation', pattern: /utf8_unicode_ci/ },
  { label: 'consumer rounding helper', pattern: /\bbcround\b/ },
  { label: 'consumer repository name', pattern: /\bbabylon(?:Tests|UITests)?\b/i },
];

test('shipped agent bodies and trap sheets carry no consumer-private references', () => {
  const offenders = [];
  for (const file of shippedAgentDocs()) {
    const text = fs.readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    for (const { label, pattern, allow = [] } of FORBIDDEN) {
      if (!allow.includes(relative) && pattern.test(text)) offenders.push(`${relative}: ${label}`);
    }
  }
  assert.deepStrictEqual(offenders, []);
});

test('refactor-cleaner verifies each batch and leaves commits to the orchestrator', () => {
  const body = read('agents/refactor-cleaner.md');
  assert.match(body, /small batches/i);
  assert.doesNotMatch(body, /\band commit\b/i);
  assert.match(body, /orchestrator[^.]*commit/i);
});

test('CLI-backed roles scope frontmatter model/effort to the outer agent', () => {
  for (const file of ['cli-reasoner.md', 'cli-worker.md']) {
    const body = read(path.join('agents', file));
    assert.ok(body.includes('`<role>_target`'), `${file} must name <role>_target`);
    assert.match(body, /outer agent/i, `${file} must scope frontmatter to the outer agent`);
  }
});

const SKILL_FORBIDDEN = [
  { label: 'consumer repository name (ccas)', pattern: /\bccas\b/i },
  { label: 'consumer institution name (CTBC)', pattern: /\bCTBC\b/ },
  { label: 'consumer table name (zdn_menu)', pattern: /\bzdn_menu\b/ },
  { label: 'consumer namespace (Devkit)', pattern: /\bDevkit\\/ },
];

test('shipped skill markdown files carry no consumer-private references', () => {
  const offenders = [];
  for (const file of listMarkdown(path.join(ROOT, 'skills'))) {
    const relative = path.relative(ROOT, file);
    if (relative.includes(`${path.sep}evals${path.sep}`)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const { label, pattern } of SKILL_FORBIDDEN) {
      if (pattern.test(text)) offenders.push(`${relative}: ${label}`);
    }
  }
  assert.deepStrictEqual(offenders, []);
});

// --- agent edit mechanism ---

const readEditMechanism = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

test('write-capable agent definitions cite the Edit mechanism rule', () => {
  for (const file of ['fast-worker.md', 'tdd-guide.md', 'docs-writer.md', 'doc-updater.md', 'refactor-cleaner.md', 'e2e-runner.md', 'harness-reviser.md']) {
    assert.ok(readEditMechanism('agents', file).includes('Edit mechanism'), `${file} missing "Edit mechanism"`);
  }
  assert.ok(readEditMechanism('agent-traps', '_common', 'build-resolver-skeleton.md').includes('Edit mechanism'), 'build-resolver-skeleton missing "Edit mechanism"');
});

test('fast-worker forbids sed -i and reports shell-written files', () => {
  const prompt = readEditMechanism('agents', 'fast-worker.md');
  assert.ok(prompt.includes('sed -i'), 'fast-worker missing in-place edit coverage');
  assert.match(prompt, /across tracked,\s+untracked,\s+ignored,\s+and newly created files/, 'fast-worker missing complete worktree target coverage');
  assert.ok(prompt.includes('coordinator to run when authorized'), 'fast-worker missing coordinator generator/formatter route');
  assert.ok(prompt.includes('Shell-written files:'), 'fast-worker missing Shell-written files report line');
});

test('review guidance distinguishes authorized shell writes, violations, and unknown evidence', () => {
  const reviewer = readEditMechanism('agents', 'code-reviewer.md');
  const axes = readEditMechanism('skills', 'diff-review', 'references', 'axes.md');
  const template = readEditMechanism('skills', 'change-verdict', 'templates', 'review_output.md');
  for (const phrase of [
    'original Host tool records',
    'exceeded it',
    'Shell-written files',
    'Authorized exception',
    'Evidenced violation',
    'Insufficient evidence',
    'UNKNOWN',
  ]) assert.ok(reviewer.includes(phrase), `code-reviewer missing ${phrase}`);
  assert.match(axes, /original Host tool records and applicable write\s+authorization/, 'diff-review coordinator must supply shell-write evidence');
  assert.ok(template.includes('Shell-written files: none'), 'review template must record permitted shell-written files');
});

test('CLI worker variants carry the out-of-band exemption', () => {
  const prompt = readEditMechanism('agents', 'cli-worker.md');
  assert.ok(prompt.includes('Edit mechanism exemption'), 'cli-worker.md missing exemption');
  assert.ok(prompt.includes('out-of-band'), 'cli-worker.md missing out-of-band rationale');
});

const { ALIASES, CLIS } = require('../scripts/lib/cli-registry');

test('cli-worker takes each CLI by its name or its selector Target Agent', () => {
  const section = readEditMechanism('agents', 'cli-worker.md').split('## The CLI')[1].split('\n## ')[0];
  for (const [cli, { target_agent: target }] of Object.entries(CLIS)) {
    for (const name of [cli, target]) assert.ok(section.includes(`\`${name}\``), `The CLI must accept \`${name}\``);
    if (!ALIASES[`${cli}-worker`]) continue;
    const alias = readEditMechanism('agents', `${cli}-worker.md`);
    assert.ok(alias.includes(`\`${target}\``), `${cli}-worker must name its Target Agent ${target}`);
  }
});

test('a read-only CLI role permits only the CLIs that the registry gives it', () => {
  for (const role of ['cli-reasoner', 'cli-reviewer']) {
    const section = readEditMechanism('agents', `${role}.md`).split('## The CLI')[1].split('\n## ')[0];
    const permitted = Object.keys(CLIS).filter((cli) => CLIS[cli].roles[role]);
    assert.deepStrictEqual(permitted, ['codex', 'grok'], role);
    assert.match(section, /permits `codex` or `grok`\./, role);
    for (const cli of permitted) assert.ok(section.includes(`\`${CLIS[cli].target_agent}\` is \`${cli}\``), `${role} must map ${cli}`);
    assert.match(section, /names no\s+CLI, or another one, return `RESULT: BLOCKED`/, role);
  }
});

test('the dispatch guides make a cli-worker request name the Target Agent and model', () => {
  for (const file of ['implementation-dispatch.md', 'dispatch-and-gates.md']) {
    const lines = readEditMechanism('skills', 'flow-guide', 'references', file).split('\n')
      .filter((line) => line.includes('`cli-worker` request'));
    assert.strictEqual(lines.length, 1, `${file}: one sentence about the cli-worker request`);
    for (const { target_agent: target } of Object.values(CLIS)) {
      assert.ok(lines[0].includes(`\`${target}\``), `${file} must name ${target}`);
    }
    assert.match(lines[0], /model/, file);
  }
});

test('each deprecated CLI alias pins its CLI and follows its role file', () => {
  for (const [alias, { cli, role }] of Object.entries(ALIASES)) {
    const body = readEditMechanism('agents', `${alias}.md`);
    assert.match(body, /^description: ['"]?Deprecated alias of `/m, alias);
    assert.ok(body.includes(`Deprecated alias of \`${role}\``), `${alias} must name ${role}`);
    assert.ok(body.includes(`--requested-role ${alias}`), `${alias} must give its own requested role`);
    assert.ok(body.includes(`The CLI is \`${cli}\``), `${alias} must pin its CLI`);
    const others = Object.keys(CLIS).filter((name) => name !== cli && CLIS[name].roles[role]);
    const refused = others.length > 0 ? others.map((name) => `\`${name}\``).join(' or ') : 'another CLI';
    assert.match(body, new RegExp(`request for ${refused}[^.]*RESULT: BLOCKED`), `${alias} must refuse ${refused}`);
    assert.ok(body.includes(`\${CLAUDE_PLUGIN_ROOT}/agents/${role}.md`), `${alias} must follow ${role}.md`);
    assert.match(body, /missing[^.]*RESULT: BLOCKED/, `${alias} must block when the file is missing`);
    assert.ok(body.includes('prompt-defense.md'), `${alias} must load prompt-defense`);
  }
});

test('execution-policy defines the long-running writer cap', () => {
  assert.ok(readEditMechanism('rules', 'execution-policy.md').includes('Long-running writer cap'));
});

// --- agent runnable checks ---

function guidance(file) {
  return fs.readFileSync(path.join(__dirname, '../skills', file), 'utf8').replace(/\s+/g, ' ');
}

const workflow = guidance('repo-verify/references/workflow.md');
const review = guidance('change-verdict/references/tests/codex-prompt-test-review.md')
  .split('## Review Dimensions')[1].split('## Output Format')[0];

for (const [skill, text] of Object.entries({
  'repo-verify': workflow,
  'tdd-workflow': guidance('tdd-workflow/references/tests.md'),
  'change-verdict': review,
})) {
  test(`${skill} names missing rerun properties as gaps`, () => {
    for (const rule of [/one command/i, /explicit pass or fail/i, /expected and actual values on failure/i,
      /same result across reruns of the same snapshot/i, /repeat during implementation/i,
      /name each missing property as a gap/i]) {
      assert.match(text, rule);
    }
  });

  test(`${skill} excludes incomplete evidence and retains unavailable status`, () => {
    assert.match(text, /skipped, unrun, or manually interpreted checks as not verified, never as passed/i);
    assert.match(text, /unavailable tool or service[^.]*`(?:SKIP|BLOCKED|NOT_RUN)`/);
  });
}

test('missing scripts stay skipped even when the overall verdict passes', () => {
  assert.match(workflow, /Missing scripts\/tools are `SKIP` with their exact reason/);
  assert.match(workflow, /every `SKIP` stage as not verified beside the overall line/i);
});

// --- agent safety policy ---

const fixturePath = path.join(__dirname, 'fixtures', 'agent-safety-policy', 'conformance.json');
const cases = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

test('only the local profile can grant runtimeRead', () => {
  const { loadPolicy } = require('../scripts/lib/agent-safety-policy');
  assert.throws(() => loadPolicy({ ...cases[0].policy, runtimeRead: ['/usr'] }), /runtimeRead/);
});

for (const entry of cases) {
  test(entry.name, () => {
    const { loadPolicy, decide } = require('../scripts/lib/agent-safety-policy');
    let policy;
    try {
      policy = loadPolicy(entry.policy);
    } catch (error) {
      assert.equal(entry.expected, 'invalid', `unexpected invalid policy: ${error.message}`);
      return;
    }

    assert.notEqual(entry.expected, 'invalid', 'expected loadPolicy to reject this policy');
    const realpath = entry.realpaths === null
      ? undefined
      : (candidate) => {
          if (entry.realpaths && Object.hasOwn(entry.realpaths, candidate)) {
            const mapped = entry.realpaths[candidate];
            if (mapped === null) {
              const error = new Error(`ENOENT: no such file or directory, realpath '${candidate}'`);
              error.code = 'ENOENT';
              throw error;
            }
            return mapped || candidate;
          }
          return candidate;
        };
    const result = decide({
      policy,
      profile: entry.profile,
      workspace: entry.workspace,
      home: entry.home,
      op: entry.op,
      path: entry.path,
      agent: entry.agent,
      realpath,
    });
    assert.equal(typeof result.allowed, 'boolean', 'decision must include a boolean allowed value');
    assert.equal(result.allowed, entry.expected === 'allow', result.reason);
    assert.equal(typeof result.reason, 'string', 'decision must include a reason');
  });
}

test('spec explicitly denies empty or unmatched network destinations', () => {
  const specification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-safety-policy.md'), 'utf8');
  assert.equal(specification.includes('An empty repository or profile `network` list MUST deny every destination.'), true);
  assert.equal(specification.includes('Any destination that does not match an entry in both lists MUST be denied.'), true);
});

test('spec defines Windows absolute and ambiguous path forms', () => {
  const specification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-safety-policy.md'), 'utf8');
  const normalizedSpecification = specification.replace(/\s+/g, ' ');
  assert.equal(normalizedSpecification.includes('Windows absolute paths MUST use either a drive-rooted form such as `C:/repo` or a UNC form such as `//server/share/repo`.'), true);
  assert.equal(normalizedSpecification.includes('Drive-relative and root-relative Windows paths MUST be rejected.'), true);
});

test('spec defines the portable conformance fixture adapter contract', () => {
  const specification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-safety-policy.md'), 'utf8');
  const normalizedSpecification = specification.replace(/\s+/g, ' ');
  assert.equal(normalizedSpecification.includes('For `expected: "invalid"`, the adapter MUST require `loadPolicy(policy)` to reject.'), true);
  assert.equal(normalizedSpecification.includes('For `expected: "allow"` or `"deny"`, the adapter MUST pass `policy`, `profile`, `workspace`, `home`, `op`, `path`, and optional `agent` to its implementation, then compare its boolean `allowed` result'), true);
  assert.equal(normalizedSpecification.includes('If `realpaths` is omitted, unmapped candidates resolve to themselves; if `realpaths` is `null`, the adapter MUST omit `realpath`.'), true);
});

test('spec requires canonicalizing every compared path through one resolver', () => {
  const specification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-safety-policy.md'), 'utf8');
  const normalizedSpecification = specification.replace(/\s+/g, ' ');
  assert.equal(normalizedSpecification.includes('Before any containment, protected-path, policy-file, or profile-resource comparison, an implementation MUST canonicalize the normalized absolute workspace root, requested path, repository policy file path, and each profile resource root it uses through the same resolver.'), true);
  assert.equal(normalizedSpecification.includes('On POSIX, a backslash is a literal filename character; implementations MUST normalize only native path separators or MUST reject ambiguous backslash input.'), true);
});

// --- agent safety projections srt ci ---

const root = path.join(__dirname, '..');
const doc = fs.readFileSync(path.join(root, 'docs', 'agent-safety-projections.md'), 'utf8');
const probeWorkflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'srt-ci-probe.yml'), 'utf8');

const CI_RUN = '49258858425';
const SRT_START_ERROR = 'apply-seccomp: write /proc/self/setgroups';

test('projections document records ubuntu-26.04 CI run, namespace, AppArmor, and port probe', () => {
  assert.match(doc, new RegExp(CI_RUN));
  assert.match(doc, /ubuntu-26\.04/);
  assert.match(doc, /unshare --user.*exited 0|user namespaces available/i);
  assert.match(doc, /bwrap-userns-restrict not loaded/);
  assert.match(doc, /kernel\.apparmor_restrict_unprivileged_userns=1/);
  assert.match(doc, /runtime port probe is `NOT_RUN`/i);
  assert.match(doc, new RegExp(SRT_START_ERROR));
  assert.doesNotMatch(doc, /runtime port probe is `PASS`/i);
  assert.match(doc, /PROBE port-allowed: NOT_RUN srt did not start/);
  assert.doesNotMatch(doc, /PROBE port-(allowed|other|malformed): PASS/);
});

test('srt CI probe workflow gates port PROBE lines on srt start', () => {
  assert.match(probeWorkflow, /id:\s*srtstart/);
  assert.match(probeWorkflow, /NOT_RUN srt did not start/);
  assert.match(probeWorkflow, /SRT_STARTED:\s*\$\{\{\s*steps\.srtstart\.outputs\.started\s*\}\}/);
});

// --- agent skill integrity ---

// Task 2 round-1 contract: local Claude agent frontmatter may name only the
// current canonical public skill packages. This catches stale pre-migration
// names even though normal route/path validation does not parse agent skills[].

const INVENTORY = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
const EXTERNAL_SKILLS = new Set(['playwright-cli', 'openspec-new-change']);

function parseSkills(source) {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (!/^---\s*$/.test(lines[0] || '')) return [];

  const end = lines.findIndex((line, index) => index > 0 && /^---\s*$/.test(line));
  if (end === -1) throw new Error('unterminated YAML frontmatter');

  const frontmatter = lines.slice(1, end);
  const declarations = [];
  for (let index = 0; index < frontmatter.length; index += 1) {
    const match = frontmatter[index].match(/^skills\s*:(.*)$/);
    if (match) declarations.push({ index, value: match[1].trim() });
  }
  if (declarations.length === 0) return [];
  if (declarations.length > 1) throw new Error('unsupported skills syntax: duplicate skills declarations');

  const declaration = declarations[0];
  const unsupported = (detail) => {
    throw new Error(`unsupported skills syntax: ${detail}`);
  };
  const parseItem = (raw) => {
    const item = raw.trim();
    if (!item) unsupported('empty skill entry');

    if (item.startsWith('"') || item.startsWith("'")) {
      const quote = item[0];
      if (item.length < 2 || item[item.length - 1] !== quote) unsupported(`invalid quoted entry '${item}'`);
      const value = item.slice(1, -1);
      if (!value) unsupported('empty skill entry');
      return value;
    }

    if (/[\[\]{},'"#&*!|>]/.test(item)) unsupported(`invalid scalar entry '${item}'`);
    return item;
  };

  if (declaration.value.startsWith('[')) {
    const match = declaration.value.match(/^\[([^\]]*)\]\s*$/);
    if (!match) unsupported('expected an inline array or block list');
    const contents = match[1].trim();
    if (!contents) return [];
    const items = contents.split(',');
    if (items[items.length - 1].trim() === '') items.pop();
    if (items.some((item) => !item.trim())) unsupported('invalid inline array');
    return items.map(parseItem);
  }
  if (declaration.value) unsupported('expected an inline array or block list');

  const skills = [];
  for (const line of frontmatter.slice(declaration.index + 1)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (!/^\s/.test(line)) break;
    const item = line.match(/^\s+-\s*(.*?)\s*$/);
    if (!item) unsupported(`expected a block-list item, found '${line.trim()}'`);
    skills.push(parseItem(item[1]));
  }
  if (skills.length === 0) unsupported('expected an inline array or block list');
  return skills;
}

function staleSkillReferences(file, source, canonical) {
  return parseSkills(source)
    .filter((skill) => !EXTERNAL_SKILLS.has(skill) && !canonical.has(skill))
    .map((skill) => `${file}: ${skill}`);
}

test('multiline agent skills are read from frontmatter, not body examples', () => {
  const source = [
    '---',
    'name: example-agent',
    'skills:',
    '  - stale-skill',
    '---',
    '',
    'Example configuration:',
    'skills: [body-example]',
  ].join('\n');

  const canonical = new Set(INVENTORY.skills.map((entry) => entry.name));
  assert.deepStrictEqual(
    staleSkillReferences('example-agent.md', source, canonical),
    ['example-agent.md: stale-skill'],
  );
});

test('inline agent skills arrays remain supported', () => {
  const source = ['---', 'skills: ["first-skill", second-skill]', '---'].join('\n');
  assert.deepStrictEqual(parseSkills(source), ['first-skill', 'second-skill']);
});

test('unsupported agent skills syntax fails visibly', () => {
  const source = ['---', 'skills: single-skill', '---'].join('\n');
  assert.throws(() => parseSkills(source), /unsupported skills syntax/);
});

test('every local agent skills[] entry resolves to a canonical current skill name', () => {
  const canonical = new Set(INVENTORY.skills.map((entry) => entry.name));
  const agentFiles = fs.readdirSync(path.join(ROOT, 'agents'))
    .filter((name) => name.endsWith('.md') && name !== 'INDEX.md');
  const stale = [];
  for (const file of agentFiles) {
    const source = fs.readFileSync(path.join(ROOT, 'agents', file), 'utf8');
    stale.push(...staleSkillReferences(file, source, canonical));
  }
  assert.deepStrictEqual(stale, [], `stale agent skill references: ${stale.join(', ')}`);
});

test('operational files do not retain bare moved-package paths', () => {
  const oldPaths = [];
  for (const entry of INVENTORY.skills) {
    for (const legacy of entry.legacy_names || []) {
      if (legacy === entry.name) continue;
      for (const profile of entry.profiles || []) {
        if (profile !== 'core') oldPaths.push(`modules/${profile}/skills/${legacy}`);
      }
      oldPaths.push(`skills/${legacy}`);
      oldPaths.push(`codex/skills/${legacy}`);
      oldPaths.push(`.claude/skills/${legacy}`);
      oldPaths.push(`.codex/skills/${legacy}`);
    }
  }
  const roots = [
    'agents', 'agent-traps', 'commands', 'rules', 'scripts', 'skills', 'modules',
  ];
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const candidate = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(candidate);
      else if (entry.isFile()) files.push(candidate);
    }
  };
  for (const root of roots) walk(path.join(ROOT, root));
  for (const file of ['RELEASE.md', '.claude/settings.json']) {
    if (fs.existsSync(path.join(ROOT, file))) files.push(path.join(ROOT, file));
  }
  const stale = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const oldPath of oldPaths) {
      if (source.includes(oldPath)) stale.push(`${path.relative(ROOT, file)}: ${oldPath}`);
    }
  }
  assert.deepStrictEqual(stale, [], `stale operational moved-package paths: ${stale.join(', ')}`);
});

// --- quick worker contract ---

// Contract for the quick-worker tier: the haiku literal-sweep role below
// fast-worker. The admission gate SSOT lives in agents/quick-worker.md;
// model-economics keeps one pointer, not a second per-dispatch haiku path.

const readWorkerContract = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, 'frontmatter block missing');
  const fields = {};
  for (const line of match[1].split('\n')) {
    const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (m) fields[m[1]] = m[2].trim();
  }
  return fields;
}

test('quick-worker frontmatter pins haiku at medium effort with write tools', () => {
  const fields = frontmatter(readWorkerContract('agents/quick-worker.md'));
  assert.strictEqual(fields.name, 'quick-worker');
  assert.strictEqual(fields.model, 'haiku');
  assert.strictEqual(fields.effort, 'medium');
  for (const tool of ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob']) {
    assert.ok(fields.tools.split(/,\s*/).includes(tool), `missing tool ${tool}`);
  }
});

test('quick-worker owns the admission gate and the one-shot BLOCKED rule', () => {
  const prompt = readWorkerContract('agents/quick-worker.md');
  for (const gate of [
    'names every target file',
    'mechanical sweep',
    'judgment about behavior',
    'deterministic command verifies',
  ]) {
    assert.ok(prompt.includes(gate), `admission gate missing: ${gate}`);
  }
  assert.ok(prompt.includes('BLOCKED'), 'missing BLOCKED');
  assert.ok(prompt.includes('needs judgment'), 'missing needs judgment reason');
  assert.ok(prompt.includes('Raise effort before changing roles'), 'missing model-economics raise-rule escalation');
  assert.ok(prompt.includes('Edit tool discipline'), 'missing Edit tool discipline citation');
  assert.ok(prompt.includes('agents/fast-worker.md'), 'missing fast-worker shared contract citation');
});

test('model-economics lists quick-worker and drops the per-dispatch haiku override', () => {
  const text = readWorkerContract('rules/model-economics.md');
  assert.match(text, /\| `quick-worker` \| haiku @ medium \|/);
  assert.ok(!text.includes('sonnet vs haiku boundary'), 'old boundary paragraph still present');
  assert.ok(!text.includes('A single dispatch MAY pass the `Agent` call `model: haiku`'), 'per-dispatch haiku override still present');
  assert.match(text, /admission gate[^\n]*`agents\/quick-worker\.md`|`agents\/quick-worker\.md`[^\n]*admission gate/i, 'pointer to the quick-worker admission gate missing');
  assert.ok(text.includes('do not pass `model: haiku` to a `fast-worker` dispatch'), 'explicit ban on the per-dispatch haiku override is missing');
});

test('execution-policy dispatch table routes gate-admitted mechanical edits to quick-worker by default', () => {
  const text = readWorkerContract('rules/execution-policy.md');
  const row = text.split('\n').find((line) => line.startsWith('| Small mechanical edit'));
  assert.ok(row, 'Small mechanical edit row missing');
  assert.ok(row.includes('inline `Edit`') && row.includes('`dhpk:fast-worker`'), row);
  assert.ok(row.includes('`dhpk:quick-worker`') && row.includes('admission gate'), row);
  assert.ok(!row.includes('only when explicitly'), 'explicit-only wording still present');
  assert.ok(/BLOCKED[^|]*once[^|]*`dhpk:fast-worker`/.test(row), 'quick-worker BLOCKED escalation to fast-worker missing');
  assert.ok(row.includes('without the `quick-worker` role'), 'unavailable-role fallback missing');
  assert.ok(text.split('\n').some((line) => line.startsWith('|') && line.includes('`fast-worker`')), 'fast-worker row must remain');
});

test('model-economics rule 2 routes admitted mechanical edits to quick-worker by default', () => {
  const rule = readWorkerContract('rules/model-economics.md').split('\n').find((line) => line.startsWith('2. **Never use expensive tiers'));
  assert.ok(rule, 'rule 2 missing');
  assert.ok(rule.includes('`quick-worker`') && rule.includes('admission gate'), rule);
  assert.ok(!rule.includes('only when explicitly'), 'explicit-only wording still present');
  assert.ok(rule.includes('rules/execution-policy.md'), 'pointer to execution-policy fallback missing');
});

test('review-fix wave guidance routes admitted mechanical fixes to quick-worker by default', () => {
  const text = readWorkerContract('skills/flow-guide/references/implementation-dispatch.md').replace(/\s+/g, ' ');
  assert.ok(!text.includes('only when explicitly named'), 'explicit-only quick-worker rule still present');
  assert.ok(/admission gate in `agents\/quick-worker\.md` goes to `dhpk:quick-worker`/.test(text),'quick-worker default routing missing');
  assert.ok(/`RESULT: BLOCKED`[^.]{0,120}once[^.]{0,80}`fast-worker`/.test(text), 'BLOCKED escalation to fast-worker missing');
});

test('provider catalog keeps quick-worker out of dispatch-engine role aliases (native-only tier)', () => {
  const catalog = JSON.parse(readWorkerContract('manifests/provider-model-catalog.json'));
  assert.strictEqual(catalog.role_aliases['quick-worker'], undefined);
  assert.deepStrictEqual(catalog.role_aliases['fast-worker'], { role: 'worker', authority: 'workspace-write' });
});

test('fast-worker description does not route literal sweeps to quick-worker', () => {
  const fields = frontmatter(readWorkerContract('agents/fast-worker.md'));
  assert.ok(!fields.description.includes('quick-worker'), fields.description);
});

test('agents INDEX lists quick-worker under the haiku tier', () => {
  const text = readWorkerContract('agents/INDEX.md');
  assert.ok(text.split('\n').some((line) => line.startsWith('|') && line.includes('quick-worker')), 'INDEX row missing');
});

// --- doc updater owner map ---

const readOwnerMap = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const POINTER_SUFFIX = 'skills/doc-maintain/references/update.md';
const HEADING = '### Canonical owners';
const PROJECT_DIR_PREFIX = '$PROJECT_DIR/';

function parseCanonicalOwnerPaths(markdown) {
  const headingIndex = markdown.indexOf(HEADING);
  if (headingIndex < 0) {
    throw new Error(`missing heading ${HEADING}`);
  }
  const afterHeading = markdown.slice(headingIndex);
  const tableStart = afterHeading.indexOf('| Fact |');
  if (tableStart < 0) {
    throw new Error('missing Canonical owners table');
  }
  const tableSection = afterHeading.slice(tableStart);
  const tableEnd = tableSection.search(/\n\n(?!\|)/);
  const tableText = tableEnd < 0 ? tableSection : tableSection.slice(0, tableEnd);
  const paths = [];
  const re = /`(\$PROJECT_DIR\/[^`]+)`/g;
  let match;
  while ((match = re.exec(tableText)) !== null) {
    const full = match[1];
    const rel = full.slice(PROJECT_DIR_PREFIX.length);
    if (rel.includes('..') || rel.startsWith('/')) {
      throw new Error(`invalid canonical owner path: ${full}`);
    }
    paths.push(rel);
  }
  if (paths.length === 0) {
    throw new Error('no $PROJECT_DIR/ paths parsed from Canonical owners table');
  }
  return paths;
}

function pathsMissingOnDisk(paths) {
  return paths.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
}

function stripPluginRootCitations(agentText) {
  return agentText.replace(/\$\{CLAUDE_PLUGIN_ROOT\}\/[^\s`)\]]+/g, '');
}

function pathsFoundInAgent(agentText, paths) {
  const stripped = stripPluginRootCitations(agentText);
  return paths.filter((rel) => stripped.includes(rel));
}

function reportTableProblems(tableMarkdown, agentText) {
  const paths = parseCanonicalOwnerPaths(tableMarkdown);
  const missing = pathsMissingOnDisk(paths);
  const inAgent = pathsFoundInAgent(agentText, paths);
  return { paths, missing, inAgent };
}

test('canonical owner paths exist and stay out of doc-updater agent', () => {
  const updateRef = readOwnerMap('skills', 'doc-maintain', 'references', 'update.md');
  const agent = readOwnerMap('agents', 'doc-updater.md');
  const { paths, missing, inAgent } = reportTableProblems(updateRef, agent);

  assert.ok(paths.length >= 10, `expected at least 10 owner paths, got ${paths.length}`);
  for (const rel of missing) {
    assert.fail(`nonexistent canonical owner path: ${rel}`);
  }
  for (const rel of inAgent) {
    assert.fail(`owner path must not appear in agents/doc-updater.md: ${rel}`);
  }
  assert.ok(
    agent.includes(POINTER_SUFFIX),
    `agents/doc-updater.md must point at ${POINTER_SUFFIX}`,
  );
});

test('fixture: nonexistent table path is reported', () => {
  const table = [
    HEADING,
    '',
    '| Fact | Preferred owner |',
    '| --- | --- |',
    '| Demo | `$PROJECT_DIR/no/such/file.json` |',
  ].join('\n');
  const { missing } = reportTableProblems(table, '');
  assert.deepStrictEqual(missing, ['no/such/file.json']);
});

test('fixture: table path present in agent text is reported', () => {
  const table = [
    HEADING,
    '',
    '| Fact | Preferred owner |',
    '| --- | --- |',
    '| Demo | `$PROJECT_DIR/docs/configuration.md` |',
  ].join('\n');
  const agent = 'see docs/configuration.md for config';
  const { inAgent } = reportTableProblems(table, agent);
  assert.deepStrictEqual(inAgent, ['docs/configuration.md']);
});

test('fixture: invalid path with parent segment is rejected', () => {
  const table = [
    HEADING,
    '',
    '| Fact | Preferred owner |',
    '| --- | --- |',
    '| Bad | `$PROJECT_DIR/../escape` |',
  ].join('\n');
  assert.throws(
    () => parseCanonicalOwnerPaths(table),
    /invalid canonical owner path/,
  );
});

run('agent-content');
