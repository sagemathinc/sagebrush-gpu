"""LOCAL DEVELOPMENT ONLY: a machine for the local full stack (control in Miniflare, the UI, the mock providers),
so that starting a machine in the UI gives a live, enrolled machine with real terminals on this computer.

It is the real agent's life cycle (enroll, heartbeats and their commands, the relay leg and its terminals) with three
differences, each of which only a loopback control plane accepts:
  - control is reached over plain http, and only on a loopback address, 127.0.0.0/8 or ::1 (a name, "localhost" included, is refused);
  - the container eradication checks are reported as passed without being run: this computer is not a fresh container,
    and nothing secret is in it;
  - nothing is stopped but the agent's own terminals (container mode's stop of every other process would end this
    computer's).
The launcher never runs this module, and the production agent has no path to it.

What the mock starts is a small supervisor (cli), and the agent is its child (`--agent`).  The supervisor makes itself
a child subreaper (Linux), so a terminal session the agent started is re-parented to it if the agent dies, even a
session in a group and session of its own.  When the agent has exited, whatever is left under the supervisor is
SIGKILLed and reaped until nothing is: contain().  It signals only its own children, which can't be reaped (and their
pids can't be reused) by anyone but it.  On SIGTERM it lets the agent stop its terminals (the tree rule), and SIGKILLs
the agent if it hasn't exited within SUPERVISOR_GRACE_S, and contains after another SUPERVISOR_GRACE_S even if the
agent hasn't exited by then; containment is bounded by CONTAIN_S and never blocks.  The mock's own grace is past all
three, so it never kills the supervisor mid-containment.  Where it can't be a subreaper (not Linux) it
refuses to start.

    python3 -I -S packages/machine/agent/sbgpu-agent/sbgpu_agent/local.py CONTROL_URL PROVIDER_MACHINE_ID AGENT_SHA256
    (the boot token on stdin, one line)

Exit codes as the agent's: 0 stopped as asked, 3 refused, 2 a usage error."""

import asyncio
import ctypes
import ipaddress
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sbgpu_agent import eradication, main  # noqa: E402
from sbgpu_agent.control import RESPONSE_MAX, Control, ControlError, Watchdog, bounded_handlers  # noqa: E402

EXIT_USAGE = 2
TOKEN_MAX = 512
SUPERVISOR_GRACE_S = 4  # (the agent's terminal stop takes about 2 s)
CONTAIN_S = 20  # (containment's wall-clock bound; the mock's grace, local-machine.ts, is past both, pinned by a row)
CONTAIN_POLL_S = 0.01
CONTAIN_ROUNDS_MAX = 10000  # (a process that forks faster than it is killed: give up, and say so)
PR_SET_CHILD_SUBREAPER = 36


def loopback(url, schemes=("http", "https")):
    """Whether url is one of `schemes` (http(s), or ws(s) for the relay) to this computer only: a loopback IP literal
    (127.0.0.0/8, ::1).  No name is taken, "localhost" included: what a name resolves to isn't this check's to know."""
    try:
        u = urllib.parse.urlsplit(url)
        if u.scheme not in schemes or not u.hostname or u.username or u.password:
            return False
    except (ValueError, TypeError):  # (a malformed bracketed host, a non-string)
        return False
    try:
        return ipaddress.ip_address(u.hostname).is_loopback
    except ValueError:
        return False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(newurl, code, "the control plane doesn't redirect", headers, fp)


def loopback_transport(method, url, headers, body, timeout):
    """(status, body) of one request to a loopback control plane; anything else is refused before any connection.
    Bounded as a whole by `timeout`, as https_transport is."""
    if not loopback(url):
        raise ControlError(None, "local mode talks to a loopback control plane only")
    deadline = time.monotonic() + timeout
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    with Watchdog(deadline) as wd:
        try:  # (the error branch reads a body too: it is under the same mapping)
            try:
                # (no proxy from the environment: the request goes straight to this computer)
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect, *bounded_handlers(wd))
                with opener.open(req, timeout=timeout) as r:
                    answer = r.status, r.read(RESPONSE_MAX + 1)
            except urllib.error.HTTPError as e:
                with e:  # (closed once read)
                    answer = e.code, e.read(RESPONSE_MAX + 1) if e.fp else b""
        except Exception as e:  # (as vm_transport: whatever escapes the opener is a network failure, never a crash)
            raise ControlError(None, "network: deadline" if wd.expired() else "network: %s" % type(e).__name__)
    if wd.expired():
        raise ControlError(None, "network: deadline")
    return answer


def passed_report():
    """The eradication report, every check marked passed (local only: the checks are not run here)."""
    return {"ok": True, "checks": [{"name": name, "ok": True} for name, _ in eradication.CHECKS]}


def run(control_url, provider_machine_id, agent_sha256, token, transport=loopback_transport, cwd=None,
        max_beats=None, sleep=None, relay_sleep=asyncio.sleep, hostname=socket.gethostname, enroll_sleep=time.sleep):
    if not loopback(control_url):
        return EXIT_USAGE
    boot = {"controlUrl": control_url, "mode": "container", "bootToken": token,
            "providerMachineId": provider_machine_id, "agentSha256": agent_sha256}
    control = Control(control_url, transport)
    try:
        enrolled = main.enroll_retrying(control, main.enroll_request(boot, passed_report(), None, hostname()),
                                        main.container_left_s(), sleep=enroll_sleep)  # (container mode's policy)
    except ControlError:
        return main.EXIT_REFUSED
    if not isinstance(enrolled.get("incarnation"), int) or not isinstance(enrolled.get("relayUrl"), str):
        return main.EXIT_REFUSED
    if not loopback(enrolled["relayUrl"], ("ws", "wss")):
        return main.EXIT_REFUSED  # (the relay gets the machine token: it stays on this computer too)
    wake = threading.Event()
    agent = main.Agent(control, enrolled, sleep=sleep or (lambda s: wake.wait(s)))
    if max_beats is not None:
        beats = agent.run
        agent.run = lambda: beats(max_beats=max_beats)
    return asyncio.run(main.serve(agent, enrolled["relayUrl"], False, cwd=cwd or os.getcwd(),
                                  relay_sleep=relay_sleep, heartbeat_wake=wake))


