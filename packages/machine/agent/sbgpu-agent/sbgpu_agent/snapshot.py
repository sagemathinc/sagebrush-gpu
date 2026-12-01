"""The snapshot format of a member's saved home (the storage data plane, design r2, SEC DESIGN CLEAR S1-S6), and its
commit: content-addressed blobs, an immutable manifest per snapshot, and HEAD moved last by a conditional PUT.

Under the member's prefix (s3.py keeps every key there):
  b/<sha256>               one chunk of a file, at most CHUNK bytes; its key is its own hash, checked on every read
  s/<snapshot id>.json     a manifest: the snapshot's files, links and directories, written once (If-None-Match: *)
  HEAD                     the latest committed snapshot id, replaced only with If-Match on the ETag it was read at,
                           so two writers can't interleave: the second gets "conflict" and nothing it wrote is live

A manifest read back is untrusted input (SEC S2): parse_manifest() refuses anything not exactly the format below,
every path relative, normalized and strict UTF-8 (no "..", no absolute path, no NUL, no empty or "." component, no
duplicate, nothing under a file or a link), no key twice in an object, every hash 64 lowercase hex, every count and size within the caps, before anything is fetched or
written.  A failure is ManifestError, which save-status reports as "unreadable".

    {"version": 1, "snapshotId": "snp_...", "parent": "snp_..." | null, "createdAt": "...Z",
     "dirs":  [{"path": "a", "mode": 448}],
     "files": [{"path": "a/b", "mode": 420, "size": 5, "mtime": 1800000000, "chunks": ["<64 hex>", ...]}],
     "links": [{"path": "a/c", "target": "b"}],
     "totals": {"files": 1, "bytes": 5}}
"""

import hashlib
import json
import os
import re

from . import s3

VERSION = 1
CHUNK = s3.CHUNK_MAX  # (32 MiB: one PUT a chunk, no multipart)
MANIFEST_MAX = 8 * 1024 * 1024  # bytes of one manifest
FILES_MAX = 200_000  # files, links and directories together
FILE_MAX = 50 * 1024 ** 3  # bytes of one file
TOTAL_MAX = 50 * 1024 ** 3  # bytes of all files (the default per-member quota)
PATH_MAX = 4096  # bytes of one path, UTF-8
MODE_MASK = 0o777  # (permission bits only: no setuid, setgid or sticky survives a save)
HEAD_MAX = 64  # bytes of HEAD's content
_ID = "[0-9abcdefghjkmnpqrstvwxyz]{20}"
SNAPSHOT_RE = re.compile(r"\Asnp_%s\Z" % _ID)
SHA_RE = re.compile(r"\A[0-9a-f]{64}\Z")
ISO_RE = re.compile(r"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z\Z")  # (ASCII digits)
ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"


class ManifestError(Exception):
    """A manifest, HEAD or blob that isn't exactly what a save writes ("unreadable" in save-status)."""

    word = "unreadable"


def new_snapshot_id(random_bytes=os.urandom):
    """A fresh snapshot id, as @sbgpu/api's ids make one: snp_ and 20 of its alphabet (100 bits)."""
    raw = random_bytes(20)
    return "snp_" + "".join(ID_ALPHABET[b % 32] for b in raw)


