'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const help = 'Usage: node scripts/maintainer/agent-token.js --repo OWNER/REPO\n' +
  'Requires DHPK_AGENT_APP_ID, DHPK_AGENT_APP_INSTALLATION_ID and DHPK_AGENT_APP_KEY_FILE.\n' +
  'Optional DHPK_AGENT_APP_API_URL defaults to https://api.github.com.';

function readKey(file) {
  if (!file || !path.isAbsolute(file)) throw new Error();
  const before = fs.lstatSync(file);
  if (!before.isFile()) throw new Error();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    // Bind the resolved location and mode checks to the file we actually read.
    const real = fs.realpathSync.native(file);
    const relative = path.relative(fs.realpathSync.native(process.cwd()), real);
    const opened = fs.fstatSync(fd);
    const resolved = fs.statSync(real);
    if (!relative.startsWith('..' + path.sep) || !opened.isFile() || (opened.mode & 0o077) ||
        [before, resolved].some(stat => stat.dev !== opened.dev || stat.ino !== opened.ino)) {
      throw new Error();
    }
    const pem = fs.readFileSync(fd, 'utf8');
    if (!/^-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(pem)) throw new Error();
    const key = crypto.createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
    return key;
  } finally {
    fs.closeSync(fd);
  }
}

function signJwt(appId, key) {
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'JWT' });
  const claims = encode({ iss: appId, iat: now - 60, exp: now + 540 });
  const data = header + '.' + claims;
  return data + '.' + crypto.sign('sha256', Buffer.from(data), key).toString('base64url');
}

function endpoint(base, installation) {
  const url = new URL(base);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) throw new Error();
  url.pathname = url.pathname.replace(/\/$/, '') + '/app/installations/' + installation + '/access_tokens';
  return url;
}

function invalid(field) {
  console.error('Missing or invalid ' + field);
  return 2;
}

async function main(argv, timeoutMs = 15000) {
  if (argv.length === 1 && argv[0] === '--help') {
    console.log(help);
    return 0;
  }
  if (argv.length !== 2 || argv[0] !== '--repo' ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/(?!\.{1,2}$)[\w.-]+$/i.test(argv[1])) {
    return invalid('--repo');
  }
  const env = process.env;
  for (const field of ['DHPK_AGENT_APP_ID', 'DHPK_AGENT_APP_INSTALLATION_ID']) {
    if (!/^[1-9]\d*$/.test(env[field])) return invalid(field);
  }
  let url;
  try {
    url = endpoint(env.DHPK_AGENT_APP_API_URL ?? 'https://api.github.com', env.DHPK_AGENT_APP_INSTALLATION_ID);
  } catch {
    return invalid('DHPK_AGENT_APP_API_URL');
  }
  let jwt;
  try {
    jwt = signJwt(env.DHPK_AGENT_APP_ID, readKey(env.DHPK_AGENT_APP_KEY_FILE));
  } catch {
    return invalid('DHPK_AGENT_APP_KEY_FILE');
  }

  let status = 'unavailable';
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: 'Bearer ' + jwt,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        repositories: [argv[1].split('/')[1]],
        permissions: { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'read' },
      }),
    });
    status = response.status;
    if (status !== 201) {
      await response.body?.cancel();
    } else {
      const { token, expires_at } = await response.json();
      if (typeof token === 'string' && token && !/[\s\p{Cc}]/u.test(token) &&
          typeof expires_at === 'string' && Number.isFinite(Date.parse(expires_at))) {
        process.stdout.write(token + '\n');
        return 0;
      }
    }
  } catch {
    // Fetch and decoding errors may include sensitive request or response data.
  }
  console.error('Installation token request failed (HTTP ' + status + ')');
  return 3;
}

module.exports = { main };
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
