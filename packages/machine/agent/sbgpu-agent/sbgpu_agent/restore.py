"""The restore of the member's saved home at a start (storage part 4; the slim E/D/F design v2, both SEC design
CLEARs, sec2's V1).  A failed restore fails the start: the machine never comes up on a home a save could then make
HEAD.

With the `restore` credential only (get and head):
  1. HEAD, read once: its snapshot id and ETag.  No HEAD is a first incarnation: the home stays as it is, and the
     record is {snapshotId: None, etag: None}, so the first save is If-None-Match.
  2. The manifest, parsed completely (parse_manifest: relative normalized paths only, nothing under a file or a
     link, MODE_MASK, the caps) before anything is fetched or written; then the home's filesystem must have room
     for it plus a reserve.
  3. A fresh staging directory beside the home (same filesystem).  Directories first, made 0700; each file created
     exclusively (O_CREAT|O_EXCL|O_NOFOLLOW) and written chunk by chunk, every chunk checked against its hash and
     the file's bytes against its size before the file is finished; its mode, owner and mtime set by fd.  Then the
     links, owned with lchown, and last the directories' owners and modes, deepest first: nothing is ever chowned or
     chmod'd through a link (V1), and no file is written after a link exists.
  4. The commit point: staging and home swapped atomically (renameat2 RENAME_EXCHANGE); a kernel that refuses is a
     failure, never a non-atomic fallback.  The record {snapshotId, etag} is returned right after the swap; the old
     tree is then removed, and a failure there is reported but leaves the record standing.
Before the swap any failure leaves the home exactly as it was and returns no record (saves stay off); the staging
directory is removed, or by cleanup_leftovers() at the next start.

The pod is its user's (William, Dec 2): this runs as root and defends nothing on the pod; the rules are the data's."""

import ctypes
import errno
import os
import shutil
import stat
import time

from sbgpu_agent import s3, snapshot

REFRESH_MARGIN_S = 60  # (@sbgpu/api STORAGE_REFRESH_MARGIN_MS)
RESERVE_BYTES = 1024 ** 3  # (free space kept beyond the snapshot itself)
STAGING = ".sbgpu-restore-"
RENAME_EXCHANGE = 2
AT_FDCWD = -100
WORDS = ("unreadable", "space", "exchange", "credentials", "storage", "incomplete")


class RestoreError(Exception):
    def __init__(self, word):
        Exception.__init__(self, word)
        self.word = word


def renameat2_exchange(a, b):
    """Swaps the two paths atomically, or raises OSError (ENOSYS or EINVAL where the kernel or filesystem can't)."""
    libc = ctypes.CDLL(None, use_errno=True)
    fn = getattr(libc, "renameat2", None)
    if fn is None:
        raise OSError(errno.ENOSYS, "renameat2")
    if fn(AT_FDCWD, os.fsencode(a), AT_FDCWD, os.fsencode(b), RENAME_EXCHANGE) != 0:
        e = ctypes.get_errno()
        raise OSError(e, os.strerror(e))


def cleanup_leftovers(home):
    """Removes staging directories a failed or interrupted restore left beside the home."""
    parent = os.path.dirname(os.path.abspath(home))
    for name in os.listdir(parent):
        if name.startswith(STAGING + os.path.basename(home) + "-"):
            shutil.rmtree(os.path.join(parent, name), ignore_errors=True)


class _Reader:
    def __init__(self, control, incarnation, client_for, now, local):
        self.control, self.incarnation, self.client_for, self.now, self.local = control, incarnation, client_for, now, local
        self.refresh()

    def refresh(self):
        answer = self.control.storage_credentials(self.incarnation, "restore")
        self.creds = s3.credentials(answer, "restore", now=self.now(), local=self.local)
        self.client = self.client_for(self.creds, now=self.now)

    def ready(self):
        if self.creds.expires_at - self.now() < REFRESH_MARGIN_S:
            self.refresh()
        return self.client


def _write_file(path, f, reader, uid, gid):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        written = 0
        for i, sha in enumerate(f["chunks"]):
            data = snapshot.get_blob(reader.ready(), sha)  # (its hash checked before a byte of it is written)
            last = i == len(f["chunks"]) - 1
            if (not last and len(data) != snapshot.CHUNK) or written + len(data) > f["size"]:
                raise snapshot.ManifestError("a chunk of the wrong length")
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view):]
            written += len(data)
        if written != f["size"]:
            raise snapshot.ManifestError("a file shorter than its size")
        os.fchmod(fd, f["mode"])
        os.fchown(fd, uid, gid)
        os.utime(fd, (f["mtime"], f["mtime"]))
    finally:
        os.close(fd)


def restore(control, incarnation, home, uid, gid, client_for=s3.S3, now=time.time, local=False,
            statvfs=os.statvfs, exchange=renameat2_exchange, token=None):
    """The record {snapshotId, etag} once the restored home is published (both None when nothing was saved), or
    RestoreError with a fixed word.  `home` must exist (the image makes it)."""
    try:
        reader = _Reader(control, incarnation, client_for, now, local)
    except Exception:
        raise RestoreError("credentials")
    try:
        sid, etag = snapshot.read_head(reader.ready())
        if sid is None:
            return {"snapshotId": None, "etag": None}
        m = snapshot.read_manifest(reader.ready(), sid)
    except snapshot.ManifestError:
        raise RestoreError("unreadable")
    except s3.S3Error:
        raise RestoreError("storage")
    parent = os.path.dirname(os.path.abspath(home))
    st = statvfs(parent)
    if st.f_bavail * st.f_frsize < m["totals"]["bytes"] + RESERVE_BYTES:
        raise RestoreError("space")
    staging = os.path.join(parent, "%s%s-%s" % (STAGING, os.path.basename(home), token or os.urandom(8).hex()))
    os.mkdir(staging, 0o700)
    published = False
    try:
        for d in sorted(m["dirs"], key=lambda d: d["path"].count("/")):
            os.mkdir(os.path.join(staging, d["path"]), 0o700)
        for f in m["files"]:
            _write_file(os.path.join(staging, f["path"]), f, reader, uid, gid)
        for link in m["links"]:  # (after every file: nothing is written through or after a link)
            p = os.path.join(staging, link["path"])
            os.symlink(link["target"], p)
            os.chown(p, uid, gid, follow_symlinks=False)  # (lchown: never the link's target, V1)
        for d in sorted(m["dirs"], key=lambda d: -d["path"].count("/")):  # (deepest first, once their contents exist)
            p = os.path.join(staging, d["path"])  # (a real directory: parse_manifest refuses anything under a link)
            os.chown(p, uid, gid, follow_symlinks=False)
            os.chmod(p, d["mode"])
        hs = os.lstat(home)
        os.chown(staging, hs.st_uid, hs.st_gid)
        os.chmod(staging, stat.S_IMODE(hs.st_mode))
        try:
            exchange(staging, home)  # (the commit point)
        except OSError:
            raise RestoreError("exchange")
        published = True
        record = {"snapshotId": sid, "etag": etag}
    except RestoreError:
        raise
    except snapshot.ManifestError:
        raise RestoreError("unreadable")
    except s3.S3Error:
        raise RestoreError("storage")
    except OSError:
        raise RestoreError("incomplete")
    finally:
        if not published:
            shutil.rmtree(staging, ignore_errors=True)
    try:
        shutil.rmtree(staging, ignore_errors=True)  # (now the old home)
    except OSError:
        pass  # (cleanup debt for cleanup_leftovers(); the published home and its record stand)
    return record
