"""The agent's life cycle (DESIGN.md section 3.1), so far: boot.json, the eradication checks, abort or enroll, then
heartbeats and their commands (in a thread) and the relay leg with the terminals (on the event loop).  However that
ends (a stop or revoke command, the relay revoking or refusing the machine, a refused heartbeat, SIGTERM, an error),
the terminals are stopped, and in container mode, where the agent is PID 1, every other process in the container is
ended too (proctree.stop_everything; SEC ruling, Nov 24).  Workspace sync, idle detection and the setup script come
next.

In VM mode (`sbgpu-agent vm`, as vm-launcher.sh execs it) the agent reads boot.json and gate.json once through
/run/sbgpu's fd and removes both, then holds to the enroll deadline D the launcher measured on CLOCK_BOOTTIME (the
launcher's design, H5 and H7): at least 20 s must be left when it starts, at least 2 s just before the request, whose
timeouts are what is left minus 1 s, at most 20 s.  It sends no providerMachineId (control has it from the launch) and
gate 2's report as `gate`.  A VM-mode failure prints one fixed-word line, SBGPU-AGENT {"v":1,"fail":[word]}.

Exit codes: 0 stopped as asked; 3 refused or aborted (the launcher's respawn loop, in VM mode, doesn't retry it)."""

import asyncio
import json
import os
import random
import signal
import socket
import re
import stat
import subprocess
import sys
import threading
import time

from sbgpu_agent import boottime, eradication, host, hoststop, owned, proctree, vmboot
from sbgpu_agent.control import AGENT_VERSION, RESPONSE_MAX, Control, ControlError, https_transport
from sbgpu_agent.relayclient import Fatal, RelayClient
from sbgpu_agent.terminal import Terminals, drain_sessions

EXIT_STOPPED = 0
EXIT_REFUSED = 3
STDERR_FD = 2  # (where log_line writes; a test sets its own)


def log_line(line):
    """One line to the container's log, best effort: written straight to the descriptor, non-blocking, so a stalled
    or gone reader never holds the agent, and nothing is left in sys.stderr's buffer for the exit to flush (a failed
    flush there would turn the exit status into 120).  `line` may be a callable that builds it, so an error while
    building is caught here too.  SIGTTOU is ignored for the write on the main thread (a terminal with TOSTOP would
    otherwise stop the agent; Codex on #771).  Any error loses the line, nothing more."""
    try:
        text = line() if callable(line) else line
        main_thread = threading.current_thread() is threading.main_thread()
        ttou = signal.signal(signal.SIGTTOU, signal.SIG_IGN) if main_thread else None
        try:
            blocking = os.get_blocking(STDERR_FD)
            os.set_blocking(STDERR_FD, False)
            try:
                os.write(STDERR_FD, (text + "\n").encode())
            finally:
                os.set_blocking(STDERR_FD, blocking)
        finally:
            if main_thread:
                signal.signal(signal.SIGTTOU, ttou)
    except Exception:
        pass
BOOT_JSON_MAX = 4096
HEARTBEAT_MIN_S = 5
HEARTBEAT_MAX_S = 300
VM_BOOT_KEYS = ["agentSha256", "bootToken", "controlUrl", "enrollByBoottimeMs", "mode"]
VM_FILE_MAX = 4096
START_MIN_MS = 20_000  # left to D when the agent starts
REQUEST_MIN_MS = 2_000  # left to D just before the enroll request
ENROLL_TIMEOUT_MAX_S = 20
NOT_READY_WAIT_S = 5  # (control's Retry-After for enroll's 503 notReady: @sbgpu/api ENROLL_RETRY_AFTER_SECONDS)
CONTAINER_ENROLL_WINDOW_S = 600  # (control's create deadline: a backstop, since a launch that ends is refused, 403)
TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{43}")
SHA256_RE = re.compile(r"[0-9a-f]{64}")


class BootError(Exception):
    pass


def read_boot(prefix):
    """boot.json, read once and removed before anything else happens (the token is single use anyway)."""
    path = prefix + "/run/sbgpu/boot.json"
    try:
        with open(path, "rb") as f:
            data = f.read(BOOT_JSON_MAX + 1)
    finally:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
    if len(data) > BOOT_JSON_MAX:
        raise BootError("boot.json too large")
    boot = json.loads(data.decode("utf-8"))
    for key in ("controlUrl", "mode", "bootToken", "providerMachineId", "agentSha256"):
        if not isinstance(boot.get(key), str):
            raise BootError("boot.json lacks " + key)
    if boot["mode"] not in ("container", "vm"):
        raise BootError("bad mode")
    # (the provider, from the launcher's own table; absent from an older launcher's boot.json, which is RunPod's.  A
    #  value off the agent's table fails here, before anything is sent: sec2, Dec 9)
    boot.setdefault("provider", eradication.DEFAULT_PROVIDER)
    if not isinstance(boot["provider"], str) or boot["provider"] not in eradication.PROVIDERS:
        raise BootError("unknown provider")
    return boot


