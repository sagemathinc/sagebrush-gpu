"""The local-development machine (sbgpu_agent/local.py): loopback control only, the passed report, the real enroll."""

import http.server
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sbgpu_agent import eradication, local, main  # noqa: E402
from sbgpu_agent.control import ControlError  # noqa: E402

F = 2 ** 30  # (fake pids past Linux's pid_max: no process has them)
TOKEN = "A" * 20 + "b-_" + "9" * 20
SHA = "a" * 64


class Recorder:
    def __init__(self, answers):
        self.answers, self.calls = answers, []

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append((url, json.loads(body)))
        status, payload = self.answers.get(url.split("/v1/", 1)[1], (500, {}))
        return status, json.dumps(payload).encode()


class LocalTest(unittest.TestCase):
    def test_loopback_only(self):
        for ok in ("http://127.0.0.1:8787", "http://[::1]:9", "https://127.0.0.2"):
            self.assertTrue(local.loopback(ok), ok)
        for bad in ("http://10.0.0.1", "http://example.com", "https://api.sagebrush.space", "http://user@127.0.0.1",
                    "ftp://127.0.0.1", "http://127.0.0.1.evil.com", "", "127.0.0.1",
                    "http://[::1", "http://[nope]/", None,
                    "http://localhost:8787/x", "http://LOCALHOST/"):  # (a name: what it resolves to isn't known here)
            self.assertFalse(local.loopback(bad), bad)

    def test_the_transport_refuses_before_connecting(self):
        with self.assertRaises(ControlError):
            local.loopback_transport("POST", "http://example.com/v1/agent/enroll", {}, b"{}", 1)

    def server(self, hits):
        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                hits.append(self.path)
                self.rfile.read(int(self.headers.get("content-length", 0)))
                self.send_response(int(self.path.rsplit("/", 1)[1]) if self.path.startswith("/v1/redirect/") else 200)
                self.send_header("location", "/elsewhere")
                self.send_header("content-length", "0")
                self.end_headers()

            def log_message(self, *a):
                pass

            do_GET = do_POST  # (a proxy is sent the whole URL)

        server = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:%d" % server.server_address[1]

    def test_a_redirect_is_not_followed(self):
        hits = []
        base = self.server(hits)
        for code in (301, 302, 303, 307, 308):  # (urllib itself would follow a POST's 301, 302 and 303, as a GET)
            self.assertEqual(local.loopback_transport("POST", base + "/v1/redirect/%d" % code, {}, b"{}", 5)[0], code)
        self.assertEqual(hits, ["/v1/redirect/%d" % c for c in (301, 302, 303, 307, 308)])  # (never "/elsewhere")

    def test_no_proxy_from_the_environment(self):
        hits, proxied = [], []
        url = self.server(hits) + "/v1/agent/heartbeat"
        proxy = self.server(proxied)
        with unittest.mock.patch.dict(os.environ, {"http_proxy": proxy, "HTTP_PROXY": proxy, "no_proxy": "", "NO_PROXY": ""}):
            self.assertEqual(local.loopback_transport("POST", url, {}, b"{}", 5)[0], 200)
        self.assertEqual((hits, proxied), (["/v1/agent/heartbeat"], []))

    def test_a_non_loopback_control_is_a_usage_error(self):
        rec = Recorder({})
        self.assertEqual(local.run("https://api.example.com", "pod-1", SHA, TOKEN, transport=rec), local.EXIT_USAGE)
        self.assertEqual(rec.calls, [])

    def test_the_report_names_every_check_passed(self):
        self.assertEqual(local.passed_report(), {"ok": True, "checks": [{"name": n, "ok": True} for n, _ in eradication.CHECKS]})

    def test_enroll_as_a_container_and_refusals(self):
        rec = Recorder({"agent/enroll": (403, {"error": {"code": "forbidden"}})})
        self.assertEqual(local.run("http://127.0.0.1:8787", "pod-1", SHA, TOKEN, transport=rec), 3)
        url, body = rec.calls[0]
        self.assertEqual(url, "http://127.0.0.1:8787/v1/agent/enroll")
        self.assertEqual(body["bootToken"], TOKEN)
        self.assertEqual((body["mode"], body["providerMachineId"], body["agentSha256"]), ("container", "pod-1", SHA))
        self.assertEqual(body["eradication"], local.passed_report())
        rec = Recorder({"agent/enroll": (200, {"agentToken": "t", "incarnation": 1})})  # (no relayUrl)
        self.assertEqual(local.run("http://127.0.0.1:8787", "pod-1", SHA, TOKEN, transport=rec), 3)
        for relay in ("wss://relay.example.com/api/relay/v1/peer", "http://127.0.0.1:9/peer", "ws://user@127.0.0.1:9/"):
            rec = Recorder({"agent/enroll": (200, {"agentToken": "t", "incarnation": 1, "relayUrl": relay})})
            self.assertEqual(local.run("http://127.0.0.1:8787", "pod-1", SHA, TOKEN, transport=rec), 3, relay)
        self.assertTrue(local.loopback("ws://127.0.0.1:9/peer", ("ws", "wss")))

    def test_enroll_retries_not_ready_like_container_mode(self):
        answers = [(503, {"error": {"code": "notReady"}}), (403, {"error": {"code": "forbidden"}})]
        calls, waits = [], []

        def transport(method, url, headers, body, timeout):
            calls.append(url)
            status, payload = answers.pop(0)
            return status, json.dumps(payload).encode()
        rc = local.run("http://127.0.0.1:8787", "pod-1", SHA, TOKEN, transport=transport, enroll_sleep=waits.append)
        self.assertEqual(rc, 3)  # (the 403 after it is final)
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(waits), 1)

    def test_a_trickling_enroll_answer_past_the_deadline_is_refused(self):
        # (Codex review at fe3cb53: 2.2 s left, a 200 whose body comes in 4 pieces 0.7 s apart; exit 3, no serving)
        import socket
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        self.addCleanup(srv.close)
        body = json.dumps({"agentToken": "t", "incarnation": 1, "relayUrl": "ws://127.0.0.1:9/peer"}).encode()

        def serve():
            conn, _ = srv.accept()
            with conn:
                conn.recv(65536)
                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(body))
                step = -(-len(body) // 4)
                for i in range(0, len(body), step):
                    time.sleep(0.7)
                    try:
                        conn.sendall(body[i:i + step])
                    except OSError:
                        return
        threading.Thread(target=serve, daemon=True).start()
        url = "http://127.0.0.1:%d" % srv.getsockname()[1]
        start = time.monotonic()
        with unittest.mock.patch.object(main, "CONTAINER_ENROLL_WINDOW_S", 2.2), \
                unittest.mock.patch.object(main, "serve", side_effect=AssertionError("entered the serving loop")):
            rc = local.run(url, "pod-1", SHA, TOKEN)
        self.assertEqual(rc, 3)
        self.assertLess(time.monotonic() - start, 2.2)

    def test_slow_headers_are_bounded_too(self):
        # (SEC T1: a status line and headers trickling in, a byte every 0.3 s; the request ends at its 1 s bound)
        import socket
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        self.addCleanup(srv.close)

        def serve():
            conn, _ = srv.accept()
            with conn:
                conn.recv(65536)
                for byte in b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}":
                    time.sleep(0.3)
                    try:
                        conn.sendall(bytes([byte]))
                    except OSError:
                        return
        threading.Thread(target=serve, daemon=True).start()
        start = time.monotonic()
        with self.assertRaises(ControlError) as e:
            local.loopback_transport("POST", "http://127.0.0.1:%d/v1/agent/enroll" % srv.getsockname()[1], {}, b"{}", 1)
        self.assertEqual(str(e.exception), "network: deadline")
        self.assertLess(time.monotonic() - start, 1.5)

    def test_an_answer_that_completes_after_the_watchdog_fired_is_refused(self):
        # (deterministic: the read ends complete but the deadline passed meanwhile; only the fired check catches it)
        made, Real = [], local.Watchdog

        class Recorded(Real):
            def __init__(self, *a, **k):
                Real.__init__(self, *a, **k)
                made.append(self)

        class Answer:
            status = 200

            def read(self, n):
                made[0].fire()
                return b"{}"

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class Opener:
            def open(self, req, timeout):
                return Answer()
        with unittest.mock.patch.object(local, "Watchdog", Recorded), \
                unittest.mock.patch.object(local.urllib.request, "build_opener", lambda *h: Opener()):
            with self.assertRaises(ControlError) as e:
                local.loopback_transport("POST", "http://127.0.0.1:1/v1/agent/enroll", {}, b"{}", 5)
        self.assertEqual(str(e.exception), "network: deadline")

    def test_cli(self):
        self.assertEqual(local.cli(["http://127.0.0.1:1"], io.StringIO(TOKEN + "\n")), local.EXIT_USAGE)
        self.assertEqual(local.cli(["http://127.0.0.1:1", "p", SHA], io.StringIO("\n")), local.EXIT_USAGE)
        self.assertEqual(local.cli(["http://127.0.0.1:1", "p", SHA], io.StringIO("x" * 600 + "\n")), local.EXIT_USAGE)
        with unittest.mock.patch.object(local, "supervise", lambda argv, token: 0):
            for bad in ("\u00e9" * 257, "x" * 509 + "   ", " " + TOKEN, TOKEN + "\t"):  # (514 bytes; padded)
                self.assertEqual(local.cli(["http://127.0.0.1:1", "p", SHA], io.StringIO(bad + "\n")), local.EXIT_USAGE,
                                 repr(bad[:12]))
            self.assertEqual(local.cli(["http://127.0.0.1:1", "p", SHA], io.StringIO("x" * 512 + "\n")), 0)
            self.assertEqual(local.cli(["http://127.0.0.1:1", "p", SHA], io.StringIO("x" * 512)), 0)  # (no newline)
        self.assertEqual(local.cli(["--agent", "http://127.0.0.1:1"], io.StringIO(TOKEN + "\n")), local.EXIT_USAGE)
        calls = []
        with unittest.mock.patch.object(local, "supervise", lambda argv, token: calls.append(("supervise", argv, token)) or 0), \
                unittest.mock.patch.object(local, "run", lambda *a: calls.append(("run",) + a) or 0):
            local.cli(["http://127.0.0.1:1", "p", SHA], io.StringIO(TOKEN + "\n"))  # (the mock's call: supervised)
            local.cli(["--agent", "http://127.0.0.1:1", "p", SHA], io.StringIO(TOKEN + "\n"))  # (the supervisor's)
        self.assertEqual(calls, [("supervise", ["http://127.0.0.1:1", "p", SHA], TOKEN),
                                 ("run", "http://127.0.0.1:1", "p", SHA, TOKEN)])



