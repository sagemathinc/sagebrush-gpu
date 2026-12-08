"""The agent's client for the control plane's /v1/agent/* endpoints (@sbgpu/api routes.ts): JSON over https only,
bounded responses, explicit timeouts.  The transport is injectable so tests run without a network."""

import http.client
import json
import re
import socket
import threading
import time
import urllib.error
import urllib.request

RESPONSE_MAX = 1024 * 1024  # bytes of any control-plane answer
TIMEOUT_S = 20
AGENT_VERSION = "0.0.1"  # (the protocol version enroll reports; main.py's)
# Every control request names the agent: Cloudflare in front of control refuses urllib's default "Python-urllib/x.y"
# with its own 403 ("error code: 1010") before control sees the request, so with it no enroll ever arrived and every
# container launch ran out its create deadline (the DEV pod check, Dec 7)
USER_AGENT = "sbgpu-agent/" + AGENT_VERSION


PROVISION_HANDOFFS = 3  # (@sbgpu/api AGENT_PROVISION_HANDOFFS)
PROVISION_TOKEN_MAX_BYTES = 4096  # (@sbgpu/api PROVISION_TOKEN_MAX_BYTES)
REMOTE_ID_RE = re.compile(r"\Ar[A-Za-z0-9_-]{1,127}\Z")  # (@sbgpu/api REMOTE_ID_PATTERN)


def _unique(pairs):
    """json's object_pairs_hook: an object whose keys are each said once, else ValueError."""
    out = dict(pairs)
    if len(out) != len(pairs):
        raise ValueError("a repeated key")
    return out


class ControlError(Exception):
    """A refused or failed call.  `status` is the HTTP status, or None for a network or format failure; `code` the
    answer's error code (a short word, or None)."""

    def __init__(self, status, message, code=None):
        Exception.__init__(self, message)
        self.status = status
        self.code = code

    @property
    def not_ready(self):
        """503 notReady, enroll's only retryable answer: the machine isn't running yet as the provider sees it."""
        return self.status == 503 and self.code == "notReady"

    @property
    def refused(self):
        """401 or 403: this machine's token or boot token is no good; the agent stops for good (exit 3)."""
        return self.status in (401, 403)


class _HttpsOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(newurl, code, "the control plane doesn't redirect", headers, fp)


class Watchdog:
    """Bounds one request as a whole: the name lookup waits only for what is left, every socket is registered before it
    connects and shut down once `deadline` (on `clock`) passes, so no phase (lookup, connect, TLS, the status line and
    headers, the body) runs past it; a blocked connect or read returns at once.  `expired()` says the deadline passed
    (the timer fired, or the clock says so), and then nothing the request returned is used."""

    def __init__(self, deadline, clock=time.monotonic, resolve=socket.getaddrinfo):
        self.deadline, self.clock, self.resolve = deadline, clock, resolve
        self.socks, self.fired, self.lock = [], False, threading.Lock()
        self.timer = threading.Timer(max(0.0, deadline - clock()), self.fire)
        self.timer.daemon = True

    def left(self):
        return self.deadline - self.clock()

    def expired(self):
        return self.fired or self.left() <= 0

    def lookup(self, host, port):
        """getaddrinfo, waited for no longer than what is left (it has no timeout of its own; a lookup that outlives
        the deadline is left to finish in its daemon thread, and its answer is dropped)."""
        out = {}

        def run():
            try:
                out["infos"] = self.resolve(host, port, 0, socket.SOCK_STREAM)
            except Exception as e:  # (any failure is the lookup's answer, never the thread's)
                out["error"] = e
        t = threading.Thread(target=run, daemon=True)
        t.start()
        t.join(max(0.0, self.left()))
        if t.is_alive() or self.expired():
            raise socket.timeout("deadline")
        if "error" in out:
            raise out["error"]
        return out["infos"]

    def create_connection(self, address, timeout=None, source_address=None, **_):
        """socket.create_connection's job, under the deadline: each socket is registered before it connects."""
        if self.expired():
            raise socket.timeout("deadline")
        host, port = address
        err = None
        for family, kind, proto, _, addr in self.lookup(host, port):
            if self.expired():
                raise socket.timeout("deadline")
            try:
                s = self.register(socket.socket(family, kind, proto))
            except OSError as e:  # (this family may be unsupported here: the next address is tried)
                err = e
                continue
            left = self.left()
            if left <= 0:  # (the deadline can pass after the check above; settimeout would refuse a negative)
                s.close()
                raise socket.timeout("deadline")
            limit = timeout if isinstance(timeout, (int, float)) else None
            s.settimeout(min(limit, left) if limit is not None else left)
            try:
                if source_address:
                    s.bind(source_address)
                s.connect(addr)
                return s
            except OSError as e:
                err = e
                s.close()
        raise err or OSError("no address for %s" % host)

    def register(self, s):
        """`s` shut down at the deadline (at once if it has passed, by the timer or by the clock)."""
        with self.lock:
            self.socks.append(s)
            if self.expired():
                _shut(s)
        return s

    def fire(self):
        with self.lock:
            self.fired = True
            for s in self.socks:
                _shut(s)

    def __enter__(self):
        self.timer.start()
        return self

    def __exit__(self, *a):
        self.timer.cancel()
        return False


