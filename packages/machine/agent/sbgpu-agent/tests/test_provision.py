"""The agent's half of `sagebrush remote --provisioned` (sbgpu_agent/provision.py), against a stub `sagebrush` that
follows remote-compute's PROVISIONED note r2: it reads the token from the inherited fd, records what it was given
(argv, environment, the token, the fds it holds), and then does what its script for that run says: print the
enrolled line and serve until SIGTERM, or exit with a given code."""

import gc
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import warnings
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sbgpu_agent import provision as P  # noqa: E402
from sbgpu_agent.control import ControlError  # noqa: E402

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
if step.get("holder"):
    holder = os.fork()  # (a child that keeps the daemon's stdout open after the daemon itself exits)
    if holder == 0:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        time.sleep(600)
        os._exit(0)
    with open(os.path.join(home, "children"), "a") as f:
        f.write(str(holder) + "\n")
if "exit" in step:
    sys.exit(step["exit"])
if "child" in step:
    child = os.fork()
    if child == 0:
        if step["child"] == "own_group":
            os.setpgid(0, 0)  # (still in the daemon's session, out of its process group)
        elif step["child"] == "own_session":
            os.setsid()  # (out of the daemon's group and session both)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        while True:
            time.sleep(1)
    with open(os.path.join(home, "children"), "a") as f:
        f.write(str(child) + "\n")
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


def write_json(path, obj):
    with open(path, "w") as f:
        json.dump(obj, f)


def read_json(path):
    with open(path) as f:
        return json.load(f)


class Base(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="sbgpu-prov-")
        self.addCleanup(subprocess.run, ["rm", "-rf", self.home])
        self.sagebrush = os.path.join(self.home, "sagebrush")
        with open(self.sagebrush, "w") as f:
            f.write(STUB % {"python": sys.executable})
        os.chmod(self.sagebrush, 0o755)
        self.member = P.Member("student", os.getuid(), os.getgid(), self.home)
        self.procs = getattr(self, "procs", [])  # (a test that runs setUp again keeps the daemons to stop)
        self.reported = []

    def tearDown(self):
        # (the stub's own children, by pid, only while still the stub's: their cmdline names the stub)
        try:
            with open(os.path.join(self.home, "children")) as f:
                kids = [int(x) for x in f.read().split()]
        except FileNotFoundError:
            kids = []
        for pid in kids:
            try:
                with open("/proc/%d/cmdline" % pid, "rb") as f:
                    mine = self.sagebrush.encode() in f.read()
            except OSError:
                mine = False
            if mine:
                os.kill(pid, signal.SIGKILL)
        for p in self.procs:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait()
            if p.stdout is not None:
                p.stdout.close()

    def assertGone(self):
        pid = self.runs()[-1]["pid"]
        with self.assertRaises(ProcessLookupError):  # (stopped and reaped, not left running)
            os.kill(pid, 0)

    def script(self, steps):
        write_json(os.path.join(self.home, "script.json"), steps)

    def runs(self):
        try:
            return read_json(os.path.join(self.home, "runs.json"))
        except FileNotFoundError:
            return []

    def tokens(self, n):
        """fetch_token: the next of n tokens with its handoff number, recording what each request reported; past n,
        control's invalidState."""
        self.issued = [bytearray(TOKEN + b"%d" % i) for i in range(n)]
        self.fetched = []

        def fetch(failed):
            self.fetched.append(failed)
            if len(self.fetched) > n:
                raise RuntimeError("invalidState")
            return self.issued[len(self.fetched) - 1], len(self.fetched)
        return fetch

    def ours(self, uid):
        """The "member's" processes as /proc would list them on a real machine: every daemon the stub ran and every
        child it started, while still running (the tests run as the member, so the real scan would list far more)."""
        pids = [r["pid"] for r in self.runs()]
        try:
            with open(os.path.join(self.home, "children")) as f:
                pids += [int(x) for x in f.read().split()]
        except FileNotFoundError:
            pass
        out = []
        for pid in pids:
            try:
                with open("/proc/%d/stat" % pid) as f:
                    fields = f.read().rsplit(")", 1)[1].split()
            except FileNotFoundError:
                continue
            if fields[0] != "Z":
                out.append((pid, int(fields[3])))
        return out

    def report(self, handoff, rid):
        self.reported.append((handoff, rid))

    def provision(self, n_tokens=3, **kw):
        kw.setdefault("timeout", 10)
        kw.setdefault("processes", lambda uid: [])  # (this test runs as the "member": its own processes aren't one)
        kw.setdefault("report_remote", self.report)
        proc, rid = P.provision(self.member, self.tokens(n_tokens), switch=False, sagebrush=self.sagebrush, **kw)
        self.procs.append(proc)
        return proc, rid