def chunk_count(size):
    return -(-size // CHUNK)  # (0 for an empty file)


def blob_key(sha):
    if not isinstance(sha, str) or not SHA_RE.match(sha):
        raise ValueError("a blob is named by its sha256")
    return "b/" + sha


def manifest_key(snapshot_id):
    if not isinstance(snapshot_id, str) or not SNAPSHOT_RE.match(snapshot_id):
        raise ValueError("a manifest is named by a snapshot id")
    return "s/%s.json" % snapshot_id


def _utf8_len(s):
    """Bytes of s in strict UTF-8; a lone surrogate (JSON lets "\\ud800" through) is ManifestError, since no
    filesystem call could take it."""
    try:
        return len(s.encode("utf-8"))
    except UnicodeEncodeError:
        raise ManifestError("a path that isn't UTF-8")


def check_path(path):
    """`path` if it is a relative, normalized path of the home, else ManifestError."""
    if not isinstance(path, str) or not path or "\x00" in path or "\\" in path:
        raise ManifestError("a malformed path")
    if _utf8_len(path) > PATH_MAX:
        raise ManifestError("a path past its length")
    for part in path.split("/"):
        if part in ("", ".", ".."):  # ("" also refuses an absolute path, a trailing "/" and "//")
            raise ManifestError("a path that isn't normalized")
    return path


def _int(x, lo, hi, what):
    if type(x) is not int or not lo <= x <= hi:
        raise ManifestError("a malformed %s" % what)
    return x


def _exact(obj, keys, what):
    if not isinstance(obj, dict) or set(obj) != set(keys):
        raise ManifestError("a malformed %s" % what)
    return obj


def _no_duplicate_keys(pairs):
    d = dict(pairs)
    if len(d) != len(pairs):
        raise ValueError("a key twice")  # (json would keep the last: {"path": "../x", "path": "ok"})
    return d


def parse_manifest(data, snapshot_id):
    """The manifest in `data` (bytes), checked against every rule above and against the id it was fetched under."""
    if not isinstance(data, (bytes, bytearray)) or len(data) > MANIFEST_MAX:
        raise ManifestError("a manifest past its size")
    try:
        m = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=_no_duplicate_keys)
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise ManifestError("a manifest that isn't JSON")
    _exact(m, ("version", "snapshotId", "parent", "createdAt", "dirs", "files", "links", "totals"), "manifest")
    if m["version"] != VERSION or type(m["version"]) is not int:
        raise ManifestError("an unknown manifest version")
    if m["snapshotId"] != snapshot_id or not isinstance(snapshot_id, str) or not SNAPSHOT_RE.match(snapshot_id):
        raise ManifestError("a manifest under another snapshot's name")
    if m["parent"] is not None and (not isinstance(m["parent"], str) or not SNAPSHOT_RE.match(m["parent"])):
        raise ManifestError("a malformed parent")
    if not isinstance(m["createdAt"], str) or not ISO_RE.match(m["createdAt"]):
        raise ManifestError("a malformed createdAt")
    for k in ("dirs", "files", "links"):
        if not isinstance(m[k], list):
            raise ManifestError("a malformed %s list" % k)
    if len(m["dirs"]) + len(m["files"]) + len(m["links"]) > FILES_MAX:
        raise ManifestError("more entries than the cap")
    seen = set()
    dirs, files, links = [], [], []
    for d in m["dirs"]:
        _exact(d, ("path", "mode"), "directory")
        dirs.append({"path": check_path(d["path"]), "mode": _int(d["mode"], 0, MODE_MASK, "mode")})
    total = 0
    for f in m["files"]:
        _exact(f, ("path", "mode", "size", "mtime", "chunks"), "file")
        size = _int(f["size"], 0, FILE_MAX, "size")
        chunks = f["chunks"]
        if not isinstance(chunks, list) or len(chunks) != chunk_count(size):
            raise ManifestError("a chunk list that doesn't fit the size")
        for c in chunks:
            if not isinstance(c, str) or not SHA_RE.match(c):
                raise ManifestError("a malformed chunk hash")
        total += size
        files.append({"path": check_path(f["path"]), "mode": _int(f["mode"], 0, MODE_MASK, "mode"), "size": size,
                      "mtime": _int(f["mtime"], 0, 2 ** 40, "mtime"), "chunks": list(chunks)})
    for link in m["links"]:
        _exact(link, ("path", "target"), "link")
        target = link["target"]
        if not isinstance(target, str) or not target or "\x00" in target or _utf8_len(target) > PATH_MAX:
            raise ManifestError("a malformed link target")
        links.append({"path": check_path(link["path"]), "target": target})
    for e in dirs + files + links:
        if e["path"] in seen:
            raise ManifestError("a path listed twice")
        seen.add(e["path"])
    leaves = {e["path"] for e in files + links}  # (only a directory, listed or not, has anything under it)
    for e in dirs + files + links:
        parts = e["path"].split("/")
        for i in range(1, len(parts)):
            if "/".join(parts[:i]) in leaves:
                raise ManifestError("a path under a file or a link")  # (nothing is ever written through a link)
    if total > TOTAL_MAX:
        raise ManifestError("more bytes than the cap")
    t = _exact(m["totals"], ("files", "bytes"), "totals")
    if t["files"] != len(files) or t["bytes"] != total or type(t["files"]) is not int or type(t["bytes"]) is not int:
        raise ManifestError("totals that don't add up")
    return {"snapshotId": snapshot_id, "parent": m["parent"], "createdAt": m["createdAt"], "dirs": dirs,
            "files": files, "links": links, "totals": {"files": len(files), "bytes": total}}


