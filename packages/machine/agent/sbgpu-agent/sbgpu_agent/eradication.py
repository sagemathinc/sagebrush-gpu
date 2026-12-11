"""The agent's checks before any access (DESIGN.md section 1.4): that the provider's injected API key can't have
reached anything the member will run.  The launcher replaced the environment; these checks confirm it, from the
agent itself, before enroll.  Any failed or uncertain check means abort: no relay, terminal, Jupyter or setup.

The agent never sees the key's value (the launcher's exec dropped it), so it checks names and places only.  Searching
for the value itself is the paid probe's job (section 1.5).

It also checks that nobody can get in over ssh (SEC's ruling for the container path): no sshd process, no socket on
local port 22, and no authorized_keys or authorized_keys2 with anything in it under any passwd home, walked as the VM
gate walks them (vmgate.check_keys: no link followed, no mount crossed)."""

import hashlib
import json
import os
import re

from sbgpu_agent import vmgate

# The agent's environment is exactly ENV_FIXED plus any of ENV_COPY_ALLOWLIST (bootstrap.sh; boot.ts has the same
# lists, and a test checks all three agree).
ENV_FIXED = ("PATH", "HOME", "LANG", "SBGPU_PREFIX")
ENV_COPY_ALLOWLIST = (
    "LD_LIBRARY_PATH",
    "CUDA_HOME",
    "CUDA_VERSION",
    "NVIDIA_VISIBLE_DEVICES",
    "CUDA_VISIBLE_DEVICES",
    "NVIDIA_DRIVER_CAPABILITIES",
    "NVIDIA_REQUIRE_CUDA",
    "NV_CUDA_LIB_VERSION",
    "PYTORCH_VERSION",
    "TZ",
)
# The providers, each by its API key's variable name and the files that must not exist at all, from this fixed table
# only (sec2, Dec 9: boot.json names only the provider; an unknown one fails closed, at read_boot).  RunPod's start
# script dumps the whole environment into /etc/rp_environment.  Vast's key is CONTAINER_API_KEY (instance-scoped:
# gpu1's K5-K7); its files come from the C3 args-mode probe.
PROVIDERS = {
    "runpod": {"key_name": b"RUNPOD_API_KEY", "forbidden": ("/etc/rp_environment",)},
    "vast": {"key_name": b"CONTAINER_API_KEY", "forbidden": ()},
}
DEFAULT_PROVIDER = "runpod"  # (boot.json from a launcher older than the provider table names none: RunPod's)
# Files (and directories of files) that may exist but must not mention the key.
SCANNED_FILES = ("/etc/environment", "/root/.bashrc", "/root/.profile", "/etc/bash.bashrc", "/etc/profile")
SCANNED_DIRS = ("/etc/profile.d",)
SCAN_MAX = 1024 * 1024  # bytes read per file; a bigger file is a failed check (doubt)

# Reasons the control plane accepts at abort: a fixed list, never free text from the machine.
REASONS = ("env-not-clean", "extra-process", "key-file", "ssh-access", "other")
COMM_MAX = 64  # (a comm is at most 16 bytes; more is a malformed /proc)


def _env_names(environ_bytes):
    names = []
    for entry in environ_bytes.split(b"\0"):
        if entry:
            names.append(entry.split(b"=", 1)[0].decode("utf-8", "replace"))
    return names


def check_env(proc, pid):
    """The process's own environment, as the kernel shows it: every fixed name, and nothing outside the lists."""
    with open("%s/%d/environ" % (proc, pid), "rb") as f:
        names = _env_names(f.read(SCAN_MAX + 1))
    allowed = set(ENV_FIXED) | set(ENV_COPY_ALLOWLIST)
    if len(names) != len(set(names)):
        return False
    return set(ENV_FIXED) <= set(names) and set(names) <= allowed


