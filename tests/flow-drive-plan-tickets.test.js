'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { withIsolatedSkill } = require('./_lib/skill-directory-isolation');
const { projectSourceTree, flowDriveOracleMessage } = require('./_lib/flow-drive-published-files');
const { validatePortableSkillMetadata } = require('../scripts/lib/portable-skill-metadata');
const { extractMetadata } = require('../scripts/ci/_lib/frontmatter');

// --- plan tickets ---

// Contract tests for skills/flow-drive/scripts/plan-tickets.js (read-only ticket planner).

const SCRIPT = path.join(__dirname, '..', 'skills', 'flow-drive', 'scripts', 'plan-tickets.js');

function runCli(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { json = null; }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
}

function withTmp(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-drive-plan-tickets-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function snapshot(dir) {
  const out = {};
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
}

// Local ticket with front matter. o.fm = blocked_by ids, o.body = extra body text.
function ticket(id, o = {}) {
  return [
    '---',
    `id: ${id}`,
    `title: T${id}`,
    o.status ? `status: ${o.status}` : null,
    o.labels ? `labels: [${o.labels.join(', ')}]` : null,
    o.fm ? `blocked_by: [${o.fm.join(', ')}]` : null,
    '---',
    '',
    `# ${id}: T${id}`,
    '',
    o.body || '',
    '',
  ].filter(line => line !== null).join('\n');
}

function localTree(root, specs) {
  const files = {};
  for (const [id, o] of Object.entries(specs)) files[`mvp/issues/${id.padStart(2, '0')}-t${id}.md`] = ticket(id, o);
  writeTree(root, files);
  return path.join(root, 'mvp', 'issues');
}

const ids = list => list.map(t => t.id);
const kinds = json => json.errors.map(e => e.kind);

test('plan-tickets local: waves follow dependencies in ascending order', () => withTmp(root => {
  const dir = localTree(root, { 1: {}, 2: { fm: [1] }, 3: { fm: [1] }, 4: { fm: [2, 3] } });
  const r = runCli(['--issues', dir]);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.json.schema, 'dhpk.ticket-plan.v1');
  assert.strictEqual(r.json.source, 'local');
  assert.strictEqual(r.json.status, 'ready');
  assert.deepStrictEqual(r.json.groups, [['1'], ['2', '3'], ['4']]);
  assert.deepStrictEqual(ids(r.json.tickets), ['1', '2', '3', '4']);
  assert.deepStrictEqual(r.json.tickets[3].blockedBy, ['2', '3']);
}));

test('plan-tickets local: more than three independent tickets are cut into chunks of three', () => withTmp(root => {
  const dir = localTree(root, { 1: {}, 2: {}, 3: {}, 4: {}, 5: {} });
  const r = runCli(['--issues', dir]);
  assert.deepStrictEqual(r.json.groups, [['1', '2', '3'], ['4', '5']]);
}));

const FAILURES = {
  'missing blocker': [{ 1: { fm: [9] }, 2: {} }, 'missing-blocker'],
  cycle: [{ 1: { fm: [2] }, 2: { fm: [1] } }, 'cycle'],
  conflict: [{ 1: {}, 2: { fm: [1], body: '**Blocked by:** none' } }, 'blocker-conflict'],
};
for (const [name, [specs, kind]] of Object.entries(FAILURES)) {
  test(`plan-tickets local: ${name} blocks with exit 2 and leaves the tree byte-identical`, () => withTmp(root => {
    const dir = localTree(root, specs);
    const before = snapshot(root);
    const r = runCli(['--issues', dir]);
    assert.strictEqual(r.code, 2);
    assert.strictEqual(r.json.status, 'blocked');
    assert.ok(kinds(r.json).includes(kind), r.out);
    assert.deepStrictEqual([r.json.groups, r.json.tickets, r.json.held], [[], [], []]);
    assert.deepStrictEqual(snapshot(root), before);
  }));
}

test('plan-tickets local: cycle message lists the ids and all errors are collected', () => withTmp(root => {
  const dir = localTree(root, { 1: { fm: [2] }, 2: { fm: [1] }, 3: { fm: [9] } });
  const r = runCli(['--issues', dir]);
  const cycle = r.json.errors.find(e => e.kind === 'cycle');
  assert.ok(cycle.message.includes('1') && cycle.message.includes('2'));
  assert.ok(kinds(r.json).includes('missing-blocker'));
}));