def _read_vm_file(d, name, uid):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=d)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or stat.S_IMODE(st.st_mode) != 0o600:
            raise BootError(name)
        chunks, got = [], 0
        while got <= VM_FILE_MAX:
            chunk = os.read(fd, VM_FILE_MAX + 1 - got)
            if not chunk:
                break
            chunks.append(chunk)
            got += len(chunk)
    finally:
        os.close(fd)
    data = b"".join(chunks)
    if len(data) > VM_FILE_MAX:
        raise BootError(name + " too large")
    return data


def _object(data):
    def no_dups(pairs):
        if len({k for k, _ in pairs}) != len(pairs):
            raise BootError("duplicate key")
        return dict(pairs)
    obj = json.loads(data.decode("utf-8"), object_pairs_hook=no_dups)
    if not isinstance(obj, dict):
        raise BootError("not an object")
    return obj


def read_vm_files(prefix):
    """VM mode: (boot, gate) from /run/sbgpu's boot.json and gate.json, each opened without following a link through
    the directory's fd, checked (regular, 0600, the launcher's owner), read once, bounded, and both removed before
    anything is parsed.  Anything else is a BootError or OSError."""
    uid = vmboot.owner_uid(prefix)
    run = os.open(prefix + "/run", vmboot.DIR_FLAGS)
    try:
        d = os.open("sbgpu", vmboot.DIR_FLAGS, dir_fd=run)
    finally:
        os.close(run)
    try:
        st = os.fstat(d)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or stat.S_IMODE(st.st_mode) != 0o700:
            raise BootError("/run/sbgpu")
        data = {}
        try:
            for name in ("boot.json", "gate.json"):
                data[name] = _read_vm_file(d, name, uid)
        finally:
            for name in ("boot.json", "gate.json"):
                try:
                    os.unlink(name, dir_fd=d)
                except FileNotFoundError:
                    pass
    finally:
        os.close(d)
    boot = _object(data["boot.json"])
    if sorted(boot) != VM_BOOT_KEYS or boot["mode"] != "vm":
        raise BootError("boot.json's keys")  # (a providerMachineId, in any form, included)
    if (not isinstance(boot["controlUrl"], str) or not boot["controlUrl"].startswith("https://")
            or not isinstance(boot["bootToken"], str) or not TOKEN_RE.fullmatch(boot["bootToken"])
            or not isinstance(boot["agentSha256"], str) or not SHA256_RE.fullmatch(boot["agentSha256"])
            or type(boot["enrollByBoottimeMs"]) is not int or boot["enrollByBoottimeMs"] <= 0):
        raise BootError("boot.json's values")
    gate = _object(data["gate.json"])
    if gate != {"v": 1, "pass": True, "fail": []} or type(gate["v"]) is not int or type(gate["pass"]) is not bool:
        raise BootError("gate.json")
    return boot, gate


def vm_transport(method, url, headers, body, timeout):
    """The VM enroll's transport: one https POST bounded as a whole, by CLOCK_BOOTTIME, by `timeout` (vmboot.post sets
    each socket operation's timeout to what is left of it)."""
    try:
        status, data, _ = vmboot.post(url, headers, body, boottime.boottime_ms() + int(timeout * 1000), RESPONSE_MAX)
    except Exception as e:
        raise ControlError(None, "network: %s" % type(e).__name__)
    return status, data


def gpu_info(run=owned.run):
    """{name, count, memoryMiB} of the first GPU type, from nvidia-smi; None without one."""
    try:
        r = run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
                capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    rows = [line.rsplit(",", 1) for line in r.stdout.splitlines() if "," in line] if r.returncode == 0 else []
    if not rows:
        return None
    try:
        return {"name": rows[0][0].strip()[:128], "count": len(rows), "memoryMiB": int(rows[0][1].strip())}
    except ValueError:
        return None


def enroll_request(boot, report, gpu, hostname):
    return {
        "bootToken": boot["bootToken"],
        "agentVersion": AGENT_VERSION,
        "agentSha256": boot["agentSha256"],
        "providerMachineId": boot["providerMachineId"] or None,
        "mode": boot["mode"],
        "eradication": report,
        "gpu": gpu,
        "hostname": hostname[:255],
    }


def idle_save():
    return {"state": "idle", "lastSavedAt": None, "progress": None, "error": None, "snapshotId": None}


def failed_save(word):
    return {"state": "failed", "lastSavedAt": None, "progress": None, "error": word, "snapshotId": None}