# (the one PID 1 a container may have above the agent (SEC A1-A6, Dec 8): RunPod runs every container with Docker's
#  --init, so PID 1 is docker-init and the launcher's sh (exec'd into the agent) its only child.  Allowed only by its
#  exact path AND the sha256 of its bytes (read through /proc/1/exe), from this constant list: never env or config; an
#  addition is a reviewed change.  The bytes are hashed streamed, capped, never stored or sent)
PID1_INIT_EXE = "/usr/sbin/docker-init"
PID1_INIT_SHA256 = (
    "ce40746f0d66b0e7dc97042cc9a597a251d460672d70ddac5c67da27b05e0c9d",  # (EU-RO-1, L4: gpu1's probe, Dec 8)
)
PID1_HASH_MAX = 8 << 20  # (bytes; a bigger PID 1 binary gets no allowance)
_pid1_samples = {}  # (proc -> PID 1's (word, path, sha, ident): one read serves the allowance and the diagnostic; run_checks clears it)


def _pid1_sample(proc):
    """PID 1 as (word, path, sha, ident): its DIAGNOSTIC_EXES word, its resolved path (None when unreadable), the
    sha256 of its bytes ("unknown" on any error, above PID1_HASH_MAX, or when PID 1 changed executables while read),
    and the hashed file's (device, inode) (None unless hashed).  The path and the bytes come from ONE open file
    (Codex, #828 final round): the path is that file's own (/proc/self/fd), and it must be the path /proc/1/exe named
    before the open.  Read once per run."""
    if proc in _pid1_samples:
        return _pid1_samples[proc]
    try:
        word, path = _exe_read(proc, 1)
    except FileNotFoundError:
        word, path = "unreadable", None
    sha, ident = "unknown", None
    if path is not None:
        try:
            sha, ident = _pid1_hash(proc, path)
        except Exception:
            sha, ident = "unknown", None
    _pid1_samples[proc] = (word, path, sha, ident)
    return _pid1_samples[proc]


def _pid1_hash(proc, path):
    """(sha256, (device, inode)) of the one file opened through /proc/1/exe, whose own path must be `path`.  At most
    PID1_HASH_MAX + 1 bytes are read.  Raises on any mismatch or error (the caller's "unknown")."""
    fd = os.open("%s/1/exe" % proc, os.O_RDONLY | os.O_CLOEXEC)
    try:
        if os.readlink("/proc/self/fd/%d" % fd) != path:
            raise ValueError("PID 1 changed executables between the path's read and the open")
        h, n = hashlib.sha256(), 0
        while True:
            chunk = os.read(fd, min(1 << 16, PID1_HASH_MAX + 1 - n))
            if not chunk:
                break
            n += len(chunk)
            if n > PID1_HASH_MAX:
                raise ValueError("too large")
            h.update(chunk)
        st = os.fstat(fd)
        return h.hexdigest(), (st.st_dev, st.st_ino)
    finally:
        os.close(fd)


def _pid1_unchanged(proc):
    """Whether PID 1 still runs the very file that was hashed: /proc/1/exe's (device, inode) now, against the
    sample's.  Checked after the whole scan (Codex, #828 final round)."""
    ident = _pid1_sample(proc)[3]
    try:
        now = os.stat("%s/1/exe" % proc)
    except OSError:
        return False
    return ident is not None and (now.st_dev, now.st_ino) == ident


def _pid1_allowed(proc):
    """A1: PID 1 is exactly PID1_INIT_EXE, by path and by the sha of its bytes, both from the one file read."""
    _, path, sha, _ = _pid1_sample(proc)
    return path == PID1_INIT_EXE and sha in PID1_INIT_SHA256


def _ppid(proc, n):
    """Process n's parent, from /proc/n/stat (the field after the comm's closing parenthesis and the state)."""
    with open("%s/%d/stat" % (proc, n), "rb") as f:
        rest = f.read(4096).rpartition(b")")[2].split()
    return int(rest[1])


def _descends(proc, n, ancestor):
    """Whether process n descends from `ancestor` (walking parents, at most 64 steps)."""
    for _ in range(64):
        n = _ppid(proc, n)
        if n == ancestor:
            return True
        if n <= 1:
            return False
    return False