test('plan-tickets local: held ticket holds its dependants while others proceed', () => withTmp(root => {
  const dir = localTree(root, { 1: { labels: ['needs-decision'] }, 2: { fm: [1] }, 3: {}, 4: {}, 5: { status: 'wontfix' } });
  const r = runCli(['--issues', dir]);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.json.status, 'ready');
  assert.deepStrictEqual(r.json.groups, [['3', '4']]);
  const held = Object.fromEntries(r.json.held.map(h => [h.id, h.reason]));
  assert.ok(held['1'].includes('needs-decision'));
  assert.strictEqual(held['2'], 'waits on 1');
  assert.ok(held['5'].includes('wontfix'));
}));

test('plan-tickets local: other-effort blocker open holds, closed releases, and --only rejects open', () => withTmp(root => {
  const other = status => ({ 'other/issues/10-x.md': ticket(10, { status }) });
  writeTree(root, other('open'));
  const dir = localTree(root, { 1: { fm: ['other/10'] }, 2: {} });
  let r = runCli(['--issues', dir]);
  assert.deepStrictEqual(r.json.held, [{ id: '1', reason: 'waits on other/10' }]);
  assert.deepStrictEqual(r.json.groups, [['2']]);
  r = runCli(['--issues', dir, '--only', '1']);
  assert.strictEqual(r.code, 2);
  assert.ok(kinds(r.json).includes('unfinished-blocker'));
  writeTree(root, other('closed'));
  r = runCli(['--issues', dir]);
  assert.deepStrictEqual(r.json.held, []);
  assert.deepStrictEqual(r.json.groups, [['1', '2']]);
  assert.deepStrictEqual(r.json.tickets[0].blockedBy, []);
}));

function subsetTree(root) {
  return localTree(root, { 44: { status: 'closed' }, 45: { fm: [44] }, 46: { fm: [45] }, 47: { fm: [45] } });
}

test('plan-tickets local: subset 45,46,47 with 44 done runs 45 then 46 and 47', () => withTmp(root => {
  const r = runCli(['--issues', subsetTree(root), '--only', '45,46,47']);
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(r.json.groups, [['45'], ['46', '47']]);
  assert.deepStrictEqual(r.json.notRequested, []);
}));

test('plan-tickets local: subset 46 alone reports the unfinished blocker 45', () => withTmp(root => {
  const r = runCli(['--issues', subsetTree(root), '--only', '46']);
  assert.strictEqual(r.code, 2);
  const e = r.json.errors.find(x => x.kind === 'unfinished-blocker');
  assert.strictEqual(e.ticket, '46');
  assert.ok(e.message.includes('45'));
  assert.deepStrictEqual(r.json.notRequested, ['45', '47']);
}));

test('plan-tickets local: done requested ticket is listed under done and skipped', () => withTmp(root => {
  const r = runCli(['--issues', subsetTree(root), '--only', '44,45']);
  assert.deepStrictEqual(r.json.done, ['44']);
  assert.deepStrictEqual(r.json.groups, [['45']]);
  assert.strictEqual(r.json.status, 'single-task');
}));

test('plan-tickets local: unknown --only id is a missing-ticket error', () => withTmp(root => {
  const r = runCli(['--issues', subsetTree(root), '--only', '45,99']);
  assert.strictEqual(r.code, 2);
  assert.strictEqual(r.json.errors.find(e => e.kind === 'missing-ticket').ticket, '99');
}));

test('plan-tickets local: one open ticket and an empty directory are single-task', () => withTmp(root => {
  let r = runCli(['--issues', localTree(root, { 1: {} })]);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.json.status, 'single-task');
  assert.deepStrictEqual(r.json.groups, [['1']]);
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  r = runCli(['--issues', empty]);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.json.status, 'single-task');
  assert.deepStrictEqual([r.json.groups, r.json.tickets, r.json.held, r.json.done, r.json.errors], [[], [], [], [], []]);
}));

test('plan-tickets local: Blocked-by body lines use only the leading id of each segment', () => withTmp(root => {
  writeTree(root, { 'nextgen-mvp/issues/10-poc.md': ticket(10, { status: 'closed' }) });
  const dir = localTree(root, {
    4: {}, 18: {}, 35: {}, 67: {},
    70: { body: '**Blocked by:** 18 主管單次授權；35 Payment 模型與混合付款；nextgen-mvp #10 POS 終端硬體可行性 PoC' },
    71: { body: '**Blocked by:** 04 部署管線；67 Console 異常頁（業主 2026-12-12 決定，#68 綠界測試環境）' },
    72: { body: '**Blocked by:** None (can start immediately)' },
  });
  const r = runCli(['--issues', dir]);
  assert.strictEqual(r.code, 0, r.out);
  const by = Object.fromEntries(r.json.tickets.map(t => [t.id, t.blockedBy]));
  assert.deepStrictEqual(by['70'], ['18', '35']);
  assert.deepStrictEqual(by['71'], ['4', '67']);
  assert.deepStrictEqual(by['72'], []);
}));

