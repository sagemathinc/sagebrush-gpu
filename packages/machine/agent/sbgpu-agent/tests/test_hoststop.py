"""The agent host's stop and final save (hoststop.py): the stop file, the credential for the host, the host's save
lines and the final save's clock.  Files in a temporary directory, as the test's own user."""

import json
import os
import queue
import stat
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import host, hoststop, owned  # noqa: E402
from sbgpu_agent import provision as prov  # noqa: E402

CRED = {"accessKeyId": "AKID", "secretAccessKey": "SECRET", "sessionToken": "TOKEN",
        "endpoint": "https://r2.example.com", "bucket": "b", "prefix": "p/prj_x/m/mbr_x/mch_x/", "purpose": "final",
        "actions": ["get", "head", "list", "put"], "expiresAt": "2026-12-03T10:00:00.000Z"}


def member(home):
    return prov.Member(prov.MEMBER_NAME, os.getuid(), os.getgid(), home)


class FilesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def test_the_stop_file(self):
        path = os.path.join(self.tmp, "stop.json")
        hoststop.write_stop_file(member(self.tmp), 1_796_000_000_000, path=path)
        with open(path) as f:
            self.assertEqual(json.load(f), {"v": 1, "stop": {"deadline_at_ms": 1_796_000_000_000, "uploads": 16}})
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(os.listdir(self.tmp), ["stop.json"])  # (written whole: no temporary left)
        for bad in (0, -1, 1.5, True, None, "1"):
            with self.assertRaises(ValueError, msg=bad):
                hoststop.write_stop_file(member(self.tmp), bad, path=path)

    def test_the_credential_for_the_host(self):
        d = os.path.join(self.tmp, "shm", "sagebrush-host")
        path = os.path.join(d, "save.json")
        hoststop.write_credential(member(self.tmp), CRED, path=path)
        with open(path) as f:
            self.assertEqual(json.load(f), {"v": 1, "access_key_id": "AKID", "secret_access_key": "SECRET",
                                            "session_token": "TOKEN", "endpoint": "https://r2.example.com",
                                            "bucket": "b", "prefix": "p/prj_x/m/mbr_x/mch_x/",
                                            "expires_at": "2026-12-03T10:00:00.000Z"})
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(d).st_mode), 0o700)
        # (sec2 N1 on #253: a symlink where the credential directory goes is refused, never followed)
        target, link = os.path.join(self.tmp, "elsewhere"), os.path.join(self.tmp, "linked")
        os.mkdir(target, 0o755)
        os.symlink(target, link)
        with self.assertRaises(OSError):
            hoststop.write_credential(member(self.tmp), CRED, path=os.path.join(link, "save.json"))
        self.assertEqual(os.listdir(target), [])
        self.assertEqual(stat.S_IMODE(os.stat(target).st_mode), 0o755)
        # (the file's mode is set, never left to the umask)
        old = os.umask(0o277)
        try:
            hoststop.write_credential(member(self.tmp), CRED, path=path)
        finally:
            os.umask(old)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        # (sec2 N2: a credential directory already there with a wider mode is tightened to 0700)
        wide = os.path.join(self.tmp, "wide")
        os.mkdir(wide, 0o755)
        os.chmod(wide, 0o755)
        hoststop.write_credential(member(self.tmp), CRED, path=os.path.join(wide, "save.json"))
        self.assertEqual(stat.S_IMODE(os.stat(wide).st_mode), 0o700)
        # (a save's credential names no snapshot; a restore's always does: the engine's id, or null)
        self.assertNotIn("snapshot", json.loads(hoststop.credential_file(CRED)))
        self.assertEqual(json.loads(hoststop.credential_file(CRED, None))["snapshot"], None)
        self.assertEqual(json.loads(hoststop.credential_file(CRED, "ab" * 32))["snapshot"], "ab" * 32)
        for bad in ("snp_0123456789abcdefghjk", "AB" * 32, "ab" * 31, "", 7):
            with self.assertRaises(ValueError, msg=bad):
                hoststop.credential_file(CRED, bad)
        for k in hoststop.CREDENTIAL_KEYS:  # (every field is needed: a temporary credential without its token fails)
            for bad in (None, "", 1):
                with self.assertRaises(ValueError, msg=(k, bad)):
                    hoststop.credential_file(dict(CRED, **{k: bad}))
        with self.assertRaises(ValueError):
            hoststop.credential_file("cred")


