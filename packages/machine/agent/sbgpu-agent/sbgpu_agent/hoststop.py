"""The agent host's stop and final save (the host-stop protocol, fleet2's, as ruled Dec 3): the host's engine is the
one save path in a container, into the machine's rustic repo at p/<project>/m/<member>/<machine>/.

Before the host's SIGTERM the agent writes, as the member:
- the stop file, STOP_FILE: {"v":1,"stop":{"deadline_at_ms":<epoch ms>,"uploads":16}}, the hard ceiling (the stop
  plus at most an hour); the host reads it once, deletes it, and stops its engine a little before it;
- the final save's credential, SAVE_CREDENTIAL on tmpfs: control's purpose-"final" credential (to the stop's hard
  ceiling, at most an hour); the host reads it once and deletes it.
Both are written whole (a temporary file in the same directory, then a rename), the member's, 0600.

The host then says, on stderr, one JSON object a line among others: {"v":1,"saving":{"done_bytes":N,...}} every few
seconds, then exactly one of {"v":1,"saved":{...}} (exit 0), {"v":1,"save_failed":"<word>"} (exit 4) or
{"v":1,"saved":null} (exit 0: nothing to save to).  The agent never ends a save for being slow (@sagebrush's revised
ruling on #253: control decides, under its own rules); only past the ceiling, when the credential has ended, does it
kill the host's group, and the previous snapshot stays the latest."""

import json
import os
import re
import queue
import secrets
import signal
import time

from sbgpu_agent import provision as prov

STOP_FILE = "/var/lib/sagebrush/host/sagebrush/stop.json"
CREDENTIAL_DIR = "/dev/shm/sagebrush-host"
SAVE_CREDENTIAL = CREDENTIAL_DIR + "/save.json"
RESTORE_CREDENTIAL = CREDENTIAL_DIR + "/restore.json"
UPLOADS = 16  # (uploads in flight: fleet2's default, as ruled with #278's 768 MiB buffer)
FAILED_WORDS = ("over_quota", "storage", "no_key", "error", "repo_key_unproven", "repo_open_failed", "not_restored")
ENGINE_SNAPSHOT = re.compile(r"[0-9a-f]{64}")  # (@sbgpu/api ENGINE_SNAPSHOT_ID: the engine's own snapshot id)
# (the host's save words as control's (@sbgpu/control commands.ts SAVE_FAILURES), for the command's answer and the
#  heartbeat alike; "exited" is the agent's own: the host's output ended with no result)
CONTROL_WORDS = {"over_quota": "quota", "storage": "credentials", "no_key": "unreadable", "error": "unreadable",
                 "exited": "unreadable",
                 # (@sagebrush's checkRepo ruling, K2/K3: a re-key not yet proven by a save, and a repository that
                 # wouldn't open after the host's bounded retries; both held, "unreadable" for the pilot)
                 "repo_key_unproven": "unreadable", "repo_open_failed": "unreadable",
                 # (#280: a held retry's save-only run, its last-stop.json not exactly restored:true (L1); held)
                 "not_restored": "unreadable"}


def _write_member_file(path, data, member, dir_mode=None):
    """`data` at `path`, whole (a temporary file beside it, then a rename), the member's and theirs alone (0600)."""
    d = os.path.dirname(path)
    if dir_mode is not None:
        os.makedirs(d, mode=dir_mode, exist_ok=True)
        dfd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)  # (a symlink in its place is refused: sec2 N1)
        try:
            os.fchown(dfd, member.uid, member.gid)
            os.fchmod(dfd, dir_mode)
        finally:
            os.close(dfd)
    tmp = "%s.%s.tmp" % (path, secrets.token_hex(4))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        try:
            view = memoryview(data)
            while view:  # (all of it: a short write goes on from where it stopped)
                view = view[os.write(fd, view):]
            os.fchmod(fd, 0o600)
            os.fchown(fd, member.uid, member.gid)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, path)
    except BaseException:
        _unlink(tmp)  # (a failed write or rename leaves no temporary copy behind)
        raise


def write_stop_file(member, deadline_at_ms, path=STOP_FILE, uploads=UPLOADS):
    if type(deadline_at_ms) is not int or deadline_at_ms <= 0:
        raise ValueError("deadline_at_ms")
    body = {"v": 1, "stop": {"deadline_at_ms": deadline_at_ms, "uploads": uploads}}
    _write_member_file(path, json.dumps(body, separators=(",", ":")).encode(), member)