def check_processes(proc, pid, container):
    """In container mode the agent is PID 1 and the only process (the launcher left nothing behind); or (SEC A1-A3)
    PID 1 is the pinned docker-init, the agent is its child and its only one, and every other process descends from the
    agent.  Anything else fails."""
    if container and pid != 1:
        # (PID 1 is hashed BEFORE the listing, so a process made while it was hashed is listed and walked; Codex, #828)
        if not _pid1_allowed(proc) or _ppid(proc, pid) != 1:
            return False
    others = [int(d) for d in os.listdir(proc) if d.isdigit() and int(d) != pid]
    if not container or pid == 1:
        return not others  # (as before: VM mode, or the agent is PID 1)
    for n in others:
        if n == 1:
            continue
        try:
            if not _descends(proc, n, pid):
                return False  # (a second child of PID 1, or anything outside the agent's tree)
        except FileNotFoundError:
            if os.path.lexists("%s/%d" % (proc, n)):
                return False  # (an ancestor exited during the walk and n lives on, reparented: fail closed; Codex, #828)
            continue  # (n itself exited while read)
    # (Codex, #828 final round: the scan is taken again after the walk and must be exactly the first, or it fails.  A
    #  process made during the walk (a second child of PID 1) is new; a process walked whose parent then exited, now
    #  PID 1's child, shows as that parent's absence.  And PID 1 must still run the very file that was hashed)
    if sorted(int(d) for d in os.listdir(proc) if d.isdigit() and int(d) != pid) != sorted(others):
        return False
    return _pid1_unchanged(proc)


def _scan(path, key_name):
    """True when the file is absent, or present, readable, small enough and without the key's name."""
    try:
        with open(path, "rb") as f:
            data = f.read(SCAN_MAX + 1)
    except FileNotFoundError:
        return True
    if len(data) > SCAN_MAX:
        return False
    return key_name not in data


def check_files(root, provider=DEFAULT_PROVIDER):
    row = PROVIDERS[provider]  # (a KeyError, for a provider off the table, is a failed check)
    key_name = row["key_name"]
    for path in row["forbidden"]:
        if os.path.lexists(root + path):
            return False
    for path in SCANNED_FILES:
        if not _scan(root + path, key_name):
            return False
    for d in SCANNED_DIRS:
        try:
            entries = sorted(os.listdir(root + d))
        except FileNotFoundError:
            continue
        for name in entries:
            p = root + d + "/" + name
            if os.path.isfile(p) and not _scan(p, key_name):
                return False
    return True


def _named(proc, pid):
    """Every other process's name and executable, {pid: {"comm", "exe"}}.  A process that exits while it is read is
    skipped; anything else unreadable raises (the check fails closed)."""
    out = {}
    for d in sorted(os.listdir(proc)):
        if not d.isdigit() or int(d) == pid:
            continue
        try:
            with open("%s/%s/comm" % (proc, d), "rb") as f:
                comm = f.read(COMM_MAX + 1)
        except FileNotFoundError:
            continue  # (it exited)
        if len(comm) > COMM_MAX:
            raise ValueError("comm")
        try:
            exe = os.readlink("%s/%s/exe" % (proc, d))
        except FileNotFoundError:
            exe = ""  # (exited, or a process without an executable)
        out[int(d)] = {"comm": comm.decode("utf-8", "replace").rstrip("\n"), "exe": exe}
    return out


def check_ssh(proc, root, pid, container=True):
    """No way in over ssh: no sshd (sshd, sshd-session or sshd-auth, by name or executable), no socket of any kind on
    local port 22, and every passwd home's authorized_keys and authorized_keys2 absent or an empty regular file."""
    if vmgate.sshd_running(_named(proc, pid)):
        return False
    if any(port == 22 for _, _, port, _ in vmgate.sockets(proc)):
        return False
    return not vmgate.check_keys(root or "/", proc, container=container)  # (the usrmerge rule: container mode only)


CHECKS = (
    ("env", "env-not-clean"),
    ("processes", "extra-process"),
    ("files", "key-file"),
    ("ssh", "ssh-access"),
)


