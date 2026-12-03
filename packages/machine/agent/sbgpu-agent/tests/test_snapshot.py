"""The snapshot format (sbgpu_agent/snapshot.py): the manifest's rules (SEC S2: untrusted input), blobs checked by
hash, dedupe within the prefix, and the commit that moves HEAD only with If-Match, against the S3 stub with
signatures and scope checked."""

import hashlib
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sbgpu_agent import s3, snapshot as S  # noqa: E402
from sbgpu_agent.s3stub import Stub  # noqa: E402

ID = "0123456789abcdefghjk"
PREFIX = "p/prj_%s/m/mbr_%s/mch_%s/" % (ID, ID, ID)
NOW = 1_800_000_000
AKID = "mock" + "k" * 16
SECRET = "s" * 20 + "/" + "t" * 19
SID = "snp_" + "a" * 20
SID2 = "snp_" + "b" * 20
H = hashlib.sha256(b"hello").hexdigest()


def manifest(**over):
    m = {"version": 1, "snapshotId": SID, "parent": None, "createdAt": "2027-01-15T08:00:00.000Z",
         "dirs": [{"path": "work", "mode": 0o755}],
         "files": [{"path": "work/a.txt", "mode": 0o644, "size": 5, "mtime": NOW, "chunks": [H]}],
         "links": [{"path": "latest", "target": "work/a.txt"}],
         "totals": {"files": 1, "bytes": 5}}
    m.update(over)
    return json.dumps(m).encode()


