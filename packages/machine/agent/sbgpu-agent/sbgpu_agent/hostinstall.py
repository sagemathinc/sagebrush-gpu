"""The agent host's install at pod boot (William, Dec 4: a provider's stock image, the host installed at boot by the
same path a user installs it with; sec2's B1-B8).  Runs as root after enroll and before the member exists (B4).

Node, the self-contained agent bundle and the backup engine are each fetched over https into a root-only private
directory, hashed while they stream, and checked against the pins (pins.json: reviewed literals inside the pod-agent
tarball, B1) before anything is unpacked or run (B2).  Then sagebrush-agent's own installer, scripts/user-install.sh
from inside the verified bundle (the one a user runs on their own machine, B3), re-checks each hash and installs them
root-owned under PREFIX; the host's command is linked at LINK.  Nothing is fetched beside its artifact, and nothing
from the environment steers what is fetched or run.

Each step is reported as it starts (the heartbeat's `setup`), and a failure is one fixed word: the start then fails
closed, and no host serves.  The steps' timings are returned for the boot log (versions, hashes, timings only: B7)."""
import hashlib
import http.client
import json
import os
import glob
import re
import shutil
import signal
import ssl
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zlib

from sbgpu_agent import owned

PREFIX = "/opt/sagebrush"
WORK_PARENT = "/run/sbgpu-install"  # (root-only, as user-install.sh requires of every directory above its inputs)
LINK = "/usr/local/bin/sagebrush-agent"  # (host.AGENT: the host's command, the installer's launcher)
STEPS = ("preflight", "fetch_node", "fetch_agent", "fetch_engine", "install")
ERRORS = ("no_space", "preflight", "fetch_failed", "hash_mismatch", "install_failed")
# (user-install.sh's own failure words, kept for staff with install_failed: fleet2's closed list)
DETAILS = ("usage", "not_regular", "untrusted_path", "hash_mismatch", "unsafe_member", "extract_failed",
           "not_a_bundle", "engine_pin", "node_broken", "io")
# (the pod's environment, checked at boot because we use the provider's stock image instead of our own (William,
#  Dec 7): a preflight failure names which check failed, one of these words, never anything from the environment)
PREFLIGHT_DETAILS = ("no_gpu", "driver", "python", "torch", "tools")
MIN_PYTHON = (3, 10)
TORCH_CHECK = "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 3)"
VENV_CHECK = "import venv"  # (the install makes its venv with the image's own Python: one without venv can't)
GPU_LINE = re.compile(rb"^GPU [0-9]+: ", re.M)  # (nvidia-smi -L's listing; its errors also say "GPU 0000:..." but never so)
SMI_TIMEOUT_S = 30
TORCH_TIMEOUT_S = 120
PIECES = (("node", "fetch_node", "node.tar.xz"), ("bundle", "fetch_agent", "bundle.tgz"),
          ("engine", "fetch_engine", "engine"))
MAX_BYTES = {"node": 64 << 20, "bundle": 512 << 20, "engine": 64 << 20,  # (each well above its size today)
             "wheel": 256 << 20, "bun": 96 << 20}
# (bun, for the host's terminal (SEC, Dec 9): the pinned zip's one binary, installed root-owned at BUN, its version
#  checked as nobody; host.json's terminal_bun names BUN, so nothing depends on PATH)
BUN_DIR = "/opt/bun/bin"
BUN = BUN_DIR + "/bun"
BUN_ZIP_DIR = "bun-linux-x64/"
BUN_ZIP_ENTRY = "bun-linux-x64/bun"
BUN_MAX_BYTES = 128 << 20  # (uncompressed, enforced while inflating; bun 1.4.5 is 102.4 MiB)
BUN_CHECK_TIMEOUT_S = 30
# (the pod's Python package: the pinned sagebrush wheel in a venv the CPython kernel child runs from (the Open-in-Sagebrush
#  plan; sec2's S1-S4). Root-owned: it keeps our pin intact per start, not the pod from its member (William, Dec 2))
VENV = "/opt/sb-venv"
WHEEL_MODULE = "sagebrush.remote.fd"  # (the kernel child the host runs: host.kernel_config's kernel_cmd)
BUNDLE_MARK = ".sbgpu-bundle.json"  # (under PREFIX: the sha256 of the bundle the installed host came from (Codex final round on #883))
WHEEL_MARK = "sb-wheel.json"  # (in the venv: the pin it was installed from, so a start uses only its own pin's venv)
CUDA_LIB = "/usr/local/cuda/lib64"  # (the image's CUDA libraries, when it has them: the kernel's LD_LIBRARY_PATH too)
NOBODY = 65534  # (the import check's user when the install runs as root: the wheel's own code, never as root)
NEED_BYTES = 2 << 30  # (free space under PREFIX's parent and the work directory before anything is fetched)
TOOLS = ("sh", "tar", "xz", "sha256sum", "find", "realpath", "stat", "flock")  # (user-install.sh's; flock: its prefix lock)
FETCH_TRIES = 3
FETCH_TIMEOUT_S = 300
INSTALL_TIMEOUT_S = 600
TERM_GRACE_S = 10  # (user-install.sh removes its staging on TERM; then the group is killed)
CHUNK = 1 << 20