CREDENTIAL_KEYS = {"accessKeyId": "access_key_id", "secretAccessKey": "secret_access_key",
                   "sessionToken": "session_token", "endpoint": "endpoint", "bucket": "bucket", "prefix": "prefix",
                   "expiresAt": "expires_at"}


NO_SNAPSHOT = object()  # (a save's credential file: no "snapshot" key)


def credential_file(cred, snapshot=NO_SNAPSHOT):
    """Control's credential (@sbgpu/api AgentStorageCredentialsResponse) as the host's file: exactly its keys,
    snake_case, every one a non-empty string.  A restore's also names the snapshot to restore ("snapshot": the
    engine's 64-hex id, or null for a home never saved: fleet2's protocol (2))."""
    out = {"v": 1}
    if snapshot is not NO_SNAPSHOT:
        if not (snapshot is None or (isinstance(snapshot, str) and ENGINE_SNAPSHOT.fullmatch(snapshot))):
            raise ValueError("snapshot")
        out["snapshot"] = snapshot
    for k, name in CREDENTIAL_KEYS.items():
        v = cred.get(k) if isinstance(cred, dict) else None
        if not isinstance(v, str) or not v:
            raise ValueError("credential")
        out[name] = v
    return json.dumps(out, separators=(",", ":")).encode()


def write_credential(member, cred, path=SAVE_CREDENTIAL, snapshot=NO_SNAPSHOT):
    """The credential for the host (tmpfs, its directory 0700, the file 0600, both the member's).  Never logged."""
    _write_member_file(path, credential_file(cred, snapshot), member, dir_mode=0o700)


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
    """The final save's clock, on the agent's own time (@sagebrush's revised ruling on #253: control decides).  The
    save goes on until its ceiling, the stop file's deadline (the stop's hour, or the final credential's end, the
    earlier), and is never ended for being slow: control's deadline and its rules (a first save held, a later one
    ended at its deadline) decide that.  stalled() is control's own test, for the logs and the UI only: less than
    FINAL_SAVE_PROGRESS_BYTES uploaded in the last FINAL_SAVE_PROGRESS_WINDOW_SECONDS.  Only done_bytes that go
    forward count: a figure that stands still, goes back or isn't a count moves nothing."""

    def __init__(self, started, ceiling):
        self.started, self.ceiling = started, ceiling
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

    def stalled(self, now):
        return now - self.started >= prov.FINAL_SAVE_PROGRESS_WINDOW_SECONDS and \
            self.moved(now) < prov.FINAL_SAVE_PROGRESS_BYTES

    def may_continue(self, now):
        return now < self.ceiling


LINE_WAIT_S = 1.0  # (how long the stop waits for a save line before looking at its clock again)
EXITED_DRAIN_S = 10.0  # (once the host's leader has exited: this long with no line before its output counts as ended;
#  each line read restarts it, so a slow reader still delivers what the host said)


