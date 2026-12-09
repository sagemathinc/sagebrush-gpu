"""The agent host on a container machine (the agent-host launch contract v1): the member's service on the pod.

At the start, after the member's user and the restore, as the life cycle's member service (lifecycle.py):
1. /etc/machine-id, the same for every incarnation of the machine: derived from the enroll answer's machineId
   (the host's identity marker holds the machine id it was made on); nothing depends on it surviving;
2. host.json in the host's state directory, written fresh: the listener on 7780 for every address.  The state
   directory is outside the member's home and isn't saved: each pod has a fresh host identity, and the member
   approves it (a saved identity needs one live holder at a time, which nothing enforces yet);
3. `sagebrush-agent host --user pair --no-tty --fleet <fingerprint> --service <origin>` as the member, when the
   member has a fleet: its stdout read line by line until it exits, at most PAIR_DEADLINE_S in all.  A code line is
   relayed to control (POST /v1/agent/pairing, its expiry held to at most an hour) and the host's fingerprint
   written to /etc/motd; the paired line is reported as paired.  At the deadline the command's whole process group
   is killed and the pairing fails.  With no fleet the host runs unpaired, serving nothing;
4. `sagebrush-agent host --user run` as the member, in its own session.  Its status lines (stderr, joined with
   stdout) are read until it says its state (up: paired and serving, or unpaired and idle); a refusal, a failure,
   its exit, or no state within RUN_READY_S fails the start.  After that its output is drained, and main.serve
   watches it: the host ending on its own ends the machine (exit 3), as a failed start does.

The stop (the host's save and its deadline) is the next part; until then the life cycle's stop ends the host as it
ends any member service."""

import contextlib
import functools
import hashlib
import ipaddress
import json
import os
import queue
import re
import secrets
import select
import signal
import stat
import subprocess
import sys
import threading
import time

from sbgpu_agent import homeprep, hostinstall, hoststop, owned, pins
from sbgpu_agent import provision as prov

AGENT = "/usr/local/bin/sagebrush-agent"
MEMBER = "sagebrush"  # (the image's user, uid and gid 1000: the host's user and the member's)
# (the host's state is $XDG_STATE_HOME/sagebrush; the image makes /var/lib/sagebrush/host the member's, 0700)
STATE_HOME = "/var/lib/sagebrush/host"
STATE_DIR = STATE_HOME + "/sagebrush"
LISTEN = ["0.0.0.0:7780"]
MACHINE_ID = "/etc/machine-id"
MOTD = "/etc/motd"
PAIR_DEADLINE_S = 15 * 60  # (a code lives ten minutes; the command gets a quarter hour in all)
LINE_MAX = 4096  # (bytes in one line of the command's stdout; a longer one ends the read)
PAIRING_TTL_MAX_MS = 60 * 60_000  # (@sbgpu/api host.ts PAIRING_TTL_MAX_MS)
CODE_RE = re.compile(r"[A-Z0-9]{4}-[A-Z0-9]{4}")  # (@sbgpu/api PAIRING_CODE_PATTERN)
FINGERPRINT_RE = re.compile(r"[\x21-\x7e]{1,128}")  # (@sbgpu/api isFingerprint)
# (an https origin as URL serializes it, @sbgpu/api isServiceOrigin: a lowercase domain of the characters URL keeps
#  in one, or a bracketed IPv6 address; a port only when it isn't 443, with no leading zero)
ORIGIN_RE = re.compile(r"https://(?:([a-z0-9!\"$&'()*+,;=_`{}~.-]+)|\[([0-9a-f:]+)\])(?::(0|[1-9][0-9]{0,4}))?")
ORIGIN_MAX = 256
DECIMAL_OCTET_RE = re.compile(r"0|[1-9][0-9]{0,2}")
HEX_NUMBER_RE = re.compile(r"0[xX][0-9a-fA-F]*")
OVERLONG = object()  # (the reader's mark for a line past LINE_MAX)
EXIT_POLL_S = 0.05  # (how often the pairing looks for its command's exit once its output has ended)
STOP_POLL_S = 1.0  # (how often the start's wait looks whether a stop has begun)
RUN_READY_S = 120  # (the host's own start, containment included, until it says its state)
# (Node and bun first: the npm sagebrush in /opt/node/bin is the host's engine, not the Python one in /usr/local/bin)
HOST_PATH = "/opt/node/bin:/opt/bun/bin:/usr/local/bin:/usr/bin:/bin"


class HostError(Exception):
    """A fixed word: why the host couldn't be started."""


def host_env(member):
    """The host's environment, built from nothing: no SAGEBRUSH_* name and nothing of the agent's."""
    return {"PATH": HOST_PATH, "HOME": member.home, "USER": member.name, "LOGNAME": member.name, "LANG": "C.UTF-8",
            "XDG_STATE_HOME": STATE_HOME}


def as_host(member, switch=True):
    """Popen arguments for the host's commands: the member's ids and no supplementary groups (prov.as_member), its
    own session, cwd the member's home, and the host's environment."""
    kw = prov.as_member(member, switch)
    kw["env"] = host_env(member)
    return kw


def _write_atomic(path, data, mode, uid=None, gid=None):
    tmp = "%s.%s.tmp" % (path, secrets.token_hex(4))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        os.write(fd, data)
        os.fchmod(fd, mode)
        if uid is not None:
            os.fchown(fd, uid, gid)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def host_machine_id(machine_id):
    """The host's machine id for a machine: 32 lowercase hex, the same across its incarnations, a different one for
    each machine."""
    return hashlib.sha256(b"sagebrush host machine id\0" + machine_id.encode()).hexdigest()[:32]


def write_machine_id(machine_id, path=MACHINE_ID):
    """/etc/machine-id for this machine (host_machine_id), written before the host starts."""
    mid = host_machine_id(machine_id)
    _write_atomic(path, (mid + "\n").encode(), 0o444)
    return mid


# (layout C, DESIGN.md 5.0, ruled Dec 6: the home's entries the save leaves out, by their literal in-home paths
#  (sagebrush-agent #394/#400: anchored, never canonicalised, never able to fail a save; a host from
#  v0.8.19-dev.1795212 on).  ONLY these two: an exclude drops whatever real directory sits at its path.  Not ~/project
#  (our link is stored as a link anyway, and a member's own real ~/project must be saved: sec2's P1), and not ~/team
#  until control's team save exists (until then it is an ordinary saved folder))
BACKUP_EXCLUDE = ["~/local", "~/.cache"]
# (the ~/local link's target, which the host's restore puts back after moving a real ~/local from an old snapshot to
#  ~/local.saved-<date> (sagebrush-agent #405); homeprep makes the same link before the host starts)
LOCAL_LINK = homeprep.LOCAL_ROOT + "/%s"
# (the name the host's restore gave a real ~/local from an old snapshot (#405's local_saved), exactly as it names them)
LOCAL_SAVED = re.compile(r"\Alocal\.saved-[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[0-9]{1,3}|-[0-9a-f]{8})?\Z")