class AtomicWriteTest(unittest.TestCase):
    """Codex 10 on #253: the whole buffer, or no file at all; never a temporary left behind."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.path = os.path.join(self.tmp, "stop.json")

    def test_a_short_write_goes_on(self):
        real = os.write
        with mock.patch.object(hoststop.os, "write", lambda fd, b: real(fd, bytes(b[:3]))):
            hoststop.write_stop_file(member(self.tmp), 1_796_000_000_000, path=self.path)
        with open(self.path) as f:
            self.assertEqual(json.load(f)["stop"]["deadline_at_ms"], 1_796_000_000_000)

    def test_a_failed_write_or_rename_leaves_nothing(self):
        def enospc(*a):
            raise OSError(28, "No space left on device")
        for name in ("write", "replace", "fsync"):
            with mock.patch.object(hoststop.os, name, enospc), self.assertRaises(OSError):
                hoststop.write_stop_file(member(self.tmp), 1_796_000_000_000, path=self.path)
            self.assertEqual(os.listdir(self.tmp), [], name)


class FakeLines:
    """proc.save_lines on a fake clock: each get waits out its timeout (or `takes`), then gives the next line."""

    def __init__(self, now, lines, takes=None):
        self.now, self.lines, self.takes, self.timeouts = now, list(lines), takes, []

    def get(self, timeout):
        self.timeouts.append(timeout)
        self.now[0] += self.takes if self.takes is not None else timeout
        if not self.lines:
            raise queue.Empty()
        return self.lines.pop(0)


class FakeProc:
    pid = 2 ** 22 + 7  # (no child of ours: waitid says so, and nothing is signalled, returncode set)
    returncode = 0


class StopCeilingTest(unittest.TestCase):
    """Codex 6 on #253: the line wait never goes past the ceiling, a result read after it is too late, and the exit
    wait has only what is left of it.  Fake clock, no process."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.stop_path = os.path.join(self.tmp, "stop.json")
        self.cred_path = os.path.join(self.tmp, "shm", "save.json")

    def stop(self, lines, takes=None, credential=CRED):
        now = [0.0]
        proc = FakeProc()
        proc.save_lines = FakeLines(now, lines, takes)
        exits = []
        with mock.patch.object(prov, "_exited", lambda pid, t: exits.append(t) or True):
            result = hoststop.stop_and_save(proc, member(self.tmp), credential, 1_000_000 + 1000,
                                            now_ms=lambda: 1_000_000, clock=lambda: now[0], grace=0.1,
                                            stop_path=self.stop_path, credential_path=self.cred_path)
        return result, proc.save_lines.timeouts, exits

    def test_a_result_after_the_ceiling_is_too_late(self):
        saved = json.dumps({"v": 1, "saved": {"snapshot": "s"}})
        result, timeouts, _ = self.stop([saved], takes=1.2)  # (ceiling 1.1 s: 1 s to the deadline, 0.1 s grace)
        self.assertEqual(result["state"], "cut")

    def test_the_waits_never_pass_the_ceiling(self):
        result, timeouts, _ = self.stop([])
        self.assertEqual(result["state"], "cut")
        self.assertLessEqual(sum(timeouts), 1.1 + 1e-9)
        self.assertAlmostEqual(timeouts[-1], 0.1)

    def test_the_exit_wait_shares_the_budget(self):
        saved = json.dumps({"v": 1, "saved": {"snapshot": "s"}})
        result, _, exits = self.stop([saved], takes=1.05)
        self.assertEqual(result["state"], "saved")
        self.assertAlmostEqual(exits[0], 0.05)  # (what is left: never a fresh grace (0.1 s) past the ceiling)

    def test_an_exited_hosts_slow_lines_are_still_read(self):
        # (Codex auto-review at 010f9ff, 1: the host said its result and exited, and its reader delivers it 3 s later:
        # still "saved"; and an exited host whose lines keep coming is drained until they stop)
        saved = json.dumps({"v": 1, "saved": {"snapshot": "B"}})

        class Late(FakeLines):
            def __init__(self, now, at):
                super().__init__(now, [])
                self.at = at  # ([time, line]: each line once the fake clock reaches it)

            def get(self, timeout):
                self.timeouts.append(timeout)
                self.now[0] += timeout
                if self.at and self.now[0] >= self.at[0][0]:
                    return self.at.pop(0)[1]
                raise queue.Empty()
        for at in ([(3.0, saved)],
                   [(t, json.dumps({"v": 1, "saving": {"done_bytes": t, "total_bytes": None}})) for t in range(8, 40, 8)]
                   + [(40.0, saved)]):
            now = [0.0]
            proc = FakeProc()
            proc.save_lines = Late(now, list(at))
            with mock.patch.object(prov, "_exited", lambda pid, t: True):
                result = hoststop.stop_and_save(proc, member(self.tmp), CRED, 1_000_000 + 600_000,
                                                now_ms=lambda: 1_000_000, clock=lambda: now[0], grace=0.1,
                                                stop_path=self.stop_path, credential_path=self.cred_path)
            self.assertEqual(result, {"state": "saved", "record": {"snapshot": "B"}}, at[-1][0])
        # (and one that goes quiet is "exited" once the drain has passed, never waiting out the ceiling)
        now = [0.0]
        proc = FakeProc()
        proc.save_lines = Late(now, [])
        with mock.patch.object(prov, "_exited", lambda pid, t: True):
            result = hoststop.stop_and_save(proc, member(self.tmp), CRED, 1_000_000 + 600_000,
                                            now_ms=lambda: 1_000_000, clock=lambda: now[0], grace=0.1,
                                            stop_path=self.stop_path, credential_path=self.cred_path)
        self.assertEqual(result, {"state": "failed", "word": "exited"})
        self.assertLess(now[0], hoststop.EXITED_DRAIN_S + 2)

    def test_progress_only_goes_forward(self):
        # (Codex auto-review at 15c4fb1, backlog: 1,000,000 then 500,000 uploaded reports 1,000,000 once)
        now = [0.0]
        proc = FakeProc()
        lines = [json.dumps({"v": 1, "saving": {"done_bytes": d, "total_bytes": None}}) for d in (1_000_000, 500_000,
                                                                                                    1_000_000)]
        proc.save_lines = FakeLines(now, lines + [json.dumps({"v": 1, "saved": {"snapshot": "s"}})], takes=0.01)
        seen = []
        with mock.patch.object(prov, "_exited", lambda pid, t: True):
            hoststop.stop_and_save(proc, member(self.tmp), CRED, 1_000_000 + 60_000, now_ms=lambda: 1_000_000,
                                   clock=lambda: now[0], grace=0.1, on_progress=lambda d, st: seen.append(d),
                                   stop_path=self.stop_path, credential_path=self.cred_path)
        self.assertEqual(seen, [1_000_000])

    def test_no_credential_clears_a_stale_one_before_the_sigterm(self):
        # (Codex 9: a handoff left from before is never there when the host is told to stop without a save)
        os.makedirs(os.path.dirname(self.cred_path))
        with open(self.cred_path, "w") as f:
            f.write("stale")
        seen = []
        real = hoststop.write_stop_file

        def at_stop_file(*a, **k):
            seen.append(os.path.exists(self.cred_path))
            return real(*a, **k)
        with mock.patch.object(hoststop, "write_stop_file", at_stop_file):
            self.stop([json.dumps({"v": 1, "saved": None})], credential=None)
        self.assertEqual(seen, [False])


