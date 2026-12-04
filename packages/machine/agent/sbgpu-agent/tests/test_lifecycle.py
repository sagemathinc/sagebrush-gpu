"""The member's life cycle (lifecycle.py) and the agent's provision call (Control.provision): the order of the start,
the handoff numbers, and the stop's one final save.  Fakes only: no user is made, no process started."""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import provision as prov  # noqa: E402
from sbgpu_agent.control import Control, ControlError  # noqa: E402
from sbgpu_agent.lifecycle import Lifecycle, Stopping  # noqa: E402
import threading  # noqa: E402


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
                    {"kind": "token", "token": "t"},
                    {"kind": "token", "token": "t", "handoff": 1, "remoteId": "r1"}, {"kind": "enrolled", "remoteId": "x1"},
                    {"kind": "enrolled", "remoteId": "r1", "token": "t"}, {"kind": "enrolled", "remoteId": "r1\n"},
                    {"kind": "other"}, {}]:
            with self.assertRaises(ControlError, msg=json.dumps(bad)):
                control([(200, bad)]).provision(1, None, None)
        with self.assertRaises(ControlError) as e:
            control([(409, {"error": {"code": "invalidState"}})]).provision(1, 1, None)
        self.assertEqual(e.exception.status, 409)

    def test_a_malformed_answer_is_final_not_retried(self):
        # (Codex auto-review 5: a 200 with a bad body isn't a transport failure)
        with self.assertRaises(ControlError) as e:
            control([(200, {"kind": "enrolled", "remoteId": "bad"})]).provision(1, 1, {"outcome": "enrolled", "remoteId": "rA_9"})
        self.assertEqual(e.exception.status, 200)
        self.assertFalse(prov.retryable(e.exception))

    def test_numbers_and_strings_as_the_contract_parses_them(self):
        # (Codex auto-review 6: JSON's 1.0 and 1e0 are the number 1; a lone surrogate is a ControlError, not a crash)
        for raw in (b'{"kind":"token","token":"t","handoff":1.0}', b'{"kind":"token","token":"t","handoff":1e0}'):
            c = Control("https://control.example.com", lambda m, u, h, b, t, raw=raw: (200, raw))
            c.token = "agent-tok"
            self.assertEqual(c.provision(1, None, None), {"kind": "token", "token": "t", "handoff": 1})
        c = Control("https://control.example.com", lambda m, u, h, b, t: (200, b'{"kind":"token","token":"\\ud800","handoff":1}'))
        c.token = "agent-tok"
        with self.assertRaises(ControlError):
            c.provision(1, None, None)
        c = Control("https://control.example.com", lambda m, u, h, b, t: (200, b'{"kind":"token","token":"t","handoff":1.5}'))
        c.token = "agent-tok"
        with self.assertRaises(ControlError):
            c.provision(1, None, None)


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
        # (the exact order: a save moved before the daemon's stop or the sweep fails it; Codex auto-review at bf1fcec, 6)
        order, saved = [], []
        lc = self.started(order, lambda member, record: order.append("save") or saved.append(record) or "saved")
        lc.sweep = lambda uid, processes=None: order.append("sweep") or True
        del order[:]
        self.assertEqual(lc.stop(), "saved")
        self.assertEqual(order, ["daemon-stopped", "sweep", "save"])
        self.assertEqual(saved, [{"snapshotId": None, "etag": None}])
        with self.assertRaises(prov.ProvisionError):
            lc.gate.admit()  # (closing: no terminal, kernel or daemon starts any more)
        del order[:]
        self.assertEqual(lc.stop(), "saved")  # (a second stop saves nothing: it has the first's result, Codex 8)
        self.assertEqual(len(saved), 1)
        self.assertEqual(order, [])

    def test_a_final_save_already_claimed_on_the_gate_is_never_made_again(self):
        # (the gate's one final save is the gate's, not only this stop's: one claimed already means no save)
        order, saved = [], []
        lc = self.started(order, lambda member, record: saved.append(record) or "saved")
        lc.sweep = lambda uid, processes=None: True
        lc.gate.begin_stop()
        self.assertTrue(lc.gate.claim_final_save())
        self.assertIsNone(lc.stop())
        self.assertEqual(saved, [])

    def test_a_drain_that_left_a_terminal_process_means_no_save(self):
        # (Codex auto-review at ad81b30, 2: the stop goes on, and the one final save is used up without saving)
        order, saved = [], []
        lc = self.started(order, lambda member, record: saved.append(record))
        lc.sweep = lambda uid, processes=None: order.append("sweep") or True
        del order[:]
        self.assertIsNone(lc.stop(drained=False))
        self.assertEqual((order, saved), (["daemon-stopped", "sweep"], []))
        self.assertIsNone(lc.stop())
        self.assertEqual(saved, [])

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

    def test_no_save_while_a_process_of_the_member_is_left(self):
        # (Codex auto-review 4: the sweep must report none left, else the save could race a writer)
        saved = []
        lc = self.started([], lambda member, record: saved.append(record))
        lc.sweep = lambda uid, processes=None: False
        self.assertIsNone(lc.stop())
        self.assertEqual(saved, [])

    def test_a_failed_start_with_a_restore_record_still_sweeps_before_saving(self):
        swept, saved = [], []
        lc = life([], [], save=lambda m, r: saved.append(r),
                  provision=lambda *a, **k: (_ for _ in ()).throw(prov.ProvisionError("member-process")))
        lc.sweep = lambda uid, processes=None: swept.append(uid) or False
        with self.assertRaises(prov.ProvisionError):
            lc.start()
        self.assertIsNone(lc.stop())
        self.assertEqual((swept, saved), ([1000], []))

    def test_by_default_there_is_no_member_service(self):
        # (the agent host's launcher plugs in later; --provisioned is the fallback and needs control's handler)
        order = []
        lc = Lifecycle(control([]), 1, restore=lambda m: order.append("restore") or {"snapshotId": None, "etag": None},
                       ensure_member=lambda: Member(), processes=lambda uid: [])
        lc.start()
        self.assertEqual((order, lc.daemon), (["restore"], None))
        self.assertEqual(lc.control.transport.sent, [])  # (no provision call)

    def test_the_final_save_is_claimed_once_and_only_after_begin_stop(self):
        gate = prov.MemberGate()
        self.assertFalse(gate.claim_final_save())
        gate.begin_stop()
        self.assertTrue(gate.claim_final_save())
        self.assertFalse(gate.claim_final_save())