test('plan-tickets local: front matter list form, quotes, comments and plain status lines parse', () => withTmp(root => {
  writeTree(root, {
    'mvp/issues/01-a.md': '---\ntitle: A\n---\n\nstatus: Done\n',
    'mvp/issues/02-b.md': '---\ntitle: B\nlabels:\n  - bug\nblocked_by:\n  - "1"   # finished\n  - 3\n---\n\nbody\n',
    'mvp/issues/03-c.md': '# C heading\n\nBlocked by: none\n',
  });
  const r = runCli(['--issues', path.join(root, 'mvp', 'issues')]);
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.json.done, ['1']);
  assert.deepStrictEqual(r.json.groups, [['3'], ['2']]);
  assert.strictEqual(r.json.tickets[0].title, 'C heading');
  assert.deepStrictEqual(r.json.tickets[1].blockedBy, ['3']);
}));

test('plan-tickets local: Blocked-by text inside fenced code is ignored', () => withTmp(root => {
  const body = '```\n**Blocked by:** 99 example\n```';
  const r = runCli(['--issues', localTree(root, { 1: { body }, 2: {} })]);
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.json.groups, [['1', '2']]);
}));

test('plan-tickets local: duplicate ids and unparseable Blocked-by text are invalid-ticket', () => withTmp(root => {
  const dir = localTree(root, { 1: {}, 2: { body: '**Blocked by:** waiting for legal' } });
  writeTree(root, { 'mvp/issues/01-dup.md': ticket(1) });
  const r = runCli(['--issues', dir]);
  assert.strictEqual(r.code, 2);
  assert.ok(r.json.errors.filter(e => e.kind === 'invalid-ticket').length >= 2, r.out);
}));

test('plan-tickets local: path-like effort is never read', () => withTmp(root => {
  writeTree(root, { 'x/issues/1-s.md': ticket(1, { status: 'closed' }) });
  for (const spec of [{ body: '**Blocked by:** ../x/1' }, { fm: ["'../x/1'"] }]) {
    const dir = localTree(root, { 5: spec, 6: {} });
    const r = runCli(['--issues', dir]);
    assert.strictEqual(r.code, 2, r.out);
    assert.ok(kinds(r.json).some(k => k === 'invalid-ticket' || k === 'missing-blocker'));
  }
}));

test('plan-tickets local: front matter that never closes is invalid-ticket', () => withTmp(root => {
  writeTree(root, { 'mvp/issues/01-a.md': '---\ntitle: A\nblocked_by: [9]\n\nbody without a closing fence\n' });
  const r = runCli(['--issues', path.join(root, 'mvp', 'issues')]);
  assert.strictEqual(r.code, 2);
  assert.strictEqual(r.json.errors[0].kind, 'invalid-ticket');
  assert.strictEqual(r.json.errors[0].ticket, '1');
}));

test('plan-tickets local: Blocked-by list items and heading sections yield leading ids', () => withTmp(root => {
  const dir = localTree(root, {
    1: {}, 2: {}, 12: {}, 13: {},
    3: { body: '**Blocked by:**\n\n- 1 first\n- [ ] #12 title\n- [x] 13 done title\n\nother text' },
    4: { body: '## Blocked by\n\n- 2 x\n13 plain line\n\n## Next\n- 99 ignored' },
    5: { body: '## Blocked by\n\n- none\n' },
    6: { body: '## Blocked by\n\n- waiting for legal\n' },
  });
  const r = runCli(['--issues', dir]);
  assert.strictEqual(r.code, 2);
  assert.deepStrictEqual(r.json.errors.map(e => [e.kind, e.ticket]), [['invalid-ticket', '6']]);
  const ok = runCli(['--issues', dir, '--only', '1,2,12,13,3,4,5']);
  const by = Object.fromEntries(ok.json.tickets.map(t => [t.id, t.blockedBy]));
  assert.deepStrictEqual(by['3'], ['1', '12', '13']);
  assert.deepStrictEqual(by['4'], ['2', '13']);
  assert.deepStrictEqual(by['5'], []);
}));

test('plan-tickets local: only the first status word decides done', () => withTmp(root => {
  const dir = localTree(root, { 1: { status: 'not done' }, 2: { status: 'not completed' }, 3: { status: 'closed (2026-12-01)' } });
  const r = runCli(['--issues', dir]);
  assert.deepStrictEqual(r.json.done, ['3']);
  assert.deepStrictEqual(r.json.groups, [['1', '2']]);
}));

