"""The member's life cycle (lifecycle.py) and the agent's provision call (Control.provision): the order of the start,
the handoff numbers, and the stop's one final save.  Fakes only: no user is made, no process started."""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import provision as prov  # noqa: E402
from sbgpu_agent.control import Control, ControlError  # noqa: E402
from sbgpu_agent.lifecycle import Lifecycle  # noqa: E402


class Recorded:
    """A transport answering /v1/agent/provision from a list, recording each request body."""

    def __init__(self, answers):
        self.answers, self.sent = list(answers), []

    def __call__(self, method, url, headers, body, timeout):
        assert url.endswith("/v1/agent/provision"), url
        self.sent.append(json.loads(body))
        status, payload = self.answers.pop(0)
        return status, json.dumps(payload).encode()


def control(answers):
    c = Control("https://control.example.com", Recorded(answers))
    c.token = "agent-tok"
    return c


class ProvisionCallTest(unittest.TestCase):
    def test_the_two_answers_and_nothing_else(self):
        c = control([(200, {"kind": "token", "token": "t" * 4096, "handoff": 3}),
                     (200, {"kind": "enrolled", "remoteId": "rA_9"})])
        self.assertEqual(c.provision(1, 2, None)["handoff"], 3)
        self.assertEqual(c.provision(1, 3, {"outcome": "enrolled", "remoteId": "rA_9"}), {"kind": "enrolled", "remoteId": "rA_9"})
        self.assertEqual(c.transport.sent, [{"incarnation": 1, "handoff": 2, "report": None},
                                            {"incarnation": 1, "handoff": 3, "report": {"outcome": "enrolled", "remoteId": "rA_9"}}])
        for bad in [{"kind": "token", "token": "t" * 4097, "handoff": 1}, {"kind": "token", "token": "é" * 2049, "handoff": 1},
                    {"kind": "token", "token": "", "handoff": 1}, {"kind": "token", "token": "t", "handoff": 4},
                    {"kind": "token", "token": "t", "handoff": 0}, {"kind": "token", "token": "t", "handoff": True},
                    {"kind": "token", "token": "t", "handoff": 1.0}, {"kind": "token", "token": "t"},
                    {"kind": "token", "token": "t", "handoff": 1, "remoteId": "r1"}, {"kind": "enrolled", "remoteId": "x1"},
                    {"kind": "enrolled", "remoteId": "r1", "token": "t"}, {"kind": "enrolled", "remoteId": "r1\n"},
                    {"kind": "other"}, {}]:
            with self.assertRaises(ControlError, msg=json.dumps(bad)):
                control([(200, bad)]).provision(1, None, None)
        with self.assertRaises(ControlError) as e:
            control([(409, {"error": {"code": "invalidState"}})]).provision(1, 1, None)
        self.assertEqual(e.exception.status, 409)


class Member:
    uid, gid, name, home = 1000, 1000, "student", "/home/student"


def life(answers, order, restore=True, save=None, provision=None):
    def ensure_member():
        order.append("member")
        return Member()

    def do_restore(member):
        order.append("restore")
        return {"snapshotId": None, "etag": None}

    def do_provision(member, fetch_token, report_remote, gate=None, processes=None):
        order.append("provision")
        with gate.handoff():
            token, n = fetch_token(None)
            report_remote(n, "rA_9")
        return "daemon", "rA_9"
    return Lifecycle(control(answers), 1, restore=do_restore if restore else None, save=save,
                     ensure_member=ensure_member, provision=provision or do_provision,
                     stop_daemon=lambda proc, uid=None, processes=None: order.append("daemon-stopped"),
                     processes=lambda uid: [])


