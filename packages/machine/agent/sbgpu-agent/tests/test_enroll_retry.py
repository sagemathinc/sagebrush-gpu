"""Enroll's one retryable answer, 503 notReady (the machine isn't running yet as the provider sees it): retried every
5-6 s while time is left, in both modes; every other refusal stays final.  Fakes only: no network, no real sleep."""

import json
import os
import re
import sys
import time
import unittest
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

    def test_a_body_that_trickles_in_is_not_accepted_late(self):
        # (Codex review at fe3cb53: the whole exchange is bounded, not each read)
        now = [0.0]

        class Trickle:
            pieces = [b"aaaa"] * 4
            reads = 0

            def read(self, n):
                Trickle.reads += 1
                now[0] += 0.7
                return self.pieces.pop(0) if self.pieces else b""
        with self.assertRaises(ControlError) as e:
            control.read_within(Trickle(), 100, 1.2, clock=lambda: now[0])
        self.assertEqual((e.exception.status, str(e.exception)), (None, "network: deadline"))
        self.assertEqual(Trickle.reads, 2)  # (checked before every read: no third read past the deadline)
        now[0] = 0.0
        quick = Trickle()
        quick.pieces = [b"ok"]
        self.assertEqual(control.read_within(quick, 100, 1.2, clock=lambda: now[0] * 0), b"ok")
        late = Trickle()
        late.pieces = [b"ab"]  # (fills the limit in one read that ends at 0.7 s, past a 0.5 s deadline)
        now[0] = 0.0
        with self.assertRaises(ControlError):
            control.read_within(late, 2, 0.5, clock=lambda: now[0])

    def test_the_https_transport_reads_within_its_timeout(self):
        now = [0.0]

        class Slow:
            status = 200
            pieces = [b"{}"] * 3

            def read1(self, n):
                now[0] += 0.7
                return self.pieces.pop(0) if self.pieces else b""

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class Opener:
            def open(self, req, timeout):
                return Slow()
        with unittest.mock.patch.object(control.urllib.request, "build_opener", lambda *h: Opener()):
            with self.assertRaises(ControlError) as e:
                control.https_transport("POST", "https://control.example.com/v1/agent/enroll", {}, b"{}", 1.2,
                                        clock=lambda: now[0])
        self.assertEqual(str(e.exception), "network: deadline")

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
        late = control.Watchdog(time.monotonic() + 5)
        late.fire()
        with unittest.mock.patch.object(control.socket, "create_connection", lambda *a, **k: b):
            late.create_connection(("x", 1))  # (a socket opened after the deadline is shut at once)
        self.assertEqual(a.recv(10), b"")

    def test_the_error_code_is_kept_and_bounded(self):
        r, _, _ = self.run_with([(403, {"error": {"code": "x" * 65}})], 120)
        self.assertIsNone(r.code)
        r, _, _ = self.run_with([(403, {"error": {"code": "forbidden"}})], 120)
        self.assertEqual((r.code, r.not_ready), ("forbidden", False))


if __name__ == "__main__":
    unittest.main()