# (the processes check's diagnostic, report only (SEC D1-D5, Dec 8): which executables run beside the agent, named only
#  from this closed list (resolved paths, as readlink(/proc/N/exe) gives them), else "unknown"; "unreadable" when the
#  link can't be read.  @sbgpu/api AGENT_DIAGNOSTIC_EXES is the same list: the agent's contract test pins this copy)
DIAGNOSTIC_EXES = (
    "/sbin/docker-init", "/usr/bin/docker-init", "/usr/sbin/docker-init", "/dev/init", "/sbin/tini", "/usr/bin/tini", "/usr/local/bin/tini",
    "/usr/bin/dumb-init", "/usr/local/bin/dumb-init", "/usr/bin/dash", "/bin/dash", "/usr/bin/bash", "/bin/bash", "/usr/bin/bash.real",
    "/usr/bin/env", "/usr/bin/python3.10", "/usr/bin/python3.11", "/usr/bin/python3.12", "/usr/bin/python3.13", "/usr/local/bin/python3",
    "/usr/local/bin/python3.12", "/usr/bin/sleep", "/usr/bin/tail", "/usr/bin/nvidia-smi", "/usr/sbin/sshd", "/usr/sbin/nginx",
    "/usr/bin/curl", "/usr/bin/tar", "/usr/bin/xz", "/usr/bin/sha256sum", "/usr/bin/flock", "/usr/bin/ttyd", "/usr/local/bin/ttyd",
    "/usr/sbin/cron", "/usr/bin/sudo", "unknown", "unreadable",
)
DIAGNOSTIC_MAX_OTHERS = 64
DIAGNOSTIC_MAX_EXES = 8


PID1_BASE_RE = re.compile(r"\A[a-z0-9._-]{1,32}\Z")


def _exe_read(proc, n):
    """(word, path) for process n: the word as DIAGNOSTIC_EXES names it, and the resolved path when it was read (None
    otherwise).  Only readlink(/proc/n/exe) is read (never cmdline, environ, cwd, fd or maps), and an error is never
    reported, only "unreadable".  FileNotFoundError: the process is gone."""
    try:
        path = os.readlink("%s/%d/exe" % (proc, n))
    except FileNotFoundError:
        if os.path.isdir("%s/%d" % (proc, n)):
            return "unreadable", None  # (still listed, no executable link: a zombie, or a kernel thread; Codex on #798)
        raise
    except OSError:
        return "unreadable", None
    return (path if path in DIAGNOSTIC_EXES[:-2] else "unknown"), path


def _exe_word(proc, n):
    return _exe_read(proc, n)[0]


def _pid1_naming(path, sha):
    """PID 1 named for SEC's P1-P2 and A5 (Dec 8), only when it is unexplained: the sha256 of its bytes (the same read
    as the allowance), and its basename when that is a short plain word, else "unknown".  Never its directory, bytes,
    argv or env."""
    base = path.rsplit("/", 1)[-1]
    return {"pid1_exe_sha256": sha,
            "pid1_exe_base": base if PID1_BASE_RE.match(base) and base not in (".", "..") else "unknown"}


def processes_diagnostic(proc, pid):
    """Why the processes check failed, in closed form, or None when it can't be told (report only: the check aborts
    as before).  {"pid1": the agent is PID 1, "pid1_exe": PID 1's executable, "others": how many other processes
    (capped), "exes": their distinct executables in PID order (at most DIAGNOSTIC_MAX_EXES)}; when PID 1 is someone
    else, off the list or the allowance's path with other bytes, also "pid1_exe_sha256" (of its bytes) and
    "pid1_exe_base" (SEC P1-P2, A5); both omitted when its bytes couldn't be hashed.  PID 1 is read once: the same sample names it
    in pid1_exe and in exes."""
    try:
        pid1 = _pid1_sample(proc)
        count, exes = 0, []
        for n in sorted(int(d) for d in os.listdir(proc) if d.isdigit() and int(d) != pid):
            if n == 1:
                word = pid1[0]
            else:
                try:
                    word = _exe_word(proc, n)
                except FileNotFoundError:
                    continue  # (it exited while read)
            count += 1
            if word not in exes and len(exes) < DIAGNOSTIC_MAX_EXES:
                exes.append(word)
        out = {"pid1": pid == 1, "pid1_exe": pid1[0], "others": min(count, DIAGNOSTIC_MAX_OTHERS), "exes": exes}
        # (PID 1 unexplained (SEC P1 as widened, Dec 8): off the list, or the allowance's own path with bytes that don't
        #  match; never for another listed exe.  Omitted whole when its bytes couldn't be hashed (option a))
        if (pid != 1 and pid1[2] != "unknown" and (pid1[0] == "unknown" or pid1[1] == PID1_INIT_EXE)
                and not _pid1_allowed(proc)):
            out.update(_pid1_naming(pid1[1], pid1[2]))
        return out
    except Exception:
        return None