# (a command's save answer when no save was made for it: control's SaveFailure word (commands.ts SAVE_FAILURES))
NOT_SAVED = "unreadable"
FINISH_TRIES = 3  # (a final answer control didn't take is tried again, then left to control's deadline)
RESTORE_WORD = hoststop.RESTORE_FAILED[1]  # ("restoring": a home not yet restored is never saved)


def wake_sleep(wake):
    """The heartbeat's sleep: `s` seconds, or until a report wakes it, the wake then consumed (one report, one early
    heartbeat; never a busy loop)."""
    def sleep(s):
        if wake.wait(s):
            wake.clear()
    return sleep


class Agent:
    def __init__(self, control, enrolled, clock=time.monotonic, sleep=time.sleep, err=None):
        self.control = control
        self.incarnation = enrolled["incarnation"]
        beat = enrolled.get("heartbeatSeconds")
        self.heartbeat_s = min(max(beat if isinstance(beat, int) else 30, HEARTBEAT_MIN_S), HEARTBEAT_MAX_S)
        self.clock = clock
        self.sleep = sleep
        self.err = err or (lambda s: None)
        self.started = clock()
        self.done_commands = set()
        self.stop_requested = False
        self.save_now = None  # ((state, progress, error) the member service reports, e.g. the host's restore)
        self.saved = (None, None)  # ((snapshotId, lastSavedAt) of the last save the member service made)
        self.setup = None  # (the host install's `setup` for the heartbeat, once boot_install reports one)
        self.sent_save = None  # (the save field of the last heartbeat control took)
        self.wake = None  # (set by start: a report wakes the heartbeat at once)
        self.saving = False  # (the final save is running: its heartbeats go on, and a stop waits for its result)
        self.pending = []  # (the ids of the commands the final save answers, when it ends)
        self.final = None  # (the final save's answer, once it has ended: a later command gets the same)
        self.retry = None  # (#280, set during a hold: () -> a save status, one held save; None: no retry)
        self.retrying = None  # (the ids a held save running now will answer; None while none runs)
        self.retried = {}  # (each save command id a held save has answered, with that answer: a repeat gets it)
        self.retry_lock = threading.Lock()
        # (one heartbeat at a time, from its state's capture to its delivery: a later one never reaches control before an
        #  earlier, older one, whose state would then overwrite it (#289, cx3's round 2))
        self.beat_lock = threading.Lock()
        self.retry_thread = None  # (the held save running now, if any: the agent's exit waits a little for it)
        self.closed = False  # (the hold has ended (a stop, a revoke, a SIGTERM): no held save starts from now)
        self.pending_ops = {}  # (the op of each command waiting for the final save: a save one may save again)

    def report_save(self, state, progress=None, error=None, snapshot_id=None, last_saved_at=None):
        """The member service's save state for the next heartbeat (G13r: the host's restore; its final save), sent
        at once.  A save that made a snapshot names it, with its time."""
        if snapshot_id is not None:
            self.saved = (snapshot_id, last_saved_at)
        self.save_now = (state, progress, error)
        if self.wake is not None:
            self.wake.set()

    def report_setup(self, setup):
        """The host install's state (host.boot_install) for the heartbeat's `setup` (control #300: installing, then
        done or failed; done is sticky there), sent at once and in every heartbeat from then on."""
        self.setup = dict(setup)
        if self.wake is not None:
            self.wake.set()

    def beat_now(self, tries=3):
        """One heartbeat now, retried a little: the failed install's `setup` reaches control before the start ends."""
        for i in range(tries):
            try:
                with self.beat_lock:
                    self.control.heartbeat(self.heartbeat_request())
                return True
            except ControlError as e:
                if e.refused:
                    return False
                self.sleep(min(2 ** i, self.heartbeat_s))
        return False

    def save_field(self):
        save = idle_save()
        if self.save_now is not None:
            save["state"], save["progress"], save["error"] = self.save_now
        save["lastSavedAt"] = self.saved[1]
        if save["state"] == "idle":  # (a snapshot is named only by a finished save: never while restoring)
            save["snapshotId"] = self.saved[0]
        save["dirtyBytes"] = 0
        return save

    def heartbeat_request(self):
        return {
            "incarnation": self.incarnation,
            "uptimeS": int(self.clock() - self.started),
            "activity": {"lastTerminalInputAt": None, "lastJupyterActivityAt": None, "gpuUtilPct": None, "gpuMemUsedMiB": None},
            "idleSince": None,
            "save": self.save_field(),
            **({"setup": self.setup} if self.setup is not None else {}),
        }

    def answer(self, command_id, save):
        """A command's save status (commands.ts parse: idle names its snapshot, failed its word).  One control
        didn't take is forgotten as done, so its redelivery is answered again."""
        try:
            self.control.save_status({"incarnation": self.incarnation, "commandId": command_id, "save": save})
            self.done_commands.add(command_id)  # (taken, after a try that wasn't: done again)
            return True
        except ControlError as e:
            self.done_commands.discard(command_id)
            self.err("Save status: %s\n" % ("refused" if e.refused else "not delivered"))
            return False

    def refusal(self):
        """The answer to a save asked for while none can be made now: a home not yet restored (or whose restore
        failed) says "restoring" (G13r); otherwise the host saves only at its stop."""
        state, _, error = self.save_now or ("idle", None, None)
        word = RESTORE_WORD if state in ("restoring", "awaiting_key") or (state, error) == hoststop.RESTORE_FAILED \
            else NOT_SAVED
        return failed_save(word)

    def handle(self, command):
        """One command, once (by id).  Returns an exit code to stop with, or None to go on.  A stop (or a save) is
        answered with the final save's result: at once if it has ended, else once it does; a stop during the final
        save changes nothing, its heartbeats go on."""
        if command["id"] in self.done_commands:
            return None
        self.done_commands.add(command["id"])
        op = command["op"]
        if op == "revoke":
            return EXIT_REFUSED
        if op not in ("stop", "stop-after-save", "save"):
            return None  # an op this agent doesn't know: ignored, never guessed at
        if self.final is not None and op == "save" and self.retry is not None:
            return self.held_save(command["id"])
        if self.final is not None:  # (after the final save, a held one included: N4)
            self.answer(command["id"], self.final)
            # (a stop-after-save again, the one answered or a redelivery, never ends a hold: only a stop, a revoke or
            # control's refusal does)
            return EXIT_STOPPED if op == "stop" else None
        if self.saving:
            self.pending.append(command["id"])
            self.pending_ops[command["id"]] = op
            return None
        if op == "save":
            self.answer(command["id"], self.refusal())
            return None
        self.pending.append(command["id"])
        return EXIT_STOPPED

    def held_save(self, command_id):
        """#280: a save command while the pod is held.  Each new command id gets a held save of its own (one at a
        time: a command that comes while one runs waits for that one and gets its answer), run beside the heartbeats
        so they go on; a repeated id gets the answer it was given, with no new run.  The answer is that save's own:
        done with its snapshot (control then ends the hold with its stop) or failed with its word (held still).  It
        becomes the final answer a later stop gets."""
        with self.retry_lock:
            if command_id in self.retried:
                self.answer(command_id, self.retried[command_id])
                return None
            if self.retrying is not None:
                self.retrying.append(command_id)
                return None
            self.retrying = [command_id]

        def run():
            try:
                save = self.retry()
            except Exception as e:
                self.err("Held save: %s\n" % type(e).__name__)
                save = failed_save(NOT_SAVED)
            with self.retry_lock:
                ids, self.retrying = self.retrying, None
                self.final = save
                for i in ids:
                    self.retried[i] = save
            # (its outcome in a heartbeat first, as at the final save: once its done answer is taken, control may
            # end the hold and stop taking this agent's heartbeats)
            for attempt in range(FINISH_TRIES):
                if attempt:
                    self.sleep(attempt)
                if self.flush() is not None:
                    break
            for i in ids:
                for attempt in range(FINISH_TRIES):
                    if attempt:
                        self.sleep(attempt)
                    if self.answer(i, save):
                        break
        self.retry_thread = threading.Thread(target=run, daemon=True)
        self.retry_thread.start()
        return None

    def end_retry(self, wait_s):
        """The hold has ended: no held save starts from now, and one running (its run ended by the container-wide
        stop) gets up to `wait_s` to finish, so its run is reaped and its credential file removed."""
        self.closed = True
        t = self.retry_thread
        if t is not None:
            t.join(wait_s)

    def finish(self, save):
        """The final save has ended with `save` (a command's save status).  Its last word goes in a heartbeat first
        (control may stop taking this agent's heartbeats once the stop's command is closed); then the commands
        waiting for it, and any that heartbeat redelivers, are answered.  The heartbeat and each answer are tried
        FINISH_TRIES times, as the agent may end right after."""
        self.final = save
        commands = None
        for attempt in range(FINISH_TRIES):
            if attempt:
                self.sleep(attempt)
            commands = self.flush()
            if commands is not None:
                break
        for c in commands or ():
            if c.get("op") in ("stop", "stop-after-save", "save") and c.get("id") not in self.done_commands \
                    and c.get("id") not in self.pending:
                self.pending.append(c["id"])  # (answered below, with the same tries)
                self.pending_ops[c["id"]] = c.get("op")
        pending, self.pending = self.pending, []
        ops, self.pending_ops = self.pending_ops, {}
        for command_id in pending:
            if ops.get(command_id) == "save" and self.retry is not None:
                # (#280: a save command that came during the final save, or with its last heartbeat, is the hold's
                # first retry, never the failed save's answer)
                self.held_save(command_id)
                continue
            for attempt in range(FINISH_TRIES):
                if attempt:
                    self.sleep(attempt)
                if self.answer(command_id, save):
                    break

    def flush(self):
        """One more heartbeat if the save state has changed since control last took one (a failed restore, the final
        save's end), so the last word reaches control before the agent ends.  Returns its commands ([] when nothing
        needed sending), or None when control didn't take it."""
        with self.beat_lock:
            req = self.heartbeat_request()
            if req["save"] == self.sent_save:
                return []
            try:
                commands = self.control.heartbeat(req)
            except ControlError:
                return None
            self.sent_save = req["save"]
            return commands

    def run(self, max_beats=None):
        beats = 0
        backoff = 1
        while max_beats is None or beats < max_beats:
            beats += 1
            if self.stop_requested:
                return EXIT_STOPPED
            try:
                with self.beat_lock:
                    req = self.heartbeat_request()
                    commands = self.control.heartbeat(req)
                    self.sent_save = req["save"]
                backoff = 1
            except ControlError as e:
                if e.refused:
                    return EXIT_REFUSED
                self.sleep(min(backoff, self.heartbeat_s))
                backoff = min(backoff * 2, 60)
                continue
            for c in commands:
                code = self.handle(c)
                if code is not None:
                    return code
            self.sleep(self.heartbeat_s)
            if os.getpid() == 1:
                owned.reap()
        return EXIT_STOPPED