class InstallError(Exception):
    def __init__(self, step, error, detail=None):
        super().__init__("%s: %s" % (step, error))
        self.step, self.error, self.detail = step, error, detail

    def setup(self):
        keep = (self.error == "install_failed" and self.detail in DETAILS) or (self.error == "preflight" and self.detail in PREFLIGHT_DETAILS)
        return {"state": "failed", "step": self.step, "error": self.error, "detail": self.detail if keep else None}


def environment_problem(run=owned.run, which=shutil.which, devices=lambda: glob.glob("/dev/nvidia[0-9]*"),
                        version=sys.version_info, python=sys.executable):
    """What the provider's stock image lacks for a GPU pod, as one PREFLIGHT_DETAILS word, or None when it has it all:
    Python at least MIN_PYTHON, the install's tools, an NVIDIA device, a driver that lists a GPU (nvidia-smi -L), and
    torch with CUDA available, imported by the image's own Python in a child under a bound.  Nothing is installed here:
    a missing piece fails the start with its word, never a hang (SEC's I4: no unpinned install).  Children run through
    owned.run, as every child of the agent does: as PID 1 its reaper must not take their exit status (Codex on #756)."""
    if tuple(version[:2]) < MIN_PYTHON:
        return "python"
    if any(which(x) is None for x in TOOLS):
        return "tools"
    try:
        r = run([python, "-I", "-c", VENV_CHECK], stdin=subprocess.DEVNULL, capture_output=True, timeout=SMI_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        return "tools"
    if r.returncode != 0:
        return "tools"
    if not devices():
        return "no_gpu"
    smi = which("nvidia-smi")
    if smi is None:
        return "driver"
    try:
        r = run([smi, "-L"], stdin=subprocess.DEVNULL, capture_output=True, timeout=SMI_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        return "driver"
    if r.returncode != 0 or not GPU_LINE.search(r.stdout or b""):
        return "driver"
    try:
        r = run([python, "-I", "-c", TORCH_CHECK], stdin=subprocess.DEVNULL, capture_output=True, timeout=TORCH_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        return "torch"
    return None if r.returncode == 0 else "torch"


class _HttpsOnly(urllib.request.HTTPRedirectHandler):
    """Redirects followed only to https (a release download goes to the release host's https object store)."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.startswith("https://"):
            raise urllib.error.URLError("a redirect away from https")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class Stopped(Exception):
    """A stop arrived during the install (`stopping()` said so): never retried, the install ends at once."""


FETCH_POLL_S = 0.1  # (how often a fetch's caller looks at the stop and the deadline while the download runs)


def fetch(url, dest, max_bytes, timeout=FETCH_TIMEOUT_S, clock=time.monotonic, stopping=None, poll=FETCH_POLL_S):
    """`url` (https only) into a new file `dest` (0600, never one already there), at most `max_bytes`; returns its
    sha256.  A body cut short of its Content-Length is OSError (a transient failure, retried), never a complete
    file with the wrong hash.  The download runs in a daemon worker while the caller watches the clock and
    `stopping()`: a whole fetch longer than `timeout` is OSError and a stop is Stopped, both at once, whatever the
    worker is blocked in (a name lookup, a trickle: Codex final round at 7e43e92, 1 and 2), and a fetch that ends
    past `timeout` is OSError too (a late EOF: Codex final round at 253a1f2, 3).  `dest` is made here, before the
    worker starts, and the worker writes only through that descriptor and never names `dest`: an abandoned worker
    can neither remove a file that was already there nor make one a retry would collide with (Codex final round at
    253a1f2, 1 and 2); it dies with the process.  Raises OSError, ValueError or http.client.HTTPException on any
    other failure; `dest` is removed on every failure but the first (a file already there)."""
    if not url.startswith("https://"):
        raise ValueError("not https")
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    abandoned = threading.Event()
    box = {}

    def work():
        try:
            f = os.fdopen(fd, "wb")  # (owned from here: closed however the download ends)
            box["sum"] = _fetch_body(url, f, max_bytes, timeout, clock,
                                     lambda: abandoned.is_set() or (stopping is not None and stopping()))
        except BaseException as e:
            box["err"] = e
    t0 = clock()
    try:
        worker = threading.Thread(target=work, daemon=True)
        worker.start()
    except BaseException:
        os.close(fd)
        _unlink(dest)
        raise
    while True:
        worker.join(poll)
        done = not worker.is_alive()
        late = clock() - t0 > timeout
        if done and not late:
            break
        stop = not done and stopping is not None and stopping()
        if late or stop:
            abandoned.set()
            _unlink(dest)
            if stop:
                raise Stopped()
            raise OSError("the fetch took longer than %ds" % timeout)
    if "err" in box:
        _unlink(dest)
        raise box["err"]
    return box["sum"]


def _unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def _fetch_body(url, f, max_bytes, timeout, clock, should_stop):
    """fetch's download proper (in its worker), into the open file `f`, which it closes."""
    t0 = clock()
    with f:
        # (create_default_context's settings, built by hand: it would also take SSLKEYLOGFILE from the env and write
        #  TLS session secrets there.  TLS_CLIENT: hostname checked, certificate required)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.load_default_certs()
        ctx.verify_flags |= ssl.VERIFY_X509_STRICT | ssl.VERIFY_X509_PARTIAL_CHAIN  # (as create_default_context, 3.13+)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=ctx),
                                             _HttpsOnly())  # (no *_proxy from the env)
        h, n = hashlib.sha256(), 0
        with opener.open(url, timeout=timeout) as r:
            length = r.headers.get("Content-Length") if getattr(r, "headers", None) is not None else None
            length = length.strip() if length is not None else None  # (http.client takes "500000 \t" too)
            while True:
                if should_stop():
                    raise Stopped()
                if clock() - t0 > timeout:
                    raise OSError("the fetch took longer than %ds" % timeout)
                b = r.read(CHUNK)
                if not b:
                    break
                n += len(b)
                if n > max_bytes:
                    raise ValueError("over the size cap")
                h.update(b)
                f.write(b)
            if length is not None and length.isdigit() and n != int(length):
                raise OSError("a body of %d bytes where %s were promised" % (n, length))
    return h.hexdigest()


def _private_dir(path, euid):
    """`path` made if absent, then proven a real directory, owned by `euid`, with no group or other access."""
    os.makedirs(path, mode=0o700, exist_ok=True)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != euid or st.st_mode & 0o077:
        raise InstallError("preflight", "preflight")


def run_group(argv, env, timeout, stopping=None, clock=time.monotonic, poll=FETCH_POLL_S, user=None, cwd=None):
    """`argv` in its own session (stdin closed, output captured), like subprocess.run, started through owned.Popen so
    PID 1's orphan reaper never takes its exit status (a failure would read as 0: Codex at edaf33d, 1).  Past
    `timeout`, its whole group is sent TERM (user-install.sh removes its staging), then KILL after TERM_GRACE_S, and
    TimeoutExpired is raised; on a stop (`stopping()`, looked at every `poll` seconds) the same, and Stopped is raised
    (Codex final round at 253a1f2, 4).  Never a process outside that group, and never a group once its leader is
    reaped and the group is empty (owned._end's rule: the id may be another's).  `user`: a uid it runs as (that uid
    as its group too, with no supplementary groups); `cwd`: its working directory."""
    drop = {} if user is None else {"user": user, "group": user, "extra_groups": []}
    p = owned.Popen(argv, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    start_new_session=True, cwd=cwd, **drop)
    try:
        t0 = clock()
        while True:
            try:
                # (never a slice past the deadline: an exit after it is a timeout (Codex final round at 150f023, 2))
                out, err = p.communicate(timeout=max(0.0, min(poll, timeout - (clock() - t0))))
                break
            except subprocess.TimeoutExpired:
                stop = stopping is not None and stopping()
                if not stop and clock() - t0 <= timeout:
                    continue  # (communicate may be called again after its timeout: nothing read is lost)
                _signal_group(p.pid, signal.SIGTERM)
                try:
                    p.communicate(timeout=TERM_GRACE_S)
                except subprocess.TimeoutExpired:
                    pass
                # (the leader may be reaped by now, but its stalled members keep the group, and so its id, alive)
                _signal_group(p.pid, signal.SIGKILL)
                if stop:
                    raise Stopped()
                raise
        return subprocess.CompletedProcess(argv, p.returncode, out, err)
    finally:
        if p.returncode is None:  # (a raise before its exit: the leader is unreaped, so the group id is still ours)
            _signal_group(p.pid, signal.SIGKILL)
        if p.poll() is None:
            p.wait()
        for pipe in (p.stdout, p.stderr):  # (closed by communicate unless it was cut off: never left to the GC)
            pipe.close()


def _signal_group(pgid, sig):
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def install(pins, report=lambda setup: None, prefix=PREFIX, work_parent=WORK_PARENT, link=LINK, get=fetch,
            run=run_group, clock=time.monotonic, sleep=time.sleep, which=shutil.which,
            free=lambda p: shutil.disk_usage(p).free, euid=os.geteuid, stopping=None, venv=VENV, host=True):
    """The host installed from `pins` ({"node"|"bundle"|"engine": {"url", "sha256"}}).  `report(setup)` hears each step
    as it starts ({"state": "installing", "step", "error": None, "detail": None}).  Returns {step: seconds}.  A failure
    is InstallError (its .setup() the heartbeat's failed `setup`); the work directory is removed in every case.  A stop
    (`stopping()`) ends the bundle's extraction or its installer at once: Stopped.  `host=False`: the host is already
    there (an image that holds it, or an earlier start's install whose wheel failed), so only a v3 pin's wheel is
    installed, in the same steps' words (Codex final round at bb69072, 2)."""
    timings = {}
    t = [clock()]

    def begin(step):
        now = clock()
        if timings:
            timings[list(timings)[-1]] = round(now - t[0], 3)
        t[0] = now
        timings[step] = None
        report({"state": "installing", "step": step, "error": None, "detail": None})

    begin("preflight")
    if euid() != 0:
        raise InstallError("preflight", "preflight")
    if any(which(x) is None for x in TOOLS):
        raise InstallError("preflight", "preflight")
    try:
        _private_dir(work_parent, euid())
        if free(work_parent) < NEED_BYTES or free(os.path.dirname(prefix.rstrip("/")) or "/") < NEED_BYTES:
            raise InstallError("preflight", "no_space")
        work = tempfile.mkdtemp(prefix="sbgpu-install-", dir=work_parent)
    except OSError:
        raise InstallError("preflight", "preflight")
    try:
        if not work.startswith(work_parent.rstrip("/") + "/sbgpu-install-"):
            raise InstallError("preflight", "preflight")
        paths = {}
        for name, step, file in PIECES if host else ():
            begin(step)
            dest = os.path.join(work, file)
            _fetch_checked(get, pins[name], dest, MAX_BYTES[name], step, sleep)
            paths[name] = dest
        begin("install")
        if not host:
            if "wheel" in pins:
                install_wheel(pins["wheel"], work, get=get, run=run, which=which, sleep=sleep, stopping=stopping,
                              venv=venv, euid=euid)
            if "bun" in pins:
                install_bun(pins["bun"], work, get=get, run=run, sleep=sleep, stopping=stopping, euid=euid)
            timings["install"] = round(clock() - t[0], 3)
            return timings
        x = os.path.join(work, "x")
        try:
            os.mkdir(x, 0o700)
        except OSError:  # (ENOSPC, EDQUOT, EACCES: the install's word, never a raw error)
            raise InstallError("install", "install_failed")
        env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
        try:
            r = run(["tar", "-xzf", paths["bundle"], "-C", x, "package/scripts/user-install.sh"], env=env,
                    timeout=INSTALL_TIMEOUT_S, stopping=stopping)
        except (OSError, subprocess.SubprocessError):
            raise InstallError("install", "install_failed")
        script = os.path.join(x, "package", "scripts", "user-install.sh")
        if r.returncode != 0 or not os.path.isfile(script) or os.path.islink(script):
            raise InstallError("install", "install_failed", "not_a_bundle")
        # (a stop after the extraction: no installer, and no link after it (Codex final round at 150f023, 3))
        if stopping is not None and stopping():
            raise Stopped()
        argv = ["/bin/sh", script, "--node", paths["node"], pins["node"]["sha256"],
                "--bundle", paths["bundle"], pins["bundle"]["sha256"],
                "--engine", paths["engine"], pins["engine"]["sha256"], "--prefix", prefix]
        try:
            r = run(argv, env=env, timeout=INSTALL_TIMEOUT_S, stopping=stopping)
        except (OSError, subprocess.SubprocessError):
            raise InstallError("install", "install_failed")
        if r.returncode != 0:
            raise InstallError("install", "install_failed", _word(r.stderr))
        launcher = os.path.join(prefix, "bin", "sagebrush-agent")
        if not os.path.isfile(launcher) or not os.access(launcher, os.X_OK):  # (an exit 0 with no usable launcher)
            raise InstallError("install", "install_failed")
        if stopping is not None and stopping():
            raise Stopped()
        tmp = "%s.%d.tmp" % (link, os.getpid())
        try:
            os.symlink(launcher, tmp)
            os.replace(tmp, link)
            _write_bundle_mark(prefix, pins["bundle"])  # (after the link: a mark always names an installed host)
        except OSError:
            raise InstallError("install", "install_failed")
        if "wheel" in pins:  # (a v3 pin: the Python package, within the install step and its failure words)
            if stopping is not None and stopping():
                raise Stopped()
            install_wheel(pins["wheel"], work, get=get, run=run, which=which, sleep=sleep, stopping=stopping, venv=venv,
                          euid=euid)
        if "bun" in pins:  # (the host's terminal: within the install step and its failure words)
            if stopping is not None and stopping():
                raise Stopped()
            install_bun(pins["bun"], work, get=get, run=run, sleep=sleep, stopping=stopping, euid=euid)
        timings["install"] = round(clock() - t[0], 3)
        return timings
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _fetch_checked(get, pin, dest, cap, step, sleep):
    """pin's file into dest (fetch's rules), retried FETCH_TRIES times; its sha256 must be the pin's."""
    got = None
    for attempt in range(FETCH_TRIES):
        if attempt:
            sleep(2 ** attempt)
        try:
            got = get(pin["url"], dest, cap)
            break
        except (OSError, ValueError, http.client.HTTPException):
            got = None
    if got is None:
        raise InstallError(step, "fetch_failed")
    if got != pin["sha256"]:
        raise InstallError(step, "hash_mismatch")


class ZipRefused(ValueError):
    """The bun zip is off its one allowed shape: the whole piece is refused."""


def _zip_entries(f, size):
    """The zip's central directory, ({name: (flags, method, crc, csize, usize, local offset, mode)}, its offset): one end record
    (no zip64, one disk, no comment), the directory right before it, its entries all made on Unix, unencrypted, flags
    only bit 3 (sizes after the data) and bit 11 (UTF-8 names), methods stored or deflate, names unique."""
    tail_len = min(size, 22)
    f.seek(size - tail_len)
    end = f.read(tail_len)
    if len(end) != 22:
        raise ZipRefused("no end record")
    sig, disk, cd_disk, n_here, n, cd_size, cd_off, comment = struct.unpack("<IHHHHIIH", end)
    if sig != 0x06054B50 or disk or cd_disk or n_here != n or comment or cd_off + cd_size != size - 22:
        raise ZipRefused("end record")
    f.seek(cd_off)
    cd = f.read(cd_size)
    if len(cd) != cd_size:
        raise ZipRefused("central directory")
    out, o = {}, 0
    for _ in range(n):
        if o + 46 > len(cd):
            raise ZipRefused("central directory")
        (sig, made, _need, flags, method, _t, _d, crc, csize, usize, nlen, elen, clen, _dsk, _ia, ea,
         lho) = struct.unpack("<IHHHHHHIIIHHHHHII", cd[o:o + 46])
        try:
            name = cd[o + 46:o + 46 + nlen].decode("ascii")
        except UnicodeDecodeError:
            raise ZipRefused("name")
        o += 46 + nlen + elen + clen
        if sig != 0x02014B50 or made >> 8 != 3 or flags & ~0x0808 or method not in (0, 8) or name in out:
            raise ZipRefused("entry")
        out[name] = (flags, method, crc, csize, usize, lho, ea >> 16)
    if o != len(cd):
        raise ZipRefused("central directory")
    return out, cd_off


def _local_data(f, name, entry, limit):
    """The offset of an entry's data, after its local header, which must agree with the central directory: the
    same name, flags and method, and the same crc and sizes (with bit 3, the crc and compressed size may be 0 there,
    their values coming after the data; the uncompressed size must still be the central one).  The data must end by `limit` (the central directory)."""
    flags, method, crc, csize, usize, lho, _ = entry
    f.seek(lho)
    h = f.read(30)
    if len(h) != 30:
        raise ZipRefused("local header")
    sig, _need, lflags, lmethod, _t, _d, lcrc, lcsize, lusize, nlen, elen = struct.unpack("<IHHHHHIIIHH", h)
    if sig != 0x04034B50 or f.read(nlen) != name.encode("ascii") or lflags != flags or lmethod != method:
        raise ZipRefused("local header")
    loose = (0,) if flags & 0x08 else ()  # (bit 3: the crc and compressed size may be 0 here; the size never: Codex on #881)
    if lcrc not in (crc,) + loose or lcsize not in (csize,) + loose or lusize != usize:
        raise ZipRefused("local header")
    start = lho + 30 + nlen + elen
    if start + csize > limit:
        raise ZipRefused("local header")
    return start


def bun_from_zip(path, out, cap=BUN_MAX_BYTES):
    try:
        _bun_from_zip(path, out, cap)
    except (zlib.error, struct.error) as e:
        raise ZipRefused("malformed: %s" % type(e).__name__)


def _bun_from_zip(path, out, cap):
    """The one bun binary out of the pinned zip into the open file `out` (SEC, Dec 9; read here, no unzip tool):
    exactly two entries, BUN_ZIP_DIR (a directory, size 0, skipped) and BUN_ZIP_ENTRY (a regular file, no link bits,
    at most `cap` bytes, inflated with that cap enforced as it goes and its crc checked), in either order.  Anything
    else is ZipRefused."""
    with open(path, "rb") as f:
        size = os.fstat(f.fileno()).st_size
        entries, limit = _zip_entries(f, size)
        if set(entries) != {BUN_ZIP_DIR, BUN_ZIP_ENTRY}:
            raise ZipRefused("entries")
        d = entries[BUN_ZIP_DIR]
        if not stat.S_ISDIR(d[6]) or d[3] or d[4]:
            raise ZipRefused("directory entry")
        e = entries[BUN_ZIP_ENTRY]
        if stat.S_IFMT(e[6]) != stat.S_IFREG or e[4] > cap:
            raise ZipRefused("file entry")
        _local_data(f, BUN_ZIP_DIR, d, limit)
        f.seek(_local_data(f, BUN_ZIP_ENTRY, e, limit))
        z = zlib.decompressobj(-15) if e[1] == 8 else None
        left, n, crc = e[3], 0, 0
        while left:
            chunk = f.read(min(CHUNK, left))
            if not chunk:
                raise ZipRefused("short data")
            left -= len(chunk)
            data = z.decompress(chunk, cap + 1 - n) if z else chunk
            if z is not None and z.unconsumed_tail:
                raise ZipRefused("over the cap")
            n += len(data)
            if n > cap:
                raise ZipRefused("over the cap")
            crc = zlib.crc32(data, crc)
            out.write(data)
        if z is not None:
            rest = z.flush()
            n += len(rest)
            crc = zlib.crc32(rest, crc)
            out.write(rest)
            if not z.eof or z.unused_data:
                raise ZipRefused("deflate stream")
        if n != e[4] or n > cap or crc != e[2]:
            raise ZipRefused("size or crc")


def install_bun(pin, work, get=fetch, run=run_group, sleep=time.sleep, stopping=None, euid=os.geteuid, bun_dir=BUN_DIR):
    """bun for the host's terminal (SEC, Dec 9): the pinned zip into the root-only work directory, its sha256 checked
    before it is read (_fetch_checked); its one binary into a new temporary file in `bun_dir`, fsynced, 0755 and
    root-owned; `<it> --version` run as nobody with an empty environment from /, under a timeout, which must print
    exactly the pinned version; only then renamed to bun.  Any failure leaves no new bun behind and is the install's
    failure word."""
    zp = os.path.join(work, "bun.zip")
    _fetch_checked(get, pin, zp, MAX_BYTES["bun"], "install", sleep)
    root = euid() == 0
    tmp = None
    try:
        for d in (os.path.dirname(bun_dir), bun_dir):
            # (each level we make gets exactly 0755, whatever the umask (tests4 on #881: umask 002 made 0775); one that
            #  is already there is left as it is, and checked)
            try:
                os.mkdir(d, 0o755)
                os.chmod(d, 0o755)
            except FileExistsError:
                pass
            st = os.lstat(d)
            if not stat.S_ISDIR(st.st_mode) or (root and st.st_uid != 0) or st.st_mode & 0o022:
                raise InstallError("install", "install_failed")
        tmp = os.path.join(bun_dir, ".bun.%d.tmp" % os.getpid())
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o700)
        with os.fdopen(fd, "wb") as out:
            bun_from_zip(zp, out)
            out.flush()
            os.fsync(out.fileno())
        if root:
            os.chown(tmp, 0, 0)
        os.chmod(tmp, 0o755)
        if stopping is not None and stopping():
            raise Stopped()
        r = run([tmp, "--version"], env={}, timeout=BUN_CHECK_TIMEOUT_S, stopping=stopping,
                user=NOBODY if root else None, cwd="/")
        if r.returncode != 0 or r.stdout.strip() != pin["version"].encode("ascii"):
            raise InstallError("install", "install_failed")
        os.replace(tmp, os.path.join(bun_dir, "bun"))
        tmp = None
    except ZipRefused:
        raise InstallError("install", "install_failed", "unsafe_member")
    except (OSError, subprocess.SubprocessError, zlib.error, struct.error):
        raise InstallError("install", "install_failed")
    finally:
        if tmp is not None:
            _unlink(tmp)


def install_wheel(pin, work, get=fetch, run=run_group, which=shutil.which, sleep=time.sleep, stopping=None, venv=VENV,
                  euid=os.geteuid, cuda_lib=CUDA_LIB):
    """The pinned sagebrush wheel into `venv` (sec2's S1-S4).  It's fetched into the root-only work directory under its
    own file name and checked against the pin (S2); a venv is built beside `venv` from the image's python3 with its
    system packages visible (torch, CUDA), and the wheel installed into it by that python's own pip, from that one
    file only (--no-deps --no-index --only-binary :all:: a wheel runs no code at install), over any sagebrush the image
    has, whatever its version (--ignore-installed: Codex final round at bb69072, 3).  Its files are then readable by
    the member who runs it (root-owned, never writable but by root, whatever the boot's umask: ibid., 1), and the
    kernel module must import, from this venv, as nobody from / (ibid., 3 and 4).  Only then is the pin recorded in it
    (WHEEL_MARK) and does it replace `venv` (S3), the old one put back if that fails (ibid., 6): a failure leaves no
    partial venv in its place.  Any failure is InstallError("install", <word>)."""
    from sbgpu_agent import pins as pins_mod
    name = pin["url"].rsplit("/", 1)[-1]
    if not pins_mod.wheel_name_ok(name, pin["version"]):
        raise InstallError("install", "install_failed")
    d = os.path.join(work, "wheel")
    try:
        os.mkdir(d, 0o700)
    except OSError:
        raise InstallError("install", "install_failed")
    path = os.path.join(d, name)
    _fetch_checked(get, pin, path, MAX_BYTES["wheel"], "install", sleep)
    python = which("python3")
    if python is None:
        raise InstallError("install", "install_failed")
    new, old = venv + ".new", venv + ".old"
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "PYTHONNOUSERSITE": "1", "PIP_CONFIG_FILE": os.devnull}
    shutil.rmtree(new, ignore_errors=True)  # (a crashed earlier attempt's; a fixed path, never one derived from the env)
    vpy = os.path.join(new, "bin", "python")
    # (the module imported for real, so a missing dependency fails here; from this venv's site-packages, not the image's)
    check = ("import importlib, os, sys; m = importlib.import_module(%r); "
             "sys.exit(0 if os.path.realpath(m.__file__).startswith(os.path.realpath(sys.argv[1]) + '/') else 3)"
             % WHEEL_MODULE)
    try:
        # (the venv without pip of its own, the image's pip used through its system packages, as before; only when the
        #  image has none (ours keeps pip in its tools venv: Codex at cd68f54) is it made again with pip from the
        #  interpreter's bundled ensurepip, offline. Never both: on Python 3.11 and before ensurepip also seeds its
        #  setuptools, which would shadow the image's (Codex at 0eab0a3 on #667))
        _run_ok(run, [python, "-m", "venv", "--system-site-packages", "--without-pip", new], env, stopping)
        try:
            _run_ok(run, [vpy, "-m", "pip", "--version"], env, stopping)
        except InstallError:
            # (a stop that came as it failed ends the install there, with no second venv (Codex at 05055f6 on #667))
            if stopping is not None and stopping():
                raise Stopped()
            shutil.rmtree(new, ignore_errors=True)
            _run_ok(run, [python, "-m", "venv", "--system-site-packages", new], env, stopping)
        _run_ok(run, [vpy, "-m", "pip", "install", "--no-deps", "--no-index", "--only-binary", ":all:", "--ignore-installed",
                      "--no-cache-dir", "--disable-pip-version-check", "--no-input", path], env, stopping)
        try:
            _relocate_scripts(new, venv)
            _readable(new)
        except OSError:
            raise InstallError("install", "install_failed")
        # (with the library path the kernel gets (host.kernel_config): a module that loads CUDA's libraries by name imports
        #  here as it will there (Codex at 0b74971))
        check_env = dict(env, LD_LIBRARY_PATH=cuda_lib) if os.path.isdir(cuda_lib) else env
        _run_ok(run, [vpy, "-I", "-c", check, new], check_env, stopping, **({"user": NOBODY, "cwd": "/"} if euid() == 0 else {"cwd": "/"}))
        try:
            _write_mark(new, pin)
            shutil.rmtree(old, ignore_errors=True)
            moved = False
            if os.path.lexists(venv):
                os.rename(venv, old)
                moved = True
            try:
                os.rename(new, venv)
            except OSError:
                if moved:
                    os.rename(old, venv)
                raise
        except OSError:
            raise InstallError("install", "install_failed")
        shutil.rmtree(old, ignore_errors=True)
    finally:
        shutil.rmtree(new, ignore_errors=True)