test('plan-tickets github: list items after an empty Blocked-by line, plain section lines and null body', () => withTmp(root => {
  const r = ghRun(root, {
    tickets: [
      gh(1), gh(2), gh(3), gh(4, { body: null }),
      gh(5, { body: 'Blocked by:\n\n- #1 first\n- [ ] #2 second\n' }),
      gh(6, { body: '## Blocked by\n\n#3 plain line\n- none\n' }),
      gh(7, { body: '## Blocked by\n\nsome words\n' }),
    ],
    related: [],
  });
  assert.strictEqual(r.code, 2);
  assert.deepStrictEqual(r.json.errors.map(e => [e.kind, e.ticket]), [['invalid-ticket', '7']]);
  const ok = ghRun(root, { tickets: [gh(1), gh(2), gh(3), gh(4, { body: null }), gh(5, { body: 'Blocked by:\n- #1 first\n- [ ] #2 second' }), gh(6, { body: '## Blocked by\n\n#3 plain line\n- none' })], related: [] });
  assert.strictEqual(ok.code, 0, ok.out);
  const by = Object.fromEntries(ok.json.tickets.map(t => [t.id, t.blockedBy]));
  assert.deepStrictEqual(by['5'], ['1', '2']);
  assert.deepStrictEqual(by['6'], ['3']);
}));

test('plan-tickets openspec: a checked task outside a numbered section is ignored', () => withTmp(root => {
  writeTree(root, { 'tasks.md': '- [x] stray done\n\n## 1. A\n- [ ] x\n\n## Notes\n- [x] loose done\n\n## 2. B\n- [ ] y\n' });
  const r = runCli(['--tasks', path.join(root, 'tasks.md')]);
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.json.groups, [['1'], ['2']]);
}));

const MULTI = {
  '#2 and #3': ['2', '3'], '#2 / #3': ['2', '3'], '#11 and #12': ['11', '12'], '2、3': ['2', '3'],
  '2 與 3': ['2', '3'], '2 和 3': ['2', '3'], '2 & 3': ['2', '3'], '2 + 3': ['2', '3'], '#2 #3': ['2', '3'],
  '2 3': ['2', '3'], '2 3 種付款': ['2'], '2 Payment 模型': ['2'], '2 and 3 title, 11 x': ['2', '3', '11'],
  '2 （see #7, #8）': ['2'], '2 （see #7）, 3 （x）': ['2', '3'],
};

test('plan-tickets local: one segment may name several ids', () => withTmp(root => {
  const base = { 2: {}, 3: {}, 11: {}, 12: {}, 7: {}, 8: {} };
  Object.entries(MULTI).forEach(([text, expected], i) => {
    const sub = path.join(root, `case${i}`);
    const dir = localTree(sub, { ...base, 20: { body: `**Blocked by:** ${text}` } });
    const r = runCli(['--issues', dir]);
    assert.strictEqual(r.code, 0, `${text}: ${r.out}`);
    assert.deepStrictEqual(r.json.tickets.find(t => t.id === '20').blockedBy, expected, text);
  });
}));

test('plan-tickets local: list items name several ids and trailing ids in a segment are ambiguous', () => withTmp(root => {
  const base = { 2: {}, 3: {}, 4: {} };
  let dir = localTree(path.join(root, 'a'), { ...base, 20: { body: '**Blocked by:**\n- #2 and #3\n- 4 title' } });
  assert.deepStrictEqual(runCli(['--issues', dir]).json.tickets.find(t => t.id === '20').blockedBy, ['2', '3', '4']);
  dir = localTree(path.join(root, 'b'), { ...base, 20: { body: '**Blocked by:** 2 title mentions #3' } });
  const r = runCli(['--issues', dir]);
  assert.strictEqual(r.code, 2);
  assert.deepStrictEqual(r.json.errors.map(e => [e.kind, e.ticket]), [['invalid-ticket', '20']]);
  assert.ok(r.json.errors[0].message.includes('#3'));
}));

test('plan-tickets local: unbracketed blocked_by splits on commas and whitespace and validates each token', () => withTmp(root => {
  const files = {};
  const forms = { 21: '4, 3', 22: '4 3', 23: '"3, 4"' };
  for (const id of [3, 4]) files[`mvp/issues/0${id}-t.md`] = ticket(id);
  for (const [id, value] of Object.entries(forms)) files[`mvp/issues/${id}-t.md`] = `---\nid: ${id}\ntitle: T\nblocked_by: ${value}\n---\n`;
  writeTree(root, files);
  const dir = path.join(root, 'mvp', 'issues');
  const r = runCli(['--issues', dir]);
  assert.strictEqual(r.code, 0, r.out);
  for (const id of ['21', '22', '23']) assert.deepStrictEqual(r.json.tickets.find(t => t.id === id).blockedBy, ['3', '4']);
  writeTree(root, { 'mvp/issues/24-t.md': '---\nid: 24\ntitle: T\nblocked_by: 3 soon\n---\n', 'mvp/issues/25-t.md': '---\nid: 25\ntitle: T\nblocked_by:\n  - 3 4x\n---\n' });
  const bad = runCli(['--issues', dir]);
  assert.deepStrictEqual(bad.json.errors.map(e => [e.kind, e.ticket]), [['invalid-ticket', '24'], ['invalid-ticket', '25']]);
}));

