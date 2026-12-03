"""One member's `sagebrush remote --provisioned` on this machine (classroom GPU, item 2; remote-compute's PROVISIONED
note r2, and the enrollment design r11).  The agent (root: PID 1 in a container, or root in a VM):

  1. makes the member's ordinary user (never root), with /run/user/<uid> (0700, theirs);
  2. gets the one provisioned token from control (fetch_token: POST /v1/agent/provision), as bytes;
  3. starts `sagebrush remote --provisioned --token-fd N` as that user, in a clean minimal environment, the token
     written into a pipe whose read end only the daemon inherits.  The token is never in argv, the environment, a
     file or a log, and the agent zeroes its own copy as soon as the pipe has it;
  4. reads the daemon's one `{"event":"enrolled","remote_id",...}` line and reports the remote id to control
     (report_remote: idempotent on control's side, so a lost ack is retried against the same daemon);
  5. supervises it.  A refused, unknown or spent token (exit 10, 11 or 13) is reported with its outcome on the next
     token request, which mints a fresh handoff, at most MAX_TOKENS in all; the last failure is reported too (control
     answers invalidState) and the machine is replaced (ReplaceMachine).  Revoked or replaced (3, 4) is the end.

The handoff's one invariant beyond the pipe (SEC, #155 S1): a process of the member's uid could open
/proc/<daemon>/fd/<N> and read the token, since the daemon is an ordinary process of that uid.  So from the
daemon's start until its token is spent (enrolled: a provisioned token is single use), no other process of that uid
may exist.  Only root makes one, and the agent opens no member session (terminals, Jupyter) before provisioning is
done; provision() also checks it, before the handoff (any process of the uid refuses it) and after enrollment (any
outside the daemon's own session stops the daemon and fails the handoff, "member-process").

Before a planned stop, drain() runs `sagebrush remote drain` as the member within the time the final-save reserve
gives, then stops the daemon (SIGTERM, then SIGKILL).  status() reads `sagebrush remote status --json` for the
heartbeat's dirtyBytes and the save report.  Every read of the daemon's output is bounded in size and time."""

import json
import math
import os
import re
import select
import signal
import subprocess

from sbgpu_agent import owned
import time

SAGEBRUSH = "/usr/local/bin/sagebrush"
MEMBER_NAME = "student"
TOKEN_MAX = 4096  # (bytes: the daemon reads the pipe to EOF and refuses more)
LINE_MAX = 4096  # (bytes in one line of the daemon's stdout that the agent reads)
ENROLL_LINES_MAX = 64  # (lines read before the enrolled line; more is a failure)
ENROLL_TIMEOUT_S = 120
STATUS_MAX = 64 * 1024
STATUS_TIMEOUT_S = 10
STOP_GRACE_S = 10
MAX_TOKENS = 3  # (handoffs in all, the first included; then the machine is replaced)
REMOTE_ID_RE = re.compile(r"r[A-Za-z0-9_-]{1,127}")
# The final-save reserve, as @sbgpu/api's reserve.ts has it (agent.test.ts pins the three to it).
FINAL_SAVE_BYTES_PER_SECOND = 10_000_000
FINAL_SAVE_FIXED_SECONDS = 60
FINAL_SAVE_MAX_SECONDS = 3600
FINAL_SAVE_PROGRESS_BYTES = 1_000_000
FINAL_SAVE_PROGRESS_WINDOW_SECONDS = 60

# What the daemon's exit code means for the agent (PROVISIONED r2, "Exit codes").
OUTCOMES = {
    0: "stopped",
    2: "usage",
    3: "revoked",
    4: "replaced",
    10: "refused",  # (expired, revoked, terminating)
    11: "unknown",  # (after the landing query said no, or couldn't answer)
    12: "runtime",
    13: "token-used",  # (another machine redeemed it)
}
# The failures a fresh token may fix: exactly the contract's AGENT_PROVISION_FAILURES, each reported by that word.
FRESH_TOKEN = ("refused", "unknown", "token-used")
REPORT_TRIES = 3  # (the enrolled ack, against the same daemon)


class ProvisionError(Exception):
    """The daemon couldn't be started or enrolled, for a reason that a fresh token won't fix."""

    def __init__(self, outcome):
        Exception.__init__(self, outcome)
        self.outcome = outcome


class ReplaceMachine(Exception):
    """MAX_TOKENS handoffs failed: control should replace the machine."""


