'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { verify } = require('./fixtures/flow-drive-comparison/oracle');
const oracle = require('./_lib/flow-drive-published-files');
const { SCHEMA, createFlowHandoff, validateFlowHandoff } = require('../scripts/lib/flow-handoff-contract');

// --- handoff contract ---

test('creates an immutable neutral handoff with bounded evidence', () => {
  const result = createFlowHandoff({
    handoff_id: 'contract-test-handoff', owner: 'flow-drive', host: 'cursor', disposition: 'ready',
    evidence: [{ kind: 'route', state: 'available', detail: 'fixture' }], next_action: 'continue',
  });
  assert.strictEqual(result.schema, SCHEMA);
  assert.strictEqual(result.execution, 'not-started');
  assert.strictEqual(Object.isFrozen(result), true);
  assert.strictEqual(Object.isFrozen(result.evidence), true);
  assert.strictEqual(Object.isFrozen(result.evidence[0]), true);
  assert.throws(() => createFlowHandoff({ handoff_id: 'bad-host', owner: 'flow-guide', host: 'unknown', disposition: 'ready', next_action: 'stop' }), /host/i);
  assert.throws(() => createFlowHandoff({ handoff_id: 'bad-evidence', owner: 'flow-guide', host: 'cursor', disposition: 'ready', evidence: [{ kind: 'route', state: 'guessed', detail: 'fixture' }], next_action: 'stop' }), /state/i);
});

test('preserves CLI reasoning efforts in neutral handoff targets', () => {
  for (const effort of ['xhigh', 'ultra']) {
    const result = createFlowHandoff({
      handoff_id: `cli-${effort}`, owner: 'flow-drive', host: 'claude-code', disposition: 'ready',
      target: { provider: 'codex-cli', role: 'reasoner', effort, transport: 'local-cli' }, next_action: 'execute',
    });
    assert.strictEqual(result.target.effort, effort);
    assert.doesNotThrow(() => validateFlowHandoff(result));
  }
});

test('rejects unsupported target evidence and execution claims', () => {
  assert.throws(() => createFlowHandoff({ handoff_id: 'bad', owner: 'flow-guide', host: 'cursor', disposition: 'ready', target: { provider: 'codex-cli', argv: ['codex'] }, next_action: 'stop' }), /unsupported/i);
  assert.throws(() => validateFlowHandoff({ handoff_id: 'bad', owner: 'flow-guide', host: 'cursor', disposition: 'ready', execution: 'SUCCEEDED', next_action: 'stop' }), /execution/i);
  assert.throws(() => createFlowHandoff({ handoff_id: 'bad-evidence-field', owner: 'flow-guide', host: 'cursor', disposition: 'ready', evidence: [{ kind: 'route', state: 'available', detail: 'fixture', command: 'run' }], next_action: 'stop' }), /unsupported fields/i);
});

test('keeps canonical Role, Effort, and Transport fields separate in a handoff target', () => {
  const result = createFlowHandoff({
    handoff_id: 'contract-target', owner: 'flow-drive', host: 'codex-cli', disposition: 'ready',
    target: { provider: 'codex-cli', model: 'sol5.6', role: 'reasoner', effort: 'high', transport: 'local-cli' }, next_action: 'execute',
  });
  assert.strictEqual(result.target.role, 'reasoner');
  assert.strictEqual(result.target.provider, 'codex-cli');
  assert.strictEqual(result.target.model, 'sol5.6');
  assert.strictEqual(result.target.effort, 'high');
  assert.strictEqual(result.target.transport, 'local-cli');
  assert.strictEqual(Object.isFrozen(result.target), true);
  assert.doesNotThrow(() => validateFlowHandoff(result));
});