def terminal_env(home="/root"):
    """The environment terminals run with: the agent's own (allowlisted by the launcher), plus HOME and TERM."""
    env = dict(os.environ)
    env.setdefault("HOME", home)
    env.pop("SBGPU_PREFIX", None)
    return env


async def stop_member(lifecycle, err, drained):
    """lifecycle.stop(drained=) in a thread, run to its end.  A cancellation doesn't end the wait: the container-wide stop after
    it must not overtake the final save.  The cancellation goes on once the stop has ended; an error is reported."""
    if not drained:
        err("Final save skipped: the terminals' drain failed or left a process.\n")
    done = asyncio.ensure_future(asyncio.to_thread(lifecycle.stop, drained=drained))
    cancelled = None
    while True:
        try:
            await asyncio.shield(done)
        except asyncio.CancelledError as e:
            cancelled = e
            if not done.done():
                continue  # (the thread is still saving: wait for it again)
            if not done.cancelled() and done.exception() is not None:
                err("Final save: %s\n" % type(done.exception()).__name__)
        except Exception as e:
            err("Final save: %s\n" % type(e).__name__)
        break
    if cancelled is not None:
        raise cancelled
    return done.result() if done.done() and not done.cancelled() and done.exception() is None else None


async def save_beating(agent, wake, lifecycle, err, drained):
    """stop_member with the heartbeats going on beside it: control's watchdog sees the final save's progress, and a
    stop or save command that comes meanwhile waits for its result.  They end with it."""
    agent.stop_requested = False
    agent.saving = True
    beats = asyncio.ensure_future(asyncio.to_thread(agent.run))
    try:
        return await stop_member(lifecycle, err, drained)
    finally:
        agent.stop_requested = True
        wake.set()
        cancelled = None
        while not beats.done():  # (a cancellation waits for them too, then goes on)
            try:
                await asyncio.shield(beats)
            except asyncio.CancelledError as e:
                cancelled = e
            except BaseException:
                pass
        agent.saving = False
        if cancelled is not None:
            raise cancelled


