#!/usr/bin/env python3
"""The DEV pod check (rehearsal-podcheck.yml): one machine started by the rehearsal harness on DEV, its boot-time
install (the agent host and the pinned sagebrush wheel) watched to its end, then the machine stopped, its pod confirmed
gone by control, the machine deleted and its cost reported. SEC's P1-P5 (Dec 7):

  signin   The harness secret on stdin (never argv, never printed) -> POST /v1/auth/harness?run=<run id>. The session
           cookie goes to a 0600 file under $RUNNER_TEMP/podcheck, never printed or uploaded.
  run      Refuses unless the harness account's own allocation reads at most USD 2.00 (P3: control's allocation hard
           stop is the cap) and the cheapest offer's total price for every minute the run may keep the machine, plus
           the hard stop's margin, fits in what's left of it; starts ONE machine (maxPricePerHour = that offer's price), records its id, and polls it (state words
           only) until its start passes the install (running, startStage past "installing"), fails, or PLAN_MINUTES pass.
           With --hold-minutes N (1 to HOLD_MAX, rehearsal-podhold.yml only; 0 by default), it then keeps the machine
           up for a person to test against, polling it, and fails if it leaves running meanwhile. The hold is
           min(N, the session's minutes left - CLEANUP_RESERVE_MINUTES), so the cleanup's worst case always fits inside
           the 60-minute harness session; under HOLD_MIN it's refused, before the start when it can be.
  cleanup  Always (if: always()). Stops the machine it started (by id, P5), waits until control reads it stopped or
           failed (control marks a launch terminated only once the provider confirms the pod gone), then DELETEs it
           (retried while control's settle answers invalidState) and reads it back as 404. If the machine never reads
           stopped or failed in time it is NOT deleted: the run fails loudly with its id, so a running pod is never
           hidden (P4). Reports spent.total and spent.providerCost (control's ledger, not the provider's invoice),
           signs out and deletes the cookie file. A start whose answer was lost (no id recorded, the "started" marker
           there) has the harness's own machines in the class project read and each retired the same way (SEC's Q1).

Prints only HTTP statuses, error codes, state words, the machine id and amounts. Exits non-zero on any failure.
The HTTP transport is injectable (scripts/test-rehearsal-podcheck.py runs every path against a fake one)."""
import calendar, json, os, re, sys, time, urllib.error, urllib.request

ORIGIN = "https://gpu-dev.sagebrush.space"
PROJECT = "prj_dev00000000000000001"  # (DEV's class project: the harness account's one membership)
COOKIE = "__Host-sbgpu_session"
# (DEV's Cloudflare edge refuses urllib's default Python-urllib/x.y with its own 403, "error code: 1010", before the
# Worker sees the request; the first dispatch, Dec 7, was refused there)
USER_AGENT = "sbgpu-podcheck/1"
CAP = 2_000_000  # (USD 2.00 in control's micros: the harness allocation, control's HARNESS_MAX_ALLOCATION)
PLAN_MINUTES = 25  # (the install's budget from the start)
STOP_MINUTES = 25  # (stop -> stopped or failed, a final save included)
DELETE_MINUTES = 10  # (control's settle after a launch ends is 5 minutes)
HOLD_MAX = 40  # (the most --hold-minutes may ask: the workflow's run step times out at PLAN_MINUTES + HOLD_MAX + 5)
# (control's hard stop keeps a margin of unspent money while a machine runs (ledger.ts findHardStops: the unbilled
# window plus its check, safety and final-save reserve periods), so the plan must leave this many minutes' worth spare
# in the allocation's remaining balance, or the hard stop could end the hold early; Codex round 1 on #920)
HARD_STOP_MARGIN_MINUTES = 15
# (a held run fits inside the harness session (control's HARNESS_SESSION_TTL_MS, 60 min, not refreshed): the hold ends
# with CLEANUP_RESERVE_MINUTES of the session left for the worst-case stop and delete, so the cleanup never gets a 401;
# under HOLD_MIN, it's refused. The coordinator's ruling on Codex round 1 of #920, option (B))
CLEANUP_RESERVE_MINUTES = STOP_MINUTES + DELETE_MINUTES + 5
HOLD_MIN = 15


def billed_minutes(hold):
    """The most a run can keep the machine (the install, the hold, the stop): the offer must fit in CAP for all of it."""
    return PLAN_MINUTES + hold + STOP_MINUTES
POLL_S = 15
SECRET_RE = re.compile(r"[A-Za-z0-9_-]{43,128}")
ID_RE = re.compile(r"mch_[0-9a-z]{20}")
PAST_INSTALL = {"awaiting_key", "restoring", None}