class HostStopTest(unittest.TestCase):
    """The agent host saves the home itself as it stops (G3b): the life cycle gives it the one final save only when
    it is claimed and the terminals drained, then ends what is left of the member's."""

    def started(self, order, calls):
        lc = life([(200, {"kind": "token", "token": "tok", "handoff": 1}), (200, {"kind": "enrolled", "remoteId": "rA_9"})],
                  order)
        lc.host_stop = lambda daemon, member, may_save: calls.append((daemon, may_save)) or order.append("host-stop") \
            or {"state": "saved" if may_save else "nothing"}
        lc.sweep = lambda uid, processes=None: order.append("sweep") or True
        lc.start()
        del order[:]
        return lc

    def test_the_host_saves_then_the_rest_is_ended(self):
        order, calls = [], []
        lc = self.started(order, calls)
        self.assertEqual(lc.stop(), {"state": "saved"})
        self.assertEqual(calls, [("daemon", True)])
        self.assertEqual(order, ["host-stop", "daemon-stopped", "sweep"])
        del order[:]
        self.assertEqual(lc.stop(), {"state": "saved"})  # (a second stop: the first's result, nothing run again)
        self.assertEqual(calls, [("daemon", True)])
        self.assertEqual(order, [])

    def test_a_second_stop_waits_for_the_first_and_has_its_result(self):
        # (Codex 8 on #253: no host_stop(False), daemon stop or sweep beside the first's save; its result for both)
        order, calls = [], []
        lc = self.started(order, calls)
        inside, release = threading.Event(), threading.Event()
        first = lc.host_stop

        def slow(daemon, member, may_save):
            inside.set()
            release.wait(5)
            return first(daemon, member, may_save)
        lc.host_stop = slow
        results = []
        t1 = threading.Thread(target=lambda: results.append(lc.stop()))
        t1.start()
        self.assertTrue(inside.wait(5))
        t2 = threading.Thread(target=lambda: results.append(lc.stop()))
        t2.start()
        t2.join(0.3)
        self.assertTrue(t2.is_alive())  # (waiting for the first)
        self.assertEqual(order, [])  # (nothing of the second's beside the save)
        release.set()
        t1.join(5)
        t2.join(5)
        self.assertEqual(results, [{"state": "saved"}, {"state": "saved"}])
        self.assertEqual(calls, [("daemon", True)])
        self.assertEqual(order, ["host-stop", "daemon-stopped", "sweep"])

    def test_a_cleanup_error_keeps_the_saves_outcome(self):
        # (cx3 round 2 on #253: the daemon's stop or the sweep raising after an unfinished save never loses it, so
        # serve still holds the pod)
        import asyncio
        from sbgpu_agent import main

        def boom(*a, **k):
            raise OSError("cleanup")
        for name in ("stop_daemon", "sweep"):
            order, calls = [], []
            lc = self.started(order, calls)
            lc.host_stop = lambda daemon, member, may_save: {"state": "cut", "attempted": True}
            setattr(lc, name, boom)
            result = asyncio.run(main.stop_member(lc, lambda s: None, True))
            self.assertEqual(result, {"state": "cut", "attempted": True, "cleanup_failed": True}, name)
            self.assertTrue(main.unsaved(result), name)
        order, calls = [], []
        lc = self.started(order, calls)  # (with no outcome at all, the cleanup's error goes on)

        def raising(daemon, member, may_save):
            raise RuntimeError("stop")
        lc.host_stop = raising
        lc.sweep = boom
        with self.assertRaises(OSError):
            lc.stop()

    def test_a_host_that_never_served_has_nothing_to_save(self):
        # (#258's ruling: no state line from the host in this start (its start failed: stopped before the key, a
        # restore that didn't finish), so no member code ran: nothing to save, answered failed "restoring", never held)
        import asyncio
        from sbgpu_agent import main

        def failing(member, fetch_token, report_remote, gate=None, processes=None):
            raise RuntimeError("restore_failed")
        for _ in range(1):
            order, calls = [], []
            lc = life([], order, restore=False, provision=failing)
            lc.host_stop = lambda daemon, member, may_save: calls.append(may_save) or {"state": "saved"}
            lc.sweep = lambda uid, processes=None: order.append("sweep") or True
            with self.assertRaises(RuntimeError):
                lc.start()
            result = asyncio.run(main.stop_member(lc, lambda s: None, True))
            self.assertEqual(result, {"state": "never_served", "attempted": False, "snapshot": None})
            self.assertEqual(calls, [])  # (the host isn't asked to save)
            self.assertIn("sweep", order)
            self.assertFalse(main.unsaved(result))
            self.assertEqual(main.command_save(result), main.failed_save("restoring"))  # (gpu1: control ends it, unheld)
        # (amended: the host's restore named its snapshot, then it never served: done with that one, never held)
        order, calls = [], []
        lc = life([], order, restore=False, provision=failing)
        lc.host_stop = lambda daemon, member, may_save: calls.append(may_save) or {"state": "saved"}
        lc.sweep = lambda uid, processes=None: True
        lc.restored = {"snapshot": "ab" * 32}
        with self.assertRaises(RuntimeError):
            lc.start()
        result = lc.stop()
        self.assertEqual(result, {"state": "never_served", "attempted": False, "snapshot": "ab" * 32})
        self.assertEqual(main.command_save(result), {"state": "idle", "lastSavedAt": None, "progress": None,
                                                      "error": None, "snapshotId": "ab" * 32})
        self.assertFalse(main.unsaved(result))
        self.assertEqual(calls, [])
        for bad in ("s1", "AB" * 32, None):
            self.assertEqual(main.command_save({"state": "never_served", "snapshot": bad}), main.failed_save("restoring"))
        order, calls = [], []
        lc = self.started(order, calls)  # (a host that served: its stop and save as ever)
        self.assertTrue(lc.served)
        self.assertEqual(lc.stop(), {"state": "saved"})
        self.assertEqual(calls, [("daemon", True)])

    def test_a_host_stopped_during_its_start_takes_the_stop_and_save(self):
        from sbgpu_agent import main
        # (Codex auto-review at 7338d16, @sagebrush: once the home may have served, the stop takes the same
        # save-or-hold path as a registered host: never killed unsaved, never answered with an old snapshot)
        for served, says, expect in ((True, {"state": "nothing", "attempted": True},
                                      {"state": "nothing", "attempted": True}),  # (served: held, #258)
                                     (True, {"state": "saved"}, {"state": "saved"}),
                                     (False, {"state": "saved"}, {"state": "saved"}),  # (it wrote a snapshot)
                                     (False, {"state": "nothing", "attempted": True},
                                      {"state": "never_served", "attempted": False, "snapshot": "ab" * 32}),
                                     # (cx3 at c349885: no credential given (control's 503), saved:null says
                                     # nothing of serving: unsaved, held)
                                     (False, {"state": "nothing", "attempted": False},
                                      {"state": "nothing", "attempted": False})):
            def stopped_mid_start(member, fetch_token, report_remote, gate=None, processes=None):
                e = Stopping()
                e.proc, e.served, e.never_served = "host-proc", None, (lambda: not served)
                raise e
            order, calls = [], []
            lc = life([], order, restore=False, provision=stopped_mid_start)
            lc.host_stop = lambda daemon, member, may_save: calls.append((daemon, may_save)) or dict(says)
            lc.sweep = lambda uid, processes=None: order.append("sweep") or True
            lc.restored = {"snapshot": "ab" * 32}
            with self.assertRaises(Stopping):
                lc.start()
            out = lc.stop()
            self.assertEqual(out, expect, (served, says))
            if expect["state"] in ("nothing", "never_served"):  # (unsaved: held; never served: not)
                self.assertEqual(main.unsaved(out), expect["state"] == "nothing", (served, says))
            self.assertEqual(calls, [("host-proc", True)])  # (its own stop and save, the final one claimed)
            self.assertEqual(order[-2:], ["daemon-stopped", "sweep"])
        # (the host said its state, then the stop came before the start registered it: the same)
        order, calls = [], []
        lc = life([(200, {"kind": "token", "token": "tok", "handoff": 1}), (200, {"kind": "enrolled", "remoteId": "rA_9"})],
                  order)
        lc.host_stop = lambda daemon, member, may_save: calls.append((daemon, may_save)) or {"state": "saved"}
        lc.sweep = lambda uid, processes=None: True
        real = lc.provision

        def then_stop(*a, **k):
            out = real(*a, **k)
            lc.gate.begin_stop()
            return out
        lc.provision = then_stop
        with self.assertRaises(Stopping):
            lc.start()
        self.assertNotIn("daemon-stopped", order)  # (not ended unsaved at the start)
        self.assertEqual(lc.stop(), {"state": "saved"})
        self.assertEqual(calls, [("daemon", True)])

    def test_a_failed_start_whose_host_said_its_state_takes_the_stop_and_save(self):
        from sbgpu_agent import main
        # (cx3 at c5dcbf7, 1: the host said its state, then exited before the start took the line: the start fails,
        # but it may have served, so the stop is its own, with the final save (failed: held), never "never served")
        class Failed(Exception):
            pass

        def said_then_exited(member, fetch_token, report_remote, gate=None, processes=None):
            e = Failed("host_failed")
            e.proc, e.served, e.never_served = "host-proc", True, (lambda: False)
            raise e
        order, calls = [], []
        lc = life([], order, restore=False, provision=said_then_exited)
        lc.host_stop = lambda daemon, member, may_save: calls.append((daemon, may_save)) or \
            {"state": "failed", "word": "exited", "attempted": True}
        lc.sweep = lambda uid, processes=None: order.append("sweep") or True
        lc.restored = {"snapshot": "ab" * 32}
        with self.assertRaises(Failed):
            lc.start()
        out = lc.stop()
        self.assertEqual(out, {"state": "failed", "word": "exited", "attempted": True})
        self.assertTrue(main.unsaved(out))
        self.assertEqual(calls, [("host-proc", True)])
        # (a failed start that never said its state: never served, as ever)
        def failed(member, fetch_token, report_remote, gate=None, processes=None):
            raise Failed("host_failed")
        order, calls = [], []
        lc = life([], order, restore=False, provision=failed)
        lc.host_stop = lambda daemon, member, may_save: calls.append((daemon, may_save)) or {"state": "saved"}
        lc.sweep = lambda uid, processes=None: True
        lc.restored = {"snapshot": "ab" * 32}
        with self.assertRaises(Failed):
            lc.start()
        self.assertEqual(lc.stop()["state"], "never_served")
        self.assertEqual(calls, [])

    def test_no_save_when_the_final_save_is_already_claimed(self):
        order, calls = [], []
        lc = self.started(order, calls)
        lc.gate.begin_stop()
        self.assertTrue(lc.gate.claim_final_save())
        lc.stop()
        self.assertEqual(calls, [("daemon", False)])

    def test_no_save_when_the_terminals_didnt_drain(self):
        order, calls = [], []
        lc = self.started(order, calls)
        lc.stop(drained=False)
        self.assertEqual(calls, [("daemon", False)])

    def test_the_rest_is_ended_even_when_the_host_stop_fails(self):
        order, calls = [], []
        lc = self.started(order, calls)

        def boom(daemon, member, may_save):
            raise RuntimeError("x")
        lc.host_stop = boom
        with self.assertRaises(RuntimeError):
            lc.stop()
        self.assertEqual(order, ["daemon-stopped", "sweep"])


