"""Runs scripts/hooks/_lib/command_gate.py for a hook batch without a new interpreter for each call.

The gate is loaded once. Each call gets a forked child that takes the environment, the working
directory and the standard streams of the calling process from /proc, so the gate sees what a
new `python3 -I -S command_gate.py` would see. Linux only; tests/_lib/hookbatch.js starts it.

usage: python3 -I -S gate-server.py <gate> <request pipe> <shim directory>
Goes to the background after the gate is loaded and prints its pid, so a gate that does not load
fails the start and not each call.
Request line: <pid of the caller> <reply pipe> <mode>
"""
import os
import signal
import sys
import traceback

GATE, REQUESTS, SHIM_DIR = sys.argv[1:]
sys.path[0:0] = [os.path.dirname(GATE)]
import command_gate  # noqa: E402

# The stderr of the server, which stays open when a child takes the streams of its caller.
ERRORS = os.dup(2)
# The caller copies its streams to 7, 8 and 9 first: its own 0 and 1 point to the pipes of this
# protocol for a moment, while the shell sends the request and reads the reply.
STREAMS = ((0, 7, os.O_RDONLY), (1, 8, os.O_WRONLY | os.O_APPEND), (2, 9, os.O_WRONLY | os.O_APPEND))


def become(pid):
    """Take over the environment, directory and streams of the calling process."""
    proc = '/proc/' + pid
    with open(proc + '/environ', 'rb') as handle:
        pairs = [item.partition(b'=')[::2] for item in handle.read().split(b'\0') if item]
    env = {os.fsdecode(key): os.fsdecode(value) for key, value in pairs}
    env.pop('DHPK_BATCH_REPLY')
    env['PATH'] = os.pathsep.join(part for part in env['PATH'].split(os.pathsep) if part != SHIM_DIR)
    os.environ.clear()
    os.environ.update(env)
    os.chdir(proc + '/cwd')
    for fd, copy, flags in STREAMS:
        stream = os.open('%s/fd/%d' % (proc, copy), flags)
        os.dup2(stream, fd)
        os.close(stream)


def serve(pid, reply, mode):
    status = 97
    try:
        become(pid)
        sys.argv = [GATE, '--mode', mode]
        status = command_gate.main()
        sys.stdout.flush()
        sys.stderr.flush()
    except BaseException:
        os.write(ERRORS, traceback.format_exc().encode())
    finally:
        # The caller goes on only after its streams hold the whole output.
        for fd, _copy, _flags in STREAMS:
            os.close(fd)
        with open(reply, 'w') as handle:
            handle.write('%d\n' % status)
        os._exit(0)


server = os.fork()
if server:
    print(server)
    sys.exit(0)
os.dup2(0, 1)  # The starter waits for the end of this stdout.
signal.signal(signal.SIGCHLD, signal.SIG_IGN)
signal.alarm(20 * 60)  # The time limit of a batch, for a starter that was killed.
# Open for reading and writing, so the pipe does not end between two callers.
requests = os.open(REQUESTS, os.O_RDWR)
pending = b''
while True:
    pending += os.read(requests, 65536)
    *lines, pending = pending.split(b'\n')
    for line in lines:
        if os.fork() == 0:
            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
            serve(*line.decode().split())