def _run_ok(run, argv, env, stopping, **kw):
    """One install command, which must exit 0; else install_failed."""
    try:
        r = run(argv, env=env, timeout=INSTALL_TIMEOUT_S, stopping=stopping, **kw)
    except (OSError, subprocess.SubprocessError):
        raise InstallError("install", "install_failed")
    if r.returncode != 0:
        raise InstallError("install", "install_failed")


def _readable(top):
    """Every directory under `top` (itself too) 0755 and every file 0644, or 0755 if its owner may run it; links left
    as they are.  The venv's modes then don't depend on the umask it was built under."""
    def fix(path, st):
        if stat.S_ISDIR(st.st_mode):
            os.chmod(path, 0o755)
        elif stat.S_ISREG(st.st_mode):
            os.chmod(path, 0o755 if st.st_mode & stat.S_IXUSR else 0o644)
    fix(top, os.lstat(top))
    for root, dirs, files in os.walk(top):
        for n in dirs + files:
            p = os.path.join(root, n)
            fix(p, os.lstat(p))


def _relocate_scripts(new, venv):
    """The venv's own commands (pip's console scripts, as `sagebrush`; venv's activate scripts) name the staging path
    `new` they were made under: each regular file in its bin/ has that path replaced by `venv`, where it will run once
    promoted (Codex at 86fb7b5, 2).  `new` is `venv` + ".new", a path no other text there holds."""
    b = os.path.join(new, "bin")
    old, final = new.encode(), venv.encode()
    for n in os.listdir(b):
        p = os.path.join(b, n)
        st = os.lstat(p)
        if not stat.S_ISREG(st.st_mode):
            continue
        with open(p, "rb") as f:
            data = f.read()
        if old in data:
            with open(p, "wb") as f:
                f.write(data.replace(old, final))