def retryable(e):
    """Whether a failed enrolled ack may be retried (SEC #155 S6): only a transport failure (a ControlError with no
    status) or the control plane's own 5xx or 429.  Any other answer (400 badRequest, 401/403, 409 invalidState) is
    final, and so is an error that isn't a control-plane call's."""
    status = getattr(e, "status", False)
    return status is None or (type(status) is int and (status >= 500 or status == 429))


class MemberGate:
    """The life cycle's lock between provisioning and the member's sessions (SEC #155 S5).  Provisioning holds it
    (handoff()) while no session may exist; anything that starts a process of the member's uid (a terminal, Jupyter,
    status, drain) calls admit() first, which refuses until provisioning has succeeded.  The two phases never
    overlap: once provisioned, handoff() refuses, so no handoff can run beside a member process the agent made."""

    def __init__(self):
        import threading
        self._lock = threading.Lock()
        self._in_handoff = False
        self._provisioned = False
        self._closing = False
        self._final_claimed = False

    def handoff(self):
        gate = self

        class _Held:
            def __enter__(self):
                with gate._lock:
                    if gate._in_handoff or gate._provisioned or gate._closing:
                        raise ProvisionError("member-gate")
                    gate._in_handoff = True

            def __exit__(self, kind, value, tb):
                with gate._lock:
                    gate._in_handoff = False
                    if kind is None:
                        gate._provisioned = True
                return False
        return _Held()

    def admit(self):
        with self._lock:
            if self._in_handoff or not self._provisioned or self._closing:
                raise ProvisionError("member-gate")

    def begin_stop(self):
        """The machine is stopping: from now on admit() and handoff() refuse, so no new process of the member's
        starts and the final save sees a home nobody new starts writing."""
        with self._lock:
            self._closing = True

    def unless_closing(self):
        """A block that begin_stop() waits for: entered with True while the gate isn't closing (the lock held to the
        block's end, so a stop that begins meanwhile comes after it), or False once it is.  Keep the block short:
        begin_stop() runs on the agent's event loop."""
        import contextlib

        @contextlib.contextmanager
        def held():
            with self._lock:
                yield not self._closing
        return held()

    @property
    def closing(self):
        with self._lock:
            return self._closing

    def claim_final_save(self):
        """True exactly once, and only once begin_stop() has run: the one final save.  A second stop, or a stop racing
        another, gets False and saves nothing."""
        with self._lock:
            if not self._closing or self._final_claimed:
                return False
            self._final_claimed = True
            return True


class Member:
    def __init__(self, name, uid, gid, home):
        self.name, self.uid, self.gid, self.home = name, uid, gid, home

    @property
    def runtime_dir(self):
        return "/run/user/%d" % self.uid