def command_save(result):
    """The final save's status for the commands that wait for it (host.final_save's).  A host that never served
    (#258, as amended with gpu1): done with the snapshot its restore named (the home is that one, unchanged), else
    failed "restoring" (never restored or served: nothing to save, the last good snapshot stands; control ends that
    stop at once, never held).  Without either, no save was made."""
    if isinstance(result, dict) and result.get("state") == "never_served":
        snap = result.get("snapshot")
        if isinstance(snap, str) and host.ENGINE_SNAPSHOT.fullmatch(snap):
            return {"state": "idle", "lastSavedAt": None, "progress": None, "error": None, "snapshotId": snap}
        return failed_save(RESTORE_WORD)
    save = result.get("save") if isinstance(result, dict) else None
    return save if save is not None else failed_save(NOT_SAVED)


def unsaved(result):
    """Whether the stop leaves a home unsaved: its answer to control is failed, whatever the cause (the save cut,
    failed or skipped, no final credential, no claim, an error in the stop).  The agent then holds the pod and
    control decides what follows (@sagebrush's ruling: the agent never ends a pod whose home isn't saved; control's
    rules hold a first save and end a later one).  A host that never served (failed "restoring") has no home of its
    own to save, and is never held; nor is a stop with no outcome at all (no member service was stopped: a start
    still settling)."""
    if not isinstance(result, dict):
        return False
    save = command_save(result)
    return save["state"] == "failed" and save["error"] != RESTORE_WORD


