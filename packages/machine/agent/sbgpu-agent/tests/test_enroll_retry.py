"""Enroll's one retryable answer, 503 notReady (the machine isn't running yet as the provider sees it): retried every
5-6 s while time is left, in both modes; every other refusal stays final.  Fakes only: no network, no real sleep."""

import json
import os
import re
import sys
import time
import unittest
import urllib.request
import unittest.mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sbgpu_agent import main  # noqa: E402
from sbgpu_agent import control  # noqa: E402
from sbgpu_agent.control import Control, ControlError  # noqa: E402

NOT_READY = (503, {"error": {"code": "notReady"}})
ENROLLED = (200, {"agentToken": "t", "incarnation": 1, "relayUrl": "wss://relay.example.com/x"})


class Answers:
    """A transport answering enroll from a list, recording each request's timeout."""

    def __init__(self, *answers):
        self.answers, self.timeouts = list(answers), []

    def __call__(self, method, url, headers, body, timeout):
        self.timeouts.append(timeout)
        status, payload = self.answers.pop(0)
        return status, json.dumps(payload).encode()


class Clock:
    def __init__(self, left):
        self.left, self.sleeps = left, []

    def sleep(self, s):
        self.sleeps.append(s)
        self.left -= s

    def __call__(self):
        return self.left


