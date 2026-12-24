'use strict';

// Old installs of the retired project syncs and the checks on the actions that
// ADR-0045 keeps. tests/retired-install-routes.test.js and the state suite of
// each surface share them.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, assert } = require('./tinytest');
const { NODE_BASH_ONLY_PATH } = require('./node-only-path');
const { setup, runCli, parseJson } = require('./dhpk-install-update-fixtures');
const { snapshotTree } = require('./install-codex-skills-fixtures');
const { ungatedEnv } = require('./ungated-preload');
const { markHolderDead } = require('./adapter-journal-sweep');
const { SimulatedCrash } = require('../../scripts/lib/projection-journal');
const { applyProjectSync } = require('../../scripts/lib/install-adapters/project-sync');
const { parseRequest } = require('../../scripts/lib/dhpk-install-lifecycle');
const { ROUTES, retiredRoute } = require('../../scripts/lib/retired-install-routes');

const ROOT = path.join(__dirname, '..', '..');
const HOST_DIRS = { 'codex-sync': '.codex', cursor: '.cursor' };

// One install per surface, copied into each state: an install is the slow part.
const templates = new Map();
function installed(env, surface) {
  if (!templates.has(surface)) {
    const template = setup('retired-template');
    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'dhpk-install.js'), surface, 'install', '--mode', 'copy', '--yes', '--project-root', template.project,
    ], {
      encoding: 'utf8',
      timeout: 60000,
      env: ungatedEnv({
        ...process.env, HOME: template.home, CODEX_HOME: template.codexHome, PATH: NODE_BASH_ONLY_PATH,
        XDG_STATE_HOME: template.xdgState, DHPK_NO_INSTALL_HISTORY: '1',
      }),
    });
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    templates.set(surface, template.project);
  }
  fs.cpSync(templates.get(surface), env.project, { recursive: true, verbatimSymlinks: true });
}

const receiptFile = (env, surface) => path.join(env.project, HOST_DIRS[surface], '.dhpk-installed.json');

const STATES = {
  current: installed,
  noAlgorithm(env, surface) {
    installed(env, surface);
    const receipt = JSON.parse(fs.readFileSync(receiptFile(env, surface), 'utf8'));
    delete receipt.fingerprint_algorithm;
    fs.writeFileSync(receiptFile(env, surface), JSON.stringify(receipt));
  },
  interrupted(env, surface) {
    assert.throws(() => applyProjectSync({
      host: ROUTES[surface].host, pluginRoot: ROOT, projectRoot: env.project, mode: 'copy', modeExplicit: true,
      baseEnv: { ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: '', DHPK_NO_INSTALL_HISTORY: '1' },
    }, { afterStep: (step) => { if (step === 30) throw new SimulatedCrash(step); }, rethrow: () => true }), SimulatedCrash);
    markHolderDead(env.project);
  },
  unreadable(env, surface) {
    installed(env, surface);
    fs.writeFileSync(receiptFile(env, surface), '{');
  },
  arrayReceipt(env, surface) {
    installed(env, surface);
    fs.writeFileSync(receiptFile(env, surface), '[]');
  },
  unreadableLedger(env, surface) {
    installed(env, surface);
    fs.writeFileSync(path.join(env.project, '.agents', '.dhpk-installed.json'), '{');
  },
  hostLink(env, surface) {
    fs.mkdirSync(path.join(env.root, 'elsewhere'));
    fs.symlinkSync(path.join(env.root, 'elsewhere'), path.join(env.project, HOST_DIRS[surface]));
  },
  absent() {},
};

const WRITE_HINTS = /install-(codex-skills|cursor-harness)(\.sh)? --|Then install again|--transition|install or update|through 0\.69/;

// Every printed dhpk-install command must parse and must not be refused.
function assertNoRetiredCommand(output, label) {
  assert.doesNotMatch(output, WRITE_HINTS, label);
  for (const [command] of output.matchAll(/dhpk-install (?:[a-z-]+ [a-z]+|--recover)[^\n`"\\)]*/g)) {
    const argv = command.replace(/[.,;:]\s.*$/, '').trim().split(' ').slice(1);
    let request;
    assert.doesNotThrow(() => { request = parseRequest(argv); }, `${label}: ${command}`);
    assert.strictEqual(retiredRoute(request.surface, request.action), null, `${label}: ${command}`);
    assert.ok(!(request.reset && ROUTES[request.surface]), `${label}: ${command}`);
  }
}

// The kept actions run through the CLI in a child process. The test process
// loaded the ungated preload for its builders, so nothing in it may answer for
// an entry.
function keptRun(env, args, label) {
  const result = runCli([...args, '--project-root', env.project, '--json'], env);
  const report = parseJson(result, label);
  const output = JSON.stringify(report, null, 2);
  assert.doesNotMatch(output, /"code": "(SURFACE_STALE|COLLISION|UNKNOWN_RECEIPT_PROFILE|UNMET_SKILL_DEPENDENCY)"/, label);
  assertNoRetiredCommand(`${output}\n${result.stderr}`, `${label} ${args.join(' ')}`);
  return { report, output, status: result.status };
}

// The kept actions of one surface over every state of an old install.
function defineStateTests(surface) {
  for (const [state, prepare] of Object.entries(STATES)) {
    test(`${surface} ${state}: status, uninstall and recover stay usable`, () => {
      const env = setup('retired-state');
      prepare(env, surface);
      const before = snapshotTree(env.project);
      const status = keptRun(env, [surface, 'status', '--offline'], state);
      assert.strictEqual(snapshotTree(env.project), before, 'status writes nothing');
      const report = status.report.surfaces[surface];
      const codes = report.diagnostics.map((item) => item.code);
      // Uninstall accepts an unreadable Host receipt, so status says the same.
      if (['current', 'noAlgorithm', 'unreadable'].includes(state)) {
        assert.strictEqual(status.status, 0, status.output);
        assert.strictEqual(report.state, 'STALE', status.output);
        assert.deepStrictEqual(report.diagnostics.filter((item) => item.severity === 'drift').map((item) => item.code),
          ['RETIRED_ROUTE']);
        assert.strictEqual(report.remediation[0].command, `dhpk-install ${surface} uninstall --project-root ${env.project}`);
      }
      if (state === 'absent') assert.strictEqual(report.state, 'ABSENT', status.output);
      if (state === 'unreadableLedger') assert.ok(codes.includes('INVALID_RECEIPT'), codes.join());
      if (['interrupted', 'arrayReceipt', 'unreadableLedger', 'hostLink'].includes(state)) {
        assert.strictEqual(report.state, 'BLOCKED', status.output);
        assert.ok(!codes.includes('RETIRED_ROUTE'), codes.join());
      }
      const uninstalled = keptRun(env, [surface, 'uninstall'], state);
      if (state === 'current' || state === 'noAlgorithm' || state === 'absent') {
        assert.strictEqual(uninstalled.status, 0, uninstalled.output);
      }
      keptRun(env, ['--recover'], state);
      const after = keptRun(env, [surface, 'status', '--offline'], state);
      if (state === 'noAlgorithm') assert.match(after.output, /clear [^\n]+ by hand before you use the native route/);
    });
  }
}

module.exports = { HOST_DIRS, installed, assertNoRetiredCommand, defineStateTests };