test('plan-tickets local: done words include complete, merged and shipped', () => withTmp(root => {
  const dir = localTree(root, { 1: { status: 'complete' }, 2: { status: 'merged' }, 3: { status: 'shipped' }, 4: {}, 5: {} });
  assert.deepStrictEqual(runCli(['--issues', dir]).json.done, ['1', '2', '3']);
}));

test('plan-tickets github: several ids per line or item; an unfinished or held one holds the ticket', () => withTmp(root => {
  const r = ghRun(root, {
    tickets: [
      gh(11), gh(12, { labels: ['needs-decision'] }),
      gh(10, { body: '## Blocked by\n\n- #11 and #12\n' }),
      gh(13, { body: 'Blocked by: #11 / #12' }),
      gh(14, { body: 'Blocked by:\n- #11 & #11\n' }),
    ],
    related: [],
  });
  assert.strictEqual(r.code, 0, r.out);
  const held = Object.fromEntries(r.json.held.map(h => [h.id, h.reason]));
  assert.strictEqual(held['10'], 'waits on 12');
  assert.strictEqual(held['13'], 'waits on 12');
  assert.deepStrictEqual(r.json.tickets.find(t => t.id === '14').blockedBy, ['11']);
  const amb = ghRun(root, { tickets: [gh(1), gh(2), gh(3, { body: 'Blocked by: #1 title about #2' })], related: [] });
  assert.deepStrictEqual(amb.json.errors.map(e => [e.kind, e.ticket]), [['invalid-ticket', '3']]);
}));

test('plan-tickets openspec: a section waits on the nearest earlier section that is not done', () => withTmp(root => {
  writeTree(root, { 'tasks.md': '## 1. A\n- [ ] a\n\n## 2. B\nprose only\n\n## 3. C\n- [ ] c\n' });
  const file = path.join(root, 'tasks.md');
  const r = runCli(['--tasks', file]);
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.json.groups, [['1'], ['3']]);
  assert.deepStrictEqual(r.json.tickets[1].blockedBy, ['1']);
  const only = runCli(['--tasks', file, '--only', '3']);
  assert.strictEqual(only.code, 2);
  const e = only.json.errors.find(x => x.kind === 'unfinished-blocker');
  assert.ok(e && e.message.includes('1'));
}));

const AMBIGUOUS_TEXT = ['2 Auth and 3 Login', '2 登入與 3 結帳', '2 Auth & 3', '2 Auth + 3', '2 Auth、3', '2 Auth 和 #3', '2 Auth rewrite/ 3'];
const SINGLE_TEXT = ['2 Auth rewrite 3 parts', '2 Add OAuth for 2024', '2 3 種付款', '2 排行、付款別', '2 Brand new', '2 Android 3'];

test('plan-tickets local: a connector plus id left in the title text is ambiguous', () => withTmp(root => {
  const base = { 2: {}, 3: {} };
  AMBIGUOUS_TEXT.forEach((text, i) => {
    const dir = localTree(path.join(root, `a${i}`), { ...base, 20: { body: `**Blocked by:** ${text}` } });
    const r = runCli(['--issues', dir]);
    assert.strictEqual(r.code, 2, text);
    assert.deepStrictEqual(r.json.errors.map(e => [e.kind, e.ticket]), [['invalid-ticket', '20']], text);
  });
  SINGLE_TEXT.forEach((text, i) => {
    const dir = localTree(path.join(root, `s${i}`), { ...base, 20: { body: `**Blocked by:** ${text}` } });
    const r = runCli(['--issues', dir]);
    assert.strictEqual(r.code, 0, `${text}: ${r.out}`);
    assert.deepStrictEqual(r.json.tickets.find(t => t.id === '20').blockedBy, ['2'], text);
  });
}));