def _shut(s):
    try:
        s.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass  # (already closed)


class _WatchedContext:
    """An ssl context whose wrap_socket hands the TLS socket to the watchdog before the handshake (the wrap detaches
    the raw socket, so shutting that one would no longer stop a stalled handshake) and holds the handshake to what is
    left; everything else is the context's own."""

    def __init__(self, context, watchdog):
        self._context, self._watchdog = context, watchdog

    def __getattr__(self, name):
        return getattr(self._context, name)

    def wrap_socket(self, sock, **k):
        k["do_handshake_on_connect"] = False
        tls = self._watchdog.register(self._context.wrap_socket(sock, **k))
        left = self._watchdog.left()
        if left <= 0:
            tls.close()
            raise socket.timeout("deadline")
        try:
            limit = tls.gettimeout()
            tls.settimeout(min(limit, left) if limit is not None else left)
            tls.do_handshake()
        except BaseException:
            tls.close()  # (as ssl's own wrap does when its handshake fails)
            raise
        return tls


def bounded_handlers(watchdog):
    """urllib handlers whose connections open their sockets through `watchdog` (http and https); each carries it as
    `.watchdog`."""
    def connection(base):
        class Conn(base):
            def __init__(self, *a, **k):
                base.__init__(self, *a, **k)
                self._create_connection = watchdog.create_connection  # (the raw socket: lookup and connect)
                if getattr(self, "_context", None) is not None:
                    self._context = _WatchedContext(self._context, watchdog)  # (the TLS handshake)
        return Conn

    class Http(urllib.request.HTTPHandler):
        def http_open(self, req):
            return self.do_open(connection(http.client.HTTPConnection), req)

    class Https(urllib.request.HTTPSHandler):
        def https_open(self, req):
            return self.do_open(connection(http.client.HTTPSConnection), req, context=self._context)
    handlers = Http(), Https()
    for h in handlers:
        h.watchdog = watchdog
    return handlers


def https_transport(method, url, headers, body, timeout, clock=time.monotonic):
    """(status, body bytes) for one request; https only, no redirects followed; bounded as a whole by `timeout`: a
    request the Watchdog ended, or that ended after its deadline, is ControlError("network: deadline"), and nothing it
    returned is used."""
    if not url.startswith("https://"):
        raise ControlError(None, "the control URL must be https")
    deadline = clock() + timeout
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    with Watchdog(deadline, clock) as wd:
        try:  # (the error branch reads a body too: it is under the same mapping)
            try:
                with urllib.request.build_opener(_HttpsOnly, *bounded_handlers(wd)).open(req, timeout=timeout) as r:
                    answer = r.status, r.read(RESPONSE_MAX + 1)
            except urllib.error.HTTPError as e:
                with e:  # (closed once read)
                    answer = e.code, e.read(RESPONSE_MAX + 1) if e.fp else b""
        except Exception as e:  # (as vm_transport: whatever escapes the opener is a network failure, never a crash)
            raise ControlError(None, "network: deadline" if wd.expired() else "network: %s" % type(e).__name__)
    if wd.expired():
        raise ControlError(None, "network: deadline")
    return answer