class Manifest(unittest.TestCase):
    def refused(self, data, sid=SID):
        with self.assertRaises(S.ManifestError):
            S.parse_manifest(data, sid)

    def test_a_good_manifest(self):
        m = S.parse_manifest(manifest(), SID)
        self.assertEqual([f["path"] for f in m["files"]], ["work/a.txt"])
        self.assertEqual(m["totals"], {"files": 1, "bytes": 5})

    def test_paths_must_be_relative_and_normalized(self):
        for bad in ("/etc/passwd", "../x", "work/../../x", "a//b", "./a", "a/.", "a/", "", "a\x00b", "a\\b",
                    "x" * (S.PATH_MAX + 1)):
            f = [{"path": bad, "mode": 0o644, "size": 5, "mtime": NOW, "chunks": [H]}]
            self.refused(manifest(files=f, links=[]))
        for bad in ("/abs", "..", "a/../b"):
            self.refused(manifest(dirs=[{"path": bad, "mode": 0o755}]))
            self.refused(manifest(links=[{"path": bad, "target": "x"}]))

    def test_nothing_under_a_link_or_a_file_and_no_duplicate(self):
        f = [{"path": "latest/evil", "mode": 0o644, "size": 5, "mtime": NOW, "chunks": [H]}]
        self.refused(manifest(files=f))  # (a file written through the link "latest")
        under = "work/a.txt/b"  # (SEC H2, TESTS F1: under the file "work/a.txt", each kind of entry)
        e = {"path": under, "mode": 0o644, "size": 5, "mtime": NOW, "chunks": [H]}
        self.refused(manifest(files=[*json.loads(manifest())["files"], e], totals={"files": 2, "bytes": 10}))
        self.refused(manifest(dirs=[{"path": "work", "mode": 0o755}, {"path": under, "mode": 0o755}]))
        self.refused(manifest(links=[{"path": under, "target": "x"}]))
        self.refused(manifest(dirs=[{"path": "work", "mode": 0o755}, {"path": "latest/d", "mode": 0o755}]))
        self.assertEqual(len(S.parse_manifest(manifest(dirs=[]), SID)["files"]), 1)  # (an unlisted parent is fine)
        near = [*json.loads(manifest())["files"], {**e, "path": "work/a.txtb/c"}]  # (a prefix that isn't a parent)
        self.assertEqual(len(S.parse_manifest(manifest(files=near, totals={"files": 2, "bytes": 10}), SID)["files"]), 2)
        self.refused(manifest(dirs=[{"path": "latest", "mode": 0o755}]))  # (the same path twice)
        self.refused(manifest(dirs=[{"path": "work", "mode": 0o755}, {"path": "work", "mode": 0o700}]))

    def test_hashes_sizes_modes_and_counts(self):
        def f(**o):
            e = {"path": "work/a.txt", "mode": 0o644, "size": 5, "mtime": NOW, "chunks": [H]}
            e.update(o)
            return manifest(files=[e], totals={"files": 1, "bytes": e["size"] if type(e["size"]) is int else 0})
        for bad in ({"chunks": [H.upper()]}, {"chunks": [H[:-1]]}, {"chunks": []}, {"chunks": [H, H]},
                    {"size": -1}, {"size": S.FILE_MAX + 1}, {"size": 5.0}, {"size": True},
                    {"mode": 0o4755}, {"mode": -1}, {"mtime": -1}, {"chunks": "x"}):
            self.refused(f(**bad))
        big = S.CHUNK + 1
        self.assertEqual(len(S.parse_manifest(f(size=big, chunks=[H, H]), SID)["files"][0]["chunks"]), 2)
        empty = S.parse_manifest(manifest(files=[{"path": "e", "mode": 0o600, "size": 0, "mtime": 0, "chunks": []}],
                                          totals={"files": 1, "bytes": 0}), SID)
        self.assertEqual(empty["files"][0]["chunks"], [])

    def test_the_whole_shape(self):
        self.refused(manifest(), SID2)  # (fetched under another snapshot's name)
        self.refused(manifest(version=2))
        self.refused(manifest(version=True))
        self.refused(manifest(parent="snp_x"))
        self.refused(manifest(createdAt="yesterday"))
        self.refused(manifest(totals={"files": 2, "bytes": 5}))
        self.refused(manifest(totals={"files": 1, "bytes": 6}))
        self.refused(manifest(extra=1))
        self.refused(json.dumps([1]).encode())
        self.refused(b"not json")
        self.refused(b"\xff\xfe")
        self.refused(manifest() + b" " * S.MANIFEST_MAX)  # (valid JSON, only past the size)
        self.refused(b"[" * 100000)
        self.refused(manifest(links=[{"path": "l", "target": ""}]))
        self.refused(manifest(links=[{"path": "l", "target": "a\x00b"}]))
        self.refused(manifest(createdAt="\u0662\u0660\u0662\u0667-01-15T08:00:00Z"))  # (SEC N1: ASCII digits only)
        good = manifest().decode()
        self.refused(good.replace('"path": "work"', '"path": "../x", "path": "work"', 1).encode())  # (a key twice)

    def test_lone_surrogates_are_refused(self):
        # (SEC H1: JSON's "\ud800" escape decodes to a str no filesystem call takes)
        for field in ('"path": "work"', '"target": "work/a.txt"'):
            data = manifest().decode().replace(field, field[:-1] + '\\ud800"', 1).encode()
            self.assertIn(b"\\ud800", data)
            self.refused(data)

    def test_entry_and_byte_caps(self):
        many = [{"path": "d%d" % i, "mode": 0o755} for i in range(S.FILES_MAX)]
        self.refused(manifest(dirs=many))  # (with the file and the link: one past the cap)
        n = 3
        files = [{"path": "f%d" % i, "mode": 0o644, "size": S.FILE_MAX, "mtime": 0,
                  "chunks": [H] * S.chunk_count(S.FILE_MAX)} for i in range(n)]
        self.refused(manifest(files=files, links=[], totals={"files": n, "bytes": n * S.FILE_MAX}))

    def test_build_writes_only_what_parse_takes(self):
        data = S.build_manifest(SID, None, "2027-01-15T08:00:00Z", [], [
            {"path": "x", "mode": 0o600, "size": 5, "mtime": NOW, "chunks": [H]}], [])
        self.assertEqual(S.parse_manifest(data, SID)["totals"], {"files": 1, "bytes": 5})
        with self.assertRaises(S.ManifestError):
            S.build_manifest(SID, None, "2027-01-15T08:00:00Z", [], [
                {"path": "../x", "mode": 0o600, "size": 5, "mtime": NOW, "chunks": [H]}], [])

    def test_ids_and_keys(self):
        sid = S.new_snapshot_id()
        self.assertRegex(sid, S.SNAPSHOT_RE)
        self.assertNotEqual(sid, S.new_snapshot_id())
        self.assertEqual(S.new_snapshot_id(lambda n: bytes(range(n))), "snp_0123456789abcdefghjk")
        for bad in ("snp_x", "SNP_" + "a" * 20, None, "../HEAD"):
            with self.assertRaises(ValueError):
                S.manifest_key(bad)
        for bad in (H.upper(), H[:-1], None):
            with self.assertRaises(ValueError):
                S.blob_key(bad)