def ensure_member(run=owned.run, getpwnam=None, makedirs=os.makedirs, chown=os.chown, chmod=os.chmod,
                  name=MEMBER_NAME):
    """The member's ordinary user (made if absent), and their runtime directory.  A user that is root, or whose uid
    or gid is 0, is refused: the daemon never runs as root."""
    import pwd
    getpwnam = getpwnam or pwd.getpwnam
    try:
        pw = getpwnam(name)
    except KeyError:
        r = run(["useradd", "--create-home", "--shell", "/bin/bash", "--user-group", name],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        if r.returncode != 0:
            raise ProvisionError("user")
        pw = getpwnam(name)
    if pw.pw_uid == 0 or pw.pw_gid == 0:
        raise ProvisionError("user")
    member = Member(name, pw.pw_uid, pw.pw_gid, pw.pw_dir)
    makedirs(member.runtime_dir, 0o700, exist_ok=True)
    chown(member.runtime_dir, member.uid, member.gid)
    chmod(member.runtime_dir, 0o700)
    return member


def member_env(member):
    """The daemon's environment, built from nothing: no SAGEBRUSH_* name, nothing of the agent's."""
    return {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": member.home, "USER": member.name, "LOGNAME": member.name,
            "LANG": "C.UTF-8", "XDG_RUNTIME_DIR": member.runtime_dir}


def as_member(member, switch=True):
    """Popen arguments that run a child as the member: their uid and gid and no supplementary groups.  (`switch` is
    False only in tests, which can't change user.)"""
    kw = {"env": member_env(member), "cwd": member.home, "stdin": subprocess.DEVNULL, "start_new_session": True}
    if switch:
        kw.update(user=member.uid, group=member.gid, extra_groups=[])
    return kw


def start_daemon(member, token, popen=owned.Popen, switch=True, sagebrush=SAGEBRUSH):
    """`sagebrush remote --provisioned --token-fd N` as the member, the token (a bytearray, zeroed here once written)
    in a pipe whose read end only the child inherits.  Returns the process, its stdout a pipe."""
    # (the token is one opaque line's worth of bytes, written exactly: no newline or carriage return anywhere, a
    # trailing one included, so the daemon reads to EOF exactly what control minted)
    if not isinstance(token, bytearray) or not 0 < len(token) <= TOKEN_MAX or b"\n" in token or b"\r" in token:
        raise ProvisionError("token")
    r, w = os.pipe()
    try:
        try:
            view = memoryview(token)
            while view:
                view = view[os.write(w, view):]  # (at most 4 KiB: a pipe holds it without a reader)
        finally:
            token[:] = bytes(len(token))
            os.close(w)
        return popen([sagebrush, "remote", "--provisioned", "--token-fd", str(r)], pass_fds=(r,),
                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **as_member(member, switch))
    finally:
        os.close(r)


POLL_SLICE_S = 0.2  # (how often a wait for output also checks whether the daemon itself has exited)


def readable(fd, timeout):
    """Whether fd has data (or EOF) within `timeout` seconds.  poll, not select: any fd number works (select fails
    past 1023, as a long-lived agent's descriptors can be)."""
    p = select.poll()
    p.register(fd, select.POLLIN | select.POLLHUP | select.POLLERR)
    return bool(p.poll(max(0, int(timeout * 1000))))


def read_line(stream, deadline, clock=time.monotonic, exited=None):
    """One line of at most LINE_MAX bytes, by `deadline`; None at EOF.  Longer, or late, raises ProvisionError.
    `exited()` true counts as EOF once nothing more is waiting: a child the daemon left holding its stdout must not
    hide the daemon's own exit code."""
    fd = stream.fileno()
    buf = b""
    while True:
        left = deadline - clock()
        if left <= 0:
            raise ProvisionError("enroll-timeout")
        if not readable(fd, min(left, POLL_SLICE_S)):
            if exited is not None and exited() and not readable(fd, 0):
                return None if not buf else buf
            continue
        chunk = os.read(fd, 1)
        if not chunk:
            return None if not buf else buf
        buf += chunk
        if len(buf) > LINE_MAX:  # (before the newline's return: LINE_MAX bytes in all, the newline included)
            raise ProvisionError("enroll-line")
        if chunk == b"\n":
            return buf


def wait_enrolled(proc, timeout=ENROLL_TIMEOUT_S, clock=time.monotonic):
    """The remote id from the daemon's enrolled line.  If the daemon exits first, its exit code's outcome is raised
    (ProvisionError), and any other line is skipped (at most ENROLL_LINES_MAX of them)."""
    deadline = clock() + timeout
    for _ in range(ENROLL_LINES_MAX):
        line = read_line(proc.stdout, deadline, clock, exited=lambda: proc.poll() is not None)
        if line is None:
            raise ProvisionError(OUTCOMES.get(exit_code(proc, deadline, clock), "unexpected-exit"))  # (final: not exit 11)
        try:
            event = json.loads(line.decode("utf-8"))
        except ValueError:
            continue
        if isinstance(event, dict) and event.get("event") == "enrolled":
            rid = event.get("remote_id")
            if not isinstance(rid, str) or not REMOTE_ID_RE.fullmatch(rid):
                raise ProvisionError("enroll-line")
            return rid
    raise ProvisionError("enroll-line")


def exit_code(proc, deadline, clock=time.monotonic):
    try:
        return proc.wait(max(0.0, deadline - clock()))
    except subprocess.TimeoutExpired:
        raise ProvisionError("enroll-timeout")


def _killpg(pgid, sig):
    try:
        os.killpg(pgid, sig)
    except ProcessLookupError:
        pass


def _exited(pid, timeout, clock=time.monotonic):
    """Whether `pid` (our child) has exited within `timeout`, WITHOUT reaping it: while it is a zombie its pid, and so
    its process group's id, can't be reused, so a signal to the group reaches only what is left of the daemon's."""
    deadline = clock() + timeout
    while True:
        try:
            if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
                return True
        except ChildProcessError:
            return True  # (already reaped)
        if clock() >= deadline:
            return False
        time.sleep(0.02)


def stop(proc, grace=STOP_GRACE_S, uid=None, processes=None):
    """Ends the daemon and everything it started (SEC #155 S4: the leader exiting proves nothing about its children).
      1. SIGTERM to its process group; the leader gets `grace` seconds.
      2. SIGKILL to the whole group whatever the leader did, while the leader, exited or not, is still unreaped, so
         the group's id is still the daemon's (a child ignoring SIGTERM outlives the leader without this).
      3. Given the member's uid, EVERY process of that uid is killed, until none is left or `grace` runs out: one
         that left the group (setpgid) or the session (setsid) included.  This machine has one member, and nothing
         else of theirs runs during a handoff (MemberGate), or after a planned stop's drain, so all of them are the
         daemon's.
    Then the leader is reaped and its stdout closed.  Returns its exit code (None if it couldn't be reaped)."""
    try:
        if proc.returncode is None:
            _killpg(proc.pid, signal.SIGTERM)
            _exited(proc.pid, grace)
            _killpg(proc.pid, signal.SIGKILL)
            _exited(proc.pid, grace)
        if uid is not None:
            sweep_member(uid, processes, grace)
        try:
            return proc.wait(grace)
        except subprocess.TimeoutExpired:
            return None
    finally:
        if proc.stdout is not None and proc.returncode is not None:
            proc.stdout.close()


def sweep_session(sid, uid, processes=None, grace=STOP_GRACE_S, clock=time.monotonic):
    """SIGKILL to every process of `uid` in session `sid` but its leader until none is left (a helper's descendants
    that left its process group; the leader, the helper itself, is the caller's to reap); returns whether none is.  The real scan is refused for the agent's own uid, as sweep_member's."""
    if processes is None:
        if uid == os.getuid():
            raise ProvisionError("sweep-own-uid")
        processes = member_processes
    deadline = clock() + grace
    me = os.getpid()
    while True:
        left = [pid for pid, s in processes(uid) if s == sid and pid != sid and pid != me]  # (not the leader itself)
        if not left:
            return True
        if clock() >= deadline:
            return False
        for pid in left:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.02)