CUDA_LIB = hostinstall.CUDA_LIB  # (the image's CUDA libraries, when it has them; the install's import check uses it too)


# (the kernel child's start: the module run as -m would, but with the working directory off sys.path first, so a
#  member's own sagebrush.py there never shadows the package (Codex final round at bb69072, 7); unlike -I, the member's
#  user site (pip install --user) stays visible.  The host appends --gateway-fd 3 --dir <workdir>: sys.argv[1:])
KERNEL_START = ("import runpy, sys; del sys.path[0]; runpy.run_module(%r, run_name='__main__', alter_sys=True)"
                % hostinstall.WHEEL_MODULE)
# (the provider's GPU mask, verbatim: a device list, UUIDs, MIG names (MIG-<uuid>/<gi>/<ci>), or empty for none; room for
#  a full UUID list on the largest nodes (one GPU-<uuid> is 40 characters: Codex at 86fb7b5, 1))
CUDA_MASK = re.compile(r"[0-9A-Za-z,:/._-]{0,4096}")


def kernel_config(venv=None, environ=None, isdir=os.path.isdir, load=None, ready=None):
    """host.json's kernel fields when this start's pin names a wheel and the venv holds that very wheel
    (hostinstall.wheel_ready: never a venv left by another pin, nor one with a v2 pin: Codex final round at bb69072,
    2): the CPython kernel child from that venv (KERNEL_START), and an environment of exactly PATH, the CUDA library
    path and CUDA_VISIBLE_DEVICES as the provider set it (sec2's S4: never a token; ibid., 5).  {} otherwise: the host
    keeps its own default kernel."""
    venv = venv or hostinstall.VENV
    environ = os.environ if environ is None else environ
    try:
        p = (load or pins.load)()
    except (pins.PinError, OSError):
        return {}
    if "wheel" not in p or not (ready or hostinstall.wheel_ready)(p["wheel"], venv):
        return {}
    env = {"PATH": "%s/bin:/usr/local/bin:/usr/bin:/bin" % venv}
    if isdir(CUDA_LIB):
        env["LD_LIBRARY_PATH"] = CUDA_LIB
    cvd = environ.get("CUDA_VISIBLE_DEVICES")
    if isinstance(cvd, str) and CUDA_MASK.fullmatch(cvd):
        env["CUDA_VISIBLE_DEVICES"] = cvd
    return {"kernel_cmd": [os.path.join(venv, "bin", "python"), "-c", KERNEL_START], "kernel_env": env}


WAY_IN_MAX_CANDIDATES = 16  # (@sbgpu/api WAY_IN_MAX_CANDIDATES)
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
WAY_IN_ADDR = re.compile(r"wss://(%s(?:\.%s)*)(?::([1-9][0-9]{0,4}))?" % (_LABEL, _LABEL))


def way_in_candidates(value):
    """Enroll's `candidates` as host.json takes them (SEC on #844): only a list of at most WAY_IN_MAX_CANDIDATES
    entries, each exactly {"kind": "url", "addr": "wss://<host>[:port]"}, with a lowercase DNS name of at most 253
    characters, a port of 1-65535, and no path, query, userinfo or fragment.  Anything else in any one entry drops
    the whole field: []."""
    if not isinstance(value, list) or len(value) > WAY_IN_MAX_CANDIDATES:
        return []
    out = []
    for c in value:
        if not isinstance(c, dict) or set(c) != {"kind", "addr"} or c["kind"] != "url" or not isinstance(c["addr"], str):
            return []
        m = WAY_IN_ADDR.fullmatch(c["addr"])
        if m is None or len(m.group(1)) > 253 or (m.group(2) is not None and int(m.group(2)) > 65535):
            return []
        out.append({"kind": "url", "addr": c["addr"]})
    return out


def bun_config(bun=hostinstall.BUN):
    """host.json's terminal_bun when the install put bun there (a regular executable file, not a link): the host's
    terminal runs its helper with that exact path, never one found on PATH (SEC, Dec 9).  {} otherwise."""
    try:
        st = os.lstat(bun)
    except OSError:
        return {}
    return {"terminal_bun": bun} if stat.S_ISREG(st.st_mode) and st.st_mode & 0o111 else {}


def write_host_json(member, state_dir=STATE_DIR, kernel=kernel_config, bun=bun_config, candidates=()):
    """host.json, fresh at each start, the member's and theirs alone (0600), as the host's reader requires; the
    state directory the member's, 0700.  With the pod's sagebrush wheel installed, the kernel fields too; with bun
    installed, terminal_bun; with ways in that control vouched for (way_in_candidates), "candidates", which the host
    signs and publishes."""
    os.makedirs(state_dir, mode=0o700, exist_ok=True)
    os.chown(state_dir, member.uid, member.gid)
    os.chmod(state_dir, 0o700)
    cfg = {"listen": LISTEN, "backup_exclude": BACKUP_EXCLUDE, "local_link": LOCAL_LINK % member.name}
    if candidates:
        cfg["candidates"] = [dict(c) for c in candidates]
    cfg.update(kernel())
    cfg.update(bun())
    _write_atomic(os.path.join(state_dir, "host.json"), json.dumps(cfg).encode(), 0o600, member.uid, member.gid)


def iso_ms(ms):
    """Epoch milliseconds as @sbgpu/api's IsoTime (JavaScript's toISOString)."""
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ms // 1000)) + ".%03dZ" % (ms % 1000)


def _v1(o):
    """A record of version 1: an object whose "v" is the integer 1 (not true, not 1.0)."""
    return isinstance(o, dict) and type(o.get("v")) is int and o["v"] == 1


def pairing_line(line, now_ms):
    """The command's code line, checked: (code, host fingerprint, expiry as IsoTime held to an hour from now), or
    None for any other line."""
    try:
        o = json.loads(line)
    except ValueError:
        return None
    p = o.get("pairing") if _v1(o) else None
    if not isinstance(p, dict):
        return None
    code, fp, exp = p.get("code"), p.get("host_fingerprint"), p.get("expires_ms")
    if (not isinstance(code, str) or not CODE_RE.fullmatch(code) or not isinstance(fp, str)
            or not FINGERPRINT_RE.fullmatch(fp) or type(exp) is not int or exp <= now_ms):
        return None
    return code, fp, iso_ms(min(exp, now_ms + PAIRING_TTL_MAX_MS))