class LinesTest(unittest.TestCase):
    def test_the_hosts_save_lines(self):
        line = lambda **o: json.dumps(dict({"v": 1}, **o))  # noqa: E731
        self.assertEqual(hoststop.save_line(line(saving={"done_bytes": 5, "total_bytes": None})), ("saving", 5))
        rec = {"snapshot": "abc", "bytes": 9, "uploaded_bytes": 9, "uploads_peak": 16}
        self.assertEqual(hoststop.save_line(line(saved=rec)), ("saved", rec))
        self.assertEqual(hoststop.save_line(line(saved=None)), ("nothing", None))
        for w in hoststop.FAILED_WORDS:
            self.assertEqual(hoststop.save_line(line(save_failed=w)), ("failed", w))
        self.assertEqual(hoststop.save_line(line(save_failed="weird")), ("failed", "error"))
        for other in (line(saving={"done_bytes": -1}), line(saving={"done_bytes": 1.5}), line(saving={"done_bytes": True}),
                      line(saving=None), line(saved={"bytes": 1}), line(saved={"snapshot": ""}), line(state="PAIRED"),
                      json.dumps({"v": 2, "saved": rec}), json.dumps({"v": True, "saved": rec}), "not json", "[]"):
            self.assertIsNone(hoststop.save_line(other), other)


