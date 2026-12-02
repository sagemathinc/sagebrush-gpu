"""The final save (save.py) against the loopback S3 stub, every request signed and scoped as a final credential."""

import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import s3, save, snapshot as S  # noqa: E402
from sbgpu_agent.s3stub import Stub  # noqa: E402

ID = "0123456789abcdefghjk"
PREFIX = "p/prj_%s/m/mbr_%s/" % (ID, ID)
NOW = 1_800_000_000
AKID = "mock" + "k" * 16
SECRET = "s" * 20 + "/" + "t" * 19
SID, SID2 = "snp_" + "a" * 20, "snp_" + "b" * 20


class FakeControl:
    def __init__(self, endpoint, expires=NOW + 3000, refuse=False):
        self.endpoint, self.expires, self.refuse, self.asked = endpoint, expires, refuse, []

    def storage_credentials(self, incarnation, purpose):
        self.asked.append((incarnation, purpose))
        if self.refuse:
            raise s3.S3Error("credentials", 409, "invalidState")
        import time as _t
        return {"accessKeyId": AKID, "secretAccessKey": SECRET, "sessionToken": "session-x", "endpoint": self.endpoint,
                "bucket": "sbgpu-local", "prefix": PREFIX, "purpose": purpose,
                "actions": list(s3.PURPOSE_ACTIONS[purpose]),
                "expiresAt": _t.strftime("%Y-%m-%dT%H:%M:%SZ", _t.gmtime(self.expires))}