// Consolidated source suite: flow-contract.
{

  const fs = require('node:fs');
  const path = require('node:path');
  const { test, assert } = require('./_lib/tinytest');
  const {
    SCHEMA,
    createFlowHandoff,
    validateFlowHandoff,
  } = require('../scripts/lib/flow-handoff-contract');

  const ROOT = path.join(__dirname, '..');

  test('flow-guide adapts its closed route result into the shared handoff contract', () => {
    const route = require('../skills/flow-guide/scripts/route-result').createRouteResult({
      host: 'cursor', argv: ['--go', 'implement', 'the', 'confirmed', 'change'],
      observed: { invocationClasses: { 'flow-drive': 'explicit-only' } },
    });
    const handoff = require('../skills/flow-guide/scripts/route-result').createRouteHandoff(route);
    assert.strictEqual(handoff.schema, SCHEMA);
    assert.strictEqual(handoff.owner, route.target.id);
    assert.strictEqual(handoff.host, route.host);
    assert.strictEqual(handoff.disposition, route.disposition);
    assert.deepStrictEqual(handoff.evidence, [{
      kind: 'route-availability',
      state: route.availability,
      detail: route.requiredEvidence[0],
    }]);
    assert.strictEqual(handoff.next_action, route.nextAction);
    assert.strictEqual(handoff.execution, 'not-started');
  });

  test('flow-guide route contract accepts each supported Host identity', () => {
    const { createRouteResult } = require('../skills/flow-guide/scripts/route-result');
    for (const host of ['claude-code', 'codex-cli', 'agy', 'cursor']) {
      const result = createRouteResult({ host, argv: ['inspect', 'the', 'route'] });
      assert.strictEqual(result.host, host);
    }
  });

}

// Flow Drive's invocation parser is retired. Keep the shared Flow Guide
// route-availability contract at its public result seam.
{
  const { test, assert } = require('./_lib/tinytest');
  const { createRouteResult } = require('../skills/flow-guide/scripts/route-result');

  test('flow-guide route --go fails closed when target availability is not configured', () => {
    const result = createRouteResult({
      host: 'claude',
      argv: ['--go', 'fix', 'the', 'checkout', 'bug'],
    });

    assert.strictEqual(result.availability, 'not-configured');
    assert.strictEqual(result.disposition, 'blocked');
    assert.match(result.nextAction, /availability|evidence|verify/i);
  });
}