def _unlink(path):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def stop_and_save(proc, member, credential, deadline_at_ms, now_ms=None, clock=time.monotonic,
                  grace=prov.STOP_GRACE_S, on_progress=None, stop_path=STOP_FILE, credential_path=SAVE_CREDENTIAL):
    """The host's stop with its final save.  `credential` is control's purpose-"final" answer (already checked), or
    None for no save (the host then has nothing to save with and says so).  `deadline_at_ms` is the hard ceiling (the
    host stops its engine a little before it); `on_progress(done_bytes, stalled)` hears each saving line.

    The stop file and the credential first, then SIGTERM to the host's leader (the host ends its own tree).  The
    save's lines are read (proc.save_lines, run's) until its result, however slow, up to the ceiling plus `grace`
    (the host has stopped by then: its credential has ended); past that the host's whole group is killed while its
    leader is unreaped (the group id still the host's), and the save is "cut": the previous snapshot stays the
    latest, and control decides what follows.  Returns {"state": "saved"|"nothing"|"failed"|"cut", ...}; the credential
    file never outlives the stop."""
    now_ms = now_ms or (lambda: int(time.time() * 1000))
    try:
        if credential is not None:
            write_credential(member, credential, path=credential_path)
        else:
            _unlink(credential_path)  # (no save: a handoff left from before must not be there at the SIGTERM)
        write_stop_file(member, deadline_at_ms, path=stop_path)
        started = clock()
        sc = SaveClock(started, started + max(0, deadline_at_ms - now_ms()) / 1000 + grace)
        if proc.returncode is None:
            try:
                os.kill(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        result = read_save(proc, sc, clock, on_progress)
        if result is None:
            result = {"state": "cut", "done_bytes": sc.done}
        else:
            prov._exited(proc.pid, max(0.0, min(grace, sc.ceiling - clock())))  # (its own end, within the ceiling)
        if proc.returncode is None:
            prov._killpg(proc.pid, signal.SIGKILL)
        return result
    finally:
        _unlink(credential_path)  # (read once by the host; never left behind, whatever happened)


def read_save(proc, sc, clock=time.monotonic, on_progress=None):
    """The host's save lines (proc.save_lines, None at their end) until its result, up to the clock's ceiling: the
    stop's, and a held retry's (#280) alike.  Returns {"state": "saved"|"nothing"|"failed", ...}, or None at the
    ceiling with no result."""
    result = None
    gone_at = None  # (when the host's leader was first seen exited)
    while result is None and sc.may_continue(clock()):
        try:  # (never waiting past the ceiling, and a line read at or after it is too late)
            line = proc.save_lines.get(timeout=min(LINE_WAIT_S, EXITED_DRAIN_S,
                                                   max(0.0, sc.ceiling - clock())))
        except queue.Empty:
            # (an exited host says nothing more: once its lines have had their drain, a pipe some descendant
            # still holds open is no reason to wait out the ceiling; its output ended with no result)
            if gone_at is None and _leader_exited(proc):
                gone_at = clock()
            if gone_at is not None and clock() - gone_at >= EXITED_DRAIN_S:
                result = {"state": "failed", "word": "exited"}
            continue
        if not sc.may_continue(clock()):
            break
        if gone_at is not None:
            gone_at = clock()  # (a line still coming: the drain restarts)
        if line is None:
            result = {"state": "failed", "word": "exited"}  # (its output ended with no result)
            break
        kind, value = save_line(line)
        if kind == "saving":
            now = clock()
            before = sc.done
            sc.progress(now, value)
            if on_progress is not None and sc.done > before:  # (only progress: a figure back or the same is none)
                on_progress(sc.done, sc.stalled(now))
        elif kind == "saved":
            result = {"state": "saved", "record": value}
        elif kind == "nothing":
            result = {"state": "nothing"}
        elif kind == "failed":
            result = {"state": "failed", "word": value}
    return result


def _leader_exited(proc):
    """Whether the host's leader has ended, without reaping it (its group id stays the host's for the kill)."""
    if proc.returncode is not None:
        return True
    try:
        return os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
    except ChildProcessError:
        return True


# (how the host's restore reaches the heartbeat's save field, @sbgpu/api G13r: one table, so a change of the
#  contract is one line here)
RESTORE_FAILED = ("failed", "restoring")  # (save.state and save.error for a failed restore)


def restore_save(line):
    """A restore line of the host's as the heartbeat's save (state, progress, error), or None for any other line:
    waiting for the student's key is "awaiting_key"; progress is "restoring" with {bytesDone, bytesTotal}, the total
    null while unknown; restored (or a new, empty home) is "idle"; a failed restore is
    RESTORE_FAILED."""
    try:
        o = json.loads(line)
    except ValueError:
        return None
    if not isinstance(o, dict) or type(o.get("v")) is not int or o["v"] != 1:
        return None
    if "restoring" in o:
        r = o["restoring"]
        if r == "waiting_for_key":
            return ("awaiting_key", None, None)
        if isinstance(r, dict):
            done, total = r.get("done_bytes"), r.get("total_bytes")
            if type(done) is int and done >= 0 and type(total) is int and total >= done:
                return ("restoring", {"bytesDone": done, "bytesTotal": total}, None)
            if type(done) is int and done >= 0 and total is None:
                return ("restoring", {"bytesDone": done, "bytesTotal": None}, None)  # (gpu1's 0044: total may be null)
        return None
    if "restored" in o:
        return ("idle", None, None)
    if "restore_failed" in o:
        return (RESTORE_FAILED[0], None, RESTORE_FAILED[1])
    return None
