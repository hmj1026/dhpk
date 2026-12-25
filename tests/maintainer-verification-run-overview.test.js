'use strict';

// Public CLI contract for the `overview` command of scripts/maintainer/verification-run.js.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  ROOT, CLI, childTest, reportSkipped, makeFixture, cleanup, commandArgs, runStart, runStartAsync,
  findRecordPath, readRecord,
} = require('./_lib/verification-run-fixture');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');

function overview(fixture, ledgerPath, expectSuccess = true) {
  const result = spawnSync(process.execPath, [CLI, 'overview', '--ledger', ledgerPath], {
    cwd: ROOT, encoding: 'utf8', timeout: ANSWER_LIMIT_MS,
  });
  if (expectSuccess) assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  let response;
  try { response = JSON.parse(result.stdout.trim().split('\n').pop()); } catch (_) { response = null; }
  return { ...result, response };
}

function writeLedger(fixture, entries, ledgerPath = path.join(fixture.tmp, 'ledger.json')) {
  fs.writeFileSync(ledgerPath, `${JSON.stringify({ schema: 'dhpk.verification-ledger.v1', ...entries }, null, 2)}\n`);
  return ledgerPath;
}

async function waitForRecordPath(fixture, timeoutMs = ANSWER_LIMIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const recordPath = findRecordPath(fixture);
    if (recordPath) return recordPath;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('verification-run did not create a record before timeout');
}

childTest('overview resolves a passed record and ignores stale ledger status fields', () => {
  const fixture = makeFixture();
  try {
    const run = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    const record = readRecord(run);
    const ledgerPath = writeLedger(fixture, {
      verification: { recordPath: run.response.recordPath, status: 'failed', exitCode: 88, cached: true },
    });
    const result = overview(fixture, ledgerPath);
    assert.strictEqual(result.response.schema, 'dhpk.verification-overview.v1');
    assert.strictEqual(result.response.ledgerPath, ledgerPath);
    assert.deepStrictEqual(result.response.records.map(({ label }) => label), ['verification']);
    const [summary] = result.response.records;
    assert.strictEqual(summary.status, 'passed');
    assert.strictEqual(summary.exitCode, 0);
    assert.strictEqual(summary.recordPath, run.response.recordPath);
    assert.deepStrictEqual(summary.snapshot, record.snapshot);
    assert.strictEqual(summary.root, fixture.repo);
    assert.strictEqual(summary.cached, undefined);
    // hash 與 PID 都可能含 88；比對完整 record 才能證明沒有混入 ledger 快取欄位。
    assert.deepStrictEqual(summary, { ...record, label: 'verification', recordPath: run.response.recordPath });
  } finally { cleanup(fixture); }
});

childTest('overview resolves relative record paths from the ledger and reads status changes without a ledger edit', async () => {
  const fixture = makeFixture();
  try {
    const ledgerPath = path.join(fixture.tmp, 'ledger.json');
    const pending = runStartAsync(fixture, { args: commandArgs(fixture, { delay: 350 }) });
    const recordPath = await waitForRecordPath(fixture);
    const relativeRecordPath = path.relative(path.dirname(ledgerPath), recordPath);
    writeLedger(fixture, {
      priorVerification: { recordPath: relativeRecordPath, status: 'passed' },
    }, ledgerPath);
    const originalLedgerBytes = fs.readFileSync(ledgerPath);

    const running = overview(fixture, ledgerPath);
    assert.deepStrictEqual(running.response.records.map(({ status: value }) => value), ['running']);
    const finished = await pending;
    assert.strictEqual(finished.code, 0, finished.stderr || finished.stdout);
    const passed = overview(fixture, ledgerPath);
    assert.deepStrictEqual(passed.response.records.map(({ status: value }) => value), ['passed']);
    assert.deepStrictEqual(fs.readFileSync(ledgerPath), originalLedgerBytes);
  } finally { cleanup(fixture); }
});

childTest('overview returns the failed child exit code from its record', () => {
  const fixture = makeFixture();
  try {
    const failed = runStart(fixture, { args: commandArgs(fixture, { delay: 20, exitCode: 23 }), expectSuccess: false });
    const ledgerPath = writeLedger(fixture, {
      verification: { recordPath: failed.response.recordPath, status: 'passed', exitCode: 0 },
    });
    const result = overview(fixture, ledgerPath, false);
    assert.strictEqual(result.status, 23);
    assert.strictEqual(result.response.records[0].status, 'failed');
    assert.strictEqual(result.response.records[0].exitCode, 23);
  } finally { cleanup(fixture); }
});

childTest('overview falls back to exit code 1 when a failed record has no usable child exit code', () => {
  const fixture = makeFixture();
  try {
    const failed = runStart(fixture, { args: commandArgs(fixture, { delay: 20, exitCode: 4 }), expectSuccess: false });
    const record = readRecord(failed);
    delete record.exitCode;
    fs.writeFileSync(failed.response.recordPath, `${JSON.stringify(record, null, 2)}\n`);
    const ledgerPath = writeLedger(fixture, {
      verification: { recordPath: failed.response.recordPath, status: 'passed', exitCode: 0 },
    });
    const result = overview(fixture, ledgerPath, false);
    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.response.records[0].status, 'failed');
    assert.strictEqual(result.response.records[0].exitCode, undefined);
  } finally { cleanup(fixture); }
});

