'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');

const script = path.resolve(__dirname, '../scripts/maintainer/agent-token.js');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const good = { token: 'stub-secret', expires_at: '2099-01-01T00:00:00Z' };
const repo = ['--repo', 'owner/project'];
const id = 'DHPK_AGENT_APP_ID';
const install = 'DHPK_AGENT_APP_INSTALLATION_ID';
const key = 'DHPK_AGENT_APP_KEY_FILE';
const api = 'DHPK_AGENT_APP_API_URL';

async function fixture(check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-token-'));
  const cwd = path.join(root, 'workspace');
  const requests = [];
  let reply;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ headers: req.headers, url: req.url, method: req.method, body });
    if (reply.status) res.writeHead(reply.status).end(JSON.stringify(reply.body));
  });
  try {
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(root, 'gh'), '#!/bin/sh\ntouch invoked\n', { mode: 0o700 });
    const file = path.join(root, 'key');
    fs.writeFileSync(file, pem, { mode: 0o600 });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    async function invoke({ args = repo, env, status = 201, body = good } = {}) {
      reply = { status, body };
      const options = {
        cwd, timeout: ANSWER_LIMIT_MS,
        env: {
          PATH: root + path.delimiter + process.env.PATH,
          GH_TOKEN: 'ambient-one', GITHUB_TOKEN: 'ambient-two',
          [id]: '123', [install]: '456', [key]: file,
          [api]: 'http://127.0.0.1:' + server.address().port, ...env,
        },
      };
      const prefix = status ? [script] : ['-e',
        'require(' + JSON.stringify(script) + ').main(process.argv.slice(1), 2000).then(c => process.exitCode = c)', '--'];
      const result = await exec(process.execPath, [...prefix, ...args], options).catch(e => e);
      assert(!fs.existsSync(path.join(cwd, 'invoked')));
      assert(!/ambient-|stub-secret|PRIVATE KEY|eyJ|bad-key/.test(result.stderr));
      assert(!result.stderr.includes(pem.split('\n')[1]));
      return { code: result.code ?? 0, stdout: result.stdout, stderr: result.stderr };
    }
    await check({ invoke, requests, cwd, root, file });
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('uses only the signed App JWT and requests one scoped token', () => fixture(async ({ invoke, requests }) => {
  assert.deepStrictEqual(await invoke(), { code: 0, stdout: good.token + '\n', stderr: '' });
  assert.strictEqual(requests.length, 1);
  const { headers, url, method, body } = requests[0];
  assert.strictEqual(method, 'POST');
  assert.strictEqual(url, '/app/installations/456/access_tokens');
  assert.strictEqual(headers.accept, 'application/vnd.github+json');
  assert.strictEqual(headers['x-github-api-version'], '2022-11-28');
  assert.match(headers.authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  const [head, payload, signature] = headers.authorization.slice(7).split('.');
  assert(crypto.verify('sha256', Buffer.from(head + '.' + payload), publicKey, Buffer.from(signature, 'base64url')));
  const decode = part => JSON.parse(Buffer.from(part, 'base64url'));
  assert.strictEqual(decode(head).alg, 'RS256');
  const { iss, iat, exp } = decode(payload);
  const now = Math.floor(Date.now() / 1000);
  assert.strictEqual(String(iss), '123');
  assert(now - iat >= 60 && now - iat <= 300);
  assert(exp > now && exp <= now + 540 && exp - iat <= 600);
  assert.deepStrictEqual(JSON.parse(body), {
    repositories: ['project'],
    permissions: { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'read' },
  });
}));

test('missing or untrusted fields fail before sending', () => fixture(async ({ invoke, requests, root, cwd, file }) => {
  const link = path.join(root, 'link');
  fs.symlinkSync(file, link);
  const bad = path.join(root, 'bad');
  const exposed = path.join(root, 'exposed');
  const inside = path.join(cwd, 'inside');
  fs.writeFileSync(bad, 'bad-key', { mode: 0o600 });
  fs.writeFileSync(exposed, pem);
  fs.chmodSync(exposed, 0o644);
  fs.writeFileSync(inside, pem, { mode: 0o600 });
  async function reject(field, value, args) {
    const result = await invoke({ env: { [field]: value }, args });
    assert.strictEqual(result.code, 2, field + ' exit ' + result.code);
    assert.strictEqual(result.stdout, '');
    assert(result.stderr.includes(field));
    if (value) assert(!result.stderr.includes(value));
    assert.strictEqual(requests.length, 0);
  }
  for (const field of [id, install, key]) {
    await reject(field, undefined);
    await reject(field, '');
  }
  for (const args of [[], ['--repo'], ['--repo', 'bad/path/name']]) await reject('--repo', undefined, args);
  for (const value of ['relative', link, bad, exposed, inside, root]) await reject(key, value);
  await reject(id, '1.5');
  await reject(install, '-1');
  await reject(api, 'http://example.invalid');
}));

test('API failures and timeout never retry or leak the response', () => fixture(async ({ invoke, requests }) => {
  for (const [status, body] of [
    [401], [403], [500], [201, {}], [201, { token: good.token }],
    [201, { ...good, expires_at: 'invalid' }], [201, { ...good, token: '' }],
    [201, { ...good, token: 'stub-secret ' }], [201, { ...good, token: 'a\x01b' }], [0],
  ]) {
    const before = requests.length;
    const result = await invoke({ status, body });
    assert.strictEqual(result.code, 3);
    assert.strictEqual(result.stdout, '');
    if (status) assert(result.stderr.includes(String(status)));
    assert.strictEqual(requests.length, before + 1);
  }
  const offline = await invoke({ env: { [api]: 'http://127.0.0.1:1' } });
  assert.strictEqual(offline.code, 3);
  assert.strictEqual(offline.stdout, '');
}));

run('maintainer-agent-token');