class StartTest(unittest.TestCase):
    def test_member_then_restore_then_provisioning(self):
        order = []
        lc = life([(200, {"kind": "token", "token": "tok", "handoff": 1}), (200, {"kind": "enrolled", "remoteId": "rA_9"})], order)
        lc.start()
        self.assertEqual(order, ["member", "restore", "provision"])
        self.assertEqual((lc.daemon, lc.remote_id, lc.record), ("daemon", "rA_9", {"snapshotId": None, "etag": None}))
        lc.gate.admit()  # (provisioned: the member's processes may start)

    def test_a_failed_restore_fails_the_start_before_any_token(self):
        order = []
        lc = life([], order)

        def broken(member):
            order.append("restore")
            raise OSError("unreadable snapshot")
        lc.restore = broken
        with self.assertRaises(OSError):
            lc.start()
        self.assertEqual(order, ["member", "restore"])  # (no token asked for, no daemon)
        self.assertIsNone(lc.record)  # (so saves stay off)
        with self.assertRaises(prov.ProvisionError):
            lc.gate.admit()

    def test_handoffs_are_asked_for_in_order_and_a_failure_is_reported_on_its_own(self):
        order = []
        lc = life([(200, {"kind": "token", "token": "a", "handoff": 1}),
                   (200, {"kind": "token", "token": "b", "handoff": 2}),
                   (200, {"kind": "enrolled", "remoteId": "rA_9"})], order)
        self.assertEqual(lc.fetch_token(None), (bytearray(b"a"), 1))
        self.assertEqual(lc.fetch_token((1, "refused")), (bytearray(b"b"), 2))
        lc.report_remote(2, "rA_9")
        self.assertEqual(lc.control.transport.sent, [
            {"incarnation": 1, "handoff": None, "report": None},
            {"incarnation": 1, "handoff": 1, "report": {"outcome": "refused"}},
            {"incarnation": 1, "handoff": 2, "report": {"outcome": "enrolled", "remoteId": "rA_9"}}])

    def test_a_handoff_other_than_the_next_or_another_remote_id_is_refused(self):
        for answers, call in [([(200, {"kind": "token", "token": "a", "handoff": 2})], lambda lc: lc.fetch_token(None)),
                              ([(200, {"kind": "enrolled", "remoteId": "rA_9"})], lambda lc: lc.fetch_token(None)),
                              ([(200, {"kind": "enrolled", "remoteId": "rB_1"})], lambda lc: lc.report_remote(1, "rA_9")),
                              ([(200, {"kind": "token", "token": "a", "handoff": 1})], lambda lc: lc.report_remote(1, "rA_9"))]:
            with self.assertRaises(prov.ProvisionError):
                call(life(answers, []))


class StopTest(unittest.TestCase):
    def started(self, order, save):
        lc = life([(200, {"kind": "token", "token": "tok", "handoff": 1}), (200, {"kind": "enrolled", "remoteId": "rA_9"})],
                  order, save=save)
        lc.start()
        return lc

    def test_no_new_member_process_then_the_daemon_ended_then_one_final_save(self):
        order, saved = [], []
        lc = self.started(order, lambda member, record: saved.append(record) or "saved")
        self.assertEqual(lc.stop(), "saved")
        self.assertEqual(order[-1], "daemon-stopped")
        self.assertEqual(saved, [{"snapshotId": None, "etag": None}])
        with self.assertRaises(prov.ProvisionError):
            lc.gate.admit()  # (closing: no terminal, kernel or daemon starts any more)
        self.assertIsNone(lc.stop())  # (a second stop saves nothing)
        self.assertEqual(len(saved), 1)

    def test_no_restore_record_means_no_save(self):
        saved = []
        lc = self.started([], lambda member, record: saved.append(record))
        lc.record = None
        self.assertIsNone(lc.stop())
        self.assertEqual(saved, [])

    def test_a_stop_before_the_member_exists_saves_nothing_and_stops_no_daemon(self):
        order, saved = [], []
        lc = life([], order, save=lambda m, r: saved.append(r))
        self.assertIsNone(lc.stop())
        self.assertEqual((order, saved), ([], []))

    def test_the_final_save_is_claimed_once_and_only_after_begin_stop(self):
        gate = prov.MemberGate()
        self.assertFalse(gate.claim_final_save())
        gate.begin_stop()
        self.assertTrue(gate.claim_final_save())
        self.assertFalse(gate.claim_final_save())


if __name__ == "__main__":
    unittest.main()