def is_paired_line(line):
    try:
        o = json.loads(line)
    except ValueError:
        return False
    return _v1(o) and sorted(o) == ["paired", "v"] and o["paired"] is True


def write_motd(fingerprint, path=MOTD):
    _write_atomic(path, ("This machine's host fingerprint: %s\n" % fingerprint).encode(), 0o644)


def _kill_group(proc):
    if proc.returncode is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    proc.wait()


_PAIRINGS = {}  # (each running pairing's (lock, reaped), by the lock's id: quiesce_pairings() marks them reaped)
_PAIRINGS_LOCK = threading.Lock()


def quiesce_pairings():
    """Before the container-wide stop reaps everything: every pairing still running is marked reaped under its own
    lock, so its deadline timer never signals a group whose leader someone else has reaped (and whose id may be
    reused)."""
    with _PAIRINGS_LOCK:
        live = list(_PAIRINGS.values())
    for lock, reaped in live:
        with lock:
            reaped.append(True)


HOST_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")  # (the service's rule, pair.mjs NAME ^[a-z0-9-]{1,32}$, with a
#  leading letter or digit too, so the value can never read as a flag to the CLI)


def host_name(value):
    """Enroll's `hostName` (the card's machine name, built by control from the machine row) when it is exactly the
    service's name rule, else None: the pairing then names the host by its hostname, as before."""
    return value if isinstance(value, str) and HOST_NAME.fullmatch(value) else None


def pair(member, fleet, report, popen=owned.Popen, switch=True, clock=time.monotonic, now_ms=None,
         deadline_s=PAIR_DEADLINE_S, motd=write_motd, agent=AGENT, name=None):
    """Pair the host with the member's fleet.  `report(code, fingerprint, expires_at)` relays a code;
    `report(paired=True)` reports the host paired.  True once paired; False if the command ended without pairing or
    its deadline passed (its whole process group is then killed).  Its stdout is read until it exits.  `name` (checked
    by host_name) is the name the pairing and the host's certificate carry, so the card and "Runs on:" agree."""
    now_ms = now_ms or (lambda: int(time.time() * 1000))
    argv = [agent, "host", "--user", "pair", "--no-tty", "--fleet", fleet["fingerprint"],
            "--service", fleet["serviceOrigin"]]
    if host_name(name) is not None:
        argv += ["--name", name]
    try:
        proc = popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **as_host(member, switch))
    except (OSError, subprocess.SubprocessError, ValueError):
        return False
    end, buf, paired = clock() + deadline_s, b"", False
    # (the deadline kills the group on its own: a report that is slow to return can't hold the command past it)
    lock, reaped = threading.Lock(), []
    entry = (lock, reaped)
    with _PAIRINGS_LOCK:
        _PAIRINGS[id(lock)] = entry

    def at_deadline():
        with lock:  # (the reaps below hold it too: once the child is reaped, its group id is never signalled)
            if not reaped and proc.returncode is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass

    def kill_and_reap():
        with lock:
            if not reaped:  # (quiesced: the container-wide stop reaps it, and its group id is no longer ours)
                _kill_group(proc)
            reaped.append(True)
    killer = threading.Timer(deadline_s, at_deadline)
    killer.daemon = True
    killer.start()
    poller = select.poll()  # (poll, not select: any descriptor number, 1024 and up included)
    poller.register(proc.stdout.fileno(), select.POLLIN | select.POLLHUP | select.POLLERR)
    try:
        while True:
            left = end - clock()
            if left <= 0:
                kill_and_reap()
                return False
            if not poller.poll(int(min(left, 1.0) * 1000) + 1):
                continue
            chunk = os.read(proc.stdout.fileno(), 65536)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                if len(raw) > LINE_MAX:  # (a whole line past the limit is refused as a partial one is)
                    kill_and_reap()
                    return False
                line = raw.decode("utf-8", "replace")
                code = pairing_line(line, now_ms())
                if code is not None:
                    if clock() >= end:  # (no report begins at or after the deadline)
                        kill_and_reap()
                        return False
                    report(*code)
                    motd(code[1])
                elif is_paired_line(line):
                    paired = True
            if len(buf) > LINE_MAX:
                kill_and_reap()
                return False
        # (its output ended: wait for its exit by the deadline, never holding the lock while waiting, so
        # quiesce_pairings() is never held up; once quiesced, its exit status is not ours to read)
        while True:
            with lock:
                if reaped:
                    return False
                if _exited(proc):
                    code = proc.wait()
                    reaped.append(True)
                    break
            if clock() >= end:
                kill_and_reap()
                return False
            time.sleep(EXIT_POLL_S)
    finally:
        if proc.returncode is None:
            kill_and_reap()
        with lock:
            reaped.append(True)
        killer.cancel()
        with _PAIRINGS_LOCK:
            _PAIRINGS.pop(id(lock), None)
        proc.stdout.close()
    if paired and code == 0:
        if clock() >= end:
            return False  # (no report begins at or after the deadline, the paired one included)
        report(paired=True)
        return True
    return False


def run_status(line):
    """A status line of the host's: "up" (it says its state: the restore, if any, has finished), "failed" (a refusal,
    a failure, a failed restore), "restoring" (the restore is alive: waiting for the key, or its progress), else
    None."""
    try:
        o = json.loads(line)
    except ValueError:
        return None
    if not _v1(o):
        return None
    if "refused" in o or "failed" in o or "restore_failed" in o:
        return "failed"
    if "restoring" in o:
        return "restoring"
    return "up" if isinstance(o.get("state"), str) else None