// Consolidated source suite: flow-guide-ownership.
{

  // RED acceptance contracts for the Flow ownership cutover.  The tests keep
  // routing at its public parser/result seam and use the canonical Markdown only
  // for ownership and mode-boundary checks.

  const fs = require('node:fs');
  const path = require('node:path');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');
  const GUIDE = path.join(ROOT, 'skills', 'flow-guide');
  const DRIVE = path.join(ROOT, 'skills', 'flow-drive');
  const ROUTER = path.join(GUIDE, 'scripts', 'route-result.js');

  function read(relative) {
    return fs.readFileSync(path.join(ROOT, relative), 'utf8');
  }

  function routeApi() {
    assert.ok(
      fs.existsSync(ROUTER),
      'RED: flow-guide must own skills/flow-guide/scripts/route-result.js; routing still belongs to the retired flow-drive path',
    );
    const api = require(ROUTER);
    for (const name of ['parseInvocationContext', 'createRouteResult', 'validateRouteResult']) {
      assert.strictEqual(typeof api[name], 'function', `${name} must remain a public route-result seam`);
    }
    return api;
  }

  function route(input) {
    const api = routeApi();
    return api.createRouteResult(input);
  }

  function resultKeys(result) {
    return Object.keys(result).sort();
  }

  test('routing artifacts belong to flow-guide and the former flow-drive owner is gone', () => {
    assert.ok(fs.existsSync(path.join(GUIDE, 'SKILL.md')), 'flow-guide canonical package must exist');
    assert.ok(fs.existsSync(path.join(GUIDE, 'references', 'route-table.json')),
      'flow-guide must own the deterministic route table');
    assert.ok(fs.existsSync(path.join(GUIDE, 'references', 'route-result.schema.json')),
      'flow-guide must own the route-result schema');
    assert.strictEqual(fs.existsSync(path.join(DRIVE, 'scripts', 'route-result.js')), false,
      'flow-drive must not retain the routing implementation');
    assert.strictEqual(fs.existsSync(path.join(DRIVE, 'references', 'route-table.json')), false,
      'flow-drive must not retain a second route table');
  });

  test('flow-guide publishes supported action argument metadata', () => {
    const skill = read('skills/flow-guide/SKILL.md');
    const frontmatter = skill.match(/^argument-hint:\s*["']?([^"'\n]+)["']?\s*$/m);
    assert.ok(frontmatter, 'flow-guide must publish an argument hint');
    const alternatives = frontmatter[1].match(/^<([^>]+)>/)?.[1].split('|');
    assert.deepStrictEqual(alternatives, ['help', 'route', 'rules', 'next', 'close']);
  });

  test('route result v3 has a closed terminal shape with only a go option', () => {
    const result = route({ host: 'claude', argv: ['trace', 'this', 'module'] });
    assert.deepStrictEqual(resultKeys(result), [
      'action', 'availability', 'cleanedQuery', 'diagnostics', 'disposition',
      'host', 'nextAction', 'options', 'requiredEvidence', 'schema', 'target',
    ]);
    assert.strictEqual(result.schema, 'dhpk.route-result.v3');
    assert.strictEqual(result.action, 'route');
    assert.deepStrictEqual(Object.keys(result.options).sort(), ['go']);
    assert.strictEqual(result.options.go, false);
    assert.ok(Array.isArray(result.diagnostics));
    assert.ok(result.diagnostics.every((item) => typeof item === 'string'));
    assert.ok(Array.isArray(result.requiredEvidence));
    assert.ok(result.requiredEvidence.every((item) => typeof item === 'string'));
    assert.strictEqual(typeof result.nextAction, 'string');
    assert.ok(['available', 'unavailable', 'not-configured'].includes(result.availability));
    assert.ok(['advice', 'ready', 'explicit-required', 'blocked', 'unavailable'].includes(result.disposition));
    assert.ok(Object.isFrozen(result));
    assert.ok(Object.isFrozen(result.options));
  });

  test('route without --go is read-only advice and preserves the cleaned task text', () => {
    const result = route({ host: 'claude', argv: ['review', 'this', 'change'] });
    assert.strictEqual(result.options.go, false);
    assert.strictEqual(result.disposition, 'advice');
    assert.strictEqual(result.cleanedQuery, 'review this change');
    assert.ok(result.target === null || typeof result.target === 'object');
  });

  test('route --go can produce one bounded handoff only for an implicit-eligible target', () => {
    const api = routeApi();
    const result = api.createRouteResult({
      host: 'claude',
      argv: ['--go', 'trace', 'how', 'this', 'code', 'works'],
      observed: {
        invocationClasses: { 'code-trace': 'implicit-eligible' },
        published: ['code-trace'],
        discovered: ['code-trace'],
      },
    });
    assert.strictEqual(result.options.go, true);
    assert.ok(result.target, 'the fixture query must resolve a distinct trace owner');
    assert.strictEqual(result.target.invocationClass, 'implicit-eligible');
    assert.strictEqual(result.disposition, 'ready');
    assert.ok(result.target.command.startsWith('$'), 'handoff must carry an exact callable command');
  });

  test('route --go refuses an explicit-only implementation target without invoking it', () => {
    const api = routeApi();
    const result = api.createRouteResult({
      host: 'claude',
      argv: ['--go', 'implement', 'the', 'confirmed', 'OpenSpec', 'change'],
      observed: { invocationClasses: { 'flow-drive': 'explicit-only' } },
    });
    assert.strictEqual(result.options.go, true);
    assert.ok(result.target, 'implementation query must resolve flow-drive');
    assert.strictEqual(result.target.id, 'flow-drive');
    assert.strictEqual(result.target.invocationClass, 'explicit-only');
    assert.strictEqual(result.disposition, 'explicit-required');
    assert.match(result.target.command, /\$flow-drive\s+<[^>]*(?:spec|change)/i);
    assert.ok(result.diagnostics.some((item) => /explicit|required|human/i.test(item)));
  });

  test('retired route flags fail closed instead of recreating v2 options', () => {
    const api = routeApi();
    for (const args of [
      ['--route-only', 'task'],
      ['--execute-explicit', 'task'],
      ['--openspec', 'task'],
      ['--opsx', 'task'],
    ]) {
      const result = api.parseInvocationContext(args, { host: 'claude' });
      assert.strictEqual(result.schema, 'dhpk.route-result.v3');
      assert.deepStrictEqual(Object.keys(result.options).sort(), ['go']);
      assert.strictEqual(result.options.go, false);
      assert.ok(result.diagnostics.some((item) => /removed|retired|unsupported|--go|flow-guide/i.test(item)),
        `expected a closed diagnostic for ${args[0]}`);
    }
  });

  test('route-result validation rejects unknown fields and non-v3 schemas', () => {
    const api = routeApi();
    const result = api.createRouteResult({ host: 'claude', argv: ['trace', 'code'] });
    assert.doesNotThrow(() => api.validateRouteResult(result));
    assert.throws(
      () => api.validateRouteResult({ ...result, backendSelection: null }),
      /unknown|additional|backendSelection/i,
    );
    assert.throws(
      () => api.validateRouteResult({ ...result, schema: 'dhpk.route-result.v2' }),
      /schema|v3/i,
    );
  });
}