class RestoreSaveTest(unittest.TestCase):
    """The host's restore as the heartbeat's save (G13r, final Dec 3: no restore_failed state)."""

    def test_the_table(self):
        line = lambda **o: json.dumps(dict({"v": 1}, **o))  # noqa: E731
        self.assertEqual(hoststop.restore_save(line(restoring="waiting_for_key")), ("awaiting_key", None, None))
        self.assertEqual(hoststop.restore_save(line(restoring={"done_bytes": 5, "total_bytes": 9})),
                         ("restoring", {"bytesDone": 5, "bytesTotal": 9}, None))
        self.assertEqual(hoststop.restore_save(line(restoring={"done_bytes": 5, "total_bytes": None})),
                         ("restoring", {"bytesDone": 5, "bytesTotal": None}, None))  # (no total yet: done alone)
        self.assertEqual(hoststop.restore_save(line(restored={"snapshot": "s", "bytes": 1})), ("idle", None, None))
        self.assertEqual(hoststop.restore_save(line(restored=None)), ("idle", None, None))
        self.assertEqual(hoststop.restore_save(line(restore_failed="storage")), ("failed", None, "restoring"))
        for other in (line(restoring={"done_bytes": 9, "total_bytes": 5}), line(restoring={"done_bytes": -1}),
                      line(restoring={"done_bytes": True, "total_bytes": None}), line(restoring="other"),
                      line(state="PAIRED"), json.dumps({"v": 2, "restored": None}), "x"):
            self.assertIsNone(hoststop.restore_save(other), other)


