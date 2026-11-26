"""The agent's half of `sagebrush remote --provisioned` (sbgpu_agent/provision.py), against a stub `sagebrush` that
follows remote-compute's PROVISIONED note r2: it reads the token from the inherited fd, records what it was given
(argv, environment, the token, the fds it holds), and then does what its script for that run says: print the
enrolled line and serve until SIGTERM, or exit with a given code."""

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sbgpu_agent import provision as P  # noqa: E402

TOKEN = b"spt_" + b"Q" * 40 + b"_-" + b"9" * 20

STUB = r'''#!%(python)s
import json, os, signal, sys, time
home = os.environ["HOME"]
def load(name, default):
    try:
        return json.load(open(os.path.join(home, name)))
    except FileNotFoundError:
        return default
argv = sys.argv[1:]
if argv[:2] == ["remote", "status"]:
    print(json.dumps(load("status.json", {})))
    sys.exit(0)
if argv[:2] == ["remote", "drain"]:
    with open(os.path.join(home, "drain.log"), "a") as f:
        f.write(json.dumps(argv) + "\n")
    d = load("drain.json", {"left": {"pending_saves": []}})
    time.sleep(d.get("sleep", 0))
    print(json.dumps(d["left"]))
    sys.exit(d.get("exit", 0))
runs = load("runs.json", [])
n = len(runs)
fd = int(argv[argv.index("--token-fd") + 1])
token = b""
while True:
    chunk = os.read(fd, 65536)
    if not chunk:
        break
    token += chunk
os.close(fd)
fds = {}
for x in os.listdir("/proc/self/fd"):
    try:
        fds[x] = os.readlink("/proc/self/fd/" + x)
    except OSError:
        pass
runs.append({"argv": argv, "env": dict(os.environ), "token": token.decode(), "fds": fds, "pid": os.getpid()})
json.dump(runs, open(os.path.join(home, "runs.json"), "w"))
script = load("script.json", [{"enroll": "r1"}])
step = script[min(n, len(script) - 1)]
for line in step.get("before", []):
    sys.stdout.write(line + "\n")
    sys.stdout.flush()
if "exit" in step:
    sys.exit(step["exit"])
if "raw" in step:
    sys.stdout.write(step["raw"])
    sys.stdout.flush()
else:
    print(json.dumps({"event": "enrolled", "remote_id": step["enroll"], "expires_at": "2026-12-01T00:00:00.000Z"}),
          flush=True)
if step.get("ignore_term"):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
else:
    signal.signal(signal.SIGTERM, lambda *a: sys.exit(0))
while True:
    time.sleep(1)
'''


class Base(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="sbgpu-prov-")
        self.addCleanup(subprocess.run, ["rm", "-rf", self.home])
        self.sagebrush = os.path.join(self.home, "sagebrush")
        with open(self.sagebrush, "w") as f:
            f.write(STUB % {"python": sys.executable})
        os.chmod(self.sagebrush, 0o755)
        self.member = P.Member("student", os.getuid(), os.getgid(), self.home)
        self.procs = []
        self.reported = []

    def tearDown(self):
        for p in self.procs:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait()
            p.stdout.close()

    def script(self, steps):
        json.dump(steps, open(os.path.join(self.home, "script.json"), "w"))

    def runs(self):
        try:
            return json.load(open(os.path.join(self.home, "runs.json")))
        except FileNotFoundError:
            return []

    def tokens(self, n):
        self.issued = [bytearray(TOKEN + b"%d" % i) for i in range(n)]
        it = iter(self.issued)
        return lambda: next(it)

    def provision(self, n_tokens=3, **kw):
        kw.setdefault("timeout", 10)
        proc, rid = P.provision(self.member, self.tokens(n_tokens), self.reported.append, switch=False,
                                sagebrush=self.sagebrush, **kw)
        self.procs.append(proc)
        return proc, rid