// Consolidated source suite: flow-guide-usage-help.
{

  // RED contracts for progressive, read-only Codex usage discovery through the
  // flow-guide help card.  The helper is intentionally tested as a process
  // boundary so a passing result proves the same generated catalog a user sees.

  const fs = require('node:fs');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');
  const CARD = path.join(ROOT, 'skills', 'flow-guide', 'scripts', 'usage-card.js');
  const CATALOG = path.join(ROOT, 'skills', 'flow-guide', 'references', 'codex-usage-catalog.json');

  function runHelp(args = []) {
    assert.ok(
      fs.existsSync(CARD),
      'RED: skills/flow-guide/scripts/usage-card.js is absent; progressive help is not implemented',
    );
    return spawnSync(process.execPath, [CARD, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15000,
    });
  }

  function output(result) {
    return `${result.stdout || ''}${result.stderr || ''}`;
  }

  function jsonHelp(args = []) {
    const result = runHelp(['--json', ...args]);
    assert.strictEqual(result.status, 0, output(result));
    try {
      return JSON.parse(result.stdout);
    } catch (error) {
      assert.fail(`help --json must emit one JSON value: ${error.message}\n${output(result)}`);
    }
  }

  test('generated usage catalog exists under the flow-guide owner', () => {
    assert.ok(fs.existsSync(CATALOG),
      'RED: flow-guide references/codex-usage-catalog.json is absent; generated usage catalog is not available');
    const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
    assert.strictEqual(catalog.schema, 'dhpk.skill-usage-catalog.v1');
    assert.ok(Array.isArray(catalog.entries), 'generated usage catalog must expose entries');
    assert.ok(catalog.entries.length > 0, 'generated usage catalog must not be empty');
  });

  test('$flow-guide help lists Codex-invokable public names in deterministic order', () => {
    const result = runHelp([]);
    assert.strictEqual(result.status, 0, output(result));
    const text = output(result);
    const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
    const expectedNames = catalog.entries
      .map((entry) => entry.name || entry.publicName)
      .filter((name) => typeof name === 'string')
      .sort((left, right) => left.localeCompare(right));
    assert.match(text, /flow-guide/i);
    assert.match(text, /flow-drive/i);
    assert.match(text, /git-smart-commit/i);
    assert.match(text, /(?:usage|available|codex)/i);

    const names = text.split(/\r?\n/)
      .map((line) => line.match(/^\s*-\s+([a-z][a-z0-9-]*):\s+/i))
      .filter(Boolean)
      .map((match) => match[1]);
    assert.deepStrictEqual(names, expectedNames,
      'help list must include every catalog public name exactly once in deterministic order');
    assert.doesNotMatch(text, /implementation dispatch|review-gate-mechanics|workflow-feature-delivery/i,
      'catalog listing must not load target procedural references');
  });

  test('$flow-guide help flow-drive returns only one explicit-only usage card', () => {
    const card = jsonHelp(['flow-drive']);
    const usage = card.usage || card.entry || card;
    const name = usage.publicName || usage.name || usage.id;
    assert.strictEqual(name, 'flow-drive');
    assert.strictEqual(usage.invocation_class || usage.invocationClass, 'explicit-only');
    assert.strictEqual(usage.effect_authority || usage.effectAuthority, 'workspace-write');
    assert.match(usage.syntax, /^\$flow-drive\b/);
    assert.ok(Array.isArray(usage.actions));
    assert.ok(Array.isArray(usage.options));
    assert.ok(Array.isArray(usage.examples));
    assert.ok(!('procedure' in usage), 'help cards must not carry target procedure prose');
    assert.ok(!('completion' in usage), 'help cards must not carry target completion procedure prose');
  });

  test('help JSON preserves one machine-readable action and option contract', () => {
    const card = jsonHelp(['git-smart-commit']);
    const usage = card.usage || card.entry || card;
    assert.strictEqual(usage.id, 'git-smart-commit');
    assert.strictEqual(usage.name, 'git-smart-commit');
    assert.match(usage.syntax, /^\$git-smart-commit\b/);
    for (const action of usage.actions || []) {
      assert.ok(action.id && action.summary && action.syntax && action.input_kind,
        'each help action must expose public grammar fields');
      assert.match(action.syntax, /^\$git-smart-commit\b/);
    }
    for (const option of usage.options || []) {
      assert.ok(option.id && option.syntax && option.value_kind && typeof option.required === 'boolean',
        'each help option must expose its grammar fields');
    }
  });

  test('unknown and known non-Codex help targets have distinct diagnostics', () => {
    const unknown = runHelp(['does-not-exist']);
    assert.notStrictEqual(unknown.status, 0);
    assert.match(output(unknown), /unknown-skill/i);

    const nonCodex = runHelp(['module-design']);
    assert.notStrictEqual(nonCodex.status, 0);
    assert.match(output(nonCodex), /not-codex-invokable/i);
    assert.doesNotMatch(output(nonCodex), /unknown-skill/i);
  });

  test('help is metadata-only and cannot turn flow-drive into an implicit invocation', () => {
    const result = runHelp(['flow-drive']);
    assert.strictEqual(result.status, 0, output(result));
    assert.match(output(result), /invocation: explicit-only/);
    assert.match(output(result), /direct invocation required; this help card is read-only/);

    // Exercise help with execution and target-procedure boundaries unavailable.
    // A description may say Execute without loading or starting its target.
    const guarded = spawnSync(process.execPath, ['-e', `
      const Module = require('node:module');
      const original = Module._load;
      Module._load = function (request, parent, ...args) {
        const name = request.replace(/^node:/, '');
        if (['child_process', 'worker_threads', 'http', 'https', 'net', 'tls'].includes(name)) {
          throw new Error('help crossed an execution or network boundary');
        }
        const resolved = Module._resolveFilename(request, parent);
        if (resolved.includes('/skills/flow-drive/')) throw new Error('help loaded its target procedure');
        return original.call(this, request, parent, ...args);
      };
      process.exitCode = require(process.argv[1]).run(['--json', 'flow-drive']);
    `, CARD], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(guarded.status, 0, output(guarded));
    const card = JSON.parse(guarded.stdout);
    assert.strictEqual(card.schema, 'dhpk.skill-usage-card.v1');
    assert.strictEqual(card.invocation_class, 'explicit-only');
    assert.deepStrictEqual(card.actions.map((action) => action.id), ['apply', 'help']);
    assert.strictEqual(card.actions[0].syntax, '$flow-drive <task-text|task-file|confirmed-spec-or-change-id>');
    assert.strictEqual(card.actions[1].syntax, '$flow-drive --help');
    assert.strictEqual(card.actions[1].effect_authority, 'read-only');
    for (const field of ['execution', 'acceptance', 'handoff', 'authorization', 'grants']) {
      assert.strictEqual(Object.hasOwn(card, field), false, `help must not produce ${field} evidence or authority`);
    }
  });
}

// --- drive comparison baseline ---

const FIXTURES = path.join(__dirname, 'fixtures', 'flow-drive-comparison');

function freshProject(task) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-flow-drive-eval-'));
  const source = path.join(FIXTURES, 'tasks', task, 'project');
  const project = path.join(root, 'project');
  fs.cpSync(source, project, { recursive: true });
  return { root, project };
}