class Fail(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


_now = time.time  # (the stamp's clock; a test sets its own)


def say(line):
    """One output line, stamped with UTC time and flushed at once: the run's log times each step (provisioning, the stop).
    Best effort: a closed or broken stdout never stops a run, and above all never a cleanup's stop and delete."""
    try:
        print(f"{time.strftime('%H:%M:%SZ', time.gmtime(_now()))} {line}", flush=True)
    except (OSError, ValueError):
        pass


def http(method, path, body=None, cookie=None, auth=None):
    """(status, headers dict lower-cased, parsed JSON or None) for one request to ORIGIN: no redirects followed."""
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(ORIGIN + path, data=data, method=method)
    req.add_header("origin", ORIGIN)
    req.add_header("user-agent", USER_AGENT)
    if data is not None:
        req.add_header("content-type", "application/json")
    if cookie:
        req.add_header("cookie", f"{COOKIE}={cookie}")
    if auth:
        req.add_header("authorization", f"Bearer {auth}")
    opener = urllib.request.build_opener(NoRedirect)
    try:
        r = opener.open(req, timeout=30)
        status, headers, raw = r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        status, headers, raw = e.code, e.headers, e.read()
    except (urllib.error.URLError, TimeoutError, OSError):
        # (no answer: a connection lost, a timeout. Status 0, so every caller reaches its explicit failure, SEC's Q1)
        return 0, {}, None
    try:
        parsed = json.loads(raw) if raw else None
    except ValueError:
        parsed = None
    return status, {k.lower(): v for k, v in (headers.items() if headers else [])}, parsed


class Driver:
    def __init__(self, transport=http, sleep=time.sleep, clock=time.monotonic, out=say, state_dir=None, hold=0, wall=time.time):
        if not (isinstance(hold, int) and not isinstance(hold, bool) and 0 <= hold <= HOLD_MAX):
            raise Fail(f"hold: {hold!r} is not 0 to {HOLD_MAX} minutes")
        self.t, self.sleep, self.clock, self.out, self.hold, self.wall = transport, sleep, clock, out, hold, wall
        self.dir = state_dir or os.path.join(os.environ.get("RUNNER_TEMP") or "/nonexistent", "podcheck")
        self.summary = []

    # (state files: the cookie and the machine id, 0600 in a 0700 directory)
    def _path(self, name):
        return os.path.join(self.dir, name)

    def _write(self, name, value):
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        os.chmod(self.dir, 0o700)
        fd = os.open(self._path(name), os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(value)

    def _read(self, name):
        try:
            with open(self._path(name)) as f:
                return f.read().strip() or None
        except FileNotFoundError:
            return None

    def call(self, method, path, body=None):
        return self.t(method, path, body=body, cookie=self._read("cookie"))

    @staticmethod
    def code(j):
        return ((j or {}).get("error") or {}).get("code") if isinstance(j, dict) else None

    def signin(self, secret, run_id):
        if not SECRET_RE.fullmatch(secret or ""):
            raise Fail("signin: HARNESS_SECRET missing or malformed (not shown)")
        if not re.fullmatch(r"[0-9]{1,20}", run_id or ""):
            raise Fail("signin: bad run id")
        status, headers, body = self.t("POST", f"/v1/auth/harness?run={run_id}", body={}, auth=secret)
        self.out(f"signin: HTTP {status}")
        m = re.search(rf"(?:^|[;,]\s*){re.escape(COOKIE)}=([A-Za-z0-9_-]+)", headers.get("set-cookie", ""))
        if status != 200 or not m:
            raise Fail("signin: refused" if status != 200 else "signin: no session cookie")
        self._write("cookie", m.group(1))
        # (the session's own end, control's word: a held run sizes its hold by it)
        exp = (body or {}).get("expiresAt") if isinstance(body, dict) else None
        try:
            self._write("expires", str(calendar.timegm(time.strptime(exp[:19], "%Y-%m-%dT%H:%M:%S"))))
        except (TypeError, ValueError):
            self.out("signin: no expiresAt (a held run will refuse)")

    def _session_minutes_left(self):
        """Whole minutes until the session's expiresAt (from sign-in), or None if unknown."""
        exp = self._read("expires")
        if exp is None or not re.fullmatch(r"[0-9]{1,12}", exp):
            return None
        return int((int(exp) - self.wall()) // 60)

    def _install_seconds(self):
        """How long the install may be waited for: PLAN_MINUTES, cut so that CLEANUP_RESERVE_MINUTES of the session are
        left when it ends (a known session only); Fail if that leaves under a minute (before anything is created)."""
        exp = self._read("expires")
        if exp is None or not re.fullmatch(r"[0-9]{1,12}", exp):
            return PLAN_MINUTES * 60
        s = min(PLAN_MINUTES * 60, int(exp) - self.wall() - CLEANUP_RESERVE_MINUTES * 60)
        if s < 60:
            raise Fail(f"install: under a minute of the session is left for it after the cleanup's {CLEANUP_RESERVE_MINUTES}-min reserve: refused")
        return s

    def _hold_minutes(self):
        """The hold that fits: min(the asked hold, the session's minutes left - CLEANUP_RESERVE_MINUTES); Fail under HOLD_MIN."""
        left = self._session_minutes_left()
        if left is None:
            raise Fail("hold: the session's expiresAt is unknown: refused")
        hold = min(self.hold, left - CLEANUP_RESERVE_MINUTES)
        if hold < HOLD_MIN:
            raise Fail(f"hold: {hold} min fits the session ({left} min left, {CLEANUP_RESERVE_MINUTES} kept for the cleanup), "
                       f"under {HOLD_MIN}: refused")
        return hold

    @staticmethod
    def why(quote):
        """Control's own account of a quote that can't start (all non-secret): its reason, the cheapest offer just
        outside the policy and why, and what a start would need."""
        if not isinstance(quote, dict):
            return ""
        parts = [f"reason={quote.get('reason')}", f"canStart={quote.get('canStart')}", f"requiredToStart={usd(quote.get('requiredToStart'))}"]
        out = quote.get("outside")
        if isinstance(out, dict) and isinstance(out.get("offer"), dict):
            o = out["offer"]
            parts.append(f"outside={o.get('gpuType')} x{o.get('gpuCount')} at {usd((o.get('pricePerHour') or {}).get('total'))}/h ({out.get('reason')})")
        return "; " + ", ".join(parts)

    def run(self):
        status, _, me = self.call("GET", "/v1/me")
        if status != 200:
            raise Fail(f"me: HTTP {status} {self.code(me)}")
        mine = [p for p in (me or {}).get("projects", []) if p.get("projectId") == PROJECT]
        if len(mine) != 1 or mine[0].get("role") != "member":
            raise Fail("me: not exactly one plain membership of the DEV class project")
        member = mine[0]["memberId"]
        status, _, spend = self.call("GET", f"/v1/projects/{PROJECT}/spend")
        if status != 200:
            raise Fail(f"spend: HTTP {status} {self.code(spend)}")
        meters = [m for m in (spend or {}).get("meters", []) if (m.get("holder") or {}).get("memberId") == member]
        if len(meters) != 1:
            raise Fail("allocation: not found")
        amount, remaining = meters[0].get("amount"), meters[0].get("remaining")
        if not isinstance(amount, int) or amount > CAP:
            raise Fail(f"allocation: {usd(amount)} is above the USD 2.00 cap: refused (P3)")
        # (an integer, nothing else; a credit can put it above the amount, and a negative one fails the fit below)
        if not isinstance(remaining, int) or isinstance(remaining, bool):
            raise Fail("allocation: remaining unreadable: refused (P3)")
        self.out(f"allocation: {usd(amount)}, remaining {usd(remaining)}")
        status, _, quote = self.call("POST", f"/v1/projects/{PROJECT}/quote", {})
        offers = (quote or {}).get("offers") or []
        if status != 200 or not offers or (quote or {}).get("canStart") is False:
            raise Fail(f"quote: HTTP {status} {self.code(quote)}, {len(offers)} offer(s){self.why(quote)}")
        offer = offers[0]
        price = (offer.get("pricePerHour") or {}).get("total")
        # (the hold the session can actually run, not the one asked: it's what gets priced; Codex round 1 on #935)
        hold = self._hold_minutes() if self.hold else 0
        billed = billed_minutes(hold)
        if not isinstance(price, int) or price <= 0 or price * billed > CAP * 60:
            raise Fail(f"quote: the cheapest offer {usd(price)}/h for {billed} min exceeds USD 2.00: refused")
        # (and what's left of the allocation must pay for all of it, plus the hard stop's margin: a held run on a
        # partly spent allocation would otherwise start and be hard-stopped mid-hold; Codex round 1 on #920)
        if price * (billed + HARD_STOP_MARGIN_MINUTES) > remaining * 60:
            raise Fail(f"quote: the cheapest offer {usd(price)}/h for {billed} min plus a {HARD_STOP_MARGIN_MINUTES}-min hard-stop "
                       f"margin exceeds the {usd(remaining)} remaining: refused")
        self.out(f"offer: {offer.get('gpuType')} x{offer.get('gpuCount')} at {usd(price)}/h")
        if self.hold:
            self.out(f"hold: up to {hold} min fits the session (asked {self.hold})")
        # (the install's wait ends early enough to leave the cleanup its reserve inside the session, held or not)
        install_s = self._install_seconds()
        # (the marker before the start: if its answer is lost, cleanup still finds the machine it may have made, Q1)
        self._write("started", "1")
        status, _, m = self.call("POST", f"/v1/projects/{PROJECT}/machines",
                                 {"gpuType": offer.get("gpuType"), "gpuCount": offer.get("gpuCount", 1), "maxPricePerHour": price})
        mid = (m or {}).get("id") if isinstance(m, dict) else None
        if status != 200 or not (isinstance(mid, str) and ID_RE.fullmatch(mid)):
            raise Fail(f"start: HTTP {status} {self.code(m)}")
        self._write("machine", mid)
        self.out(f"start: HTTP 200, machine {mid}")
        self.summary.append(f"machine `{mid}`: {offer.get('gpuType')} at {usd(price)}/h")
        deadline, last = self.clock() + install_s, None
        while True:
            status, _, m = self.call("GET", f"/v1/machines/{mid}")
            if status != 200:
                raise Fail(f"machine: HTTP {status} {self.code(m)}")
            now = (m.get("state"), m.get("startStage"), m.get("startFailure"))
            if now != last:
                self.out(f"machine: state={now[0]} stage={now[1]} failure={now[2]}")
                last = now
            if m.get("state") == "failed":
                raise Fail(f"install: FAIL, the start failed ({m.get('startFailure')})")
            # (a pass read after the install's budget is a timeout, never the start of a hold: Codex on #920)
            if self.clock() >= deadline:
                raise Fail(f"install: FAIL, no result within {PLAN_MINUTES} min (state={now[0]} stage={now[1]})")
            if m.get("state") == "running" and m.get("startStage") in PAST_INSTALL:
                self.out(f"install: PASS (state=running, stage={m.get('startStage')})")
                self.summary.append(f"install: **PASS** (running, stage `{m.get('startStage')}`)")
                self._hold(mid)
                return
            if self.clock() >= deadline:
                raise Fail(f"install: FAIL, no result within {PLAN_MINUTES} min (state={now[0]} stage={now[1]})")
            self.sleep(POLL_S)

    def _hold(self, mid):
        """Keep machine `mid` up self.hold minutes (none by default), polling it; fail if it leaves running meanwhile.
        The cleanup step stops and deletes it either way."""
        if not self.hold:
            return
        hold = self._hold_minutes()
        self.out(f"hold: machine {mid} kept up {hold} min (asked {self.hold}), then stopped and deleted")
        deadline = self.clock() + hold * 60
        while self.clock() < deadline:
            self.sleep(POLL_S)
            status, _, m = self.call("GET", f"/v1/machines/{mid}")
            if status != 200 or not isinstance(m, dict):
                raise Fail(f"hold: machine {mid}: HTTP {status} {self.code(m)}")
            if m.get("state") != "running":
                raise Fail(f"hold: machine {mid} left running (state={m.get('state')} failure={m.get('startFailure')})")
        self.out(f"hold: {hold} min passed, machine {mid} still running")
        self.summary.append(f"hold: {hold} min, still running at its end")

    def cleanup(self):
        mid = self._read("machine")
        try:
            if mid is not None:
                if not ID_RE.fullmatch(mid):
                    raise Fail("cleanup: the recorded machine id is malformed")
                self._retire(mid)
            elif self._read("started"):
                # (a start was sent but no id came back: lost, timed out or malformed (SEC's Q1). The harness account's
                #  own machines in the class project are read (never another's: the list is the member's own), and each
                #  is retired as the recorded one would be; an unreadable list fails loudly)
                status, _, page = self.call("GET", f"/v1/projects/{PROJECT}/machines")
                items = (page or {}).get("items") if isinstance(page, dict) else None
                if status != 200 or not isinstance(items, list) or (page or {}).get("next"):
                    raise Fail(f"cleanup: a start was sent with no id back, and the harness's machines can't be read "
                               f"(HTTP {status}): a pod may run; check DEV by hand (P4)")
                ids = [m.get("id") for m in items if isinstance(m, dict)]
                if any(not (isinstance(x, str) and ID_RE.fullmatch(x)) for x in ids):
                    raise Fail("cleanup: the harness's machine list holds a malformed id: check DEV by hand (P4)")
                self.out(f"cleanup: a start was sent with no id back; the harness's machines: {', '.join(ids) or 'none'}")
                problems = []
                for x in ids:
                    try:
                        self._retire(x)
                    except Fail as e:
                        problems.append(str(e))
                if problems:
                    raise Fail("; ".join(problems))
            else:
                self.out("cleanup: no machine was started")
        finally:
            if self._read("cookie"):
                status, _, _ = self.call("POST", "/v1/auth/sign-out", {})
                self.out(f"sign-out: HTTP {status}")
            for name in ("cookie", "machine", "started", "expires"):
                try:
                    os.unlink(self._path(name))
                except FileNotFoundError:
                    pass

    def _retire(self, mid):
        """Stop machine `mid`, wait until control reads it stopped or failed (else NOT deleted: Fail), report its cost,
        delete it (through control's settle) and read it back as 404."""
        status, _, m = self.call("POST", f"/v1/machines/{mid}/stop", {})
        self.out(f"stop {mid}: HTTP {status} {self.code(m) or ''}".rstrip())
        deadline, last, m = self.clock() + STOP_MINUTES * 60, None, None
        while True:
            status, _, m = self.call("GET", f"/v1/machines/{mid}")
            if status == 200 and isinstance(m, dict) and m.get("state") in ("stopped", "failed"):
                break
            now = (status, m.get("state") if isinstance(m, dict) else None)
            if now != last:
                self.out(f"machine {mid}: HTTP {status} state={now[1]}")
                last = now
            if self.clock() >= deadline:
                raise Fail(f"cleanup: machine {mid} NOT confirmed stopped within {STOP_MINUTES} min "
                           f"(state={now[1]}): NOT deleted; its pod may still run. Stop it by hand (P4)")
            self.sleep(POLL_S)
        spent = m.get("spent") or {}
        self.out(f"machine {mid}: state={m.get('state')}; "
                 f"spent.total {usd(spent.get('total'))}, spent.providerCost {usd(spent.get('providerCost'))} "
                 "(control's ledger, not the provider's invoice)")
        self.summary.append(f"cost of `{mid}` (control's ledger, not the provider's invoice): spent.total "
                            f"{usd(spent.get('total'))}, spent.providerCost {usd(spent.get('providerCost'))}")
        deadline = self.clock() + DELETE_MINUTES * 60
        while True:
            status, _, j = self.call("DELETE", f"/v1/machines/{mid}")
            if status == 200:
                break
            if status != 409 or self.code(j) != "invalidState" or self.clock() >= deadline:
                raise Fail(f"cleanup: delete of machine {mid}: HTTP {status} {self.code(j)}: NOT deleted (P4)")
            self.sleep(POLL_S)
        status, _, j = self.call("GET", f"/v1/machines/{mid}")
        if status != 404:
            raise Fail(f"cleanup: machine {mid} still reads HTTP {status} after its delete (P4)")
        self.out(f"delete: HTTP 200; machine {mid} reads 404")
        # (control's DELETE succeeds only once every launch of the machine is terminated, i.e. the provider confirmed its
        #  pod gone, its accruals closed and the settle passed (#476): the 200 is the gone proof, for a failed start too)
        self.summary.append(f"cleanup of `{mid}`: stopped, deleted (control: every launch terminated, pod confirmed gone), reads 404")


def usd(micros):
    return "USD ?" if not isinstance(micros, int) else f"USD {micros / 1_000_000:.4f}"


def main(argv, stdin=sys.stdin, transport=http):
    hold = 0
    if len(argv) == 3 and argv[:2] == ["run", "--hold-minutes"] and re.fullmatch(r"[1-9][0-9]?", argv[2]) and int(argv[2]) <= HOLD_MAX:
        argv, hold = ["run"], int(argv[2])
    if argv not in (["signin"], ["run"], ["cleanup"]):
        print(f"usage: podcheck.py signin|run [--hold-minutes 1..{HOLD_MAX}]|cleanup", file=sys.stderr)
        return 2
    d = Driver(transport=transport, hold=hold)
    rc = 0
    try:
        if argv == ["signin"]:
            d.signin(stdin.read().strip(), os.environ.get("RUN_ID", ""))
        elif argv == ["run"]:
            d.run()
        else:
            d.cleanup()
    except Fail as e:
        say(f"podcheck: FAIL: {e}")
        d.summary.append(f"**FAIL**: {e}")
        rc = 1
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary and d.summary:
        with open(summary, "a") as f:
            f.write("".join(f"- {s}\n" for s in d.summary))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