class TestHandoff(Base):
    def test_enrolls_and_reports_the_remote_id_once(self):
        proc, rid = self.provision()
        self.assertEqual(rid, "r1")
        self.assertEqual(self.reported, ["r1"])
        self.assertIsNone(proc.poll())  # (the daemon stays in the foreground)
        run, = self.runs()
        self.assertEqual(run["argv"][:3], ["remote", "--provisioned", "--token-fd"])
        self.assertEqual(len(run["argv"]), 4)
        self.assertEqual(run["token"], (TOKEN + b"0").decode())

    def test_the_token_is_never_in_argv_env_or_a_file(self):
        self.provision()
        run, = self.runs()
        tok = (TOKEN + b"0").decode()
        self.assertFalse(any(tok in a for a in run["argv"]))
        self.assertFalse(any(tok in k or tok in v for k, v in run["env"].items()))
        self.assertFalse(any("TOKEN" in k for k in run["env"]))
        for dirpath, _, files in os.walk(self.home):
            for name in files:
                with open(os.path.join(dirpath, name), "rb") as f:
                    data = f.read()
                if name != "runs.json":  # (the stub's own record of what it read)
                    self.assertNotIn(tok.encode(), data, name)

    def test_the_agents_copy_is_zeroed(self):
        self.provision()
        self.assertEqual(bytes(self.issued[0]), bytes(len(self.issued[0])))

    def test_a_clean_minimal_environment(self):
        with mock.patch.dict(os.environ, {"SBGPU_PREFIX": "/x", "SAGEBRUSH_SECRET_TOKEN": "nope", "RUNPOD_API_KEY": "k"}):
            self.provision()
        run, = self.runs()
        env = dict(run["env"])
        env.pop("PWD", None)  # (the interpreter's own addition, if any)
        self.assertEqual(env, {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": self.home, "USER": "student",
                               "LOGNAME": "student", "LANG": "C.UTF-8", "XDG_RUNTIME_DIR": "/run/user/%d" % os.getuid()})

    def test_only_the_token_fd_is_inherited(self):
        extra = os.open(os.devnull, os.O_RDONLY)  # (an fd of the agent's, not marked to pass)
        self.addCleanup(os.close, extra)
        os.set_inheritable(extra, True)
        self.provision()
        run, = self.runs()
        targets = [t for fd, t in run["fds"].items() if int(fd) > 2]
        self.assertNotIn(os.devnull, targets)  # (the agent's own fd isn't there)
        self.assertFalse([t for t in targets if t.startswith("pipe:")])  # (nor a pipe: the token fd was closed after reading)

    def test_the_agent_keeps_no_pipe_end(self):
        before = set(os.listdir("/proc/self/fd"))
        proc, _ = self.provision()
        after = set(os.listdir("/proc/self/fd"))
        self.assertEqual(after - before, {str(proc.stdout.fileno())})

    def test_lines_before_the_enrolled_line_are_skipped(self):
        self.script([{"enroll": "rABC_9-x", "before": ["starting", "{\"event\":\"other\"}", "[1]"]}])
        self.assertEqual(self.provision()[1], "rABC_9-x")

    def test_a_bad_token_never_starts_a_daemon(self):
        for bad in (bytearray(b""), bytearray(b"x" * (P.TOKEN_MAX + 1)), b"bytes-not-bytearray", "str",
                    bytearray(b"two\nlines")):
            with self.assertRaises(P.ProvisionError):
                P.start_daemon(self.member, bad, switch=False, sagebrush=self.sagebrush)
        self.assertEqual(self.runs(), [])
        P.start_daemon(self.member, bytearray(b"x" * P.TOKEN_MAX), switch=False, sagebrush=self.sagebrush).kill()

    def test_as_the_member_in_production(self):
        seen = {}

        def popen(argv, **kw):
            seen.update(kw)
            raise OSError("stop here")
        with self.assertRaises(OSError):
            P.start_daemon(self.member, bytearray(TOKEN), popen=popen, sagebrush=self.sagebrush)
        self.assertEqual((seen["user"], seen["group"], seen["extra_groups"]), (os.getuid(), os.getgid(), []))
        self.assertTrue(seen["start_new_session"])
        self.assertIs(seen["stdin"], subprocess.DEVNULL)
        self.assertEqual(len(seen["pass_fds"]), 1)


