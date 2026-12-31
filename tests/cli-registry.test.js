'use strict';

// The CLI registry (ADR 0060): the check of manifests/cli-registry.json, the
// views of its reader, and one comparison with each table that stays as text.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { test, run, assert } = require('./_lib/tinytest');
const registryReader = require('../scripts/lib/cli-registry');

const {
  ALIASES, CLIS, ROLES, ROLE_AUTHORITY, ROLE_NAMES, checkRegistry, effectiveRole, loadRegistry, matcherText,
} = registryReader;
const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const registry = () => JSON.parse(read('manifests/cli-registry.json'));

// A module-private table of a script, taken verbatim from its source.
function constant(file, name, scope = {}) {
  const lines = read(file).split('\n');
  const start = lines.findIndex((line) => line.startsWith(`const ${name} = `));
  assert.ok(start >= 0, `${name} not found in ${file}`);
  const end = lines.findIndex((line, index) => index > start && /^[\]}]\)+;$/.test(line));
  assert.ok(end > start, `${name} has no end in ${file}`);
  const source = `${lines.slice(start, end + 1).join('\n')}\nreturn ${name};`;
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(scope), source)(...Object.values(scope));
}

function transportTables() {
  const program = [
    'import json, runpy, sys',
    'module = runpy.run_path(sys.argv[1])',
    'print(json.dumps({"authority": module["MAX_AUTHORITY"], "aliases": module["ROLE_ALIASES"],',
    '                  "roles": {cli: sorted(roles) for cli, roles in module["PROVIDER_ROLES"].items()},',
    '                  "runner": {cli: row[:2] for cli, row in module["PROVIDER_COMMANDS"].items()},',
    '                  "adapter": {cli: row[:2] for cli, row in runpy.run_path(sys.argv[2])["PROVIDER_COMMANDS"].items()}}))',
  ].join('\n');
  const transport = path.join(ROOT, 'scripts', 'cli-dispatch', 'transport');
  const files = ['run-cli-transport.py', 'prepare-cli-request.py'].map((name) => path.join(transport, name));
  const result = spawnSync('python3', ['-I', '-c', program, ...files], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function presentCopies() {
  const hooks = JSON.parse(read('hooks/hooks.json')).hooks;
  // The write check of the gate is in the edit group, which has no role matcher.
  const matchers = Object.fromEntries(['SubagentStart', 'SubagentStop'].map((event) => [event, hooks[event]
    .find((entry) => entry.hooks.some((hook) => (hook.args || []).join(' ').includes('cli-receipt-gate.js'))).matcher]));
  const python = transportTables();
  return {
    matchers,
    maxAuthority: python.authority,
    providerRoles: python.roles,
    roleAliases: python.aliases,
    runnerCommands: python.runner,
    adapterCommands: python.adapter,
    adapters: Object.keys(constant('scripts/cli-dispatch/dispatch-runtime/launch-cli-dispatch.js', 'ADAPTERS', { path, __dirname: ROOT })),
    settingsTimeoutKeys: constant('scripts/lib/plugin-settings.js', 'DISPATCH_SETTING_KEYS', { REMOVED_KEYS: {} })
      .filter((key) => key.endsWith('_timeout_secs')),
    legacyRequestRoles: constant('scripts/lib/dispatch-contract.js', 'LEGACY_REQUEST_ROLES'),
  };
}

const asSet = (names) => Object.fromEntries(names.map((name) => [name, true]));

function tableDifferences(label, expected, actual) {
  return [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
    .filter((key) => !isDeepStrictEqual(expected[key], actual[key]))
    .map((key) => `${label} ${key}`);
}

// The one comparison of a registry with each copy of its facts.
function compare(source, copies) {
  const clis = Object.entries(source.clis);
  const roles = Object.fromEntries(clis.flatMap(([, cli]) => Object.entries(cli.roles)));
  const aliases = Object.entries(source.aliases);
  const matcher = matcherText([...Object.keys(roles), ...Object.keys(source.aliases)]);
  // The legacy request table holds names only, so an alias counts with the row of its role.
  const requestNames = [...Object.entries(roles),
    ...aliases.map(([name, { cli, role }]) => [name, source.clis[cli].roles[role]])];
  // Only a CLI with a shared deadline has time-out settings; AGY has none.
  const commands = Object.fromEntries(clis.map(([name, cli]) => [name, [cli.transport, cli.stdin_mode]]));
  const settingsKeys = clis.filter(([, cli]) => cli.shared_timeout_key)
    .flatMap(([, cli]) => [cli.shared_timeout_key, ...Object.values(cli.roles).map((role) => role.timeout_key)]);
  return [
    ...tableDifferences('matcher', { SubagentStart: matcher, SubagentStop: matcher }, copies.matchers),
    ...tableDifferences('MAX_AUTHORITY',
      Object.fromEntries(Object.entries(roles).map(([name, entry]) => [name, entry.authority])), copies.maxAuthority),
    ...tableDifferences('PROVIDER_ROLES',
      Object.fromEntries(clis.map(([name, cli]) => [name, Object.keys(cli.roles).sort()])), copies.providerRoles),
    ...tableDifferences('ROLE_ALIASES',
      Object.fromEntries(aliases.map(([name, { cli, role }]) => [name, [cli, role]])), copies.roleAliases),
    ...tableDifferences('runner PROVIDER_COMMANDS', commands, copies.runnerCommands),
    ...tableDifferences('adapter PROVIDER_COMMANDS', commands, copies.adapterCommands),
    ...tableDifferences('ADAPTERS',asSet(clis.map(([name]) => name)), asSet(copies.adapters)),
    ...tableDifferences('settings key', asSet(settingsKeys), asSet(copies.settingsTimeoutKeys)),
    ...tableDifferences('LEGACY_REQUEST_ROLES',
      Object.fromEntries(requestNames.map(([name, { role, authority }]) => [name, { role, authority }])),
      copies.legacyRequestRoles),
  ];
}

// The legacy v1 request boundary holds old names only: it never took the
// reviewer name, and it does not get the cli-* names (#2784, #2798).
const KNOWN_DIFFERENCES = [
  'LEGACY_REQUEST_ROLES cli-reasoner', 'LEGACY_REQUEST_ROLES cli-reviewer',
  'LEGACY_REQUEST_ROLES cli-worker', 'LEGACY_REQUEST_ROLES codex-reviewer',
];

test('each copy agrees with the registry, except the known differences', () => {
  assert.deepStrictEqual(compare(registry(), presentCopies()).sort(), KNOWN_DIFFERENCES);
});

test('a registry with one more role differs from each copy that holds the role names', () => {
  const changed = registry();
  changed.clis.codex.roles['codex-extra'] = {
    role: 'worker', authority: 'workspace-write', timeout_key: 'codex_extra_timeout_secs',
  };
  assert.deepStrictEqual(compare(changed, presentCopies()).sort(), [
    ...KNOWN_DIFFERENCES,
    'LEGACY_REQUEST_ROLES codex-extra',
    'MAX_AUTHORITY codex-extra',
    'PROVIDER_ROLES codex',
    'matcher SubagentStart',
    'matcher SubagentStop',
    'settings key codex_extra_timeout_secs',
  ].sort());
});

test('a registry with a changed authority differs from each copy that holds the authority', () => {
  const changed = registry();
  for (const cli of ['codex', 'grok']) {
    Object.assign(changed.clis[cli].roles['cli-reasoner'], { role: 'worker', authority: 'workspace-write' });
  }
  assert.deepStrictEqual(compare(changed, presentCopies()).sort(), [
    ...KNOWN_DIFFERENCES,
    // The legacy table holds the old name, which takes the row of its alias.
    'LEGACY_REQUEST_ROLES codex-reasoner',
    'MAX_AUTHORITY cli-reasoner',
  ].sort());
});

test('a registry with a changed alias differs from the transport', () => {
  const changed = registry();
  changed.aliases['agy-worker'].cli = 'codex';
  assert.deepStrictEqual(compare(changed, presentCopies()).sort(),
    [...KNOWN_DIFFERENCES, 'ROLE_ALIASES agy-worker'].sort());
});

test('a registry with one more CLI differs from the adapters and the transport', () => {
  const changed = registry();
  changed.clis.other = { ...changed.clis.agy, roles: {} };
  assert.deepStrictEqual(compare(changed, presentCopies()).sort(),
    [...KNOWN_DIFFERENCES, 'ADAPTERS other', 'PROVIDER_ROLES other',
      'adapter PROVIDER_COMMANDS other', 'runner PROVIDER_COMMANDS other'].sort());
});

test('the matcher text holds the role names in sorted order', () => {
  assert.strictEqual(matcherText(['codex-worker', 'agy-worker']), '^(dhpk:)?(agy-worker|codex-worker)$');
  assert.strictEqual(matcherText(ROLE_NAMES),
    '^(dhpk:)?(agy-worker|cli-reasoner|cli-reviewer|cli-worker|codex-reasoner|codex-reviewer|codex-worker)$');
});

test('the views hold the registry and are frozen', () => {
  const source = registry();
  assert.deepStrictEqual(Object.keys(CLIS), Object.keys(source.clis));
  for (const [name, cli] of Object.entries(source.clis)) {
    assert.deepStrictEqual(CLIS[name], cli);
    for (const [role, entry] of Object.entries(cli.roles)) {
      assert.ok(ROLES[role].clis.includes(name), `${role} ${name}`);
      assert.deepStrictEqual([ROLES[role].role, ROLES[role].authority], [entry.role, entry.authority], role);
      assert.ok(Object.isFrozen(ROLES[role]) && Object.isFrozen(ROLES[role].clis), role);
      assert.ok(Object.isFrozen(CLIS[name].roles[role]), role);
    }
    assert.ok(Object.isFrozen(CLIS[name]) && Object.isFrozen(CLIS[name].roles), name);
  }
  assert.deepStrictEqual(ROLES['cli-worker'],
    { role: 'worker', authority: 'workspace-write', clis: ['codex', 'agy', 'grok'] });
  assert.deepStrictEqual(ALIASES, source.aliases);
  assert.deepStrictEqual(ROLE_NAMES, [...Object.keys(ROLES), ...Object.keys(source.aliases)]);
  assert.ok([CLIS, ROLES, ALIASES, ALIASES['codex-worker'], ROLE_NAMES].every(Object.isFrozen));
});

test('the effective role of a name is the role that the CLI permits, or nothing', () => {
  for (const [requested, cli, expected] of [
    ['cli-worker', 'codex', 'cli-worker'], ['cli-worker', 'agy', 'cli-worker'],
    ['codex-worker', 'codex', 'cli-worker'], ['agy-worker', 'agy', 'cli-worker'],
    ['cli-reasoner', 'codex', 'cli-reasoner'], ['cli-reviewer', 'codex', 'cli-reviewer'],
    ['codex-reasoner', 'codex', 'cli-reasoner'], ['codex-reviewer', 'codex', 'cli-reviewer'],
    ['cli-reasoner', 'agy', null], ['cli-reviewer', 'agy', null],
    ['cli-worker', 'grok', 'cli-worker'], ['cli-reasoner', 'grok', 'cli-reasoner'], ['cli-reviewer', 'grok', 'cli-reviewer'],
    ['codex-worker', 'grok', null], ['agy-worker', 'grok', null], ['codex-reviewer', 'grok', null],
    ['codex-worker', 'agy', null], ['agy-worker', 'codex', null],
    ['codex-reasoner', 'agy', null], ['codex-reviewer', 'agy', null],
    ['cli-worker', 'claude', null], ['cli-worker', undefined, null], ['worker', 'codex', null],
    ['constructor', 'codex', null], ['toString', 'codex', null], ['__proto__', 'agy', null],
  ]) {
    assert.strictEqual(effectiveRole(requested, cli), expected, `${requested} ${cli}`);
  }
});

test('the highest authority of each canonical Role agrees with the dispatch contract', () => {
  assert.deepStrictEqual({ ...ROLE_AUTHORITY }, { ...constant('scripts/lib/dispatch-contract.js', 'MAX_AUTHORITY') });
});

const worker = (source) => source.clis.codex.roles['cli-worker'];
const agyWorker = (source) => source.clis.agy.roles['cli-worker'];
const REFUSED = [
  ['another schema', (s) => { s.schema = 'dhpk.cli.registry.v2'; }, 'schema'],
  ['an unknown top field', (s) => { s.extra = 1; }, 'extra'],
  ['a missing top field', (s) => { delete s.clis; }, 'clis'],
  ['an unknown CLI field', (s) => { s.clis.agy.executable = 'agy'; }, 'clis.agy.executable'],
  ['a missing CLI field', (s) => { delete s.clis.agy.transport; }, 'clis.agy.transport'],
  ['an unknown role field', (s) => { worker(s).prompt = 'x'; }, 'clis.codex.roles.cli-worker.prompt'],
  ['a missing role field', (s) => { delete worker(s).timeout_key; }, 'clis.codex.roles.cli-worker.timeout_key'],
  ['a CLI name with another character', (s) => { s.clis.Agy = s.clis.agy; delete s.clis.agy; }, 'clis.Agy'],
  ['a role name with another character', (s) => { s.clis.agy.roles.agy_worker = agyWorker(s); }, 'clis.agy.roles.agy_worker'],
  ['a role name with another Role in a second CLI', (s) => {
    s.clis.agy.roles['cli-reasoner'] = { ...worker(s), timeout_key: 'other_timeout_secs' };
  }, 'clis.agy.roles.cli-reasoner.role'],
  ['a role that is not a canonical Role', (s) => { worker(s).role = 'constructor'; }, 'clis.codex.roles.cli-worker.role'],
  ['a role in a list', (s) => { worker(s).role = ['worker']; }, 'clis.codex.roles.cli-worker.role'],
  ['an authority that is not the highest of the Role', (s) => { worker(s).authority = 'read-only'; }, 'clis.codex.roles.cli-worker.authority'],
  ['a time-out key in two roles', (s) => { agyWorker(s).timeout_key = worker(s).timeout_key; }, 'clis.agy.roles.cli-worker.timeout_key'],
  ['missing aliases', (s) => { delete s.aliases; }, 'aliases'],
  ['aliases that are not an object', (s) => { s.aliases = []; }, 'aliases'],
  ['an alias name with another character', (s) => { s.aliases.Agy = s.aliases['agy-worker']; }, 'aliases.Agy'],
  ['an alias that is not an object', (s) => { s.aliases['agy-worker'] = 'cli-worker'; }, 'aliases.agy-worker'],
  ['an unknown alias field', (s) => { s.aliases['agy-worker'].extra = 1; }, 'aliases.agy-worker.extra'],
  ['a missing alias field', (s) => { delete s.aliases['agy-worker'].role; }, 'aliases.agy-worker.role'],
  ['an alias of an unknown CLI', (s) => { s.aliases['agy-worker'].cli = 'constructor'; }, 'aliases.agy-worker.cli'],
  ['an alias of a CLI in a list', (s) => { s.aliases['agy-worker'].cli = ['agy']; }, 'aliases.agy-worker.cli'],
  ['an alias of a role that the CLI lacks', (s) => { s.aliases['agy-worker'].role = 'cli-reasoner'; }, 'aliases.agy-worker.role'],
  ['an alias of a role in a list', (s) => { s.aliases['agy-worker'].role = ['cli-worker']; }, 'aliases.agy-worker.role'],
  ['an alias that is also a role name', (s) => { s.aliases['cli-reasoner'] = s.aliases['codex-worker']; }, 'aliases.cli-reasoner'],
  ['a shared key without a default', (s) => { delete s.clis.codex.default_timeout_secs; }, 'clis.codex.default_timeout_secs'],
  ['a default without a shared key', (s) => { delete s.clis.codex.shared_timeout_key; }, 'clis.codex.shared_timeout_key'],
  ['a model rule that is not a boolean', (s) => { s.clis.agy.model_required = 'false'; }, 'clis.agy.model_required'],
  ['a default that is not a number of seconds', (s) => { s.clis.codex.default_timeout_secs = -1; }, 'clis.codex.default_timeout_secs'],
  ['a transport that is not text', (s) => { s.clis.agy.transport = ''; }, 'clis.agy.transport'],
  ['roles that are not an object', (s) => { s.clis.agy.roles = []; }, 'clis.agy.roles'],
];

test('the check accepts the registry of this package', () => {
  assert.doesNotThrow(() => checkRegistry(registry()));
});

test('the check refuses each bad registry and names the field', () => {
  for (const [label, change, field] of REFUSED) {
    const source = registry();
    change(source);
    assert.throws(() => checkRegistry(source), (error) => error.message.startsWith(`CLI registry: ${field} `), label);
  }
});

test('an absent file and a file that is not JSON stop the load', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-registry-'));
  try {
    const absent = path.join(directory, 'absent.json');
    assert.throws(() => loadRegistry(absent), /absent\.json/);
    const broken = path.join(directory, 'broken.json');
    fs.writeFileSync(broken, '{');
    assert.throws(() => loadRegistry(broken), SyntaxError);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a package without a usable registry stops each entry point, and the hook does not block', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-registry-package-'));
  try {
    for (const directory of ['scripts', 'manifests']) {
      fs.cpSync(path.join(ROOT, directory), path.join(root, directory), { recursive: true });
    }
    const file = path.join(root, 'manifests', 'cli-registry.json');
    const entries = [
      ['scripts/cli-dispatch/dispatch-runtime/launch-cli-dispatch.js', ['--help']],
      ['scripts/fast-worker-selector.js', []],
      ['scripts/hooks/cli-receipt-gate.js', []],
    ];
    for (const [state, content, message] of [
      ['absent', null, /cli-registry\.json/],
      ['invalid', JSON.stringify({ ...registry(), schema: 'other' }), /CLI registry: schema /],
    ]) {
      if (content === null) fs.rmSync(file);
      else fs.writeFileSync(file, content);
      for (const [entry, args] of entries) {
        const result = spawnSync(process.execPath, [path.join(root, entry), ...args], { input: '{}', encoding: 'utf8' });
        assert.strictEqual(result.status, 1, `${state} ${entry}: ${result.stderr}`);
        assert.match(result.stderr, message, `${state} ${entry}`);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('cli-registry');