test('plan-tickets local and github: Blocked by without a colon counts when an id follows directly', () => withTmp(root => {
  const body = { 20: 'Blocked by #2', 21: '**Blocked by** #2, #3', 22: 'Blocked by nextgen-mvp/10', 23: 'Blocked by the vendor' };
  writeTree(root, { 'nextgen-mvp/issues/10-x.md': ticket(10, { status: 'closed' }) });
  const specs = { 2: {}, 3: {} };
  for (const [id, text] of Object.entries(body)) specs[id] = { body: text };
  const r = runCli(['--issues', localTree(root, specs)]);
  assert.strictEqual(r.code, 0, r.out);
  const by = Object.fromEntries(r.json.tickets.map(t => [t.id, t.blockedBy]));
  assert.deepStrictEqual([by['20'], by['21'], by['22'], by['23']], [['2'], ['2', '3'], [], []]);
  const g = ghRun(root, { tickets: [gh(2), gh(3), gh(4, { body: 'Blocked by #2' }), gh(5, { body: '**Blocked by** #2, #3' }), gh(6, { body: 'Blocked by the vendor' })], related: [] });
  assert.strictEqual(g.code, 0, g.out);
  const ghBy = Object.fromEntries(g.json.tickets.map(t => [t.id, t.blockedBy]));
  assert.deepStrictEqual([ghBy['4'], ghBy['5'], ghBy['6']], [['2'], ['2', '3'], []]);
}));

test('plan-tickets local and github: Blocked by without a colon also accepts bare numbers and effort #N', () => withTmp(root => {
  writeTree(root, { 'nextgen-mvp/issues/10-x.md': ticket(10) });
  const specs = {
    2: {}, 3: {},
    20: { body: 'Blocked by 2' },
    21: { body: '**Blocked by** 2, 3' },
    22: { body: '- Blocked by 3 Title' },
    23: { body: 'Blocked by nextgen-mvp #10 PoC' },
    24: { body: 'Blocked by the vendor' },
  };
  const r = runCli(['--issues', localTree(root, specs)]);
  assert.strictEqual(r.code, 0, r.out);
  const by = Object.fromEntries(r.json.tickets.map(t => [t.id, t.blockedBy]));
  assert.deepStrictEqual([by['20'], by['21'], by['22'], by['24']], [['2'], ['2', '3'], ['3'], []]);
  assert.deepStrictEqual(r.json.held.find(h => h.id === '23').reason, 'waits on nextgen-mvp/10');
  const g = ghRun(root, { tickets: [gh(2), gh(3), gh(4, { body: 'Blocked by 2' }), gh(5, { body: '**Blocked by** 2, 3' }), gh(6, { body: '- Blocked by 3 Title' }), gh(7, { body: 'Blocked by the vendor' })], related: [] });
  assert.strictEqual(g.code, 0, g.out);
  const ghBy = Object.fromEntries(g.json.tickets.map(t => [t.id, t.blockedBy]));
  assert.deepStrictEqual([ghBy['4'], ghBy['5'], ghBy['6'], ghBy['7']], [['2'], ['2', '3'], ['3'], []]);
}));

const TASKS = [
  '# Tasks', '', '## 1. Setup', '- [x] a', '', '## 2. Build', '- [x] done item', '  - [ ] write the parser',
  '```', '- [ ] fenced example', '```', '', '## 3. Ship', '* [ ] publish', '',
].join('\n');

test('plan-tickets openspec: sections chain, work lists unchecked items, done blockers drop', () => withTmp(root => {
  writeTree(root, { 'tasks.md': TASKS });
  const r = runCli(['--tasks', path.join(root, 'tasks.md')]);
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(r.json.source, 'openspec');
  assert.deepStrictEqual(r.json.done, ['1']);
  assert.deepStrictEqual(r.json.groups, [['2'], ['3']]);
  assert.deepStrictEqual(r.json.tickets[0], { id: '2', title: 'Build', blockedBy: [], work: ['write the parser'] });
  assert.deepStrictEqual(r.json.tickets[1].blockedBy, ['2']);
  const only = runCli(['--tasks', path.join(root, 'tasks.md'), '--only', '3']);
  assert.strictEqual(only.code, 2);
  assert.ok(only.json.errors.find(e => e.kind === 'unfinished-blocker').message.includes('2'));
}));

test('plan-tickets openspec: unchecked task outside a numbered section is invalid-ticket', () => withTmp(root => {
  writeTree(root, { 'tasks.md': '# Tasks\n\n- [ ] stray\n\n## 1. A\n- [ ] x\n\n## Notes\n- [ ] loose\n' });
  const r = runCli(['--tasks', path.join(root, 'tasks.md')]);
  assert.strictEqual(r.code, 2);
  assert.strictEqual(kinds(r.json).filter(k => k === 'invalid-ticket').length, 2);
}));

test('plan-tickets openspec: a section without checkboxes is done', () => withTmp(root => {
  writeTree(root, { 'tasks.md': '## 1. Only prose\n\ntext\n\n## 2. Real\n- [ ] work\n' });
  const r = runCli(['--tasks', path.join(root, 'tasks.md')]);
  assert.deepStrictEqual(r.json.done, ['1']);
  assert.strictEqual(r.json.status, 'single-task');
}));