class TestOutcomes(Base):
    def test_a_refused_or_spent_token_gets_a_fresh_one(self):
        for code in (10, 11, 13):
            self.setUp()
            self.script([{"exit": code}, {"enroll": "r2"}])
            proc, rid = self.provision()
            self.assertEqual(rid, "r2", code)
            self.assertEqual([r["token"] for r in self.runs()], [(TOKEN + b"0").decode(), (TOKEN + b"1").decode()])
            self.assertEqual(self.reported, ["r2"])

    def test_after_max_tokens_the_machine_is_replaced(self):
        self.script([{"exit": 10}, {"exit": 13}, {"exit": 11}, {"enroll": "r9"}])
        with self.assertRaises(P.ReplaceMachine):
            self.provision(n_tokens=5)
        self.assertEqual(len(self.runs()), P.MAX_TOKENS)
        self.assertEqual(self.reported, [])

    def test_other_exits_are_final(self):
        for code, outcome in ((2, "usage"), (3, "revoked"), (4, "replaced"), (12, "runtime"), (0, "stopped"),
                              (7, "unknown")):
            self.setUp()
            self.script([{"exit": code}, {"enroll": "r2"}])
            with self.assertRaises(P.ProvisionError) as e:
                self.provision()
            self.assertEqual(e.exception.outcome, outcome, code)
            self.assertEqual(len(self.runs()), 1, code)

    def test_a_bad_enrolled_line(self):
        for step in ({"enroll": "x1"}, {"enroll": "r" + "a" * 128}, {"enroll": "r1 2"}, {"enroll": ""},
                     {"raw": "x" * (P.LINE_MAX + 2)}):
            self.setUp()
            self.script([step])
            with self.assertRaises(P.ProvisionError) as e:
                self.provision()
            self.assertEqual(e.exception.outcome, "enroll-line", step)

    def test_too_many_lines_before_it(self):
        self.script([{"enroll": "r1", "before": ["x"] * P.ENROLL_LINES_MAX}])
        with self.assertRaises(P.ProvisionError) as e:
            self.provision()
        self.assertEqual(e.exception.outcome, "enroll-line")
        self.script([{"enroll": "r1", "before": ["x"] * (P.ENROLL_LINES_MAX - 1)}])
        self.setUp()
        self.script([{"enroll": "r1", "before": ["x"] * (P.ENROLL_LINES_MAX - 1)}])
        self.assertEqual(self.provision()[1], "r1")

    def test_a_silent_daemon_times_out_and_is_stopped(self):
        self.script([{"raw": ""}])
        started = time.monotonic()
        with self.assertRaises(P.ProvisionError) as e:
            self.provision(timeout=0.5)
        self.assertEqual(e.exception.outcome, "enroll-timeout")
        self.assertLess(time.monotonic() - started, 8)
        self.assertGone()

    def test_a_bad_line_stops_the_daemon_it_came_from(self):
        self.script([{"enroll": "bad id"}])
        with self.assertRaises(P.ProvisionError):
            self.provision()
        self.assertGone()

    def assertGone(self):
        pid = self.runs()[-1]["pid"]
        with self.assertRaises(ProcessLookupError):  # (stopped and reaped, not left running)
            os.kill(pid, 0)