class StopDuringStartTest(unittest.TestCase):
    """A stop that arrives while the member is being set up (Codex F1, SEC A L1): nothing of the member's starts after
    it, a service that came up meanwhile is ended before the save, and the one final save never runs beside a writer."""

    def life(self, order, restore_gate=None, provision_gate=None):
        events = order

        def restore(member):
            events.append("restore")
            if restore_gate is not None:
                restore_gate.wait(5)
            return {"snapshotId": None, "etag": None}

        def provision(member, fetch_token, report_remote, gate=None, processes=None):
            with gate.handoff():
                events.append("service-started")
                if provision_gate is not None:
                    provision_gate.wait(5)
            return "daemon", "rA_9"
        lc = Lifecycle(control([]), 1, restore=restore, save=lambda m, r: events.append("save"),
                       ensure_member=lambda: Member(), provision=provision,
                       stop_daemon=lambda proc, uid=None, processes=None: events.append("service-stopped"),
                       processes=lambda uid: [])
        return lc

    def run_start(self, lc, errors):
        def go():
            try:
                lc.start()
            except Exception as e:
                errors.append(type(e).__name__)
        t = threading.Thread(target=go)
        t.start()
        return t

    def test_a_stop_during_the_restore_starts_no_service_and_saves_after_it(self):
        order, errors, gate = [], [], threading.Event()
        lc = self.life(order, restore_gate=gate)
        t = self.run_start(lc, errors)
        while "restore" not in order:
            threading.Event().wait(0.01)
        stopper = threading.Thread(target=lc.stop)
        stopper.start()
        threading.Event().wait(0.1)
        self.assertNotIn("save", order)  # (the stop waits for the start to settle)
        gate.set()
        t.join(5)
        stopper.join(5)
        self.assertEqual(errors, ["Stopping"])
        self.assertEqual(order, ["restore", "save"])  # (no service ever started; then the one save)

    def test_a_service_that_came_up_during_the_stop_is_ended_before_the_save(self):
        order, errors, gate = [], [], threading.Event()
        lc = self.life(order, provision_gate=gate)
        t = self.run_start(lc, errors)
        while "service-started" not in order:
            threading.Event().wait(0.01)
        stopper = threading.Thread(target=lc.stop)
        stopper.start()
        threading.Event().wait(0.1)
        self.assertNotIn("save", order)
        gate.set()
        t.join(5)
        stopper.join(5)
        self.assertEqual(errors, ["Stopping"])
        self.assertEqual(order, ["restore", "service-started", "service-stopped", "save"])
        self.assertIsNone(lc.daemon)

    def test_a_stop_before_the_start_began_restores_nothing(self):
        order, errors = [], []
        lc = self.life(order)
        lc.stop()
        t = self.run_start(lc, errors)
        t.join(5)
        self.assertEqual((errors, order), (["Stopping"], []))

    def test_a_start_that_never_settles_means_no_save(self):
        order, errors, gate = [], [], threading.Event()
        lc = self.life(order, restore_gate=gate)
        t = self.run_start(lc, errors)
        while "restore" not in order:
            threading.Event().wait(0.01)
        self.assertIsNone(lc.stop(wait_s=0.2))
        self.assertNotIn("save", order)
        gate.set()
        t.join(5)

    def test_the_gate_refuses_a_handoff_once_closing(self):
        gate = prov.MemberGate()
        gate.begin_stop()
        with self.assertRaises(prov.ProvisionError):
            with gate.handoff():
                pass


if __name__ == "__main__":
    unittest.main()