def _write_mark(new, pin):
    with open(os.path.join(new, WHEEL_MARK), "w") as f:
        json.dump({"version": pin["version"], "sha256": pin["sha256"]}, f)
    os.chmod(os.path.join(new, WHEEL_MARK), 0o644)


def _write_bundle_mark(prefix, pin):
    """The bundle pin the host under `prefix` was installed from, written atomically (0644)."""
    path = os.path.join(prefix, BUNDLE_MARK)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        json.dump({"sha256": pin["sha256"]}, f)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def bundle_current(pin, prefix=PREFIX):
    """Whether the host under `prefix` came from this bundle pin (its BUNDLE_MARK names the same sha256).
    A host with no mark (an image's own, an older agent's) or another one is not current: boot_install installs the
    pinned host over it, so a host.json key the pinned host knows never reaches an older host (Codex final round on
    #883: the old host refuses unknown keys)."""
    try:
        with open(os.path.join(prefix, BUNDLE_MARK)) as f:
            m = json.load(f)
    except (OSError, ValueError):
        return False
    return isinstance(m, dict) and m.get("sha256") == pin["sha256"]


def wheel_ready(pin, venv=VENV):
    """Whether `venv` holds this pin's wheel (its WHEEL_MARK names the same version and sha256) and its python."""
    try:
        with open(os.path.join(venv, WHEEL_MARK)) as f:
            m = json.load(f)
    except (OSError, ValueError):
        return False
    return (isinstance(m, dict) and m.get("version") == pin["version"] and m.get("sha256") == pin["sha256"]
            and os.path.isfile(os.path.join(venv, "bin", "python")))


def _word(stderr):
    """user-install.sh's one failure line, "user-install: <word>: <detail>", as its word if it is one of the closed
    list; anything else is None (never free text toward control)."""
    try:
        line = (stderr or b"").decode("utf-8", "replace").strip().splitlines()[-1]
    except IndexError:
        return None
    parts = line.split(":", 2)
    if len(parts) >= 2 and parts[0] == "user-install" and parts[1].strip() in DETAILS:
        return parts[1].strip()
    return None