class TestStatusAndDrain(Base):
    STATUS = {"version": "x", "remote_id": "r1", "connected": True,
              "pending_sync": {"files": 2, "bytes": 1000}, "pending_saves": [{"name": "w", "bytes": 500, "done_bytes": 200}],
              "last_saved_to_cloud": None, "local_only": {"files": 0, "bytes": 0}, "kernels": [], "draining": False}

    def test_status_and_dirty_bytes(self):
        json.dump(self.STATUS, open(os.path.join(self.home, "status.json"), "w"))
        st = P.status(self.member, switch=False, sagebrush=self.sagebrush)
        self.assertEqual(st["remote_id"], "r1")
        self.assertEqual(P.dirty_bytes(st), 1300)

    def test_dirty_bytes_refuses_a_malformed_status(self):
        for bad in ({}, {"pending_sync": {"bytes": -1}, "pending_saves": []}, {"pending_sync": {"bytes": 1}, "pending_saves": {}},
                    {"pending_sync": {"bytes": 1.5}, "pending_saves": []}, {"pending_sync": {"bytes": True}, "pending_saves": []},
                    {"pending_sync": {"bytes": 1}, "pending_saves": [{"bytes": 1}]}, {"pending_sync": None, "pending_saves": []}):
            self.assertIsNone(P.dirty_bytes(bad), bad)
        self.assertEqual(P.dirty_bytes({"pending_sync": {"bytes": 0}, "pending_saves": [{"bytes": 5, "done_bytes": 9}]}), 0)

    def test_status_unreadable_is_none(self):
        with open(os.path.join(self.home, "status.json"), "w") as f:
            f.write("[]")
        self.assertIsNone(P.status(self.member, switch=False, sagebrush=self.sagebrush))
        with open(os.path.join(self.home, "status.json"), "w") as f:
            f.write(json.dumps({"x": "y" * P.STATUS_MAX}))
        self.assertIsNone(P.status(self.member, switch=False, sagebrush=self.sagebrush))
        self.assertIsNone(P.status(self.member, switch=False, sagebrush=self.home + "/missing"))

    def test_the_reserve_matches_the_ledgers(self):
        self.assertEqual(P.final_save_reserve_seconds(0), 60)
        self.assertEqual(P.final_save_reserve_seconds(1), 61)
        self.assertEqual(P.final_save_reserve_seconds(20_000_000), 61)
        self.assertEqual(P.final_save_reserve_seconds(20_000_001), 62)
        self.assertEqual(P.final_save_reserve_seconds(10 ** 15), 3600)
        for bad in (None, -1, 1.0, True):
            self.assertEqual(P.final_save_reserve_seconds(bad), 3600)

    def test_drain_within_the_reserve_then_stop(self):
        proc, _ = self.provision()
        json.dump({"left": {"pending_saves": [], "pending_sync": {"files": 0, "bytes": 0}}},
                  open(os.path.join(self.home, "drain.json"), "w"))
        left, code = P.drain(self.member, proc, 40_000_000, switch=False, sagebrush=self.sagebrush, grace=2)
        self.assertEqual(left["pending_sync"], {"files": 0, "bytes": 0})
        self.assertEqual(code, 0)
        argv, = [json.loads(l) for l in open(os.path.join(self.home, "drain.log"))]
        self.assertEqual(argv, ["remote", "drain", "--timeout", str(62 - 4), "--json"])

    def test_a_drain_that_overruns_is_cut_and_the_daemon_still_stopped(self):
        proc, _ = self.provision()
        json.dump({"left": {}, "sleep": 30}, open(os.path.join(self.home, "drain.json"), "w"))
        with mock.patch.object(P, "final_save_reserve_seconds", lambda d: 3):
            started = time.monotonic()
            left, code = P.drain(self.member, proc, 0, switch=False, sagebrush=self.sagebrush, grace=1)
        self.assertIsNone(left)
        self.assertEqual(code, 0)
        self.assertLess(time.monotonic() - started, 10)

    def test_a_daemon_ignoring_sigterm_is_killed(self):
        self.script([{"enroll": "r1", "ignore_term": True}])
        proc, _ = self.provision()
        time.sleep(0.3)  # (its handler set)
        self.assertEqual(P.stop(proc, grace=0.5), -signal.SIGKILL)


class TestMember(unittest.TestCase):
    def test_made_when_absent_and_never_root(self):
        import pwd
        calls = []
        made = {}

        def getpwnam(name):
            if name not in made:
                raise KeyError(name)
            return made[name]

        def run(argv, **kw):
            calls.append(argv)
            made["student"] = pwd.struct_passwd(("student", "x", 1001, 1001, "", "/home/student", "/bin/bash"))
            return subprocess.CompletedProcess(argv, 0)
        dirs = []
        m = P.ensure_member(run=run, getpwnam=getpwnam, makedirs=lambda p, mode, exist_ok: dirs.append((p, mode)),
                            chown=lambda p, u, g: dirs.append((p, u, g)), chmod=lambda p, mode: dirs.append((p, mode)))
        self.assertEqual((m.uid, m.gid, m.home), (1001, 1001, "/home/student"))
        self.assertEqual(calls, [["useradd", "--create-home", "--shell", "/bin/bash", "--user-group", "student"]])
        self.assertEqual(dirs, [("/run/user/1001", 0o700), ("/run/user/1001", 1001, 1001), ("/run/user/1001", 0o700)])
        for uid, gid in ((0, 1001), (1001, 0)):
            made["student"] = pwd.struct_passwd(("student", "x", uid, gid, "", "/root", "/bin/bash"))
            with self.assertRaises(P.ProvisionError):
                P.ensure_member(run=run, getpwnam=getpwnam, makedirs=lambda *a, **k: None, chown=lambda *a: None,
                                chmod=lambda *a: None)
        del made["student"]
        with self.assertRaises(P.ProvisionError):
            P.ensure_member(run=lambda argv, **kw: subprocess.CompletedProcess(argv, 9), getpwnam=getpwnam,
                            makedirs=lambda *a, **k: None, chown=lambda *a: None, chmod=lambda *a: None)


if __name__ == "__main__":
    unittest.main()
