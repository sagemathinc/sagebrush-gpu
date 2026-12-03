"""The agent host's stop and final save (the host-stop protocol, fleet2's, as ruled Dec 3): the host's engine is the
one save path in a container, into the machine's rustic repo at p/<project>/m/<member>/<machine>/.

Before the host's SIGTERM the agent writes, as the member:
- the stop file, STOP_FILE: {"v":1,"stop":{"deadline_at_ms":<epoch ms>,"uploads":16}}, the hard ceiling (the stop
  plus at most an hour); the host reads it once, deletes it, and stops its engine a little before it;
- the final save's credential, SAVE_CREDENTIAL on tmpfs: control's purpose-"final" credential, which lives as long
  as the reserve; the host reads it once and deletes it.
Both are written whole (a temporary file in the same directory, then a rename), the member's, 0600.

The host then says, on stderr, one JSON object a line among others: {"v":1,"saving":{"done_bytes":N,...}} every few
seconds, then exactly one of {"v":1,"saved":{...}} (exit 0), {"v":1,"save_failed":"<word>"} (exit 4) or
{"v":1,"saved":null} (exit 0: nothing to save to).  The agent gives the save its reserve (provision's
final_save_reserve_seconds) and more while it moves (final_save_may_continue), never past the ceiling; then it
kills the host's group, and the previous snapshot stays the latest."""

import json
import os
import secrets

from sbgpu_agent import provision as prov

STOP_FILE = "/var/lib/sagebrush/host/sagebrush/stop.json"
CREDENTIAL_DIR = "/dev/shm/sagebrush-host"
SAVE_CREDENTIAL = CREDENTIAL_DIR + "/save.json"
RESTORE_CREDENTIAL = CREDENTIAL_DIR + "/restore.json"
UPLOADS = 16  # (uploads in flight: fleet2's default, as ruled with #278's 768 MiB buffer)
FAILED_WORDS = ("over_quota", "storage", "no_key", "error")


def _write_member_file(path, data, member, dir_mode=None):
    """`data` at `path`, whole (a temporary file beside it, then a rename), the member's and theirs alone (0600)."""
    d = os.path.dirname(path)
    if dir_mode is not None:
        os.makedirs(d, mode=dir_mode, exist_ok=True)
        os.chown(d, member.uid, member.gid)
        os.chmod(d, dir_mode)
    tmp = "%s.%s.tmp" % (path, secrets.token_hex(4))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, data)
        os.fchmod(fd, 0o600)
        os.fchown(fd, member.uid, member.gid)
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        os.unlink(tmp)
        raise
    os.close(fd)
    os.replace(tmp, path)


def write_stop_file(member, deadline_at_ms, path=STOP_FILE, uploads=UPLOADS):
    if type(deadline_at_ms) is not int or deadline_at_ms <= 0:
        raise ValueError("deadline_at_ms")
    body = {"v": 1, "stop": {"deadline_at_ms": deadline_at_ms, "uploads": uploads}}
    _write_member_file(path, json.dumps(body, separators=(",", ":")).encode(), member)


CREDENTIAL_KEYS = {"accessKeyId": "access_key_id", "secretAccessKey": "secret_access_key",
                   "sessionToken": "session_token", "endpoint": "endpoint", "bucket": "bucket", "prefix": "prefix",
                   "expiresAt": "expires_at"}


def credential_file(cred):
    """Control's credential (@sbgpu/api AgentStorageCredentialsResponse) as the host's file: exactly its keys,
    snake_case, every one a non-empty string."""
    out = {"v": 1}
    for k, name in CREDENTIAL_KEYS.items():
        v = cred.get(k) if isinstance(cred, dict) else None
        if not isinstance(v, str) or not v:
            raise ValueError("credential")
        out[name] = v
    return json.dumps(out, separators=(",", ":")).encode()


def write_credential(member, cred, path=SAVE_CREDENTIAL):
    """The credential for the host (tmpfs, its directory 0700, the file 0600, both the member's).  Never logged."""
    _write_member_file(path, credential_file(cred), member, dir_mode=0o700)


def save_line(line):
    """One of the host's save lines: ("saving", done_bytes), ("saved", record), ("nothing", None) for saved:null,
    ("failed", word); None for any other line."""
    try:
        o = json.loads(line)
    except ValueError:
        return None
    if not isinstance(o, dict) or type(o.get("v")) is not int or o["v"] != 1:
        return None
    if "saving" in o:
        s = o["saving"]
        d = s.get("done_bytes") if isinstance(s, dict) else None
        return ("saving", d) if type(d) is int and d >= 0 else None
    if "saved" in o:
        s = o["saved"]
        if s is None:
            return ("nothing", None)
        if isinstance(s, dict) and isinstance(s.get("snapshot"), str) and s["snapshot"]:
            return ("saved", s)
        return None
    if "save_failed" in o:
        w = o["save_failed"]
        return ("failed", w if w in FAILED_WORDS else "error")
    return None


class SaveClock:
    """The final save's time: its reserve, more while it moves (at least FINAL_SAVE_PROGRESS_BYTES in the last
    FINAL_SAVE_PROGRESS_WINDOW_SECONDS, on the agent's own clock), never past FINAL_SAVE_MAX_SECONDS nor the stop's
    ceiling.  Only done_bytes that go forward count: a figure that stands still, goes back or isn't a count moves
    nothing."""

    def __init__(self, reserve, started, ceiling=None):
        self.reserve, self.started, self.ceiling = reserve, started, ceiling
        self.done = 0
        self.samples = [(started, 0)]  # ((time, done_bytes) as done grew)

    def progress(self, now, done):
        if type(done) is not int or done <= self.done:
            return
        self.done = done
        self.samples.append((now, done))

    def moved(self, now):
        """Bytes uploaded in the last window: done now less done as it stood a window ago."""
        then = now - prov.FINAL_SAVE_PROGRESS_WINDOW_SECONDS
        before = 0
        for t, d in self.samples:
            if t <= then:
                before = d
        return self.done - before

    def may_continue(self, now):
        if self.ceiling is not None and now >= self.ceiling:
            return False
        return prov.final_save_may_continue(now - self.started, self.reserve, self.moved(now))
