"""PID 1's orphan reaper and the children the agent waits on itself (owned.py, #186).  Real children of the test
process only: nothing here signals or reaps anything else."""

import os
import subprocess
import sys
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import main, owned, proctree, provision, terminal  # noqa: E402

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
        with self.assertRaises(subprocess.TimeoutExpired):
            owned.run(["sleep", "30"], timeout=0.2)
        self.assertEqual([pid for pid in owned.OWNED if os.path.exists("/proc/%d" % pid)], [])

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

    def test_no_plain_subprocess_start_left(self):
        here = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sbgpu_agent")
        for mod in (main, proctree, provision, terminal):
            with open(os.path.join(here, os.path.basename(mod.__file__))) as f:
                src = f.read()
            for plain in ("subprocess.run(", "subprocess.Popen(", "=subprocess.run", "=subprocess.Popen"):
                self.assertFalse(plain in src, (mod.__name__, plain))
            if mod is not proctree:  # (the container-wide stop reaps everything at the very end, by design)
                self.assertFalse("waitpid(-1" in src, mod.__name__)


if __name__ == "__main__":
    unittest.main()
