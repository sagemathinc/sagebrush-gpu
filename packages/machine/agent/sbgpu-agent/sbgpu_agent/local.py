"""LOCAL DEVELOPMENT ONLY: a machine for the local full stack (control in Miniflare, the UI, the mock providers),
so that starting a machine in the UI gives a live, enrolled machine with real terminals on this computer.

It is the real agent's life cycle (enroll, heartbeats and their commands, the relay leg and its terminals) with three
differences, each of which only a loopback control plane accepts:
  - control is reached over plain http, and only on 127.0.0.1, ::1 or localhost (anything else is refused);
  - the container eradication checks are reported as passed without being run: this computer is not a fresh container,
    and nothing secret is in it;
  - nothing is stopped but the agent's own terminals (container mode's stop of every other process would end this
    computer's).
The launcher never runs this module, and the production agent has no path to it.

    python3 -I -S packages/machine/agent/sbgpu-agent/sbgpu_agent/local.py CONTROL_URL PROVIDER_MACHINE_ID AGENT_SHA256
    (the boot token on stdin, one line)

Exit codes as the agent's: 0 stopped as asked, 3 refused, 2 a usage error."""

import asyncio
import ipaddress
import os
import socket
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sbgpu_agent import eradication, main  # noqa: E402
from sbgpu_agent.control import RESPONSE_MAX, Control, ControlError  # noqa: E402

EXIT_USAGE = 2
TOKEN_MAX = 512


def loopback(url, schemes=("http", "https")):
    """Whether url is one of `schemes` (http(s), or ws(s) for the relay) to this computer only."""
    try:
        u = urllib.parse.urlsplit(url)
        if u.scheme not in schemes or not u.hostname or u.username or u.password:
            return False
    except (ValueError, TypeError):  # (a malformed bracketed host, a non-string)
        return False
    if u.hostname == "localhost":
        return True
    try:
        return ipaddress.ip_address(u.hostname).is_loopback
    except ValueError:
        return False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(newurl, code, "the control plane doesn't redirect", headers, fp)


def loopback_transport(method, url, headers, body, timeout):
    """(status, body) of one request to a loopback control plane; anything else is refused before any connection."""
    if not loopback(url):
        raise ControlError(None, "local mode talks to a loopback control plane only")
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        # (no proxy from the environment: the request goes straight to this computer)
        with urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect).open(req, timeout=timeout) as r:
            return r.status, r.read(RESPONSE_MAX + 1)
    except urllib.error.HTTPError as e:
        return e.code, e.read(RESPONSE_MAX + 1) if e.fp else b""
    except (urllib.error.URLError, OSError) as e:
        raise ControlError(None, "network: %s" % type(e).__name__)


def passed_report():
    """The eradication report, every check marked passed (local only: the checks are not run here)."""
    return {"ok": True, "checks": [{"name": name, "ok": True} for name, _ in eradication.CHECKS]}


def run(control_url, provider_machine_id, agent_sha256, token, transport=loopback_transport, cwd=None,
        max_beats=None, sleep=None, relay_sleep=asyncio.sleep, hostname=socket.gethostname):
    if not loopback(control_url):
        return EXIT_USAGE
    boot = {"controlUrl": control_url, "mode": "container", "bootToken": token,
            "providerMachineId": provider_machine_id, "agentSha256": agent_sha256}
    control = Control(control_url, transport)
    try:
        enrolled = control.enroll(main.enroll_request(boot, passed_report(), None, hostname()))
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


def cli(argv=None, stdin=None):
    argv = sys.argv[1:] if argv is None else argv
    stdin = sys.stdin if stdin is None else stdin
    if len(argv) != 3:
        sys.stderr.write("usage: local.py CONTROL_URL PROVIDER_MACHINE_ID AGENT_SHA256 (boot token on stdin)\n")
        return EXIT_USAGE
    token = stdin.readline(TOKEN_MAX + 1).strip()
    if not token or len(token) > TOKEN_MAX:
        return EXIT_USAGE
    return run(argv[0], argv[1], argv[2], token)


if __name__ == "__main__":
    raise SystemExit(cli())
