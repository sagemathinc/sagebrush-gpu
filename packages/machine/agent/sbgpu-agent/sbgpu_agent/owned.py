"""Children the agent starts and waits on itself, kept from PID 1's orphan reaper (#186).

In container mode the agent is PID 1 and collects orphans that ended (DESIGN.md section 1.3).  A plain
waitpid(-1) there would also take the exit status of a child the agent is waiting on (useradd, the member service,
ps, a terminal's leader): its owner would then read 0, and a failure would pass as success.  So every such child is
started through Popen or run below, which register its pid under LOCK before anyone can reap it, and reap()
collects only ended children that aren't registered.  An owner's own wait releases the pid."""

import os
import subprocess
import threading

LOCK = threading.RLock()
OWNED = set()


class Popen(subprocess.Popen):
    """subprocess.Popen, registered as owned from its start until its owner has read its exit status."""

    def __init__(self, *a, **k):
        with LOCK:  # (registered before reap() can look: it takes the same lock)
            super().__init__(*a, **k)
            OWNED.add(self.pid)

    def poll(self):
        code = super().poll()
        if code is not None:
            release(self.pid)
        return code

    def wait(self, timeout=None):
        code = super().wait(timeout)
        release(self.pid)
        return code


def run(argv, input=None, capture_output=False, timeout=None, **kw):
    """subprocess.run's common form (no check=), through Popen above."""
    if capture_output:
        kw["stdout"] = kw["stderr"] = subprocess.PIPE
    with Popen(argv, stdin=kw.pop("stdin", subprocess.PIPE if input is not None else None), **kw) as p:
        try:
            out, err = p.communicate(input, timeout=timeout)
        except subprocess.TimeoutExpired:
            p.kill()
            p.communicate()
            raise
        except BaseException:
            p.kill()
            raise
    return subprocess.CompletedProcess(argv, p.returncode, out, err)


def release(pid):
    """Its owner has read pid's exit status (or will never): the reaper may collect that pid again."""
    with LOCK:
        OWNED.discard(pid)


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
            OWNED.intersection_update(live)
        for pid in ended:
            if pid in OWNED:
                continue
            try:
                waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                pass
