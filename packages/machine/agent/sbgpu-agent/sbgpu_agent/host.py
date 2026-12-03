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
4. `sagebrush-agent host --user run` as the member, in its own session, its output drained.

The stop (the host's save and its deadline) is the next part; until then the life cycle's stop ends the host as it
ends any member service."""

import hashlib
import json
import os
import re
import secrets
import select
import signal
import subprocess
import threading
import time

from sbgpu_agent import owned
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
ORIGIN_RE = re.compile(r"https://[A-Za-z0-9.-]+(:[0-9]{1,5})?")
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


def write_host_json(member, state_dir=STATE_DIR):
    """host.json, fresh at each start, the member's and theirs alone (0600), as the host's reader requires; the
    state directory the member's, 0700."""
    os.makedirs(state_dir, mode=0o700, exist_ok=True)
    os.chown(state_dir, member.uid, member.gid)
    os.chmod(state_dir, 0o700)
    _write_atomic(os.path.join(state_dir, "host.json"), json.dumps({"listen": LISTEN}).encode(), 0o600,
                  member.uid, member.gid)


def iso_ms(ms):
    """Epoch milliseconds as @sbgpu/api's IsoTime (JavaScript's toISOString)."""
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ms // 1000)) + ".%03dZ" % (ms % 1000)


def pairing_line(line, now_ms):
    """The command's code line, checked: (code, host fingerprint, expiry as IsoTime held to an hour from now), or
    None for any other line."""
    try:
        o = json.loads(line)
    except ValueError:
        return None
    p = o.get("pairing") if isinstance(o, dict) and o.get("v") == 1 else None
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
    return isinstance(o, dict) and o == {"v": 1, "paired": True}


def write_motd(fingerprint, path=MOTD):
    _write_atomic(path, ("This machine's host fingerprint: %s\n" % fingerprint).encode(), 0o644)


def _kill_group(proc):
    if proc.returncode is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    proc.wait()


def pair(member, fleet, report, popen=owned.Popen, switch=True, clock=time.monotonic, now_ms=None,
         deadline_s=PAIR_DEADLINE_S, motd=write_motd, agent=AGENT):
    """Pair the host with the member's fleet.  `report(code, fingerprint, expires_at)` relays a code;
    `report(paired=True)` reports the host paired.  True once paired; False if the command ended without pairing or
    its deadline passed (its whole process group is then killed).  Its stdout is read until it exits."""
    now_ms = now_ms or (lambda: int(time.time() * 1000))
    argv = [agent, "host", "--user", "pair", "--no-tty", "--fleet", fleet["fingerprint"],
            "--service", fleet["serviceOrigin"]]
    try:
        proc = popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **as_host(member, switch))
    except (OSError, subprocess.SubprocessError, ValueError):
        return False
    end, buf, paired = clock() + deadline_s, b"", False
    try:
        while True:
            left = end - clock()
            if left <= 0:
                _kill_group(proc)
                return False
            r, _, _ = select.select([proc.stdout], [], [], min(left, 1.0))
            if not r:
                continue
            chunk = os.read(proc.stdout.fileno(), 65536)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                line = raw.decode("utf-8", "replace")
                code = pairing_line(line, now_ms())
                if code is not None:
                    report(*code)
                    motd(code[1])
                elif is_paired_line(line):
                    paired = True
            if len(buf) > LINE_MAX:
                _kill_group(proc)
                return False
        left = end - clock()
        try:
            code = proc.wait(max(0.0, left))
        except subprocess.TimeoutExpired:
            _kill_group(proc)
            return False
    finally:
        if proc.returncode is None:
            _kill_group(proc)
        proc.stdout.close()
    if paired and code == 0:
        report(paired=True)
        return True
    return False


def run(member, popen=owned.Popen, switch=True, agent=AGENT):
    """`sagebrush-agent host --user run` as the member, its own session; its stdout drained by a thread that keeps
    the last line (the stop reads the host's lines from there)."""
    proc = popen([agent, "host", "--user", "run"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                 **as_host(member, switch))
    proc.last_line = None

    def drain():
        for raw in iter(lambda: proc.stdout.readline(LINE_MAX + 1), b""):
            proc.last_line = raw.decode("utf-8", "replace").rstrip("\n")
    threading.Thread(target=drain, daemon=True).start()
    return proc


def launcher(control, incarnation, machine, fleet, machine_id=write_machine_id, host_json=write_host_json, do_pair=pair,
             do_run=run):
    """The life cycle's member service (Lifecycle(provision=...)): the machine id, host.json, the pairing (when the
    member has a fleet), then the host.  Returns (the host's process, None).  A pairing that fails stops the start
    (HostError pairing_failed): the pod would serve no one."""

    def report(code=None, fp=None, expires=None, paired=False):
        control.pairing(incarnation, code, fp, expires, paired=paired)

    def start(member, fetch_token, report_remote, gate=None, processes=None):
        with (gate or prov.MemberGate()).handoff():
            machine_id(machine)
            host_json(member)
            if fleet is not None and not do_pair(member, fleet, report):
                raise HostError("pairing_failed")
            return do_run(member), None
    return start


def fleet_of(enrolled):
    """The enroll answer's fleet, checked (@sbgpu/api isFleet), or None."""
    f = enrolled.get("fleet")
    if (isinstance(f, dict) and sorted(f) == ["fingerprint", "serviceOrigin"]
            and isinstance(f["fingerprint"], str) and FINGERPRINT_RE.fullmatch(f["fingerprint"])
            and isinstance(f["serviceOrigin"], str) and ORIGIN_RE.fullmatch(f["serviceOrigin"])):
        return {"fingerprint": f["fingerprint"], "serviceOrigin": f["serviceOrigin"]}
    return None


def host_lifecycle(control, enrolled, lifecycle=None):
    """main.start's life cycle in container mode: the image's user as the member, the agent host as their service,
    the fleet from the enroll answer."""
    from sbgpu_agent.lifecycle import Lifecycle
    return (lifecycle or Lifecycle)(control, enrolled["incarnation"], ensure_member=lambda: prov.ensure_member(name=MEMBER),
                                    provision=launcher(control, enrolled["incarnation"], enrolled["machineId"],
                                                                       fleet_of(enrolled)))
