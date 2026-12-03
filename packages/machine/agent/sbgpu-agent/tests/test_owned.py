"""PID 1's orphan reaper and the children the agent waits on itself (owned.py, #186).  Real children of the test
process only: nothing here signals or reaps anything else."""

import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import host, main, owned, proctree, provision, terminal  # noqa: E402

LINUX = sys.platform.startswith("linux")


def ended(pid, timeout=5.0):
    """Wait (without reaping) until pid is a zombie."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            with open("/proc/%d/stat" % pid, "rb") as f:
                st = f.read()
        except OSError:
            return
        if st[st.rfind(b")") + 2:].split()[0] == b"Z":
            return
        time.sleep(0.01)
    raise AssertionError("pid %d didn't end" % pid)


def alive(test, pid, expected, timeout=3.0):
    """Whether pid is a live (non-zombie) process, waited for up to `timeout` to match `expected`."""
    end = time.monotonic() + timeout
    while True:
        try:
            with open("/proc/%d/stat" % pid, "rb") as f:
                st = f.read()
            now = st[st.rfind(b")") + 2:].split()[0] != b"Z"
        except OSError:
            now = False
        if now == expected or time.monotonic() > end:
            test.assertEqual(now, expected, pid)
            return
        time.sleep(0.02)


@unittest.skipUnless(LINUX, "the reaper reads /proc")
class ReaperTest(unittest.TestCase):
    def test_an_owned_child_keeps_its_exit_status_through_the_reaper(self):
        # (Codex auto-review on #180, finding 1 at ad81b30: useradd exiting 12, reaped by the heartbeat first, read 0)
        p = owned.Popen(["sh", "-c", "exit 12"])
        ended(p.pid)
        owned.reap()
        self.assertEqual(p.wait(5), 12)
        self.assertNotIn(p.pid, owned.OWNED)  # (released once its owner has read it)

    def test_run_gives_the_real_exit_code_with_the_reaper_running_beside_it(self):
        # (registration under the reaper's lock: a child that ends at once is never taken, over many tries)
        stop = threading.Event()

        def reaper():
            while not stop.is_set():
                owned.reap()
        t = threading.Thread(target=reaper)
        t.start()
        try:
            codes = [owned.run(["sh", "-c", "exit 12"], timeout=10).returncode for _ in range(40)]
        finally:
            stop.set()
            t.join()
        self.assertEqual(codes, [12] * 40)

    def test_the_reaper_waits_while_a_child_is_being_registered(self):
        # (deterministic: the reaper runs after the child has started and ended but before its pid is registered; it
        # must wait for the start to finish, so it sees the pid as owned)
        real, reapers = subprocess.Popen.__init__, []

        def started(self, *a, **k):
            real(self, *a, **k)
            ended(self.pid)
            t = threading.Thread(target=owned.reap)
            t.start()
            t.join(0.5)
            reapers.append(t)
        with mock.patch.object(subprocess.Popen, "__init__", started):
            p = owned.Popen(["sh", "-c", "exit 12"])
        reapers[0].join(5)
        self.assertEqual(p.wait(5), 12)

    def test_an_orphan_that_ended_is_collected(self):
        pid = os.fork()
        if pid == 0:
            os._exit(3)
        ended(pid)
        owned.reap()
        with self.assertRaises(ChildProcessError):
            os.waitpid(pid, os.WNOHANG)

    def test_a_registered_pid_its_owner_reaped_directly_is_released(self):
        # (a terminal's leader is reaped by its own waitpid; a pid gone from /proc is dropped from the registry)
        p = owned.Popen(["sh", "-c", "exit 0"])
        ended(p.pid)
        os.waitpid(p.pid, 0)
        owned.reap()
        self.assertNotIn(p.pid, owned.OWNED)
        p.returncode = 0

    def test_run_kills_and_raises_at_its_timeout(self):
        t0 = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            owned.run(["sleep", "30"], timeout=0.2)
        self.assertLess(time.monotonic() - t0, 2.0)
        self.assertEqual([pid for pid in owned.OWNED if os.path.exists("/proc/%d" % pid)], [])

    def test_a_timeout_ends_a_descendant_that_holds_the_pipe(self):
        # (Codex auto-review on #205 at e5daaf2, finding 2: a grandchild holding stdout made the timeout late and the
        # drain unbounded; the whole process group is killed, so the grandchild ends and the run returns at once)
        with tempfile.TemporaryDirectory() as d:
            pidfile = os.path.join(d, "pid")
            t0 = time.monotonic()
            with self.assertRaises(subprocess.TimeoutExpired):
                owned.run(["sh", "-c", 'sleep 30 & echo $! > "$1"; wait', "sh", pidfile], capture_output=True,
                          timeout=0.3)
            self.assertLess(time.monotonic() - t0, 0.3 + owned.DRAIN_S + 0.5)
            with open(pidfile) as f:
                grandchild = int(f.read())
        alive(self, grandchild, False)

    def test_a_descendant_that_left_the_session_bounds_the_drain(self):
        # (one that escaped the group with setsid keeps the pipe open: the drain gives up after DRAIN_S and closes the
        # pipes, never an unbounded wait)
        with tempfile.TemporaryDirectory() as d:
            pidfile = os.path.join(d, "pid")
            t0 = time.monotonic()
            try:
                with self.assertRaises(subprocess.TimeoutExpired):
                    owned.run(["sh", "-c", 'setsid sleep 30 & echo $! > "$1"; wait', "sh", pidfile],
                              capture_output=True, timeout=0.3)
                self.assertLess(time.monotonic() - t0, 0.3 + owned.DRAIN_S + 1.0)
            finally:
                with open(pidfile) as f:
                    escaped = int(f.read())
                try:
                    os.kill(escaped, signal.SIGKILL)  # (this test's own child, by its recorded pid)
                except ProcessLookupError:
                    pass

    def test_an_error_after_the_child_was_reaped_signals_no_group(self):
        # (Codex auto-review on #205 at 00a56b2, finding 1: once reaped, the pid and its group id may belong to
        # someone else, so the error cleanup must not killpg it)
        killed = []

        class Boom(Exception):
            pass

        real = owned.Popen.communicate

        def communicate(self, *a, **k):
            out = real(self, *a, **k)
            self.wait()  # (reaped by its owner: returncode is set)
            raise Boom()
        with mock.patch.object(owned.Popen, "communicate", communicate), \
                mock.patch.object(owned.os, "killpg", lambda pid, sig: killed.append(pid)):
            with self.assertRaises(Boom):
                owned.run(["sh", "-c", "exit 0"], capture_output=True, timeout=10)
        self.assertEqual(killed, [])

    def test_a_stale_release_leaves_a_reused_pids_new_owner_registered(self):
        # (Codex auto-review on #205 at e5daaf2, finding 1: an old handle's second wait or poll after the kernel
        # reused its pid must not drop the new owner's entry, or the reaper would take the new child's status)
        old = owned.Popen(["sh", "-c", "exit 0"])
        self.assertEqual(old.wait(5), 0)
        new_owner = object()
        with owned.LOCK:
            owned.OWNED[old.pid] = new_owner  # (the pid, reused for a new owned child)
        try:
            self.assertEqual(old.wait(), 0)
            self.assertEqual(old.poll(), 0)
            owned.release(old.pid, old)
            self.assertIs(owned.OWNED.get(old.pid), new_owner)
            owned.release(old.pid, new_owner)
            self.assertNotIn(old.pid, owned.OWNED)
        finally:
            owned.release(old.pid, new_owner)

    def test_run_captures_output(self):
        r = owned.run(["sh", "-c", "echo out; echo err >&2; exit 4"], capture_output=True, text=True, timeout=10)
        self.assertEqual((r.returncode, r.stdout, r.stderr), (4, "out\n", "err\n"))


class EverySpawnIsOwnedTest(unittest.TestCase):
    """The agent's children in container mode, each through owned (a plain subprocess default would bring #186 back)."""

    def test_defaults(self):
        self.assertIs(provision.ensure_member.__defaults__[0], owned.run)
        for fn in (provision.start_daemon, provision.provision, provision._run_bounded, provision.status,
                   provision.drain):
            self.assertIn(owned.Popen, fn.__defaults__, fn.__name__)
        self.assertIs(main.gpu_info.__defaults__[0], owned.run)
        for fn in (host.pair, host.run):  # (the agent host's pairing and the host itself)
            self.assertIn(owned.Popen, fn.__defaults__, fn.__name__)

    def test_no_plain_subprocess_start_left(self):
        here = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sbgpu_agent")
        for mod in (host, main, proctree, provision, terminal):
            with open(os.path.join(here, os.path.basename(mod.__file__))) as f:
                src = f.read()
            for plain in ("subprocess.run(", "subprocess.Popen(", "=subprocess.run", "=subprocess.Popen"):
                self.assertFalse(plain in src, (mod.__name__, plain))
            if mod is not proctree:  # (the container-wide stop reaps everything at the very end, by design)
                self.assertFalse("waitpid(-1" in src, mod.__name__)


if __name__ == "__main__":
    unittest.main()
