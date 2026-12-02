"""The final save of the member's home at a stop (storage part 3; the slim E/D/F design v2, both SEC design CLEARs).

Only once a restore has published this incarnation (its record, {snapshotId, etag}, both None when there was no
saved snapshot): without one, nothing is saved, so a home that never got its restore can't become HEAD.  Then, with
the `final` credential only (never `save`, which control refuses while saving):
  1. the home is walked without following links: directories, regular files and links (recorded as links); FIFOs,
     sockets and devices are skipped, and so is anything on another filesystem or with a name a manifest can't hold;
  2. the caps (FILES_MAX, FILE_MAX, TOTAL_MAX, PATH_MAX) hold while walking, so the save never writes a manifest a
     restore would refuse; past one it stops with "too-large" and HEAD is untouched;
  3. each file is read up to the size it had when walked, in CHUNK pieces; a chunk already stored at its exact size
     isn't sent again (SEC N3), else it is PUT;
  4. the manifest (If-None-Match), then HEAD (If-Match on the restored ETag, If-None-Match when there was none).
Any failure before HEAD leaves the old HEAD live ("incomplete"); another writer's HEAD is "conflict".  The result
carries counts and fixed words only, never a path or a file name.

The pod is its user's (William, Dec 2): this runs as root and defends nothing on the pod; the rules are the data's."""

import hashlib
import os
import stat
import time

from sbgpu_agent import s3, snapshot

REFRESH_MARGIN_S = 60  # (@sbgpu/api STORAGE_REFRESH_MARGIN_MS: ask again once less than this is left, before a PUT)
WORDS = ("saved", "off", "incomplete", "conflict", "too-large", "credentials")


class TooLarge(Exception):
    pass


class Result:
    def __init__(self, word, snapshot_id=None, files=0, size=0, skipped=0):
        self.word, self.snapshot_id, self.files, self.bytes, self.skipped = word, snapshot_id, files, size, skipped

    def __repr__(self):
        return "Result(%s, files=%d, bytes=%d, skipped=%d)" % (self.word, self.files, self.bytes, self.skipped)


def walk(home, lstat=os.lstat, scandir=os.scandir, readlink=os.readlink):
    """(dirs, files, links, skipped) of `home`, links never followed and nothing on another filesystem; files as
    (relative path, absolute path, mode, size, mtime).  The caps hold as it goes (TooLarge)."""
    root_dev = lstat(home).st_dev
    dirs, files, links, skipped, total = [], [], [], 0, 0
    stack = [""]
    while stack:
        rel_dir = stack.pop()
        with scandir(os.path.join(home, rel_dir) if rel_dir else home) as it:
            entries = sorted(it, key=lambda e: e.name)
        for e in entries:
            rel = e.name if not rel_dir else rel_dir + "/" + e.name
            try:
                snapshot.check_path(rel)
            except snapshot.ManifestError:
                if len(os.fsencode(rel)) > snapshot.PATH_MAX:
                    raise TooLarge()
                skipped += 1  # (a name no manifest can hold: not UTF-8, or with a backslash)
                continue
            try:
                st = lstat(e.path)
            except FileNotFoundError:
                continue  # (gone since it was listed)
            if st.st_dev != root_dev:
                skipped += 1  # (another filesystem mounted under the home)
                continue
            if len(dirs) + len(files) + len(links) >= snapshot.FILES_MAX:
                raise TooLarge()
            mode = stat.S_IMODE(st.st_mode) & snapshot.MODE_MASK
            if stat.S_ISDIR(st.st_mode):
                dirs.append({"path": rel, "mode": mode})
                stack.append(rel)
            elif stat.S_ISREG(st.st_mode):
                if st.st_size > snapshot.FILE_MAX or total + st.st_size > snapshot.TOTAL_MAX:
                    raise TooLarge()
                total += st.st_size
                files.append((rel, e.path, mode, st.st_size, min(max(int(st.st_mtime), 0), 2 ** 40)))
            elif stat.S_ISLNK(st.st_mode):
                target = readlink(e.path)
                if not target or "\x00" in target or len(os.fsencode(target)) > snapshot.PATH_MAX:
                    skipped += 1
                    continue
                try:
                    target.encode("utf-8")
                except UnicodeEncodeError:
                    skipped += 1
                    continue
                links.append({"path": rel, "target": target})
            else:
                skipped += 1  # (a FIFO, a socket or a device: never opened)
    return dirs, files, links, skipped