class EnrollRetrying(unittest.TestCase):
    def run_with(self, answers, left, jitter=0.5):
        t, clock = Answers(*answers), Clock(left)
        c = Control("https://control.example.com", t)
        try:
            return main.enroll_retrying(c, {"bootToken": "b"}, clock, sleep=clock.sleep, jitter=lambda: jitter), t, clock
        except ControlError as e:
            return e, t, clock

    def test_not_ready_then_enrolled(self):
        r, t, clock = self.run_with([NOT_READY, NOT_READY, ENROLLED], 120)
        self.assertEqual(r["agentToken"], "t")
        self.assertEqual(clock.sleeps, [5.5, 5.5])  # (control's Retry-After, 5 s, plus the jitter)
        self.assertEqual(len(t.answers), 0)

    def test_every_other_refusal_is_final_at_once(self):
        for answer in ((403, {"error": {"code": "forbidden"}}), (503, {"error": {"code": "unavailable"}}),
                       (503, {}), (500, {"error": {"code": "notReady"}}), (401, {})):
            r, t, clock = self.run_with([answer, ENROLLED], 120)
            self.assertIsInstance(r, ControlError, answer)
            self.assertEqual((clock.sleeps, len(t.answers)), ([], 1), answer)

    def test_not_ready_until_time_runs_out(self):
        r, t, clock = self.run_with([NOT_READY] * 50, 30)
        self.assertIsInstance(r, ControlError)
        self.assertTrue(r.not_ready)
        self.assertGreaterEqual(clock.left, main.REQUEST_MIN_MS / 1000)  # (it stops while a request still fits)
        self.assertEqual(len(clock.sleeps), 5)  # (30 s: five waits of 5.5 s leave 2.5 s; a sixth would leave less than 2)
        self.assertEqual(len(t.timeouts), 6)

    def test_a_late_wake_sends_nothing_past_the_deadline(self):
        # (Codex #169 F1: 9 s left, a 5.5 s wait that wakes 10 s later; no second request, the notReady is raised)
        t, now = Answers(NOT_READY, ENROLLED), [9.0]
        c = Control("https://control.example.com", t)

        def late(s):
            now[0] -= 10
        with self.assertRaises(ControlError) as e:
            main.enroll_retrying(c, {"bootToken": "b"}, lambda: now[0], sleep=late, jitter=lambda: 0.5)
        self.assertTrue(e.exception.not_ready)
        self.assertEqual(len(t.timeouts), 1)

    def test_no_time_left_sends_nothing(self):
        t = Answers(ENROLLED)
        with self.assertRaises(ControlError) as e:
            main.enroll_retrying(Control("https://control.example.com", t), {"bootToken": "b"}, lambda: 1.5,
                                 sleep=lambda s: None)
        self.assertIsNone(e.exception.status)
        self.assertEqual(t.timeouts, [])

    def test_each_request_is_held_to_the_time_left(self):
        _, t, _ = self.run_with([NOT_READY, ENROLLED], 9)
        self.assertEqual(t.timeouts, [8, 2.5])  # (9 - 1, then 9 - 5.5 - 1)
        _, t, _ = self.run_with([ENROLLED], 600)
        self.assertEqual(t.timeouts, [main.ENROLL_TIMEOUT_MAX_S])

    def test_jitter_spreads_the_waits(self):
        _, _, clock = self.run_with([NOT_READY, ENROLLED], 120, jitter=0.0)
        _, _, clock2 = self.run_with([NOT_READY, ENROLLED], 120, jitter=0.99)
        self.assertEqual((clock.sleeps, clock2.sleeps), ([5.0], [5.99]))

    def test_container_window(self):
        now = [100.0]
        left = main.container_left_s(clock=lambda: now[0])
        self.assertEqual(left(), main.CONTAINER_ENROLL_WINDOW_S)
        now[0] += 42
        self.assertEqual(left(), main.CONTAINER_ENROLL_WINDOW_S - 42)

    def test_the_container_window_is_controls_create_deadline(self):
        # (A3: the agent's own total stop; read from control's vm.ts, so the two can't drift apart)
        here = os.path.dirname(os.path.abspath(__file__))
        vm_ts = os.path.join(here, "..", "..", "..", "..", "control", "src", "vm.ts")
        with open(vm_ts) as f:
            m = re.search(r"export const CREATE_DEADLINE_MS = (\d+) \* 60_000;", f.read())
        self.assertIsNotNone(m)
        self.assertEqual(main.CONTAINER_ENROLL_WINDOW_S, int(m.group(1)) * 60)

    def test_the_wait_is_controls_retry_after(self):
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "..", "..", "..", "..", "api", "src", "objects.ts")) as f:
            m = re.search(r"export const ENROLL_RETRY_AFTER_SECONDS = (\d+);", f.read())
        self.assertIsNotNone(m)
        self.assertEqual(main.NOT_READY_WAIT_S, int(m.group(1)))

    def test_the_https_transport_is_under_its_watchdog(self):
        made, Real = [], control.Watchdog

        class Recorded(Real):
            def __init__(self, *a, **k):
                Real.__init__(self, *a, **k)
                made.append(self)

        class Answer:
            status = 200

            def read(self, n):
                made[0].fire()  # (the deadline passes while the answer is read; it ends complete, but late)
                return b"{}"

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        handlers = []

        class Opener:
            def open(self, req, timeout):
                return Answer()

        def build_opener(*h):
            handlers.extend(h)
            return Opener()
        with unittest.mock.patch.object(control, "Watchdog", Recorded), \
                unittest.mock.patch.object(control.urllib.request, "build_opener", build_opener):
            with self.assertRaises(ControlError) as e:
                control.https_transport("POST", "https://control.example.com/v1/agent/enroll", {}, b"{}", 5)
        self.assertEqual(str(e.exception), "network: deadline")
        self.assertEqual(len(made), 1)
        bounded = [h for h in handlers if getattr(h, "watchdog", None) is made[0]]
        self.assertTrue(any(isinstance(h, urllib.request.HTTPSHandler) for h in bounded), handlers)

    def test_the_watchdog_shuts_every_socket_at_the_deadline(self):
        import socket
        a, b = socket.socketpair()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        wd = control.Watchdog(time.monotonic() + 0.2)
        wd.socks.append(a)
        start = time.monotonic()
        with wd:
            self.assertEqual(a.recv(10), b"")  # (blocked in recv until the deadline shut the socket)
        self.assertTrue(wd.fired)
        self.assertLess(time.monotonic() - start, 2)
        c, d = socket.socketpair()
        self.addCleanup(c.close)
        self.addCleanup(d.close)
        late = control.Watchdog(time.monotonic() + 5, resolve=lambda *a: self.fail("no lookup after the deadline"))
        late.fire()
        late.register(d)  # (a socket registered after the deadline is shut at once)
        c.settimeout(2)
        self.assertEqual(c.recv(10), b"")
        with self.assertRaises(socket.timeout):
            late.create_connection(("x", 1))  # (and nothing new is opened)

    def test_https_is_bounded_as_a_whole_over_real_tls(self):
        # (SEC #169 H1: the TLS wrap detaches the raw socket; the watchdog must shut the one in use)
        import shutil
        import socket
        import ssl
        import subprocess
        import tempfile
        import threading
        # (never skipped: a runner without openssl must fail here, not pass without the only guard on SEC H1)
        self.assertIsNotNone(shutil.which("openssl"), "openssl is needed to make a throwaway certificate")
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
                        "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", d + "/k.pem", "-out", d + "/c.pem"],
                       check=True, capture_output=True)
        server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_ctx.load_cert_chain(d + "/c.pem", d + "/k.pem")
        for reply in (b"HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n" + b"x" * 40,  # (the body trickles)
                      b"HTTP/1.1 200 OK\r\nX-Slow: " + b"y" * 40 + b"\r\nContent-Length: 0\r\n\r\n"):  # (the headers)
            srv = socket.socket()
            srv.bind(("127.0.0.1", 0))
            srv.listen(1)
            self.addCleanup(srv.close)

            def serve(srv=srv, reply=reply):
                conn, _ = srv.accept()
                try:
                    with server_ctx.wrap_socket(conn, server_side=True) as tls:
                        tls.recv(65536)
                        head = reply.index(b"\r\n") + 2
                        tls.sendall(reply[:head])
                        for i in range(head, len(reply)):
                            time.sleep(0.3)
                            tls.sendall(reply[i:i + 1])
                except OSError:
                    return
            threading.Thread(target=serve, daemon=True).start()
            url = "https://127.0.0.1:%d/v1/agent/heartbeat" % srv.getsockname()[1]
            start = time.monotonic()
            with unittest.mock.patch.object(ssl, "_create_default_https_context", ssl._create_unverified_context):
                with self.assertRaises(ControlError) as e:
                    control.https_transport("POST", url, {}, b"{}", 1.0)
            self.assertEqual(str(e.exception), "network: deadline")
            self.assertLess(time.monotonic() - start, 2.0, reply[:20])

    def test_an_answer_completing_after_the_deadline_is_refused_even_before_the_timer_runs(self):
        # (Codex F2.3: the clock is checked too, not only whether the timer has fired)
        now = [0.0]

        class Answer:
            status = 200

            def read(self, n):
                now[0] = 6.0  # (the deadline is 5; the timer, on real time, has not run)
                return b"{}"

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class Opener:
            def open(self, req, timeout):
                return Answer()
        with unittest.mock.patch.object(control.urllib.request, "build_opener", lambda *h: Opener()):
            with self.assertRaises(ControlError) as e:
                control.https_transport("POST", "https://control.example.com/v1/agent/enroll", {}, b"{}", 5,
                                        clock=lambda: now[0])
        self.assertEqual(str(e.exception), "network: deadline")

    def test_a_slow_lookup_is_cut_at_the_deadline(self):
        # (Codex F2.2: getaddrinfo has no timeout; the watchdog waits only for what is left)
        import socket
        import threading
        release = threading.Event()
        self.addCleanup(release.set)

        def slow(*a):
            release.wait(5)
            return []
        wd = control.Watchdog(time.monotonic() + 0.05, resolve=slow)
        start = time.monotonic()
        with wd:
            with self.assertRaises(socket.timeout):
                wd.create_connection(("control.example.com", 443), 20)
        self.assertLess(time.monotonic() - start, 1)

    def test_a_socket_is_watched_before_it_connects(self):
        # (Codex F2.2: a connect blocked when the deadline passes is cut, not left to its own timeout)
        import socket
        seen = []
        real = socket.socket

        class Recording(real):
            def connect(self, addr):
                seen.append(self in wd.socks)
                raise OSError("refused")
        wd = control.Watchdog(time.monotonic() + 5,
                              resolve=lambda *a: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 9))])
        with unittest.mock.patch.object(control.socket, "socket", Recording):
            with wd:
                with self.assertRaises(OSError):
                    wd.create_connection(("x", 9), 20)
        self.assertEqual(seen, [True])

    def test_the_error_code_is_kept_and_bounded(self):
        r, _, _ = self.run_with([(403, {"error": {"code": "x" * 65}})], 120)
        self.assertIsNone(r.code)
        r, _, _ = self.run_with([(403, {"error": {"code": "forbidden"}})], 120)
        self.assertEqual((r.code, r.not_ready), ("forbidden", False))


if __name__ == "__main__":
    unittest.main()