class TestHandoff(Base):
    def test_enrolls_and_reports_the_remote_id_once(self):
        proc, rid = self.provision()
        self.assertEqual(rid, "r1")
        self.assertEqual(self.reported, [(1, "r1")])
        self.assertEqual(self.fetched, [None])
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
        new = set(os.listdir("/proc/self/fd")) - before
        self.assertEqual(len(new), 1)  # (only the daemon's stdout, which a reader thread now owns)
        self.assertTrue(os.readlink("/proc/self/fd/" + new.pop()).startswith("pipe:"))
        self.assertIsNone(proc.stdout)

    def test_a_retried_handoff_leaves_no_pipe_end_of_the_failed_one(self):
        self.script([{"exit": 10}, {"exit": 13}, {"enroll": "r3"}])
        before = set(os.listdir("/proc/self/fd"))
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", ResourceWarning)
            self.provision()
            gc.collect()  # (a pipe left to the garbage collector would be closed here, with a warning)
        self.assertEqual([w for w in caught if issubclass(w.category, ResourceWarning)], [])
        self.assertEqual(len(set(os.listdir("/proc/self/fd")) - before), 1)  # (the last daemon's stdout only)

    def test_later_output_never_blocks_the_daemon(self):
        self.script([{"enroll": "r1"}])
        proc, _ = self.provision()
        # (the stub serves quietly; a daemon writing far past a pipe's 64 KiB must not block: the reader drops it)
        flood = subprocess.Popen([sys.executable, "-c", "import os,sys; os.write(1, b'x' * 1000000)"],
                                 stdout=subprocess.PIPE)
        P._discard(flood)
        self.assertEqual(flood.wait(10), 0)
        self.assertIsNone(proc.poll())

    def test_lines_before_the_enrolled_line_are_skipped(self):
        self.script([{"enroll": "rABC_9-x", "before": ["starting", "{\"event\":\"other\"}", "[1]"]}])
        self.assertEqual(self.provision()[1], "rABC_9-x")

    def test_a_bad_token_never_starts_a_daemon(self):
        for bad in (bytearray(b""), bytearray(b"x" * (P.TOKEN_MAX + 1)), b"bytes-not-bytearray", "str",
                    bytearray(b"two\nlines"), bytearray(TOKEN + b"\n"), bytearray(TOKEN + b"\r\n"), bytearray(b"a\rb")):
            with self.assertRaises(P.ProvisionError):
                P.start_daemon(self.member, bad, switch=False, sagebrush=self.sagebrush)
        self.assertEqual(self.runs(), [])
        p = P.start_daemon(self.member, bytearray(b"x" * P.TOKEN_MAX), switch=False, sagebrush=self.sagebrush)
        self.procs.append(p)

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
            self.assertEqual(self.reported, [(2, "r2")])
            # (the next request says why, in the contract's own word)
            self.assertEqual(self.fetched, [None, (1, {10: "refused", 11: "unknown", 13: "token-used"}[code])])

    def test_the_outcome_words_are_the_contracts(self):
        self.assertEqual(P.FRESH_TOKEN, ("refused", "unknown", "token-used"))  # (AGENT_PROVISION_FAILURES)
        self.assertEqual({c: P.OUTCOMES[c] for c in (10, 11, 13)}, {10: "refused", 11: "unknown", 13: "token-used"})

    def test_after_max_tokens_the_last_failure_is_reported_and_the_machine_replaced(self):
        self.script([{"exit": 10}, {"exit": 13}, {"exit": 11}, {"enroll": "r9"}])
        with self.assertRaises(P.ReplaceMachine):
            self.provision(n_tokens=3)  # (the fourth request is control's invalidState)
        self.assertEqual(len(self.runs()), P.MAX_TOKENS)
        self.assertEqual(self.fetched, [None, (1, "refused"), (2, "token-used"), (3, "unknown")])
        self.assertEqual(self.reported, [])

    def test_a_mint_past_the_limit_is_never_used(self):
        self.script([{"exit": 10}, {"exit": 10}, {"exit": 10}, {"enroll": "r9"}])
        with self.assertRaises(P.ReplaceMachine):
            self.provision(n_tokens=4)  # (control answering a fourth token anyway)
        self.assertEqual(len(self.runs()), P.MAX_TOKENS)
        self.assertEqual(bytes(self.issued[3]), bytes(len(self.issued[3])))

    def test_other_exits_are_final(self):
        for code, outcome in ((2, "usage"), (3, "revoked"), (4, "replaced"), (12, "runtime"), (0, "stopped"),
                              (7, "unexpected-exit")):
            self.setUp()
            self.script([{"exit": code}, {"enroll": "r2"}])
            with self.assertRaises(P.ProvisionError) as e:
                self.provision()
            self.assertEqual(e.exception.outcome, outcome, code)
            self.assertEqual(len(self.runs()), 1, code)

    def test_a_bad_enrolled_line(self):
        for step in ({"enroll": "x1"}, {"enroll": "r" + "a" * 128}, {"enroll": "r1 2"}, {"enroll": ""},
                     {"enroll": "r1.2"}, {"enroll": "r.."}, {"enroll": "r"}, {"enroll": "R1"},
                     {"raw": "x" * (P.LINE_MAX + 2)}, {"raw": "x" * (P.LINE_MAX + 1)}):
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

    def test_a_lost_ack_is_retried_against_the_same_daemon(self):
        calls = []

        def flaky(handoff, rid):
            calls.append((handoff, rid))
            if len(calls) < P.REPORT_TRIES:
                raise ControlError(None, "network: OSError") if len(calls) == 1 else ControlError(503, "HTTP 503")
        proc, rid = self.provision(report_remote=flaky)
        self.assertEqual(calls, [(1, "r1")] * P.REPORT_TRIES)
        self.assertEqual(len(self.runs()), 1)
        self.assertIsNone(proc.poll())

    def test_an_ack_that_never_lands_stops_the_daemon(self):
        def down(handoff, rid):
            raise ControlError(None, "network: OSError")
        with self.assertRaises(ControlError):
            self.provision(report_remote=down)
        self.assertEqual(len(self.runs()), 1)
        self.assertGone()

    def test_a_refused_ack_is_final_after_one_call(self):
        """SEC #155 S6: 400, 401, 403 and 409 are the contract's or the token's refusals, not a lost answer."""
        for status in (400, 401, 403, 409):
            self.setUp()
            calls = []

            def refuse(handoff, rid):
                calls.append(rid)
                raise ControlError(status, "HTTP %d" % status)
            with self.assertRaises(ControlError):
                self.provision(report_remote=refuse)
            self.assertEqual(calls, ["r1"], status)
            self.assertGone()
        self.setUp()
        calls = []

        def broken(handoff, rid):
            calls.append(rid)
            raise ValueError("not a control-plane failure")
        with self.assertRaises(ValueError):
            self.provision(report_remote=broken)
        self.assertEqual(calls, ["r1"])

    def test_what_is_retryable(self):
        for e, want in ((ControlError(None, "network"), True), (ControlError(500, ""), True),
                        (ControlError(503, ""), True), (ControlError(429, ""), True), (ControlError(400, ""), False),
                        (ControlError(401, ""), False), (ControlError(403, ""), False), (ControlError(409, ""), False),
                        (ControlError(404, ""), False), (RuntimeError("x"), False), (OSError("x"), False)):
            self.assertEqual(P.retryable(e), want, (type(e).__name__, getattr(e, "status", "-")))

    def test_any_error_after_the_start_stops_the_daemon(self):
        def boom(proc, timeout):
            deadline = time.monotonic() + 10
            while not self.runs() and time.monotonic() < deadline:  # (the daemon has started and read its token)
                time.sleep(0.05)
            raise OSError("boom")
        with mock.patch.object(P, "wait_enrolled", boom):
            with self.assertRaises(OSError):
                self.provision()
        self.assertGone()