def sweep_member(uid, processes=None, grace=STOP_GRACE_S, clock=time.monotonic):
    """SIGKILL to every process of `uid` until none is left; returns whether none is.  The real /proc scan is refused
    for the agent's own uid (the agent is root and the member never is, so only a misuse could ask that)."""
    if processes is None:
        if uid == os.getuid():
            raise ProvisionError("sweep-own-uid")
        processes = member_processes
    deadline = clock() + grace
    me = os.getpid()
    while True:
        left = [pid for pid, _ in processes(uid) if pid != me]
        if not left:
            return True
        if clock() >= deadline:
            return False
        for pid in left:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.02)


def member_processes(uid, proc_root="/proc"):
    """(pid, session id) of every live process any of whose uids (real, effective, saved, filesystem) is `uid`.  A
    zombie is left out: it runs nothing and holds no file, and an unreaped one (a helper or the daemon between its
    kill and its reap, on purpose) would otherwise keep a sweep waiting its whole grace."""
    out = []
    for name in os.listdir(proc_root):
        if not name.isdigit():
            continue
        try:
            with open(os.path.join(proc_root, name, "status"), "rb") as f:
                uids = next((line.split()[1:5] for line in f if line.startswith(b"Uid:")), [])
            if str(uid).encode() not in uids:
                continue
            with open(os.path.join(proc_root, name, "stat"), "rb") as f:
                fields = f.read().rsplit(b")", 1)[1].split()
            if fields[0] == b"Z":
                continue
            out.append((int(name), int(fields[3])))  # (after the name: state, ppid, pgrp, session)
        except (OSError, IndexError, ValueError):
            continue  # (gone meanwhile)
    return out


def _discard(proc):
    """Reads and drops the daemon's later output, so a full pipe never blocks it.  The reading thread owns the pipe
    from here on (proc.stdout becomes None) and closes it at EOF, so its fd number is never read after reuse."""
    import threading
    stream = proc.stdout

    def run():
        try:
            while os.read(stream.fileno(), 65536):
                pass
        except OSError:
            pass
        finally:
            stream.close()
    try:
        threading.Thread(target=run, daemon=True).start()
    except BaseException:
        stream.close()  # (no reader will own it: the pipe is closed here, and the caller stops the daemon)
        raise
    proc.stdout = None