SSH_DIAGNOSTIC_MAX = 64  # (a count's cap; @sbgpu/api AGENT_SSH_DIAGNOSTIC_MAX)


def ssh_diagnostic(proc, root, pid, container=True):
    """Why the ssh check failed, in closed form (SEC, Dec 9: which sub-check, the home's class, a count; no path,
    name or contents), or None when it can't be told (report only: the check aborts as before).
    {"ssh": {"sshd": an sshd process, "port22": a socket on local port 22, "keys_root"/"keys_other": how many homes
    (root's /root, or any other passwd home) hold a non-empty or non-regular authorized_keys or authorized_keys2,
    "mount_root"/"mount_other": how many homes' .ssh walk crosses into another mount, "unreadable": a home that
    couldn't be read}}.  The same reads as check_ssh."""
    try:
        r = root or "/"
        counts = {"keys": [0, 0], "mount": [0, 0]}
        unreadable = False
        mounts, seen = vmgate.mount_points(proc), {}
        for home in vmgate._homes(r):
            try:
                state = vmgate._keys_state(r, home, mounts, set(), seen, container=container)
            except vmgate.Unreadable:
                unreadable = True
                continue
            if state in counts:
                counts[state][0 if home == "/root" else 1] += 1
        cap = lambda n: min(n, SSH_DIAGNOSTIC_MAX)
        return {"ssh": {"sshd": bool(vmgate.sshd_running(_named(proc, pid))),
                        "port22": any(port == 22 for _, _, port, _ in vmgate.sockets(proc)),
                        "keys_root": cap(counts["keys"][0]), "keys_other": cap(counts["keys"][1]),
                        "mount_root": cap(counts["mount"][0]), "mount_other": cap(counts["mount"][1]),
                        "unreadable": unreadable}}
    except Exception:
        return None


def abort_line(report, reason, diagnostic=None):
    """The one stderr line an abort prints, so the container's log names the failing check (the provider keeps it; the
    abort's body is control's alone): SBGPU-AGENT {"v":1,"abort":<word>,"failed":[<names>]}.  Every token is taken from
    this module's closed lists (REASONS, CHECKS' names): never a path, a value, an environment entry, a process's name
    or argv, nor the boot token (SEC, Dec 8)."""
    names = [n for n, _ in CHECKS]
    failed = [c["name"] for c in (report or {}).get("checks", []) if isinstance(c, dict) and c.get("ok") is not True
              and c.get("name") in names]
    out = {"v": 1, "abort": reason if reason in REASONS else "other", "failed": failed}
    if diagnostic is not None:
        # (PID 1's naming (basename, sha) goes to control in the abort's body only, never to the provider's log: Codex,
        #  #828.  The rest of the diagnostic is closed-list words and counts)
        out["diagnostic"] = {k: v for k, v in diagnostic.items() if k not in ("pid1_exe_base", "pid1_exe_sha256")}
    return "SBGPU-AGENT " + json.dumps(out, separators=(",", ":"))


def run_checks(proc="/proc", root="", pid=None, container=True, provider=DEFAULT_PROVIDER):
    """Every check, each one failing closed on any error.  Returns (report, reason): report is the enroll's
    `eradication` field, and reason is None when everything passed, else the first failed check's REASONS entry."""
    pid = os.getpid() if pid is None else pid
    _pid1_samples.pop(proc, None)  # (PID 1 is read afresh for each run, then once for the allowance and the diagnostic)
    fns = {
        "env": lambda: check_env(proc, pid),
        "processes": lambda: check_processes(proc, pid, container),
        "files": lambda: check_files(root, provider),
        "ssh": lambda: check_ssh(proc, root, pid, container),
    }
    results = []
    reason = None
    for name, why in CHECKS:
        try:
            ok = fns[name]() is True
        except Exception:
            ok = False
        results.append({"name": name, "ok": ok})
        if not ok and reason is None:
            reason = why
    return {"ok": reason is None, "checks": results}, reason