class TestStopEverything(Base):
    """SEC #155 S4: the leader exiting proves nothing about what it started."""

    def children(self):
        with open(os.path.join(self.home, "children")) as f:
            return [int(x) for x in f.read().split()]

    def alive(self, pid, settle=3.0):
        """Whether pid still runs (not a zombie) once `settle` seconds have passed (a SIGKILL lands asynchronously)."""
        deadline = time.monotonic() + settle
        while True:
            try:
                with open("/proc/%d/stat" % pid) as f:
                    running = f.read().rsplit(")", 1)[1].split()[0] != "Z"
            except FileNotFoundError:
                running = False
            if not running or time.monotonic() >= deadline:
                return running
            time.sleep(0.05)

    def test_a_child_ignoring_sigterm_dies_with_the_leader(self):
        self.script([{"enroll": "r1", "child": "same_group"}])
        proc, _ = self.provision()
        time.sleep(0.3)
        child, = self.children()
        self.assertTrue(self.alive(child, settle=0))
        self.assertEqual(P.stop(proc, grace=1), 0)  # (the leader left on SIGTERM; its child ignored it)
        self.assertFalse(self.alive(child))

    def test_a_child_in_its_own_group_is_swept_from_the_session(self):
        self.script([{"enroll": "r1", "child": "own_group"}])
        proc, _ = self.provision()
        time.sleep(0.3)
        child, = self.children()
        P.stop(proc, grace=1, uid=os.getuid(), processes=self.ours)
        self.assertFalse(self.alive(child))

    def test_a_child_in_its_own_session_is_swept_on_a_failed_handoff(self):
        """SEC #155 S4: setsid leaves the group and the session; the sweep is by the member's uid."""
        self.script([{"enroll": "bad id", "child": "own_session"}])
        with self.assertRaises(P.ProvisionError):
            self.provision(processes=self.sweep_only())
        child, = self.children()
        self.assertFalse(self.alive(child))

    def test_a_child_in_its_own_session_is_swept_on_a_planned_stop(self):
        self.script([{"enroll": "r1", "child": "own_session"}])
        proc, _ = self.provision()
        time.sleep(0.3)
        child, = self.children()
        self.assertTrue(self.alive(child, settle=0))
        P.drain(self.member, proc, 0, switch=False, sagebrush=self.sagebrush, grace=1, processes=self.ours)
        self.assertFalse(self.alive(child))

    def sweep_only(self):
        """A lister that is empty for provision()'s own checks (before the handoffs, after enrollment) and real for
        the stop's sweep: seen from the stop, every process of the member's."""
        calls = []

        def processes(uid):
            calls.append(uid)
            return self.ours(uid) if len(calls) > 2 else []
        return processes

    def test_the_real_scan_is_never_swept_for_the_agents_own_uid(self):
        # (never the real scan and the real kill here: with the guard gone, that would SIGKILL every process of the
        # user running the tests.  The scan and the kill are fakes, so a missing guard fails this row and kills nothing.)
        scans, kills = [], []

        def fake_scan(uid, proc_root="/proc"):
            scans.append(uid)
            return [(2 ** 22 + 7, 2 ** 22 + 7)] if len(scans) == 1 else []
        with mock.patch.object(P, "member_processes", fake_scan), \
                mock.patch.object(P.os, "kill", lambda pid, sig: kills.append((pid, sig))):
            with self.assertRaises(P.ProvisionError) as e:
                P.sweep_member(os.getuid())
        self.assertEqual(e.exception.outcome, "sweep-own-uid")
        self.assertEqual((scans, kills), ([], []))

    def test_a_failed_handoffs_children_die_before_the_next(self):
        self.script([{"enroll": "bad id", "child": "same_group"}])  # (a failed handoff whose daemon had a child)
        with self.assertRaises(P.ProvisionError):
            self.provision(processes=self.sweep_only())
        child, = self.children()
        self.assertFalse(self.alive(child))


