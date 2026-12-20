'use strict';

const os = require('node:os');
const path = require('node:path');
const { TASK_IDS } = require('./tasks');
const { SECTION_FILES } = require('./arms');

const HOSTS = ['claude', 'cursor', 'agy', 'codex', 'grok-build'];
const MODES = ['calibrate', 'compare', 'leave-one-out'];
// Weakest supported model per host (issue 1731, Q31).
const DEFAULT_MODELS = { claude: 'haiku', cursor: 'composer-2.5', agy: 'gemini-4-hydrogen-low', codex: 'gpt-6-luna', 'grok-build': 'composer-2.5' };
const DEFAULT_N = { calibrate: 3, compare: 3, 'leave-one-out': 5 };

class UsageError extends Error {}

const HELP = `usage: node benchmarks/reachability/run.js --mode <mode> [options]

Repeatable agent-text reachability eval (issue 1731). Runs headless agents in a
bwrap sandbox against git-archive arm trees and grades the transcripts.

modes:
  calibrate       run the baseline arm only; exit 2 if any task is not correct at n
  compare         calibrate, then run --arm-compare and report per-task results
  leave-one-out   calibrate, then one arm per guidance line with that line removed

options:
  --host <claude|cursor|agy|codex|grok-build> host CLI to drive (default claude)
  --model <id>                 judging model (default per host: claude haiku,
                               cursor composer-2.5, agy gemini-4-hydrogen-low,
                               codex gpt-6-luna, Grok Build composer-2.5)
                               Codex and Grok Build use the CLI default reasoning effort
  --arm-base <git ref>         baseline arm (default HEAD of this repository)
  --arm-compare <git ref>      second arm for --mode compare
  --tasks <ids>                comma-separated task ids (default: all that apply)
  --lines <filter>             leave-one-out: agents | kernel | dispatch | comma-separated line ids
  --sections <selection>       leave-one-out: comma-separated section keys or <file-key>-<n> ids
  --n <count>                  repetitions per task (default 3, leave-one-out 5)
  --out <dir>                  output directory (default a fresh dir under the OS temp dir)
  --budget-usd <n>             soft cap: stop launching cells once spend reaches n (default 40);
                               in-flight cells can overshoot by up to concurrency x cell budget
  --cell-budget-usd <n>        per-run cap passed to the Claude CLI (default 1)
  --concurrency <n>            parallel cells (default 3)
  --timeout-sec <n>            per-cell timeout (default 240)
  --max-cells <n>              required positive whole-cell cap for Codex and Grok Build plans
  --allow-out-in-repo          permit --out inside a git worktree (refused by default: transcripts may hold sensitive output)
  --allow-host-network         share the host network namespace instead of a private one (needed only without
                               slirp4netns; agents can then reach host loopback services, so use a dedicated account)
  --dry-run                    print planned cells and arm diffs; run no model
  --help                       this text

environment options (auto-detected when omitted; a clear error names what is missing):
  --claude-bin <path>          Claude CLI binary (default: realpath of command -v claude)
  --claude-credentials <path>  default ~/.claude/.credentials.json
  --cursor-bin <path>          legacy Cursor CLI; default: newest non-dot version under --cursor-data/versions/
  --cursor-auth <path>         default ~/.config/cursor/auth.json
  --cursor-data <path>         default ~/.local/share/cursor-agent
  --agy-bin <path>             default: realpath of command -v agy
  --gemini-dir <path>          default ~/.gemini
  --codex-bin <path>           default: realpath of command -v codex
  --codex-auth <path>          default ~/.codex/auth.json
  --grok-bin <path>            Grok Build CLI binary (default: realpath of command -v grok)
  --grok-auth <path>           default ~/.grok/auth.json
  --home-dir <path>            real home directory (default os.homedir())

exit codes: 0 ok, 1 error (including infrastructure failure or budget exhausted during calibration),
            2 calibration gate failed (baseline drifted)
`;

const VALUE_FLAGS = {
  '--host': 'host', '--model': 'model', '--arm-base': 'armBase', '--arm-compare': 'armCompare', '--mode': 'mode',
  '--tasks': 'tasks', '--lines': 'lines', '--sections': 'sections', '--n': 'n', '--out': 'out', '--budget-usd': 'budgetUsd',
  '--cell-budget-usd': 'cellBudgetUsd', '--concurrency': 'concurrency', '--timeout-sec': 'timeoutSec',
  '--max-cells': 'maxCells',
  '--claude-bin': 'claudeBin', '--claude-credentials': 'claudeCredentials', '--cursor-bin': 'cursorBin',
  '--cursor-auth': 'cursorAuth', '--cursor-data': 'cursorData', '--agy-bin': 'agyBin', '--gemini-dir': 'geminiDir',
  '--codex-bin': 'codexBin', '--codex-auth': 'codexAuth',
  '--grok-bin': 'grokBin', '--grok-auth': 'grokAuth',
  '--home-dir': 'homeDir',
};

