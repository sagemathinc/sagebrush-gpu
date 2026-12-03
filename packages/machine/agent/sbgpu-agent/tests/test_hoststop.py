"""The agent host's stop and final save (hoststop.py): the stop file, the credential for the host, the host's save
lines and the final save's clock.  Files in a temporary directory, as the test's own user."""

import json
import os
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import hoststop  # noqa: E402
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
        for k in hoststop.CREDENTIAL_KEYS:  # (every field is needed: a temporary credential without its token fails)
            for bad in (None, "", 1):
                with self.assertRaises(ValueError, msg=(k, bad)):
                    hoststop.credential_file(dict(CRED, **{k: bad}))
        with self.assertRaises(ValueError):
            hoststop.credential_file("cred")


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


class SaveClockTest(unittest.TestCase):
    """sec2's F1 rows for the extension (on #208), here on the host's done_bytes."""

    MB = prov.FINAL_SAVE_PROGRESS_BYTES

    def test_within_the_reserve(self):
        c = hoststop.SaveClock(reserve=100, started=0)
        self.assertTrue(c.may_continue(99.9))
        self.assertFalse(c.may_continue(100))  # (no progress at all: it ends at its reserve)

    def test_past_the_reserve_while_it_moves(self):
        c = hoststop.SaveClock(reserve=100, started=0)
        t = 0
        while t <= 600:
            c.progress(t, (t // 10 + 1) * self.MB)  # (1 MB every 10 s)
            t += 10
        self.assertTrue(c.may_continue(600))

    def test_a_stall_ends_it(self):
        c = hoststop.SaveClock(reserve=100, started=0)
        c.progress(50, 10 * self.MB)
        self.assertTrue(c.may_continue(105))  # (10 MB in the last 60 s)
        self.assertFalse(c.may_continue(111))  # (nothing since t=50: the window has passed it)

    def test_never_past_the_hour_nor_the_ceiling(self):
        c = hoststop.SaveClock(reserve=100, started=0)
        for t in range(0, 3700, 10):
            c.progress(t, (t + 10) * self.MB)
        self.assertTrue(c.may_continue(prov.FINAL_SAVE_MAX_SECONDS - 1))
        self.assertFalse(c.may_continue(prov.FINAL_SAVE_MAX_SECONDS))
        d = hoststop.SaveClock(reserve=100, started=0, ceiling=50)
        self.assertFalse(d.may_continue(50))  # (the stop's own ceiling first)

    def test_figures_that_go_back_or_arent_counts_move_nothing(self):
        c = hoststop.SaveClock(reserve=100, started=0)
        c.progress(10, 5 * self.MB)
        for bad in (5 * self.MB, 4 * self.MB, 0, -1, 1.5e9, True, None, "9999999999"):
            c.progress(90, bad)
        self.assertEqual(c.done, 5 * self.MB)
        self.assertFalse(c.may_continue(100))  # (nothing moved in [40, 100]: ends at its reserve)


if __name__ == "__main__":
    unittest.main()