class TestGate(unittest.TestCase):
    """SEC #155 S5: provisioning and the member's sessions never overlap."""

    def test_admit_only_after_a_successful_handoff(self):
        g = P.MemberGate()
        with self.assertRaises(P.ProvisionError):
            g.admit()  # (before provisioning)
        with g.handoff():
            with self.assertRaises(P.ProvisionError):
                g.admit()  # (during it)
            with self.assertRaises(P.ProvisionError):
                with g.handoff():  # (no second handoff beside it)
                    pass
        g.admit()
        with self.assertRaises(P.ProvisionError):
            with g.handoff():  # (none after provisioning)
                pass

    def test_a_failed_handoff_admits_nothing(self):
        g = P.MemberGate()
        with self.assertRaises(KeyError):
            with g.handoff():
                raise KeyError("x")
        with self.assertRaises(P.ProvisionError):
            g.admit()
        with g.handoff():  # (and may be tried again)
            pass
        g.admit()


class TestLineBound(Base):
    """SEC #155 H4: LINE_MAX bytes in all, the newline included."""

    def enrolled_line(self, size):
        head = '{"event":"enrolled","remote_id":"r1","pad":"'
        line = head + "x" * (size - len(head) - 3) + '"}\n'
        self.assertEqual(len(line.encode()), size)
        return line

    def test_a_line_of_exactly_line_max_is_taken(self):
        self.script([{"raw": self.enrolled_line(P.LINE_MAX)}])
        self.assertEqual(self.provision()[1], "r1")

    def test_a_line_one_past_line_max_is_refused(self):
        self.script([{"raw": self.enrolled_line(P.LINE_MAX + 1)}])
        with self.assertRaises(P.ProvisionError) as e:
            self.provision()
        self.assertEqual(e.exception.outcome, "enroll-line")