def set_subreaper():
    """Whether this process is now a child subreaper (Linux only)."""
    try:
        return ctypes.CDLL(None, use_errno=True).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
    except (OSError, AttributeError):
        return False


def own_children(task_dir="/proc/self/task"):
    """The pids whose parent is this process (zombies included): its threads' children files where the kernel has
    them (a few small reads a round), else a scan of /proc."""
    try:
        kids = set()
        for tid in os.listdir(task_dir):
            with open(os.path.join(task_dir, tid, "children"), "rb") as f:
                kids.update(int(p) for p in f.read().split())
        return kids
    except (OSError, ValueError):
        pass
    me = os.getpid()
    kids = set()
    try:
        names = os.listdir("/proc")
    except OSError:
        return kids
    for name in names:
        if not name.isdigit():
            continue
        try:
            with open("/proc/%s/stat" % name, "rb") as f:
                stat = f.read()
        except OSError:
            continue  # (gone meanwhile)
        fields = stat[stat.rfind(b")") + 2:].split()  # (after the command name, which may hold spaces)
        if len(fields) > 1 and fields[1] == str(me).encode():
            kids.add(int(name))
    return kids


def contain(children=own_children, kill=os.kill, reap=os.waitpid, log=lambda line: None, clock=time.monotonic,
            sleep=time.sleep):
    """SIGKILLs and reaps this process's children until it has none.  As a subreaper, a killed child's descendants
    become its children and are ended in a later round.  Only its own unreaped children are ever signalled.  Nothing
    in a round blocks (WNOHANG: a child not yet reapable is met again in the next round), so it is bounded by
    CONTAIN_ROUNDS_MAX rounds and CONTAIN_S seconds, after which it gives up and says so."""
    me = os.getpid()
    deadline = clock() + CONTAIN_S
    for _ in range(CONTAIN_ROUNDS_MAX):
        if clock() >= deadline:
            log("processes still appearing after %d s; left running" % CONTAIN_S)
            return False
        kids = {k for k in children() if isinstance(k, int) and k > 1 and k != me}
        if not kids:
            return True
        for k in kids:
            if clock() >= deadline:
                break  # (checked per child too: the round's work counts against the bound)
            try:
                kill(k, signal.SIGKILL)
            except ProcessLookupError:
                pass
        for k in kids:
            if clock() >= deadline:
                break
            try:
                reap(k, os.WNOHANG)
            except ChildProcessError:
                pass
        sleep(CONTAIN_POLL_S)
    log("processes still appearing after %d rounds; left running" % CONTAIN_ROUNDS_MAX)
    return False


def supervise(argv, token, popen=subprocess.Popen, contain=contain, set_subreaper=set_subreaper,
              clock=time.monotonic, sleep=time.sleep, install=signal.signal, grace_s=SUPERVISOR_GRACE_S):
    """Runs the agent as this process's child and, once it has exited, ends whatever is left under this process."""
    say = lambda line: sys.stderr.write("local.py: %s\n" % line)
    if not set_subreaper():
        say("can't be a subreaper here (Linux only): not started, since a terminal could outlive its machine")
        return main.EXIT_REFUSED
    stop = []
    install(signal.SIGTERM, lambda *_: stop.append(clock()))
    child = popen([sys.executable, "-I", "-S", os.path.abspath(__file__), "--agent"] + list(argv),
                  stdin=subprocess.PIPE)
    try:
        child.stdin.write((token + "\n").encode())
        child.stdin.close()
    except OSError:
        pass  # (an agent that is already gone: its exit says why)
    forwarded = killed = False
    while True:
        rc = child.poll()
        if rc is not None:
            break
        if stop and not forwarded:
            forwarded = True
            child.send_signal(signal.SIGTERM)  # (its own unreaped child: the agent stops its terminals)
        if stop and not killed and clock() - stop[0] >= grace_s:
            killed = True
            child.kill()
        if killed and clock() - stop[0] >= 2 * grace_s:
            say("the agent outlived SIGKILL; containing anyway")  # (it is still a child: contain() meets it again)
            rc = -signal.SIGKILL
            break
        sleep(0.05)
    contain(log=say)
    return rc if rc >= 0 else 128 - rc


def cli(argv=None, stdin=None):
    argv = sys.argv[1:] if argv is None else argv
    stdin = sys.stdin if stdin is None else stdin
    agent = argv[:1] == ["--agent"]
    if agent:
        argv = argv[1:]
    if len(argv) != 3:
        sys.stderr.write("usage: local.py CONTROL_URL PROVIDER_MACHINE_ID AGENT_SHA256 (boot token on stdin)\n")
        return EXIT_USAGE
    line = stdin.readline(TOKEN_MAX + 2)
    token = line[:-1] if line.endswith("\n") else line
    if not token or len(token.encode("utf-8", "surrogatepass")) > TOKEN_MAX or token != token.strip():
        return EXIT_USAGE  # (bytes, not characters, and no padding: the token as given or not at all)
    if not agent:
        return supervise(argv, token)
    return run(argv[0], argv[1], argv[2], token)


if __name__ == "__main__":
    raise SystemExit(cli())