const gh = (number, o = {}) => ({ number, title: `G${number}`, state: 'open', labels: [], body: '', ...o });

function ghRun(root, data, extra = []) {
  writeTree(root, { 'g.json': typeof data === 'string' ? data : JSON.stringify(data) });
  return runCli(['--github', path.join(root, 'g.json'), ...extra]);
}

test('plan-tickets github: blocked_by, related blockers, labels and case-insensitive closed state', () => withTmp(root => {
  const r = ghRun(root, {
    tickets: [
      gh(1, { state: 'CLOSED' }), gh(2, { blocked_by: [1] }), gh(3, { blocked_by: [9] }),
      gh(4, { labels: [{ name: 'needs-info' }] }), gh(5, { blocked_by: [2] }), gh(6), gh(7), gh(8, { blocked_by: [4] }),
    ],
    related: [gh(9)],
  });
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(r.json.source, 'github');
  assert.deepStrictEqual(r.json.done, ['1']);
  assert.deepStrictEqual(r.json.groups, [['2', '6', '7'], ['5']]);
  const held = Object.fromEntries(r.json.held.map(h => [h.id, h.reason]));
  assert.strictEqual(held['3'], 'waits on 9');
  assert.ok(held['4'].includes('needs-info'));
  assert.strictEqual(held['8'], 'waits on 4');
}));

test('plan-tickets github: body line and heading forms agree with blocked_by or conflict', () => withTmp(root => {
  let r = ghRun(root, { tickets: [gh(1), gh(2), gh(3, { body: 'Blocked by: #1, #2', blocked_by: [1, 2] }), gh(4, { body: '## Blocked by\n\n- #1 first\n- #2 second\n' })], related: [] });
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.json.groups, [['1', '2'], ['3', '4']]);
  r = ghRun(root, { tickets: [gh(1), gh(2), gh(3, { body: 'Blocked by: #1, #2', blocked_by: [1] })], related: [] });
  assert.strictEqual(r.code, 2);
  assert.ok(kinds(r.json).includes('blocker-conflict'));
}));

test('plan-tickets github: unknown blocker is missing-blocker and --only needs related to be done', () => withTmp(root => {
  let r = ghRun(root, { tickets: [gh(1, { blocked_by: [42] }), gh(2)], related: [] });
  assert.ok(kinds(r.json).includes('missing-blocker'));
  r = ghRun(root, { tickets: [gh(1, { blocked_by: [9] }), gh(2)], related: [gh(9, { state: 'closed' })] }, ['--only', '1']);
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(r.json.status, 'single-task');
}));

test('plan-tickets github: malformed JSON and wrong shapes are whole-input invalid-ticket', () => withTmp(root => {
  for (const data of ['{not json', '[]', '{"tickets":{}}', { tickets: [{ number: 'x', title: 't', state: 'open' }] }, { tickets: [gh(1, { labels: [3] })] }]) {
    const r = ghRun(root, data);
    assert.strictEqual(r.code, 2, JSON.stringify(data));
    assert.strictEqual(r.json.status, 'blocked');
    assert.ok(kinds(r.json).includes('invalid-ticket'));
  }
  assert.strictEqual(ghRun(root, '{not json').json.errors[0].ticket, null);
}));

test('plan-tickets cli: usage errors exit 2 with stderr and no stdout; help exits 0', () => withTmp(root => {
  writeTree(root, { 'tasks.md': TASKS });
  const tasks = path.join(root, 'tasks.md');
  const bad = [[], ['--bogus'], ['--tasks', tasks, '--issues', root], ['--tasks', tasks, '--only', ''], ['--tasks', tasks, '--only', ',,'], ['--tasks']];
  for (const args of bad) {
    const r = runCli(args);
    assert.strictEqual(r.code, 2, JSON.stringify(args));
    assert.strictEqual(r.out, '');
    assert.ok(/usage/i.test(r.err), JSON.stringify(args));
  }
  const help = runCli(['--help']);
  assert.strictEqual(help.code, 0);
  assert.ok(/usage/i.test(help.out + help.err));
}));

test('plan-tickets script: executable, node builtins only, read-only', () => {
  const stat = fs.statSync(SCRIPT);
  assert.strictEqual(stat.mode & 0o777, 0o755);
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(source.startsWith('#!/usr/bin/env node\n'));
  for (const [, spec] of source.matchAll(/require\(['"]([^'"]+)['"]\)/g)) assert.ok(/^node:(fs|path)$/.test(spec), spec);
  for (const word of ['child_process', 'fetch(', 'writeFile', 'appendFile', 'rmSync', 'unlink', 'rename', 'mkdir']) {
    assert.ok(!source.includes(word), `forbidden: ${word}`);
  }
});