class TestLifecycleEdges(Base):
    """Codex #155 (at 9e78a94f) findings 1-4.  Every sweep here is a fake scan and, where it would kill, a fake kill."""

    def test_an_exit_is_seen_though_a_child_keeps_stdout_open(self):
        """1: the daemon exits 10 while a child it forked still holds its stdout; that is still `refused`."""
        self.script([{"exit": 10, "holder": True}, {"enroll": "r2"}])
        started = time.monotonic()
        proc, rid = self.provision(timeout=20)
        self.assertEqual(rid, "r2")
        self.assertEqual(self.fetched, [None, (1, "refused")])
        self.assertLess(time.monotonic() - started, 10)  # (not the enroll timeout)

    def high_fd_popen(self, target=1500):
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        if soft <= target:
            if hard != resource.RLIM_INFINITY and hard <= target:
                self.skipTest("no descriptor past 1500 here")
            resource.setrlimit(resource.RLIMIT_NOFILE, (target + 64, hard))
            self.addCleanup(resource.setrlimit, resource.RLIMIT_NOFILE, (soft, hard))

        def popen(argv, **kw):
            p = subprocess.Popen(argv, **kw)
            os.dup2(p.stdout.fileno(), target)
            p.stdout.close()
            p.stdout = os.fdopen(target, "rb")
            return p
        return popen

    def test_output_on_a_descriptor_past_1023_is_read(self):
        """2: select() fails past fd 1023; poll() doesn't."""
        popen = self.high_fd_popen()
        self.assertEqual(P._run_bounded([sys.executable, "-c", "print('ok')"], {}, 1024, 5, popen=popen), b"ok\n")

    def test_drain_stops_the_daemon_whatever_its_helper_does(self):
        """2: an error in drain's helper never skips the daemon's stop."""
        proc, _ = self.provision()
        with mock.patch.object(P, "_run_bounded", side_effect=RuntimeError("helper broke")):
            with self.assertRaises(RuntimeError):
                P.drain(self.member, proc, 0, switch=False, sagebrush=self.sagebrush, grace=1,
                        processes=lambda uid: [])
        self.assertIsNotNone(proc.returncode)

    def test_a_late_helpers_session_is_swept(self):
        """3: on a timeout the helper's session is swept (a descendant that left its group), by its sid."""
        swept = []
        late = [sys.executable, "-c", "import time; time.sleep(60)"]
        self.assertIsNone(P._run_bounded(late, {}, 1024, 0.5, sweep=swept.append))
        self.assertEqual(len(swept), 1)
        seen = []
        fake = lambda uid: []  # noqa: E731
        with mock.patch.object(P, "_run_bounded", lambda *a, **kw: kw["sweep"](4242)), \
                mock.patch.object(P, "sweep_session", lambda sid, uid, processes: seen.append((sid, uid, processes))):
            P.status(self.member, switch=False, sagebrush=self.sagebrush, processes=fake)
            P.drain(self.member, self.provision()[0], 0, switch=False, sagebrush=self.sagebrush, grace=1, processes=fake)
        self.assertEqual(seen, [(4242, os.getuid(), fake)] * 2)  # (status's and drain's helpers, the member's scan)

    def test_the_session_sweep_spares_its_unreaped_leader(self):
        """SEC #155 H2: the leader (pid == sid) is the caller's to reap; the sweep kills only the escaped descendant
        and returns as soon as that one is gone, not after its whole grace."""
        scans, kills = [], []

        def fake_scan(uid):
            scans.append(uid)
            return [(77, 77), (1001, 77)] if len(scans) == 1 else [(77, 77)]
        started = time.monotonic()
        with mock.patch.object(P.os, "kill", lambda pid, sig: kills.append((pid, sig))):
            self.assertTrue(P.sweep_session(77, 4321, fake_scan, grace=5))
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(kills, [(1001, signal.SIGKILL)])
        self.assertEqual(len(scans), 2)

    def test_the_session_sweep_kills_only_that_session(self):
        scans, kills = [], []

        def fake_scan(uid):
            scans.append(uid)
            return [(1001, 77), (1002, 88), (1003, 77)] if len(scans) == 1 else [(1002, 88)]
        with mock.patch.object(P.os, "kill", lambda pid, sig: kills.append((pid, sig))):
            self.assertTrue(P.sweep_session(77, 4321, fake_scan, grace=1))
        self.assertEqual(kills, [(1001, signal.SIGKILL), (1003, signal.SIGKILL)])
        # (the own-uid guard, with the scan and the kill faked: a mutant that drops the guard must fail this row,
        # never kill a real session of the test's uid)
        scans, kills = [], []

        def any_scan(uid, proc_root="/proc"):
            scans.append(uid)
            return [(2 ** 22 + 9, 77)] if len(scans) == 1 else []
        with mock.patch.object(P, "member_processes", any_scan), \
                mock.patch.object(P.os, "kill", lambda pid, sig: kills.append((pid, sig))):
            with self.assertRaises(P.ProvisionError) as e:
                P.sweep_session(77, os.getuid())
        self.assertEqual(e.exception.outcome, "sweep-own-uid")
        self.assertEqual((scans, kills), ([], []))

    def test_a_read_error_is_none_and_the_helper_killed(self):
        """TESTS H12: a read that raises gives None, not the exception, and the helper's group is still killed."""
        swept, real_read, helper = [], os.read, []

        def popen(argv, **kw):  # (records the helper's stdout fd, so only its reads fail)
            p = subprocess.Popen(argv, **kw)
            helper.append(p.stdout.fileno())
            return p

        def failing_read(fd, n):
            if helper and fd == helper[0]:
                raise OSError("EIO")
            return real_read(fd, n)
        late = [sys.executable, "-c", "import time; print('x', flush=True); time.sleep(60)"]
        started = time.monotonic()
        with mock.patch.object(P.os, "read", failing_read):
            self.assertIsNone(P._run_bounded(late, {}, 1024, 5, popen=popen, sweep=swept.append))
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(len(swept), 1)

    def test_every_helper_exit_is_swept_while_unreaped(self):
        """SEC #155 H1: a helper whose child left its group (stdout closed) and which then exits, nonzero or zero:
        its session is still swept, by its own sid, before it is reaped."""
        script = ("import os, sys, time\n"
                  "if os.fork() == 0:\n"
                  "    os.setpgid(0, 0); os.close(1); time.sleep(2); os._exit(0)\n"
                  "print('{}', flush=True); os.close(1); sys.exit(%d)\n")
        for code, want in ((3, None), (0, b"{}\n")):
            pids, swept = [], []

            def popen(argv, **kw):
                p = subprocess.Popen(argv, **kw)
                pids.append(p.pid)
                return p

            def sweep(sid):  # (a fake: records the sid, and checks the helper is still unreaped)
                swept.append((sid, os.waitid(os.P_PID, sid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None))
            out = P._run_bounded([sys.executable, "-c", script % code], {}, 1024, 10, popen=popen, sweep=sweep)
            self.assertEqual(out, want, code)
            self.assertEqual(swept, [(pids[0], True)], code)  # (exited, swept, then reaped)

    def test_a_helper_that_outlives_its_eof_is_swept(self):
        """Codex F3: stdout closed (EOF) but the helper itself still running past the deadline: the same cleanup."""
        swept = []
        lingering = [sys.executable, "-c", "import os, time; os.close(1); time.sleep(60)"]
        started = time.monotonic()
        self.assertIsNone(P._run_bounded(lingering, {}, 1024, 0.5, sweep=swept.append))
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(len(swept), 1)

    def test_a_real_reader_that_cannot_start_closes_the_pipe(self):
        """SEC #155 H3: the real _discard, its thread unable to start: the daemon's stdout is closed (no reader owns
        it), the daemon is stopped, nothing is acked."""
        import threading
        procs = []

        def popen(argv, **kw):
            p = subprocess.Popen(argv, **kw)
            procs.append(p)
            return p
        with mock.patch.object(threading.Thread, "start", side_effect=RuntimeError("can't start new thread")):
            with self.assertRaises(RuntimeError):
                self.provision(popen=popen)
        p, = procs
        self.assertTrue(p.stdout is None or p.stdout.closed)
        self.assertIsNotNone(p.returncode)
        self.assertEqual(self.reported, [])

    def test_discard_closes_its_stream_itself_when_its_thread_cannot_start(self):
        """H3, directly (TESTS P3, Codex's note): _discard closes the stream before the error goes up, whatever its
        caller then does."""
        import threading
        r, w = os.pipe()
        os.close(w)

        class Proc:
            stdout = os.fdopen(r, "rb")
        proc = Proc()
        stream = proc.stdout
        with mock.patch.object(threading.Thread, "start", side_effect=RuntimeError("can't start new thread")):
            with self.assertRaises(RuntimeError):
                P._discard(proc)
        self.assertTrue(stream.closed)

    def test_a_reader_that_cannot_start_stops_the_daemon_and_acks_nothing(self):
        """4: the reader thread starts before the ack, inside the cleanup."""
        with mock.patch.object(P, "_discard", side_effect=RuntimeError("can't start new thread")):
            with self.assertRaises(RuntimeError):
                self.provision()
        self.assertEqual(self.reported, [])
        self.assertGone()


class TestNoOtherMemberProcess(Base):
    """SEC #155 S1: another process of the member's uid could read the token through /proc/<daemon>/fd/<N>."""

    def test_a_member_process_before_the_handoff_refuses_it(self):
        with self.assertRaises(P.ProvisionError) as e:
            self.provision(processes=lambda uid: [(4242, 4242)])
        self.assertEqual(e.exception.outcome, "member-process")
        self.assertEqual(self.fetched, [])  # (no token asked for, no daemon started)
        self.assertEqual(self.runs(), [])

    def test_a_member_process_before_a_later_handoff_refuses_it_and_zeroes_its_token(self):
        self.script([{"exit": 10}, {"enroll": "r2"}])
        seen = []

        def processes(uid):
            seen.append(uid)
            # (one appears while the second token is fetched: seen right after it, before any daemon gets it)
            return [(4242, 4242)] if len(self.fetched) == 2 and len(seen) == 4 else []
        with self.assertRaises(P.ProvisionError) as e:
            self.provision(processes=processes)
        self.assertEqual(e.exception.outcome, "member-process")
        self.assertEqual(len(self.runs()), 1)  # (the second token never reached a daemon)
        self.assertEqual(bytes(self.issued[1]), bytes(len(self.issued[1])))
        self.assertEqual(self.reported, [])

    def test_provision_runs_in_the_gate_and_opens_it(self):
        g = P.MemberGate()
        self.provision(gate=g)
        g.admit()
        with self.assertRaises(P.ProvisionError) as e:
            self.provision(gate=g)  # (no second provisioning beside the member's sessions)
        self.assertEqual(e.exception.outcome, "member-gate")

    def test_one_outside_the_daemons_session_after_enrollment_fails_it(self):
        seen = []

        def processes(uid):
            seen.append(uid)
            if len(seen) != 3:  # (before the loop, before the handoff, then the stop's sweep: nothing)
                return []
            pid = self.runs()[-1]["pid"]
            return [(pid, pid), (4242, 4242)]  # (after enrollment: one outside the daemon's session)
        with self.assertRaises(P.ProvisionError) as e:
            self.provision(processes=processes)
        self.assertEqual(e.exception.outcome, "member-process")
        self.assertGreaterEqual(len(seen), 3)
        self.assertEqual(set(seen), {os.getuid()})
        self.assertEqual(self.reported, [])
        self.assertGone()

    def test_the_daemons_own_session_is_fine(self):
        def processes(uid):
            runs = self.runs()
            return [(r["pid"], r["pid"]) for r in runs]
        self.assertEqual(self.provision(processes=processes)[1], "r1")

    def test_the_scan_reads_every_uid_and_the_session(self):
        root = tempfile.mkdtemp(prefix="sbgpu-proc-")
        self.addCleanup(subprocess.run, ["rm", "-rf", root])

        def proc(pid, uids, sid, name="sh"):
            os.makedirs(os.path.join(root, str(pid)))
            with open(os.path.join(root, str(pid), "status"), "w") as f:
                f.write("Name:\t%s\nUid:\t%s\nGid:\t0\t0\t0\t0\n" % (name, "\t".join(map(str, uids))))
            with open(os.path.join(root, str(pid), "stat"), "w") as f:
                f.write("%d (%s) S 1 %d %d 0 -1\n" % (pid, name, sid, sid))
        proc(10, (1001, 1001, 1001, 1001), 10)
        proc(11, (0, 0, 1001, 0), 11)  # (saved uid only: it can become the member)
        proc(12, (0, 0, 0, 1001), 12, name="a) b")  # (filesystem uid, and a name with ") " in it)
        proc(13, (0, 0, 0, 0), 13)
        proc(14, (10010, 10010, 10010, 10010), 14)  # (not a prefix match)
        os.makedirs(os.path.join(root, "16"))  # (a zombie of the uid: left out)
        with open(os.path.join(root, "16", "status"), "w") as f:
            f.write("Name:\tz\nUid:\t1001\t1001\t1001\t1001\n")
        with open(os.path.join(root, "16", "stat"), "w") as f:
            f.write("16 (z) Z 1 16 16 0 -1\n")
        os.makedirs(os.path.join(root, "15"))  # (gone meanwhile: no files)
        os.makedirs(os.path.join(root, "self"))
        self.assertEqual(sorted(P.member_processes(1001, root)), [(10, 10), (11, 11), (12, 12)])
        mine = P.member_processes(os.getuid())
        self.assertIn((os.getpid(), os.getsid(0)), mine)


class TestStatusAndDrain(Base):
    STATUS = {"version": "x", "remote_id": "r1", "connected": True,
              "pending_sync": {"files": 2, "bytes": 1000}, "pending_saves": [{"name": "w", "bytes": 500, "done_bytes": 200}],
              "last_saved_to_cloud": None, "local_only": {"files": 0, "bytes": 0}, "kernels": [], "draining": False}

    def test_status_and_dirty_bytes(self):
        write_json(os.path.join(self.home, "status.json"), self.STATUS)
        st = P.status(self.member, switch=False, sagebrush=self.sagebrush, processes=lambda uid: [])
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
        self.assertIsNone(P.status(self.member, switch=False, sagebrush=self.sagebrush, processes=lambda uid: []))
        with open(os.path.join(self.home, "status.json"), "w") as f:
            f.write(json.dumps({"x": "y" * P.STATUS_MAX}))
        self.assertIsNone(P.status(self.member, switch=False, sagebrush=self.sagebrush, processes=lambda uid: []))
        self.assertIsNone(P.status(self.member, switch=False, sagebrush=self.home + "/missing", processes=lambda uid: []))

    def test_output_is_read_bounded_and_the_child_killed(self):
        """SEC #155 S2: never more than limit + 1 bytes held, however much the child writes."""
        held = []
        real = os.read

        def counting(fd, n):
            data = real(fd, n)
            held.append(len(data))
            return data
        flood = [sys.executable, "-c", "import os\nwhile True: os.write(1, b'x' * 65536)"]
        with mock.patch.object(P.os, "read", counting):
            started = time.monotonic()
            self.assertIsNone(P._run_bounded(flood, {}, 1024, 10))
        self.assertLess(time.monotonic() - started, 5)
        self.assertLessEqual(sum(held), 1025)

    def test_a_late_or_failing_child_is_none_and_reaped(self):
        started = time.monotonic()
        self.assertIsNone(P._run_bounded([sys.executable, "-c", "import time; time.sleep(60)"], {}, 1024, 0.5))
        self.assertLess(time.monotonic() - started, 5)
        self.assertIsNone(P._run_bounded([sys.executable, "-c", "print('x'); raise SystemExit(3)"], {}, 1024, 5))
        self.assertEqual(P._run_bounded([sys.executable, "-c", "print('ok')"], {}, 1024, 5), b"ok\n")
        self.assertEqual(P._run_bounded([sys.executable, "-c", "import sys; sys.stdout.write('x' * 1024)"], {}, 1024, 5),
                         b"x" * 1024)
        self.assertIsNone(P._run_bounded([sys.executable, "-c", "import sys; sys.stdout.write('x' * 1025)"], {}, 1024, 5))
        self.assertIsNone(P._run_bounded(["/nonexistent/sagebrush"], {}, 1024, 5))

    def test_the_reserve_matches_the_ledgers(self):
        self.assertEqual(P.final_save_reserve_seconds(0), 60)
        self.assertEqual(P.final_save_reserve_seconds(0, 0.3), 60)  # (nothing dirty at a fractional rate: #170 item 10)
        self.assertEqual(P.final_save_reserve_seconds(1), 61)
        self.assertEqual(P.final_save_reserve_seconds(10_000_000), 61)
        self.assertEqual(P.final_save_reserve_seconds(10_000_001), 62)
        self.assertEqual(P.final_save_reserve_seconds(30 * 10 ** 9), 3060)  # (a 30 GB first save fits under the cap)
        self.assertEqual(P.final_save_reserve_seconds(10 ** 15), 3600)
        for bad in (None, -1, 1.0, True):
            self.assertEqual(P.final_save_reserve_seconds(bad), 3600)

    def test_the_measured_rate_and_the_progress_extension(self):
        # (@sagebrush's ruling, Dec 2: a 10 MB/s floor, the pod's own rate when lower, and more time only while the
        # save moves, never past the hour)
        self.assertEqual(P.final_save_reserve_seconds(10 ** 10, 5_000_000), 60 + 2000)
        # (Codex on #208 at 82e4775: a fractional rate just above a whole-second duration, exact: 3062, not 3061)
        self.assertEqual(P.final_save_reserve_seconds(50_000_000, 16_661.112962345884), 3062)
        self.assertEqual(P.final_save_reserve_seconds(50_000_000, 0.5), 3600)
        self.assertEqual(P.final_save_reserve_seconds(10 ** 10, 50_000_000), P.final_save_reserve_seconds(10 ** 10))
        for bad in (0, -1, float("nan"), float("inf"), "5", True):
            self.assertEqual(P.final_save_reserve_seconds(10 ** 10, bad), 1060, bad)
        # (Codex on #208, F2: absurd inputs reach the cap or are ignored, never an OverflowError)
        self.assertEqual(P.final_save_reserve_seconds(10 ** 10, 1e-320), 3600)
        self.assertEqual(P.final_save_reserve_seconds(10 ** 400), 3600)
        self.assertEqual(P.final_save_reserve_seconds(10 ** 10, 10 ** 400), 1060)
        self.assertEqual(P.final_save_reserve_seconds(35_399_999_999), 3600)  # (the cap's edge: 60 + 3540 s)
        self.assertEqual(P.final_save_reserve_seconds(35_389_999_999), 3599)
        self.assertTrue(P.final_save_may_continue(99, 100, 0))
        self.assertFalse(P.final_save_may_continue(100, 100, 999_999))  # (stalled: ends at its reserve)
        self.assertTrue(P.final_save_may_continue(100, 100, 1_000_000))
        self.assertFalse(P.final_save_may_continue(3600, 100, 5 * 10 ** 9))  # (the ceiling)
        for bad in (float("nan"), -1, float("inf"), None):
            self.assertFalse(P.final_save_may_continue(bad, 100, 10 ** 9))

    def test_drain_within_the_reserve_then_stop(self):
        proc, _ = self.provision()
        write_json(os.path.join(self.home, "drain.json"),
                   {"left": {"pending_saves": [], "pending_sync": {"files": 0, "bytes": 0}}})
        left, code = P.drain(self.member, proc, 40_000_000, switch=False, sagebrush=self.sagebrush, grace=2,
                             processes=self.ours)
        self.assertEqual(left["pending_sync"], {"files": 0, "bytes": 0})
        self.assertEqual(code, 0)
        with open(os.path.join(self.home, "drain.log")) as f:
            argv, = [json.loads(l) for l in f]
        self.assertEqual(argv, ["remote", "drain", "--timeout", str(64 - 3 * 2), "--json"])  # (R - 3 x grace; 40 MB at 10 MB/s is 4 s, plus 60)

    def test_a_drain_that_overruns_is_cut_and_the_daemon_still_stopped(self):
        proc, _ = self.provision()
        write_json(os.path.join(self.home, "drain.json"), {"left": {}, "sleep": 30})
        with mock.patch.object(P, "final_save_reserve_seconds", lambda d: 3):
            started = time.monotonic()
            left, code = P.drain(self.member, proc, 0, switch=False, sagebrush=self.sagebrush, grace=1,
                                 processes=self.ours)
        self.assertIsNone(left)
        self.assertEqual(code, 0)
        self.assertLess(time.monotonic() - started, 10)

    def test_a_daemon_ignoring_sigterm_is_killed(self):
        self.script([{"enroll": "r1", "ignore_term": True}])
        proc, _ = self.provision()
        time.sleep(0.3)  # (its handler set)
        self.assertEqual(P.stop(proc, grace=0.5), -signal.SIGKILL)


class TestAsTheMember(Base):
    """TESTS #155 T1: status and drain run the member's own sagebrush with the member's HOME, so as the member."""

    def capture(self):
        seen = []

        def popen(argv, **kw):
            seen.append((argv, kw))
            raise OSError("stop here")
        return seen, popen

    def check(self, seen):
        (argv, kw), = seen
        self.assertEqual((kw["user"], kw["group"], kw["extra_groups"]), (os.getuid(), os.getgid(), []))
        self.assertTrue(kw["start_new_session"])
        self.assertEqual(kw["env"], P.member_env(self.member))
        self.assertIs(kw["stdin"], subprocess.DEVNULL)
        return argv

    def test_status_runs_as_the_member(self):
        seen, popen = self.capture()
        self.assertIsNone(P.status(self.member, sagebrush=self.sagebrush, popen=popen, processes=lambda uid: []))
        self.assertEqual(self.check(seen), [self.sagebrush, "remote", "status", "--json"])

    def test_drain_runs_as_the_member(self):
        seen, popen = self.capture()
        proc, _ = self.provision()
        P.drain(self.member, proc, 0, sagebrush=self.sagebrush, grace=1, processes=self.ours, popen=popen)
        self.assertEqual(self.check(seen)[:3], [self.sagebrush, "remote", "drain"])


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
