'use strict';

// The consumer CLI must keep context/discovery research separate from normal
// installation acceptance. These probes run in a child process with only
// stub Host commands, so the suite cannot start a real model workflow.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'release', 'consumer-gate.js');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const HOST_COMMANDS = ['agy', 'claude', 'codex', 'cursor-agent'];

function writeHostStub(directory, command) {
  const stub = path.join(directory, command);
  fs.writeFileSync(stub, [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'fs.appendFileSync(process.env.DHPK_HOST_CALL_LOG, `${JSON.stringify({ command: path.basename(process.argv[1]), args: process.argv.slice(2) })}\\n`);',
    "if (process.argv[2] === 'plugin' && process.argv[3] === 'list') {",
    "  process.stdout.write(JSON.stringify([{ id: 'dhpk@dhpk', version: process.env.DHPK_STUB_VERSION, scope: 'project', installPath: process.cwd() }]));",
    '} else {',
    "  process.stdout.write('2.1.223\\n');",
    '}',
  ].join('\n'), { mode: 0o755 });
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  const content = fs.readFileSync(file, 'utf8').trim();
  return content ? content.split('\n') : [];
}

test('ordinary selected consumer acceptance does not run context research or a Host workflow', () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-measurement-cli-'));
  const bin = path.join(temporaryDirectory, 'bin');
  fs.mkdirSync(bin);
  const hostCallLog = path.join(temporaryDirectory, 'host-calls.jsonl');
  HOST_COMMANDS.forEach((command) => writeHostStub(bin, command));

  try {
    const nodePath = path.dirname(process.execPath);
    const result = spawnSync(process.execPath, [
      CLI,
      '--version', VERSION,
      '--repo-root', ROOT,
      '--surface', 'claude-core',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: [bin, nodePath, '/usr/bin', '/bin'].join(path.delimiter),
        CI: 'true',
        DHPK_CONSUMER_PROBE_EXECUTE: '1',
        DHPK_STUB_VERSION: VERSION,
        DHPK_HOST_CALL_LOG: hostCallLog,
      },
    });

    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.acceptance.verdict, 'PASS');
    assert.deepStrictEqual(report.acceptance.requiredChecks.map((check) => [check.id, check.status]), [
      ['install.claude', 'PASS'],
    ]);

    const selected = report.surfaceResults.find((entry) => entry.surface === 'claude');
    assert.ok(selected, 'the selected installation result is present');
    assert.ok(!selected.runtimeEvidence || selected.runtimeEvidence.status !== 'PASS');
    assert.notStrictEqual(selected.runtimeVerified, true);
    assert.ok([...report.acceptance.requiredChecks, ...report.acceptance.excludedChecks]
      .every((check) => check.kind !== 'research'));
    const hostCalls = readLines(hostCallLog).map((line) => JSON.parse(line));
    const allowedNonInferenceCalls = hostCalls.filter((call) => (
      ['--version', '--help'].includes(call.args[0])
      || (call.command === 'claude' && call.args[0] === 'plugin')
      ||(call.command === 'codex' && JSON.stringify(call.args) === JSON.stringify(['plugin', 'list', '--json', '--marketplace', 'dhpk']))
    ));
    assert.deepStrictEqual(hostCalls, allowedNonInferenceCalls, `unexpected Host/model calls: ${JSON.stringify(hostCalls)}`);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

run('consumer-measurement-cli');
