"""Children the agent starts and waits on itself, kept from PID 1's orphan reaper (#186).

In container mode the agent is PID 1 and collects orphans that ended (DESIGN.md section 1.3).  A plain
waitpid(-1) there would also take the exit status of a child the agent is waiting on (useradd, the member service,
ps, a terminal's leader): its owner would then read 0, and a failure would pass as success.  So every such child is
started through Popen or run below, which register its pid under LOCK before anyone can reap it, and reap()
collects only ended children that aren't registered.  An owner's own wait releases the pid, and only its own entry:
the registry maps each pid to the handle that owns it, so a stale release by an earlier owner of a reused pid
leaves the new owner's registration alone."""

import os
import signal
import subprocess
import threading

LOCK = threading.RLock()
OWNED = {}  # (pid -> the handle that owns it)
DRAIN_S = 1.0  # (after a timeout's kill: at most this long for the pipes to close)


class Popen(subprocess.Popen):
    """subprocess.Popen, registered as owned from its start until its owner has read its exit status."""

    def __init__(self, *a, **k):
        with LOCK:  # (registered before reap() can look: it takes the same lock)
            super().__init__(*a, **k)
            OWNED[self.pid] = self

    def poll(self):
        code = super().poll()
        if code is not None:
            release(self.pid, self)
        return code

    def wait(self, timeout=None):
        code = super().wait(timeout)
        release(self.pid, self)
        return code


def _end(p):
    """A run that timed out or failed: SIGKILL its whole process group (it runs in its own session, so a descendant
    holding a pipe dies too), then drain the pipes for at most DRAIN_S and close them; never an unbounded wait on a
    pipe.  The child itself is then reaped (it was killed, so that wait is short).  A child already reaped is never
    signalled: its pid, and so its group id, may already be another process's."""
    if p.returncode is None:  # (not yet reaped: only this owner reaps it, so the pid is still ours)
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            p.kill()
    try:
        p.communicate(timeout=DRAIN_S)
    except (subprocess.TimeoutExpired, ValueError, OSError):
        for f in (p.stdin, p.stdout, p.stderr):
            if f is not None:
                try:
                    f.close()
                except OSError:
                    pass


def run(argv, input=None, capture_output=False, timeout=None, **kw):
    """subprocess.run's common form (no check=), through Popen above, in a session of its own so a timeout ends the
    whole tree."""
    if capture_output:
        kw["stdout"] = kw["stderr"] = subprocess.PIPE
    kw.setdefault("start_new_session", True)
    with Popen(argv, stdin=kw.pop("stdin", subprocess.PIPE if input is not None else None), **kw) as p:
        try:
            out, err = p.communicate(input, timeout=timeout)
        except BaseException:
            _end(p)
            raise
    return subprocess.CompletedProcess(argv, p.returncode, out, err)


def release(pid, owner):
    """`owner` has read pid's exit status (or never will): the reaper may collect that pid again.  Only owner's own
    entry is removed; a later owner of the same (reused) pid keeps its registration."""
    with LOCK:
        if OWNED.get(pid) is owner:
            del OWNED[pid]


def _ended_children(proc):
    """(pids of this process's ended children, pids of every process now) from /proc."""
    me, ended, live = os.getpid(), [], set()
    try:
        names = os.listdir(proc)
    except OSError:
        return ended, None
    for name in names:
        if not name.isdigit():
            continue
        live.add(int(name))
        try:
            with open("%s/%s/stat" % (proc, name), "rb") as f:
                st = f.read()
        except OSError:
            continue
        fields = st[st.rfind(b")") + 2:].split()
        if len(fields) > 1 and fields[0] == b"Z" and fields[1] == str(me).encode():
            ended.append(int(name))
    return ended, live


def reap(proc="/proc", waitpid=os.waitpid):
    """PID 1's duty: collect orphans that ended, never a child an owner is waiting on.  A registered pid that is gone
    (its owner reaped it directly) is released."""
    with LOCK:
        ended, live = _ended_children(proc)
        if live is not None:
            for pid in [pid for pid in OWNED if pid not in live]:
                del OWNED[pid]
        for pid in ended:
            if pid in OWNED:
                continue
            try:
                waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                pass
