"""One member's `sagebrush remote --provisioned` on this machine (classroom GPU, item 2; remote-compute's PROVISIONED
note r2, and the enrollment design r11).  The agent (root: PID 1 in a container, or root in a VM):

  1. makes the member's ordinary user (never root), with /run/user/<uid> (0700, theirs);
  2. gets the one provisioned token from control (fetch_token: a separate agent route after enroll), as bytes;
  3. starts `sagebrush remote --provisioned --token-fd N` as that user, in a clean minimal environment, the token
     written into a pipe whose read end only the daemon inherits.  The token is never in argv, the environment, a
     file or a log, and the agent zeroes its own copy as soon as the pipe has it;
  4. reads the daemon's one `{"event":"enrolled","remote_id",...}` line and reports the remote id to control once
     (report_remote: idempotent on control's side);
  5. supervises it.  A refused or spent token (exit 10, 11 or 13) means a fresh token through a fresh handoff, at most
     MAX_TOKENS in all; then the machine is replaced (ReplaceMachine).  Revoked or replaced (3, 4) is the end.

Before a planned stop, drain() runs `sagebrush remote drain` as the member within the time the final-save reserve
gives, then stops the daemon (SIGTERM, then SIGKILL).  status() reads `sagebrush remote status --json` for the
heartbeat's dirtyBytes and the save report.  Every read of the daemon's output is bounded in size and time."""

import json
import os
import re
import select
import signal
import subprocess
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
FINAL_SAVE_BYTES_PER_SECOND = 20_000_000
FINAL_SAVE_FIXED_SECONDS = 60
FINAL_SAVE_MAX_SECONDS = 3600

# What the daemon's exit code means for the agent (PROVISIONED r2, "Exit codes").
OUTCOMES = {
    0: "stopped",
    2: "usage",
    3: "revoked",
    4: "replaced",
    10: "fresh-token",  # (refused: expired, revoked, terminating)
    11: "fresh-token",  # (unknown after the landing query said no, or couldn't answer)
    12: "runtime",
    13: "token-used",  # (another machine redeemed it)
}
FRESH_TOKEN = ("fresh-token", "token-used")


class ProvisionError(Exception):
    """The daemon couldn't be started or enrolled, for a reason that a fresh token won't fix."""

    def __init__(self, outcome):
        Exception.__init__(self, outcome)
        self.outcome = outcome


class ReplaceMachine(Exception):
    """MAX_TOKENS handoffs failed: control should replace the machine."""


class Member:
    def __init__(self, name, uid, gid, home):
        self.name, self.uid, self.gid, self.home = name, uid, gid, home

    @property
    def runtime_dir(self):
        return "/run/user/%d" % self.uid