function positive(name, raw, { integer = false, allowZero = false } = {}) {
  const value = Number(raw);
  const ok = Number.isFinite(value) && (allowZero ? value >= 0 : value > 0) && (!integer || Number.isInteger(value));
  if (!ok) throw new UsageError(`${name} must be a${integer ? ' whole' : ''} ${allowZero ? 'non-negative' : 'positive'} number, got "${raw}"`);
  return value;
}

function collect(argv) {
  const raw = {};
  const flags = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') flags.add('help');
    else if (arg === '--dry-run') flags.add('dryRun');
    else if (arg === '--allow-out-in-repo') flags.add('allowOutInRepo');
    else if (arg === '--allow-host-network') flags.add('allowHostNetwork');
    else if (VALUE_FLAGS[arg]) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        if (arg === '--sections') throw new UsageError(`--sections needs a value; known file keys: ${Object.keys(SECTION_FILES).join(', ')}`);
        throw new UsageError(`${arg} needs a value`);
      }
      raw[VALUE_FLAGS[arg]] = value;
      i += 1;
    } else throw new UsageError(`unknown option ${arg}`);
  }
  return { raw, flags };
}

function parseTasks(text) {
  const tasks = text.split(',').map((t) => t.trim()).filter(Boolean);
  const unknown = tasks.filter((t) => !TASK_IDS.includes(t));
  if (!tasks.length || unknown.length) throw new UsageError(`unknown task id(s): ${unknown.join(', ') || '(none given)'}; known: ${TASK_IDS.join(', ')}`);
  return tasks;
}

function parseSections(text, mode) {
  const keys = Object.keys(SECTION_FILES);
  const known = keys.join(', ');
  if (mode !== 'leave-one-out') throw new UsageError(`--sections is valid only with --mode leave-one-out; known file keys: ${known}`);
  const values = text.split(',').map((value) => value.trim());
  if (!values.length || values.some((value) => !value)) throw new UsageError(`--sections needs non-empty values; known file keys: ${known}`);
  const unknown = values.filter((value) => !keys.some((key) => (
    value === key || (value.startsWith(`${key}-`) && /^\d+$/.test(value.slice(key.length + 1)))
  )));
  if (unknown.length) throw new UsageError(`unknown --sections value(s): ${unknown.join(', ')}; known file keys: ${known}`);
  return values;
}

function parseArgs(argv) {
  const { raw, flags } = collect(argv);
  if (flags.has('help')) return { help: true };
  const host = raw.host || 'claude';
  if (!HOSTS.includes(host)) throw new UsageError(`--host must be one of ${HOSTS.join('|')}, got "${host}"`);
  if (!MODES.includes(raw.mode)) throw new UsageError(`--mode is required: ${MODES.join('|')}`);
  if (raw.mode === 'compare' && !raw.armCompare) throw new UsageError('--mode compare needs --arm-compare <git ref>');
  const opts = {
    help: false,
    host,
    model: raw.model || DEFAULT_MODELS[host],
    mode: raw.mode,
    armBase: raw.armBase || 'HEAD',
    armCompare: raw.armCompare || null,
    tasks: raw.tasks ? parseTasks(raw.tasks) : null,
    lines: raw.lines ? raw.lines.split(',').map((s) => s.trim()).filter(Boolean) : null,
    sections: raw.sections === undefined ? null : parseSections(raw.sections, raw.mode),
    n: raw.n === undefined ? DEFAULT_N[raw.mode] : positive('--n', raw.n, { integer: true }),
    out: raw.out ? path.resolve(raw.out) : null,
    budgetUsd: raw.budgetUsd === undefined ? 40 : positive('--budget-usd', raw.budgetUsd, { allowZero: true }),
    cellBudgetUsd: raw.cellBudgetUsd === undefined ? 1 : positive('--cell-budget-usd', raw.cellBudgetUsd),
    concurrency: raw.concurrency === undefined ? 3 : positive('--concurrency', raw.concurrency, { integer: true }),
    timeoutSec: raw.timeoutSec === undefined ? 240 : positive('--timeout-sec', raw.timeoutSec, { integer: true }),
    maxCells: raw.maxCells === undefined ? undefined : positive('--max-cells', raw.maxCells, { integer: true }),
    dryRun: flags.has('dryRun'),
    allowOutInRepo: flags.has('allowOutInRepo'),
    allowHostNetwork: flags.has('allowHostNetwork'),
    homeDir: raw.homeDir || os.homedir(),
  };
  for (const key of ['claudeBin', 'claudeCredentials', 'cursorBin', 'cursorAuth', 'cursorData', 'agyBin', 'geminiDir', 'codexBin', 'codexAuth', 'grokBin', 'grokAuth']) {
    if (raw[key]) opts[key] = path.resolve(raw[key]);
  }
  return opts;
}

module.exports = { parseArgs, HELP, UsageError, DEFAULT_MODELS, HOSTS, MODES };