class _Storage:
    """The final credential and an S3 client on it, asked for again before a PUT once it has little time left."""

    def __init__(self, control, incarnation, client_for, now, local):
        self.control, self.incarnation, self.client_for, self.now, self.local = control, incarnation, client_for, now, local
        self.client = None
        self.refresh()

    def refresh(self):
        answer = self.control.storage_credentials(self.incarnation, "final")
        self.creds = s3.credentials(answer, "final", now=self.now(), local=self.local)
        self.client = self.client_for(self.creds, now=self.now)

    def ready(self):
        if self.creds.expires_at - self.now() < REFRESH_MARGIN_S:
            self.refresh()
        return self.client


def _chunks(path, size, chunk=snapshot.CHUNK):
    """The file's bytes up to `size` (what the walk saw), in chunks; a file that shrank gives what is there."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError("no longer a regular file")
        left = size
        while left > 0:
            data = b""
            while len(data) < min(chunk, left):
                part = os.read(fd, min(chunk, left) - len(data))
                if not part:
                    break
                data += part
            if not data:
                return
            left -= len(data)
            yield data
            if len(data) < chunk and left > 0:
                return  # (end of file before the walked size)
    finally:
        os.close(fd)


def _put_chunk(client, data):
    """Its hash; sent unless already stored at exactly its size (SEC N3: a wrong-size blob is replaced)."""
    sha = hashlib.sha256(data).hexdigest()
    have = client.head(snapshot.blob_key(sha))
    if have is None or have[0] != len(data):
        client.put(snapshot.blob_key(sha), bytes(data))
    return sha


def final_save(control, incarnation, home, record, client_for=s3.S3, now=time.time, new_id=snapshot.new_snapshot_id,
               created_at=None, local=False):
    """The one final save (see the module's doc).  Returns a Result; never raises for a storage failure.  `local`
    admits an http endpoint on this computer (local mode and tests)."""
    if record is None:
        return Result("off")
    try:
        dirs, walked, links, skipped = walk(home)
    except TooLarge:
        return Result("too-large")
    except OSError:
        return Result("incomplete")
    try:
        storage = _Storage(control, incarnation, client_for, now, local)
    except Exception:
        return Result("credentials")
    files, total = [], 0
    try:
        for rel, path, mode, size, mtime in walked:
            chunks, got = [], 0
            try:
                for data in _chunks(path, size):
                    chunks.append(_put_chunk(storage.ready(), data))
                    got += len(data)
            except (FileNotFoundError, NotADirectoryError):
                skipped += 1  # (gone since the walk)
                continue
            files.append({"path": rel, "mode": mode, "size": got, "mtime": mtime, "chunks": chunks})
            total += got
        sid = new_id()
        stamp = created_at or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now()))
        manifest = snapshot.build_manifest(sid, record.get("snapshotId"), stamp, dirs, files, links)
        snapshot.commit(storage.ready(), manifest, sid, record.get("etag"))
    except s3.S3Error as e:
        return Result("conflict" if e.word == "conflict" else "incomplete", files=len(files), size=total,
                      skipped=skipped)
    except (OSError, snapshot.ManifestError, ValueError):
        return Result("incomplete", files=len(files), size=total, skipped=skipped)
    except Exception:
        return Result("incomplete", files=len(files), size=total, skipped=skipped)
    return Result("saved", sid, len(files), total, skipped)