def provision(member, fetch_token, report_remote, popen=owned.Popen, switch=True, sagebrush=SAGEBRUSH,
              timeout=ENROLL_TIMEOUT_S, processes=member_processes, gate=None):
    """Steps 2-4: a token, the daemon, its remote id reported.  Returns (process, remote id).

    fetch_token(failed) returns (the token as a bytearray, its handoff number): `failed` is None for the first, else
    (the handoff that failed, its outcome), which control records and answers with the next handoff.  A refused,
    unknown or spent token gets a fresh one, at most MAX_TOKENS handoffs in all; the last failure is reported the
    same way (control refuses a mint past them) and then ReplaceMachine.  Any other failure is a ProvisionError with
    its outcome.  report_remote(handoff, remote id) acks the enrolled daemon; a transport failure or a 5xx is retried
    (retryable), anything else is final, and if it never succeeds the daemon is stopped before the error propagates.
    The daemon and its session are always stopped on any failure, so nothing untracked is left behind.

    The whole call runs inside `gate`'s handoff (the life cycle's MemberGate; a fresh one if none is given), and
    before every handoff, after its token is fetched, no process of the member's uid may exist (S1, S5): if one does,
    the token is zeroed unused and the handoff refused."""
    with (gate or MemberGate()).handoff():
        return _provision(member, fetch_token, report_remote, popen, switch, sagebrush, timeout, processes)


def _provision(member, fetch_token, report_remote, popen, switch, sagebrush, timeout, processes):
    if processes(member.uid):
        raise ProvisionError("member-process")  # (S1: nothing of the member's may run during the handoff)
    failed = None
    for _ in range(MAX_TOKENS):
        token, handoff = fetch_token(failed)
        if processes(member.uid):  # (S5: again, every handoff, right before the token is handed over)
            token[:] = bytes(len(token))
            raise ProvisionError("member-process")
        proc = start_daemon(member, token, popen=popen, switch=switch, sagebrush=sagebrush)
        try:
            try:
                rid = wait_enrolled(proc, timeout)
            except ProvisionError as e:
                if e.outcome in FRESH_TOKEN:
                    stop(proc, uid=member.uid, processes=processes)
                    failed = (handoff, e.outcome)
                    continue
                raise
            if any(sid != proc.pid for _, sid in processes(member.uid)):
                raise ProvisionError("member-process")
            _discard(proc)  # (before the ack: if the reader can't start, the daemon is stopped and nothing is acked)
            for attempt in range(REPORT_TRIES):
                try:
                    report_remote(handoff, rid)
                    break
                except Exception as e:
                    if attempt == REPORT_TRIES - 1 or not retryable(e):
                        raise
        except BaseException:
            stop(proc, uid=member.uid, processes=processes)
            raise
        return proc, rid
    try:
        extra = fetch_token(failed)  # (the last failure reported: control answers invalidState)
    except Exception:
        pass
    else:
        extra[0][:] = bytes(len(extra[0]))  # (a mint past the limit is never used)
    raise ReplaceMachine()


def _run_bounded(argv, kw, limit, timeout, clock=time.monotonic, popen=owned.Popen, sweep=None):
    """stdout of argv (at most `limit` bytes), or None: a failure, a timeout or too much output.  Read as it comes,
    never more than limit + 1 bytes held; on a timeout, too much or any error, the child's process group is killed,
    `sweep(sid)` kills what of its session left the group, and the child is reaped."""
    try:
        proc = popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True, **kw)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    deadline = clock() + timeout
    buf = bytearray()
    ok = False
    try:
        fd = proc.stdout.fileno()
        while len(buf) <= limit:
            left = deadline - clock()
            if left <= 0:
                break
            if not readable(fd, left):
                continue
            chunk = os.read(fd, min(65536, limit + 1 - len(buf)))
            if not chunk:
                ok = True
                break
            buf += chunk
    except (OSError, ValueError):
        ok = False
    finally:
        def kill():  # (every path that gives up on the helper: its group, then what of its session left the group)
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            if sweep is not None:
                sweep(proc.pid)  # (its session: proc.pid, as start_new_session made it)
        if ok and not _exited(proc.pid, max(0.1, deadline - clock())):
            ok = False  # (EOF came, but the helper itself outlived the deadline)
        # (on every path, success and a nonzero exit included, and while the helper is still unreaped so its group
        # and session ids can't be reused: nothing it started outlives it)
        kill()
        try:
            code = proc.wait(STOP_GRACE_S)
        except subprocess.TimeoutExpired:
            kill()
            code = proc.wait()
            ok = False
        proc.stdout.close()
    if not ok or code != 0 or len(buf) > limit:
        return None
    return bytes(buf)