class Supervisor(unittest.TestCase):
    """local.py's supervisor (SEC #161: a terminal session the agent leaves is contained).  Every signal and child here is
    a fake: nothing is killed for real, whatever a mutant removes."""

    def test_contain_ends_children_round_by_round_and_only_its_own(self):
        a, b, c = F + 10, F + 11, F + 12  # (12: a terminal re-parented when 10 died)
        rounds = [{a, b, 1, os.getpid(), 0}, {c}, set()]
        kills, reaps = [], []
        ok = local.contain(children=lambda: rounds.pop(0), kill=lambda p, s: kills.append((p, s)),
                           reap=lambda p, f: reaps.append((p, f)), sleep=lambda s: None)
        self.assertTrue(ok)
        self.assertEqual(sorted(kills), [(a, signal.SIGKILL), (b, signal.SIGKILL), (c, signal.SIGKILL)])
        self.assertEqual(sorted(reaps), [(a, os.WNOHANG), (b, os.WNOHANG), (c, os.WNOHANG)])  # (never a blocking wait)
        self.assertEqual(rounds, [])

    def test_contain_gives_up_and_says_so(self):
        logged = []
        with unittest.mock.patch.object(local, "CONTAIN_ROUNDS_MAX", 3):
            ok = local.contain(children=lambda: {F + 7}, kill=lambda p, s: None, reap=lambda p, f: None, log=logged.append)
        self.assertFalse(ok)
        self.assertEqual(len(logged), 1)

    def test_contain_is_bounded_in_time(self):
        # (SEC #161: a chain that keeps re-parenting stops containment at CONTAIN_S, not at the outer kill)
        now, logged = [0.0], []

        def kill(p, s):
            now[0] += 1.0
        ok = local.contain(children=lambda: {F + 7}, kill=kill, reap=lambda p, f: None, log=logged.append,
                           clock=lambda: now[0])
        self.assertFalse(ok)
        self.assertEqual(now[0], local.CONTAIN_S)
        self.assertIn("%d s" % local.CONTAIN_S, logged[0])

    def test_without_a_subreaper_nothing_starts(self):
        started = []
        rc = local.supervise(["http://127.0.0.1:1", "pod-1", SHA], TOKEN, popen=lambda *a, **k: started.append(a),
                             set_subreaper=lambda: False, install=lambda sig, h: None)
        self.assertEqual((rc, started), (3, []))

    def test_a_child_that_never_becomes_reapable_doesnt_hold_containment(self):
        # (SEC #161: a SIGKILLed child in uninterruptible sleep; every reap returns at once, and the deadline ends it)
        now, logged, reaps = [0.0], [], []

        def sleep(s):
            now[0] += s
        ok = local.contain(children=lambda: {F + 9}, kill=lambda p, s: None,
                           reap=lambda p, f: reaps.append(f) or (0, 0), log=logged.append, clock=lambda: now[0],
                           sleep=sleep)
        self.assertFalse(ok)
        self.assertGreaterEqual(now[0], local.CONTAIN_S)
        self.assertLess(now[0], local.CONTAIN_S + 1)
        self.assertEqual(set(reaps), {os.WNOHANG})
        self.assertIn("%d s" % local.CONTAIN_S, logged[0])

    def test_the_deadline_bounds_a_round_too(self):
        # (ten children, 25 ms of work each, a 50 ms bound: containment stops inside the round, not after it)
        now, kills = [0.0], []

        def kill(p, s):
            kills.append(p)
            now[0] += 0.025
        with unittest.mock.patch.object(local, "CONTAIN_S", 0.05):
            ok = local.contain(children=lambda: {F + i for i in range(10)}, kill=kill, reap=lambda p, f: None,
                               clock=lambda: now[0], sleep=lambda s: None)
        self.assertFalse(ok)
        self.assertEqual(len(kills), 2)
        self.assertLess(now[0], 0.08)

    def test_contain_tolerates_a_child_already_gone(self):
        rounds = [{F + 10}, set()]

        def kill(p, s):
            raise ProcessLookupError

        def reap(p, f):
            raise ChildProcessError
        self.assertTrue(local.contain(children=lambda: rounds.pop(0), kill=kill, reap=reap))

    def run_supervisor(self, agent, term_at=None):
        events, now, handler = [], [0.0], []

        class Popen:
            def __init__(self, argv, stdin):
                events.append(("start", argv[-4:]))
                self.stdin = io.BytesIO()
                self.stdin.close = lambda: events.append(("token", self.stdin.getvalue()))
                agent["proc"] = self

            def poll(self):
                return agent["rc"]

            def send_signal(self, sig):
                events.append(("signal", sig))
                if not agent["ignores_term"]:
                    agent["rc"] = -signal.SIGTERM

            def kill(self):
                events.append(("signal", signal.SIGKILL))
                if not agent.get("ignores_kill"):
                    agent["rc"] = -signal.SIGKILL

        def sleep(s):
            now[0] += s
            if term_at is not None and abs(now[0] - term_at) < 1e-9 and handler:
                handler[0](signal.SIGTERM, None)
            agent.get("tick", lambda t: None)(now[0])

        rc = local.supervise(["http://127.0.0.1:1", "pod-1", SHA], TOKEN, popen=Popen,
                             contain=lambda log: events.append(("contain",)),
                             set_subreaper=lambda: events.append(("subreaper",)) or True,
                             clock=lambda: now[0], sleep=sleep, install=lambda sig, h: handler.append(h), grace_s=4)
        return rc, events, now[0]

    def test_a_forced_agent_kill_is_followed_by_containment(self):
        # (SEC #161: the agent ignores SIGTERM, a terminal of its in a session of its own is left: the supervisor
        # SIGKILLs the agent after its grace and only then contains, and it returns only after containing)
        rc, events, t = self.run_supervisor({"rc": None, "ignores_term": True}, term_at=0.05)
        self.assertEqual(events[0], ("subreaper",))  # (TESTS T3: before the agent starts, or an orphan goes to init)
        self.assertEqual(events[1], ("start", ["--agent", "http://127.0.0.1:1", "pod-1", SHA]))
        self.assertEqual(events[2], ("token", (TOKEN + "\n").encode()))
        self.assertEqual(events[3:], [("signal", signal.SIGTERM), ("signal", signal.SIGKILL), ("contain",)])
        self.assertGreaterEqual(t, 4)
        self.assertEqual(rc, 128 + signal.SIGKILL)

    def test_an_agent_that_outlives_sigkill_is_contained_anyway(self):
        agent = {"rc": None, "ignores_term": True, "ignores_kill": True}  # (SEC #161: stuck past SIGKILL)
        rc, events, t = self.run_supervisor(agent, term_at=0.05)
        self.assertEqual(events[3:], [("signal", signal.SIGTERM), ("signal", signal.SIGKILL), ("contain",)])
        self.assertEqual(rc, 128 + signal.SIGKILL)
        self.assertGreaterEqual(t, 8)
        self.assertLess(t, 9)

    def test_an_agent_that_exits_on_its_own_is_contained_too(self):
        agent = {"rc": None, "ignores_term": False}
        agent["tick"] = lambda t: agent.update(rc=3) if t > 0.2 else None
        rc, events, _ = self.run_supervisor(agent)
        self.assertEqual([e[0] for e in events], ["subreaper", "start", "token", "contain"])
        self.assertEqual(rc, 3)

    @unittest.skipUnless(sys.platform.startswith("linux"), "a subreaper is Linux's")
    def test_the_supervisor_becomes_a_subreaper(self):
        # (in a throwaway process: it reports what prctl(PR_GET_CHILD_SUBREAPER) says after set_subreaper)
        code = ("import ctypes, sys; sys.path.insert(0, sys.argv[1]); from sbgpu_agent import local; "
                "ok = local.set_subreaper(); v = ctypes.c_int(); "
                "ctypes.CDLL(None).prctl(37, ctypes.byref(v), 0, 0, 0); print(ok, v.value)")
        here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        out = subprocess.run([sys.executable, "-I", "-S", "-c", code, here], capture_output=True, text=True, timeout=30)
        self.assertEqual(out.stdout.split(), ["True", "1"], out.stderr)

    def test_own_children_sees_its_own_child(self):
        p = subprocess.Popen([sys.executable, "-I", "-S", "-c", "pass"])  # (it exits by itself; nothing is signalled)
        try:
            for _ in range(100):
                if p.pid in local.own_children():
                    break
                time.sleep(0.02)
            self.assertIn(p.pid, local.own_children())  # (a zombie until reaped)
        finally:
            p.wait()
        self.assertNotIn(p.pid, local.own_children())
        self.assertNotIn(os.getpid(), local.own_children())
        q = subprocess.Popen([sys.executable, "-I", "-S", "-c", "pass"])  # (the /proc scan, where no children files)
        try:
            for _ in range(100):
                if q.pid in local.own_children(task_dir="/nonexistent"):
                    break
                time.sleep(0.02)
            self.assertIn(q.pid, local.own_children(task_dir="/nonexistent"))
        finally:
            q.wait()


if __name__ == "__main__":
    unittest.main()