def run(member, popen=owned.Popen, switch=True, agent=AGENT, ready_s=RUN_READY_S, clock=time.monotonic,
        guard=contextlib.nullcontext, on_restoring=None, stopping=None):
    """`sagebrush-agent host --user run` as the member, its own session, its stderr (where it says its status) joined
    with its stdout.  A thread reads the lines and keeps the last (the stop reads the host's lines from there).
    Returns once the host says its state, which it says only once its restore has finished; its refusal or failure
    (a failed restore included), its exit, or `ready_s` with no line at all first is HostError("host_failed"), its
    group killed.  A restore's lines keep it alive (waiting for the student's key has no limit of its own) and go to
    `on_restoring(line)`.  `guard()` is held while it is started (the launcher's: no start once a stop has begun);
    `stopping()` true ends the wait at once (the start is Stopping, the host's group killed): a restore waiting
    for a key that never comes can't hold the machine's stop."""
    with guard():
        try:
            proc = popen([agent, "host", "--user", "run"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         **as_host(member, switch))
        except (OSError, subprocess.SubprocessError, ValueError):
            raise HostError("host_failed")
    proc.last_line = None
    proc.save_lines = queue.Queue()  # (after the start: the host's save lines, for its stop; None at the end)
    lines, starting = queue.Queue(), threading.Event()
    starting.set()
    state_seen = threading.Event()  # (the host said its state, whenever the reader read it: it may have served)
    eof = threading.Event()  # (the reader read the host's output to its end: a read error leaves it unset)

    def drain():
        long = False  # (inside a line past LINE_MAX: the rest of it is never a record of its own)
        try:
            for raw in iter(lambda: proc.stdout.readline(LINE_MAX + 1), b""):
                if long:
                    long = not raw.endswith(b"\n")
                    continue
                if len(raw) > LINE_MAX and not raw.endswith(b"\n"):
                    long = True
                    if starting.is_set():
                        lines.put((clock(), OVERLONG))  # (a line past the limit during the start fails it)
                    continue
                proc.last_line = raw.decode("utf-8", "replace").rstrip("\n")
                if run_status(proc.last_line) == "up":
                    state_seen.set()  # (before any queue: a state line read after the start's end still counts)
                if starting.is_set():  # (only the start's lines are queued, each with the time it was read)
                    lines.put((clock(), proc.last_line))
                elif hoststop.save_line(proc.last_line) is not None:  # (then only its save lines, for the stop)
                    proc.save_lines.put(proc.last_line)
            eof.set()  # (only a read that reached the output's end: after an error, what was unread is unknown)
        except (OSError, ValueError):
            pass
        finally:
            lines.put((clock(), None))
            proc.save_lines.put(None)
    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    end = clock() + ready_s
    stopped = False
    try:
        while True:
            if stopping is not None and stopping():
                stopped = True
                break
            try:
                read_at, line = lines.get(timeout=max(0.0, min(end - clock(), STOP_POLL_S)))
            except queue.Empty:
                if clock() >= end:
                    break  # (no line in time)
                continue
            if read_at >= end:
                break  # (read at or after the deadline, however long it waited in the queue: too late)
            if line is None or line is OVERLONG:
                break  # (its output ended: it exited, or closed it; or a line past the limit)
            status = run_status(line)
            if status == "up":
                if _exited(proc):
                    break  # (it said its state, then exited before the start took it: not a start)
                return proc
            restore = hoststop.restore_save(line)
            if on_restoring is not None and restore is not None and on_restoring(line) is False:
                break  # (a restore the launcher refuses (not the recorded snapshot): the host never serves)
            if status == "failed":
                break
            if status == "restoring" and restore is not None:  # (alive: a restore has no time limit while it says
                end = read_at + ready_s                        #  so, every 5 to 60 s; a malformed line says nothing)
    finally:
        starting.clear()
    proven = lambda: never_served_proven(reader, lines, state_seen, eof, on_restoring)  # noqa: E731
    # (the proof asked later, once the host's stop has ended: a restore line left in the queue then is the stopped
    # host's past, never the heartbeat's present (no "awaiting_key", no credential refresh after the stop))
    proven_later = lambda: never_served_proven(reader, lines, state_seen, eof)  # noqa: E731
    if stopped and not _exited(proc):
        # (a stop during the start never kills a live host: it may have served already, its state line still on its
        # way.  The start is Stopping with the host attached, which the life cycle's stop gives its stop and final
        # save; whether it never served is decided only by `proven`, asked once its stop has ended)
        from sbgpu_agent.lifecycle import Stopping
        _take_queued(lines, on_restoring)  # (a restore's end read before the stop reaches the heartbeat now; a state
        e = Stopping()                     #  line taken here was flagged as it was read, so it still counts)
        e.proc, e.served, e.never_served = proc, None, proven_later
        raise e
    _kill_group(proc)
    reader.join(owned.DRAIN_S)  # (the group killed, its output ends; one that escaped the group is left to its reader)
    if not reader.is_alive():
        proc.stdout.close()
    if stopped:
        from sbgpu_agent.lifecycle import Stopping
        e = Stopping()
    else:
        e = HostError("host_failed")
    if not proven():
        # (the host has exited, by the stop or as the start failed, and never-served isn't proven: it said its state,
        # or its reader may still hold a line.  Its stop is the served one, with its final save (failed, the host
        # gone: held), never "never served")
        e.proc, e.served, e.never_served = proc, True, proven_later
    raise e


def never_served_proven(reader, lines, state_seen, eof, on_restoring=None):
    """THE never-served decision (@sagebrush's ruling: every path that may answer "never served" asks this, and
    nothing else may): true only once the host's output reader has finished (a bounded join first), the sticky
    state flag was never set, and no state line is left in the start's queue; and `eof`: the reader read the output
    to its end (a read error leaves a state line possibly unread: unknown).  Anything else is served or unknown:
    saved, or held.  The queue's lines are taken here: a restore's line still goes to `on_restoring` (its snapshot is
    the never-served answer's), a state line means it served."""
    reader.join(owned.DRAIN_S)
    state_queued = _take_queued(lines, on_restoring)
    return not reader.is_alive() and eof.is_set() and not state_seen.is_set() and not state_queued


def _take_queued(lines, on_restoring):
    """The start's lines read but not yet taken: each restore line goes to `on_restoring`; returns whether one was
    the host's state line."""
    state = False
    while True:
        try:
            _, line = lines.get_nowait()
        except queue.Empty:
            return state
        if not isinstance(line, str):
            continue
        if run_status(line) == "up":
            state = True
        if on_restoring is not None and hoststop.restore_save(line) is not None:
            on_restoring(line)


def _exited(proc):
    """Whether the process has ended, without reaping it (main.serve's watcher waits on it later)."""
    if proc.returncode is not None:
        return True
    try:
        return os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
    except ChildProcessError:
        return True


RESTORE_REFRESH_S = 300  # (the restore credential is written again while the key is awaited, this long before it ends)


def launcher(control, incarnation, machine, enrolled_fleet, machine_id=write_machine_id, host_json=write_host_json, do_pair=pair,
             do_run=run, hooks=None, restore_credential=None, wall=time.time, restored=None,
             first_docs=homeprep.first_start_docs, local_notice=None):
    """The life cycle's member service (Lifecycle(provision=...)): the machine id, host.json, the pairing (when the
    member has a fleet), then the host.  Returns (the host's process, None).  A pairing that fails stops the start
    (HostError pairing_failed): the pod would serve no one; so does a fleet that isn't one (HostError fleet), never a
    silent start unpaired.  `restored` (a dict) gets the snapshot the host's restore names ("snapshot"): a stop
    before the host served answers with it (#258, Lifecycle's never-served stop)."""

    def report(code=None, fp=None, expires=None, paired=False):
        control.pairing(incarnation, code, fp, expires, paired=paired)

    def start(member, fetch_token, report_remote, gate=None, processes=None):
        g = gate or prov.MemberGate()
        with g.handoff():
            fleet = fleet_of(enrolled_fleet)
            machine_id(machine)
            host_json(member)
            if fleet is not None and not do_pair(member, fleet, report):
                raise HostError("pairing_failed")
            expires, point = [None], []
            if restore_credential is not None:
                expires[0] = restore_credential(member)  # (the host reads it at its start, then deletes it)
                point.extend(getattr(restore_credential, "point", ())[:1])
            kw = {"guard": lambda: unless_stopping(g), "stopping": lambda: g.closing}
            hook = (hooks or {}).get("restore")

            def on_restoring(line):
                if hook is not None:
                    hook(line)
                if point and restored_mismatch(line, point[0]):
                    # (the host restored another snapshot than control's point, or none: refused, and never kept as
                    # the restored one, so no stop can name it)
                    return False
                snap = restored_snapshot(line)
                if snap is not None and restored is not None:
                    restored["snapshot"] = snap
                saved = restored_local_saved(line)
                if saved is not None:
                    # (the restore moved a real ~/local aside: the banner says where it went.  A notice that can't be
                    #  written never fails the start: the folder itself is safe and saved)
                    try:
                        (local_notice or write_local_notice)(saved)
                    except Exception:
                        pass
                # (waiting for the student's key has no limit, a credential has: while the key is awaited, one about
                # to end is written again, so the restore's first read after the key has a live one)
                if restore_credential is not None and hoststop.restore_save(line)[0] == "awaiting_key" and \
                        expires[0] is not None and wall() >= expires[0] - RESTORE_REFRESH_S:
                    try:
                        expires[0] = restore_credential(member)
                    except HostError:
                        pass  # (control refused: the host's own restore fails on the ended one, and the start with it)
            if hook is not None or restore_credential is not None or restored is not None:
                kw["on_restoring"] = on_restoring
            try:
                if point and point[0] is None:
                    # (control's own record says the member area has no snapshot: the machine's first start, the only
                    #  one that writes the default ~/AGENTS.md (layout C; sec2's F1).  Never inferred on the pod:
                    #  without control's point, nothing is written.  Inside the try: a failure here still removes the
                    #  restore credential (Codex at 6332a2a, 1))
                    first_docs(member)
                return do_run(member, **kw), None
            finally:
                if restore_credential is not None:
                    hoststop._unlink(hoststop.RESTORE_CREDENTIAL)  # (never left behind, whatever the start did)
    return start


ENGINE_SNAPSHOT = hoststop.ENGINE_SNAPSHOT


def restored_local_saved(line):
    """The name a {"v":1,"restored":{...,"local_saved":NAME}} line gives the member's old ~/local (sagebrush-agent
    #405: a real ~/local in the restored snapshot, moved aside so the save's exclude can't drop it), or None."""
    try:
        o = json.loads(line)
    except ValueError:
        return None
    r = o.get("restored") if _v1(o) else None
    name = r.get("local_saved") if isinstance(r, dict) else None
    return name if isinstance(name, str) and LOCAL_SAVED.fullmatch(name) else None


def write_local_notice(name):
    """/etc/sagebrush/NOTICE: the banner's line for a ~/local the host's restore moved aside."""
    homeprep.write_notice(homeprep.ETC_ROOT, homeprep.LOCAL_RENAMED % name)


def restored_snapshot(line):
    """The engine snapshot a {"v":1,"restored":{"snapshot":...}} line names, or None."""
    try:
        o = json.loads(line)
    except ValueError:
        return None
    r = o.get("restored") if _v1(o) else None
    snap = r.get("snapshot") if isinstance(r, dict) else None
    return snap if isinstance(snap, str) and ENGINE_SNAPSHOT.fullmatch(snap) else None


def final_save(result, may_save, at_ms):
    """The stop's result as the final save's status, in control's contract (commands.ts parse; the heartbeat the
    same): saved is idle with its snapshot and time; anything else is failed with control's word (SaveFailure):
    hoststop.CONTROL_WORDS for the host's own, "deadline" for a save cut at its ceiling, "credentials" when control
    gave no final credential, NOT_SAVED when no save was claimed or none was made.  A host that served and then says
    saved:null fails too (#258's ruling: with its key held it always makes a snapshot, so a served host never skips
    its save); a host that never served is Lifecycle's NEVER_SERVED, never this."""
    def failed(word):
        return {"state": "failed", "lastSavedAt": None, "progress": None, "error": word, "snapshotId": None}
    state = result.get("state")
    if state == "saved":
        snap = result.get("record", {}).get("snapshot")
        if isinstance(snap, str) and ENGINE_SNAPSHOT.fullmatch(snap):
            return {"state": "idle", "lastSavedAt": iso_ms(at_ms), "progress": None, "error": None, "snapshotId": snap}
        return failed(NOT_SAVED)  # (a snapshot control can't name: never reported as the latest)
    if may_save and not result.get("attempted"):
        return failed(NO_CREDENTIAL)
    if state == "cut":
        return failed(SAVE_CUT)
    if state == "failed":
        return failed(hoststop.CONTROL_WORDS.get(result.get("word"), NOT_SAVED))
    return failed(NOT_SAVED)


NOT_SAVED = "unreadable"  # (SaveFailure words: no save made; a save cut at its ceiling; no final credential)
SAVE_CUT = "deadline"
NO_CREDENTIAL = "credentials"


def host_stopper(control, incarnation, hooks=None, now_ms=None, check=None, stop=None, last_final=None):
    """For the life cycle (Lifecycle(host_stop=...)): the host's stop with its final save.  With `may_save`, control's
    purpose-"final" credential (checked) goes to the host, the deadline the earlier of the stop's hour and the
    credential's expiry less a minute; without it, or if control refuses, the host gets none and saves nothing.
    Its progress and result reach the heartbeat (hooks["save"]) as the save's state; the result carries the final
    save's status ("save", final_save) for the commands that wait for it.  A stop that raises once the credential
    is handed over (the stop file unwritable, say) is a failed save, attempted: the pod is held as for any other."""
    from sbgpu_agent import s3
    now_ms = now_ms or (lambda: int(time.time() * 1000))
    check = check or s3.credentials
    stop = stop or hoststop.stop_and_save

    def report(state, progress=None, error=None, snapshot_id=None, last_saved_at=None):
        cb = (hooks or {}).get("save")
        if cb is not None:
            cb(state, progress, error, snapshot_id, last_saved_at)

    def run_stop(daemon, member, may_save):
        started = now_ms()
        deadline = started + prov.FINAL_SAVE_MAX_SECONDS * 1000
        cred = None
        if may_save:
            try:
                answer = control.storage_credentials(incarnation, "final")
                c = check(answer, "final")
                expires = getattr(c, "expires_at", None)
                if expires is not None:
                    deadline = min(deadline, int(expires * 1000) - 60_000)
                cred = answer
                if last_final is not None and expires is not None:  # (#280: a held save reuses it while it lives)
                    last_final.update(answer=answer, expires_ms=int(expires * 1000))
            except Exception:
                cred = None  # (no credential: the host has nothing to save with, and says so)
        if cred is None:
            deadline = started + prov.STOP_GRACE_S * 1000  # (no save: the host's stop is as any service's, not an hour)
        else:
            report("saving", {"bytesDone": 0, "bytesTotal": None})
        try:
            result = stop(daemon, member, cred, deadline,
                          on_progress=lambda done, stalled: report("saving", {"bytesDone": done, "bytesTotal": None}))
        except Exception:
            result = {"state": "failed", "word": "error"}  # (the stop broke off: whatever the host did is unknown)
        result = dict(result, attempted=cred is not None)  # (a save was given its credential: unsaved means held)
        save = final_save(result, may_save, now_ms())
        result["save"] = save
        report(save["state"], None, save["error"], save["snapshotId"], save["lastSavedAt"])
        return result
    return run_stop


def save_once(member, credential, deadline_at_ms, popen=owned.Popen, switch=True, agent=AGENT, now_ms=None,
              clock=time.monotonic, grace=prov.STOP_GRACE_S, on_progress=None, stop_path=hoststop.STOP_FILE,
              credential_path=hoststop.SAVE_CREDENTIAL):
    """One held save (#280): `sagebrush-agent host --user save`, the host's save without its serve loop, run as the
    member in its own session, after the host has stopped and while the pod is held.  The same handoff as the
    stop's (the stop file with `deadline_at_ms`, the purpose-"final" `credential`, both written fresh: the run takes
    them on every path), and the same save lines, read with the stop's reader up to the same ceiling (the deadline
    plus `grace`); past it the run's group is killed and the save is "cut".  It never serves the member.  Its
    refusals (exit 3: another run or host holds the lock, the lock lost, containment unproven) and its no_key and
    not_restored are failed results like any other; a run that couldn't start is failed "error".  Returns the
    stop's result shape; the credential file never outlives the run."""
    now_ms = now_ms or (lambda: int(time.time() * 1000))
    proc = None
    try:
        hoststop.write_credential(member, credential, path=credential_path)
        hoststop.write_stop_file(member, deadline_at_ms, path=stop_path)
        started = clock()
        sc = hoststop.SaveClock(started, started + max(0, deadline_at_ms - now_ms()) / 1000 + grace)
        try:
            proc = popen([agent, "host", "--user", "save"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         **as_host(member, switch))
        except (OSError, subprocess.SubprocessError, ValueError):
            return {"state": "failed", "word": "error"}
        proc.save_lines = queue.Queue()

        def drain():
            long = False  # (inside a line past LINE_MAX: the rest of it is never a record of its own)
            try:
                for raw in iter(lambda: proc.stdout.readline(LINE_MAX + 1), b""):
                    if long:
                        long = not raw.endswith(b"\n")
                        continue
                    if len(raw) > LINE_MAX and not raw.endswith(b"\n"):
                        long = True
                        continue
                    line = raw.decode("utf-8", "replace").rstrip("\n")
                    if hoststop.save_line(line) is not None:
                        proc.save_lines.put(line)
            except (OSError, ValueError):
                pass
            finally:
                proc.save_lines.put(None)
        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        result = hoststop.read_save(proc, sc, clock, on_progress)
        if result is None:
            result = {"state": "cut", "done_bytes": sc.done}
        else:
            prov._exited(proc.pid, max(0.0, min(grace, sc.ceiling - clock())))  # (its own end, within the ceiling)
        _end_run(proc, reader)
        if result["state"] == "saved" and proc.returncode != 0:
            # (the host's protocol: a save is done only with exit 0; a saved line then exit 4, or a run that didn't
            # end by its ceiling and was killed, is no proof the save stands: failed, the pod held)
            result = {"state": "failed", "word": "error"}
        return result
    finally:
        try:
            if proc is not None and proc.returncode is None:
                _end_run(proc, None)
        finally:
            hoststop._unlink(credential_path)  # (read once by the run; never left behind, whatever happened)


def _end_run(proc, reader):
    """A held save's run ended: SIGKILL its whole group at once while the leader is unreaped (its group id is still
    the run's; at the ceiling, never a grace first), then reaped.  Its output is closed only once its reader has
    finished: a pipe a descendant still holds would block the close (the reader is left to it)."""
    if proc.returncode is None:
        prov._killpg(proc.pid, signal.SIGKILL)
        try:
            proc.wait(2)
        except subprocess.TimeoutExpired:
            pass
    if reader is not None:
        reader.join(owned.DRAIN_S)
    if proc.stdout is not None and (reader is None or not reader.is_alive()) and proc.returncode is not None:
        try:
            proc.stdout.close()
        except (OSError, ValueError):
            pass


RENEW_WITHIN_MS = 90_000  # (control's: a new credential only once the live one has this little left (storage.ts))


def held_saver(control, incarnation, hooks=None, now_ms=None, check=None, save=save_once, last_final=None):
    """For a held pod (#280; main.serve's hold): one held save per new save command.  A purpose-"final" credential:
    the live one (the stop's, or a held save's: `last_final`) while it has more than RENEW_WITHIN_MS left, as
    control mints no new one before that; else a new one from control (it mints one while the machine is held),
    checked.  The deadline is the earlier of the stop's hour and the credential's end less a minute, measured once
    the answer is in: past it, no run.  `may_run()` false (the hold has ended: a stop or revoke) means no run.  Then
    `save` (save_once) as the member.  Its progress and
    result reach the heartbeat (hooks["save"]); returns the result as the stop's, with "save" (final_save) for the
    command's answer.  A refused or malformed credential is failed "credentials", with no run: the hold goes on."""
    from sbgpu_agent import s3
    now_ms = now_ms or (lambda: int(time.time() * 1000))
    check = check or s3.credentials

    def report(state, progress=None, error=None, snapshot_id=None, last_saved_at=None):
        cb = (hooks or {}).get("save")
        if cb is not None:
            cb(state, progress, error, snapshot_id, last_saved_at)

    live = last_final if last_final is not None else {}

    def held_save(member, may_run=lambda: True):
        answer, expires_ms = None, None
        if live.get("expires_ms", 0) - now_ms() > RENEW_WITHIN_MS:
            answer, expires_ms = live["answer"], live["expires_ms"]
        else:
            try:
                fresh = control.storage_credentials(incarnation, "final")
                c = check(fresh, "final")
                expires = getattr(c, "expires_at", None)
                if expires is not None:
                    answer, expires_ms = fresh, int(expires * 1000)
                    live.update(answer=answer, expires_ms=expires_ms)
            except Exception:
                answer = None
        now = now_ms()  # (after the answer: a slow one leaves less time, and may leave none)
        deadline = None if answer is None else min(now + prov.FINAL_SAVE_MAX_SECONDS * 1000, expires_ms - 60_000)
        if answer is None or deadline <= now or not may_run():
            result = {"state": "failed", "word": "credentials", "attempted": False}
        else:
            report("saving", {"bytesDone": 0, "bytesTotal": None})
            try:
                result = save(member, answer, deadline,
                              on_progress=lambda done, stalled: report("saving", {"bytesDone": done, "bytesTotal": None}))
            except Exception:
                result = {"state": "failed", "word": "error"}  # (the run broke off: whatever it did is unknown)
            result = dict(result, attempted=True)
        save_status = final_save(result, True, now_ms())
        result["save"] = save_status
        report(save_status["state"], None, save_status["error"], save_status["snapshotId"], save_status["lastSavedAt"])
        return result
    return held_save


def restored_mismatch(line, point):
    """Whether a restored line disagrees with control's restore point: restored:null (no snapshot) or another
    snapshot where `point` is one, or a snapshot where `point` is None.  Any other line: False."""
    try:
        o = json.loads(line)
    except ValueError:
        return False
    if not _v1(o) or "restored" not in o:
        return False
    r = o["restored"]
    snap = r.get("snapshot") if isinstance(r, dict) else None
    return snap != point


def restore_point(answer):
    """Control's restore point (@sbgpu/api AgentRestorePointResponse, exactly {"snapshotId"}) as the snapshot the
    host restores: the engine's 64-hex id, or None for a home never saved.  Anything else (control's own snp_ id
    included: the host restores by the engine's id) is ValueError: the start fails, never the newest snapshot."""
    if not isinstance(answer, dict) or set(answer) != {"snapshotId"}:
        raise ValueError("restore point")
    snap = answer["snapshotId"]
    if snap is None or (isinstance(snap, str) and ENGINE_SNAPSHOT.fullmatch(snap)):
        return snap
    raise ValueError("restore point")


def restore_credential_writer(control, incarnation, path=None, check=None):
    """For the launcher: control's purpose-"restore" credential, checked, written for the host (hoststop's file)
    with the snapshot to restore, control's restore point (asked once a start; a credential written again while
    the key is awaited names the same).  A refusal or a malformed answer fails the start (HostError
    restore_credential, or restore_point): the host must never start a restore it can't finish, restore another
    snapshot than the one control recorded, nor an empty home where a saved one exists."""
    from sbgpu_agent import s3
    check = check or s3.credentials
    point = []

    def write(member):
        """Returns the credential's end (epoch seconds), or None if it doesn't say."""
        if not point:
            try:
                point.append(restore_point(control.restore_point(incarnation)))
            except Exception:
                raise HostError("restore_point")
        try:
            answer = control.storage_credentials(incarnation, "restore")
            c = check(answer, "restore")
            hoststop.write_credential(member, answer, path=path or hoststop.RESTORE_CREDENTIAL, snapshot=point[0])
        except Exception:
            raise HostError("restore_credential")
        return getattr(c, "expires_at", None)
    write.point = point  # (the launcher's: the restore line must name this one)
    return write


@contextlib.contextmanager
def unless_stopping(gate):
    """The host's start, held against the stop: a stop that began before it is Stopping (the host never starts);
    one that begins during it waits for the start to finish, then ends the host as the life cycle's stop does."""
    from sbgpu_agent.lifecycle import Stopping
    with gate.unless_closing() as open_:
        if not open_:
            raise Stopping()
        yield


def is_origin(x):
    """@sbgpu/api isServiceOrigin's shape: a string equal to its own https origin."""
    m = ORIGIN_RE.fullmatch(x) if isinstance(x, str) and len(x) <= ORIGIN_MAX else None
    if m is None or (m.group(3) is not None and (int(m.group(3)) > 65535 or m.group(3) == "443")):
        return False
    if m.group(2) is not None:
        try:
            return url_ipv6(ipaddress.IPv6Address(m.group(2))) == m.group(2)
        except ValueError:
            return False
    host = m.group(1)
    if ends_in_a_number(host):  # (URL parses it as IPv4 and writes it as a dotted quad: only that spelling is an origin)
        parts = host.split(".")
        return len(parts) == 4 and all(DECIMAL_OCTET_RE.fullmatch(p) and int(p) <= 255 for p in parts)
    return True


def ends_in_a_number(host):
    """The URL standard's "ends in a number" test: the last label (after one trailing dot) is all digits, or 0x and
    hex digits.  Such a host is parsed as IPv4, whatever its other labels are."""
    parts = host.split(".")
    if parts[-1] == "":
        if len(parts) == 1:
            return False
        parts.pop()
    last = parts[-1]
    if last != "" and last.isascii() and last.isdigit():
        return True
    return HEX_NUMBER_RE.fullmatch(last) is not None


def url_ipv6(addr):
    """An IPv6 address as URL writes it: eight hex pieces, the first longest run of two or more zero pieces as "::"
    (an IPv4-mapped one in hex too, unlike Python's own)."""
    h = [int.from_bytes(addr.packed[i:i + 2], "big") for i in range(0, 16, 2)]
    best, start = (0, -1), None
    for i, v in enumerate(h + [1]):
        if v == 0 and start is None:
            start = i
        elif v != 0 and start is not None:
            if i - start > best[0]:
                best = (i - start, start)
            start = None
    if best[0] < 2:
        return ":".join("%x" % v for v in h)
    n, i = best
    return ":".join("%x" % v for v in h[:i]) + "::" + ":".join("%x" % v for v in h[i + n:])


def fleet_of(f):
    """The enroll answer's fleet, checked (@sbgpu/api isFleet): None for none (null or absent); one that isn't a
    fleet is HostError("fleet")."""
    if f is None:
        return None
    if (isinstance(f, dict) and sorted(f) == ["fingerprint", "serviceOrigin"]
            and isinstance(f["fingerprint"], str) and FINGERPRINT_RE.fullmatch(f["fingerprint"])
            and is_origin(f["serviceOrigin"])):
        return {"fingerprint": f["fingerprint"], "serviceOrigin": f["serviceOrigin"]}
    raise HostError("fleet")


DONE = {"state": "done", "step": "install", "error": None, "detail": None}
PINS_BAD = {"state": "failed", "step": "preflight", "error": "preflight", "detail": None}


def _usable(path):
    """A host command that can run: a regular file (through any link) the agent may execute.  Anything else is no host,
    and the install runs (Codex backlog at b82343e)."""
    return os.path.isfile(path) and os.access(path, os.X_OK)


def bun_installed(bun=hostinstall.BUN):
    """Whether the install's bun is there (the same rule as host.json's terminal_bun: a regular executable file)."""
    return bool(bun_config(bun))


def boot_install(hooks, exists=_usable, install=None, load=None, err=None, stopping=lambda: False, ready=None, envcheck=None,
                 bun_ready=None, current=None):
    """The host installed at boot from a provider's stock image (William, Dec 4; plan step c wired): the life cycle's
    first step, after enroll and before the member exists (sec2's B4).  An image that already holds the host (today's
    CI image) installs nothing and reports no `setup`.  Otherwise hostinstall installs Node, the pod bundle and its
    engine from pins.json, each step reported as the heartbeat's `setup` (hooks["setup"]); the end is reported as
    done, or as failed with its closed words, which is flushed to control (hooks["setup_flush"]) before the start
    fails.  A stop (`stopping()`) ends the install at its next step or downloaded chunk, and no member is made after
    it: Stopping (Codex at b82343e, 1).  Returns the steps' timings, or None when nothing was installed."""
    from sbgpu_agent.lifecycle import Stopping
    # (the provider's stock image first: what our own image used to guarantee, checked in code (William, Dec 7). A
    #  lack fails the start with its word, flushed to control, before anything is installed or any member made)
    why = (envcheck or hostinstall.environment_problem)()
    if why is not None:
        failed = hostinstall.InstallError("preflight", "preflight", why)
        (hooks.get("setup") or (lambda setup: None))(failed.setup())
        (hooks.get("setup_flush") or (lambda: None))()
        raise failed
    host = not exists(AGENT)
    if not host:
        # (a host that is there but not from the pinned bundle (no mark, or another) is installed over: Codex final
        #  round on #883, an older host refuses the newer host.json keys)
        try:
            host = not (current or hostinstall.bundle_current)((load or pins.load)()["bundle"])
        except (pins.PinError, OSError, KeyError):
            pass  # (the pins themselves: the paths below report them)
    need = {"wheel": True, "bun": True}  # (with the host to install, every pinned piece goes)
    if not host:
        # (the host is there; a v3 pin's wheel is still installed unless the venv already holds it: an earlier start
        #  whose wheel failed after the host's link, or an image with the host (Codex final round at bb69072, 2)); and a
        #  pinned bun unless it is installed (Codex final round on #881, 1)
        try:
            p = (load or pins.load)()
        except (pins.PinError, OSError):
            return None
        need = {"wheel": "wheel" in p and not (ready or hostinstall.wheel_ready)(p["wheel"]),
                "bun": "bun" in p and not (bun_ready or bun_installed)()}
        if not (need["wheel"] or need["bun"]):
            return None
    to_control = hooks.get("setup") or (lambda setup: None)
    flush = hooks.get("setup_flush") or (lambda: None)

    def report(setup):
        if stopping():
            raise Stopping()
        to_control(setup)
    try:
        p = (load or pins.load)()
    except (pins.PinError, OSError):  # (unreadable or absent too, not only malformed: Codex at b82343e, 3)
        to_control(dict(PINS_BAD))
        flush()
        raise hostinstall.InstallError("preflight", "preflight")
    get = lambda url, dest, cap: hostinstall.fetch(url, dest, cap, stopping=stopping)  # noqa: E731
    try:
        timings = (install or hostinstall.install)({k: p[k] for k in ("node", "bundle", "engine", "wheel", "bun")
                                                    if k in p and need.get(k, True)}, report=report,
                                                   get=get, stopping=stopping,
                                                   **({} if host else {"host": False}))
    except hostinstall.InstallError as e:
        to_control(e.setup())
        flush()
        raise
    except hostinstall.Stopped:
        raise Stopping()
    if stopping():
        raise Stopping()
    to_control(dict(DONE))
    if err is not None:  # (B7/B8: the steps' timings, numbers only)
        err("Host install: %s\n" % " ".join("%s=%.3fs" % (k, v) for k, v in timings.items() if v is not None))
    return timings


def member_after_install(hooks, gate):
    """The life cycle's first step: the host installed if the image lacks it, then the member and layout C's home,
    each only while no stop has begun (Codex final round at 7e43e92, 3).  The gate's lock is never held across them:
    begin_stop() runs on the event loop and never waits for useradd or the home's walk (Codex final round at 253a1f2,
    5, and at 150f023, 1).  A stop that begins during either is the start's to notice next (Lifecycle.start), as
    before the install."""
    from sbgpu_agent.lifecycle import Stopping
    boot_install(hooks, err=sys.stderr.write, stopping=lambda: gate().closing)
    if gate().closing:
        raise Stopping()
    member = prov.ensure_member(name=MEMBER)
    if gate().closing:
        raise Stopping()
    return homeprep.prepare(member)


def host_lifecycle(control, enrolled, lifecycle=None):
    """main.start's life cycle in container mode: the image's user as the member, the agent host as their service,
    the fleet from the enroll answer."""
    from sbgpu_agent.lifecycle import Lifecycle
    hooks = {}  # (main.start sets "restore": the host's restore lines, to the heartbeat)
    last_final = {}  # (the live final credential, the stop's or a held save's: a held save reuses it (#280))
    restored = {}  # (the snapshot the host's restore named: a never-served stop's answer)
    # (the host installed if the image lacks it, then the member, then layout C's local directories and links in their
    #  home, all before the host starts: DESIGN.md 5.0)
    life = (lifecycle or Lifecycle)(control, enrolled["incarnation"],
                                    ensure_member=lambda: member_after_install(hooks, lambda: life.gate),
                                    host_stop=host_stopper(control, enrolled["incarnation"], hooks=hooks,
                                                           last_final=last_final),
                                    provision=launcher(control, enrolled["incarnation"], enrolled["machineId"],
                                                       enrolled.get("fleet"), hooks=hooks, restored=restored,
                                                       host_json=functools.partial(
                                                           write_host_json,
                                                           candidates=way_in_candidates(enrolled.get("candidates"))),
                                                       do_pair=functools.partial(
                                                           pair, name=host_name(enrolled.get("hostName"))),
                                                       restore_credential=restore_credential_writer(
                                                           control, enrolled["incarnation"])))
    try:
        life.hooks = hooks
        life.restored = restored
        life.held_save = held_saver(control, enrolled["incarnation"], hooks=hooks,  # (#280: main.serve's hold)
                                    last_final=last_final)
    except AttributeError:
        pass
    return life