class AgainstTheStub(unittest.TestCase):
    def setUp(self):
        self.stub = Stub("sbgpu-local", verify=(AKID, SECRET), scope=(PREFIX, s3.PURPOSE_ACTIONS["save"]))
        self.stub.start()
        self.addCleanup(self.stub.stop)
        self.client = self.make()

    def make(self):
        a = {"accessKeyId": AKID, "secretAccessKey": SECRET, "sessionToken": "session-x", "endpoint": self.stub.endpoint,
             "bucket": "sbgpu-local", "prefix": PREFIX, "purpose": "save", "actions": ["get", "head", "list", "put", "delete"],
             "expiresAt": "2027-01-15T08:15:00.000Z"}
        return s3.S3(s3.credentials(a, "save", now=NOW, local=True), now=lambda: NOW)

    def save(self, sid, head_etag, content=b"hello"):
        sha = S.put_blob(self.client, content)
        data = S.build_manifest(sid, None, "2027-01-15T08:00:00Z", [], [
            {"path": "f", "mode": 0o644, "size": len(content), "mtime": NOW, "chunks": [sha]}], [])
        return S.commit(self.client, data, sid, head_etag)

    def test_a_first_save_then_a_second_moves_head(self):
        self.assertEqual(S.read_head(self.client), (None, None))
        self.save(SID, None)
        sid, etag = S.read_head(self.client)
        self.assertEqual(sid, SID)
        self.assertEqual(S.read_manifest(self.client, SID)["files"][0]["chunks"], [H])
        self.save(SID2, etag, b"world")
        self.assertEqual(S.read_head(self.client)[0], SID2)

    def test_a_second_writer_conflicts_and_head_stays(self):
        self.save(SID, None)
        _, etag = S.read_head(self.client)
        self.save(SID2, etag, b"one")  # (another writer moved HEAD meanwhile)
        with self.assertRaises(s3.S3Error) as e:
            self.save("snp_" + "c" * 20, etag, b"two")
        self.assertEqual(e.exception.word, "conflict")
        self.assertEqual(S.read_head(self.client)[0], SID2)
        with self.assertRaises(s3.S3Error) as e:
            self.save("snp_" + "d" * 20, None)  # (a "first" save when HEAD exists)
        self.assertEqual(e.exception.word, "conflict")

    def test_commit_writes_only_a_manifest_parse_takes(self):
        with self.assertRaises(S.ManifestError):
            S.commit(self.client, manifest(files=[{"path": "../x", "mode": 0o644, "size": 5, "mtime": NOW,
                                                   "chunks": [H]}], links=[]), SID, None)
        with self.assertRaises(S.ManifestError):
            S.commit(self.client, manifest(), SID2, None)  # (bytes naming another snapshot)
        self.assertEqual(self.stub.objects, {})

    def test_a_manifest_is_written_once(self):
        self.save(SID, None)
        _, etag = S.read_head(self.client)
        with self.assertRaises(s3.S3Error) as e:
            self.save(SID, etag, b"other")
        self.assertEqual(e.exception.word, "conflict")

    def test_dedupe_within_the_prefix(self):
        present = S.present_blobs(self.client)
        self.assertEqual(present, set())
        self.assertEqual(S.put_blob(self.client, b"hello", present), H)
        puts = sum(1 for m, _ in self.stub.requests if m == "PUT")
        self.assertEqual(S.put_blob(self.client, b"hello", present), H)  # (known: no request at all)
        self.assertEqual(S.put_blob(self.client, b"hello"), H)  # (unknown: a HEAD finds it, no PUT)
        self.assertEqual(sum(1 for m, _ in self.stub.requests if m == "PUT"), puts)
        self.assertEqual(S.present_blobs(self.client), {H})

    def test_blobs_are_checked_by_hash(self):
        S.put_blob(self.client, b"hello")
        self.assertEqual(S.get_blob(self.client, H), b"hello")
        key = PREFIX + "b/" + H
        self.stub.objects[key] = (b"tampered", self.stub.objects[key][1])
        with self.assertRaises(S.ManifestError):
            S.get_blob(self.client, H)
        with self.assertRaises(S.ManifestError):
            S.get_blob(self.client, "0" * 64)  # (missing)
        with self.assertRaises(s3.S3Error):
            S.put_blob(self.client, b"x" * (S.CHUNK + 1))

    def test_a_planted_head_or_manifest_is_refused(self):
        for planted in (b"../../etc", b"snp_" + b"a" * 20 + b" " * 100, b"\xff"):
            self.stub.objects[PREFIX + "HEAD"] = (planted, '"e1"')
            with self.assertRaises(S.ManifestError):
                S.read_head(self.client)
        self.stub.objects[PREFIX + "HEAD"] = (SID.encode(), '"e1"')
        with self.assertRaises(S.ManifestError):
            S.read_manifest(self.client, SID)  # (missing)
        self.stub.objects[PREFIX + "s/%s.json" % SID] = (manifest(files=[
            {"path": "/etc/cron.d/x", "mode": 0o644, "size": 5, "mtime": NOW, "chunks": [H]}], links=[]), '"e2"')
        with self.assertRaises(S.ManifestError):
            S.read_manifest(self.client, SID)


if __name__ == "__main__":
    unittest.main()