def _nonneg(x):
    return type(x) is int and x >= 0


def dirty_bytes(status):
    """Bytes not yet in the cloud: pending sync plus what pending saves still have to send.  A malformed status
    counts as None (the heartbeat then reports nothing, and the ledger reserves the most)."""
    try:
        sync = status["pending_sync"]["bytes"]
        saves = status["pending_saves"]
        if not _nonneg(sync) or not isinstance(saves, list):
            return None
        left = 0
        for s in saves:
            if not (isinstance(s, dict) and _nonneg(s.get("bytes")) and _nonneg(s.get("done_bytes"))):
                return None
            left += max(0, s["bytes"] - s["done_bytes"])
        return sync + left
    except (KeyError, TypeError):
        return None


def status(member, switch=True, sagebrush=SAGEBRUSH, timeout=STATUS_TIMEOUT_S, popen=owned.Popen,
           processes=None):
    """`sagebrush remote status --json` as the member: the parsed object, or None."""
    kw = as_member(member, switch)
    kw.pop("start_new_session")  # (_run_bounded starts its own)
    out = _run_bounded([sagebrush, "remote", "status", "--json"], kw, STATUS_MAX, timeout, popen=popen,
                       sweep=lambda sid: sweep_session(sid, member.uid, processes))
    try:
        obj = json.loads(out.decode("utf-8")) if out is not None else None
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def _finite(x):
    return type(x) is int or (type(x) is float and math.isfinite(x))


def final_save_reserve_seconds(dirty, measured=None):
    """@sbgpu/api's finalSaveReserveSeconds: the time a final save of `dirty` bytes is given, at the floor rate or the
    pod's own `measured` rate (bytes/s) when that is lower."""
    if not _nonneg(dirty):
        return FINAL_SAVE_MAX_SECONDS
    # (a measured rate rounded down to whole bytes a second, at least 1, as @sbgpu/api does: the ceiling is then exact
    # integer arithmetic, which never overflows, whatever the size)
    rate = max(1, math.floor(measured)) if _finite(measured) and 0 < measured < FINAL_SAVE_BYTES_PER_SECOND \
        else FINAL_SAVE_BYTES_PER_SECOND
    return min(FINAL_SAVE_FIXED_SECONDS + -(-dirty // rate), FINAL_SAVE_MAX_SECONDS)


def final_save_may_continue(elapsed, reserve, moved):
    """@sbgpu/api's finalSaveMayContinue: within its reserve a final save goes on; past it only while at least
    FINAL_SAVE_PROGRESS_BYTES were uploaded in the last FINAL_SAVE_PROGRESS_WINDOW_SECONDS, and never past
    FINAL_SAVE_MAX_SECONDS.  A stalled save ends at its reserve."""
    if not _finite(elapsed) or elapsed < 0 or elapsed >= FINAL_SAVE_MAX_SECONDS:
        return False
    if elapsed < reserve:
        return True
    return _finite(moved) and moved >= FINAL_SAVE_PROGRESS_BYTES


def drain(member, proc, dirty, switch=True, sagebrush=SAGEBRUSH, grace=STOP_GRACE_S, processes=None,
          popen=owned.Popen):
    """Before a planned stop: `sagebrush remote drain --timeout S --json` as the member, then the daemon is stopped.
    The whole of it fits the final-save reserve R for the last reported `dirty` bytes: S = R - 3 x grace, the drain
    child is cut at S + grace, and the stop takes at most 2 x grace more (SIGTERM, then SIGKILL), so S + 3 x grace = R.
    Returns (what drain said was left, or None, the daemon's exit code)."""
    budget = max(1, final_save_reserve_seconds(dirty) - 3 * grace)
    left = None
    try:
        kw = as_member(member, switch)
        kw.pop("start_new_session")
        out = _run_bounded([sagebrush, "remote", "drain", "--timeout", str(budget), "--json"], kw, STATUS_MAX,
                           budget + grace, popen=popen, sweep=lambda sid: sweep_session(sid, member.uid, processes))
        left = json.loads(out.decode("utf-8")) if out is not None else None
    except ValueError:
        left = None
    finally:
        code = stop(proc, grace, uid=member.uid, processes=processes)  # (whatever the drain did)
    return (left if isinstance(left, dict) else None), code