class HostStopperTest(unittest.TestCase):
    """host.host_stopper: the final credential, the deadline and the result as the heartbeat's save state."""

    SNAP = "ab" * 32  # (an engine snapshot id: 64 lowercase hex)
    AT = "2027-01-15T08:00:00.000Z"  # (now_ms's 1_800_000_000_000 as toIso)

    def run_stop(self, may_save, answer=CRED, refuse=False, result=None, expires_s=1_800_000_000 + 1800, raises=None):
        asked, stopped, reports = [], [], []

        class C:
            def storage_credentials(self, incarnation, purpose):
                asked.append((incarnation, purpose))
                if refuse:
                    raise RuntimeError("409")
                return answer

        class Checked:
            expires_at = expires_s

        def stop(daemon, member, cred, deadline, on_progress=None):
            stopped.append((cred, deadline))
            if raises is not None:
                raise raises
            on_progress(5, False)
            return result or {"state": "saved", "record": {"snapshot": self.SNAP}}
        from sbgpu_agent import host
        run = host.host_stopper(C(), 7, hooks={"save": lambda *a: reports.append(a)},
                                now_ms=lambda: 1_800_000_000_000, check=lambda a, p: Checked(), stop=stop)
        out = run("daemon", member("/home/x"), may_save)
        return out, asked, stopped, reports

    def failed(self, word):
        return {"state": "failed", "lastSavedAt": None, "progress": None, "error": word, "snapshotId": None}

    def test_a_save_with_the_final_credential(self):
        out, asked, stopped, reports = self.run_stop(True)
        self.assertEqual(asked, [(7, "final")])
        cred, deadline = stopped[0]
        self.assertIs(cred, CRED)
        self.assertEqual(deadline, 1_800_000_000_000 + 1800_000 - 60_000)  # (the credential's expiry less a minute)
        # (Codex 1: the snapshot and its time reach the heartbeat, and the result carries the command's answer)
        self.assertEqual(reports, [("saving", {"bytesDone": 0, "bytesTotal": None}, None, None, None),
                                   ("saving", {"bytesDone": 5, "bytesTotal": None}, None, None, None),
                                   ("idle", None, None, self.SNAP, self.AT)])
        self.assertEqual(out["save"], {"state": "idle", "lastSavedAt": self.AT, "progress": None, "error": None,
                                       "snapshotId": self.SNAP})

    def test_the_stops_final_credential_is_kept_for_a_held_save(self):
        # (#280, Codex auto-review at 62667a9, 1: control mints no second final credential while this one lives, so a
        # held save reuses it)
        from sbgpu_agent import host
        live = {}

        class C:
            def storage_credentials(self, incarnation, purpose):
                return CRED

        class Checked:
            expires_at = 1_800_000_000 + 1800
        run = host.host_stopper(C(), 7, now_ms=lambda: 1_800_000_000_000, check=lambda a, p: Checked(),
                                stop=lambda *a, **k: {"state": "cut"}, last_final=live)
        run("daemon", member("/home/x"), True)
        self.assertEqual(live, {"answer": CRED, "expires_ms": 1_800_001_800_000})

    def test_the_time_is_toIso(self):
        from sbgpu_agent import host
        self.assertEqual(host.iso_ms(1_800_000_000_007), "2027-01-15T08:00:00.007Z")
        self.assertEqual(host.iso_ms(1_800_000_001_250), "2027-01-15T08:00:01.250Z")

    def test_a_snapshot_control_cant_name_is_never_reported_saved(self):
        for snap in ("s", "AB" * 32, "ab" * 31, "ab" * 33, None):
            out, _, _, reports = self.run_stop(True, result={"state": "saved", "record": {"snapshot": snap}})
            self.assertEqual(out["save"], self.failed("unreadable"), snap)
            self.assertEqual(reports[-1], ("failed", None, "unreadable", None, None))

    def test_no_credential_means_no_hour(self):
        # (Codex auto-review at 15c4fb1, 3: a stop with nothing to save waits as any service's stop, not the hour)
        for kw in ({"may_save": False}, {"may_save": True, "refuse": True}):
            _, _, stopped, _ = self.run_stop(result={"state": "failed", "word": "storage"}, **kw)
            self.assertEqual(stopped[0][1], 1_800_000_000_000 + prov.STOP_GRACE_S * 1000, kw)

    def test_the_hour_bounds_a_longer_credential(self):
        _, _, stopped, _ = self.run_stop(True, expires_s=1_800_000_000 + 7200)
        self.assertEqual(stopped[0][1], 1_800_000_000_000 + 3600_000)

    def test_no_save_no_credential(self):
        # (no claim: nothing saved; a claim control gave no credential for: "credentials")
        for kw, word in (({"may_save": False}, "unreadable"), ({"may_save": True, "refuse": True}, "credentials")):
            out, asked, stopped, reports = self.run_stop(result={"state": "nothing"}, **kw)
            self.assertIsNone(stopped[0][0], kw)
            self.assertEqual(reports[-1], ("failed", None, word, None, None))
            self.assertEqual(out["save"], self.failed(word))
        self.assertEqual(self.run_stop(False)[1], [])  # (no save: control isn't even asked)

    def test_a_served_host_that_says_nothing_to_save_fails_and_is_held(self):
        # (#258's ruling: a host that served always saves with its key; saved:null after serving never skips the
        # save: it is failed, and with the credential handed over the pod is held)
        from sbgpu_agent import main
        out, _, _, reports = self.run_stop(True, result={"state": "nothing"})
        self.assertEqual(out["save"], self.failed("unreadable"))
        self.assertEqual(reports[-1], ("failed", None, "unreadable", None, None))
        self.assertTrue(main.unsaved(out))
        self.assertEqual(main.command_save(out), self.failed("unreadable"))
        out = self.run_stop(True, refuse=True, result={"state": "nothing"})[0]
        self.assertEqual(out["save"], self.failed("credentials"))  # (no credential given: failed, and held too)
        self.assertTrue(main.unsaved(out))

    def test_a_fresh_home_stop_ends_with_its_first_snapshot_and_no_hold(self):
        # (#258, Fix A: with no snapshot in the repository yet (the restore said restored:null), the host's final save
        # always makes one; the agent answers done with it, and the stop is never held)
        out, _, _, reports = self.run_stop(True, result={"state": "saved", "record": {"snapshot": self.SNAP}})
        self.assertEqual(out["save"], {"state": "idle", "lastSavedAt": self.AT, "progress": None, "error": None,
                                       "snapshotId": self.SNAP})
        self.assertEqual(reports[-1], ("idle", None, None, self.SNAP, self.AT))
        self.assertFalse(__import__("sbgpu_agent.main").main.unsaved(out))

    def test_a_key_or_repository_mismatch_save_is_held(self):
        # (@sagebrush's checkRepo ruling, K2/K3: the host's save_failed for an unproven key or a repository that won't
        # open is failed "unreadable" and held: never saved, never deleted)
        from sbgpu_agent import main
        for word in ("repo_key_unproven", "repo_open_failed"):
            self.assertEqual(hoststop.save_line(json.dumps({"v": 1, "save_failed": word})), ("failed", word))
            out, _, _, reports = self.run_stop(True, result={"state": "failed", "word": word})
            self.assertEqual(out["save"], self.failed("unreadable"), word)
            self.assertTrue(main.unsaved(out), word)

    def test_attempted_only_with_a_credential(self):
        # (sec2 C1: no credential (no claim, or a refusal) is never "attempted", so serve never holds for it)
        failed = {"state": "failed", "word": "storage"}
        self.assertIs(self.run_stop(False, result=failed)[0]["attempted"], False)
        self.assertIs(self.run_stop(True, refuse=True, result=failed)[0]["attempted"], False)
        self.assertIs(self.run_stop(True, result=failed)[0]["attempted"], True)

    def test_the_hosts_words_are_controls(self):
        # (Codex 2: commands.ts SAVE_FAILURES, for the command's answer and the heartbeat alike)
        for result, word in (({"state": "failed", "word": "over_quota"}, "quota"),
                             ({"state": "failed", "word": "storage"}, "credentials"),
                             ({"state": "failed", "word": "no_key"}, "unreadable"),
                             ({"state": "failed", "word": "error"}, "unreadable"),
                             ({"state": "failed", "word": "exited"}, "unreadable"),
                             ({"state": "failed", "word": "repo_key_unproven"}, "unreadable"),  # (checkRepo K3)
                             ({"state": "failed", "word": "repo_open_failed"}, "unreadable"),  # (checkRepo K2)
                             ({"state": "failed", "word": "?"}, "unreadable"),
                             ({"state": "cut", "done_bytes": 1}, "deadline"),
                             ({"state": "nothing"}, "unreadable")):
            out, _, _, reports = self.run_stop(True, result=result)
            self.assertEqual(reports[-1], ("failed", None, word, None, None), result)
            self.assertEqual(out["save"], self.failed(word), result)

    def test_a_stop_that_raises_is_an_attempted_failed_save(self):
        # (Codex 11: the stop file unwritable after the credential went over: held, as any unfinished save)
        out, _, _, reports = self.run_stop(True, raises=OSError(28, "No space left on device"))
        self.assertEqual((out["state"], out["attempted"]), ("failed", True))
        self.assertEqual(out["save"], self.failed("unreadable"))
        self.assertEqual(reports[-1], ("failed", None, "unreadable", None, None))
        from sbgpu_agent import main
        self.assertTrue(main.unsaved(out))
        out, _, _, _ = self.run_stop(False, raises=OSError(28, "No space left on device"))
        self.assertTrue(main.unsaved(out))  # (no credential handed over, but the home isn't saved: held)