async def hold(agent):
    """@sagebrush's ruling on #253: a final save that didn't finish never ends in the pod's destruction.  The agent
    stays up and keeps beating (its save state says failed, with why), so control keeps the pod and its data and
    alerts the operator, until control or the operator stops it (a stop or revoke command, or a refusal)."""
    agent.stop_requested = False
    loop = asyncio.get_running_loop()

    def on_term():  # (the agent is PID 1: a SIGTERM during the hold ends it, never ignored until a SIGKILL; N5)
        agent.stop_requested = True
        if agent.wake is not None:
            agent.wake.set()
    try:
        loop.add_signal_handler(signal.SIGTERM, on_term)
    except (NotImplementedError, RuntimeError, ValueError):
        pass
    try:
        return await asyncio.to_thread(agent.run)
    finally:
        try:
            loop.remove_signal_handler(signal.SIGTERM)
        except (NotImplementedError, RuntimeError, ValueError):
            pass


async def serve(agent, relay_url, container, stop_everything=proctree.stop_everything, cwd="/root", err=None,
                relay_sleep=asyncio.sleep, heartbeat_wake=None, lifecycle=None):
    """Heartbeats (agent.run, in a thread) and the relay leg with its terminals, until either ends; then the stop:
    the terminals, and in container mode every other process.  Returns the exit code.

    With a `lifecycle` (container mode: the member, the restore, provisioning), its start runs in a thread beside the
    heartbeats, so a slow handoff never starves them; if it fails the machine stops (exit 3), and so it does when the
    member service it started (the agent host) ends on its own while the machine serves.  At the stop, after the
    terminals and groups are drained, lifecycle.stop() ends the member's processes and makes the one final save,
    before anything container-wide."""
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    wake = heartbeat_wake or threading.Event()
    err = err or (lambda s: None)
    client = RelayClient(relay_url, lambda: agent.control.token, lambda host: Terminals(host, loop, cwd, terminal_env(cwd)),
                         proctree.LoopTimers(), err=err, sleep=relay_sleep)
    code = EXIT_STOPPED

    gate = getattr(lifecycle, "gate", None)

    def on_term():
        if gate is not None:
            gate.begin_stop()  # (at the signal itself: a pairing that ends while the relay winds down starts no host)
        agent.stop_requested = True
        wake.set()
        stop.set()
    try:
        loop.add_signal_handler(signal.SIGTERM, on_term)
    except (NotImplementedError, RuntimeError, ValueError):
        pass
    beats = asyncio.ensure_future(asyncio.to_thread(agent.run))
    relay = asyncio.ensure_future(client.run(stop))
    setup = asyncio.ensure_future(asyncio.to_thread(lifecycle.start)) if lifecycle is not None else None
    service = None
    try:
        waiting = [t for t in (beats, relay, setup) if t is not None]
        while True:
            await asyncio.wait(waiting, return_when=asyncio.FIRST_COMPLETED)
            if setup is not None and setup.done() and setup.exception() is None and not (beats.done() or relay.done()):
                waiting = [beats, relay]  # (the member is up: carry on until the heartbeats or the relay end)
                setup = None
                daemon = getattr(lifecycle, "daemon", None)
                if daemon is not None:  # (and its service watched: one that ends on its own ends the machine)
                    service = asyncio.ensure_future(service_ended(daemon.pid))
                    waiting.append(service)
                continue
            break
        if service is not None and service.done() and not (beats.done() or relay.done()):
            code = EXIT_REFUSED  # (the member service ended while the machine served: it serves no one now)
            err("Member service ended\n")
        elif setup is not None and setup.done() and setup.exception() is not None:
            code = EXIT_REFUSED  # (the member couldn't be set up: a failed restore or provisioning stops the machine)
            err("Setup: %s\n" % type(setup.exception()).__name__)
        elif relay.done() and isinstance(relay.exception(), Fatal):
            code = EXIT_REFUSED  # (revoked, or refused by the relay: the machine is stopping)
        elif relay.done() and relay.exception() is not None:
            code = EXIT_REFUSED
        elif beats.done():
            code = beats.result() if beats.exception() is None else EXIT_REFUSED
    finally:
        if gate is not None:
            gate.begin_stop()  # (the stop's first moment, before the relay and heartbeats are awaited: no host from now)
        if service is not None:
            service.cancel()
        # (whichever ended first, the other ends now)
        agent.stop_requested = True
        wake.set()
        stop.set()
        for t in (relay, beats):
            try:
                await t
            except BaseException:
                pass
        try:
            loop.remove_signal_handler(signal.SIGTERM)
        except (NotImplementedError, RuntimeError, ValueError):
            pass
        # (the machine's stop: the terminals' sessions by the tree rule, then the member's stop and final save, then, in
        # container mode, everything else.  The member's stop runs whatever happens in the drain before it, and the
        # container-wide stop whatever happens before it, a cleanup error or a cancellation included; it is called
        # synchronously, so nothing can come between; only then does an earlier error go on)
        drained = False  # (the final save only after the drain ran to its end and left no process)
        try:
            try:
                client.terms.stop_all()
                sessions_left = await drain_sessions(3.0)
                groups_left = await proctree.drain_groups(3.0)
                drained = not sessions_left and not groups_left
            finally:
                result = None
                if lifecycle is not None:
                    result = await save_beating(agent, wake, lifecycle, err, drained)
                held = lifecycle is not None and container and unsaved(result)
                if held:
                    held_save = getattr(lifecycle, "held_save", None)
                    member = getattr(lifecycle, "member", None)
                    if callable(held_save) and member is not None:  # (#280: each new save command saves again; set
                        agent.retry = lambda: command_save(           #  before finish, so one already waiting runs)
                            held_save(member, may_run=lambda: not agent.closed))
                # (the stop commands get the final save's result; then its last word in a heartbeat)
                await asyncio.to_thread(agent.finish, command_save(result))
                if held:
                    err("Final save didn't finish: holding the machine and its data.\n")
                    try:
                        await hold(agent)
                    finally:
                        agent.closed = True  # (no held save starts once the hold has ended)
        finally:
            if container:
                host.quiesce_pairings()  # (a pairing still running: its deadline timer signals nothing after this)
                try:
                    left = stop_everything()
                    if left:
                        err("Processes still there after the stop: %d.\n" % len(left))
                except Exception as e:
                    err("stop_everything: %s\n" % e)
                # (a held save still running had its run ended just now: it is reaped and its credential file removed)
                await asyncio.to_thread(agent.end_retry, RETRY_END_S)
    return code