def build_manifest(snapshot_id, parent, created_at, dirs, files, links):
    """The manifest's bytes for these entries; checked by parse_manifest before it is returned, so a save never
    writes what a restore would refuse."""
    total = sum(f["size"] for f in files)
    m = {"version": VERSION, "snapshotId": snapshot_id, "parent": parent, "createdAt": created_at,
         "dirs": list(dirs), "files": list(files), "links": list(links),
         "totals": {"files": len(files), "bytes": total}}
    data = json.dumps(m, separators=(",", ":"), sort_keys=True).encode("utf-8")
    parse_manifest(data, snapshot_id)
    return data


def put_blob(client, data, present=None):
    """Uploads one chunk under its hash unless it is known to be there (`present`, a set of hashes from a listing,
    or a HEAD on its key); returns its hash."""
    if not isinstance(data, (bytes, bytearray)) or len(data) > CHUNK:
        raise s3.S3Error("too-large", None, "a chunk is at most %d bytes" % CHUNK)
    sha = hashlib.sha256(data).hexdigest()
    if present is not None and sha in present:
        return sha
    if present is None and client.head(blob_key(sha)) is not None:
        return sha
    client.put(blob_key(sha), bytes(data))
    if present is not None:
        present.add(sha)
    return sha


def present_blobs(client):
    """The hashes of every blob under the prefix (one listing; dedupe is within the member's own prefix, S5)."""
    return {key[2:] for key in client.list("b/")}


def get_blob(client, sha):
    """One chunk, its hash checked; a missing or corrupt blob is ManifestError."""
    got = client.get(blob_key(sha), limit=CHUNK)
    if got is None:
        raise ManifestError("a missing blob")
    data, _ = got
    if hashlib.sha256(data).hexdigest() != sha:
        raise ManifestError("a blob that doesn't match its hash")
    return data


def read_head(client):
    """(the committed snapshot id or None, HEAD's ETag or None)."""
    got = client.get("HEAD", limit=s3.SMALL_MAX)  # (room for an error answer; HEAD itself is held to HEAD_MAX)
    if got is None:
        return None, None
    data, etag = got
    if len(data) > HEAD_MAX:
        raise ManifestError("a malformed HEAD")
    try:
        sid = data.decode("ascii").strip()
    except UnicodeDecodeError:
        raise ManifestError("a malformed HEAD")
    if not SNAPSHOT_RE.match(sid):
        raise ManifestError("a malformed HEAD")
    return sid, etag


def read_manifest(client, snapshot_id):
    got = client.get(manifest_key(snapshot_id), limit=MANIFEST_MAX)
    if got is None:
        raise ManifestError("a missing manifest")
    return parse_manifest(got[0], snapshot_id)


def commit(client, manifest_bytes, snapshot_id, head_etag):
    """Writes the manifest (once: If-None-Match) and then moves HEAD to it, conditional on the ETag HEAD had when the
    save began (`head_etag`, None for a first save: If-None-Match).  Every blob the manifest names must already be
    up.  A conflict is S3Error("conflict"): another writer moved HEAD, and this snapshot is not live.  The bytes are
    parsed first, so nothing a restore would refuse is ever written."""
    parse_manifest(manifest_bytes, snapshot_id)
    client.put(manifest_key(snapshot_id), manifest_bytes, if_none_match=True)
    body = snapshot_id.encode("ascii")
    if head_etag is None:
        return client.put("HEAD", body, if_none_match=True)
    return client.put("HEAD", body, if_match=head_etag)