def host_mod():
    from sbgpu_agent import host
    return host


class SaveClockTest(unittest.TestCase):
    """@sagebrush's revised ruling on #253: the agent never ends a save for being slow; only the ceiling (the
    credential's end) does.  stalled() is control's test, for the logs and UI only.  Fake clock."""

    MB = prov.FINAL_SAVE_PROGRESS_BYTES

    def test_a_slow_or_stalled_save_goes_on_to_the_ceiling(self):
        c = hoststop.SaveClock(started=0, ceiling=3600)
        c.progress(10, 5)  # (5 bytes, then nothing at all)
        self.assertTrue(c.stalled(600))
        self.assertTrue(c.may_continue(3599))  # (stalled, but never ended by the agent)
        self.assertFalse(c.may_continue(3600))

    def test_stalled_is_controls_test(self):
        c = hoststop.SaveClock(started=0, ceiling=3600)
        self.assertFalse(c.stalled(59))  # (not before a whole window)
        self.assertTrue(c.stalled(60))
        for t in range(0, 300, 10):
            c.progress(t, (t // 10 + 1) * self.MB)  # (1 MB every 10 s)
        self.assertFalse(c.stalled(290))
        self.assertTrue(c.stalled(360))  # (nothing since 290: the window has passed it)

    def test_the_windows_edge_sample_counts_as_before_it(self):
        # (a figure read exactly a window ago is where the window starts: what moved since is what counts)
        c = hoststop.SaveClock(started=0, ceiling=3600)
        c.progress(40, self.MB)
        c.progress(100, self.MB + self.MB - 1)
        self.assertTrue(c.stalled(100))  # (1 MB - 1 byte in [40, 100])

    def test_under_a_megabyte_a_minute_is_stalled(self):
        # (sec2 N3: control's threshold exactly, 1 MB in 60 s, not merely "nothing moved")
        c = hoststop.SaveClock(started=0, ceiling=3600)
        c.progress(70, self.MB - 1)
        self.assertTrue(c.stalled(100))
        c.progress(80, self.MB + self.MB - 1)
        self.assertFalse(c.stalled(100))  # (exactly 1 MB moved in [40, 100]: not stalled)

    def test_figures_that_go_back_or_arent_counts_move_nothing(self):
        c = hoststop.SaveClock(started=0, ceiling=3600)
        c.progress(10, 5 * self.MB)
        for bad in (5 * self.MB, 4 * self.MB, 0, -1, 1.5e9, True, None, "9999999999"):
            c.progress(90, bad)
        self.assertEqual(c.done, 5 * self.MB)
        self.assertTrue(c.stalled(100))


# (a stand-in `host --user run`: up at once; at SIGTERM it saves as its HOME/save-mode file says, its lines on stderr)
STAND_IN = textwrap.dedent('''\
    #!%s
    import json, os, signal, sys, time
    say = lambda o: print(json.dumps(dict({"v": 1}, **o)), file=sys.stderr, flush=True)
    mode = open(os.environ["HOME"] + "/save-mode").read()
    def term(*a):
        if mode == "saves":
            say({"saving": {"done_bytes": 1000000, "total_bytes": None}})
            say({"saving": {"done_bytes": 2000000, "total_bytes": None}})
            had = os.path.exists(os.environ["HOME"] + "/shm/sagebrush-host/save.json")  # (its credential, as read)
            say({"saved": {"snapshot": "s1", "bytes": 2000000, "uploaded_bytes": 2000000, "uploads_peak": 16,
                           "credential": had}})
            sys.exit(0)
        if mode == "fails":
            say({"save_failed": "storage"}); sys.exit(4)
        if mode == "nothing":
            say({"saved": None}); sys.exit(0)
        if mode == "moves":  # (2 MB every 0.2 s for 3 s: past a 1 s reserve, as it moves)
            for i in range(15):
                say({"saving": {"done_bytes": (i + 1) * 2000000, "total_bytes": None}}); time.sleep(0.2)
            say({"saved": {"snapshot": "s2", "bytes": 1, "uploaded_bytes": 1, "uploads_peak": 16}}); sys.exit(0)
        if mode == "stalls":  # (one figure, then nothing: ends at its reserve)
            say({"saving": {"done_bytes": 10, "total_bytes": None}}); time.sleep(60); sys.exit(0)
        if mode == "dies":
            os._exit(9)
    signal.signal(signal.SIGTERM, term)
    say({"state": "PAIRED", "serving": True})
    while True:
        time.sleep(1)
''' % sys.executable)


class StopAndSaveTest(unittest.TestCase):
    """The host's stop against a stand-in that speaks the host-stop protocol (fleet2's, Dec 3)."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.agent = os.path.join(self.tmp, "sagebrush-agent")
        with open(self.agent, "w") as f:
            f.write(STAND_IN)
        os.chmod(self.agent, 0o755)
        self.stop_path = os.path.join(self.tmp, "state", "stop.json")
        os.makedirs(os.path.dirname(self.stop_path))
        self.cred_path = os.path.join(self.tmp, "shm", "sagebrush-host", "save.json")
        self.before = set(owned.OWNED)

    def stop(self, mode, credential=CRED, deadline_ms=None):
        with open(os.path.join(self.tmp, "save-mode"), "w") as f:
            f.write(mode)
        proc = host.run(member(self.tmp), switch=False, agent=self.agent)
        seen = []
        now = int(time.time() * 1000)
        try:
            result = hoststop.stop_and_save(proc, member(self.tmp), credential,
                                            deadline_ms if deadline_ms is not None else now + 3600_000,
                                            on_progress=lambda done, stalled: seen.append(done),
                                            stop_path=self.stop_path, credential_path=self.cred_path, grace=1)
            self.ended = prov._exited(proc.pid, 1.0)  # (the host ended by the stop itself, before the life cycle's)
        finally:
            prov.stop(proc, grace=2)  # (as the life cycle's stop does next: reaped, its output closed)
        self.assertFalse(os.path.exists(self.cred_path))  # (the credential never outlives the stop)
        self.assertEqual(set(owned.OWNED) - self.before, set())
        return result, seen

    def test_a_save(self):
        result, seen = self.stop("saves")
        self.assertEqual(result, {"state": "saved", "record": {"snapshot": "s1", "bytes": 2000000,
                                                               "uploaded_bytes": 2000000, "uploads_peak": 16,
                                                               "credential": True}})  # (the host had it at SIGTERM)
        self.assertEqual(seen, [1000000, 2000000])
        with open(self.stop_path) as f:  # (the stand-in leaves it; the real host deletes it once read)
            self.assertEqual(json.load(f)["stop"]["uploads"], 16)

    def test_a_failed_save_and_nothing_to_save(self):
        self.assertEqual(self.stop("fails")[0], {"state": "failed", "word": "storage"})
        self.assertEqual(self.stop("nothing")[0], {"state": "nothing"})

    def test_a_long_save_goes_on(self):
        t0 = time.monotonic()
        result, seen = self.stop("moves")
        self.assertEqual(result["state"], "saved")
        self.assertGreater(time.monotonic() - t0, 2.5)
        self.assertEqual(len(seen), 15)

    def test_a_stalled_save_goes_on_to_its_ceiling_then_is_cut(self):
        # (never ended for being slow; at the ceiling (the credential's end) plus grace, the host's group is killed
        # and the previous snapshot stays the latest)
        t0 = time.monotonic()
        result, _ = self.stop("stalls", deadline_ms=int(time.time() * 1000) + 1500)
        self.assertEqual(result, {"state": "cut", "done_bytes": 10})
        self.assertTrue(self.ended)  # (tests4 on #253: a host still alive at the ceiling has its group killed)
        self.assertGreater(time.monotonic() - t0, 2.4)  # (1.5 s to the ceiling, 1 s grace)
        self.assertLess(time.monotonic() - t0, 6)

    def test_the_ceiling_cuts_even_a_moving_save(self):
        result, _ = self.stop("moves", deadline_ms=int(time.time() * 1000) + 500)
        self.assertEqual(result["state"], "cut")

    def test_a_host_that_dies_without_a_result(self):
        self.assertEqual(self.stop("dies")[0], {"state": "failed", "word": "exited"})

    def test_no_credential_writes_none(self):
        result, _ = self.stop("nothing", credential=None)
        self.assertEqual(result, {"state": "nothing"})


if __name__ == "__main__":
    unittest.main()


class StartupStopLiveTest(unittest.TestCase):
    """cx3's live probe at c349885 (@sagebrush: fail closed): a host that wrote the member's data and said it serves,
    its state line not yet read when the stop comes, with control refusing the final credential (503).  Never
    answered as never-served: the save failed, and the pod is held.  The stand-in host answers saved:null at its
    SIGTERM (as with no credential)."""

    def test_an_unread_state_line_with_no_credential_is_held(self):
        from sbgpu_agent import main
        from sbgpu_agent.control import Control
        from sbgpu_agent.lifecycle import Lifecycle, Stopping
        for prior in (None, "ab" * 32):
            home = tempfile.mkdtemp()
            program = os.path.join(home, "mock-host")
            with open(program, "w") as f:
                f.write("#!%s\n" % sys.executable + textwrap.dedent("""\
                    import os, signal, sys, time
                    def stop(*a):
                        print('{"v":1,"saved":null}', flush=True); sys.exit(0)
                    signal.signal(signal.SIGTERM, stop)
                    print('{"v":1,"state":"PAIRED","serving":true}', flush=True)
                    open(os.environ["HOME"] + "/member-data", "w").write("new user write")
                    open(os.environ["HOME"] + "/serving", "w").close()
                    while True:
                        time.sleep(1)
                    """))
            os.chmod(program, 0o700)
            release, processes = threading.Event(), []

            class Pipe:  # (the reader held before its first line: the state line is unread at the stop)
                def __init__(self, raw):
                    self.raw, self.first = raw, True

                def readline(self, n):
                    if self.first:
                        self.first = False
                        release.wait(5)
                    return self.raw.readline(n)

                def __getattr__(self, k):
                    return getattr(self.raw, k)

            def popen(*a, **kw):
                proc = owned.Popen(*a, **kw)
                processes.append(proc)
                proc.stdout = Pipe(proc.stdout)
                return proc

            def stopping():
                end = time.monotonic() + 5
                while not os.path.exists(os.path.join(home, "serving")) and time.monotonic() < end:
                    time.sleep(0.005)
                return True

            def provision(m, *a, **kw):
                try:
                    return host.run(m, switch=False, agent=program, popen=popen, stopping=stopping), None
                finally:
                    release.set()

            control = Control("https://control.example.com", lambda *a: (503, b'{"error":{"code":"notReady"}}'))
            control.token = "mock"
            m = member(home)

            def stop(proc, mem, cred, deadline, **kw):
                return hoststop.stop_and_save(proc, mem, cred, deadline, credential_path=os.path.join(home, "f.json"),
                                              stop_path=os.path.join(home, "stop.json"), **kw)
            life = Lifecycle(control, 1, ensure_member=lambda: m, provision=provision,
                             host_stop=host.host_stopper(control, 1, stop=stop),
                             stop_daemon=lambda proc, **kw: prov.stop(proc, grace=2), sweep=lambda *a, **kw: True,
                             processes=lambda uid: [])
            life.restored = {"snapshot": prior}
            try:
                with self.assertRaises(Stopping):
                    life.start()
                with open(os.path.join(home, "member-data")) as f:
                    self.assertEqual(f.read(), "new user write")
                result = life.stop()
                self.assertEqual(main.command_save(result), main.failed_save("credentials"), prior)
                self.assertTrue(main.unsaved(result), prior)  # (held: never "restoring", never the old snapshot)
            finally:
                release.set()
                for proc in processes:
                    prov.stop(proc, grace=2)