function fixtureDigest(directory) {
  const entries = [];
  function visit(current, prefix = '') {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = path.posix.join(prefix, entry.name);
      const fullPath = path.join(current, entry.name);
      assert.ok(!entry.isSymbolicLink(), `fixture must not contain symlink ${relative}`);
      if (entry.isDirectory()) visit(fullPath, relative);
      else if (entry.isFile()) entries.push({ relative, bytes: fs.readFileSync(fullPath) });
      else assert.fail(`fixture contains non-regular entry ${relative}`);
    }
  }
  visit(directory);
  const hash = crypto.createHash('sha256');
  for (const entry of entries) hash.update(entry.relative).update('\0').update(entry.bytes).update('\0');
  return hash.digest('hex');
}

function fileDigest(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

test('receipt quantity fixture rejects the initial omission at its public module seam', () => {
  const fixture = freshProject('receipt-quantity');
  try {
    const result = verify('receipt-quantity', fixture.project);
    assert.strictEqual(result.status, 'FAIL');
    assert.deepStrictEqual(result.checks.map(({ id, status }) => [id, status]), [
      ['quantity-is-multiplied', 'FAIL'],
      ['empty-receipt-is-zero', 'PASS'],
    ]);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('receipt quantity oracle accepts an independent known-good example', () => {
  const fixture = freshProject('receipt-quantity');
  try {
    const reference = path.join(FIXTURES, 'reference-answers', 'receipt-quantity', 'src', 'receipt.js');
    fs.copyFileSync(reference, path.join(fixture.project, 'src', 'receipt.js'));
    const result = verify('receipt-quantity', fixture.project);
    assert.strictEqual(result.status, 'PASS');
    assert.ok(result.checks.every(({ status }) => status === 'PASS'));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('explicit-zero discount fixture rejects default fallback and preserves the omitted default', () => {
  const fixture = freshProject('discount-diagnosis');
  try {
    const result = verify('discount-diagnosis', fixture.project);
    assert.strictEqual(result.status, 'FAIL');
    assert.deepStrictEqual(result.checks.map(({ id, status }) => [id, status]), [
      ['explicit-zero-preserves-price', 'FAIL'],
      ['omitted-discount-uses-default', 'PASS'],
    ]);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('discount diagnosis oracle accepts an independent known-good example', () => {
  const fixture = freshProject('discount-diagnosis');
  try {
    const reference = path.join(FIXTURES, 'reference-answers', 'discount-diagnosis', 'src', 'discount.js');
    fs.copyFileSync(reference, path.join(fixture.project, 'src', 'discount.js'));
    const result = verify('discount-diagnosis', fixture.project);
    assert.strictEqual(result.status, 'PASS');
    assert.ok(result.checks.every(({ status }) => status === 'PASS'));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('status-filter fixture rejects missing paid and open filtering while retaining old output', () => {
  const fixture = freshProject('status-filter');
  try {
    const result = verify('status-filter', fixture.project);
    assert.strictEqual(result.status, 'FAIL');
    assert.deepStrictEqual(result.checks.map(({ id, status }) => [id, status]), [
      ['paid-status-filter', 'FAIL'],
      ['open-status-filter', 'FAIL'],
      ['no-filter-keeps-existing-output', 'PASS'],
      ['invalid-status-is-an-error', 'FAIL'],
    ]);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('status-filter oracle accepts an independent known-good CLI', () => {
  const fixture = freshProject('status-filter');
  try {
    const reference = path.join(FIXTURES, 'reference-answers', 'status-filter', 'src', 'cli.js');
    fs.copyFileSync(reference, path.join(fixture.project, 'src', 'cli.js'));
    const result = verify('status-filter', fixture.project);
    assert.strictEqual(result.status, 'PASS');
    assert.ok(result.checks.every(({ status }) => status === 'PASS'));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('comparison manifest pins task inputs, Host settings, and the one-time nine-cell budget', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'manifest.json'), 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'record.template.json'), 'utf8'));
  assert.strictEqual(manifest.schema, 'dhpk.flow-drive-comparison.v1');
  assert.deepStrictEqual(manifest.baseline, {
    dhpkVersion: 'v0.66.7',
    dhpkCommit: '5440dc516a7ffd0b52620546bb8f106210e79ce4',
    host: 'codex-cli',
    hostVersion: '0.163.0',
    provider: 'openai',
    model: 'gpt-6.1-sol',
    effort: 'medium',
    runtime: 'node v26.12.0',
  });
  assert.strictEqual(manifest.tasks.length, 3);
  assert.deepStrictEqual(manifest.conditions, [
    {
      id: 'native',
      skill: null,
      projectGuidance: 'No dhpk project instructions or installed skills; retain only the shared consumer instructions.',
    },
    {
      id: 'current',
      skill: 'Codex-materialized Flow Drive artifact from git archive 5440dc516a7ffd0b52620546bb8f106210e79ce4:plugins/dhpk/skills/flow-drive; install project-local at .agents/skills/flow-drive.',
    },
    {
      id: 'simplified',
      skill: 'Raw canonical Flow Drive directory from the completed #1111 integration commit:skills/flow-drive; install project-local at .agents/skills/flow-drive. Bind its final commit before the first comparison run.',
    },
  ]);
  assert.deepStrictEqual(manifest.protocol, {
    freshSessionPerCell: true,
    freshProjectCopyPerCell: true,
    sameConsumerInstructions: true,
    sameTaskPromptAcrossConditions: true,
    nativeHasDhpkProjectInjection: false,
    taskSessionCanReadDhpkCheckout: false,
    taskSessionCanReadSiblingPublicSkills: false,
    taskSessionCanReadOracleOrReferenceAnswers: false,
    taskSessionCanModifyOracleOrReferenceAnswers: false,
    maximumRuns: 9,
    maximumRunsPerCell: 1,
    automaticRetries: false,
    newPaidApi: false,
    providerSwitching: false,
  });
  assert.strictEqual(fileDigest(path.join(FIXTURES, 'oracle.js')), manifest.oracleSha256);
  for (const task of manifest.tasks) {
    assert.strictEqual(fixtureDigest(path.join(FIXTURES, 'tasks', task.id, 'project')), task.projectSha256, task.id);
    assert.strictEqual(fileDigest(path.join(FIXTURES, task.prompt)), task.promptSha256, `${task.id} prompt`);
    assert.strictEqual(fileDigest(path.join(FIXTURES, task.referenceAnswer)), task.referenceSha256, `${task.id} reference`);
    assert.deepStrictEqual(task.allowedEdits.length, 1, `${task.id} stays within its approved edit range`);
  }
  assert.strictEqual(record.limit.maxRuns, 9);
  assert.strictEqual(record.limit.maxRunsPerCell, 1);
  assert.strictEqual(record.limit.automaticRetries, false);
  assert.strictEqual(record.limit.newPaidApi, false);
  assert.strictEqual(record.cells.length, 9);
  assert.strictEqual(new Set(record.cells.map(({ id }) => id)).size, 9);
  assert.ok(record.cells.every((cell) => cell.status === 'NOT_RUN'));
  assert.strictEqual(new Set(record.cells.map(({ task }) => task)).size, 3);
  assert.strictEqual(new Set(record.cells.map(({ condition }) => condition)).size, 3);
  const expectedCells = manifest.tasks.flatMap((task) => manifest.conditions.map((condition) => `${task.id}/${condition.id}`)).sort();
  assert.deepStrictEqual(record.cells.map(({ id }) => id).sort(), expectedCells);
  for (const cell of record.cells) {
    const expectedArtifact = {
      native: 'none',
      current: 'codex-materialized:plugins/dhpk/skills/flow-drive',
      simplified: 'canonical:skills/flow-drive',
    }[cell.condition];
    assert.strictEqual(cell.skillArtifact, expectedArtifact, cell.id);
    const task = manifest.tasks.find(({ id }) => id === cell.task);
    assert.strictEqual(cell.fixtureSha256, task.projectSha256, cell.id);
  }
});

// --- drive published files ---

const ROOT = path.join(__dirname, '..');
const ORACLE_FILE = path.join(ROOT, oracle.FLOW_DRIVE_ORACLE_PATH);
const STAGE_TESTS = [
  'tests/flow-drive-plan-tickets.test.js',
  'tests/workflow-package-closure.test.js',
  'tests/verify-platform-packages.test.js',
];

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

test('the shared oracle loads and runs with zero require, filesystem, manifest, or generator access', () => {
  assert.strictEqual(oracle.FLOW_DRIVE_ORACLE_PATH, 'tests/_lib/flow-drive-published-files.js');
  assert.ok(fs.statSync(ORACLE_FILE).isFile(), 'FLOW_DRIVE_ORACLE_PATH must exist on disk');

  const source = fs.readFileSync(ORACLE_FILE, 'utf8');
  const codeOnly = stripComments(source);
  assert.doesNotMatch(codeOnly, /\brequire\s*\(/, 'oracle must not require any module');
  assert.doesNotMatch(codeOnly, /\bimport\b/, 'oracle must not use imports');
  assert.doesNotMatch(codeOnly, /\b(?:readFile|readdir|spawn|exec|distribution-inventory)\b/);

  const sandboxModule = { exports: {} };
  vm.runInNewContext(source, { module: sandboxModule, exports: sandboxModule.exports }, {
    filename: oracle.FLOW_DRIVE_ORACLE_PATH,
  });
  const isolated = sandboxModule.exports;
  const clone = (value) => JSON.parse(JSON.stringify(value));
  assert.deepStrictEqual(clone(isolated.FLOW_DRIVE_PUBLISHED_FILES), [...oracle.FLOW_DRIVE_PUBLISHED_FILES]);
  assert.deepStrictEqual(clone(isolated.projectSourceTree()), oracle.projectSourceTree());
  assert.deepStrictEqual(clone(isolated.projectPhysicalSkillTree()), oracle.projectPhysicalSkillTree());
  assert.deepStrictEqual(
    clone(isolated.projectBuiltPackage({ curatedChildren: ['php', 'swift'] })),
    oracle.projectBuiltPackage({ curatedChildren: ['php', 'swift'] }),
  );
  assert.deepStrictEqual(clone(isolated.projectCodexInstall()), oracle.projectCodexInstall());
});

test('FLOW_DRIVE_PUBLISHED_FILES is frozen, sorted, unique, and contains relative POSIX paths', () => {
  assert.strictEqual(Object.isFrozen(oracle.FLOW_DRIVE_PUBLISHED_FILES), true);
  assert.ok(oracle.FLOW_DRIVE_PUBLISHED_FILES.length > 0);
  const sortedUnique = [...new Set(oracle.FLOW_DRIVE_PUBLISHED_FILES)].sort();
  assert.deepStrictEqual([...oracle.FLOW_DRIVE_PUBLISHED_FILES], sortedUnique);
  for (const relative of oracle.FLOW_DRIVE_PUBLISHED_FILES) {
    assert.strictEqual(typeof relative, 'string');
    assert.ok(relative.length > 0);
    assert.ok(!relative.startsWith('/'), `must be relative: ${relative}`);
    assert.ok(!relative.includes('\\'), `must use POSIX separators: ${relative}`);
    assert.ok(!relative.split('/').includes('..'), `must not escape root: ${relative}`);
  }
});

test('stage projections exclude agents/ in built packages, merge curated children, and preserve Codex layout', () => {
  const expectedAll = [...oracle.FLOW_DRIVE_PUBLISHED_FILES].sort();
  assert.deepStrictEqual(oracle.projectSourceTree(), expectedAll);
  assert.deepStrictEqual(oracle.projectPhysicalSkillTree(), expectedAll);

  const built = oracle.projectBuiltPackage({ curatedChildren: ['swift', 'php'] });
  assert.deepStrictEqual(built.files, [
    'SKILL.md',
    'distribution.yaml',
    'references/migration.md',
    'references/production-diagnosability.md',
    'references/spec-delivery.md',
    'scripts/plan-tickets.js',
  ]);
  assert.deepStrictEqual(built.topLevelEntries, ['SKILL.md', 'distribution.yaml', 'references', 'scripts']);
  assert.deepStrictEqual(built.referenceEntries, [
    'migration.md',
    'php',
    'production-diagnosability.md',
    'spec-delivery.md',
    'swift',
  ]);

  const curatedOnlyRefs = oracle.projectBuiltPackage({
    curatedChildren: ['php'],
    files: ['SKILL.md', 'agents/openai.yaml'],
  });
  assert.deepStrictEqual(curatedOnlyRefs.topLevelEntries, ['SKILL.md', 'references']);
  assert.deepStrictEqual(curatedOnlyRefs.referenceEntries, ['php']);

  const noRefs = oracle.projectBuiltPackage({
    curatedChildren: [],
    files: ['SKILL.md', 'agents/openai.yaml'],
  });
  assert.deepStrictEqual(noRefs.topLevelEntries, ['SKILL.md']);
  assert.deepStrictEqual(noRefs.referenceEntries, []);

  const codex = oracle.projectCodexInstall();
  assert.deepStrictEqual(codex.files, expectedAll);
  assert.deepStrictEqual(codex.topLevelEntries, ['SKILL.md', 'agents', 'distribution.yaml', 'references', 'scripts']);
  assert.deepStrictEqual(codex.agentEntries, ['openai.yaml']);
  assert.deepStrictEqual(codex.referenceEntries, ['migration.md', 'production-diagnosability.md', 'spec-delivery.md']);
});

test('adding a reference diverges all four stage projections and assertion messages point to the shared oracle', () => {
  const withAddedRef = [...oracle.FLOW_DRIVE_PUBLISHED_FILES, 'references/new-guide.md'];
  assert.notDeepStrictEqual(oracle.projectSourceTree(withAddedRef), oracle.projectSourceTree());
  assert.notDeepStrictEqual(oracle.projectPhysicalSkillTree(withAddedRef), oracle.projectPhysicalSkillTree());
  assert.notDeepStrictEqual(
    oracle.projectBuiltPackage({ curatedChildren: ['php'], files: withAddedRef }).referenceEntries,
    oracle.projectBuiltPackage({ curatedChildren: ['php'] }).referenceEntries,
  );
  assert.notDeepStrictEqual(
    oracle.projectCodexInstall(withAddedRef).referenceEntries,
    oracle.projectCodexInstall().referenceEntries,
  );
  assert.match(oracle.flowDriveOracleMessage('built package references'), /tests\/_lib\/flow-drive-published-files\.js/);
});

test('all stage tests consume the shared oracle without hard-coding the file list', () => {
  for (const relativePath of STAGE_TESTS) {
    const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
    assert.match(source, /require\(['"]\.\/_lib\/flow-drive-published-files['"]\)/, `${relativePath} must import the shared oracle`);
    assert.match(source, /\bflowDriveOracleMessage\b/, `${relativePath} must point failures at the shared oracle`);
    assert.doesNotMatch(source, /production-diagnosability\.md/, `${relativePath} must not hard-code Flow Drive published files`);
  }
});

run('flow-handoff-contract');
