"""Runs scripts/hooks/_lib/command_gate.py for a hook batch without a new interpreter for each call.

The gate is loaded once. Each call gets a forked child that takes the environment, the working
directory and the standard streams of the calling process from /proc, so the gate sees what a
new `python3 -I -S command_gate.py` would see. Linux only; tests/_lib/hookbatch.js starts it.

usage: python3 -I -S gate-server.py <gate> <request pipe> <shim directory>
Goes to the background after the gate is loaded and prints its pid, so a gate that does not load
fails the start and not each call.
Request line: <pid of the caller> <reply pipe> <mode>
"""
import errno
import os
import select
import signal
import sys
import time
import traceback

GATE, REQUESTS, SHIM_DIR = sys.argv[1:]
STARTER = os.getppid()
BATCH_SECONDS = 20 * 60  # The time limit of a batch, for a starter that was killed.
sys.path[0:0] = [os.path.dirname(GATE)]
import command_gate  # noqa: E402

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


def run_gate(mode):
    """The exit status that `python3 command_gate.py --mode <mode>` would have."""
    sys.argv = [GATE, '--mode', mode]
    try:
        sys.exit(command_gate.main())
    except SystemExit as stop:
        if stop.code is None or isinstance(stop.code, int):
            status = (stop.code or 0) & 0xFF
        else:
            print(stop.code, file=sys.stderr)
            status = 1
    except BaseException:
        traceback.print_exc()
        status = 1
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except OSError:
        status = 120
    return status


def answer(pid, reply, status):
    """Send the status, but do not wait for a caller that its time limit has ended."""
    while os.path.exists('/proc/' + pid):
        try:
            pipe = os.open(reply, os.O_WRONLY | os.O_NONBLOCK)
        except OSError as error:
            if error.errno != errno.ENXIO:
                raise
            time.sleep(0.001)  # The caller has not opened the pipe yet.
            continue
        os.write(pipe, b'%d\n' % status)
        os.close(pipe)  # A later call of the same hook reads the same pipe.
        return


def serve(pid, reply, mode):
    try:
        become(pid)
        status = run_gate(mode)
        # The caller goes on only after its streams hold the whole output.
        for fd, _copy, _flags in STREAMS:
            os.close(fd)
        answer(pid, reply, status)
    except BaseException:
        # A fault here is not a verdict: the starter fails the whole batch when this file exists.
        with open(os.path.join(os.path.dirname(REQUESTS), 'broken'), 'a') as handle:
            handle.write(traceback.format_exc())
        answer(pid, reply, 97)
    finally:
        os._exit(0)


server = os.fork()
if server:
    print(server)
    sys.exit(0)
os.setsid()  # The starter ends this group, with each call that still runs.
os.dup2(0, 1)  # The starter waits for the end of this stdout.
signal.signal(signal.SIGCHLD, signal.SIG_IGN)
signal.alarm(BATCH_SECONDS)
# Open for reading and writing, so the pipe does not end between two callers.
requests = os.open(REQUESTS, os.O_RDWR)
pending = b''
while True:
    # A starter that was killed cannot end this group, so look for it between two requests.
    while not select.select([requests], [], [], 1)[0]:
        if not os.path.exists('/proc/%d' % STARTER):
            os.killpg(0, signal.SIGKILL)
    pending += os.read(requests, 65536)
    *lines, pending = pending.split(b'\n')
    for line in lines:
        if os.fork() == 0:
            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
            signal.alarm(BATCH_SECONDS)
            serve(*line.decode().split())