test('plan-tickets: tracker and intake agree on triage states', () => {
  assert.deepStrictEqual(trackerLabels(), intakeLabels());
});

test('plan-tickets: both sources hold every non-ready state and report a renamed state', () => withTmp(root => {
  const canonical = [...trackerLabels()];
  const localTicketExtra = 'needs-decision';
  assert.ok(canonical.includes('ready-for-agent'));
  assert.ok(!canonical.includes(localTicketExtra));
  const labels = [...canonical, localTicketExtra];
  const specs = labels.map((label, i) => [i + 1, { labels: [label] }]);
  const dir = localTree(root, Object.fromEntries(specs));
  const tickets = specs.map(([id, options]) => gh(id, options));
  const renamed = labels.map(label => label === 'needs-info' ? 'needs-details' : label);
  for (const r of [ghRun(root, { tickets }), runCli(['--issues', dir])]) {
    assert.strictEqual(r.code, 0, r.out);
    assert.deepStrictEqual(r.json.groups.flat(), [String(labels.indexOf('ready-for-agent') + 1)]);
    assert.deepStrictEqual(holdMismatches(labels, r.json.held), []);
    assert.deepStrictEqual(holdMismatches(renamed, r.json.held), ['needs-details']);
  }
}));

function documentedLabels(file, extract, pattern) {
  const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const block = extract(text) || '';
  const labels = new Set(Array.from(block.matchAll(pattern), match => match[1]));
  assert.ok(labels.size, `No triage state labels found in ${file}`);
  return labels;
}

function trackerLabels() {
  return documentedLabels('docs/maintainer/issue-tracker.md',
    text => text.split(/^## /m).find(section => /^Triage labels\r?\n/.test(section))
      ?.match(/^\| Label \|.*(?:\r?\n\|.*)*/m)?.[0],
    /^\|[ \t]*`([^`\r\n]+)`[ \t]*\|/gm);
}

function intakeLabels() {
  return documentedLabels('skills/issue-analyze/references/intake-modes.md',
    text => text.match(/^- \*\*Labels\.\*\* The state labels are (.+?)\. The category labels/m)?.[1],
    /`([^`]+)`/g);
}

function holdMismatches(labels, held) {
  const reasons = new Map(held.map(({ id, reason }) => [id, reason]));
  return labels.filter((label, i) => reasons.get(String(i + 1)) !== (label === 'ready-for-agent' ? undefined : label));
}

// --- relocation ---

const ROOT = path.join(__dirname, '..');
const FLOW_DRIVE = path.join(ROOT, 'skills', 'flow-drive');

function physicalFiles(root, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    const target = path.join(root, relative);
    assert.ok(!entry.isSymbolicLink(), `relocated resource must be a regular directory or file: ${relative}`);
    if (entry.isDirectory()) files.push(...physicalFiles(root, relative));
    else {
      assert.ok(entry.isFile(), `relocated resource must be a regular file: ${relative}`);
      files.push(relative);
    }
  }
  return files;
}

test('the relocated Flow Drive directory is complete without executable runtime or checkout resources', () => {
  withIsolatedSkill({ source: FLOW_DRIVE }, (context) => {
    assert.notStrictEqual(context.skillDir, fs.realpathSync(FLOW_DRIVE), 'the consumer copy is a distinct directory');
    assert.deepStrictEqual(
      physicalFiles(context.skillDir).sort(),
      projectSourceTree(),
      flowDriveOracleMessage('relocated source tree'),
    );

    const skill = fs.readFileSync(path.join(context.skillDir, 'SKILL.md'), 'utf8');
    const portable = validatePortableSkillMetadata(skill);
    assert.strictEqual(portable.ok, true, portable.errors.join('\n'));
    const metadata = extractMetadata(skill);
    assert.deepStrictEqual(metadata.errors, []);
    assert.strictEqual(Object.hasOwn(metadata.values, 'dhpk-next'), false,
      'native task completion has no required follow-on Skill transition');
    const localLinks = [...skill.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
      .map(([, target]) => target.split('#', 1)[0])
      .filter((target) => target !== '' && !/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(target));
    for (const link of localLinks) {
      const target = path.resolve(context.skillDir, link);
      assert.ok(target.startsWith(`${context.skillDir}${path.sep}`), `local resource stays within the copied Skill: ${link}`);
      assert.ok(fs.statSync(target).isFile(), `local resource is available after relocation: ${link}`);
    }
  });
});

run('flow-drive-plan-tickets');
