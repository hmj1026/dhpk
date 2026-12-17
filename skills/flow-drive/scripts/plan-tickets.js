#!/usr/bin/env node
'use strict';

// Read-only ticket planner for flow-drive. Reads one ticket source and prints
// a dependency-ordered plan as JSON. It never writes, spawns or uses the network.

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = 'dhpk.ticket-plan.v1';
const HELD_WORDS = ['ready-for-human', 'needs-decision', 'needs-info', 'needs-triage', 'wontfix'];
const DONE_WORDS = ['closed', 'done', 'complete', 'completed', 'resolved', 'merged', 'shipped'];
const NONE_RE = /^(?:(?:none|n\/a)(?![\w/])|-|無|沒有)/i;
const EFFORT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
// "Blocked by: x" or, without a colon, "Blocked by" directly followed by an id (#N, N, <effort>/N, <effort> #N).
const BLOCK_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?blocked by(?:\*\*)?(?:\s*:\s*(?:\*\*)?\s*|\s+(?=#?\d|[A-Za-z0-9][\w-]*\/#?\d|[A-Za-z][\w-]*\s+#\d))(.*)$/i;
const STATUS_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?status(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.*)$/i;
const MAX_WAVE = 3;
const USAGE = [
  'Usage: plan-tickets.js (--issues <dir> | --tasks <file> | --github <file>) [--only <id,id,...>]',
  '  --issues <dir>   directory of NN-slug.md local tickets',
  '  --tasks <file>   OpenSpec tasks.md',
  '  --github <file>  JSON {"tickets":[...],"related":[...]} saved by the Host',
  '  --only <ids>     deliver only these ticket ids',
  'Prints one dhpk.ticket-plan.v1 JSON object; exit 2 when status is blocked.',
].join('\n');

const normId = value => String(value).replace(/^0+(?=\d)/, '');
const err = (kind, ticket, message) => ({ kind, ticket, message });
const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const unique = list => [...new Set(list)];
const setKey = list => unique(list).sort(byId).join(',');
const newModel = source => ({ source, tickets: new Map(), external: new Map(), errors: [] });

// ---- shared text helpers ----------------------------------------------------

function fenceSkipper() {
  let open = null;
  return line => {
    const match = /^\s*(```|~~~)/.exec(line);
    if (match) {
      if (!open) open = match[1];
      else if (open === match[1]) open = null;
      return true;
    }
    return open !== null;
  };
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if ('(（'.includes(ch)) depth += 1;
    else if (')）'.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && '；;,，'.includes(ch)) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

// One id at the start of text: <effort>/N, "<effort> #N" (leading only), #N or bare N.
function matchRef(text, leading = false) {
  const effort = /^(?!\d+\/)([A-Za-z0-9][A-Za-z0-9_-]*)\/#?(\d+)(?!\d)/.exec(text)
    || (leading && /^([A-Za-z][A-Za-z0-9_-]*)\s+#(\d+)(?!\d)/.exec(text));
  if (effort) return { id: `${effort[1]}/${normId(effort[2])}`, len: effort[0].length, bare: false };
  const hashed = /^#(\d+)(?!\d)/.exec(text);
  if (hashed) return { id: normId(hashed[1]), len: hashed[0].length, bare: false };
  const bare = /^(\d+)(?!\d)/.exec(text);
  return bare ? { id: normId(bare[1]), len: bare[0].length, bare: true } : null;
}

const CONNECTOR = /^\s*(?:and\b|&|\/|\+|、|與|和)\s*/i;
// Title text that still holds a reference or a connector plus id is ambiguous.
const STRAY_REF = /(?<!\w)#\d+|[A-Za-z0-9][\w-]*\/#?\d+|(?<!\w)and(?!\w)\s*#?\d|[&+/、與和]\s*#?\d/i;

function stripParens(text) {
  let previous;
  let current = text;
  do {
    previous = current;
    current = current.replace(/[(（][^()（）]*[)）]/g, '');
  } while (current !== previous);
  return current;
}

// A segment names its leading id plus ids joined by a connector; the rest is title text.
function parseSegment(segment) {
  const text = segment.trim();
  const first = matchRef(text, true);
  if (!first) return { ids: [], ambiguous: false };
  const ids = [first.id];
  let pos = first.len;
  for (;;) {
    const rest = text.slice(pos);
    const explicit = CONNECTOR.exec(rest);
    const gap = explicit || /^\s+/.exec(rest);
    const after = gap ? rest.slice(gap[0].length) : '';
    const next = gap ? matchRef(after) : null;
    if (!next || (!explicit && next.bare && after.slice(next.len).trim())) break;
    ids.push(next.id);
    pos += gap[0].length + next.len;
  }
  return { ids, ambiguous: STRAY_REF.test(stripParens(text.slice(pos))) };
}

function parseBlockText(text) {
  const ids = [];
  const bad = [];
  const trimmed = text.trim();
  if (!trimmed || NONE_RE.test(trimmed)) return { ids, bad };
  for (const part of splitTopLevel(trimmed)) {
    const segment = part.trim();
    if (!segment) continue;
    const parsed = parseSegment(segment);
    if (parsed.ids.length === 0 || parsed.ambiguous) bad.push(segment);
    else ids.push(...parsed.ids);
  }
  return { ids, bad };
}

const words = text => String(text).toLowerCase().match(/[a-z][a-z-]*/g) || [];
const heldWord = tokens => HELD_WORDS.find(word => tokens.includes(word)) || null;
const isDoneTokens = tokens => DONE_WORDS.includes(tokens[0]);

// Blocked-by entries: an inline line, or list items after an empty line, or a
// "## Blocked by" section (where any non-blank line is an item).
function blockedByEntries(lines) {
  const found = { present: false, entries: [] };
  const skip = fenceSkipper();
  let mode = null;
  for (const line of lines) {
    if (skip(line)) continue;
    const heading = /^#{1,6}\s+(.*?)\s*$/.exec(line);
    if (heading) {
      mode = /^blocked by$/i.test(heading[1]) ? 'heading' : null;
      found.present = found.present || mode === 'heading';
      continue;
    }
    const inline = BLOCK_LINE.exec(line);
    if (inline) {
      found.present = true;
      found.entries.push({ text: inline[1].trim() });
      mode = inline[1].trim() ? mode : 'list';
      continue;
    }
    if (!mode || !line.trim()) continue;
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!bullet && mode === 'list') mode = null;
    else found.entries.push({ text: (bullet ? bullet[1] : line).trim().replace(/^\[[ xX]\]\s*/, '') });
  }
  return found;
}

// ---- local source -----------------------------------------------------------

function cleanValue(raw) {
  const value = raw.replace(/\s+#.*$/, '').trim();
  return value.replace(/^(["'])(.*)\1$/, '$2').trim();
}

function parseFrontMatterLines(lines) {
  const fm = {};
  let key = null;
  for (const line of lines) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && key && Array.isArray(fm[key])) {
      fm[key].push(cleanValue(item[1]));
      continue;
    }
    const pair = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;
    key = pair[1];
    const value = pair[2].replace(/\s+#.*$/, '').trim();
    if (!value) fm[key] = [];
    else if (value.startsWith('[') && value.endsWith(']')) fm[key] = value.slice(1, -1).split(',').map(cleanValue).filter(Boolean);
    else fm[key] = cleanValue(value);
  }
  return fm;
}

function splitFrontMatter(text) {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0].trim() !== '---') return { fm: {}, body: lines };
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 0) return { unclosed: true };
  return { fm: parseFrontMatterLines(lines.slice(1, end)), body: lines.slice(end + 1) };
}

function scanBody(lines) {
  const found = { blocked: blockedByEntries(lines), statuses: [], heading: null };
  const skip = fenceSkipper();
  for (const line of lines) {
    if (skip(line)) continue;
    const status = STATUS_LINE.exec(line);
    const heading = /^#\s+(.*\S)\s*$/.exec(line);
    if (status) found.statuses.push(status[1]);
    else if (heading && !found.heading && !/^blocked by$/i.test(heading[1])) found.heading = heading[1];
  }
  return found;
}

const asList = value => (Array.isArray(value) ? value : value ? [value] : []);

function frontMatterBlockers(fm, problems) {
  if (!('blocked_by' in fm)) return null;
  const ids = [];
  for (const entry of asList(fm.blocked_by)) {
    const merged = entry.replace(/([A-Za-z][\w-]*)\s+#(\d+)/g, '$1/$2');
    for (const token of merged.split(/[\s,]+/).filter(Boolean)) {
      const ref = matchRef(token);
      if (ref && ref.len === token.length) ids.push(ref.id);
      else if (!NONE_RE.test(token)) problems.push(`blocked_by token has no ticket id: ${token}`);
    }
  }
  return ids;
}

function bodyBlockers(blocked, problems) {
  if (!blocked.present) return null;
  const ids = [];
  for (const { text } of blocked.entries) {
    const parsed = parseBlockText(text);
    ids.push(...parsed.ids);
    for (const bad of parsed.bad) problems.push(`Blocked by text has no single clear ticket id: ${bad}`);
  }
  return ids;
}

function buildLocal(name, text) {
  const split = splitFrontMatter(text);
  if (split.unclosed) return { error: err('invalid-ticket', normId(/^\d+/.exec(name)[0]), `${name}: front matter opens with --- but never closes`) };
  const { fm, body } = split;
  const scan = scanBody(body);
  const id = normId(fm.id || /^\d+/.exec(name)[0]);
  if (!id) return { error: err('invalid-ticket', null, `${name}: no ticket id`) };
  const problems = [];
  const fmIds = frontMatterBlockers(fm, problems);
  const bodyIds = bodyBlockers(scan.blocked, problems);
  const conflict = fmIds && bodyIds && setKey(fmIds) !== setKey(bodyIds)
    ? `front matter blocked_by [${setKey(fmIds)}] differs from body Blocked by [${setKey(bodyIds)}]`
    : null;
  const bodyStatus = scan.statuses.flatMap(words);
  const statusTokens = 'status' in fm ? words(fm.status) : bodyStatus;
  const labels = asList(fm.labels).map(label => label.toLowerCase());
  return {
    ticket: {
      id,
      title: String(fm.title || scan.heading || name.replace(/\.md$/, '')),
      done: isDoneTokens(statusTokens),
      held: heldWord([...labels, ...words(asList(fm.status).join(' ')), ...bodyStatus]),
      blockers: unique(fmIds || bodyIds || []),
      conflict,
      problems,
    },
  };
}

function listLocalFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^\d.*\.md$/.test(entry.name))
    .map(entry => entry.name)
    .sort();
}

function readEffortTicket(issuesDir, ref) {
  const [effort, number] = ref.split('/');
  if (!EFFORT_RE.test(effort) || !/^\d+$/.test(number)) return null;
  const dir = path.join(issuesDir, '..', '..', effort, 'issues');
  try {
    const name = listLocalFiles(dir).find(file => normId(/^\d+/.exec(file)[0]) === number);
    if (!name) return null;
    const built = buildLocal(name, fs.readFileSync(path.join(dir, name), 'utf8'));
    return built.ticket ? { done: built.ticket.done } : null;
  } catch {
    return null;
  }
}

function addTicket(model, built) {
  if (built.error) model.errors.push(built.error);
  else if (model.tickets.has(built.ticket.id)) model.errors.push(err('invalid-ticket', built.ticket.id, `duplicate ticket id ${built.ticket.id}`));
  else model.tickets.set(built.ticket.id, built.ticket);
}

function loadLocal(dir) {
  const model = newModel('local');
  let names;
  try {
    names = listLocalFiles(dir);
  } catch (e) {
    model.errors.push(err('invalid-ticket', null, `cannot read ${dir}: ${e.code || e.message}`));
    return model;
  }
  for (const name of names) {
    try {
      addTicket(model, buildLocal(name, fs.readFileSync(path.join(dir, name), 'utf8')));
    } catch (e) {
      model.errors.push(err('invalid-ticket', null, `cannot read ${name}: ${e.code || e.message}`));
    }
  }
  for (const ticket of model.tickets.values()) {
    for (const ref of ticket.blockers.filter(b => b.includes('/') && !model.external.has(b))) {
      const found = readEffortTicket(dir, ref);
      if (found) model.external.set(ref, found);
    }
  }
  return model;
}

// ---- openspec source --------------------------------------------------------

function parseSections(lines, model) {
  const skip = fenceSkipper();
  const sections = [];
  let current = null;
  let numbered = false;
  lines.forEach((line, index) => {
    if (skip(line)) return;
    const heading = /^##(?!#)\s+(.*\S)\s*$/.exec(line);
    if (heading) {
      const match = /^(\d+)\.\s+(.*)$/.exec(heading[1]);
      numbered = Boolean(match);
      current = match ? { id: normId(match[1]), title: match[2].trim(), boxes: 0, work: [] } : null;
      if (current) sections.push(current);
      return;
    }
    const box = /^\s*[-*]\s+\[( |x|X)\]\s*(.*)$/.exec(line);
    if (!box) return;
    if (!current) {
      const where = numbered ? 'before any section' : 'under an unnumbered section';
      if (box[1] === ' ') model.errors.push(err('invalid-ticket', null, `line ${index + 1}: unchecked task ${where}`));
      return;
    }
    current.boxes += 1;
    if (box[1] === ' ') current.work.push(box[2].trim());
  });
  return sections;
}

function nearestOpenBefore(sections, index) {
  const earlier = sections.slice(0, index).reverse().find(section => section.work.length > 0);
  return earlier ? [earlier.id] : [];
}

function loadOpenspec(file) {
  const model = newModel('openspec');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    model.errors.push(err('invalid-ticket', null, `cannot read ${file}: ${e.code || e.message}`));
    return model;
  }
  const sections = parseSections(text.replace(/\r\n?/g, '\n').split('\n'), model);
  sections.forEach((section, index) => {
    addTicket(model, {
      ticket: {
        id: section.id,
        title: section.title,
        done: section.work.length === 0,
        held: null,
        blockers: nearestOpenBefore(sections, index),
        conflict: null,
        problems: [],
        work: section.work,
      },
    });
  });
  return model;
}

// ---- github source ----------------------------------------------------------

function githubBlockers(body) {
  const blocked = blockedByEntries(body.split(/\r?\n/));
  const found = { present: blocked.present, ids: [], bad: [] };
  for (const { text } of blocked.entries) {
    const parsed = parseBlockText(text);
    found.ids.push(...parsed.ids);
    found.bad.push(...parsed.bad);
  }
  return found;
}

function githubLabels(labels) {
  return labels.map(label => (typeof label === 'string' ? label : label.name).toLowerCase());
}

function validGithub(raw) {
  if (!raw || typeof raw !== 'object' || !Number.isInteger(raw.number)) return 'ticket needs an integer number';
  if (typeof raw.title !== 'string' || typeof raw.state !== 'string') return 'ticket needs string title and state';
  const labels = raw.labels === undefined ? [] : raw.labels;
  if (!Array.isArray(labels) || !labels.every(l => typeof l === 'string' || (l && typeof l.name === 'string'))) return 'labels must be strings or {name}';
  if (raw.body !== undefined && raw.body !== null && typeof raw.body !== 'string') return 'body must be a string';
  if (raw.blocked_by !== undefined && !(Array.isArray(raw.blocked_by) && raw.blocked_by.every(Number.isInteger))) return 'blocked_by must be an array of numbers';
  return null;
}

function buildGithub(raw) {
  const problem = validGithub(raw);
  if (problem) return { error: err('invalid-ticket', Number.isInteger(raw && raw.number) ? String(raw.number) : null, problem) };
  const id = String(raw.number);
  const parsed = githubBlockers(raw.body || '');
  const arrayIds = raw.blocked_by === undefined ? null : raw.blocked_by.map(String);
  const bodyIds = parsed.present ? unique(parsed.ids) : null;
  const conflict = arrayIds && bodyIds && setKey(arrayIds) !== setKey(bodyIds)
    ? `blocked_by [${setKey(arrayIds)}] differs from body Blocked by [${setKey(bodyIds)}]`
    : null;
  return {
    ticket: {
      id,
      title: raw.title,
      done: raw.state.toLowerCase() === 'closed',
      held: heldWord(githubLabels(raw.labels || [])),
      blockers: unique(arrayIds || bodyIds || []),
      conflict,
      problems: parsed.bad.map(text => `Blocked by text has no single clear ticket id: ${text}`),
    },
  };
}

function loadGithub(file) {
  const model = newModel('github');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    model.errors.push(err('invalid-ticket', null, `cannot read JSON ${file}: ${e.code || e.message}`));
    return model;
  }
  const related = data && data.related === undefined ? [] : data && data.related;
  if (!data || !Array.isArray(data.tickets) || !Array.isArray(related)) {
    model.errors.push(err('invalid-ticket', null, 'expected {"tickets":[...],"related":[...]}'));
    return model;
  }
  for (const raw of related) {
    const built = buildGithub(raw);
    if (built.error) model.errors.push(built.error);
    else model.external.set(built.ticket.id, { done: built.ticket.done });
  }
  for (const raw of data.tickets) addTicket(model, buildGithub(raw));
  return model;
}

// ---- planning ---------------------------------------------------------------

function findCycles(active, tickets) {
  const activeIds = new Set(active.map(t => t.id));
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const cycles = [];
  const visit = id => {
    index.set(id, index.size);
    low.set(id, index.get(id));
    stack.push(id);
    onStack.add(id);
    for (const dep of tickets.get(id).blockers.filter(b => activeIds.has(b))) {
      if (!index.has(dep)) {
        visit(dep);
        low.set(id, Math.min(low.get(id), low.get(dep)));
      } else if (onStack.has(dep)) low.set(id, Math.min(low.get(id), index.get(dep)));
    }
    if (low.get(id) !== index.get(id)) return;
    const members = [];
    let top;
    do {
      top = stack.pop();
      onStack.delete(top);
      members.push(top);
    } while (top !== id);
    if (members.length > 1 || tickets.get(id).blockers.includes(id)) cycles.push(members.sort(byId));
  };
  for (const t of active) if (!index.has(t.id)) visit(t.id);
  return cycles;
}

function checkBlockers(active, model, only, requested) {
  const errors = [];
  const waits = new Map();
  for (const t of active) {
    for (const problem of t.problems) errors.push(err('invalid-ticket', t.id, problem));
    if (t.conflict) errors.push(err('blocker-conflict', t.id, t.conflict));
    for (const b of t.blockers) {
      const dep = model.tickets.get(b) || model.external.get(b);
      if (!dep) errors.push(err('missing-blocker', t.id, `${t.id} is blocked by ${b}, which cannot be found`));
      else if (dep.done) continue;
      else if (only && !requested.has(b)) errors.push(err('unfinished-blocker', t.id, `${t.id} is blocked by ${b}, which is not done and not in --only`));
      else if (!model.tickets.has(b) && !waits.has(t.id)) waits.set(t.id, `waits on ${b}`);
    }
  }
  return { errors, waits };
}

function propagateHolds(active, held) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of active) {
      const blocker = held.has(t.id) ? null : t.blockers.find(b => held.has(b));
      if (blocker) {
        held.set(t.id, `waits on ${blocker}`);
        changed = true;
      }
    }
  }
}

function buildWaves(deliverable, tickets) {
  const ids = new Set(deliverable.map(t => t.id));
  const levels = new Map();
  const level = id => {
    if (!levels.has(id)) {
      const deps = tickets.get(id).blockers.filter(b => ids.has(b));
      levels.set(id, deps.length ? 1 + Math.max(...deps.map(level)) : 0);
    }
    return levels.get(id);
  };
  const waves = [];
  for (const id of [...ids].sort(byId)) (waves[level(id)] = waves[level(id)] || []).push(id);
  return waves.flatMap(wave => {
    const chunks = [];
    for (let i = 0; i < wave.length; i += MAX_WAVE) chunks.push(wave.slice(i, i + MAX_WAVE));
    return chunks;
  });
}

function emptyPlan(source) {
  return { schema: SCHEMA, source, status: 'single-task', groups: [], tickets: [], held: [], done: [], notRequested: [], errors: [] };
}

function plan(model, only) {
  const out = emptyPlan(model.source);
  const all = model.tickets;
  const errors = [...model.errors];
  for (const id of only || []) if (!all.has(id)) errors.push(err('missing-ticket', id, `ticket ${id} does not exist`));
  const requestedIds = (only || [...all.keys()]).filter(id => all.has(id));
  const requested = new Set(requestedIds);
  out.done = requestedIds.filter(id => all.get(id).done).sort(byId);
  out.notRequested = only ? [...all.keys()].filter(id => !requested.has(id) && !all.get(id).done).sort(byId) : [];
  const active = requestedIds.map(id => all.get(id)).filter(t => !t.done).sort((a, b) => byId(a.id, b.id));
  const checked = checkBlockers(active, model, only, requested);
  errors.push(...checked.errors);
  for (const cycle of findCycles(active, all)) errors.push(err('cycle', cycle[0], `dependency cycle: ${cycle.join(' -> ')}`));
  if (errors.length > 0) return { ...out, status: 'blocked', errors };
  const held = new Map();
  for (const t of active) {
    if (t.held) held.set(t.id, t.held);
    else if (checked.waits.has(t.id)) held.set(t.id, checked.waits.get(t.id));
  }
  propagateHolds(active, held);
  const groups = buildWaves(active.filter(t => !held.has(t.id)), all);
  const isOpen = b => !(all.get(b) || model.external.get(b)).done;
  out.groups = groups;
  out.tickets = groups.flat().map(id => {
    const t = all.get(id);
    const entry = { id, title: t.title, blockedBy: t.blockers.filter(isOpen).sort(byId) };
    return t.work ? { ...entry, work: t.work } : entry;
  });
  out.held = [...held].map(([id, reason]) => ({ id, reason })).sort((a, b) => byId(a.id, b.id));
  out.status = out.tickets.length + out.held.length < 2 ? 'single-task' : 'ready';
  return out;
}

// ---- cli --------------------------------------------------------------------

const SOURCE_FLAGS = { '--issues': 'issues', '--tasks': 'tasks', '--github': 'github' };

function parseArgs(argv) {
  const opts = { source: null, path: null, only: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') return { help: true };
    const value = argv[i + 1];
    if (!(flag in SOURCE_FLAGS) && flag !== '--only') return { error: `unknown argument: ${flag}` };
    if (value === undefined || value.startsWith('--')) return { error: `${flag} needs a value` };
    i += 1;
    if (flag === '--only') {
      if (opts.only) return { error: '--only given twice' };
      opts.only = unique(value.split(',').map(s => normId(s.trim().replace(/^#/, ''))).filter(Boolean));
      if (opts.only.length === 0) return { error: '--only is empty' };
    } else {
      if (opts.source) return { error: 'give exactly one of --issues, --tasks, --github' };
      opts.source = SOURCE_FLAGS[flag];
      opts.path = value;
    }
  }
  return opts.source ? opts : { error: 'give exactly one of --issues, --tasks, --github' };
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (opts.error) {
    process.stderr.write(`${opts.error}\n${USAGE}\n`);
    return 2;
  }
  const loaders = { issues: loadLocal, tasks: loadOpenspec, github: loadGithub };
  const result = plan(loaders[opts.source](opts.path), opts.only);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.status === 'blocked' ? 2 : 0;
}

process.exitCode = main(process.argv.slice(2));