def ensure_member(run=subprocess.run, getpwnam=None, makedirs=os.makedirs, chown=os.chown, chmod=os.chmod,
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


def start_daemon(member, token, popen=subprocess.Popen, switch=True, sagebrush=SAGEBRUSH):
    """`sagebrush remote --provisioned --token-fd N` as the member, the token (a bytearray, zeroed here once written)
    in a pipe whose read end only the child inherits.  Returns the process, its stdout a pipe."""
    if not isinstance(token, bytearray) or not 0 < len(token) <= TOKEN_MAX or b"\n" in token.rstrip(b"\n"):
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


def read_line(stream, deadline, clock=time.monotonic):
    """One line of at most LINE_MAX bytes, by `deadline`; None at EOF.  Longer, or late, raises ProvisionError."""
    fd = stream.fileno()
    buf = b""
    while True:
        left = deadline - clock()
        if left <= 0:
            raise ProvisionError("enroll-timeout")
        ready, _, _ = select.select([fd], [], [], left)
        if not ready:
            continue
        chunk = os.read(fd, 1)
        if not chunk:
            return None if not buf else buf
        buf += chunk
        if chunk == b"\n":
            return buf
        if len(buf) > LINE_MAX:
            raise ProvisionError("enroll-line")


def wait_enrolled(proc, timeout=ENROLL_TIMEOUT_S, clock=time.monotonic):
    """The remote id from the daemon's enrolled line.  If the daemon exits first, its exit code's outcome is raised
    (ProvisionError), and any other line is skipped (at most ENROLL_LINES_MAX of them)."""
    deadline = clock() + timeout
    for _ in range(ENROLL_LINES_MAX):
        line = read_line(proc.stdout, deadline, clock)
        if line is None:
            raise ProvisionError(OUTCOMES.get(exit_code(proc, deadline, clock), "unknown"))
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


def stop(proc, grace=STOP_GRACE_S):
    """SIGTERM to the daemon's session, then SIGKILL after `grace` seconds.  Returns its exit code."""
    if proc.poll() is not None:
        return proc.returncode
    for sig, wait in ((signal.SIGTERM, grace), (signal.SIGKILL, grace)):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            pass
        try:
            return proc.wait(wait)
        except subprocess.TimeoutExpired:
            continue
    return proc.poll()


def provision(member, fetch_token, report_remote, popen=subprocess.Popen, switch=True, sagebrush=SAGEBRUSH,
              timeout=ENROLL_TIMEOUT_S):
    """Steps 2-4: a token, the daemon, its remote id reported.  Returns (process, remote id).  A token refused or
    spent gets a fresh one, at most MAX_TOKENS handoffs in all, then ReplaceMachine; any other failure is a
    ProvisionError with its outcome.  fetch_token() returns the token as a bytearray; report_remote(id) acks it."""
    for _ in range(MAX_TOKENS):
        proc = start_daemon(member, fetch_token(), popen=popen, switch=switch, sagebrush=sagebrush)
        try:
            rid = wait_enrolled(proc, timeout)
        except ProvisionError as e:
            stop(proc)
            if e.outcome in FRESH_TOKEN:
                continue
            raise
        report_remote(rid)
        return proc, rid
    raise ReplaceMachine()


def _run_bounded(argv, kw, limit, timeout):
    """stdout of argv (at most `limit` bytes), or None: a failure, a timeout or too much output."""
    try:
        r = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, **kw)
    except (OSError, subprocess.SubprocessError):
        return None
    if r.returncode != 0 or len(r.stdout) > limit:
        return None
    return r.stdout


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


def status(member, switch=True, sagebrush=SAGEBRUSH, timeout=STATUS_TIMEOUT_S):
    """`sagebrush remote status --json` as the member: the parsed object, or None."""
    kw = as_member(member, switch)
    kw.pop("start_new_session")
    out = _run_bounded([sagebrush, "remote", "status", "--json"], kw, STATUS_MAX, timeout)
    try:
        obj = json.loads(out.decode("utf-8")) if out is not None else None
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def final_save_reserve_seconds(dirty):
    """@sbgpu/api's finalSaveReserveSeconds: the time a final save of `dirty` bytes is given."""
    if not _nonneg(dirty):
        return FINAL_SAVE_MAX_SECONDS
    return min(FINAL_SAVE_FIXED_SECONDS + -(-dirty // FINAL_SAVE_BYTES_PER_SECOND), FINAL_SAVE_MAX_SECONDS)


def drain(member, proc, dirty, switch=True, sagebrush=SAGEBRUSH, grace=STOP_GRACE_S):
    """Before a planned stop: `sagebrush remote drain --timeout S --json` as the member, S being the reserve for the
    last reported `dirty` bytes less the stop's own grace; then the daemon is stopped.  Returns (what drain said was
    left, or None, the daemon's exit code)."""
    budget = max(1, final_save_reserve_seconds(dirty) - 2 * grace)
    kw = as_member(member, switch)
    kw.pop("start_new_session")
    out = _run_bounded([sagebrush, "remote", "drain", "--timeout", str(budget), "--json"], kw, STATUS_MAX,
                       budget + grace)
    try:
        left = json.loads(out.decode("utf-8")) if out is not None else None
    except ValueError:
        left = None
    return (left if isinstance(left, dict) else None), stop(proc, grace)