class Control:
    def __init__(self, base_url, transport=https_transport):
        self.base = base_url.rstrip("/")
        self.transport = transport
        self.token = None  # the agent token, once enrolled

    def post(self, path, payload, auth=True, timeout=TIMEOUT_S):
        """One request; its answer an object whose keys are each said once (a repeated key, whose value JSON leaves
        to the parser, is no answer: ControlError)."""
        headers = {"content-type": "application/json", "accept": "application/json", "user-agent": USER_AGENT}
        if auth:
            if not self.token:
                raise ControlError(None, "no agent token")
            headers["authorization"] = "Bearer " + self.token
        body = json.dumps(payload, separators=(",", ":")).encode()
        status, data = self.transport("POST", self.base + path, headers, body, timeout)
        if len(data) > RESPONSE_MAX:
            raise ControlError(status, "response too large")
        try:
            parsed = json.loads(data.decode("utf-8"), object_pairs_hook=_unique) if data else {}
        except ValueError:
            raise ControlError(status, "response isn't JSON")
        if not 200 <= status < 300:
            err = parsed.get("error") if isinstance(parsed, dict) else None
            code = err.get("code") if isinstance(err, dict) else None
            code = code if isinstance(code, str) and len(code) <= 64 else None
            raise ControlError(status, "HTTP %d %s" % (status, code or ""), code)
        if not isinstance(parsed, dict):
            raise ControlError(status, "response isn't an object")
        return parsed

    def enroll(self, request, timeout=TIMEOUT_S):
        r = self.post("/v1/agent/enroll", request, auth=False, timeout=timeout)
        token = r.get("agentToken")
        if not isinstance(token, str) or not token:
            raise ControlError(None, "enroll gave no agent token")
        self.token = token
        return r

    def abort(self, boot_token, reason, diagnostic=None):
        body = {"bootToken": boot_token, "reason": reason}
        if diagnostic is not None:
            body["diagnostic"] = diagnostic  # (the processes check's closed-form report: SEC D2; control drops it if off-shape)
        return self.post("/v1/agent/abort", body, auth=False)

    def heartbeat(self, request):
        r = self.post("/v1/agent/heartbeat", request)
        token = r.get("agentToken")
        if isinstance(token, str) and token:
            self.token = token
        commands = r.get("commands", [])
        if not isinstance(commands, list):
            raise ControlError(None, "heartbeat commands isn't a list")
        return [c for c in commands if isinstance(c, dict) and isinstance(c.get("id"), str) and isinstance(c.get("op"), str)]

    def provision(self, incarnation, handoff, report):
        """POST /v1/agent/provision (@sbgpu/api AgentProvisionRequest): `handoff` the latest held (1..3) or None,
        `report` None to ask for a token, else {"outcome": ...}.  The answer must be exactly one of
        AgentProvisionResponse's alternatives (parseProvisionResponse): {"kind": "token", "token", "handoff"} or
        {"kind": "enrolled", "remoteId"}; anything else is a ControlError."""
        r = self.post("/v1/agent/provision", {"incarnation": incarnation, "handoff": handoff, "report": report})
        # (a malformed 200 is a final answer, not a transport failure: status 200, which retryable() doesn't retry)
        kind = r.get("kind")
        if kind == "enrolled":
            rid = r.get("remoteId")
            if sorted(r) != ["kind", "remoteId"] or not isinstance(rid, str) or not REMOTE_ID_RE.match(rid):
                raise ControlError(200, "provision: malformed answer")
            return r
        token, n = r.get("token"), r.get("handoff")
        if type(n) is float and n.is_integer():
            n = int(n)  # (JSON's 1.0 and 1e0 are the number 1, as the contract's parser reads them)
        try:
            size = len(token.encode("utf-8")) if isinstance(token, str) else None
        except UnicodeEncodeError:
            size = None  # (a lone surrogate: no daemon could be handed it)
        if (kind != "token" or sorted(r) != ["handoff", "kind", "token"] or type(n) is not int
                or not 1 <= n <= PROVISION_HANDOFFS or not size or size > PROVISION_TOKEN_MAX_BYTES):
            raise ControlError(200, "provision: malformed answer")
        return {"kind": "token", "token": token, "handoff": n}

    def save_status(self, request):
        return self.post("/v1/agent/save-status", request)

    def pairing(self, incarnation, code=None, host_fingerprint=None, expires_at=None, paired=False):
        """POST /v1/agent/pairing (@sbgpu/api AgentPairingRequest): the host's pairing code while it waits for the
        member's approval, or that the host is paired.  The caller has checked the code and fingerprint."""
        if paired:
            return self.post("/v1/agent/pairing", {"incarnation": incarnation, "paired": True})
        return self.post("/v1/agent/pairing", {"incarnation": incarnation, "code": code,
                                                "hostFingerprint": host_fingerprint, "expiresAt": expires_at})

    def restore_point(self, incarnation):
        """POST /v1/agent/restore-point (@sbgpu/api AgentRestorePointRequest): the snapshot this machine restores,
        the one control recorded as its last final save ({"snapshotId": id or null}).  The caller checks it."""
        return self.post("/v1/agent/restore-point", {"incarnation": incarnation})

    def storage_credentials(self, incarnation, purpose):
        """POST /v1/agent/storage-credentials (@sbgpu/api AgentStorageCredentialsRequest): one purpose's credential
        for the machine's prefix.  The caller checks the answer (s3.credentials) before any use.  Never logged."""
        return self.post("/v1/agent/storage-credentials", {"incarnation": incarnation, "purpose": purpose})