class FinalSave(unittest.TestCase):
    def setUp(self):
        self.stub = Stub("sbgpu-local", verify=(AKID, SECRET), scope=(PREFIX, s3.PURPOSE_ACTIONS["final"]))
        self.stub.start()
        self.addCleanup(self.stub.stop)
        self.home = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(self.home, ignore_errors=True))
        self.control = FakeControl(self.stub.endpoint)
        self.ids = iter([SID, SID2, "snp_" + "c" * 20])

    def run_save(self, record, **kw):
        kw.setdefault("now", lambda: NOW)
        return save.final_save(self.control, 1, self.home, record, new_id=lambda: next(self.ids),
                               created_at="2027-01-15T08:00:00Z", local=True, **kw)

    def reader(self):
        a = self.control.storage_credentials(1, "final")
        return s3.S3(s3.credentials(a, "final", now=NOW, local=True), now=lambda: NOW)

    def write(self, rel, data=b"x", mode=0o644):
        p = os.path.join(self.home, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        os.chmod(p, mode)
        return p

    def puts(self):
        return [k for m, k in self.stub.requests if m == "PUT"]

    def test_no_restore_record_means_no_save_and_no_request(self):
        self.write("a.txt")
        self.assertEqual(self.run_save(None).word, "off")
        self.assertEqual((self.stub.requests, self.control.asked), ([], []))

    def test_a_first_save_then_a_second_on_its_etag(self):
        self.write("notes/a.txt", b"hello")
        self.write("big.bin", os.urandom(3 * 1024 + 7))
        self.write("empty", b"")
        os.symlink("notes/a.txt", os.path.join(self.home, "link"))
        os.symlink("/etc/passwd", os.path.join(self.home, "outside"))  # (recorded as a link, never read)
        os.mkfifo(os.path.join(self.home, "pipe"))  # (skipped, and the walk doesn't hang on it)
        os.chmod(os.path.join(self.home, "notes"), 0o750)
        r = self.run_save({"snapshotId": None, "etag": None})
        self.assertEqual((r.word, r.snapshot_id, r.files, r.skipped), ("saved", SID, 3, 1))
        self.assertEqual(self.control.asked, [(1, "final")])
        client = self.reader()
        head, etag = S.read_head(client)
        self.assertEqual(head, SID)
        m = S.read_manifest(client, SID)
        self.assertEqual({f["path"]: f["size"] for f in m["files"]}, {"notes/a.txt": 5, "big.bin": 3 * 1024 + 7, "empty": 0})
        self.assertEqual({l["path"]: l["target"] for l in m["links"]}, {"link": "notes/a.txt", "outside": "/etc/passwd"})
        self.assertEqual(m["dirs"], [{"path": "notes", "mode": 0o750}])
        a = [f for f in m["files"] if f["path"] == "notes/a.txt"][0]
        self.assertEqual(S.get_blob(client, a["chunks"][0]), b"hello")
        self.assertIsNone(m["parent"])
        # the next save is a child of the first, conditional on its ETag; an unchanged chunk isn't sent again
        before = len(self.puts())
        self.write("notes/b.txt", b"more")
        r2 = self.run_save({"snapshotId": SID, "etag": etag})
        self.assertEqual(r2.word, "saved")
        self.assertEqual(S.read_head(client)[0], SID2)
        self.assertEqual(S.read_manifest(client, SID2)["parent"], SID)
        self.assertEqual(len(self.puts()) - before, 3)  # (b.txt's chunk, the manifest, HEAD)

    def test_another_writer_moved_head_conflict_and_head_stays(self):
        self.write("a.txt", b"one")
        self.run_save({"snapshotId": None, "etag": None})
        client = self.reader()
        _, etag = S.read_head(client)
        self.write("a.txt", b"two")
        self.run_save({"snapshotId": SID, "etag": etag})  # (another writer: HEAD is SID2 now)
        self.write("a.txt", b"three")
        r = self.run_save({"snapshotId": SID, "etag": etag})
        self.assertEqual(r.word, "conflict")
        self.assertEqual(S.read_head(client)[0], SID2)

    def test_a_first_save_conflicts_with_a_head_that_appeared(self):
        self.write("a.txt", b"one")
        self.run_save({"snapshotId": None, "etag": None})
        r = self.run_save({"snapshotId": None, "etag": None})  # (the restore saw no HEAD, but one exists now)
        self.assertEqual(r.word, "conflict")
        self.assertEqual(S.read_head(self.reader())[0], SID)

    def test_one_byte_over_the_total_cap_saves_nothing(self):
        self.write("a", b"x" * 10)
        self.write("b", b"y" * 11)
        with mock.patch.object(S, "TOTAL_MAX", 20):
            r = self.run_save({"snapshotId": None, "etag": None})
        self.assertEqual(r.word, "too-large")
        self.assertEqual(self.puts(), [])
        with mock.patch.object(S, "TOTAL_MAX", 21):
            self.assertEqual(self.run_save({"snapshotId": None, "etag": None}).word, "saved")

    def test_the_entry_and_file_caps(self):
        for i in range(3):
            self.write("f%d" % i)
        with mock.patch.object(S, "FILES_MAX", 2):
            self.assertEqual(self.run_save({"snapshotId": None, "etag": None}).word, "too-large")
        with mock.patch.object(S, "FILE_MAX", 0):
            self.assertEqual(self.run_save({"snapshotId": None, "etag": None}).word, "too-large")
        self.assertEqual(self.puts(), [])

    def test_a_path_past_the_cap_saves_nothing(self):
        # (the cap is 4096 bytes, which the kernel itself refuses to create here; the same check at a smaller cap)
        self.write("dir/" + "n" * 30)
        with mock.patch.object(S, "PATH_MAX", 34):
            self.assertEqual(self.run_save({"snapshotId": None, "etag": None}).word, "saved")
        with mock.patch.object(S, "PATH_MAX", 33):
            self.assertEqual(self.run_save({"snapshotId": None, "etag": None}).word, "too-large")

    def test_a_file_appended_to_while_saving_is_saved_at_its_walked_size(self):
        p = self.write("log", b"a" * 100)
        real = save._chunks

        def grow(path, size, chunk=S.CHUNK):
            with open(p, "ab") as f:
                f.write(b"b" * 50)  # (appended after the walk, before the read)
            return real(path, size, chunk)
        with mock.patch.object(save, "_chunks", grow):
            r = self.run_save({"snapshotId": None, "etag": None})
        self.assertEqual(r.word, "saved")
        f = S.read_manifest(self.reader(), SID)["files"][0]
        self.assertEqual(f["size"], 100)
        self.assertEqual(S.get_blob(self.reader(), f["chunks"][0]), b"a" * 100)

    def test_files_are_chunked_at_the_chunk_size(self):
        self.write("f", b"0123456789")
        with mock.patch.object(S, "CHUNK", 4):
            real = save._chunks
            with mock.patch.object(save, "_chunks", lambda path, size, chunk=4: real(path, size, 4)):
                r = self.run_save({"snapshotId": None, "etag": None})
            self.assertEqual(r.word, "saved")
            f = S.read_manifest(self.reader(), SID)["files"][0]  # (read back under the same chunk size)
        self.assertEqual([S.get_blob(self.reader(), c) for c in f["chunks"]], [b"0123", b"4567", b"89"])

    def test_a_stored_chunk_of_the_wrong_size_is_sent_again(self):
        self.write("f", b"hello")
        sha = __import__("hashlib").sha256(b"hello").hexdigest()
        self.reader().put(S.blob_key(sha), b"hel")  # (a damaged blob under the right name)
        self.assertEqual(self.run_save({"snapshotId": None, "etag": None}).word, "saved")
        self.assertEqual(S.get_blob(self.reader(), sha), b"hello")

    def test_head_failing_after_the_manifest_leaves_the_old_head(self):
        self.write("a", b"one")
        self.run_save({"snapshotId": None, "etag": None})
        _, etag = S.read_head(self.reader())
        real_put = s3.S3.put

        def put(client, key, body, if_match=None, if_none_match=False):
            if key == "HEAD":
                raise s3.S3Error("credentials", 403, "expired")  # (the credential ran out between manifest and HEAD)
            return real_put(client, key, body, if_match=if_match, if_none_match=if_none_match)
        self.write("a", b"two")
        with mock.patch.object(s3.S3, "put", put):
            r = self.run_save({"snapshotId": SID, "etag": etag})
        self.assertEqual(r.word, "incomplete")
        self.assertEqual(S.read_head(self.reader())[0], SID)

    def test_the_credential_is_asked_for_again_when_little_time_is_left(self):
        t = [NOW]
        control = FakeControl(self.stub.endpoint)

        def asked(incarnation, purpose, real=control.storage_credentials):
            control.expires = t[0] + 1500
            return real(incarnation, purpose)
        control.storage_credentials = asked
        made = []
        storage = save._Storage(control, 1, lambda creds, now: made.append(creds) or object(), lambda: t[0], True)
        self.assertEqual(len(made), 1)
        t[0] = NOW + 1500 - save.REFRESH_MARGIN_S - 1  # (more than the margin left: the same credential)
        storage.ready()
        self.assertEqual(len(made), 1)
        t[0] = NOW + 1500 - save.REFRESH_MARGIN_S + 1  # (less than the margin left: asked again)
        storage.ready()
        self.assertEqual(len(made), 2)
        self.assertEqual({p for _, p in control.asked}, {"final"})  # (never "save")

    def test_a_refused_credential_saves_nothing(self):
        self.write("a")
        self.control.refuse = True
        self.assertEqual(self.run_save({"snapshotId": None, "etag": None}).word, "credentials")
        self.assertEqual(self.stub.requests, [])

    def test_another_filesystem_under_home_is_not_crossed(self):
        self.write("a")
        self.write("mnt/secret")
        real = os.lstat

        def lstat(p):
            st = real(p)
            if os.path.basename(p) == "mnt":
                return os.stat_result((st.st_mode, st.st_ino, st.st_dev + 1) + tuple(st)[3:])
            return st
        dirs, files, links, skipped = save.walk(self.home, lstat=lstat)
        self.assertEqual(([f[0] for f in files], dirs, skipped), (["a"], [], 1))

    def test_the_result_carries_no_path(self):
        self.write("secret-name.txt")
        r = self.run_save({"snapshotId": None, "etag": None})
        self.assertNotIn("secret-name", repr(r))
        self.assertIn(r.word, save.WORDS)


if __name__ == "__main__":
    unittest.main()
