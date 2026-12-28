'use strict';

// python-cases - runs many small Python snippets without a new interpreter for
// each one. One python3 process imports the modules once, then forks a child
// for each snippet, so no snippet sees the state that another one left. It is not
// `python3 -c`: a snippet has no __main__, sys.stdin has no buffer, sys.exit fails
// the case, and the environment and directory are those of the first call.

const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Protocol: one JSON line in, one JSON line out. The child writes its output to
// files, so a snippet that crashes still gives its status and its stderr.
const SERVER = `
import io, json, os, sys, tempfile, traceback
sys.path.insert(0, sys.argv[1])
prelude = {}
exec(sys.argv[2], prelude)

def run_child(request, out, err):
    os.dup2(out.fileno(), 1)
    os.dup2(err.fileno(), 2)
    status = 1
    try:
        sys.stdin = io.StringIO(request['input'])
        exec(compile(request['source'], '<case>', 'exec'), prelude)
        status = 0
    except BaseException:
        traceback.print_exc()
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except BaseException:
        status = 1
    finally:
        os._exit(status)

def text(stream):
    stream.seek(0)
    return stream.read().decode('utf-8', 'replace')

requests, replies = os.fdopen(3, 'r', encoding='utf-8'), os.fdopen(4, 'w', encoding='utf-8')
for line in requests:
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        pid = os.fork()
        if pid == 0:
            run_child(json.loads(line), out, err)
        status = os.waitpid(pid, 0)[1]
        replies.write(json.dumps({'status': status, 'stdout': text(out), 'stderr': text(err)}) + '\\n')
        replies.flush()
`;

// The shell opens both pipes before it starts python3, so an interpreter that
// does not start closes them, and the read below ends instead of waiting.
const OPEN_PIPES = 'exec 3<"$1" 4>"$2"; shift 2; exec python3 -B -c "$@"';

function startServer(moduleDir, prelude) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-python-cases-'));
  try {
    const pipes = ['requests', 'replies'].map((name) => path.join(dir, name));
    const made = spawnSync('mkfifo', pipes, { encoding: 'utf8' });
    assert.strictEqual(made.status, 0, `mkfifo failed: ${made.error || made.stderr}`);
    const child = spawn('/bin/sh', ['-c', OPEN_PIPES, 'sh', ...pipes, SERVER, moduleDir, prelude], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    assert.ok(child.pid, 'cannot start /bin/sh');
    child.unref();
    return { requests: fs.openSync(pipes[0], 'w'), replies: fs.openSync(pipes[1], 'r') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readLine(fd) {
  const chunks = [];
  const buffer = Buffer.alloc(65536);
  for (;;) {
    const size = fs.readSync(fd, buffer, 0, buffer.length, null);
    assert.ok(size > 0, 'the python3 process of the cases ended without a reply');
    chunks.push(Buffer.from(buffer.subarray(0, size)));
    if (buffer[size - 1] === 0x0a) return Buffer.concat(chunks).toString('utf8');
  }
}

/**
 * Returns run(source, input): the stdout of `source`, run after `prelude` with
 * `input` as stdin. A snippet that fails throws with its traceback.
 */
function pythonCases(moduleDir, prelude) {
  let server = null;
  return (source, input = '') => {
    server ||= startServer(moduleDir, prelude);
    fs.writeFileSync(server.requests, `${JSON.stringify({ source, input })}\n`);
    const reply = JSON.parse(readLine(server.replies));
    assert.strictEqual(reply.status, 0, reply.stderr || reply.stdout || `status ${reply.status}`);
    return reply.stdout;
  };
}

module.exports = { pythonCases };