childTest('overview maps a dead running owner to unknown and exits 2', () => {
  const fixture = makeFixture();
  try {
    const run = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    const record = readRecord(run);
    record.status = 'running';
    record.pid = 2147483647;
    record.processStartIdentity = 'unprovable-fixture-owner';
    fs.writeFileSync(run.response.recordPath, `${JSON.stringify(record, null, 2)}\n`);
    const ledgerPath = writeLedger(fixture, {
      verification: { recordPath: run.response.recordPath, status: 'passed' },
    });
    const result = overview(fixture, ledgerPath, false);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.response.records[0].status, 'unknown');
  } finally { cleanup(fixture); }
});

childTest('overview exits 2 when any referenced record is unknown', () => {
  const fixture = makeFixture();
  try {
    const first = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    // 不同 argv 才會建立兩份獨立 record，避免重用同一 claim 使測試誤撞重複路徑檢查。
    const second = runStart(fixture, { args: commandArgs(fixture, { delay: 20, extra: ['second-record'] }) });
    const record = readRecord(second);
    record.status = 'unknown';
    fs.writeFileSync(second.response.recordPath, `${JSON.stringify(record, null, 2)}\n`);
    const ledgerPath = writeLedger(fixture, {
      verification: { recordPath: first.response.recordPath, status: 'passed' },
      priorVerification: { recordPath: second.response.recordPath, status: 'passed' },
    });
    const result = overview(fixture, ledgerPath, false);
    assert.strictEqual(result.status, 2);
    assert.deepStrictEqual(result.response.records.map(({ status: value }) => value), ['passed', 'unknown']);
  } finally { cleanup(fixture); }
});

test('overview reports blocked for invalid ledgers and missing or corrupt record references', () => {
  const fixture = makeFixture();
  try {
    const corruptPath = path.join(fixture.tmp, 'corrupt-record.json');
    fs.writeFileSync(corruptPath, '{not-json');
    const cases = [
      { name: 'invalid schema', ledger: { schema: 'wrong-ledger-schema', verification: { recordPath: '/unused' } } },
      { name: 'missing reference', ledger: { schema: 'dhpk.verification-ledger.v1', verification: { recordPath: path.join(fixture.tmp, 'missing.json'), status: 'CACHED_PASS_MUST_NOT_APPEAR' } } },
      { name: 'corrupt reference', ledger: { schema: 'dhpk.verification-ledger.v1', verification: { recordPath: corruptPath, status: 'CACHED_PASS_MUST_NOT_APPEAR' } } },
    ];
    for (const item of cases) {
      const ledgerPath = path.join(fixture.tmp, `${item.name.replaceAll(' ', '-')}.json`);
      fs.writeFileSync(ledgerPath, `${JSON.stringify(item.ledger, null, 2)}\n`);
      const result = overview(fixture, ledgerPath, false);
      assert.notStrictEqual(result.status, 0, item.name);
      assert.match(`${result.stdout}\n${result.stderr}`, /BLOCKED/i, item.name);
      assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /CACHED_PASS_MUST_NOT_APPEAR|"status": "passed"/i, item.name);
    }
  } finally { cleanup(fixture); }
});

childTest('overview rejects duplicate canonical record paths', () => {
  const fixture = makeFixture();
  try {
    const run = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
    const ledgerPath = path.join(fixture.repo, 'ledger.json');
    const relativeRecordPath = path.relative(path.dirname(ledgerPath), run.response.recordPath);
    fs.writeFileSync(ledgerPath, `${JSON.stringify({
      schema: 'dhpk.verification-ledger.v1',
      verification: { recordPath: run.response.recordPath, status: 'CACHED_PASS_MUST_NOT_APPEAR' },
      priorVerification: { recordPath: relativeRecordPath, status: 'CACHED_PASS_MUST_NOT_APPEAR' },
    }, null, 2)}\n`);
    const result = overview(fixture, ledgerPath, false);
    assert.notStrictEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /BLOCKED/i);
  } finally { cleanup(fixture); }
});

for (const [extraStatus, childExitCode, expectedExitCode] of [['failed', 23, 23], ['unknown', 0, 2]]) {
  childTest(`overview includes additional top-level ${extraStatus} references`, () => {
    const fixture = makeFixture();
    try {
      const passed = runStart(fixture, { args: commandArgs(fixture, { delay: 20 }) });
      const extra = runStart(fixture, {
        args: commandArgs(fixture, { delay: 20, exitCode: childExitCode, extra: ['additional-record'] }),
        expectSuccess: childExitCode === 0,
      });
      if (extraStatus === 'unknown') {
        const record = readRecord(extra);
        fs.writeFileSync(extra.response.recordPath, JSON.stringify({ ...record, status: 'unknown' }));
      }
      const ledgerPath = writeLedger(fixture, {
        verification: { recordPath: passed.response.recordPath },
        extra: { recordPath: extra.response.recordPath, status: 'passed' },
        metadata: { nested: { recordPath: '/must-not-recurse' } },
      });
      const result = overview(fixture, ledgerPath, false);
      assert.strictEqual(result.status, expectedExitCode, result.stderr || result.stdout);
      assert.deepStrictEqual(result.response.records.map(({ label, status: value }) => [label, value]),
        [['verification', 'passed'], ['extra', extraStatus]]);
    } finally { cleanup(fixture); }
  });
}

reportSkipped('maintainer-verification-run-overview');
run('maintainer-verification-run-overview');