SERVICE_POLL_S = 1.0
RETRY_END_S = 20.0  # (at the agent's exit: how long a held save whose run was just ended gets to finish)


async def service_ended(pid, every=SERVICE_POLL_S, waitid=os.waitid):
    """Returns once the child `pid` has exited, without reaping it: the member's stop still signals its process group
    by that id, which stays the service's only while it is unreaped (provision.stop)."""
    while True:
        try:
            if waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
                return
        except ChildProcessError:
            return  # (already reaped: it has exited)
        await asyncio.sleep(every)


def vm_failed(word, err=None):
    (err or sys.stderr.write)('SBGPU-AGENT {"v":1,"fail":["%s"]}\n' % word)
    return EXIT_REFUSED


def enroll_retrying(control, request, left_s, sleep=time.sleep, jitter=random.random):
    """control.enroll, retried while control answers 503 notReady (the machine isn't running yet as the provider sees
    it) and `left_s()` (seconds) leaves room for the wait and another request; any other failure is raised at once.
    The time left is checked again just before every request (a wait may wake late), and each request's timeout is
    held to what is left."""
    last = None
    while True:
        left = left_s()
        if left < REQUEST_MIN_MS / 1000:
            raise last or ControlError(None, "no time left to enroll")
        try:
            return control.enroll(request, timeout=max(1.0, min(ENROLL_TIMEOUT_MAX_S, left - 1)))
        except ControlError as e:
            wait = NOT_READY_WAIT_S + jitter()  # (5 to 6 s: machines launched together don't retry in step)
            if not e.not_ready or left_s() - wait < REQUEST_MIN_MS / 1000:
                raise
            last = e
            sleep(wait)


def container_left_s(clock=time.monotonic):
    """left_s for container mode: CONTAINER_ENROLL_WINDOW_S from now."""
    end = clock() + CONTAINER_ENROLL_WINDOW_S
    return lambda: end - clock()


