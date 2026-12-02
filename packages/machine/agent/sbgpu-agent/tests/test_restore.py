"""The restore (restore.py) against the loopback S3 stub, every request signed and scoped as a restore credential
(get and head only): snapshots are planted in the stub's store directly."""

import hashlib
import json
import os
import shutil
import stat
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import restore as R, s3, snapshot as S  # noqa: E402
from sbgpu_agent.s3stub import Stub  # noqa: E402

ID = "0123456789abcdefghjk"
PREFIX = "p/prj_%s/m/mbr_%s/" % (ID, ID)
NOW = 1_800_000_000
AKID = "mock" + "k" * 16
SECRET = "s" * 20 + "/" + "t" * 19
SID = "snp_" + "a" * 20
UID, GID = os.getuid(), os.getgid()


class FakeControl:
    def __init__(self, endpoint):
        self.endpoint, self.asked = endpoint, []

    def storage_credentials(self, incarnation, purpose):
        self.asked.append(purpose)
        return {"accessKeyId": AKID, "secretAccessKey": SECRET, "sessionToken": "session-x", "endpoint": self.endpoint,
                "bucket": "sbgpu-local", "prefix": PREFIX, "purpose": purpose,
                "actions": list(s3.PURPOSE_ACTIONS[purpose]),
                "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW + 600))}


class Restore(unittest.TestCase):
    def setUp(self):
        self.stub = Stub("sbgpu-local", verify=(AKID, SECRET), scope=(PREFIX, s3.PURPOSE_ACTIONS["restore"]))
        self.stub.start()
        self.addCleanup(self.stub.stop)
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root, True)
        self.home = os.path.join(self.root, "sagebrush")
        os.mkdir(self.home, 0o750)
        with open(os.path.join(self.home, "old.txt"), "w") as f:
            f.write("before")
        self.control = FakeControl(self.stub.endpoint)

    def plant(self, key, body):
        self.stub.objects[PREFIX + key] = (body, '"%s"' % hashlib.md5(body).hexdigest())

    def blob(self, data):
        sha = hashlib.sha256(data).hexdigest()
        self.plant("b/" + sha, data)
        return sha

    def snapshot(self, files=(), dirs=(), links=(), head=True):
        fs = [{"path": p, "mode": mode, "size": len(data), "mtime": 1_700_000_000, "chunks": [self.blob(data)] if data else []}
              for p, data, mode in files]
        manifest = S.build_manifest(SID, None, "2027-01-15T08:00:00Z", list(dirs), fs, list(links))
        self.plant("s/%s.json" % SID, manifest)
        if head:
            self.plant("HEAD", SID.encode())
        return manifest

    def run_restore(self, **kw):
        return R.restore(self.control, 1, self.home, UID, GID, now=lambda: NOW, local=True,
                         statvfs=kw.pop("statvfs", lambda p: os.statvfs_result((4096, 4096, 10 ** 9, 10 ** 9, 10 ** 9, 0, 0, 0, 0, 255))),
                         **kw)

    def untouched(self):
        self.assertEqual(os.listdir(self.home), ["old.txt"])
        self.assertEqual([n for n in os.listdir(self.root) if n != "sagebrush"], [])  # (no staging left)

    def test_no_head_is_a_first_incarnation(self):
        self.assertEqual(self.run_restore(), {"snapshotId": None, "etag": None})
        self.assertEqual(os.listdir(self.home), ["old.txt"])
        self.assertEqual(self.control.asked, ["restore"])

    def test_a_snapshot_is_published_whole_with_its_modes_and_links(self):
        self.snapshot(files=[("notes/a.txt", b"hello", 0o640), ("empty", b"", 0o600), ("run.sh", b"#!/bin/sh\n", 0o755)],
                      dirs=[{"path": "notes", "mode": 0o750}, {"path": "ro", "mode": 0o500}],
                      links=[{"path": "link", "target": "notes/a.txt"}, {"path": "ro/up", "target": "../empty"}])
        record = self.run_restore()
        self.assertEqual(record["snapshotId"], SID)
        self.assertTrue(record["etag"])
        self.assertEqual(sorted(os.listdir(self.home)), ["empty", "link", "notes", "ro", "run.sh"])  # (old.txt is gone)
        with open(os.path.join(self.home, "link")) as f:
            self.assertEqual(f.read(), "hello")
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.home, "run.sh")).st_mode), 0o755)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.home, "ro")).st_mode), 0o500)  # (set after its link)
        self.assertEqual(os.readlink(os.path.join(self.home, "ro/up")), "../empty")
        self.assertEqual(os.stat(os.path.join(self.home, "notes/a.txt")).st_mtime, 1_700_000_000)
        self.assertEqual(stat.S_IMODE(os.stat(self.home).st_mode), 0o750)  # (the home keeps its own mode)
        self.assertEqual([n for n in os.listdir(self.root) if n != "sagebrush"], [])  # (the old tree removed)
        self.assertEqual({m for m, _ in self.stub.requests}, {"GET"})  # (reads only, no listing)
        os.chmod(os.path.join(self.home, "ro"), 0o700)

    def test_a_link_to_an_outside_file_never_changes_it(self):
        # (sec2 V1: owners and modes are set by fd or with lchown, never through a link)
        sentinel = os.path.join(self.root, "sentinel")
        with open(sentinel, "w") as f:
            f.write("keep")
        os.chmod(sentinel, 0o600)
        self.snapshot(files=[("a", b"x", 0o644)], links=[{"path": "evil", "target": sentinel}])
        chowned = []
        real = os.chown

        def chown(p, uid, gid, follow_symlinks=True):
            chowned.append((os.path.basename(p), follow_symlinks))
            return real(p, uid, gid, follow_symlinks=follow_symlinks)
        with mock.patch.object(R.os, "chown", chown):
            self.run_restore()
        self.assertIn(("evil", False), chowned)
        self.assertNotIn(("evil", True), chowned)
        self.assertEqual(stat.S_IMODE(os.stat(sentinel).st_mode), 0o600)
        with open(sentinel) as f:
            self.assertEqual(f.read(), "keep")

    def test_every_corruption_leaves_the_home_unchanged_and_no_record(self):
        cases = {
            "wrong hash": lambda: self.plant("b/" + hashlib.sha256(b"hello").hexdigest(), b"jello"),
            "missing blob": lambda: self.stub.objects.pop(PREFIX + "b/" + hashlib.sha256(b"hello").hexdigest()),
            "malformed HEAD": lambda: self.plant("HEAD", b"not-a-snapshot"),
            "missing manifest": lambda: self.stub.objects.pop(PREFIX + "s/%s.json" % SID),
            "malformed manifest": lambda: self.plant("s/%s.json" % SID, b'{"version": 1}'),
        }
        for name, damage in cases.items():
            self.stub.objects.clear()
            self.snapshot(files=[("a.txt", b"hello", 0o644)])
            damage()
            with self.assertRaises(R.RestoreError, msg=name) as e:
                self.run_restore()
            self.assertEqual(e.exception.word, "unreadable", name)
            self.untouched()

    def test_a_chunk_of_the_wrong_length_fails(self):
        # (a short body: the chunk hashes fine, but the file's bytes don't reach its declared size)
        sha = self.blob(b"hel")
        manifest = json.loads(self.snapshot(files=[("a.txt", b"hello", 0o644)]))
        manifest["files"][0]["chunks"] = [sha]
        self.plant("s/%s.json" % SID, json.dumps(manifest).encode())
        with self.assertRaises(R.RestoreError) as e:
            self.run_restore()
        self.assertEqual(e.exception.word, "unreadable")
        self.untouched()
        # (and a body longer than the declared size)
        manifest["files"][0]["size"] = 2
        manifest["totals"]["bytes"] = 2
        manifest["files"][0]["chunks"] = [self.blob(b"hel")]
        self.plant("s/%s.json" % SID, json.dumps(manifest).encode())
        with self.assertRaises(R.RestoreError):
            self.run_restore()
        self.untouched()

    def test_no_room_is_refused_before_any_write(self):
        self.snapshot(files=[("a.txt", b"hello", 0o644)])
        tight = lambda p: os.statvfs_result((4096, 1, 10, 0, 0, 0, 0, 0, 0, 255))
        with self.assertRaises(R.RestoreError) as e:
            self.run_restore(statvfs=tight)
        self.assertEqual(e.exception.word, "space")
        self.untouched()
        self.assertFalse(any(k.endswith("b/" + hashlib.sha256(b"hello").hexdigest()) for _, k in self.stub.requests))

    def test_the_swap_is_the_commit_point(self):
        self.snapshot(files=[("a.txt", b"hello", 0o644)])
        seen = []

        def refuse(a, b):
            seen.append(sorted(os.listdir(a)))
            raise OSError(22, "EINVAL")
        with self.assertRaises(R.RestoreError) as e:
            self.run_restore(exchange=refuse)
        self.assertEqual(e.exception.word, "exchange")
        self.assertEqual(seen, [["a.txt"]])  # (the staging tree was complete when the swap was tried)
        self.untouched()  # (no non-atomic fallback)

    def test_a_failure_after_the_swap_keeps_the_record(self):
        self.snapshot(files=[("a.txt", b"hello", 0o644)])
        with mock.patch.object(R.shutil, "rmtree", side_effect=OSError("busy")):
            record = self.run_restore()
        self.assertEqual(record["snapshotId"], SID)
        self.assertEqual(os.listdir(self.home), ["a.txt"])

    def test_leftover_staging_is_removed_at_the_next_start(self):
        left = os.path.join(self.root, R.STAGING + "sagebrush-dead")
        os.makedirs(os.path.join(left, "x"))
        os.symlink(self.home, os.path.join(left, "x", "home-link"))  # (removed as a link, never followed)
        R.cleanup_leftovers(self.home)
        self.assertFalse(os.path.exists(left))
        self.assertEqual(os.listdir(self.home), ["old.txt"])

    def test_a_refused_credential(self):
        self.control.storage_credentials = lambda i, p: (_ for _ in ()).throw(s3.S3Error("credentials", 409, "x"))
        with self.assertRaises(R.RestoreError) as e:
            self.run_restore()
        self.assertEqual(e.exception.word, "credentials")
        self.untouched()


if __name__ == "__main__":
    unittest.main()