def start_vm(prefix, transport=None, run_gpu=owned.run, max_beats=None, sleep=None, cwd="/root",
             relay_sleep=asyncio.sleep, hostname=socket.gethostname, err=None, enroll_sleep=time.sleep):
    """VM mode, from the two files to the end.  Returns the exit code."""
    try:
        boot, gate = read_vm_files(prefix)
    except (OSError, ValueError, BootError):
        return vm_failed("boot-files", err)
    deadline = boot["enrollByBoottimeMs"]
    if deadline - boottime.boottime_ms() < START_MIN_MS:
        return vm_failed("enroll-late", err)
    request = {"bootToken": boot["bootToken"], "agentVersion": AGENT_VERSION, "agentSha256": boot["agentSha256"],
               "mode": "vm", "gate": gate, "gpu": gpu_info(run_gpu), "hostname": hostname()[:253]}
    left = deadline - boottime.boottime_ms()
    if left < REQUEST_MIN_MS:
        return vm_failed("enroll-late", err)
    control = Control(boot["controlUrl"], transport or vm_transport)
    try:
        enrolled = enroll_retrying(control, request, lambda: (deadline - boottime.boottime_ms()) / 1000, sleep=enroll_sleep)
    except ControlError:
        return vm_failed("enroll", err)
    if not isinstance(enrolled.get("incarnation"), int) or not isinstance(enrolled.get("relayUrl"), str):
        return vm_failed("enroll", err)
    control.transport = transport or https_transport
    wake = threading.Event()
    agent = Agent(control, enrolled, sleep=sleep or wake_sleep(wake), err=err)
    if max_beats is not None:
        run = agent.run
        agent.run = lambda: run(max_beats=max_beats)
    return asyncio.run(serve(agent, enrolled["relayUrl"], False, cwd=cwd, relay_sleep=relay_sleep, heartbeat_wake=wake))


def start(prefix, transport=None, proc="/proc", pid=None, run_gpu=owned.run, max_beats=None, sleep=None,
          stop_everything=proctree.stop_everything, cwd="/root", relay_sleep=asyncio.sleep, enroll_sleep=time.sleep,
          lifecycle=host.host_lifecycle):
    """Everything from boot.json to the end, in container mode.  Returns the exit code.  `lifecycle` makes the
    member's life cycle from (control, the enroll answer): by default the agent host as the member's service
    (host.host_lifecycle); None runs without one (tests of the transport alone)."""
    try:
        boot = read_boot(prefix)
    except (OSError, ValueError, BootError):
        return EXIT_REFUSED
    control = Control(boot["controlUrl"], transport) if transport else Control(boot["controlUrl"])
    report, reason = eradication.run_checks(proc=proc, root=prefix, pid=pid, container=boot["mode"] == "container",
                                           provider=boot["provider"])
    if reason is not None:
        # (the processes check's closed-form diagnostic, report only: SEC D1-D5; or, when the abort is the ssh check's,
        #  that check's (SEC, Dec 9: sub-check, home class, counts))
        try:
            failed = [c.get("name") for c in report.get("checks", []) if isinstance(c, dict) and c.get("ok") is not True]
            me = os.getpid() if pid is None else pid
            if "processes" in failed:
                diagnostic = eradication.processes_diagnostic(proc, me)
            elif reason == "ssh-access":
                diagnostic = eradication.ssh_diagnostic(proc, prefix, me, container=boot["mode"] == "container")
            else:
                diagnostic = None
        except Exception:
            diagnostic = None  # (a report it can't read: the abort goes without one)
        # (the container's log names the failing check FIRST: control ends the pod before it answers the abort (Codex on
        #  #794), and the write never waits or raises, so it can't hold the abort back)
        log_line(lambda: eradication.abort_line(report, reason, diagnostic))
        try:
            control.abort(boot["bootToken"], reason, diagnostic)
        except ControlError:
            pass  # control terminates an unenrolled machine within its TTL anyway
        return EXIT_REFUSED
    try:
        enrolled = enroll_retrying(control, enroll_request(boot, report, gpu_info(run_gpu), socket.gethostname()),
                                   container_left_s(), sleep=enroll_sleep)
    except ControlError:
        return EXIT_REFUSED
    if not isinstance(enrolled.get("incarnation"), int) or not isinstance(enrolled.get("relayUrl"), str):
        return EXIT_REFUSED
    wake = threading.Event()
    agent = Agent(control, enrolled, sleep=sleep or wake_sleep(wake), err=sys.stderr.write)
    if max_beats is not None:
        run = agent.run
        agent.run = lambda: run(max_beats=max_beats)
    agent.wake = wake
    container = boot["mode"] == "container"
    life = lifecycle(control, enrolled) if container and lifecycle is not None else None
    hooks = getattr(life, "hooks", None)
    if isinstance(hooks, dict):  # (the host's restore, as the heartbeat's save state)
        hooks["restore"] = lambda line: agent.report_save(*hoststop.restore_save(line))
        hooks["save"] = agent.report_save  # (the host's final save at the stop)
        hooks["setup"] = agent.report_setup  # (the host install at boot, as the heartbeat's setup)
        hooks["setup_flush"] = agent.beat_now
    return asyncio.run(serve(agent, enrolled["relayUrl"], container, stop_everything=stop_everything,
                             cwd=cwd, relay_sleep=relay_sleep, heartbeat_wake=wake, lifecycle=life))


def main():
    prefix = os.environ.get("SBGPU_PREFIX", "")
    if sys.argv[1:] == ["vm"]:
        raise SystemExit(start_vm(prefix))
    raise SystemExit(start(prefix))
